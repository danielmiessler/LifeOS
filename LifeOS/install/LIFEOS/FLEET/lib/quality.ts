/**
 * Quality gates between a worker finishing its build and a PR opening. `fleet quality
 * <run-dir>` runs them on a finished run's patch and worktree and writes the result beside the run's report, as
 * `<agent>-quality.json` (the report itself is never modified: reattach checks its bytes), with the PR-body block under
 * `pr_body`. With `--checkout <dir> --base <branch>` it judges that checkout's HEAD against the base's tip instead, in a
 * scratch clone of exactly that commit, and records the result for that repo, base SHA and head SHA, which is what
 * `fleet policy open-pr` requires (pr-evidence.ts, quality-commits.ts).
 *
 *   review       an independent read of the diff by a model from another lineage than its builder
 *   simplify     a deterministic pass over the added lines, and fail-before proof for the change; an added
 *                line that skips, defers or focuses a test, or lets a test command pass without tests, blocks the PR
 *   timeouts     raised test timeouts, flagged unless they carry a why, a spawn and a timing table
 *   markers      the tests that use a string, role or data marker any changed source file removed, found with rg in
 *                the test code of the packages the diff touches and those that import it, and run
 *
 * Test execution goes through the same staged Linux worktree and check supervisor as the build.
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { launchFile, launchWorker } from "./live-worker";
import { FLEET_PATH } from "./probe";
import { stopUnitCommand, unitStateCommand } from "./unit";
import { boxGap, boxTests, withTestData, type BoxContext, type BoxResult, type BoxTests } from "./quality-box";
import { knownGaps, PREREQUISITE, prerequisiteLine } from "./prerequisites";
import { type Pair, type Sample, type TestCase, type TestFile, type TestPlan } from "../jobs/quality-checks";
import { importedRunner } from "./verify";
import { leftForMac, localCommandFor, type ProofConfig, QUALITY_HEADING, testAsset } from "./close-proof";
import { loadOrchestrate } from "./orchestrate-config";
export { caseOutcome, type TestCase } from "../jobs/quality-checks";
import { type AccountsState, loadAccounts, MAC, MIN_HEADROOM, pickAccount } from "./accounts";
import { Ledger, ledgerFile } from "./ledger";
import { importersOf, markerScope } from "./marker-scope";
import { answerAdvisory, blocksReview, cell, evidenceFor, mediumLeft, qualityProblems, recordEvidence, reviewProblems, findingRow, SABOTAGE_NAME, withRunEvidence } from "./pr-evidence";
import { isolatedCheckout, notBuiltBy, type Published, publishedCommits, runPatchFor } from "./quality-commits";
import { waitingForBox } from "./second-look";
import { checkLimits, gitSource, type QualityConfig, repoKey, repoQuality } from "./repo";
import { loadRoster, loadState, runOn, sshTransport } from "./roster";
import { squash } from "./ruling";
import { packageRunner, type TestRunner, testRunners } from "./test-runner";
import { isTestPath } from "./test-path";
export { isTestPath } from "./test-path";
import { cleanup, pickWorkerHost, remoteDir, stage, textHoldsSecret } from "./worker";

export type Exec = (argv: string[], o: { cwd: string; timeoutMs?: number; input?: string; env?: Record<string, string> }) => Promise<{ code: number; out: string; err: string }>;

export const spawnExec: Exec = (argv, o) => new Promise((done) => {
  const [cmd, ...args] = argv;
  const child = execFile(cmd!, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, timeout: o.timeoutMs ?? 600_000, maxBuffer: 64 * 1024 ** 2, encoding: "utf8" }, (error, out, err) => {
    const code = error ? (typeof error.code === "number" ? error.code : error.killed ? 124 : 127) : 0;
    done({ code, out, err: error && typeof error.code !== "number" ? `${error.message}\n${err}` : err });
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(o.input ?? "");
});

export type QualityDeps = {
  exec: Exec;
  boxTests: BoxTests;
  /** Runs `bun TOOLS/Worker.ts …` for the review lane; the task goes on stdin. */
  runWorker: Exec;
  accounts: () => AccountsState;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  repoQuality: (url: string) => QualityConfig;
  /** How the repo (owner/name) starts its app for a browser test. */
  localApp?: (repo: string) => ProofConfig["localApp"];
  /** Patterns for the repo's (owner/name) tests that run only on the Mac. */
  macTests?: (repo: string) => string[] | undefined;
  /** This machine's name in the roster, whose readings a review launched here runs on; null when it is not enrolled. */
  localHost?: () => string | null;
};
const orchestration = (repo: string) => { try { return loadOrchestrate().repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase()); } catch { return; } };
export const realDeps = (): QualityDeps => ({
  exec: spawnExec, boxTests, runWorker: spawnExec, accounts: () => loadAccounts(), now: Date.now, repoQuality,
  localApp: (repo) => orchestration(repo)?.proof?.localApp,
  macTests: (repo) => orchestration(repo)?.macTests,
  localHost: () => { try { return loadRoster().machines.find((m) => m.self)?.name ?? null; } catch { return null; } },
});

// ---------------------------------------------------------------------------------------------- the diff

export type DiffLine = { kind: "add" | "del" | "ctx"; text: string; no: number };
export type DiffFile = { path: string; isNew: boolean; isDeleted: boolean; binary: boolean; hunks: DiffLine[][]; raw: Buffer };

/**
 * The patch cut at each `diff --git` that starts a line, byte for byte, so a section can be written back to `git apply`
 * unchanged. Diff text outside every section (a plain unified diff) is refused rather than read as fewer files.
 */
export function parsePatch(patch: Uint8Array): DiffFile[] {
  const bytes = Buffer.from(patch), files: DiffFile[] = [];
  const starts: number[] = bytes.subarray(0, 11).toString("latin1") === "diff --git " ? [0] : [];
  for (let at = bytes.indexOf("\ndiff --git "); at >= 0; at = bytes.indexOf("\ndiff --git ", at + 1)) starts.push(at + 1);
  if (/^(?:--- |\+\+\+ |@@ )/m.test(bytes.subarray(0, starts[0] ?? bytes.length).toString("utf8"))) {
    throw new Error("the patch holds diff text outside any `diff --git` section; only Git-format patches are read");
  }
  starts.forEach((start, i) => {
    const raw = bytes.subarray(start, starts[i + 1] ?? bytes.length);
    const lines = raw.toString("utf8").split("\n");
    const head = /^diff --git a\/(.+) b\/\1$/.exec(lines[0]!);
    const path = head?.[1] ?? lines.find((l) => l.startsWith("+++ b/"))?.slice(6) ?? lines[0]!.replace(/^diff --git a\/.* b\//, "");
    const file: DiffFile = { path, isNew: false, isDeleted: false, binary: false, hunks: [], raw };
    let hunk: DiffLine[] | null = null, oldNo = 0, newNo = 0;
    for (const line of lines.slice(1)) {
      const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (at) { hunk = []; file.hunks.push(hunk); oldNo = Number(at[1]); newNo = Number(at[2]); continue; }
      if (!hunk) {
        if (line.startsWith("new file mode")) file.isNew = true;
        else if (line.startsWith("deleted file mode")) file.isDeleted = true;
        else if (line.startsWith("GIT binary patch") || line.startsWith("Binary files")) file.binary = true;
        continue;
      }
      if (line.startsWith("+")) hunk.push({ kind: "add", text: line.slice(1), no: newNo++ });
      else if (line.startsWith("-")) hunk.push({ kind: "del", text: line.slice(1), no: oldNo++ });
      else if (line.startsWith(" ")) { hunk.push({ kind: "ctx", text: line.slice(1), no: newNo++ }); oldNo++; }
    }
    files.push(file);
  });
  return files;
}

const LOCKFILE = /(^|\/)(bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/;
const changedLines = (files: DiffFile[]) => files.filter((f) => !f.binary && !LOCKFILE.test(f.path)).reduce((n, f) => n + f.hunks.flat().filter((l) => l.kind !== "ctx").length, 0);
const added = (f: DiffFile) => f.hunks.flatMap((h) => h.filter((l) => l.kind === "add"));
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// ---------------------------------------------------------------------------------------------- review

export type Lineage = "anthropic" | "openai" | "other";
/** The OpenAI lane reviews models in the `other` lineage. */
export function lineageOf(model: string): Lineage {
  if (/claude|anthropic|fable|opus|sonnet|haiku/i.test(model)) return "anthropic";
  if (/gpt|openai|codex/i.test(model)) return "openai";
  return "other";
}

/** Claude-built work goes to an OpenAI lane (sol); OpenAI-built work goes to a Claude lane (opus, which runs only on a fleet machine). */
export function reviewerFor(builder: Lineage): { worker: "sol" | "opus"; lane: "codex" | "claude"; lineage: Lineage; host: boolean } {
  return builder === "openai" ? { worker: "opus", lane: "claude", lineage: "anthropic", host: true } : { worker: "sol", lane: "codex", lineage: "openai", host: false };
}

export type Depth = "light" | "standard" | "deep";
const DEPTHS: Depth[] = ["light", "standard", "deep"];
const EFFORT: Record<Depth, "medium" | "high" | "xhigh"> = { light: "medium", standard: "high", deep: "xhigh" };
export const LIGHT_MAX_LINES = 40, STANDARD_MAX_LINES = 400, ROOMY_HEADROOM = 40;

/**
 * What is left of the review lane's subscription on the hosts the review may run on (`only`; every host that carries
 * the lane when absent): the best host's headroom and that host, or null headroom when nothing was read. When the best
 * is the Mac's own accounts, which serve any box, no host is named and the review is placed like any run.
 */
export function capacityLeft(state: AccountsState, lane: "codex" | "claude", nowMs: number, only?: string[]): { headroom: number | null; host?: string; wakeAt?: string | null } {
  const hosts = [...new Set(state.accounts.filter((r) => r.lane === lane && (!only || only.includes(r.host))).map((r) => r.host))];
  if (!hosts.length) return { headroom: null };
  let best = -1, bestHost: string | undefined; const wakes: string[] = [];
  for (const host of hosts) {
    const pick = pickAccount(state, host, lane, nowMs);
    if (!pick.ok) { if (pick.wakeAt) wakes.push(pick.wakeAt); continue; }
    const row = state.accounts.find((r) => r.host === host && r.lane === lane && r.slug === pick.slug);
    const left = 100 - Math.max(row?.fiveHour?.pct ?? 0, row?.sevenDay?.pct ?? 0);
    if (left > best) { best = left; bestHost = host; }
  }
  return best < 0 ? { headroom: 0, wakeAt: wakes.sort()[0] ?? null } : { headroom: best, host: bestHost === MAC ? undefined : bestHost };
}

/** Review depth by diff size, one tier lower when the lane's subscription is below ROOMY_HEADROOM; null when it is below MIN_HEADROOM. Pure. */
export function reviewDepth(lines: number, headroom: number | null): Depth | null {
  if (headroom !== null && headroom < MIN_HEADROOM) return null;
  const bySize = lines <= LIGHT_MAX_LINES ? 0 : lines <= STANDARD_MAX_LINES ? 1 : 2;
  return DEPTHS[headroom !== null && headroom < ROOMY_HEADROOM ? Math.max(0, bySize - 1) : bySize]!;
}

export type Finding = { id: string; severity: "high" | "medium" | "low"; file?: string; line?: number; summary: string; status: "open" | "fixed" | "rebutted"; note?: string };
export type DiffReview = {
  status: "reviewed" | "off" | "deferred" | "failed";
  builder: Lineage; reviewer?: Lineage; worker?: string; depth?: Depth; effort?: string; changedLines: number; headroom?: number | null;
  verdict?: "pass" | "concerns" | "fail"; findings: Finding[]; reason?: string;
  /** The patch this review read. A later run reuses the review only for the same bytes. */
  patch_sha256?: string;
  /** This review, one per fresh read. A response answers a finding only when it names this id and patch_sha256 too. */
  review_id?: string;
  /** The previous review's findings the builder marked fixed, and this re-review of the changed patch no longer holds open. */
  fixed?: Finding[];
  /** Reasons the repair worker gave for leaving parts of the previous patch unchanged. */
  answered?: Finding[];
  /** The pre-PR review is never one of the two post-PR reviews. */
  counts_as_post_pr_review: false;
};
/** The builder's answer to one finding of one review: `review_id`, `patch_sha256` and `id` as that review's result names them. */
export type Response = { review_id: string; patch_sha256: string; id: string; status: "fixed" | "rebutted"; note: string };

const MAX_DIFF_CHARS = 150_000;
const unreviewable = (f: DiffFile) => LOCKFILE.test(f.path) || f.binary;
/** The source files that do not fit the review prompt; a review that cannot show them cannot clear them. */
export function overReviewCap(files: DiffFile[]): string[] {
  let size = 0;
  return files.filter((f) => !unreviewable(f)).flatMap((f) => {
    const n = f.raw.toString("utf8").length;
    if (size + n > MAX_DIFF_CHARS) return [f.path];
    size += n;
    return [];
  });
}
export function reviewTask(files: DiffFile[], o: { builder: Lineage; repo: string; depth: Depth; answered?: Finding[] }): string {
  const parts: string[] = [], omitted: string[] = [];
  let size = 0;
  for (const f of files) {
    const text = f.raw.toString("utf8");
    if (LOCKFILE.test(f.path) || f.binary || size + text.length > MAX_DIFF_CHARS) { omitted.push(f.path); continue; }
    parts.push(text); size += text.length;
  }
  return [
    `Review the diff below before it becomes a pull request on ${o.repo || "this repository"}. It was built by a ${o.builder} model; you are the independent read from another lineage. Depth: ${o.depth}.`,
    "The checkout in your working directory is the worktree with the diff applied; read the surrounding code, not only the hunks.",
    "Report only failures that would realistically happen in normal use of the changed feature. Describe the user action and its consequence. Exclude exotic inputs and speculative edge cases.",
    "Fleet runs tests separately on a box with dependencies. Review the code here. Missing local dependencies are not a finding.",
    ...(o.answered?.length ? ["The previous review received these answers. Only raise a new finding if a concrete problem remains in normal use.",
      ...o.answered.map(f => JSON.stringify({ finding: f.summary, reason: f.note }))] : []),
    "End your report with one fenced ```json block: {\"verdict\":\"pass|concerns|fail\",\"findings\":[{\"severity\":\"high|medium|low\",\"file\":\"<path>\",\"line\":<n>,\"summary\":\"<one sentence>\"}]}. An empty findings list means you found nothing to fix.",
    ...(omitted.length ? ["", `Not shown (lockfiles, binaries, over the size cap): ${omitted.join(", ")}`] : []),
    "", "```diff", ...parts, "```", "",
  ].join("\n");
}

/** The verdict and findings from the last fenced JSON block (or a bare JSON reply) that carries a `findings` list; null when none does. Pure. */
export function parseReview(message: string): { verdict: DiffReview["verdict"]; findings: Finding[] } | null {
  // An unfinished last block counts too: the reply was cut off inside it.
  const blocks = [...message.matchAll(/```(?:json)?\s*([\s\S]*?)(?:```|$)/g)].map((m) => m[1]!).reverse();
  for (const text of [...blocks, message]) {
    let json: unknown;
    try { json = JSON.parse(text.trim()); } catch {
      const at = text === message ? -1 : text.search(/"(?:verdict|findings)"/);
      if (at < 0) continue;
      // The last findings list is the review, even when its JSON is broken. It stays whole, since splitting it could lose a finding.
      if (!/"(?:summary|severity)"\s*:/.test(text.slice(at))) return null;
      json = { findings: [text.slice(at).trim()] };
    }
    const j = json as { verdict?: unknown; findings?: unknown };
    if (!j || typeof j !== "object" || !("findings" in j || "verdict" in j)) continue;
    const said = "verdict" in j ? String(j.verdict).trim().toLowerCase() : undefined;
    if (!Array.isArray(j.findings) || (said !== undefined && !["pass", "concerns", "fail"].includes(said))) return null;
    const findings = j.findings.flatMap((f: Record<string, unknown> | string, i): Finding[] => {
      // An entry the reviewer wrote that cannot be read is still a finding: it is answered, never dropped.
      if (!f || typeof f === "string" || typeof f.summary !== "string" || !f.summary.trim()) return [{ id: `R${i + 1}`, severity: "high", summary: `unreadable finding: ${typeof f === "string" ? f : JSON.stringify(f).slice(0, 200)}`, status: "open" }];
      const level = String(f.severity).trim().toLowerCase();
      // A failed verdict stays blocking unless the reviewer plainly graded the finding below blocking.
      const severity = /^(?:critical|blocker|high|p[01])$/.test(level) ? "high" : level === "low" ? "low"
        : said === "fail" && !/^(?:medium|p[23])$/.test(level) ? "high" : "medium";
      return [{ id: `R${i + 1}`, severity, ...(typeof f.file === "string" ? { file: f.file } : {}), ...(Number.isInteger(f.line) ? { line: f.line as number } : {}), summary: f.summary.trim(), status: "open" }];
    });
    const verdict = said ? said as "pass" | "concerns" | "fail" : findings.length ? "concerns" : "pass";
    return { verdict, findings };
  }
  return null;
}

const answering = (review: Pick<DiffReview, "review_id" | "patch_sha256">, f: Finding, responses: Response[]) =>
  review.review_id ? responses.find((x) => x.review_id === review.review_id && x.patch_sha256 === review.patch_sha256 && x.id === f.id && typeof x.note === "string" && x.note.trim()) : undefined;

/**
 * The review's findings with the builder's answers to that review applied. Only a rebuttal with a note closes a finding
 * here: a finding marked fixed was reported on these very bytes, so it stays open until a re-review of the changed
 * patch no longer reports it (`fixedSince`). An answer written for another review, or another patch, answers nothing. Pure.
 */
export function applyResponses(review: Pick<DiffReview, "review_id" | "patch_sha256" | "findings">, responses: Response[]): Finding[] {
  return review.findings.map(({ note: _prior, ...f }) => {
    const r = answering(review, f, responses);
    if (r?.status === "rebutted") return { ...f, status: "rebutted", note: squash(r.note) };
    if (r?.status === "fixed") return { ...f, status: "open", note: `marked fixed (${squash(r.note)}), but this review of these bytes reports it; change the patch and review it again` };
    return { ...f, status: "open" };
  });
}

/** The prior review's findings the builder marked fixed, once a re-review of a changed patch has finished: what it still finds is in its own findings. Pure. */
export function fixedSince(prior: DiffReview | undefined, now: DiffReview, responses: Response[]): Finding[] {
  if (prior?.status !== "reviewed" || now.status !== "reviewed" || prior.patch_sha256 === now.patch_sha256) return [];
  return prior.findings.flatMap(({ note: _n, ...f }) => {
    const r = answering(prior, f, responses);
    return r?.status === "fixed" ? [{ ...f, status: "fixed" as const, note: squash(r.note) }] : [];
  });
}

export const reviewOk = (r: DiffReview) => reviewProblems(r).length === 0;

const ROOM_WAITS = 20, ROOM_WAIT_MS = 60_000;

export async function reviewDiff(o: { files: DiffFile[]; work: string; builderModel: string; repo: string; repoUrl: string; slug: string; timeoutMs?: number; answered?: Finding[] }, deps: QualityDeps): Promise<DiffReview> {
  const builder = lineageOf(o.builderModel), lines = changedLines(o.files);
  const base = { builder, changedLines: lines, findings: [] as Finding[], counts_as_post_pr_review: false as const };
  if (!deps.repoQuality(o.repoUrl).review) return { ...base, status: "off", reason: `review is off for ${o.repoUrl || "this repo"} in fleet-repos.json` };
  const omitted = overReviewCap(o.files);
  if (omitted.length) return { ...base, status: "failed", reason: `the diff is over the review prompt's ${MAX_DIFF_CHARS} characters; unreviewed: ${omitted.join(", ")}. Split the change` };
  const reviewer = reviewerFor(builder);
  // Sol launches on this machine, so only this machine's readings count; Opus runs on the host whose readings are best.
  const local = deps.localHost?.() ?? null;
  const capacity = capacityLeft(deps.accounts(), reviewer.lane, deps.now(), reviewer.host ? undefined : local ? [local] : []);
  const depth = reviewDepth(lines, capacity.headroom);
  if (!depth) return { ...base, status: "deferred", reviewer: reviewer.lineage, worker: reviewer.worker, headroom: capacity.headroom, reason: `the ${reviewer.lane} lane has ${capacity.headroom}% left (under ${MIN_HEADROOM}%)${capacity.wakeAt ? `; it frees at ${capacity.wakeAt}` : ""}` };
  const effort = EFFORT[depth], timeoutMs = o.timeoutMs ?? 1_800_000;
  const argv = ["bun", join(import.meta.dir, "..", "..", "TOOLS", "Worker.ts"), reviewer.worker, "--slug", o.slug, "--cwd", o.work, "--mode", "audit", "--effort", effort, "--timeout-ms", String(timeoutMs), ...(reviewer.host ? ["--host", capacity.host ?? "auto"] : [])];
  const meta = { ...base, reviewer: reviewer.lineage, worker: reviewer.worker, depth, effort, headroom: capacity.headroom };
  const input = reviewTask(o.files, { builder, repo: o.repo, depth, answered: o.answered });
  const ask = async () => {
    const run = await deps.runWorker(argv, { cwd: o.work, timeoutMs: timeoutMs + 60_000, input });
    let reply: { verdict?: unknown; reason?: unknown; final_message?: unknown } = {};
    try { reply = JSON.parse(run.out.trim().split("\n").filter(Boolean).at(-1) ?? ""); } catch { /* handled below */ }
    return { run, reply, why: typeof reply.reason === "string" ? reply.reason : "" };
  };
  let { run, reply, why } = await ask();
  // Full boxes say nothing about the change. The wait is bounded so that a box that never frees still ends the run.
  for (let waits = 0; waits < ROOM_WAITS && run.code !== 0 && reply.verdict === "unavailable" && waitingForBox(why); waits++) {
    await (deps.sleep ?? Bun.sleep)(ROOM_WAIT_MS);
    ({ run, reply, why } = await ask());
  }
  if (run.code !== 0 || reply.verdict !== "success" || typeof reply.final_message !== "string") {
    return { ...meta, status: "failed", reason: `the ${reviewer.worker} review did not finish (exit ${run.code}${typeof reply.verdict === "string" ? `, verdict ${reply.verdict}` : ""}): ${why.slice(0, 300) || run.err.trim().slice(-200)}` };
  }
  const parsed = parseReview(reply.final_message);
  if (!parsed) return { ...meta, status: "failed", reason: "the review reply carried no findings JSON block" };
  return { ...meta, status: "reviewed", review_id: randomUUID(), verdict: parsed.verdict, findings: parsed.findings };
}

// ---------------------------------------------------------------------------------------------- simplify and fail-before

/** `focused-test` and `weakened-test` block the PR: either one lets a suite pass without running the tests it holds. */
export type SimplifyFinding = { kind: "marker" | "debug" | "focused-test" | "weakened-test" | "commented-code" | "duplicate-block"; file: string; line: number; text: string };

const SKIPPED_TEST = /\bx(?:it|test|describe|context|specify)\s*\(|\b(?:test|it|describe|suite|context|specify|bench)(?:\.\w+)*\.(?:skip|skipIf|runIf|todo|fixme)\b|\bthis\.skip\(\s*\)|@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.skip\(|@unittest\.skip|\bself\.skipTest\(/;
const NO_TESTS_KEY = /\bpassWithNoTests\b["']?\s*[:=]\s*true\b/i;
const NO_TESTS_FLAG = /--pass-?with-?no-?tests(?![\w-])(?:=(["']?)(\w*)\1)?/gi;
const SWALLOWED_TESTS = /\b(?:jest|vitest|mocha|pytest|playwright\s+test|bun\s+test|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test)\b[^|&;\n]*\|\|\s*(?:true\b|exit\s+0\b|:(?=\s|$|["'`]))/;
const PROSE = /\.(?:md|mdx|markdown|rst|adoc|txt)$/i;
/** Data a test reads. Nothing in it runs as a test or a runner option. */
const FIXTURE = /(?:^|\/)(?:__fixtures__|fixtures?|__snapshots__|testdata|test-data)\//i;
/** Source whose test declarations are read with strings and comments set aside. Other files carry runner commands and options. */
const SOURCE = /\.(?:[cm]?[jt]sx?|py)$/i;

const closing = (line: string, from: number, quote: string) => {
  for (let i = from; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line.startsWith(quote, i)) return i;
  }
  return -1;
};

/**
 * Each line of new-side source as code alone: comments dropped and string contents emptied, except strings used as object
 * keys. Block comments, template literals and Python triple quotes carry across lines.
 */
function sourceCode(lines: string[], python: boolean): string[] {
  let open = "";
  return lines.map((line) => {
    let out = "", i = 0;
    while (i < line.length) {
      if (open) {
        const end = open === "/*" ? line.indexOf("*/", i) : closing(line, i, open);
        if (end < 0) break;
        i = end + open.length;
        open = "";
        continue;
      }
      const c = line[i]!;
      if (python ? c === "#" : line.startsWith("//", i)) break;
      if (!python && line.startsWith("/*", i)) { open = "/*"; i += 2; continue; }
      const triple = python ? /^(?:"""|''')/.exec(line.slice(i, i + 3))?.[0] : undefined;
      const quote = triple ?? (c === '"' || c === "'" || (!python && c === "`") ? c : "");
      if (!quote) { out += c; i++; continue; }
      const end = closing(line, i + quote.length, quote);
      if (end < 0) {
        if (triple || quote === "`") open = quote;
        out += quote + quote;
        break;
      }
      const text = line.slice(i + quote.length, end);
      i = end + quote.length;
      out += /^\s*:/.test(line.slice(i)) ? quote + text + quote : quote + quote;
    }
    return out;
  });
}

/** What runs on each line of one side of the diff: code for source files, the command or setting with `#` comments dropped for the rest. */
function executable(f: DiffFile, side: "add" | "del" = "add"): Map<DiffLine, string> {
  const run = new Map<DiffLine, string>();
  if (PROSE.test(f.path) || FIXTURE.test(f.path)) return run;
  for (const hunk of f.hunks) {
    const lines = hunk.filter((l) => l.kind === side || l.kind === "ctx");
    const text = SOURCE.test(f.path) ? sourceCode(lines.map((l) => l.text), /\.py$/i.test(f.path))
      : lines.map((l) => l.text.replace(/(?:^|\s)#.*$/, ""));
    lines.forEach((l, i) => run.set(l, text[i]!.trim()));
  }
  return run;
}

/** A runner told to pass when it finds no tests. `--passWithNoTests=false` leaves the default. */
const passesWithNoTests = (command: string) =>
  NO_TESTS_KEY.test(command) || [...command.matchAll(NO_TESTS_FLAG)].some((m) => m[2] === undefined || !/^(?:false|0|no|off)$/i.test(m[2]));

/** Whether an added line lets the tests pass without running: a skipped, todo or pending case, or a runner told to pass with no tests or with failures. */
function weakensTests(path: string, run: string): boolean {
  if (!run) return false;
  if (SOURCE.test(path)) return (isTestPath(path) && SKIPPED_TEST.test(run)) || NO_TESTS_KEY.test(run);
  return passesWithNoTests(run) || SWALLOWED_TESTS.test(run);
}

/** A whole-line Playwright skip that compares a value with a fixed string, as in `test.skip(info.project.name !== 'wide', 'why');`. */
const CONDITIONAL_SKIP = /^test\.skip\(\s*[A-Za-z_$][\w$]*(?:\.[\w$]+)+\s*[!=]==?\s*(?:''|""|``)\s*(?:,\s*(?:''|""|``)\s*)?\);?$/;

/** Conditional skips on one side of a diff that open a test's own body. Under a hook or a loop the same line can skip other tests. */
function openingSkips(f: DiffFile, side: "add" | "del"): DiffLine[] {
  if (!isTestPath(f.path)) return [];
  let above = "";
  return [...executable(f, side)].filter(([l, run]) => {
    const opens = l.kind === side && CONDITIONAL_SKIP.test(run) && /^test\(.*=>\s*\{$/.test(above);
    above = run;
    return opens;
  }).map(([l]) => l);
}

/** Added skips that only moved: the same text left the top of another test body in this file, one for one. Deeper indentation can mean a new loop or condition around the test, so it counts as new. */
function movedSkips(f: DiffFile): Set<DiffLine> {
  const gone = openingSkips(f, "del"), indent = (l: DiffLine) => l.text.length - l.text.trimStart().length;
  return new Set(openingSkips(f, "add").filter((l) => {
    const at = gone.findIndex((old) => old.text.trim() === l.text.trim() && indent(l) <= indent(old));
    return at >= 0 && gone.splice(at, 1).length;
  }));
}

/** What a reviewer would ask to remove from the added lines of a diff: weakened or focused tests, leftover markers, debug output, commented-out code, repeated blocks. Pure. */
export function simplifyPass(files: DiffFile[]): SimplifyFinding[] {
  const out: SimplifyFinding[] = [], windows = new Map<string, { file: string; line: number }[]>();
  for (const f of files.filter((x) => !x.binary && !x.isDeleted)) {
    const test = isTestPath(f.path), adds = added(f), runs = executable(f), moved = movedSkips(f);
    for (const l of adds) {
      const t = l.text.trim(), run = runs.get(l) ?? "", at = (kind: SimplifyFinding["kind"]) => out.push({ kind, file: f.path, line: l.no, text: t.slice(0, 120) });
      if (weakensTests(f.path, run) && !moved.has(l)) at("weakened-test");
      else if (/\b(TODO|FIXME|XXX|HACK)\b/.test(t)) at("marker");
      else if (!test && /\bconsole\.log\(|^debugger\b/.test(t)) at("debug");
      else if (test && SOURCE.test(f.path) && /\b(?:test|it|describe)\.only\(/.test(run)) at("focused-test");
      else if (/^\/\/\s*(?:const|let|var|import|export|function|return|if|for|await)\b.*[;{(=]$/.test(t)) at("commented-code");
    }
    const long = adds.filter((l) => l.text.trim().length > 12);
    for (let i = 0; i + 3 <= long.length; i++) {
      const w = long.slice(i, i + 3);
      if (w[2]!.no - w[0]!.no !== 2) continue;
      const key = w.map((l) => l.text.trim()).join("\n");
      windows.set(key, [...(windows.get(key) ?? []), { file: f.path, line: w[0]!.no }]);
    }
  }
  for (const [key, at] of windows) if (at.length > 1) out.push({ kind: "duplicate-block", ...at[0]!, text: key.split("\n")[0]!.slice(0, 120) });
  return out;
}

/** `unproved`: the runner cannot name the changed cases one by one, so the file's exit codes are recorded but prove no case. */
export type FailBefore = { file: string; test?: string; proved: boolean; sabotage?: true; unproved?: true; notApplicable?: true; failedBefore: boolean | null; passedAfter: boolean | null; exitBefore?: number; exitAfter?: number; note?: string };
export type { TestRunner } from "./test-runner";

/**
 * Vitest reads its config only from the directory it starts in. A nested package with neither a config nor a plain vitest
 * script has its tests run by the package above it, whose config holds their environment and setup files.
 */
function vitestDir(work: string, nearest: string): string {
  const configured = (dir: string) => readdirSync(join(work, dir)).some(f => /^(?:vitest|vite)\.config\.[cm]?[jt]s$/.test(f));
  const scripted = (dir: string) => {
    try {
      return Object.values(JSON.parse(readFileSync(join(work, dir, "package.json"), "utf8")).scripts ?? {})
        .some(s => typeof s === "string" && s.split(/&&|\|\||;/).some(c => /\bvitest\b/.test(c) && !/\s--config\b/.test(c)));
    } catch { return false; }
  };
  if (configured(nearest) || scripted(nearest)) return nearest;
  for (let dir = nearest; dir !== "." && dir !== dirname(dir);) {
    dir = dirname(dir);
    if (configured(dir) && scripted(dir)) return dir;
  }
  return nearest;
}

/** Resolve from the test upwards, stopping at the checkout even when it has no manifest. */
function testTarget(work: string, file: string, text?: string) {
  if (text === undefined && file && existsSync(join(work, file))) text = readFileSync(join(work, file), "utf8");
  const hint = text ? importedRunner(file, text) : undefined;
  const imported = hint === "node" ? undefined : hint;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const manifest = join(work, dir, "package.json");
    if (existsSync(manifest)) {
      const runner = packageRunner(readFileSync(manifest, "utf8"), imported);
      return { dir: runner === "vitest" ? vitestDir(work, dir) : dir, runner, packaged: true };
    }
    if (dir === "." || dir === dirname(dir)) return { dir: ".", runner: imported ?? "bun", packaged: false };
  }
}

export function testRunner(work: string, file = ""): TestRunner {
  return testTarget(work, file).runner;
}

/** The command relative to the directory where the package runs it. */
export function testCommand(work: string, file: string, { dir, runner } = testTarget(work, file)): string[] {
  const path = relative(dir, file);
  return [...testRunners[runner], runner === "bun" ? "./" + path : path];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The call that carries a condition, as in `it.skipIf(!on)("saves", …)`, with parentheses nested up to three deep. */
const CONDITION = String.raw`\((?:[^()"'\x60]|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\x60(?:[^\x60\\]|\\.)*\x60|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*\)`;
const CONDITIONAL = String.raw`\.(?:if|[a-z]+If)${CONDITION}`;
const DECLARATION = new RegExp(String.raw`(?<!\.)\b(?:test|it)(?:\.(?:only|concurrent|serial|skip|todo|fixme|failing)|${CONDITIONAL})*\(\s*(["'\x60])((?:(?!\1)[^\\\n]|\\.)*)\1`);
const OPENS_CONDITIONAL = /(?<!\.)\b(?:test|it)(?:\.\w+)*\.(?:if|[a-z]+If)\b/;
/** `test.each(table)("name %s", …)` and its kin: one declaration, many cases, each named only once the table is applied. */
const PARAMETERIZED = new RegExp(String.raw`\b(?:test|it)(?:\.(?:only|concurrent|serial|sequential|skip|todo|failing)|${CONDITIONAL})*\.(?:each|for)\b`);
/** The named test declared on `lines[i]`, and the 1-based line of its title, which is the line a runner reports for a
 *  condition wrapped over several lines. */
function declarationAt(lines: string[], i: number): { match: RegExpExecArray; line: number } | undefined {
  const first = lines[i] ?? "";
  const text = OPENS_CONDITIONAL.test(first) ? lines.slice(i, i + 12).join("\n") : first;
  const match = DECLARATION.exec(text);
  if (!match || match.index >= first.length) return;
  const title = match.index + match[0].length - match[2]!.length - 2;
  return { match, line: i + text.slice(0, title).split("\n").length };
}
const declaresAt = (lines: string[], i: number) => !!declarationAt(lines, i) || PARAMETERIZED.test(lines[i] ?? "");
const INERT = /^\s*(?:$|import\b|\/\/|\/\*|\*)/;
// A group's opening line or bare closers belong to no case, least of all the one above them.
const FRAME = new RegExp(String.raw`^\s*(?:(?:test\.)?describe(?:\.(?:only|concurrent|serial|sequential|parallel|skip|todo|fixme)|${CONDITIONAL})*\(\s*["'\x60].*\{|[)}\]]+;?)\s*$`);

/** A title filled in when the test runs: a template with a value in it, or a string joined to something with `+`. */
const joined = (m: RegExpExecArray) => /^\s*\+/.test(m.input.slice(m.index + m[0].length));
/** The rest of a joined title as a pattern: its plain strings kept, everything else free. */
function joinedRest(m: RegExpExecArray): string {
  let rest = m.input.slice(m.index + m[0].length), pattern = "";
  for (let part; (part = /^\s*\+\s*(?:(["'])((?:(?!\1)[^\\\n]|\\.)*)\1|[\w$.]+)(?=\s*[+,])/.exec(rest)); rest = rest.slice(part[0].length))
    pattern += part[1] ? rustEscape(part[2]!.replace(/\\(.)/g, "$1")) : ".*";
  return (/^\s*,/.test(rest) ? pattern : pattern + ".*").replace(/(?:\.\*){2,}/g, ".*");
}
const computedTitle = (m: RegExpExecArray) => (m[1] === "`" && m[2]!.includes("${")) || joined(m);

export function declaredTestName(line: string) {
  const m = !PARAMETERIZED.test(line) && DECLARATION.exec(line);
  if (m && !computedTitle(m)) return m[2]!.replace(/\\(.)/g, "$1");
}

/** Every literal case name the file declares, once per declaration, including one whose title sits on the next line. */
function literalNames(text: string): string[] {
  const code = text.replace(/^\s*(?:\/\/|\/?\*).*$/gm, "");
  return [...code.matchAll(new RegExp(DECLARATION, "g"))]
    .filter(m => !computedTitle(m)).map(m => m[2]!.replace(/\\(.)/g, "$1"));
}

const DESCRIBE = new RegExp(String.raw`\bdescribe(?:${CONDITIONAL}|\.\w+)*\(\s*(["'\x60])((?:(?!\1)[^\\\n]|\\.)*)\1`);

/** The `describe` titles around a line, followed by their call parentheses. Undefined where one of them has no literal title. */
function suiteAt(lines: string[], line: number): string[] | undefined {
  const bare = sourceCode(lines.slice(0, line), false), open: { title?: string; depth: number }[] = [];
  let depth = 0;
  for (const [i, code] of bare.entries()) {
    if (/\bdescribe\b[.\w]*\(/.test(code)) {
      const m = DESCRIBE.exec(lines[i]!);
      open.push({ title: m && !(m[1] === "`" && m[2]!.includes("${")) ? m[2]!.replace(/\\(.)/g, "$1") : undefined, depth });
    }
    if (i === line - 1) break;
    depth += code.split("(").length - code.split(")").length;
    while (open.length && depth <= open.at(-1)!.depth) open.pop();
  }
  return open.every(s => s.title !== undefined) ? open.map(s => s.title!) : undefined;
}

/**
 * The test cases the diff adds or changes in one test file (`text` is the file after the change): the declaration on or
 * above each added line. `whole` when an added line belongs to no test whose name is a plain string;
 * one above every test counts only where a table can use it, or where the file has no named case to prove.
 */
export function changedCases(f: DiffFile, text: string): { cases: TestCase[]; whole: boolean } {
  const lines = text.split("\n"), cases = new Map<number, TestCase>();
  const imports = new Set<number>();
  let importing = false;
  for (const [i, line] of lines.entries()) {
    if (/^\s*import\b\s*(?:type\s+)?(?:[\w$]+\s*,\s*)?\{/.test(line)) importing = true;
    if (!importing) continue;
    imports.add(i + 1);
    if (/\bfrom\s*["']/.test(line)) importing = false;
  }
  let whole = false, top = false;
  const names = literalNames(text);
  for (const l of added(f)) {
    if (imports.has(l.no) || INERT.test(l.text) || FRAME.test(l.text)) continue;
    let at = l.no - 1;
    while (at >= 0 && !declaresAt(lines, at)) at--;
    const declared = at >= 0 && !PARAMETERIZED.test(lines[at]!) ? declarationAt(lines, at) : undefined;
    if (!declared || computedTitle(declared.match)) { if (at < 0) top = true; else whole = true; continue; }
    const name = declared.match[2]!.replace(/\\(.)/g, "$1");
    const shared = names.indexOf(name) !== names.lastIndexOf(name);
    cases.set(at + 1, { name, line: declared.line,...(shared && { shared, suite: suiteAt(lines, at + 1) }) });
  }
  return { cases: [...cases.values()], whole: whole || (top && (!cases.size || /\b(?:test|it|describe)(?:\.\w+)*\.(?:each|for)\b|\bfor\s*\(|\.forEach\(/.test(text))) };
}

const unavailable = "not run, deps unavailable";
type TestDeps = Pick<QualityDeps, "exec" | "boxTests" | "localApp">;

export const SABOTAGE_RETRY = 'Retry the test-only build with a valid "sabotage_patch" in the final JSON line. Supply a minimal git diff that applies to existing source and breaks the behavior under test.';

function validSabotage(patch: string, work: string): boolean {
  if (/^(?:(?:rename|copy) from |(?:new|deleted) file mode |(?:old|new) mode |--- \/dev\/null|\+\+\+ \/dev\/null)/m.test(patch)) return false;
  // Ask Git for the paths it would actually edit. The coordinator must never apply the sabotage.
  const result = spawnSync("git", ["apply", "--check", "--numstat", "-z", "--whitespace=nowarn", "-"], { cwd: work, input: patch, encoding: "utf8" });
  if (result.status !== 0) return false;
  const rows = result.stdout.split("\0").filter(Boolean);
  return rows.length > 0 && rows.every(row => {
    const path = /^\d+\t\d+\t(.+)$/.exec(row)?.[1];
    return path && !testAsset(path) && !isTestPath(path);
  });
}

function proof(file: string, c: TestCase | undefined, index: number, pair: Pair | undefined, sabotage: boolean, skip?: string): FailBefore {
  const id = { file, ...(c && { test: c.name }), ...(sabotage && { sabotage: true as const }) };
  if (!pair?.before) return { ...id, proved: false, failedBefore: null, passedAfter: null, note: skip ?? unavailable };
  const { before: b, after: a } = pair;
  const before = b.outcomes[index], after = a.outcomes[index];
  // A file's row has no outcome to read unless it stands for the file's generated cases.
  const judged = index >= 0;
  // A test that never reached the app checked nothing.
  const down = judged ? before === "unreachable" : !!b.unreachable;
  const unreached = "the app refused the connection without the change, so that run proves nothing";
  const failedBefore = down || (judged && (before == null || before === "mixed")) ? null : judged ? before === "failed" && b.code === 1 : b.code === 1;
  const passedAfter = judged ? after == null ? null : after === "passed" && a.code === 0 : a.code === 0;
  const base = { ...id, failedBefore, passedAfter, exitBefore: b.code, exitAfter: a.code };
  if (sabotage) {
    // An unrelated test or a load error can fail the file while the new assertion still passes.
    const note = !c ? "sabotage proof needs a named changed case. " + SABOTAGE_NAME
      : !passedAfter ? "the changed case did not pass after restoring the source"
      : down ? unreached
      : !failedBefore ? "the changed case did not fail with sabotage applied" : undefined;
    return { ...base, proved: !!c && failedBefore === true && passedAfter === true, ...(note && { note }) };
  }
  // A new or reshaped test file has no single changed case; the owner accepts the file failing without the fix and passing with it.
  if (!c) return failedBefore && passedAfter ? { ...base, proved: true, note: "file-level: failed without the change, passed with it" }
    : { ...base, proved: false, unproved: true, note: down ? unreached : `unproved: file-level exit ${b.code} without the change, ${a.code} with it` };
  const note = passedAfter === null ? `the runner did not report it with the change (exit ${a.code})`
    : !passedAfter ? `it failed with the change (exit ${a.code})`
    : down ? unreached
    : failedBefore === null && b.code === 1 && b.outcomes.every(o => o == null) ? "no case ran without the change. If the file imports something the change adds, load it with `await import(...)` inside the test"
    : before === "mixed" ? "tests that share this name disagree without the change, so none of them proves it. Give the case its own name"
    : failedBefore === null ? `the runner did not report it without the change (exit ${b.code})`
    : before === "flaky" ? "without the change it failed, then passed on a retry"
    : before === "failed" && !failedBefore ? `it failed without the change, but that run ended with exit ${b.code}`
    : !failedBefore ? "regression guard: passed without the change and with it" : undefined;
  return { ...base, proved: failedBefore === true && passedAfter === true, ...(note && { note }) };
}

const guards = (p: FailBefore) => p.failedBefore === false && !!p.passedAfter && !p.unproved && !p.sabotage && !/^(it failed )?without the change/.test(p.note ?? "");

const changedTest = (f: DiffFile) => isTestPath(f.path) && !f.isDeleted && !f.binary;
const TEST_NAME = /(?:^|[/._-])(?:test|spec|cy|e2e)\.[^/]+$|\.setup\.[^/]+$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/i;
const TEST_LIBRARY = /^(?!\s*import\s+type\b).*["'](?:vitest|bun:test|node:test|@jest\/globals|@playwright\/test|playwright\/test|cypress|mocha|ava|uvu|tape)["']/m;
// A regular expression's .test(value) is no test; a test registered through an object takes a title and a body.
const TEST_CALL = /(?<![.\w])(?:test|it|describe|suite|context|specify)(?:\s*(?:[.(<,;}]|$)|\s+as\b)|\.(?:test|it|describe)\s*\(\s*(["'`]).*?\1\s*,/m;
/** A module that imports Playwright only to serve other tests: it parses, runs nothing but declarations at its top level, and
 *  uses `test` only to read, skip, step or extend for a caller. Anything else could declare a test. */
function playwrightHelper(code: string, path: string): boolean {
  if (!/^\s*(?:import\b[^"';]*|\}\s*)from\s*["']@playwright\/test["']/m.test(code)) return false;
  let js: string;
  try { js = new Bun.Transpiler({ loader: /x$/i.test(path) ? "tsx" : "ts" }).transformSync(code); } catch { return false; }
  const names: string[] = [];
  const rest = js.replace(/^import \{([^}]*)\} from "@playwright\/test";$/gm, (_, list: string) => {
    for (const m of list.matchAll(/(?:^|,)\s*test(?:\s+as\s+(\w+))?\s*(?=,|$)/g)) names.push(m[1] ?? "test");
    return "";
  });
  if (TEST_LIBRARY.test(rest)) return false;
  let bare = rest.replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
  if (bare.split("\n").some(line => /^\S/.test(line) && !/^(?:import|export|const|let|var|function|async function|class)\b|^[}\])]/.test(line))) return false;
  for (const name of names) {
    bare = bare.replace(new RegExp(`(?<![.\\w])(?:${name}\\.(?:info|step|slow|setTimeout)(?=\\()|${name}\\.skip\\((?!\\s*["'\`])|(?:return|export const test =)\\s+${name}\\.extend\\b)`, "g"), "");
    if (new RegExp(`(?<![.\\w])${name}\\b`).test(name === "test" ? bare : bare.replace("export const test =", ""))) return false;
  }
  // A fixture module's own binding, such as adminTest, registers a test like the plain one.
  if (/(?<![.\w]|function )(?:test|\w*Test)(?:\.\w+)*\s*\(|\.(?:test|it|describe)\s*\([^()]*,/.test(bare)) return false;
  return !/(?<![.\w])(?:(?:test|it|describe|suite|specify)(?:\s*[.(<,;}]|$)|context\s*\()/m.test(bare);
}
const helperScript = (path: string) => /\.[cm]?[jt]sx?$/i.test(path) && !TEST_NAME.test(path) && !/(?:^|\/)(?:__tests__|cypress)\//i.test(path);
/** The file before the change, or null where the hunks don't place themselves in the new text. */
function textBefore(f: DiffFile, text: string): string | null {
  const lines = text.split("\n");
  for (const hunk of [...f.hunks].reverse()) {
    const kept = hunk.filter(l => l.kind !== "del");
    if (!kept.length || kept.some(l => lines[l.no - 1] !== l.text)) return null;
    lines.splice(kept[0]!.no - 1, kept.length, ...hunk.filter(l => l.kind !== "add").map(l => l.text));
  }
  return lines.join("\n");
}
const namesNoTest = (code: string | null, path: string) => code !== null &&
  (!TEST_LIBRARY.test(code) && !TEST_CALL.test(code.replace(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*/gm, "")) || playwrightHelper(code, path));
/** A setup or fixture module in a test folder: a script the runners' default patterns don't collect, and that neither loads a
 *  test library nor names a test global, before the change or after it, or a document or data file no runner can run. A
 *  settings file can change which tests run, so it still owes proof, as does anything less certain. */
const SETTINGS_FILE = /(?:^|\/)(?:\.[^/]*|package(?:-lock)?\.json|[jt]sconfig(?:\.[^/]*)?\.json|(?:[^/]*\.config|deno|(?:[^/]*[^a-z/])?(?:vitest|jest|playwright|cypress|mocha)(?:[^a-z/][^/]*)?)\.json)$/i;
const inertFile = (path: string) => !TEST_NAME.test(path) && (/\.md$/i.test(path) || /\.(?:json|csv|tsv|sql|xml)$/i.test(path) && !SETTINGS_FILE.test(path));
const testHelper = (f: DiffFile, text: string) => inertFile(f.path) || helperScript(f.path) && !!text &&
  namesNoTest(text, f.path) && namesNoTest(textBefore(f, text), f.path);
const removalOnly = (f: DiffFile) => f.hunks.some(h => h.some(l => l.kind === "del")) && !added(f).length;

/** The case's switched-off tests, when the base reports the very same tests with the very same ones off. A failing run
 *  excuses none: a hook that throws also reports its tests as skipped. */
function alreadyOff(pair: Pair | undefined, index: number): string[] | undefined {
  const now = pair?.after.off?.[index], base = pair?.base?.off?.[index];
  if (!now || !base || pair.after.code !== 0 || pair.base!.code !== 0 || JSON.stringify(now) !== JSON.stringify(base)) return;
  return now.filter(test => (JSON.parse(test) as unknown[]).at(-1) === "off");
}

/** Both gates consume the same after report. A file-level failure never proves an individual case. A waiver changes only the proof selection, never the patch or marker cases. */
export async function failBeforeProof(files: DiffFile[], work: string, deps: TestDeps,
  o: { run?: boolean; markers?: MarkerSelection; context?: BoxContext; waiver?: QualityResult["fail_before_waiver"]; sabotagePatch?: string; repo?: string } = {}): Promise<FailBefore[]> {
  const changed = files.filter(f => changedTest(f) && !(o.waiver && removalOnly(f)));
  const markers: MarkerSelection = o.markers ?? new Map();
  const paths = [...new Set([...changed.map(f => f.path), ...markers.keys()])];
  if (!paths.length) return [];
  const patch = (test: boolean) => Buffer.concat(files.filter(f => isTestPath(f.path) === test).map(f => f.raw)).toString();
  const changePatch = patch(false);
  const read = (file: string) => { try { return readFileSync(join(work, file), "utf8"); } catch { return ""; } };
  const helpers = new Set(changed.filter(f => testHelper(f, read(f.path))).map(f => f.path));
  const sabotage = !changePatch && changed.length > helpers.size;
  const source = sabotage ? o.sabotagePatch ?? "" : changePatch;
  const skip = o.run === false ? "not run: tests were turned off (--no-run-tests)"
    : sabotage && (!source || !validSabotage(source, work)) ? SABOTAGE_RETRY : undefined;
  const jobs: TestFile[] = [];
  const app = o.repo ? deps.localApp?.(o.repo) : undefined;
  const context = o.context ?? { checkout: work };
  const probes: { file: string; c?: TestCase; index: number; notApplicable?: string; beside?: boolean }[] = [];
  for (const file of paths) {
    const marker = markers.get(file), change = changed.find(f => f.path === file);
    const text = read(file);
    const target = marker?.target ?? testTarget(work, file, text);
    const { dir, runner, packaged } = target;
    const cases: TestCase[] = [];
    if (change && helpers.has(file)) {
      probes.push({ file, index: -1, notApplicable: "a helper or document that declares no test" });
    } else if (change && !packaged) {
      probes.push({ file, index: -1, notApplicable: "no package.json above the test in this checkout" });
    } else if (change) {
      const named = changedCases(change, text);
      for (const c of named.cases) probes.push({ file, c, index: cases.push(c) - 1 });
      if (!named.cases.length) probes.push({ file, index: -1 });
      // Changed lines outside the named cases, such as a test.each table, can only be judged through their file.
      // A file's exit code can come from an older test, so only a generated case can stand in here.
      else if (named.whole && !sabotage) probes.push({ file, index: cases.push({ name: "", line: 0, generated: literalNames(text) }) - 1, beside: true });
    }
    if (marker) {
      for (const c of marker.cases) if (!cases.some(t => t.line === c.line)) cases.push(c);
    }
    const before = !!change && packaged && !skip && !helpers.has(file);
    if (o.run !== false && (before || marker?.cases.length)) {
      const localApp = runner === "playwright" ? localCommandFor(file, app) : undefined;
      // With no patch to go by, nothing shows the change left the file alone.
      const untouched = !!marker?.cases.length && files.length > 0 && !files.some(f => f.path === file);
      jobs.push({ file, dir, runner, cases, before, ...(untouched && { untouched }), ...(localApp && { localApp }) });
    }
  }
  const boxed = jobs.length ? await deps.boxTests(context, {
    files: jobs, tests: patch(true), source: skip ? "" : source, ...(sabotage && !skip && { sabotage: true }),
  }) : [];
  // A box without the browser prerequisites judged nothing: every check carries the same loud line instead of a verdict.
  const missing = boxed && "prerequisite" in boxed ? prerequisiteLine(boxed.prerequisite) : undefined;
  const results = Array.isArray(boxed) ? boxed : null;
  const byFile = new Map(jobs.map((job, i) => [job.file, results?.[i]]));
  for (const job of jobs) {
    const marker = markers.get(job.file), t = marker?.test;
    if (!marker || !t?.cases) continue;
    const pair = byFile.get(job.file), r = pair?.after;
    if (!r) { t.note = missing ?? unavailable; continue; }
    const at = marker.cases.map(m => job.cases.findIndex(c => c.line === m.line));
    const outcomes = at.map(i => r.outcomes[i]);
    const off = at.map(i => alreadyOff(pair, i));
    t.exit = r.code;
    if (outcomes.includes("failed") || outcomes.includes("flaky") || outcomes.includes("mixed") || (r.code !== 0 && outcomes.every(Boolean))) { t.status = "fail"; t.tail = r.tail; }
    else if (outcomes.some((x, j) => !x && !off[j])) {
      t.note = `the runner's report does not show ${t.cases.filter((_, j) => !outcomes[j] && !off[j]).map(c => JSON.stringify(c)).join(", ")} as run (exit ${r.code})`;
      t.tail = r.tail;
    } else {
      t.status = "pass";
      const names = [...new Set(off.flatMap(ids => ids ?? []).map(id => JSON.stringify((JSON.parse(id) as string[])[0])))];
      if (names.length) t.note = `already off on main: ${names.join(", ")}`;
    }
  }
  const rows: FailBefore[] = [];
  for (const p of probes) {
    const row: FailBefore = p.notApplicable
      ? { file: p.file, proved: false, notApplicable: true, failedBefore: null, passedAfter: null, note: `not applicable: ${p.notApplicable}` }
      : proof(p.file, p.c, p.index, byFile.get(p.file), sabotage, skip ?? missing);
    // Beside named cases, the file's row counts only where it is the missing proof and the file did load without the change.
    if (p.beside && (!row.proved || rows.some(r => r.file === p.file && (r.proved || r.failedBefore === null)))) continue;
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------------------------- raised timeouts

export type TimeoutRaise = { file: string; line: number; form: string; before: number | null; after: number | null; unlimited: boolean; why: boolean; spawns: boolean; timingTable: boolean; allowed: boolean; text: string };

const N = String.raw`(\d[\d_]*(?:e\d+)?(?:\s*\*\s*\d[\d_]*)*)`;
// Order matters: the first form that matches a line is the one that line is counted as.
const FORMS: { form: string; re: RegExp }[] = [
  { form: "jest.setTimeout", re: new RegExp(String.raw`\bjest\.setTimeout\(\s*${N}`) },
  { form: "setDefaultTimeout", re: new RegExp(String.raw`\bsetDefaultTimeout\(\s*${N}`) },
  { form: "testTimeout", re: new RegExp(String.raw`\b(?:testTimeout|hookTimeout|teardownTimeout)["']?\s*[:=]\s*${N}`) },
  { form: "test.setTimeout", re: new RegExp(String.raw`\btest\.setTimeout\(\s*${N}`) },
  { form: "this.timeout", re: new RegExp(String.raw`\bthis\.timeout\(\s*${N}`) },
  { form: "--timeout", re: new RegExp(String.raw`--timeout[= ]\s*${N}`) },
  { form: "bunfig timeout", re: new RegExp(String.raw`^\s*timeout\s*=\s*${N}`) },
  { form: "timeout option", re: new RegExp(String.raw`\b(?:timeout|actionTimeout|navigationTimeout)["']?\s*:\s*${N}`) },
  { form: "trailing timeout argument", re: new RegExp(String.raw`(?:^\s*\}|\b(?:test|it)(?:\.\w+)*\(.*)\s*,\s*${N}\s*,?\s*\)\s*;?\s*(?:$|//|/\*)`) },
  { form: "test.slow", re: /\btest\.slow\(\s*\)/ },
];
const CONFIG_FILE = /(^|\/)((vitest|vite|jest|playwright)(\.[\w-]+)*\.config\.[cm]?[jt]s|bunfig\.toml|package\.json)$/i;
const SPAWNS = /\bBun\.(?:spawn|spawnSync|\$)\b|child_process|\b(?:execFile|execFileSync|execSync|spawnSync|spawn|fork|execa)\(|\bnew Worker\(|playwright|puppeteer|\bpage\.goto\(|chromium\.launch/;

const evalNumber = (expr: string): number => {
  const n = expr.split("*").reduce((product, part) => product * Number(part.replace(/_/g, "").trim()), 1);
  return n === 0 ? Infinity : n; // 0 turns the timeout off in jest, bun and Playwright
};
const formsOn = (text: string): { form: string; value: number }[] => {
  for (const { form, re } of FORMS) {
    const m = re.exec(text);
    if (m) return [{ form, value: form === "test.slow" ? Infinity : evalNumber(m.slice(1).find((g) => g !== undefined)!) }];
  }
  return [];
};
const OPEN_CALL = /\b(?:jest|test)\.setTimeout\(\s*$|\bsetDefaultTimeout\(\s*$|\bthis\.timeout\(\s*$|^\s*\},\s*$/;
/**
 * Hunk line `i` as the statement it is part of: a timeout call split over lines (`test.setTimeout(`, `60_000`, `)`) reads
 * as one, on the side (added or removed) of that line. The call is read where its first line changed; an unchanged
 * opening line hands it to the changed value line below it, so a raise is counted once either way.
 */
function statement(hunk: DiffLine[], i: number): string {
  const line = hunk[i]!, side = (j: number) => hunk[j]!.kind === "ctx" || hunk[j]!.kind === line.kind;
  const join = (from: number) => {
    const parts: string[] = [];
    for (let j = from; j < hunk.length && parts.length < 5; j++) {
      if (!side(j)) continue;
      parts.push(hunk[j]!.text);
      if (j > from && hunk[j]!.text.includes(")")) break;
    }
    return parts.join(" ");
  };
  if (OPEN_CALL.test(line.text)) return join(i);
  for (let j = i - 1, seen = 0; j >= 0 && seen < 4; j--) {
    if (!side(j)) continue;
    seen++;
    if (OPEN_CALL.test(hunk[j]!.text)) return hunk[j]!.kind === "ctx" ? join(j) : line.text;
    if (/[()]/.test(hunk[j]!.text)) break;
  }
  return line.text;
}
const DEFAULT_MS = (path: string, hunkText: string) => (/playwright/i.test(path + hunkText) ? 30_000 : 5_000);

/** A markdown table whose text has both a before and an after and at least two timings; with `about`, one that names one of those too. */
export function hasTimingTable(text: string, about: string[] = []): boolean {
  const tables: string[][] = [];
  let run: string[] = [];
  for (const line of [...text.split("\n"), ""]) {
    if (/^\s*\|/.test(line)) run.push(line.trim());
    else { if (run.length) tables.push(run); run = []; }
  }
  return tables.some((t) => {
    const all = t.join("\n");
    return t.length >= 3 && /^\|[\s:|-]+$/.test(t[1]!) && /before/i.test(all) && /after/i.test(all) && (all.match(/\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds|m|min)\b/gi)?.length ?? 0) >= 2 &&
      (!about.length || about.some((name) => name && all.includes(name)));
  });
}

const WHY = /^\s*(?:\/\/|#|\/\*+|\*)\s*.*(?:\bwhy:|\bbecause\b)\s*\S.{8,}/i;
/** Forms that set one test's limit; the rest (setDefaultTimeout, jest.setTimeout at the top, config, CLI) set the file's or the suite's. */
const PER_TEST = new Set(["test.setTimeout", "this.timeout", "timeout option", "trailing timeout argument", "test.slow"]);
const CONSTANT = new RegExp(String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*number\s*)?=\s*${N}\s*;?\s*$`);
const usedAsTimeout = (name: string) => new RegExp(String.raw`(?:\b(?:jest|test|vi)\.setTimeout|\bsetDefaultTimeout|\bthis\.timeout)\(\s*${name}\b|\b(?:testTimeout|hookTimeout|teardownTimeout|timeout|actionTimeout|navigationTimeout)\s*:\s*${name}\b|,\s*${name}\s*\)`);
const code = (lines: string[]) => sourceCode(lines, false).filter(l => !/^\s*(?:import\b|export\b.*\bfrom\b)/.test(l) && !/\brequire\(/.test(l)).join("\n");

function browserRuntime(path: string, lines: string[], body: string): boolean {
  if (/playwright/i.test(path) || /\b(?:test|it)(?:\.\w+)*\s*\([^)]*?,\s*(?:async\s*)?(?:function\s*)?\(\s*\{[^}]*\b(?:page|browser)\b/.test(body)) return true;
  const source = lines.join("\n");
  if (!/@playwright\/test|puppeteer/.test(source)) return false;
  try {
    const parser = new Bun.Transpiler({ loader: path.endsWith("x") ? "tsx" : "ts" });
    return parser.scanImports(source).some(i => i.path === "@playwright/test" || i.path === "puppeteer");
  } catch { return false; }
}

/** The file after the change as far as the diff shows it, each line at its own line number. */
function afterLines(f: DiffFile): string[] {
  const lines: string[] = [];
  for (const l of f.hunks.flat()) if (l.kind !== "del") lines[l.no - 1] = l.text;
  return Array.from(lines, (l) => l ?? "");
}

/** The text of the test declared on or above `line` (1-based) up to the next declaration: where a per-test raise must show its spawn. */
function testAround(lines: string[], line: number): string[] | null {
  let start = line - 1;
  while (start >= 0 && !declaresAt(lines, start)) start--;
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !declaresAt(lines, end)) end++;
  return lines.slice(start, end);
}

/**
 * Every test-timeout raise in the diff, for bun test, vitest, jest, mocha-style and Playwright forms, and a raised
 * numeric constant the file uses as a timeout. A raise is allowed only when the test it applies to spawns a process or
 * runtime (browser setup can be shared across the file) AND an adjacent added comment says why AND `evidence` (the run's
 * report text) holds a before/after timing table that names that test or its file; anything else is a violation, to be
 * fixed by splitting or speeding the test.
 */
export function timeoutRaises(files: DiffFile[], o: { evidence: string; read?: (path: string) => string | null }): TimeoutRaise[] {
  const out: TimeoutRaise[] = [];
  for (const f of files) {
    if (f.binary || f.isDeleted || !(isTestPath(f.path) && !inertFile(f.path) || CONFIG_FILE.test(f.path))) continue;
    const lines = o.read?.(f.path)?.split("\n") ?? afterLines(f);
    const body = code(lines);
    const browser = browserRuntime(f.path, lines, body);
    const fileSpawns = SPAWNS.test(body);
    const judge = (l: DiffLine, i: number, hunk: DiffLine[], form: string, before: number | null, value: number) => {
      const around = PER_TEST.has(form) ? testAround(lines, l.no) : null;
      const name = around && !PARAMETERIZED.test(around[0]!) ? declarationAt(around, 0)?.match[2] : undefined;
      const spawns = browser || (around ? SPAWNS.test(code(around)) : fileSpawns);
      const why = hunk.slice(Math.max(0, i - 3), i + 4).some((n) => n.kind === "add" && WHY.test(n.text));
      const timingTable = hasTimingTable(o.evidence, [basename(f.path), ...(name ? [name] : [])]);
      out.push({ file: f.path, line: l.no, form, before: before !== null && Number.isFinite(before) ? before : null, after: Number.isFinite(value) ? value : null, unlimited: !Number.isFinite(value),
        why, spawns, timingTable, allowed: why && spawns && timingTable, text: l.text.trim().slice(0, 140) });
    };
    for (const hunk of f.hunks) {
      const hunkText = hunk.map((l) => l.text).join("\n"), removed = hunk.flatMap((l, i) => l.kind === "del" ? formsOn(statement(hunk, i)).map((x) => ({ ...x, used: false })) : []);
      const constants = new Map(hunk.flatMap((l) => { const m = l.kind === "del" ? CONSTANT.exec(l.text) : null; return m ? [[m[1]!, evalNumber(m.slice(2).find((g) => g !== undefined)!)] as const] : []; }));
      hunk.forEach((l, i) => {
        if (l.kind !== "add") return;
        const constant = CONSTANT.exec(l.text);
        if (constant && constants.has(constant[1]!)) {
          const [, name] = constant, value = evalNumber(constant.slice(2).find((g) => g !== undefined)!), prior = constants.get(name!)!;
          if (value > prior && usedAsTimeout(escapeRe(name!)).test(lines.join("\n"))) judge(l, i, hunk, "named constant", prior, value);
          return;
        }
        for (const { form, value } of formsOn(statement(hunk, i))) {
          const prior = removed.find((r) => r.form === form && !r.used);
          if (prior) prior.used = true;
          const raised = prior ? value > prior.value : !f.isNew && value > DEFAULT_MS(f.path, hunkText);
          if (raised) judge(l, i, hunk, form, prior ? prior.value : null, value);
        }
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- markers

/** `quoted`: a role named in server code, or a code word in a render file, which tests use as a whole quoted string rather than as an ARIA role or a word. */
export type Marker = { kind: "string" | "role" | "testid" | "aria" | "data"; attribute?: string; value: string; file: string; line: number; movedTo?: string[]; quoted?: true };
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|html?|astro|py|rb|go|java|kts?|scala|php|cs|rs|swift|exs?)$|(?:^|\/)(?:locales?|i18n|lang|translations?)\/.+\.json$/i;
const DIRECTIVES = new Set(["utf-8", "use strict", "use client", "use server"]);
const LITERAL = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\\n$]|\\.|\$(?!\{))*)`/g;
const JSX_TEXT = /(?<!=)>([^<>{}=;]*[\p{L}\p{N}][^<>{}=;]*)</gu;
const RENDER_FILE = /\.(?:[jt]sx|vue|svelte|html?|astro)$/i;
const REACT_IMPORT = /\b(?:from\s*|import\s*|require\s*\(\s*)["']react["']/;
const JSX_LINE = /<\/?[A-Za-z][\w.-]*(?:\s|\/?>)|<>|^\s*\{[^{}]*(?:&&|\?)[^{}]*\}/;
const SENTENCE = /^\p{Lu}[\p{L}\p{M}\p{N}'’-]*(?:\s+[\p{L}\p{M}\p{N}'’-]+)+[.?!]?$/u;
const PROPERTY = /(?:^|[\s,{(])["']?([\w-]+)["']?\s*[:=]\s*\{?\s*$/;
const TESTID = /^(?:data-(?:test-?id|test|cy|qa)|testId)$/i;
const ARIA = /^(?:aria-[\w-]+|ariaLabel|label|placeholder|alt|title)$/;
const COPY = /^(?:okText|cancelText|buttonText|defaultMessage|caption|tooltip|message|description|content|heading|subtitle|helperText|errorMessage|emptyText)$/;
const UI_CALL = /(?:\b(?:confirm|alert|toast(?:\.\w+)?|setError)|\.(?:required|email))\s*\(\s*$/;
/** A literal compared with, assigned to, listed in or passed to something named for a role: `user.role === "admin"`, `roles: ["admin", …]`, `hasRole("admin")`. */
const ROLE_CONTEXT = /(?:(?<![A-Za-z])role|Role|ROLE)\w*\s*(?:\??\.\w+\s*)*(?:[!=]==?|[:=]|\(|\bin\b)?\s*(?:[[({]\s*(?:""\s*,\s*)*)?$/;
/** One lowercase token, such as a field name or an option: in code it is seldom the text on screen, and as a bare word it is in most tests. */
const CODE_WORD = /^[a-z](?![A-Z])[\w.-]*$/;
const COMPARED = /(?:[!=]==?|\bcase)\s*$/, COMPARED_AFTER = /^\s*[!=]==?/;
/** `type="…"` or a branch of `type={…}` on a tag. A variable named type is set with spaces round the sign. */
const TYPE_ATTRIBUTE = /(?:^|[\s<])type=(?:\{[^{}]*)?$/;
const HTML_TYPE = /^(?:button|submit|reset|text|number|checkbox|radio|date|time|month|week|datetime-local|email|password|search|tel|url|file|hidden|color|range|image)$/;
const QUIET = /^\s*(?:import\b|export\s+(?:type\s+)?(?:\*|\{)|\/\/|\*|\/\*)/;

function markersOn(file: string, line: DiffLine, before: string, next: string, react: boolean): Marker[] {
  const text = line.text;
  if (QUIET.test(text) || /\brequire\(/.test(text)) return [];
  const markers: Marker[] = [];
  const add = (kind: Marker["kind"], value: string, attribute?: string, quoted?: true) => {
    value = value.trim();
    if (value) markers.push({ kind, value, file, line: line.no, ...(attribute ? { attribute } : {}), ...(quoted && { quoted }) });
  };
  const locale = /\.json$/i.test(file);
  const render = RENDER_FILE.test(file) || react || (/\.[cm]?js$/i.test(file) && JSX_LINE.test(text));
  for (const m of text.matchAll(LITERAL)) {
    const value = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    const prefix = text.slice(0, m.index);
    if (/(?:^|[,{])\s*$/.test(prefix) && /^\s*:/.test(text.slice(m.index + m[0].length))) continue;
    if (locale) { add("string", value); continue; }
    const context = prefix.trim() ? prefix : before;
    const key = PROPERTY.exec(context)?.[1] ?? "";
    if (TESTID.test(key)) add("testid", value);
    else if (key.startsWith("data-")) add("data", value, key);
    else if (ARIA.test(key)) add("aria", value);
    else if (!render && ROLE_CONTEXT.test(context.replace(LITERAL, '""'))) add("role", value, undefined, true);
    else if (key === "role") add("role", value);
    else if (COPY.test(key) || UI_CALL.test(context) || />\s*\{\s*$/.test(context)
      || (key === "name" && [before, text, next].some((s) => /\b(?:href|to|path)\s*:/.test(s)))
      || SENTENCE.test(value)
      || ((key === "header" || key === "text") && /:\s*$/.test(context))) add("string", value);
    else if ((key && /<[\w.-]+\s[^<>]*$/.test(context)) || (render && value.length >= 3 && !DIRECTIVES.has(value))) {
      // A space inside the quotes means the word is joined to other text on screen.
      const code = CODE_WORD.test(m[1] ?? m[2] ?? m[3] ?? "");
      if (code && (COMPARED.test(context) || COMPARED_AFTER.test(text.slice(m.index + m[0].length))
        || (HTML_TYPE.test(value) && TYPE_ATTRIBUTE.test(context)))) continue;
      add("string", value, undefined, code || undefined);
    }
  }
  if (!locale) {
    // A .ts file holds no JSX, so `>…<` there is a generic type unless the line has an HTML tag.
    if (/\.[cm]?ts$/i.test(file) ? /<\/?\$\{|<\/[A-Za-z]|(?<![\w$])<(?!(?:string|number|boolean|void|never|unknown|any|object|null|undefined|bigint|symbol)\b)[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/.test(text) : render || /<[^<>]*>/.test(text)) {
      for (const m of text.matchAll(JSX_TEXT)) add("string", m[1]!);
    }
    if (/(?<!=)>\s*$/.test(before) && /^\s*</.test(next) && !/[<>{}]/.test(text)) add("string", text);
  }
  return markers;
}

// With --no-renames, pair only deletions and creations. A shared index filename needs
// its component folder. For a relocated component, compare the code around its copy.
function markerMoves(files: DiffFile[]) {
  const created = files.filter((f) => f.isNew);
  const moves = new Map<string, string[]>();
  const shape = (f: DiffFile) => f.hunks.flat().map((l) => l.text.replace(LITERAL, '""').replace(JSX_TEXT, "><").trim()).join("\n");
  for (const from of files) {
    if (!from.isDeleted) continue;
    const name = basename(from.path);
    const targets = created.filter((to) => basename(to.path) === name && (
      basename(dirname(from.path)) === basename(dirname(to.path))
      || (!/^index\./i.test(name) && shape(from) === shape(to))
    ));
    if (targets.length) moves.set(from.path, targets.map((to) => to.path));
  }
  return moves;
}

/** The lines with block comments blanked, so prose in a comment is never read as UI text. A comment the hunk doesn't close covers its first line only. */
function withoutComments<L extends DiffLine>(lines: L[]): L[] {
  const out = lines.map(l => ({ ...l }));
  for (let i = 0; i < out.length; i++) {
    for (let open = /(?:^|[\s{(;,>])\/\*/.exec(out[i]!.text); open; open = /(?:^|[\s{(;,>])\/\*/.exec(out[i]!.text)) {
      const from = open.index + open[0].length - 2, end = out.findIndex((l, j) => j >= i && l.text.indexOf("*/", j === i ? from + 2 : 0) >= 0);
      const head = out[i]!.text.slice(0, from);
      if (end < 0) { out[i]!.text = head; break; }
      const tail = out[end]!.text.slice(out[end]!.text.indexOf("*/", end === i ? from + 2 : 0) + 2);
      if (end === i) { out[i]!.text = head + tail; continue; }
      out[i]!.text = head;
      for (let j = i + 1; j < end; j++) out[j]!.text = "";
      out[end]!.text = tail;
    }
  }
  return out;
}

/** Keep each origin: identical labels in two modules can have different consumers. */
export function changedMarkers(files: DiffFile[], read?: (path: string) => string | null): Marker[] {
  const found = new Map<string, Marker>();
  const sources = files.filter((x) => !x.binary && SOURCE_FILE.test(x.path) && !isTestPath(x.path));
  const moves = markerMoves(sources), destinations = new Set([...moves.values()].flat());
  const identity = (m: Marker) => `${m.attribute ?? (m.kind === "role" ? "role" : "text")}\0${m.value}`;
  for (const f of sources) {
    const movedTo = moves.get(f.path);
    const react = /\.[cm]?js$/i.test(f.path) && (f.hunks.some((h) => h.some((l) => REACT_IMPORT.test(l.text)))
      || REACT_IMPORT.test(read?.(f.path) ?? ""));
    for (const hunk of f.hunks) {
      const side = (kind: "del" | "add") => withoutComments(hunk.filter((l) => l.kind === kind || l.kind === "ctx"))
        .flatMap((l, i, lines) => l.kind === kind ? markersOn(f.path, l, lines[i - 1]?.text ?? "", lines[i + 1]?.text ?? "", react) : []);
      const removed = side("del"), added = side("add");
      const record = (from: Marker[], other: Marker[]) => {
        const kept = new Set(other.map(identity));
        for (const m of from) {
          const key = `${m.file}\0${identity(m)}`;
          const prior = found.get(key);
          if (!kept.has(identity(m)) && (!prior || (prior.quoted && !m.quoted))) found.set(key, movedTo ? { ...m, movedTo } : m);
        }
      };
      record(removed, added);
      const replacement = hunk.some((l) => l.kind === "del") || destinations.has(f.path);
      record(replacement ? added : added.filter((m) => m.kind === "testid"), removed);
    }
  }
  return [...found.values()];
}

const rustEscape = (s: string) => s.replace(/[\\.+*?()|[\]{}^$#&\-~]/g, "\\$&");
function markerPattern(m: Marker): string {
  // Generic state values like "open" only identify a test together with their attribute.
  if (m.attribute) return String.raw`\b${rustEscape(m.attribute)}["']?\s*[=:,]\s*\{?\s*["']?${rustEscape(m.value)}(?:["'\]]|\s|$)`;
  if (m.quoted) return String.raw`["'\x60]${rustEscape(m.value)}["'\x60]`;
  if (m.kind === "role") return String.raw`(?:\brole\s*[=:]\s*["'{]*\s*["']?|getByRole\(\s*["'])${rustEscape(m.value)}\b`;
  // Fold phrases and explicit /label/i assertions, but keep Name distinct from a name: option.
  if (/^\w+$/.test(m.value)) return String.raw`(?:\b${m.value}\b|/\^?(?i:${m.value})\$?/[dgimsuvy]*i[dgimsuvy]*\b)`;
  const literal = rustEscape(m.value);
  return /\S\s+\S/.test(m.value) ? `(?i:${literal})` : literal;
}
/** Not a line, so it never merges with the case that stands for a file's computed titles at line 0. */
const WHOLE_FILE = -1;
/** The title handed to the call a table returns, and the parts of a title filled in when the test runs. */
const TABLE_TITLE = /[)`]\s*\(\s*(["'`])((?:(?!\1)[^\\]|\\.)*)\1/;
const COMPUTED = /\$\{[^}]*\}|%[a-zA-Z#$%]|\$[\w#][\w.]*/;
const TEST_GLOBS = ["*.test.*", "*.spec.*", "*.cy.*", "*.e2e.*", "*.feature", "**/e2e/**", "**/e2e-tests/**", "**/tests/**", "**/test/**", "**/__tests__/**", "**/cypress/**", "**/playwright/**"];
/** Test code only: the folder globs also match a README or notes kept beside the tests, which are never searched. */
const TEST_SCRIPT = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|feature)$/i;

/** rg itself when it is on PATH; else the Claude Code binary, which carries rg and runs as it when argv0 is rg. */
export function ripgrep(env: NodeJS.ProcessEnv = process.env): { argv: string[]; env: Record<string, string> } {
  const onPath = Bun.which("rg", { PATH: env.PATH ?? "" });
  if (onPath) return { argv: [onPath], env: {} };
  if (env.CLAUDE_CODE_EXECPATH) return { argv: [env.CLAUDE_CODE_EXECPATH], env: { ARGV0: "rg" } };
  throw new Error("rg is not on PATH and CLAUDE_CODE_EXECPATH is not set");
}

/** `cases`: the test cases that use a marker, which the runner's own report must show as run and passed. */
export type TestUse = { file: string; markers: string[]; command: string[]; cases?: string[]; status: "pass" | "fail" | "not-run" | "left-for-mac"; exit?: number; tail?: string; note?: string };

/**
 * The cases in a test file that use a marker on `lines` (1-based): the test declared on or above each line, or every
 * test in the file when a line sits above them all (a shared helper or fixture). A table or loop makes its names when it
 * runs, so a line in one picks the tests whose names fit its title. Null when the file declares none. Pure.
 */
export function markerCases(text: string, lines: number[]): TestCase[] | null {
  const all = text.split("\n"), declared = new Map<number, TestCase>(), generated = literalNames(text);
  const free = (title: string, value: RegExp) => title.split(value).map(rustEscape).join(".*");
  const computed = (line: number, title?: string, pattern = title === undefined ? undefined : free(title, COMPUTED)): TestCase =>
    ({ name: title ?? "every test with a computed name", line, generated, ...(pattern !== undefined && { pattern }) });
  all.forEach((l, i) => {
    if (PARAMETERIZED.test(l)) {
      const end = all.findIndex((_, j) => j > i && declaresAt(all, j));
      declared.set(i + 1, computed(i + 1, TABLE_TITLE.exec(all.slice(i, end < 0 ? undefined : end).join("\n"))?.[2]?.replace(/\\(.)/g, "$1")));
      return;
    }
    const d = declarationAt(all, i);
    if (!d) return;
    const m = d.match, name = m[2]!.replace(/\\(.)/g, "$1");
    declared.set(i + 1, computedTitle(m)
      ? computed(d.line, name, (m[1] === "`" ? free(name, /\$\{[^}]*\}/) : rustEscape(name)) + (joined(m) ? joinedRest(m) : "")) : { name, line: d.line });
  });
  const picked = new Map<number, TestCase>();
  for (const line of lines) {
    let at = line;
    while (at > 0 && !declared.has(at)) at--;
    if (at === 0) { for (const [n, c] of declared) picked.set(n, c); continue; }
    picked.set(at, declared.get(at)!);
  }
  return picked.size ? [...picked.values()] : null;
}

// Older quality reports can contain a truncated selection with partial and matched.
type MarkerCoverage = { tests: TestUse[]; partial?: true; matched?: number };

/** Keep every in-scope file in the report until each selected case has proof it passed. */
type MarkerSelection = Map<string, { test: TestUse; cases: TestCase[]; target: ReturnType<typeof testTarget> }>;

async function selectMarkers(markers: Marker[], work: string, deps: Pick<QualityDeps, "exec">, o: { run: boolean; rg?: ReturnType<typeof ripgrep> }) {
  const selected: MarkerSelection = new Map();
  if (!markers.length) return selected;
  const rg = o.rg ?? ripgrep();
  const search = async (args: string[]) => {
    const found = await deps.exec([...rg.argv, ...args, "--glob", "!**/node_modules/**", "--", "."], { cwd: work, env: rg.env, timeoutMs: 120_000 });
    if (found.code > 1) throw new Error(`rg failed (exit ${found.code}): ${found.err.trim().slice(-300)}`);
    return found.out;
  };
  // Return paths only. A common label can exhaust the exec buffer with matching lines alone.
  const patterns = markers.map((m) => ({ ...m, regex: new RegExp(markerPattern(m)) }));
  const found = await search(["--files-with-matches", "--case-sensitive", "--null", "--no-messages", ...TEST_GLOBS.flatMap((g) => ["--glob", g]),
    ...[...new Set(markers.map(markerPattern))].flatMap((p) => ["-e", p])]);
  if (!found) return selected;
  const files = found.split("\0").filter(Boolean).map((p) => p.replace(/^\.\//, "")).filter((p) => TEST_SCRIPT.test(p)).sort();
  const moves = new Map<string, string[]>();
  for (const m of markers) if (m.movedTo) moves.set(m.file, m.movedTo);
  const inScope = await markerScope(work, [...new Set(markers.map((m) => m.file))], files, search, moves);
  const uses = new Map<string, { text: string; values: Set<string>; lines: number[]; whole?: true }>();
  for (const file of files) {
    const local = patterns.filter((m) => inScope(m.file, file));
    if (!local.length) continue;
    const text = readFileSync(join(work, file), "utf8");
    const values = new Set<string>(), lines: number[] = [];
    for (const [i, line] of text.split("\n").entries()) {
      for (const m of local) {
        if (!m.regex.test(line)) continue;
        values.add(m.value);
        if (lines.at(-1) !== i + 1) lines.push(i + 1);
      }
    }
    if (lines.length) uses.set(file, { text, values, lines });
  }
  // A helper runs only through the tests that import it. One that no test imports, or that a file which may hold tests
  // under another name imports, stays listed as not run.
  const customTest = (text: string) => /(?<![.\w]|function )\w*Test(?:\.\w+)*\s*\(/.test(text);
  const declaresNone = (file: string, text: string) => namesNoTest(text, file) && !customTest(text);
  const helpers = [...uses].filter(([file, use]) => helperScript(file) && !customTest(use.text)).map(([file]) => file);
  if (helpers.length) for (const [helper, importers] of await importersOf(work, helpers, search)) {
    const texts = new Map([...importers].map((file) => [file, readFileSync(join(work, file), "utf8")]));
    const tests = [...importers].filter((file) => TEST_NAME.test(file) && !/\.setup\.[^/]+$/i.test(file)).sort();
    if ([...importers].some((file) => !tests.includes(file) && isTestPath(file) && !declaresNone(file, texts.get(file)!))) continue;
    for (const file of tests) {
      const use = uses.get(file) ?? { text: texts.get(file)!, values: new Set<string>(), lines: [] };
      for (const value of uses.get(helper)!.values) use.values.add(value);
      use.lines.unshift(0); // above every declaration: any test in the file can use the helper
      if (!declaresNone(helper, uses.get(helper)!.text)) use.whole = true; // the helper's own tests appear under this file
      uses.set(file, use);
    }
    if (tests.length) uses.delete(helper);
  }
  for (const [file, { text, values, lines, whole }] of [...uses].sort(([a], [b]) => a < b ? -1 : 1)) {
    const target = testTarget(work, file, text);
    const test: TestUse = { file, markers: [...values], command: testCommand(work, file, target), status: "not-run" };
    const cases = !o.run ? null : whole
      ? [{ name: "every test in the file", line: WHOLE_FILE, generated: [] }, ...markerCases(text, lines.filter(Boolean)) ?? []] : markerCases(text, lines);
    if (cases) test.cases = cases.map(c => c.name);
    else if (o.run) test.note = "no test case that uses the marker has a name a runner report can show";
    selected.set(file, { test, target, cases: cases ?? [] });
  }
  return selected;
}

export async function testsUsingMarkers(markers: Marker[], work: string, deps: TestDeps, o: { run: boolean; rg?: ReturnType<typeof ripgrep> }): Promise<{ markers: Marker[] } & MarkerCoverage> {
  const selected = await selectMarkers(markers, work, deps, o);
  await failBeforeProof([], work, deps, { run: o.run, markers: selected });
  return { markers, tests: [...selected.values()].map(m => m.test) };
}

// ---------------------------------------------------------------------------------------------- the run

export type QualityResult = {
  at: string; ok: boolean; patch_sha256: string; retry?: string;
  sabotage_patch?: string;
  /** The box lacked what the browser tests need: neither a pass nor a failed build. */
  prerequisite?: string;
  review: DiffReview; simplify: SimplifyFinding[]; fail_before: FailBefore[];
  fail_before_waiver?: { key: string; quote: string };
  timeouts: { raises: TimeoutRaise[]; violations: TimeoutRaise[] };
  markers: { changed: Marker[] } & MarkerCoverage;
  pr_body: string;
};

export type QualityInput = {
  patch: Uint8Array; work: string; builderModel: string; evidence: string; repo: string; repoUrl: string; slug: string;
  sabotagePatch?: string;
  runId?: string;
  responses?: Response[]; priorReview?: DiffReview; runTests?: boolean; host?: string; checkout?: string; from?: string;
};

const partialSummary = (m: MarkerCoverage) => `Partial marker coverage with ${m.tests.length} of ${m.matched} matching test files selected`;

/** GitHub refuses a PR body over 65,536 characters. Past this length, passing marker tests are named without their cases. */
const MARKER_TABLE_LIMIT = 20_000;

export function prBody(r: Omit<QualityResult, "pr_body" | "ok" | "at" | "patch_sha256">): string {
  const lines = [QUALITY_HEADING, ""];
  const rv = r.review;
  lines.push("### Cross-lineage review", "",
    rv.status === "off" ? `Off: ${rv.reason}.`
      : rv.status === "reviewed" ? `${rv.reviewer} lane (${rv.worker}, ${rv.depth} depth, ${rv.changedLines} changed lines) reviewing ${rv.builder}-built work: **${rv.verdict}**, ${rv.findings.length} finding${rv.findings.length === 1 ? "" : "s"}.`
        : `${rv.status}: ${rv.reason}.`,
    "This review is not one of the two post-PR reviews.");
  if (rv.findings.length) lines.push("", "| id | severity | where | finding | status | answer |", "|---|---|---|---|---|---|",
    ...rv.findings.map(f => findingRow(answerAdvisory(f))));
  if (rv.answered?.length) lines.push("", "Answers to the previous review", "",
    ...rv.answered.map(f => `- ${f.id} ${cell(f.summary)} — ${cell(f.note!)}`));
  if (rv.fixed?.length) lines.push("", "Fixed since the previous review, which this re-review no longer reports:", "",
    ...rv.fixed.map((f) => `- ${f.severity}: ${cell(f.summary)} (${cell(f.note ?? "")})`));
  lines.push("", "### Simplify pass", "", r.simplify.length ? r.simplify.map((s) => `- ${s.kind}: ${s.file}:${s.line} \`${s.text.replace(/`/g, "'")}\``).join("\n") : "Nothing to remove from the added lines.");
  lines.push("", "### Fail-before proof", "");
  const waiver = r.fail_before_waiver;
  if (waiver) lines.push("fail-before waived by the principal for removal-only test changes", "", `> ${waiver.quote}`, "");
  if (!waiver && !r.fail_before.length) lines.push("No new or changed test files.");
  const header = r.fail_before.some(p => p.sabotage) ? "| test | fails with sabotage | passes after restoring source |" : "| test | fails without the change | passes with it |";
  if (r.fail_before.length) lines.push(header, "|---|---|---|", ...r.fail_before.map((p) => p.notApplicable ? `| ${cell(p.file)} | not applicable | — |` : `| ${cell(`${p.file}${p.test !== undefined ? ` > ${p.test}` : ""}`)} | ${p.unproved ? "**unproved** (file level)" : p.failedBefore === null ? "not run" : p.failedBefore ? `yes (exit ${p.exitBefore})` : guards(p) ? "regression guard" : "**no**"} | ${p.unproved ? "**unproved** (file level)" : p.passedAfter === null ? "not run" : p.passedAfter ? "yes" : "**no**"} |`));
  for (const p of r.fail_before.filter(x => x.note && !guards(x))) lines.push("", `${p.file}${p.test ? ` > ${p.test}` : ""}: ${p.note!.split("\n")[0]}`);
  lines.push("", "### Test timeouts", "", r.timeouts.raises.length
    ? r.timeouts.raises.map((t) => `- ${t.file}:${t.line} ${t.form} ${t.before ?? "unset"} → ${t.unlimited ? "no limit" : t.after}: ${t.allowed ? "allowed (spawns a process, why line, timing table)" : `**violation** (${[!t.spawns && "no spawn", !t.why && "no why line", !t.timingTable && "no before/after timing table"].filter(Boolean).join(", ")}); split or speed the test instead`}`).join("\n")
    : "No raised timeouts.");
  lines.push("", "### Tests that use a changed string, role or data marker", "");
  if (r.markers.partial) lines.push(`**${partialSummary(r.markers)}**`, "");
  if (!r.markers.tests.length) lines.push(r.markers.changed.length ? `No in-scope test file uses any of the ${r.markers.changed.length} changed markers.` : "No UI markers changed.");
  else {
    const row = (t: TestUse) => `| ${t.file} | ${cell(t.markers.map((m) => `\`${m}\``).join(", "))} | \`${t.command.join(" ")}\` | ${t.status}${t.exit ? ` (exit ${t.exit})` : ""}${t.cases?.length ? `; cases ${cell(t.cases.join(", "))}` : ""}${t.note ? `: ${cell(t.note)}` : ""} |`;
    let rows = r.markers.tests.map(row);
    if (rows.join("\n").length > MARKER_TABLE_LIMIT) {
      const plain = (t: TestUse) => t.status === "pass" && !t.note;
      const passed = r.markers.tests.filter(plain);
      rows = r.markers.tests.filter(t => !plain(t)).map(t => row(t.status === "fail" ? t : { ...t, cases: undefined }));
      // The post-merge check picks its tests from the file names in this body.
      if (passed.length) lines.push(`${passed.length} more test files pass: ${passed.map(t => t.file).join(", ")}`, "");
    }
    if (rows.length) lines.push("| test | markers | run | result |", "|---|---|---|---|", ...rows);
  }
  return lines.join("\n") + "\n";
}

export async function runQuality(i: QualityInput, deps: QualityDeps): Promise<QualityResult> {
  const files = parsePatch(i.patch), patch_sha256 = sha256(i.patch), responses = i.responses ?? [];
  const matchingUnits = () => new Ledger(ledgerFile()).peek().filter(u => u.key.toLowerCase().startsWith(`${i.repo.toLowerCase()}#`) && u.attempts.some(a => a.runId === i.runId));
  const units = i.runId && files.some(f => changedTest(f) && removalOnly(f)) ? matchingUnits() : undefined;
  // Run ids are unique within a unit. An ambiguous build cannot inherit a waiver.
  const waiver = units?.length === 1 && units[0]?.failBeforeWaiver
    ? { key: units[0].key, quote: units[0].failBeforeWaiver.quote } : undefined;
  const read = (p: string) => { try { return readFileSync(join(i.work, p), "utf8"); } catch { return null; } };
  const raises = timeoutRaises(files, { evidence: i.evidence, read });
  const run = i.runTests ?? true, changed = changedMarkers(files, read);
  const markers = await selectMarkers(changed, i.work, deps, { run });
  const macTests = deps.macTests?.(i.repo), paths = files.map(f => f.path), boxed: MarkerSelection = new Map();
  for (const [file, m] of markers) {
    if (leftForMac(macTests, file, paths)) Object.assign(m.test, { status: "left-for-mac", note: "not run here, run it on the Mac" } satisfies Partial<TestUse>);
    else boxed.set(file, m);
  }
  const sabotage = i.sabotagePatch ?? reportField(i.evidence, "sabotage_patch");
  const sabotagePatch = typeof sabotage === "string" ? sabotage : undefined;
  const fail_before = await failBeforeProof(files, i.work, deps, { run, markers: boxed, waiver, sabotagePatch, repo: i.repo,
    context: { checkout: i.checkout ?? i.work, base: i.from, host: i.host } });
  const retryProof = fail_before.some(p => p.note === SABOTAGE_RETRY);
  // A review read one patch; after a fix the bytes differ and it is read again, under a new review id.
  const prior = i.priorReview;
  const reuse = prior?.status === "reviewed" && prior.patch_sha256 === patch_sha256 && Boolean(prior.review_id);
  const answered = reuse ? prior.answered : prior && applyResponses(prior, responses).filter(f => f.status === "rebutted");
  const fresh: DiffReview = reuse ? prior! : retryProof
    ? { status: "deferred", reason: SABOTAGE_RETRY, builder: lineageOf(i.builderModel), changedLines: changedLines(files), findings: [], counts_as_post_pr_review: false, patch_sha256 }
    : { ...await reviewDiff({ files, work: i.work, builderModel: i.builderModel, repo: i.repo, repoUrl: i.repoUrl, slug: i.slug, answered }, deps), patch_sha256 };
  const fixed = reuse ? prior!.fixed ?? [] : fixedSince(prior, fresh, responses);
  const findings = applyResponses(fresh, responses);
  const review: DiffReview = { ...fresh, findings: findings.map(f => answerAdvisory(f)), fixed: fixed.length ? fixed : undefined, answered: answered?.length ? answered : undefined };
  const tests = [...markers.values()].map(m => m.test);
  const checks = [...fail_before, ...tests];
  const prerequisite = checks.find(p => p.note?.startsWith(PREREQUISITE))?.note;
  const retry = prerequisite ? undefined : retryProof ? SABOTAGE_RETRY
    : review.status === "deferred" ? reviewProblems(review)[0]
    : checks.some(p => p.note === unavailable) ? unavailable : undefined;
  const parts = { ...(prerequisite && { prerequisite }), ...(retry && { retry }), review, simplify: simplifyPass(files), fail_before, ...(waiver && { fail_before_waiver: waiver }),
    ...(sabotagePatch && fail_before.some(p => p.sabotage) && { sabotage_patch: sabotagePatch }),
    timeouts: { raises, violations: raises.filter((t) => !t.allowed) }, markers: { changed, tests } };
  return { at: new Date(deps.now()).toISOString(), ok: !qualityProblems(parts).length, patch_sha256, ...parts, pr_body: prBody(parts) };
}

// ---------------------------------------------------------------------------------------------- `fleet quality <run-dir>`

/** The run's report: the one `<agent>-result.json` in the run folder (Fleet's own retry results excluded), or the one named by --agent. */
export function reportFileFor(runDir: string, agent?: string): string {
  if (agent) return join(runDir, `${agent.toLowerCase()}-result.json`);
  const found = readdirSync(runDir).filter((n) => /-result\.json$/.test(n) && !n.startsWith("fleet-"));
  if (found.length !== 1) throw new Error(`${runDir} holds ${found.length} run reports (${found.join(", ") || "none"}); name one with --agent <name>`);
  return join(runDir, found[0]!);
}

/** `<agent>-quality.json` beside `<agent>-result.json`. The report stays byte for byte as the run published it, which reattach checks. */
export const qualityFileFor = (reportFile: string): string => reportFile.replace(/-result\.json$/, "-quality.json");

/** Writes the result beside the run report. Nothing in the report itself changes. */
export function writeQuality(reportFile: string, result: QualityResult): string {
  const json = JSON.stringify(result) + "\n";
  if (textHoldsSecret(Buffer.from(json))) throw new Error("credential-shaped value in the quality result; nothing was written");
  const file = qualityFileFor(reportFile);
  writeFileNoFollow(file, json, { durable: true });
  return file;
}

function priorQuality(reportFile: string): QualityResult | undefined {
  try { return JSON.parse(readFileSync(qualityFileFor(reportFile), "utf8")); } catch { return undefined; }
}

function readResponses(runDir: string): Response[] {
  const file = join(runDir, "review-responses.json");
  if (!existsSync(file)) return [];
  const j = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(j)) throw new Error(`${file} must be a list of {review_id, patch_sha256, id, status: fixed|rebutted, note}, each naming the review it answers`);
  return j;
}

/** The build location is in the lane's Fleet checkpoint, not the model's final message. */
export function buildLocation(runDir: string, agent: string) {
  for (const name of [`fleet-run-${agent}.json`, "fleet-run.json"]) {
    try {
      const record = JSON.parse(readFileSync(join(runDir, name), "utf8"));
      if (record.settings?.agent && record.settings.agent.toLowerCase() !== agent) continue;
      return { host: record.host as string | undefined, git: record.staged?.git as { root: string; base: string } | undefined };
    } catch { /* Older runs may have no checkpoint. */ }
  }
  return {};
}

async function originOf(dir: string, exec: Exec): Promise<string> {
  const r = await exec(["git", "-C", dir, "config", "--get", "remote.origin.url"], { cwd: dir });
  return r.code === 0 ? r.out.trim() : "";
}

function reportField(message: string, field: string): unknown {
  for (const line of message.trim().split("\n").reverse()) {
    try {
      const value = JSON.parse(line)?.[field];
      if (value !== undefined) return value;
    } catch { /* prose */ }
  }
}

function lineageSabotage(message: string, builtOn: string[] = []): string | undefined {
  const current = reportField(message, "sabotage_patch");
  if (typeof current === "string") return current;
  for (const patch of builtOn.toReversed()) {
    const file = patch.replace(/-run\.patch$/, "-result.json");
    // Synthetic merge and dependency patches have no builder report.
    if (file === patch || !existsSync(file)) continue;
    const prior = reportField(JSON.parse(readFileSync(file, "utf8")).final_message ?? "", "sabotage_patch");
    if (typeof prior === "string") return prior;
  }
}

/** Bind the worker's short IDs to the review that supplied its repair brief. */
function repairResponses(message: string, prior?: DiffReview): Response[] {
  if (!prior?.review_id || !prior.patch_sha256) return [];
  const rows = reportField(message, "review_responses");
  if (!Array.isArray(rows)) return [];
  return rows.flatMap(r => r && prior.findings.some(f => f.id === r.id && f.status === "open") &&
      (r.status === "fixed" || r.status === "rebutted") && typeof r.note === "string" && r.note.trim()
      ? [{ review_id: prior.review_id!, patch_sha256: prior.patch_sha256!, id: r.id, status: r.status, note: r.note.trim() }] : []);
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]*\/[\w.][\w.-]*$/;

const VALUED = ["--patch", "--work", "--agent", "--repo", "--checkout", "--base"];
const USAGE = "usage: fleet quality <run-dir> [--checkout <dir> --base <branch>] [--patch <file>] [--work <dir>] [--agent <name>] [--repo <origin url>] [--rereview] [--no-run-tests] [--json]";

/** Store console output once per invocation, outside the PR evidence and the case summaries. */
function withRunNotes(reportFile: string, run: BoxTests): BoxTests {
  return async (context, plan) => {
    const results = await run(context, plan);
    if (results && !Array.isArray(results)) {
      const line = prerequisiteLine(results.prerequisite);
      if (textHoldsSecret(Buffer.from(line))) throw new Error("credential-shaped value in the test output; nothing was written");
      writeFileNoFollow(qualityFileFor(reportFile).replace(/\.json$/, ".log"), line + "\n", { mode: 0o600, durable: true });
    } else if (results) {
      const notes = results.flatMap(({ before, after, base }, i) => {
        const { file, runner, dir } = plan.files[i]!;
        const phase = (label: string, result: Sample) =>
          `## ${file} (${runner} in ${dir}, ${label}, exit ${result.code})\n${result.output ?? result.tail}\n`;
        return [...(before ? [phase("before", before)] : []), phase("after", after), ...(base ? [phase("base", base)] : [])];
      }).join("\n");
      if (textHoldsSecret(Buffer.from(notes))) throw new Error("credential-shaped value in the test output; nothing was written");
      writeFileNoFollow(qualityFileFor(reportFile).replace(/\.json$/, ".log"), notes, { mode: 0o600, durable: true });
    }
    return results;
  };
}

/** The patch the run handed back beside its report, else an older run's `run.patch`. */
const handedBackPatch = (runDir: string, reportFile: string) => existsSync(runPatchFor(reportFile)) ? runPatchFor(reportFile) : join(runDir, "run.patch");

export type RunJudgment = { result: QualityResult; written: string; recorded: string | null; repo: string; published: Published | null };

/**
 * The gates on one finished run, as `fleet quality` runs them. With `checkout` and `base` it judges that checkout's HEAD
 * against the tip of `base`, both as SHAs, in a scratch clone of exactly HEAD; the builder is the run in `runDir`, whose
 * handed-back patch (`<agent>-run.patch`, or `patch`) must be that HEAD. Only then is the result recorded as the PR
 * evidence `fleet policy open-pr` requires. Without them it judges the run's patch in `work`. `builtOn`: the handed-back
 * patches of the earlier runs this one repaired, oldest first; the chain of them and this run's patch must be that HEAD.
 */
export async function judgeRun(o: { runDir: string; checkout?: string; base?: string; work?: string; agent?: string; repoUrl?: string; patch?: string; rereview?: boolean; runTests?: boolean; builtOn?: string[]; priorHead?: string }, deps: QualityDeps): Promise<RunJudgment> {
  const { runDir, checkout, base } = o;
  const work = checkout ?? o.work ?? join(runDir, "work");
  let isolated: { work: string; remove: () => void } | undefined;
  try {
    const reportFile = reportFileFor(runDir, o.agent);
    const handedBack = runPatchFor(reportFile);
    const patchFile = resolve(o.patch ?? handedBackPatch(runDir, reportFile));
    if (!checkout && !existsSync(patchFile)) throw new Error(`no patch at ${patchFile}`);
    const report = JSON.parse(readFileSync(reportFile, "utf8")) as { host?: string; model?: string; co_authored_by?: string; final_message?: string };
    const location = buildLocation(runDir, basename(reportFile, "-result.json"));
    const root = checkout ?? (location.git?.root && existsSync(location.git.root) ? location.git.root : work);
    const repoUrl = o.repoUrl ?? await originOf(root, deps.exec);
    const previous = o.builtOn?.at(-1)?.replace(/-run\.patch$/, "-result.json");
    const repair = previous ? priorQuality(previous)?.review : undefined;
    const saved = priorQuality(reportFile)?.review;
    // A review that never finished holds no findings, so it cannot stand in for the one the repair answers.
    const prior = saved && (saved.status === "reviewed" || !repair) ? saved : repair;
    const answers = repairResponses(report.final_message ?? "", repair);
    const answerOnly = previous && !existsSync(patchFile) && answers.some(r => r.status === "rebutted");
    const builder: typeof report = answerOnly ? JSON.parse(readFileSync(previous!, "utf8")) : report;
    // Code from several builds is reviewed by a lineage that built none of it. When both reviewing lineages built some, the latest builder decides.
    const builders = [builder, ...(o.builtOn ?? []).map(p => p.replace(/-run\.patch$/, "-result.json")).filter((f, i) => f !== o.builtOn![i] && existsSync(f))
      .map(f => JSON.parse(readFileSync(f, "utf8")) as typeof report)].map(r => `${r.model ?? ""} ${r.co_authored_by ?? ""}`);
    const lineages = new Set(builders.map(lineageOf));
    const builderModel = lineages.has("anthropic") && lineages.has("openai") ? builders[0]! : builders.join(" ");
    const repo = repoUrl.replace(/^.*[/:]([^/:]+\/[^/]+?)(?:\.git)?$/, "$1");
    const published = checkout && base ? await publishedCommits(checkout, base, deps.exec) : null;
    if (published) {
      if (!SLUG.test(repo)) throw new Error(`cannot tell the GitHub repo from ${JSON.stringify(repoUrl)}; pass --repo <origin url>`);
      if (!answerOnly && !existsSync(patchFile)) throw new Error(`${runDir} holds no patch its run handed back (${basename(handedBack)}), so nothing shows that run built ${published.head}; pass --patch <file>`);
      isolated = await isolatedCheckout(checkout!, published.head, deps.exec);
      const gap = await notBuiltBy(isolated.work, published.from, published.head, [...(o.builtOn ?? []).map(f => readFileSync(f)), ...(answerOnly ? [] : [readFileSync(patchFile)])], deps.exec);
      if (gap) throw new Error(`the run in ${runDir} did not build ${published.head}: ${gap}. Its model is not this commit's builder; name the run folder that built it`);
    }
    const result = await runQuality({
      sabotagePatch: lineageSabotage(report.final_message ?? "", o.builtOn)
        ?? (o.priorHead && base ? evidenceFor(repo, base, o.priorHead)?.quality.sabotage_patch : undefined),
      checkout: root, from: published?.from ?? location.git?.base, host: location.host ?? report.host,
      patch: published?.patch ?? readFileSync(patchFile), work: isolated?.work ?? work, builderModel, evidence: builder.final_message ?? "",
      repo, repoUrl, runId: basename(resolve(runDir)), slug: `quality-${basename(runDir).replace(/[^A-Za-z0-9._-]/g, "-")}-${deps.now().toString(36)}`.slice(0, 120),
      responses: [...readResponses(runDir), ...answers], priorReview: o.rereview ? undefined : prior, runTests: o.runTests ?? true,
    }, { ...deps, boxTests: withRunNotes(reportFile, deps.boxTests) });
    const written = writeQuality(reportFile, result);
    const recorded = published && base && !result.retry && !result.prerequisite ? recordEvidence({ repo, base, base_sha: published.baseSha, head: published.head, files: published.files, quality: result }) : null;
    return { result, written, recorded, repo, published };
  } finally { isolated?.remove(); }
}

export type GateVerdict = { ok: boolean; problems: string[]; findings: Pick<Finding, "id" | "severity" | "file" | "line" | "summary">[]; /** Medium findings left open, which do not block. */ advisory?: GateVerdict["findings"]; /** How many of the previous review's findings the builder marked fixed. */ fixed?: number; retry?: string; prerequisite?: string };
type GateInput = { runDir: string; checkout: string; base: string; lane: string; repoUrl: string; builtOn?: string[]; priorHead?: string };
type BoxRun = { runId: string; host: string };
type QualityJob = GateInput & BoxRun;
type Handback = { kind: "result"; verdict: GateVerdict } | { kind: "gone" | "error"; why: string };
export type Gates = (o: GateInput & { avoid?: string; reserve: (run: BoxRun) => Promise<void> }) => Promise<GateVerdict | { running: string }>;

/** No SSH here. Rank the last readings, preferring the builder's warm checkout. The child refreshes
 * admission before staging, including when all cached load readings have aged out. */
function qualityHost(input: GateInput, avoid?: string): { host?: string; gap?: string } {
  const config = loadRoster(), state = loadState();
  const preferred: string | undefined = buildLocation(input.runDir, input.lane).host ??
    JSON.parse(readFileSync(reportFileFor(input.runDir, input.lane), "utf8")).host;
  const key = repoKey(input.checkout), gaps = knownGaps(key, state);
  const linux = config.machines.filter(m => !m.self && m.os === "linux" && !config.exclude?.includes(m.name)
    && (m.name === preferred || m.prefer !== "manual"));
  const eligible = linux.filter(m => !gaps.has(m.name));
  const lacking = linux.map(m => gaps.get(m.name)).find(Boolean);
  if (!eligible.length && lacking) return { gap: prerequisiteLine(lacking) };
  const candidates = eligible.filter(m => m.name !== avoid);
  const machines = candidates.length ? candidates : eligible;
  const snapshot = { config: { ...config, machines }, stateAt: state?.at, byName: new Map(state?.machines.map(m => [m.name, m])) };
  const opts = { linuxOnly: true, runner: "claude" as const, repoKey: key };
  if (preferred && !gaps.has(preferred)) {
    const pick = pickWorkerHost(preferred, opts, snapshot);
    if (pick.ok) return { host: pick.host.name };
  }
  const auto = pickWorkerHost("auto", opts, snapshot);
  return { host: auto.ok ? auto.host.name : (machines.find(m => m.name === preferred) ?? machines[0])?.name };
}

function handBack(job: QualityJob, result: Handback) {
  const json = JSON.stringify(result);
  if (textHoldsSecret(Buffer.from(json))) throw new Error("credential-shaped value in the quality handback");
  writeFileNoFollow(join(job.runDir, job.runId, "result.json"), json, { durable: true, mode: 0o600 });
}

/** The child owns the launch lock from spawn through review, staging, checks and evidence recording. */
export async function launchQuality({ reserve, avoid, ...input }: Parameters<Gates>[0], spawn = launchWorker): ReturnType<Gates> {
  const { host, gap } = qualityHost(input, avoid);
  if (gap) return { ok: false, prerequisite: gap, problems: [gap], findings: [] };
  if (!host) return { ok: false, retry: "no Linux quality host available", problems: [], findings: [] };
  const runId = "quality-" + randomUUID(), job = { ...input, runId, host };
  const dir = join(input.runDir, runId);
  const lock = tryKernelLock(launchFile(dir));
  if (lock.status !== "held") throw new Error(`quality launch lock ${lock.status}`);
  try {
    await reserve({ runId, host });
    try { await spawn(dir, ["--no-env-file", import.meta.path, "--detached"], lock.fd, JSON.stringify(job)); }
    catch (error) { handBack(job, { kind: "gone", why: `launch failed: ${String(error).slice(0, 300)}` }); }
    return { running: host };
  } finally { lock.release(); }
}

export function lookQuality(runDir: string, runId: string): Handback | { kind: "running" } {
  const dir = join(runDir, runId);
  if (!existsSync(dir)) return { kind: "gone", why: "quality run directory disappeared" };
  const lock = tryKernelLock(launchFile(dir));
  if (lock.status === "busy") return { kind: "running" };
  if (lock.status !== "held") throw new Error("cannot inspect quality launch lock");
  try {
    const result: Handback = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    if (result.kind === "result" && typeof result.verdict.ok === "boolean" &&
        Array.isArray(result.verdict.problems) && Array.isArray(result.verdict.findings)) return result;
    if ((result.kind === "gone" || result.kind === "error") && typeof result.why === "string") return result;
  } catch { /* The lock is free. No writer can still be completing this run. */ }
  finally { lock.release(); }
  return { kind: "gone", why: "quality parent process exited without a readable result" };
}

class BoxLost extends Error {}

/** The supervisor is a Linux user service. Only the detached collector polls it or transfers test output. */
export async function runQualityService(runId: string, plan: TestPlan, limits: ReturnType<typeof checkLimits>,
  remote: (command: string, input?: Blob, timeoutMs?: number) => Promise<string>, gap: (output: unknown) => BoxResult | undefined = () => undefined): Promise<BoxResult | null> {
  const dir = remoteDir(runId);
  await remote(`cat > ${dir}/quality-checks.ts`, Bun.file(join(import.meta.dir, "../jobs/quality-checks.ts")));
  const unit = `fleet-run-${runId}.service`;
  await remote(`set -e; umask 077; cd ${dir}; cat >plan.json; export PATH=${FLEET_PATH}
systemd-run --user --quiet --collect --same-dir --setenv=PATH --unit=${unit} --property=RuntimeMaxSec=7200 \
  /bin/sh -c 'bun --no-env-file quality-checks.ts . <plan.json >pairs.json; echo $? >exit'`,
    new Blob([JSON.stringify({ plan, limits })]));
  for (;;) {
    const state = await remote(unitStateCommand(runId));
    if (state === "finished") break;
    if (state !== "running") throw new BoxLost(`quality service ended without output (${state})`);
    await Bun.sleep(5000);
  }
  const exit = await remote(`cat ${dir}/exit`);
  if (exit !== "0") throw new BoxLost(`quality service exited ${exit}`);
  // Full before/after transcripts can be large. Transfer them only after the service has stopped.
  const pairs = JSON.parse(await remote(`cat ${dir}/pairs.json`, undefined, 600_000));
  if (pairs === null) return null;
  const missing = gap(pairs);
  if (missing) return missing;
  if (!Array.isArray(pairs) || pairs.length !== plan.files.length || pairs.some(p => !Array.isArray(p?.after?.outcomes)))
    throw new BoxLost("incomplete quality output");
  return pairs;
}

function detachedTests({ host, runId }: BoxRun): BoxTests {
  return async ({ checkout, base }, plan) => {
    const source = gitSource(checkout, undefined, base);
    if (!source.ok) return null;
    const git = source.src;
    const pick = pickWorkerHost(host, { linuxOnly: true, runner: "claude", repoKey: git.key });
    if (!pick.ok) {
      if (!loadRoster().machines.some(m => m.name === host)) throw new BoxLost(`${host} is no longer enrolled`);
      return null;
    }
    const box = pick.host;
    const remote = async (command: string, input?: Blob, timeoutMs = 30_000) => {
      const r = await runOn(sshTransport, box, command, timeoutMs, input);
      if (r.code !== 0) throw new BoxLost(`quality command exited ${r.code} on ${host}: ${r.err.trim().slice(-200)}`);
      return r.out.trim();
    };
    try {
      await stage({ host: box, id: runId, cwd: checkout, git, runner: "claude", prompt: "Run pre-PR quality checks" });
      try {
        return await runQualityService(runId, withTestData(plan, git.url), checkLimits(git.url, host), remote, output => boxGap(output, host, git.key));
      } catch (error) {
        // A lost launch acknowledgement can leave the service using the worktree.
        await remote(stopUnitCommand(runId)).catch(() => {});
        throw error;
      } finally { await cleanup({ host: box, id: runId }).catch(() => {}); }
    } catch (error) { throw new BoxLost(error instanceof Error ? error.message : String(error)); }
  };
}

export async function runQualityJob(job: QualityJob, deps: QualityDeps) {
  let result: Handback;
  try {
    // AsyncLocalStorage does not cross the launch boundary. Use the build id for drafted done checks.
    const judged = await withRunEvidence(new Ledger(ledgerFile()), job.runDir, () => judgeRun({ ...job, agent: job.lane }, deps));
    const q = judged.result;
    result = { kind: "result", verdict: { ...(q.prerequisite && { prerequisite: q.prerequisite }), retry: q.retry, ok: q.ok && judged.recorded !== null,
      problems: qualityProblems(q), findings: q.review.findings.filter(blocksReview), advisory: mediumLeft(q.review.findings), fixed: q.review.fixed?.length } };
  } catch (error) {
    result = { kind: error instanceof BoxLost ? "gone" : "error", why: String(error).slice(0, 400) };
  }
  handBack(job, result);
}

/** `fleet quality <run-dir> [--checkout <dir> --base <branch>] …`: judgeRun from the command line. */
export async function qualityCli(args: string[], deps: QualityDeps = realDeps()): Promise<number> {
  const opt = (f: string) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
  const positional = args.filter((a, i) => !a.startsWith("--") && !VALUED.includes(args[i - 1] ?? ""));
  const base = opt("--base");
  if (positional.length !== 1 || (opt("--checkout") === undefined) !== (base === undefined)) { console.error(USAGE); return 2; }
  const runDir = resolve(positional[0]!), checkout = opt("--checkout") === undefined ? undefined : resolve(opt("--checkout")!);
  const work = checkout ?? resolve(opt("--work") ?? join(runDir, "work"));
  const need = checkout ? [["run folder", runDir], ["checkout", checkout]] as const : [["run folder", runDir], ["worktree", work]] as const;
  for (const [what, path] of need) if (!existsSync(path)) { console.error(`no ${what} at ${path}`); return 2; }
  try {
    if (!checkout) {
      const patchFile = resolve(opt("--patch") ?? handedBackPatch(runDir, reportFileFor(runDir, opt("--agent"))));
      if (!existsSync(patchFile)) { console.error(`no patch at ${patchFile}`); return 2; }
    }
    const { result, written, recorded, repo, published } = await judgeRun({
      runDir, checkout, base, work, agent: opt("--agent"), repoUrl: opt("--repo"), patch: opt("--patch"), rereview: args.includes("--rereview"), runTests: !args.includes("--no-run-tests"),
    }, deps);
    const skipped = result.fail_before.filter(p => p.notApplicable).length;
    const onMac = result.markers.tests.filter(t => t.status === "left-for-mac").map(t => t.file);
    if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
    else console.log(`${result.prerequisite ?? result.retry ?? (result.ok ? "pass" : "fail")}: review ${result.review.status}${result.review.verdict ? ` ${result.review.verdict}` : ""}${result.review.review_id ? ` (review_id ${result.review.review_id}, patch_sha256 ${result.patch_sha256})` : ""}, ${result.review.findings.filter((f) => f.status === "open").length} open findings; ${result.fail_before.filter(p => p.proved).length} fail-before proofs, ${result.fail_before.filter(guards).length} regression guards${skipped ? `, fail-before not applicable to ${skipped} file(s) (test helpers, or no package.json)` : ""}; ${result.timeouts.violations.length} timeout violations; ${result.markers.tests.filter((t) => t.status !== "pass").length - onMac.length} marker tests not passing${onMac.length ? `, ${onMac.length} left for the Mac (${onMac.join(", ")})` : ""}${result.markers.partial ? ` (${partialSummary(result.markers)})` : ""}\nwritten to ${written}${recorded && published ? `\nPR evidence for ${repo} ${base}@${published.baseSha.slice(0, 12)}..${published.head.slice(0, 12)}: ${recorded}` : ""}`);
    return result.ok ? 0 : 1;
  } catch (error) { console.error(String(error)); return 1; }
}

if (import.meta.main) {
  if (process.argv[2] === "--detached") {
    const job: QualityJob = JSON.parse(readFileSync(0, "utf8"));
    if (!/^quality-[a-f0-9-]{36}$/.test(job.runId)) throw new Error("invalid quality run id");
    await runQualityJob(job, { ...realDeps(), boxTests: detachedTests(job) });
  } else process.exit(await qualityCli(process.argv.slice(2)));
}

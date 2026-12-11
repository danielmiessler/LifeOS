// AirlockStage.ts — Airlock's test step: upload the new version hidden, test it on real Cloudflare,
// promote that exact version, and roll back on its own if the live probes fail afterwards.
//
// The hidden version sits in the live deployment at 0%, so no visitor reaches it and no preview URL
// serves it; requests carrying `Cloudflare-Workers-Version-Overrides: <worker>="<id>"` do (proven on a
// scratch Worker 2026-10-29: header 10/10 to the new version, plain 20/20 to live, preview URL 404).
// The ISA's asserts reach it through a CURL_HOME whose .curlrc adds that header to every curl.
// Rows that reach the app another way (fetch in a bun test) still meet the live version, so the
// probes after promotion, with their automatic rollback, stay the backstop.
//
// The override takes a few seconds to spread, and a test sent too early meets the live version and
// looks like a test of the new one (probe Worker, 2026-10-29: a request 5 s after staging met live A,
// the next one 0.1 s later met B). So a marker request with the header goes out just before and just
// after the asserts, and Workers Logs say which version served each one.
//
// Every Cloudflare call, probe run and event goes through StageDeps, so tests drive every path
// with a fake Cloudflare. Airlock.ts wires the real ones.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { invariant } from "./Invariant";

export type DeployedVersion = { version_id: string; percentage: number };

/**
 * The JSON in cf output (`jsonBlock`), and the serving versions from `cf workers deployments list`
 * (`parseDeployments`), or null. Airlock reads stdout and
 * stderr together, so Node warnings can sit before or after the JSON; one of them,
 * `(node:N) [MODULE_TYPELESS_PACKAGE_JSON]`, carries a `[` mid-line. The JSON is the block from the
 * first line that opens with `{` or `[` to the first line that closes it at column 0. Reading it any
 * looser made every deploy of a repo that triggers the warning see the live deployment as null.
 */
export function jsonBlock(output: string): string | null {
  const start = output.search(/^[[{]/m);
  if (start < 0) return null;
  const rest = output.slice(start);
  const close = rest.search(/\n[\]}][ \t]*(\r?\n|$)/);
  return close < 0 ? rest : rest.slice(0, close + 2);
}

/**
 * The version whose code `liveId` runs. A secret change makes Cloudflare cut a new version with the
 * same code (annotation `workers/triggered_by: secret`), which no deploy ledger row names, so the
 * walk steps back through `history` (version ids, newest first, as deployments served them) past
 * every secret-triggered version. Null when the walk runs out or meets a version it cannot label.
 */
export function codeVersionBehind(liveId: string, history: string[], triggeredBy: (id: string) => string | null): string | null {
  const order = history.filter((id, i) => history.indexOf(id) === i);
  let i = order.indexOf(liveId);
  if (i < 0) return null;
  for (let steps = 0; steps < 10 && i < order.length; steps++, i++) {
    const why = triggeredBy(order[i]!);
    if (why === null) return null;
    if (why !== "secret") return order[i]!;
  }
  return null;
}

export function parseDeployments(output: string): DeployedVersion[] | null {
  const block = jsonBlock(output);
  if (block === null) return null;
  try {
    const d = JSON.parse(block) as { deployments?: { versions: DeployedVersion[] }[] };
    return d.deployments?.[0]?.versions.map(({ version_id, percentage }) => ({ version_id, percentage })) ?? null;
  } catch {
    return null;
  }
}
/** `shed`: rows Bunker never ran because earlier rows timed out (ISC-272); they verify nothing. */
export type ProbeRun = { outcome: string; failing: string[]; shed?: number };

export interface StageDeps {
  /** One cf call with the token; output is stdout and stderr together. */
  cf(args: string[]): { code: number; output: string };
  /** The versions in the Worker's newest deployment right now, or null when it has none or the read failed. */
  current(worker: string): DeployedVersion[] | null;
  /** Whether Cloudflare serves preview URLs for this Worker; null when it could not be read. */
  previewsEnabled(worker: string): boolean | null;
  sleep(ms: number): void;
  /** Secret names bound to one uploaded version. */
  versionSecrets(worker: string, versionId: string): Set<string>;
  /** The ISA asserts; `env` is added to the probe environment. */
  /** The ISA's assert rows; `only` scopes the run to those row ids (Airlock ISC-79). */
  probes(env: Record<string, string>, only?: string[]): ProbeRun;
  /** Milliseconds since the epoch. */
  now(): number;
  /** One GET of `url` carrying `header`; the response does not matter, only that the request was made. */
  /** One GET of `url` carrying `header`; returns the version the Worker echoed (`x-worker-version`), or null when it does not echo. */
  mark(url: string, header: string): string | null | void;
  /** The version Workers Logs say served the request whose URL contains `path`, null while none is logged, or why the logs cannot say. */
  servedBy(worker: string, path: string, sinceMs: number): { version: string | null } | { unavailable: string };
  /** A Replay event (writeEvent); returns false when the record refused it. */
  event(e: { severity: "high" | "medium"; title: string; summary: string; ref: string }): boolean;
  log(message: string): void;
}

export type StageResult =
  | { kind: "promoted"; versionId: string; previous: DeployedVersion[]; test: string; triggers: string; curlRows: number; preexisting: string[] }
  | { kind: "refused"; versionId: string | null; test: string; reason: string };

/** The row id at the head of a Bunker failing line ("❌ C56      live …" → "C56"), or null. */
/**
 * A Test Strategy row id: numbered (`ISC-12`, `C12`, `ISC-12.1`) or named (`CLI-KEYS`, `H-AVATAR-KEEP`).
 * A bare word never matches, so a checkbox `[x]` or prose is never read as an id.
 */
const ROW_ID = String.raw`[A-Za-z][A-Za-z0-9]*(?:[-.][A-Za-z0-9]+)+|[A-Za-z]+\d+(?:\.\d+)?`;

/** How many rows a `bunker test` run shed after timeouts ("verifier unavailable — not run"): never run, so never evidence (ISC-272). */
export function shedOf(stdout: string): number {
  return stdout.split("\n").filter((l) => l.startsWith("⚪") && l.includes("verifier unavailable — not run:")).length;
}

/** The outcome of a post-promotion run that shed rows: unresolved, so it neither rolls back nor reads as clean (ISC-272). */
export function shedOutcome(shed: number): string {
  return `fail: probes unresolved (${shed} rows never ran: Bunker shed them after timeouts, so they verified nothing; rerun the ISA probes)`;
}

/** The criteria a recheck runs: the ids of the newly failing rows, or null for the whole suite when any line names no row (ISC-271). */
export function recheckScope(fresh: string[]): string[] | null {
  const ids = fresh.map(rowId);
  return ids.length && ids.every((id) => !!id) ? [...new Set(ids as string[])] : null;
}

/** The first run's failing lines after a scoped recheck: every newly failing row that passed again is dropped (ISC-271). */
export function afterScopedRecheck(failing: string[], failedAgain: Set<string>, fresh: string[]): string[] {
  const cleared = new Set(fresh.map((l) => rowId(l) ?? l).filter((id) => !failedAgain.has(id)));
  return failing.filter((l) => !cleared.has(rowId(l) ?? l));
}

export function rowId(line: string): string | null {
  return line.match(new RegExp(`^❌\\s+(${ROW_ID})(?![\\w-])`))?.[1] ?? null;
}

/**
 * Compare the new version's failing rows to the live version's rows so an existing failure does not block a deploy.
 * Every row must carry an ID and the live run must
 * have finished, or nothing counts as pre-existing and every failure stays new. A row changed since
 * the live version shipped tests this change, and the old version fails it by design, so it is never
 * old cruft; `changed` null (that commit unknown) means no row counts as pre-existing.
 */
export function splitFailures(candidate: ProbeRun, live: ProbeRun, changed: Set<string> | null, open: Set<string> = new Set()): { fresh: string[]; preexisting: string[]; open: string[] } {
  // ISC-65: a row under an unticked criterion describes work not done yet, so its red is expected and never blocks
  // (ClaimGate's rule). Only a row with an id can be matched to its criterion.
  const isOpen = (l: string) => { const id = rowId(l); return !!id && open.has(id); };
  const openIds = candidate.failing.filter(isOpen).map((l) => rowId(l)!);
  const rest = { outcome: candidate.outcome, failing: candidate.failing.filter((l) => !isOpen(l)) };
  const liveFinished = live.outcome === "pass" || /^fail \(\d+\)$/.test(live.outcome);
  const liveIds = new Set(live.failing.map(rowId).filter((id): id is string => !!id));
  const ids = rest.failing.map(rowId);
  if (!changed || !liveFinished || !rest.failing.length || ids.some((id) => !id)) return { fresh: rest.failing, preexisting: [], open: openIds };
  const old = (l: string) => liveIds.has(rowId(l)!) && !changed.has(rowId(l)!);
  return {
    fresh: rest.failing.filter((l) => !old(l)),
    preexisting: rest.failing.filter(old).map((l) => rowId(l)!),
    open: openIds,
  };
}

/** ISC-65: the one open-criteria reader every gate shares. */
export { openCriteria } from "./lib/OpenCriteria";

/** Row ids on criterion lines and Test Strategy rows that a unified diff of the ISA adds or removes. */
export function changedRowIds(diff: string): Set<string> {
  const ids = new Set<string>();
  for (const line of diff.split("\n")) {
    if (!/^[+-]/.test(line) || /^(?:---|\+\+\+) /.test(line)) continue;
    // A table row or a checkbox line, in any markup (`C12`, **ISC-12**, "ISC-12 —"): its first id is the row.
    if (!/^[+-]\s*(?:\||-\s*\[[ xX]\])/.test(line)) continue;
    const id = line.replace(/[*`_]/g, "").match(new RegExp(`(?<![\\w-])(${ROW_ID})(?![\\w-])`))?.[1];
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Row ids the ISA changed since commit `head`, or null when git cannot say for certain. An empty diff
 * means "unchanged" only for a tracked regular file that existed at `head`: an untracked, ignored,
 * symlinked or new ISA also diffs empty, and reading that as unchanged would let every row pass as
 * old backlog.
 */
export function isaRowsChangedSince(isaPath: string, head: string): Set<string> | null {
  if (!/^[0-9a-f]{7,40}$/i.test(head)) return null;
  try {
    if (!lstatSync(isaPath).isFile()) return null;
  } catch {
    return null;
  }
  const git = (args: string[]) => spawnSync("git", ["-C", dirname(isaPath), ...args], { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  const rel = git(["ls-files", "--full-name", "--error-unmatch", "--", basename(isaPath)]);
  const path = rel.status === 0 ? rel.stdout.trim() : "";
  if (!path || git(["cat-file", "-e", `${head}:${path}`]).status !== 0) return null;
  const d = git(["-c", "core.quotepath=off", "diff", "--no-color", "--no-ext-diff", head, "--", basename(isaPath)]);
  return d.status === 0 ? changedRowIds(d.stdout) : null;
}

/**
 * The host of the first Test Strategy curl row that reads .curlrc and that this Worker serves, where
 * the markers go; null when none does. A row aimed at a third party or a sibling Worker would never
 * log under this Worker, and would carry the version id to someone else.
 */
export function markerHostFrom(isaText: string, serves: (host: string) => boolean): string | null {
  const section = isaText.split(/^## Test Strategy\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  for (const l of section.split("\n")) {
    if (!ROW.test(l) || !/\bcurl\b/.test(l) || /\bcurl\b[^|;&]*\s(?:-q|--disable)\b/.test(l)) continue;
    for (const m of l.matchAll(/https?:\/\/([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?=[/:"'\s|\\]|$)/g)) {
      const host = m[1]!.toLowerCase();
      if (serves(host)) return host;
    }
  }
  return null;
}

// Measured 2026-10-29 on the probe Worker: a request reaches Workers Logs 20 to 25 s after it is
// served (4 trials), and one query takes under 2 s. The wait is counted from the after-marker, so
// asserts of any length still learn whether they need a rerun, and the before-marker's delay
// overlaps them.
export const REACH_WAIT_MS = 45_000;
export const REACH_POLL_MS = 3_000;

export type Reach = { kind: "proven" } | { kind: "late" } | { kind: "unproven"; why: string };

/**
 * Whether the asserts met the uploaded version, from the two markers. Proven: the before-marker met
 * it, and once the override has spread it stays spread, so every assert after it did too. Late: only
 * the after-marker met it, so the asserts straddled the switch and run again.
 */
export function proveReach(deps: StageDeps, worker: string, versionId: string, m: { before: string; after: string; sentAt: number; afterAt: number }): Reach {
  const deadline = m.afterAt + REACH_WAIT_MS;
  for (;;) {
    const before = deps.servedBy(worker, m.before, m.sentAt - 60_000);
    if ("unavailable" in before) return { kind: "unproven", why: before.unavailable };
    if (before.version === versionId) return { kind: "proven" };
    if (before.version) {
      const after = deps.servedBy(worker, m.after, m.sentAt - 60_000);
      if ("unavailable" in after) return { kind: "unproven", why: after.unavailable };
      if (after.version === versionId) return { kind: "late" };
      if (after.version) return { kind: "unproven", why: `both marker requests met version ${after.version}, not ${versionId}` };
    }
    if (deps.now() >= deadline) return { kind: "unproven", why: `no marker request served by ${versionId} in Workers Logs ${REACH_WAIT_MS / 1000} s after the last went out` };
    deps.sleep(REACH_POLL_MS);
  }
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

/** The version id cf prints after `workers versions create` ("Worker Version ID: <uuid>"). */
export function versionIdFrom(output: string): string | null {
  const line = output.split("\n").find((l) => /Version ID:/i.test(l));
  return line?.match(UUID)?.[0]?.toLowerCase() ?? null;
}

/** The header that routes one request to one version of one Worker. */
export function overrideHeader(worker: string, versionId: string): string {
  invariant(/^[a-z0-9][a-z0-9_-]*$/i.test(worker) && UUID.test(versionId), "override header needs a plain worker name and a version uuid");
  return `Cloudflare-Workers-Version-Overrides: ${worker}="${versionId}"`;
}

/** `deploy` flags that `versions create` also takes; the rest are refused rather than silently dropped. */
const PASSTHROUGH_WITH_VALUE = new Set(["--secrets-file", "--worker", "--mode", "-m", "--zone", "-z", "--profile", "--tag", "--message"]);
const PASSTHROUGH_BARE = new Set(["--prebuilt"]);
// Quiet output could hide the "Version ID" line the step reads, so it is dropped, never passed.
const DROPPED = new Set(["-q", "--quiet"]);

export function versionsCreateArgs(deployArgs: string[]): { ok: true; args: string[] } | { ok: false; error: string } {
  const out = ["workers", "versions", "create"];
  for (let i = 1; i < deployArgs.length; i++) {
    const a = deployArgs[i]!;
    if (DROPPED.has(a)) continue;
    if (PASSTHROUGH_BARE.has(a)) { out.push(a); continue; }
    if (PASSTHROUGH_WITH_VALUE.has(a) && deployArgs[i + 1] !== undefined) { out.push(a, deployArgs[++i]!); continue; }
    return { ok: false, error: `the test step cannot carry \`${a}\` to \`cf workers versions create\`. Drop it, or deploy with --direct "<reason>".` };
  }
  return { ok: true, args: out };
}

function deployment(worker: string, versions: DeployedVersion[]): string[] {
  invariant(versions.length > 0 && versions.reduce((n, v) => n + v.percentage, 0) === 100, "a deployment's percentages total 100");
  return ["workers", "deployments", "create", "--worker", worker, "--strategy", "percentage", "--versions", JSON.stringify(versions), "-q"];
}

// Cloudflare measured 1-3 s from a deployment call to traffic moving (2026-10-29); the probes after
// promotion wait longer than that so they meet the new version, not the old one.
export const SETTLE_MS = 5_000;

/** Same versions at the same percentages, in any order. */
export function sameDeployment(a: DeployedVersion[] | null, b: DeployedVersion[]): boolean {
  if (!a) return false;
  const key = (v: DeployedVersion[]) => v.map((x) => `${x.version_id}:${x.percentage}`).sort().join(",");
  return key(a) === key(b);
}

/** Bunker exit 2: manual, gated or stale rows await evidence. Nothing failed, so nothing is refused or rolled back. */
export function isUnresolved(outcome: string): boolean {
  return outcome.startsWith("fail: probes unresolved");
}

/** A Test Strategy row: any row id (ISC-12, C33, ISC-12.3) in the first cell. */
const ROW = new RegExp(`^\\|\\s*(?:${ROW_ID})\\s*\\|`);

/** Floor and cap for an ISA probe run's time limit (Airlock ISA ISC-81). */
export const PROBE_FLOOR_MS = 300_000;
export const PROBE_CAP_MS = 1_200_000;
/**
 * A probe run's time limit: twice the longest run of the same suite that finished during this deploy, never under the
 * floor or over the cap. The hidden test measures how long the suite takes under the machine's load right now, so the
 * live run after promotion is not cut off on a busy Mac; a run that still does not finish fails as before (ISC-81).
 */
export function probeTimeoutMs(longestFinishedMs: number): number {
  return Math.min(PROBE_CAP_MS, Math.max(PROBE_FLOOR_MS, Math.round(2 * Math.max(0, longestFinishedMs))));
}

/**
 * The longest ISA probe run this worker's recent deploys recorded in the deploy ledger, in ms; 0 when none did. A run
 * cut off at its limit counts at the time it was cut, which is a lower bound on how long the suite takes. It seeds a
 * deploy's first probe limit, so the hidden test on a busy Mac is not cut at the 300 s floor before this deploy has
 * measured anything (ISC-81).
 */
export function ledgerProbeMs(ledgerText: string, worker: string, recent = 5): number {
  const runs: number[] = [];
  for (const line of ledgerText.split("\n")) {
    if (!line.includes(`"worker":${JSON.stringify(worker)}`)) continue;
    try {
      const t = (JSON.parse(line) as { timings?: Record<string, unknown> }).timings ?? {};
      runs.push(1000 * Math.max(0, Number(t["stage: probes"]) || 0, Number(t["ISA probes after"]) || 0));
    } catch { /* a torn line measures nothing */ }
  }
  return Math.max(0, ...runs.slice(-recent));
}

/** Test Strategy rows whose command uses curl and reads .curlrc (`-q`/`--disable` skip it): only these reach the hidden version. */
export function curlRowCount(isaText: string): number {
  const section = isaText.split(/^## Test Strategy\s*$/m)[1]?.split(/^## /m)[0] ?? "";
  return section.split("\n").filter((l) => ROW.test(l) && /\bcurl\b/.test(l) && !/\bcurl\b[^|;&]*\s(?:-q|--disable)\b/.test(l)).length;
}

/** Put `live` back exactly, which also drops a hidden version from the deployment. */
export function restore(deps: StageDeps, worker: string, live: DeployedVersion[]): boolean {
  const r = deps.cf(deployment(worker, live));
  return r.code === 0;
}

/** Run `probes` with every curl carrying the override header; the temp dir never outlives the run. */
export function probeHidden(deps: StageDeps, worker: string, versionId: string): ProbeRun {
  const home = mkdtempSync(join(tmpdir(), "airlock-stage-"));
  try {
    writeFileSync(join(home, ".curlrc"), `header = "${overrideHeader(worker, versionId).replace(/"/g, '\\"')}"\n`, { mode: 0o600 });
    return deps.probes({ CURL_HOME: home, AIRLOCK_VERSION_OVERRIDE: overrideHeader(worker, versionId) });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/**
 * Upload hidden, check its secrets, test it at 0%, then promote that exact id and apply triggers.
 * Anything short of a passing test leaves `live` serving every request and the hidden version out
 * of the deployment.
 */
/** How many times the secrets check reads a fresh upload, and how long it waits between reads, before it refuses (ISC-67). */
export const SECRET_READS = 6;
export const SECRET_READ_GAP_MS = 5_000;

export function stagedDeploy(deps: StageDeps, o: { worker: string; live: DeployedVersion[]; deployArgs: string[]; declaredSecrets: string[]; curlRows: number; markerHost: string | null; changedRows: Set<string> | null; openRows?: Set<string> }): StageResult {
  const { worker } = o;
  // A leftover 0% version (a crashed run) is dropped from the snapshot, so restoring it also clears it.
  const live = o.live.filter((v) => v.percentage > 0);
  if (live.length !== 1) return { kind: "refused", versionId: null, test: "not run", reason: `${worker} is live as a split across ${live.length} versions, and a deployment holds two at most; finish or undo that split, or deploy with --direct "<reason>".` };
  // The snapshot came from the secrets check; a deploy that landed since then must not be undone.
  const before = deps.current(worker);
  if (!sameDeployment(before ? before.filter((v) => v.percentage > 0) : null, live)) {
    return { kind: "refused", versionId: null, test: "not run", reason: `${worker}'s deployment changed since Airlock read it (now ${JSON.stringify(before)}); nothing changed, so deploy again.` };
  }
  const previews = deps.previewsEnabled(worker);
  if (previews !== false) return { kind: "refused", versionId: null, test: "not run", reason: previews
    ? `${worker} has preview URLs on, so the hidden version would get a public preview URL. Turn them off (previewUrls: false), or deploy with --direct "<reason>".`
    : `could not read whether ${worker} serves preview URLs, so the hidden version might get one; nothing changed.` };
  const create = versionsCreateArgs(o.deployArgs);
  if (!create.ok) return { kind: "refused", versionId: null, test: "not run", reason: create.error };

  const up = deps.cf(create.args);
  const versionId = up.code === 0 ? versionIdFrom(up.output) : null;
  if (!versionId) return { kind: "refused", versionId: null, test: "not run", reason: `the upload failed (cf exit ${up.code}); nothing changed on ${worker}. A change an upload cannot carry (a Durable Object migration, say) needs --direct "<reason>". cf said: ${up.output.trim().split("\n").slice(-3).join(" ")}` };
  deps.log(`uploaded ${worker} version ${versionId} with no traffic.`);

  // Bindings can take time to appear in a version after upload, so retry before refusing it (ISC-67).
  let missing: string[] = [];
  for (let read = 1; ; read++) {
    const secrets = deps.versionSecrets(worker, versionId);
    missing = o.declaredSecrets.filter((n) => !secrets.has(n));
    if (missing.length === 0 || read >= SECRET_READS) break;
    deps.sleep(SECRET_READ_GAP_MS);
  }
  if (missing.length) return { kind: "refused", versionId, test: "not run", reason: `version ${versionId} is missing declared secrets ${missing.join(", ")}; it was not promoted and ${worker} is unchanged.` };

  const staged = [...live, { version_id: versionId, percentage: 0 }];
  const hidden = deps.cf(deployment(worker, staged));
  if (hidden.code !== 0) return { kind: "refused", versionId, test: "not run", reason: `could not add version ${versionId} at 0% (cf exit ${hidden.code}); ${worker} is unchanged.` };

  // The override answers only once the 0% deployment has spread: a test sent at once met the live
  // version (probe Worker, 2026-10-29), so it waits the same settle time as a promotion.
  deps.sleep(SETTLE_MS);
  const header = overrideHeader(worker, versionId);
  const nonce = randomUUID();
  const marker = (which: string): string | null => {
    if (!o.markerHost) return null;
    return deps.mark(`https://${o.markerHost}/__airlock/reach-${nonce}-${which}`, header) ?? null;
  };
  const sentAt = deps.now();
  const echoBefore = marker("before");
  let run = probeHidden(deps, worker, versionId);
  const afterAt = deps.now();
  const echoAfter = marker("after");
  // A Worker that echoes its version settles reach on the markers themselves, with no Workers Logs wait (ISC-80).
  const echoed: Reach | null = !echoBefore ? null
    : echoBefore === versionId ? { kind: "proven" }
    : echoAfter === versionId ? { kind: "late" }
    : { kind: "unproven", why: `both marker requests met version ${echoAfter ?? echoBefore}, not ${versionId}` };
  const reach: Reach = !o.markerHost ? { kind: "unproven", why: "no curl row names a host this Worker serves, so no marker was sent" }
    : echoed ?? proveReach(deps, worker, versionId, { before: `reach-${nonce}-before`, after: `reach-${nonce}-after`, sentAt, afterAt });
  if (reach.kind === "late") {
    deps.log(`the hidden version took over during the asserts, so they run again.`);
    run = probeHidden(deps, worker, versionId);
  }
  const reached = reach.kind !== "unproven";
  let test = isUnresolved(run.outcome) ? `unverified (${run.outcome})`
    : run.outcome === "pass" && o.curlRows === 0 ? "untested (no curl row reaches the hidden version)"
    : run.outcome === "pass" && !reached ? `unverified (the asserts passed, but no request was seen reaching the hidden version: ${reach.why})` : run.outcome;
  deps.log(`ISA asserts against hidden version ${versionId}: ${test}.`);
  let preexisting: string[] = [];
  if (run.outcome !== "pass" && !isUnresolved(run.outcome)) {
    // Only a row the live version passes can block: the same rows run once more without the override.
    // Unproven reach means the failures may describe the live version, so none counts as old cruft.
    // The live run exists to say which failing rows the live version fails too, so it runs only those rows, and not at
    // all when no row could count as already failing: every red row is under an open criterion, or reach is unproven or
    // the live commit unknown (ISC-79). A failing line with no row id keeps the full pass.
    const changed = reached ? o.changedRows : null;
    const ids = run.failing.map(rowId);
    const named = ids.every((id) => !!id) ? [...new Set((ids as string[]).filter((id) => !o.openRows?.has(id)))] : null;
    const liveRun: ProbeRun = !changed || named?.length === 0 ? { outcome: "pass", failing: [] } : named ? deps.probes({}, named) : deps.probes({});
    const split = splitFailures(run, liveRun, changed, o.openRows);
    if (split.preexisting.length) deps.log(`  already failing on the live version, so not blocking: ${split.preexisting.join(", ")}`);
    if (split.open.length) deps.log(`  red under open criteria, by design, so not blocking: ${split.open.join(", ")}`);
    // Downstream (the post-promotion check) treats both kinds as not this deploy's failures.
    preexisting = [...split.preexisting, ...split.open];
    if (split.fresh.length || !run.failing.length) {
      const back = restore(deps, worker, live);
      for (const l of split.fresh) deps.log(`  ${l}`);
      const unseen = reached ? "" : ` No request was seen reaching the hidden version (${reach.why}), so no failing row could count as already failing on live.`;
      return { kind: "refused", versionId, test, reason: back
        ? `the new version failed its test; ${worker} still serves the live version and the new one is out of the deployment.${unseen}`
        : `the new version failed its test and dropping it from the deployment FAILED; ${worker} still serves the live version at 100%, but the new one answers the override header until removed.` };
    }
    test = run.shed ? `unverified (${run.shed} rows never ran: Bunker shed them after timeouts; the failing rows were already failing on live or open: ${preexisting.join(", ")})`
      : `pass except rows already failing on live or open (${preexisting.join(", ")})`;
  }

  // Someone else's deploy or a Dashboard change during the test is never overwritten.
  const now = deps.current(worker);
  if (!sameDeployment(now, staged)) {
    return { kind: "refused", versionId, test, reason: `${worker}'s deployment changed during the test (now ${JSON.stringify(now)}); nothing was promoted or restored, so check it by hand.` };
  }
  const promote = deps.cf(deployment(worker, [{ version_id: versionId, percentage: 100 }]));
  if (promote.code !== 0) {
    const back = restore(deps, worker, live);
    return { kind: "refused", versionId, test, reason: `promotion failed (cf exit ${promote.code})${back ? "" : " and dropping the hidden version failed too"}; ${worker} still serves the live version.` };
  }
  const trig = deps.cf(["workers", "triggers", "deploy", "-q"]);
  const triggers = trig.code === 0 ? "applied" : `failed (cf exit ${trig.code})`;
  deps.log(`promoted ${worker} version ${versionId}; triggers ${triggers}.`);
  deps.sleep(SETTLE_MS);
  return { kind: "promoted", versionId, previous: live, test, triggers, curlRows: o.curlRows, preexisting };
}

/** After promotion a failing probe puts the previous versions back and writes the event Vigil texts. */
export function rollBack(deps: StageDeps, o: { worker: string; failed: string; previous: DeployedVersion[]; failing: string[]; why: string }): { restored: boolean; recorded: boolean } {
  const ours = sameDeployment(deps.current(o.worker), [{ version_id: o.failed, percentage: 100 }]);
  const restored = ours && restore(deps, o.worker, o.previous);
  const restoredIds = o.previous.map((v) => v.version_id).join(", ");
  const summary = `worker ${o.worker}; failed version ${o.failed}; restored version ${restoredIds}${restored ? "" : ours ? " (RESTORE FAILED, the failed version is still live)" : " (NOT RESTORED: the deployment changed after promotion, so it was left alone)"}; this deploy's triggers stay applied; failing rows: ${o.failing.length ? o.failing.join(" | ") : o.why}`;
  const recorded = deps.event({
    severity: "high",
    title: restored ? `Airlock rolled back ${o.worker}` : `Airlock could not roll back ${o.worker}`,
    summary,
    ref: `airlock:${o.worker}:${o.failed}`,
  });
  return { restored, recorded };
}

import taskRunner from "../jobs/task-runner.json";
import "./offline";
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { saveRoster, saveState } from "../lib/roster";
import type { AccountRow, AccountsState } from "../lib/accounts";
import type { QualityDeps, Exec } from "../lib/quality";
import type { Runner } from "../lib/act";
import { repoQuality } from "../lib/repo";
import { namedTests } from "../lib/verify";
import { caseOff, caseOutcome, checkFiles, reportCommand, sample, type TestFile } from "../jobs/quality-checks";
import type { BoxTests } from "../lib/quality-box";

// Install the offline mocks before loading modules that depend on the surrounding hooks.
const { failBeforeRef, Ledger } = await import("../lib/ledger");
const { answerFor } = await import("../lib/ruling");
const { attribute } = await import("../../TOOLS/AgentComment");
const { answerAdvisory, evidenceFor: savedEvidence, qualityProblems, recordEvidence, reviewProblems, findingRow } = await import("../lib/pr-evidence");
const { launchWorker } = await import("../lib/live-worker");
const {
  applyResponses, capacityLeft, changedCases, changedMarkers, failBeforeProof, markerCases, hasTimingTable, lineageOf, parsePatch, parseReview, prBody, qualityCli,
  reportFileFor, reviewDepth, reviewDiff, reviewerFor, reviewOk, ripgrep, runQuality, judgeRun, simplifyPass, spawnExec,
  testsUsingMarkers, timeoutRaises, writeQuality, realDeps, launchQuality, lookQuality, runQualityJob, runQualityService,
} = await import("../lib/quality");
const { act } = await import("../lib/act");
const { prerequisiteLine, recordGap } = await import("../lib/prerequisites");
const { repoKey } = await import("../lib/repo");
const GAP = (host: string) => ({ host, what: "browser channel 'chrome' at /opt/google/chrome/chrome", byFleet: true,
  where: "channel: 'chrome' in apps/app-b/web/playwright.config.ts", how: "Fleet's test browser, which the sandbox binds at /opt/google/chrome/chrome" });
const { boxTests } = await import("../lib/quality-box");

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };

const git = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
};
const put = (dir: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), text); }
};
/** A real repo: `base` committed, then `after` written over it. Returns the repo (as the worktree) and the run's binary patch against base. */
function run(base: Record<string, string>, after: Record<string, string>) {
  const dir = temp("fleet-quality-repo-");
  git(dir, "init", "-q", "-b", "main");
  put(dir, base);
  git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "base");
  const sha = git(dir, "rev-parse", "HEAD").trim();
  put(dir, after);
  git(dir, "add", "-A");
  return { work: dir, patch: Buffer.from(git(dir, "diff", "--cached", "--binary", "--no-renames", sha)) };
}

/** One-hunk unified diff from lines prefixed with ' ', '+' or '-'. */
function hunk(path: string, lines: string[], o: { isNew?: boolean } = {}) {
  const old = lines.filter((l) => l[0] !== "+").length, now = lines.filter((l) => l[0] !== "-").length;
  return [`diff --git a/${path} b/${path}`, ...(o.isNew ? ["new file mode 100644"] : []), `--- ${o.isNew ? "/dev/null" : `a/${path}`}`, `+++ b/${path}`, `@@ -${o.isNew ? 0 : 1},${old} +1,${now} @@`, ...lines, ""].join("\n");
}
const files = (...hunks: string[]) => parsePatch(Buffer.from(hunks.join("")));

const ACCOUNT = (lane: "claude" | "codex", used: number, host = "box"): AccountRow => ({ host, lane, slug: "default", readAt: new Date().toISOString(), fiveHour: { pct: used, resetsAt: new Date(Date.now() + 3600_000).toISOString() }, sevenDay: { pct: used, resetsAt: new Date(Date.now() + 86400_000).toISOString() } });
const POOL = (...rows: AccountRow[]): AccountsState => ({ accounts: rows });

const reply = (verdict: string, findings: object[]) => JSON.stringify({ verdict: "success", final_message: `Verdict: ${verdict}\n\n\`\`\`json\n${JSON.stringify({ verdict, findings })}\n\`\`\`` });
// In tests only, replay the plan in a disposable copy with real Bun reports.
function fixtureBox(run: Exec): BoxTests {
  return async ({ checkout, base }, plan) => {
    const root = temp("quality-test-"), cwd = join(root, "work");
    if (base) {
      git(root, "clone", "-q", "--shared", checkout, cwd);
      git(cwd, "checkout", "-q", "--detach", base);
      writeFileSync(join(root, "full.patch"), plan.tests + (plan.sabotage ? "" : plan.source));
      git(cwd, "apply", join(root, "full.patch"));
    } else cpSync(checkout, cwd, { recursive: true, filter: p => !p.endsWith("/.git") });
    const check = async (file: TestFile) => {
      const report = join(root, crypto.randomUUID());
      const cmd = reportCommand(file.runner, relative(file.dir, file.file), report);
      const r = await run(cmd.argv, { cwd: join(cwd, file.dir), env: cmd.env });
      return sample(file, report, r.code, r.out + r.err);
    };
    const results = [];
    for (const file of plan.files) {
      if (file.before) gitPatch(!plan.sabotage);
      const before = file.before ? await check(file) : undefined;
      if (file.before) gitPatch(!!plan.sabotage);
      results.push({ before, after: await check(file) });
    }
    return results;
    function gitPatch(reverse: boolean) {
      const path = join(root, "source.patch");
      writeFileSync(path, plan.source);
      git(cwd, "apply", ...(reverse ? ["-R"] : []), path);
    }
  };
}

function fakeDeps(o: Partial<QualityDeps> & { workerOut?: string; runTests?: Exec } = {}): QualityDeps & { calls: { argv: string[]; input?: string }[] } {
  const calls: { argv: string[]; input?: string }[] = [];
  return {
    calls,
    exec: spawnExec, boxTests: fixtureBox(o.runTests ?? spawnExec),
    runWorker: async (argv, x) => { calls.push({ argv, input: x.input }); return { code: 0, out: o.workerOut ?? reply("pass", []), err: "" }; },
    accounts: () => POOL(), now: () => Date.now(), repoQuality: () => ({ review: true }), localHost: () => "box", ...o,
  };
}

const SMALL = files(hunk("src/a.ts", ["-const a = 1;", "+const a = 2;"]));

describe("review from another lineage", () => {
  test("a Claude-built diff goes to an OpenAI lane through Worker.ts audit mode, and an OpenAI-built one to a Claude lane", async () => {
    expect(lineageOf("claude-sonnet-5-5")).toBe("anthropic");
    expect(lineageOf("gpt-6.2-sol")).toBe("openai");
    expect(lineageOf("gemini-3.8-flash")).toBe("other");
    expect(reviewerFor("anthropic")).toMatchObject({ worker: "sol", lineage: "openai", host: false });
    expect(reviewerFor("openai")).toMatchObject({ worker: "opus", lineage: "anthropic", host: true });

    const d = fakeDeps();
    const r = await reviewDiff({ files: SMALL, work: "/w", builderModel: "claude-sonnet-5-5", repo: "o/r", repoUrl: "https://github.com/o/r", slug: "quality-x" }, d);
    expect(r).toMatchObject({ status: "reviewed", builder: "anthropic", reviewer: "openai", worker: "sol", verdict: "pass" });
    const argv = d.calls[0]!.argv;
    expect(argv.slice(2, 4)).toEqual(["sol", "--slug"]);
    expect(argv).toContain("--mode"); expect(argv[argv.indexOf("--mode") + 1]).toBe("audit");
    expect(argv).not.toContain("--host");
    expect(d.calls[0]!.input).toContain("+const a = 2;");
    expect(d.calls[0]!.input).toContain("normal use of the changed feature");
    expect(d.calls[0]!.input).toContain("exotic inputs");

    const o = fakeDeps();
    const r2 = await reviewDiff({ files: SMALL, work: "/w", builderModel: "gpt-6.2-sol", repo: "o/r", repoUrl: "", slug: "quality-y" }, o);
    expect(r2).toMatchObject({ status: "reviewed", reviewer: "anthropic", worker: "opus" });
    expect(o.calls[0]!.argv.slice(o.calls[0]!.argv.indexOf("--host"), o.calls[0]!.argv.indexOf("--host") + 2)).toEqual(["--host", "auto"]);
  });

  test("only unanswered high findings block, and the PR lists advisory findings", async () => {
    const d = fakeDeps({ workerOut: reply("concerns", [
      { severity: "medium", summary: "Add a clearer empty state" },
      { severity: "low", summary: "Use the shared label" },
    ]) });
    const r = await reviewDiff({ files: SMALL, work: "/w", builderModel: "claude", repo: "o/r", repoUrl: "", slug: "s" }, d);
    expect(reviewOk(r)).toBe(true);
    const body = prBody({ review: r, simplify: [], fail_before: [], timeouts: { raises: [], violations: [] }, markers: { changed: [], tests: [] } });
    expect(body).toContain("| R2 | low |  | Use the shared label | not fixed | advisory, not fixed: below the blocking severity |");
    expect(body).toContain("| R1 | medium |  | Add a clearer empty state | not fixed | advisory, not fixed: below the blocking severity |");
  });

  test("each high finding must be fixed or rebutted, with a note, in the report; the review is never a post-PR review", async () => {
    const d = fakeDeps({ workerOut: reply("concerns", [{ severity: "high", file: "src/a.ts", line: 1, summary: "a is wrong" }, { severity: "low", summary: "naming" }]) });
    const r = await reviewDiff({ files: SMALL, work: "/w", builderModel: "claude-opus-5-5", repo: "o/r", repoUrl: "", slug: "s" }, d);
    expect(r.findings.map((f) => [f.id, f.status])).toEqual([["R1", "open"], ["R2", "open"]]);
    expect(r.counts_as_post_pr_review).toBe(false);
    expect(reviewOk(r)).toBe(false);
    const at = { ...r, patch_sha256: "p1" };
    const answer = (id: string, status: "fixed" | "rebutted", note: string) => ({ review_id: r.review_id!, patch_sha256: "p1", id, status, note });
    const answered = applyResponses(at, [answer("R1", "fixed", "changed a to 1 in 4c1f"), answer("R2", "rebutted", "")]);
    expect(answered.map((f) => f.status)).toEqual(["open", "open"]);
    const done = applyResponses(at, [answer("R1", "rebutted", "a is 2 by design: the spec says so"), answer("R2", "rebutted", "the name matches its siblings")]);
    expect(reviewOk({ ...r, findings: done })).toBe(true);
    const body = prBody({ review: { ...r, findings: done }, simplify: [], fail_before: [], timeouts: { raises: [], violations: [] }, markers: { changed: [], tests: [] } });
    expect(body).toContain("not one of the two post-PR reviews");
    expect(body).toContain("| R2 | low |  | naming | rebutted | the name matches its siblings |");
  });

  test("a reply with no findings JSON, or a worker that did not finish, fails the gate", async () => {
    const bad = await reviewDiff({ files: SMALL, work: "/w", builderModel: "claude", repo: "", repoUrl: "", slug: "s" }, fakeDeps({ workerOut: JSON.stringify({ verdict: "success", final_message: "looks fine to me" }) }));
    expect(bad).toMatchObject({ status: "failed", reason: "the review reply carried no findings JSON block" });
    const timeout = await reviewDiff({ files: SMALL, work: "/w", builderModel: "claude", repo: "", repoUrl: "", slug: "s" }, fakeDeps({ workerOut: JSON.stringify({ verdict: "timeout" }) }));
    expect(timeout.status).toBe("failed"); expect(reviewOk(timeout)).toBe(false);
    expect(parseReview("```json\n{\"verdict\":\"concerns\",\"findings\":[{\"summary\":\"x\"}]}\n```")?.findings[0]).toMatchObject({ id: "R1", severity: "medium", status: "open" });
  });

  test("a failed verdict blocks when a finding's severity is missing or cannot be read", async () => {
    const graded = (verdict: string, severity: unknown) => parseReview(JSON.stringify({ verdict, findings: [{ severity, summary: "deletes live data" }] }))!.findings[0]!.severity;
    for (const severity of [undefined, null, "", "P1 - high", "severe", "High.", 1]) {
      expect(graded("fail", severity)).toBe("high");
      expect(graded("concerns", severity)).toBe("medium");
    }
    for (const [severity, read] of [["medium", "medium"], ["P2", "medium"], ["low", "low"]] as const) expect(graded("fail", severity)).toBe(read);
    const d = fakeDeps({ workerOut: reply("fail", [{ severity: "P1 - high", summary: "deletes live data" }]) });
    const review = await reviewDiff({ files: SMALL, work: "/w", builderModel: "claude", repo: "", repoUrl: "", slug: "s" }, d);
    expect(reviewProblems({ ...review, findings: review.findings.map(answerAdvisory) })).toEqual(["1 review finding not answered (R1)"]);
  });

  test("a findings list with broken JSON becomes one blocking finding that keeps all its text", () => {
    const low = '{"severity":"low","file":"a.ts","line":3,"summary":"naming"}';
    for (const rows of [[low, '{"severity":"high","file":"b.ts","line":892","summary":"never compared"}'], [low, '{"severity":"high","file":"b.ts'],
      ['{"severity":"low","summary":"use ${x} and "findings": [] here"}', '{"severity":"high","summary":"' + "n".repeat(2000) + ' last"}']]) {
      const found = parseReview(`Report.\n\`\`\`json\n{"verdict":"concerns","findings":[${rows.join(",")}]}\n\`\`\``)!;
      expect(found).toMatchObject({ verdict: "concerns", findings: [{ id: "R1", severity: "high", status: "open" }] });
      for (const row of rows) expect(found.findings[0]!.summary).toContain(row);
    }
    expect(parseReview("```json\n{\"verdict\":\"pass\",\"findings\":[],}\n```")).toBeNull();
    expect(parseReview("```json\n{\"findings\":[]}\n```\n```json\n{\"verdict\":\"fail\",\"findings\":[{\"sev\n```")).toBeNull();
    for (const tail of ['{"verdict":"fail","findings":[{"severity":"high","summary":"cut off', '{"verdict":"fail","find', '{"verdict":"fail","issues":[]}\n```', '{"verdict":"fail","findings":{"severity":"high","summary":"not a list"}}\n```'])
      expect(parseReview(`\`\`\`json\n{"findings":[]}\n\`\`\`\n\`\`\`json\n${tail}`)?.findings ?? null).not.toEqual([]);
    expect(["FAIL", "Concerns", "unsure", null, " "].map(verdict => parseReview(JSON.stringify({ verdict, findings: [] }))?.verdict)).toEqual(["fail", "concerns", undefined, undefined, undefined]);
    for (const severity of ["critical", "CRITICAL", "High", "P1", "BLOCKER"])
      expect(parseReview(JSON.stringify({ findings: [{ severity, summary: "deletes live data" }] }))!.findings).toMatchObject([{ severity: "high" }]);
  });

  test("depth follows the size of the change and the subscription left; under the floor it waits", async () => {
    expect([10, 100, 1000].map((n) => reviewDepth(n, null))).toEqual(["light", "standard", "deep"]);
    expect([10, 100, 1000].map((n) => reviewDepth(n, 30))).toEqual(["light", "light", "standard"]);
    expect(reviewDepth(1000, 14)).toBeNull();
    const state = POOL(ACCOUNT("codex", 40), ACCOUNT("codex", 98, "other"));
    expect(capacityLeft(state, "codex", Date.now()).headroom).toBe(60);
    expect(capacityLeft(state, "claude", Date.now()).headroom).toBeNull();

    const big = files(hunk("src/big.ts", Array.from({ length: 500 }, (_, i) => `+line ${i}`), { isNew: true }));
    const d = fakeDeps({ accounts: () => POOL(ACCOUNT("codex", 70)) });
    const stepped = await reviewDiff({ files: big, work: "/w", builderModel: "claude", repo: "", repoUrl: "", slug: "s" }, d);
    expect(stepped).toMatchObject({ depth: "standard", effort: "high", headroom: 30 });
    expect(d.calls[0]!.argv[d.calls[0]!.argv.indexOf("--effort") + 1]).toBe("high");

    const full = fakeDeps({ accounts: () => POOL(ACCOUNT("codex", 97)) });
    const waits = await reviewDiff({ files: big, work: "/w", builderModel: "claude", repo: "", repoUrl: "", slug: "s" }, full);
    expect(waits.status).toBe("deferred"); expect(full.calls).toHaveLength(0); expect(reviewOk(waits)).toBe(false);
  });

  test("a repo configured without it gets no review and no model call (app-b)", async () => {
    const dir = temp("fleet-repos-cfg-");
    const file = join(dir, "fleet-repos.json");
    writeFileSync(file, JSON.stringify({ repos: ["https://github.com/org/app-b"], quality: { "https://github.com/org/app-b.git": { review: false } } }));
    expect(repoQuality("https://github.com/org/app-b", file)).toEqual({ review: false });
    expect(repoQuality("https://github.com/org/other", file)).toEqual({ review: true });
    for (const same of ["git@github.com:org/app-b.git", "git@github.com-work:ORG/app-b", "ssh://git@github.com/org/app-b.git"])
      expect(repoQuality(same, file)).toEqual({ review: false });
    for (const other of ["git@gitlab.com:org/app-b.git", "git@github.com:other/app-b.git", "https://github.com.google.com/org/app-b"])
      expect(repoQuality(other, file)).toEqual({ review: true });
    writeFileSync(file, JSON.stringify({ quality: { "https://github.com/org/app-b": { review: "no" } } }));
    expect(() => repoQuality("https://github.com/org/app-b", file)).toThrow("must be true or false");
    writeFileSync(file, JSON.stringify({ quality: { "https://github.com/org/app-b": { reveiw: false } } }));
    expect(() => repoQuality("https://github.com/org/app-b", file)).toThrow("unknown keys");

    const d = fakeDeps({ repoQuality: () => ({ review: false }) });
    const r = await reviewDiff({ files: SMALL, work: "/w", builderModel: "claude", repo: "org/app-b", repoUrl: "https://github.com/org/app-b", slug: "s" }, d);
    expect(r.status).toBe("off"); expect(d.calls).toHaveLength(0); expect(reviewOk(r)).toBe(true);
  });
});

describe("simplify pass and fail-before proof", () => {
  test("the simplify pass names leftovers in the added lines", () => {
    const f = files(
      hunk("src/a.ts", ["+// TODO tidy this", "+console.log(value);", "+// const old = compute(value);", "+const keep = 1;"]),
      hunk("src/a.test.ts", ["+test.only(\"x\", () => {});", "+console.log(\"fine in a test\");"]),
      hunk("src/dup.ts", ["+const first = compute(alpha);", "+const second = compute(beta);", "+const third = compute(gamma);", " keep", "+const first = compute(alpha);", "+const second = compute(beta);", "+const third = compute(gamma);"]),
    );
    expect(simplifyPass(f).map((x) => `${x.kind}:${x.file}:${x.line}`)).toEqual([
      "marker:src/a.ts:1", "debug:src/a.ts:2", "commented-code:src/a.ts:3", "focused-test:src/a.test.ts:1", "duplicate-block:src/dup.ts:1",
    ]);
    expect(simplifyPass(files(hunk("src/ok.ts", ["+export const x = 1;"])))).toEqual([]);
  });

  test("a diff that skips, defers or stops running tests is refused, naming the line", () => {
    const f = files(
      hunk("src/a.test.ts", ['+test.skip("x", () => {});', '+xit("y", () => {});', '+xdescribe("z", () => {});', '+test.todo("later");',
        '+describe.skipIf(ci)("w", () => {});', '+it.only("v", () => {});', '+// it.skip("commented out")', '+test("runs", () => {});']),
      hunk("package.json", ['+  "test": "jest --passWithNoTests",', '+  "test:ci": "vitest run || true",', '+  "build": "tsc || true",']),
      hunk("vitest.config.ts", ["+  test: { passWithNoTests: true },"]),
      hunk("tests/test_api.py", ['+@pytest.mark.skip(reason="flaky")']),
      hunk("README.md", ["+Run `jest --passWithNoTests` while there are no tests."]),
      hunk("src/list.ts", ["+const rest = items.skip(1);"]),
    );
    const weakened = simplifyPass(f).filter((x) => x.kind === "weakened-test" || x.kind === "focused-test").map((x) => `${x.kind}:${x.file}:${x.line}`);
    expect(weakened).toEqual([
      "weakened-test:src/a.test.ts:1", "weakened-test:src/a.test.ts:2", "weakened-test:src/a.test.ts:3", "weakened-test:src/a.test.ts:4",
      "weakened-test:src/a.test.ts:5", "focused-test:src/a.test.ts:6", "weakened-test:package.json:1", "weakened-test:package.json:2",
      "weakened-test:vitest.config.ts:1", "weakened-test:tests/test_api.py:1",
    ]);
    const problems = qualityProblems({
      review: { status: "off", builder: "anthropic", changedLines: 1, findings: [], counts_as_post_pr_review: false, reason: "off" },
      fail_before: [], timeouts: { raises: [], violations: [] }, markers: { changed: [], tests: [] }, simplify: simplifyPass(f),
    });
    expect(problems).toHaveLength(weakened.length);
    expect(problems[0]).toBe('src/a.test.ts:1 lets the tests pass without running them: test.skip("x", () => {});');
    expect(problems).toContain("package.json:1 lets the tests pass without running them: \"test\": \"jest --passWithNoTests\",");
  });

  test("only executable declarations and enabled runner options weaken tests, never comments, strings, fixtures or a disabled flag", () => {
    const f = files(
      hunk("src/args.test.ts", [
        '+test("drops the flag", () => expect(args).not.toContain("--passWithNoTests"));',
        "+const cases = ['test.skip(\"x\")', \"it.only('y')\"];",
        '+run(); // test.only("later")',
        "+/* it.skip(\"a\", () => {});",
        "+   test.only(\"b\", () => {}); */",
        "+const brief = `",
        "+describe.skip(\"inside a template\", () => {});",
        "+`;",
        '+test("vitest --passWithNoTests || true", () => {});',
      ]),
      hunk("tests/fixtures/skipped.test.ts", ['+test.skip("fixture", () => {});']),
      hunk("tests/fixtures/package.json", ['+  "test": "jest --passWithNoTests",']),
      hunk("package.json", ['+  "test": "jest --passWithNoTests=false",', '+  "lint": "eslint . # vitest run || true",']),
      hunk("tests/test_api.py", ['+    assert "pytest.skip(" in out  # @pytest.mark.skip', '+    doc = """', '+    @pytest.mark.skip', '+    """']),
      hunk("scripts/ci.ts", ['+const command = ["vitest", "--passWithNoTests"];']),
    );
    expect(simplifyPass(f).filter((x) => x.kind === "weakened-test" || x.kind === "focused-test")).toEqual([]);
  });

  test("runner options the gate still refuses: an enabled flag, a quoted config key, a shell fallback, code after a string", () => {
    const f = files(
      hunk("ci/test.sh", ["+bun test --pass-with-no-tests", "+vitest run --passWithNoTests=true"]),
      hunk("vite.config.ts", ['+  test: { "passWithNoTests": true },']),
      hunk(".github/workflows/ci.yml", ["+      - run: pytest || exit 0"]),
      hunk("src/b.test.ts", ['+const name = "x"; test.skip(name, () => {});', "+fit = 1; it.only(`case`, () => {});"]),
    );
    expect(simplifyPass(f).filter((x) => x.kind === "weakened-test" || x.kind === "focused-test").map((x) => `${x.kind}:${x.file}:${x.line}`)).toEqual([
      "weakened-test:ci/test.sh:1", "weakened-test:ci/test.sh:2", "weakened-test:vite.config.ts:1", "weakened-test:.github/workflows/ci.yml:1",
      "weakened-test:src/b.test.ts:1", "focused-test:src/b.test.ts:2",
    ]);
  });

  test("the gate's own regression tests pass the gate as a new file", () => {
    const text = readFileSync(import.meta.path, "utf8").split("\n");
    const [self] = files(hunk("tests/quality.test.ts", text.map((l) => "+" + l), { isNew: true }));
    expect(simplifyPass([self!]).filter((x) => x.kind === "weakened-test" || x.kind === "focused-test")).toEqual([]);
  });

  const BUG = { "package.json": "{}", "src/add.ts": "export const add = (a: number, b: number) => a - b;\n" };
  const FIX = { "package.json": "{}", "src/add.ts": "export const add = (a: number, b: number) => a + b;\n" };
  const SPEC = (body: string) => `import { expect, test } from "bun:test";\nimport { add } from "../src/add";\ntest("adds", () => { expect(${body}).toBe(5); });\n`;

  test("multiline imports leave only the named case, even when the import starts outside the hunk", () => {
    const lines = ['import {', '  expect,', '  test,', '} from "bun:test";', 'test("adds", () => expect(add(2, 3)).toBe(5));'];
    const [diff] = files(hunk("add.test.ts", lines.slice(1).map(s => "+" + s)).replace("+1,4", "+2,4"));
    expect(changedCases(diff!, lines.join("\n"))).toEqual({ cases: [{ name: "adds", line: 5 }], whole: false });
  });

  test("a redundant unproved file row cannot override the named results in recorded evidence", () => {
    const file = "tests/cart.test.ts";
    const named = { file, test: "applies the coupon", proved: true, failedBefore: true, passedAfter: true };
    const fileRow = { file, unproved: true as const, proved: false, failedBefore: null, passedAfter: null };
    const evidence = {
      review: { status: "off" as const, builder: "anthropic" as const, changedLines: 1, findings: [], counts_as_post_pr_review: false as const },
      timeouts: { raises: [], violations: [] }, markers: { changed: [], tests: [] },
    };
    expect(qualityProblems({ ...evidence, fail_before: [named, fileRow] })).toEqual([]);
    expect(qualityProblems({ ...evidence, fail_before: [fileRow] })).toHaveLength(1);
    expect(qualityProblems({ ...evidence, fail_before: [named, { ...fileRow, file: "tests/total.test.ts" }] })).toHaveLength(1);
  });

  test("a shared fixture does not add an unproved file row beside judged cases", async () => {
    const text = SPEC("add(2, 3)").replace('test("adds"', 'const input = 2;\ntest("adds"').replace("add(2, 3)", "add(input, 3)");
    const r = run(BUG, { ...FIX, "tests/add.test.ts": text });
    const proofs = await failBeforeProof(parsePatch(r.patch), r.work, fakeDeps());
    expect(proofs.map(p => [p.test, p.proved])).toEqual([["adds", true]]);
  });

  test("a new test that fails without the non-test change and passes with it is proved, in a scratch copy", async () => {
    const r = run(BUG, { ...FIX, "tests/add.test.ts": SPEC("add(2, 3)") });
    const proofs = await failBeforeProof(parsePatch(r.patch), r.work, fakeDeps());
    expect(proofs).toEqual([{ file: "tests/add.test.ts", test: "adds", proved: true, failedBefore: true, passedAfter: true, exitBefore: 1, exitAfter: 0 }]);
    expect(readFileSync(join(r.work, "src/add.ts"), "utf8")).toContain("a + b");
  });

  test("a test that passes without the change is not proved", async () => {
    const r = run({ ...FIX }, { ...FIX, "src/extra.ts": "export const unused = 1;\n", "tests/add.test.ts": SPEC("add(2, 3)") });
    const [p] = await failBeforeProof(parsePatch(r.patch), r.work, fakeDeps());
    expect(p).toMatchObject({ file: "tests/add.test.ts", test: "adds", proved: false, failedBefore: false, passedAfter: true });
    expect(p!.note).toContain("passed without the change");
  });

  const sabotage = hunk("src/add.ts", ["-" + FIX["src/add.ts"].trim(), "+" + BUG["src/add.ts"].trim()]);
  const proofInput = (patch?: string) => ({
    builderModel: "sol", repo: "example/shop",
    repoUrl: "https://github.com/example/shop.git", slug: "add", evidence: JSON.stringify({ sabotage_patch: patch }),
  });
  const testOnly = (expr: string, patch?: string) => ({ ...run(FIX, { "tests/add.test.ts": SPEC(expr) }), ...proofInput(patch) });

  test("a new test passing with sabotage or failing after restoration is unproved", async () => {
    for (const [expr, failedBefore, passedAfter] of [["add(5, 0)", false, true], ["add(3, 3)", true, false]] as const) {
      const q = await runQuality(testOnly(expr, sabotage), fakeDeps());
      expect(q.fail_before).toMatchObject([{ test: "adds", sabotage: true, proved: false, failedBefore, passedAfter }]);
      expect(q.pr_body).not.toContain("regression guard");
      expect(q.ok).toBe(false);
      expect(qualityProblems(q)).toEqual([expect.stringContaining("has no fail-before proof")]);
    }
  });

  test("a CSS-only sabotage proves a changed case and restores the stylesheet", async () => {
    const path = "src/theme.css", css = "body { color: navy; }";
    const patch = hunk(path, ["-" + css, "+body { color: red; }"]);
    const test = 'import { expect, test } from "bun:test";\ntest("theme", async () => { expect(await Bun.file("src/theme.css").text()).toContain("navy"); });\n';
    const r = run({ "package.json": "{}", [path]: css + "\n" }, { "tests/theme.test.ts": test });
    const q = await runQuality({ ...proofInput(patch), ...r }, fakeDeps());
    expect(q.ok).toBe(true);
    expect(q.fail_before).toMatchObject([{ test: "theme", sabotage: true, proved: true }]);
    expect(readFileSync(join(r.work, path), "utf8")).toBe(css + "\n");
  });

  test("missing, stale or test-editing sabotage asks the builder to retry before tests or paid review", async () => {
    const testEdit = hunk("tests/add.test.ts", SPEC("add(2, 3)").trim().split("\n").map(l => " " + l).concat("+throw Error();"));
    const fixture = sabotage.replaceAll("src/add.ts", "fixtures/add.ts");
    for (const patch of [undefined, sabotage.replace("a + b", "a * b"), testEdit, fixture]) {
      const input = testOnly("add(2, 3)", patch);
      put(input.work, { "fixtures/add.ts": FIX["src/add.ts"] });
      const d = fakeDeps({ boxTests: async () => { throw Error("invalid proof ran"); } });
      const q = await runQuality(input, d);
      expect(d.calls).toHaveLength(0);
      expect(q.fail_before).toMatchObject([{ proved: false, failedBefore: null, passedAfter: null }]);
      expect(q.retry).toContain('Retry the test-only build with a valid "sabotage_patch"');
      expect(q.ok).toBe(false);
      expect(qualityProblems(q)).toEqual([q.retry!]);
    }
  });

  test("a file failure without a named changed case cannot prove sabotage", async () => {
    const input = testOnly("add(2, 3)", sabotage);
    const dynamic = SPEC("add(2, 3)").replace('"adds"', 'String("adds")');
    const q = await runQuality({ ...input, ...run(FIX, { "tests/add.test.ts": dynamic }) }, fakeDeps());
    expect(q.fail_before).toMatchObject([{ proved: false, exitBefore: 1, exitAfter: 0 }]);
    expect(qualityProblems(q)).toEqual([expect.stringContaining("plain string name on the declaration line")]);
    expect(q.ok).toBe(false);
  });

  test("a changed test file counts as well as a new one", async () => {
    const r = run({ ...BUG, "tests/add.test.ts": SPEC("add(5, 0)") }, { ...FIX, "tests/add.test.ts": SPEC("add(2, 3)") });
    const [p] = await failBeforeProof(parsePatch(r.patch), r.work, fakeDeps());
    expect(p).toMatchObject({ file: "tests/add.test.ts", test: "adds", proved: true });
  });
});

describe("raised test timeouts", () => {
  const raised = (path: string, before: string, after: string, ctx: string[] = [], evidence = "") =>
    timeoutRaises(files(hunk(path, [...ctx, `-${before}`, `+${after}`])), { evidence });

  test("detects the raise in each framework's form", () => {
    const cases: [string, string, string, string, number | null, number | null][] = [
      ["vitest", "vitest.config.ts", "  testTimeout: 5000,", "  testTimeout: 30_000,", 5000, 30000],
      ["vitest", "src/a.test.ts", "  vi.setConfig({ testTimeout: 1000 });", "  vi.setConfig({ testTimeout: 60 * 1000 });", 1000, 60000],
      ["vitest closing arg", "src/a.test.ts", "}, 5000);", "}, 20_000);", 5000, 20000],
      ["bun test", "tests/a.test.ts", "test(\"x\", async () => { await go(); }, 5000);", "test(\"x\", async () => { await go(); }, 60000);", 5000, 60000],
      ["bun with comment", "tests/a.test.ts", "}, 5000);", "}, 60000); // slow on CI", 5000, 60000],
      ["jest package config", "package.json", '    "testTimeout": 5000', '    "testTimeout": 90000', 5000, 90000],
      ["bun setDefaultTimeout", "tests/a.test.ts", "setDefaultTimeout(5000);", "setDefaultTimeout(30000);", 5000, 30000],
      ["bunfig", "bunfig.toml", "timeout = 5000", "timeout = 30000", 5000, 30000],
      ["bun cli", "package.json", "    \"test\": \"bun test --timeout 5000\",", "    \"test\": \"bun test --timeout 30000\",", 5000, 30000],
      ["jest", "src/a.test.js", "jest.setTimeout(5000);", "jest.setTimeout(45000);", 5000, 45000],
      ["jest config", "jest.config.js", "  testTimeout: 5000,", "  testTimeout: 0,", 5000, null],
      ["playwright", "e2e/a.spec.ts", "test.setTimeout(30000);", "test.setTimeout(120000);", 30000, 120000],
      ["playwright config", "playwright.config.ts", "  timeout: 30_000,", "  timeout: 90_000,", 30000, 90000],
      ["playwright option", "e2e/a.spec.ts", "test(\"x\", { timeout: 30000 }, async ({ page }) => {", "test(\"x\", { timeout: 100000 }, async ({ page }) => {", 30000, 100000],
      ["playwright slow", "e2e/a.spec.ts", "test(\"x\", async ({ page }) => {", "test(\"x\", async ({ page }) => { test.slow();", null, null],
    ];
    for (const [name, path, before, after, was, now] of cases) {
      const r = raised(path, before, after);
      expect([name, r.length]).toEqual([name, 1]);
      expect([name, r[0]!.before, r[0]!.after]).toEqual([name, was, now]);
      expect([name, r[0]!.allowed]).toEqual([name, false]);
    }
  });

  test("a lowered or unchanged timeout is not a raise; a new test file's own timeout is not a raise", () => {
    expect(raised("src/a.test.ts", "jest.setTimeout(30000);", "jest.setTimeout(5000);")).toEqual([]);
    expect(raised("src/a.test.ts", "const x = 1;", "const x = 2;")).toEqual([]);
    expect(raised("src/app.ts", "const t = { timeout: 1000 };", "const t = { timeout: 90000 };")).toEqual([]);
    expect(timeoutRaises(files(hunk("e2e/new.spec.ts", ["+test.setTimeout(90000);"], { isNew: true })), { evidence: "" })).toEqual([]);
    expect(timeoutRaises(files(hunk("src/a.test.ts", [" keep", "+jest.setTimeout(90000);"])), { evidence: "" })).toHaveLength(1);
  });

  const TABLE = "| test | before | after |\n|---|---|---|\n| spawn.test.ts cold start | 4.1s | 11.8s |\n";
  const SPAWN_CTX = ["+  const r = spawnSync(\"bun\", [\"--version\"]);"];
  const WHY = "+// why: spawns a cold bun runtime that takes 12s to load on CI";
  const flagged = (lines: string[], evidence: string) => timeoutRaises(files(hunk("tests/spawn.test.ts", lines)), { evidence });

  const browserWhy = "+// why: cold browser startup exceeds the previous CI timeout";
  for (const reporter of [true, false]) {
    test(`Playwright config counts as a browser runtime with reporter set to ${reporter}`, () => {
      const file = "playwright.config.ts";
      const ctx = reporter ? ['   outputDir: "playwright-report",'] : [];
      const result = raised(file, "  timeout: 30000,", "  timeout: 90000,", [...ctx, browserWhy], TABLE.replace("spawn.test.ts", file));
      expect(result).toMatchObject([{ spawns: true, allowed: true }]);
    });
  }

  test("a spec can navigate in beforeEach and raise test.setTimeout inside the case", () => {
    const ctx = [' import { test } from "@playwright/test";', ' test.beforeEach(async ({ page }) => { await page.goto("/"); });',
      ' test("cold start", async ({ page }) => {', browserWhy];
    const change = ["-  test.setTimeout(30000);", "+  test.setTimeout(90000);", " });"];
    expect(flagged([...ctx, ...change], TABLE)).toMatchObject([{ spawns: true, allowed: true }]);
    expect(flagged([...ctx.slice(0, -1), ...change], TABLE)).toMatchObject([{ why: false, allowed: false }]);
    expect(flagged([...ctx, ...change], "")).toMatchObject([{ timingTable: false, allowed: false }]);
  });

  test("browser imports and each browser fixture qualify independently, prose does not", () => {
    for (const [setup, spawns] of [
      ['import { test } from "@playwright/test";', true], ['import driver from "puppeteer";', true],
      ['test("loads", async ({ page }) => {});', true], ['test("loads", async ({ context, browser }) => {});', true],
      ['// import driver from "puppeteer";', false], ['const label = "@playwright/test";', false],
    ] as const) {
      const lines = [" " + setup, ' test("cold start", () => {', browserWhy, "-  test.setTimeout(30000);", "+  test.setTimeout(90000);", " });"];
      expect(flagged(lines, TABLE)).toMatchObject([{ spawns, allowed: spawns }]);
    }
  });

  test("a raise passes only with a spawn, a one-line why and a before/after timing table", () => {
    const raise = ["-}, 5000);", WHY, "+}, 30000);"];
    expect(flagged([...SPAWN_CTX, ...raise], TABLE)[0]).toMatchObject({ spawns: true, why: true, timingTable: true, allowed: true });
    expect(flagged([...SPAWN_CTX, "-}, 5000);", "+}, 30000);"], TABLE)[0]).toMatchObject({ why: false, allowed: false });
    expect(flagged(["+const x = 1;", ...raise], TABLE)[0]).toMatchObject({ spawns: false, allowed: false });
    expect(flagged(['+  expect(label).toBe("playwright"); // spawn("bun")', ...raise], TABLE)[0]).toMatchObject({ spawns: false, allowed: false });
    expect(flagged([...SPAWN_CTX, ...raise], "it got faster")[0]).toMatchObject({ timingTable: false, allowed: false });
    expect(flagged([...SPAWN_CTX, "+// raise the timeout", "-}, 5000);", "+}, 30000);"], TABLE)[0]!.why).toBe(false);
    expect(flagged([...SPAWN_CTX, "-}, 5000);", "+}, 30000);", "+// the old limit was too small", "+// why: because"], TABLE)[0]!.why).toBe(false);
  });

  test("a timing table needs before, after and two timings", () => {
    expect(hasTimingTable(TABLE)).toBe(true);
    expect(hasTimingTable("| a | b |\n|---|---|\n| 1s | 2s |")).toBe(false);
    expect(hasTimingTable("before 4s after 2s")).toBe(false);
    expect(hasTimingTable("| test | before | after |\n|---|---|---|\n| x | slow | fast |")).toBe(false);
  });

  test("the pull request body names the violation and what to do", () => {
    const raises = raised("src/a.test.ts", "jest.setTimeout(5000);", "jest.setTimeout(45000);");
    const body = prBody({ review: { status: "off", builder: "anthropic", changedLines: 2, findings: [], counts_as_post_pr_review: false, reason: "x" }, simplify: [], fail_before: [], timeouts: { raises, violations: raises }, markers: { changed: [], tests: [] } });
    expect(body).toContain("**violation** (no spawn, no why line, no before/after timing table); split or speed the test instead");
  });
});

describe("tests that use what the diff changes", () => {
  const UI = hunk("src/ui.tsx", [
    "-import { Button } from \"./Button\";",
    "-  <button data-testid=\"save-btn\" aria-label=\"Save draft\" role=\"tab\">Save draft</button>",
    "+  <button data-testid=\"submit-btn\" aria-label=\"Save draft\" role=\"link\">Submit</button>",
    "-  const title = \"Unchanged heading\";",
    "+  const title = \"Unchanged heading\";",
    "-  const gone = \"Welcome back\";",
    "-  // \"Comment text\"",
  ]);

  test("takes strings, roles and data markers from the removed lines, and leaves out what an added line keeps", () => {
    expect(changedMarkers(files(hunk("src/view.tsx", ["-  {/* The button kept its tab's own left, so it jumped; the sheet now fixes it to the window's edge. */}", "-  /* see", "-    'order-detail.css' for \"Old copy here\"", "-  */ <b>Send now</b>",
      "+  {/* 'Not shown either' */}<b>Send later</b>"]))).map(m => m.value).sort()).toEqual(["Send later", "Send now"]);
    expect(changedMarkers(files(hunk("src/view.tsx", ['-  <b title="src/**/*.ts">Pick files</b>']))).map(m => m.value)).toContain("Pick files");
    expect(changedMarkers(files(hunk("src/head.ts", ["-  <header>Order status<nav>", "+  <header>Delivery status<nav>"]))).map(m => m.value).sort()).toEqual(["Delivery status", "Order status"]);
    expect(changedMarkers(files(hunk("src/tag.ts", ["-  return `<${tag}>Save changes</${tag}>`;", "+  return `<${tag}>Send changes</${tag}>`;"]))).map(m => m.value)).toEqual(expect.arrayContaining(["Save changes", "Send changes"]));
    for (const file of ["src/api.ts", "types.d.ts"]) expect(changedMarkers(files(hunk(file, [
      "-  invalidate<T>(options: PurgeOptions): Promise<PurgeResult>;", "+  purge<T extends Map<string, T>>(options: T): Promise<Map<T, string>> | ReadonlySet<T>;"])))).toEqual([]);
    expect(changedMarkers(files(hunk("src/mail.ts", ["-  <p>Order shipped<br>", "+  <p>Order sent<br>", "   Details</p>`;"]))).map(m => m.value)).toEqual(expect.arrayContaining(["Order shipped", "Order sent"]));
    expect(changedMarkers(files(hunk("src/mail.ts", ["-  return `<b>Order shipped</b>`;", "+  return `<b>Order sent</b>`;"]))).map(m => m.value)).toEqual(expect.arrayContaining(["Order shipped", "Order sent"]));
    const m = changedMarkers(files(UI, hunk("src/ui.test.ts", ["-expect(\"Old assertion\")"])));
    expect(m.map((x) => `${x.kind}:${x.value}`)).toEqual(["testid:save-btn", "role:tab", "string:Welcome back", "testid:submit-btn", "role:link", "string:Submit"]);
  });

  const spec = (name: string, marker: string, passes: boolean) =>
    `import { expect, test } from "bun:test";\n// await page.getByTestId("${marker}")\ntest("${name}", () => { expect(${passes}).toBe(true); });\n`;

  test("suffix-list replay and other bare words, short strings and regex fragments trigger no search", async () => {
    const suffixes = String.raw`inc\\.? llc ltd\\.? corp\\.? corporation company co\\.? incorporated limited`.split(" ");
    const markers = changedMarkers(files(
      hunk("src/normalize.ts", suffixes.map((s) => `-  "${s}",`)),
      hunk("src/normalize.js", ['-const words = ["Inc", "Company", "company name", "[a-z]+"];']),
      hunk("src/parser.ts", [
        '-const aliases = ["company name", "internal_code", "old-token"];',
        '-const valid = count>0 && count<max;',
        '-const text = "company registration";',
        '-const inputs = ["enterprise", "a-b", "(?:north|south)", "[a-z]+", "^prefix", "word.*", "(?:new name)"];',
        '+const inputs = ["another", "x.y", "word{2}", "suffix$", "name?"];',
      ]),
    ));
    expect(markers).toEqual([]);
    expect(await testsUsingMarkers(markers, "/nonexistent", fakeDeps(), { run: true })).toEqual({ markers: [], tests: [] });
  });

  test("render files retain three-character literals, conditional copy and punctuation", () => {
    for (const ext of ["tsx", "jsx", "vue", "svelte", "astro", "html"]) {
      const m = changedMarkers(files(hunk(`src/view.${ext}`, [
        '-<Button>{saving ? "Saving" : "Save"}</Button>',
        '-<Modal okText="Delete" cancelText="Cancel" />',
        '-<FormattedMessage defaultMessage="Try" />',
        '-const msg = "Price ($)"',
        '-const id = "ab"',
      ])));
      expect(m.map((x) => x.value)).toEqual(["Saving", "Save", "Delete", "Cancel", "Try", "Price ($)"]);
    }
  });

  test("plain JS and MJS keep JSX conditional copy even without a React import", () => {
    for (const ext of ["js", "mjs"]) {
      const m = changedMarkers(files(
        hunk(`Btn.${ext}`, ['-<Button>{saving ? "Saving" : "Save"}</Button>']),
        hunk(`Panel.${ext}`, ['-{isOpen && "Close panel"}', '+{isOpen && "Close"}']),
      ));
      expect(m.map((x) => x.value)).toEqual(["Saving", "Save", "Close panel", "Close"]);
    }
  });

  test("plain JS recognizes React imports outside the patch", async () => {
    const work = temp("fleet-react-");
    put(work, {
      "Btn.js": 'import React from "react";\nexport const action = "Submit";',
      "button.spec.ts": 'test("renders", () => screen.getByText("Save"));',
    });
    const patch = Buffer.from(hunk("Btn.js", ['-export const action = "Save";', '+export const action = "Submit";']));
    const result = await runQuality({ patch, work, runTests: false, builderModel: "claude", evidence: "", repo: "", repoUrl: "", slug: "q" }, fakeDeps());
    expect(result.markers.tests.map((t) => t.file)).toEqual(["button.spec.ts"]);
    expect(result.ok).toBe(false);
  });

  test("plain TS validation, errors and exported sentences select their assertions", async () => {
    const work = temp("fleet-messages-");
    const messages = ["Name is required", "Enter a valid email", "Could not save project", "No projects yet", "Import contacts from CSV", "Try again!", "Are you sure?", "Name is missing."];
    const specs = messages.map((_, i) => `messages/${i}.spec.ts`);
    put(work, Object.fromEntries(specs.map((file, i) => [file, `test("renders", () => screen.getByText("${messages[i]}"));`])));
    expect(await selected(work,
      hunk("schema.ts", ['-.required("Name is required")', '+.required("Name is missing.")', '-.email("Enter a valid email")']),
      hunk("hook.ts", ['-setError("Could not save project")']),
      hunk("copy.ts", ['-export const EMPTY_STATE = "No projects yet"', '-export const HINT = "Import contacts from CSV"', '-const retry = "Try again!"', '-const prompt = "Are you sure?"']),
    )).toEqual(specs);
  });

  test("plain TS retains single-word message properties and navigation labels", () => {
    const keys = ["message", "description", "content", "heading", "subtitle", "helperText", "errorMessage", "emptyText"];
    const m = changedMarkers(files(hunk("nav.ts", [
      ...keys.map((key) => `-  ${key}: "label-${key}",`),
      '-  { name: "Settings", href: "/settings" }',
      '-  name: "Profile",',
      '-  href: "/profile",',
      '-  message: "Something went wrong"',
    ])));
    expect(m.map((x) => x.value)).toEqual([...keys.map((key) => `label-${key}`), "Settings", "Profile", "Something went wrong"]);
  });

  test("plain TS validation calls retain short and lowercase messages", () => {
    const markers = changedMarkers(files(hunk("schema.ts", [
      '-z.string().email("invalid email")', '-field.required("Required")', '-setError("try again")',
    ])));
    expect(markers.map((m) => m.value)).toEqual(["invalid email", "Required", "try again"]);
  });

  test("plain TS retains UI properties, calls and JSX", () => {
    const m = changedMarkers(files(hunk("src/columns.ts", [
      '-const columns = [{ accessorKey: "email", header: "Email" }]',
      '-const menu = [{ text: "Archive", icon, label: "OK", okText: "Delete" }]',
      '-confirm("Delete this project?")',
      '-toast.success("Changes saved.")',
      '-window.alert("Stop!")',
      '-const props = { "aria-label": "Author", role: "button", "data-testid": "who" }',
      '-const view = <Action customProp="Undo">Start</Action>',
      '-const msg = "internal message"',
    ])));
    expect(m.map((x) => x.value).sort()).toEqual([
      "Email", "Archive", "OK", "Delete", "Delete this project?", "Changes saved.", "Stop!", "Author", "button", "who", "Undo", "Start",
    ].sort());
  });

  test("only re-exports are quiet when exported copy contains from", () => {
    expect(changedMarkers(files(hunk("hint.tsx", [
      '-export { Button } from "./Button"',
      '-export * from "./Other"',
      '-export const HINT = "Import contacts from CSV"',
    ]))).map((m) => m.value)).toEqual(["Import contacts from CSV"]);
  });

  test("wrapped JSX text reaches a case-insensitive role assertion", async () => {
    const work = temp("fleet-wrapped-");
    put(work, { "button.spec.ts": 'test("save", () => screen.getByRole("button", { name: /save changes/i }));' });
    const m = changedMarkers(files(hunk("Button.tsx", [
      "   <button>", "-    Save changes", "+    Store changes", "   </button>",
    ])));
    expect(m.map((x) => [x.value, x.line])).toEqual([["Save changes", 2], ["Store changes", 2]]);
    const found = await testsUsingMarkers(m, work, fakeDeps(), { run: false });
    expect(found.tests.map((t) => t.file)).toEqual(["button.spec.ts"]);
  });

  test("short labels skip lowercase fixture keys and role options but match text and insensitive regexes", async () => {
    const work = temp("fleet-labels-");
    put(work, {
      "fixture.test.ts": 'const user = { name: "Ada", email: "a", type: "submit", status: "ok", title: "Dr" };',
      "path.test.ts": 'import { getUser } from "./name/index";',
      "role.test.ts": 'test("renders", () => screen.getByRole("button", { name: "Submit" }));',
      "regex.test.ts": 'import { test, expect } from "bun:test";\ntest("renders", () => expect("NAME").toMatch(/^name$/i));',
      "form.test.ts": 'import { test } from "bun:test";\nconst user = { name: "Ada" };\ntest("renders", () => "Name");\ntest.skip("other", () => user);',
    });
    const markers = changedMarkers(files(hunk("form.ts", ["Name", "Email", "Type", "Status", "Title"].map((name) => `-  header: "${name}",`))));
    const result = await testsUsingMarkers(markers, work, fakeDeps(), { run: true });
    expect(result.tests.map((t) => t.file)).toEqual(["form.test.ts", "regex.test.ts"]);
    expect(result.tests[0]).toMatchObject({ cases: ["renders"], status: "pass" });
    expect(result.tests[1]).toMatchObject({ cases: ["renders"], status: "pass" });
  });

  test("code words in a render file select only tests that quote them, and compared words, types and button types select none", async () => {
    const work = temp("fleet-code-words-");
    put(work, {
      "types.test.ts": 'const autoid: number = 1; const base = order.jobname;\ntest("renders", () => screen.getByRole("button", { name: "Go" }));',
      "quoted.test.ts": 'test("sorts", () => sortBy("jobname"));',
      "copy.test.ts": 'test("renders", () => screen.getByText("Sort jobs"));',
    });
    const markers = changedMarkers(files(hunk("Report.tsx", [
      '-  if (key === "autoid" || typeof a === "number") return "Sort jobs";',
      "-  return a.localeCompare(b, undefined, { sensitivity: 'base' });",
      '-  const [column] = useState("jobname");',
      '-  <button',
      '-    type="button"',
      '-  />',
    ])));
    expect(markers.map((m) => [m.value, m.quoted ?? false])).toEqual([["Sort jobs", false], ["base", true], ["jobname", true]]);
    const found = await testsUsingMarkers(markers, work, fakeDeps(), { run: false });
    expect(found.tests.map((t) => t.file)).toEqual(["copy.test.ts", "quoted.test.ts"]);
  });

  test("text a render file shows keeps its loose match beside code words", () => {
    const seen = (...lines: string[]) => changedMarkers(files(hunk("View.tsx", lines))).map((m) => [m.kind, m.value, m.quoted ?? false]);
    expect(seen('-<input name="email" aria-label="email" />')).toEqual([["aria", "email", false]]);
    expect(seen('-<input aria-label="email" name="email" />')).toEqual([["aria", "email", false]]);
    expect(seen('-  const type = "email";', '+  const type = "text";')).toEqual([["string", "email", true], ["string", "text", true]]);
    expect(seen('-<button type="button">Save</button>', '+<button type={isForm ? "submit" : "button"}>Save</button>', '-<input type="time" />')).toEqual([]);
    expect(seen("-<span>{count}{' items'}</span>")).toEqual([["string", "items", false]]);
    expect(seen('-<Badge text="iOS" />')).toEqual([["string", "iOS", false]]);
    expect(seen('-  if (tag === "button") go();', '+  if ("button" === tag) go();')).toEqual([]);
  });

  test("data attributes require the attribute context and only test ids count on additions", async () => {
    const work = temp("fleet-data-");
    put(work, {
      "dialog.test.ts": 'test("dialog", () => expect(menu).toHaveAttribute("data-state", "open"));',
      "side.test.ts": `test("menu", () => document.querySelector('[data-side="left"]'));`,
      "words.test.ts": 'test("open the menu on the left", () => {});',
    });
    const line = '<div data-state="open" data-side="left" />';
    const added = changedMarkers(files(hunk("Dialog.tsx", ["+" + line, '+<div data-cy="trigger" />'])));
    expect(added.map((x) => x.value)).toEqual(["trigger"]);
    for (const file of ["Dialog.tsx", "dialog.ts"]) {
      const m = changedMarkers(files(hunk(file, ["-" + line])));
      const found = await testsUsingMarkers(m, work, fakeDeps(), { run: false });
      expect(found.tests.map((t) => t.file)).toEqual(["dialog.test.ts", "side.test.ts"]);
    }
  });

  test("explicit UI text, locale values and attributes retain even short or ordinary labels", () => {
    const markers = changedMarkers(files(
      hunk("src/dialog.tsx", [
        '-<button role="tab" data-testid="x" aria-label="company" data-state="on">OK</button>',
        '+<button role="link" data-testid="y" aria-label="limited" data-state="off">Go</button>',
        '-<Action label="Accept" />',
        '+<Action label="Decline" />',
      ]),
      hunk("locales/en.json", ['-  "action": "Save"', '+  "action": "Send"']),
    ));
    expect(markers.map((m) => m.value).sort()).toEqual([
      "tab", "x", "company", "on", "OK", "link", "y", "limited", "off", "Go", "Accept", "Decline", "Save", "Send",
    ].sort());
  });

  test("a shared label reaches its own package and actual importers, excluding sibling modules and nested packages", async () => {
    const work = temp("fleet-importers-");
    const component = "libraries/kit/src/Button.tsx";
    const label = 'test("renders", () => screen.getByText("Send message"));';
    put(work, {
      "package.json": JSON.stringify({ workspaces: { packages: ["libraries/*", "clients/*"] } }),
      "libraries/kit/package.json": JSON.stringify({ name: "@widgets/kit", exports: { ".": "./src/index.ts", "./controls/*": "./src/*.tsx" } }),
      "libraries/kit/src/index.ts": 'export { Button } from "./Button.js";',
      [component]: 'export const Button = () => <button>Send message</button>;',
      "libraries/kit/src/Badge.tsx": "export const Badge = () => <b />;",
      "libraries/kit/button.test.ts": label,
      "clients/inbox/package.json": "{}",
      "clients/inbox/main.ts": 'import { Button } from "@widgets/kit";',
      "clients/inbox/page.test.ts": label,
      "clients/inbox/demo/package.json": "{}",
      "clients/inbox/demo/demo.test.ts": label,
      "clients/orders/package.json": "{}",
      "clients/orders/page.ts": 'const button = import("../../libraries/kit/src/Button");',
      "clients/orders/page.test.ts": label.replace("Send message", "Create message"),
      "clients/other/package.json": JSON.stringify({ dependencies: { "@widgets/kit": "workspace:*" } }),
      "clients/other/main.ts": 'import { Badge } from "@widgets/kit/controls/Badge";',
      "clients/other/page.test.ts": label,
      "clients/sales/main.ts": 'const control = require("@widgets/kit/controls/Button");',
      "clients/sales/page.test.ts": label,
      "root.test.ts": label,
    });
    const markers = changedMarkers(files(hunk(component, ["-<button>Create message</button>", "+<button>Send message</button>"])));
    const found = await testsUsingMarkers(markers, work, fakeDeps(), { run: false });
    expect(found.tests.map((t) => t.file)).toEqual([
      "clients/inbox/page.test.ts", "clients/orders/page.test.ts", "clients/sales/page.test.ts", "libraries/kit/button.test.ts",
    ]);
  });

  test("workspace globs and TS path aliases scope short labels to whole words in observing packages", async () => {
    const work = temp("fleet-workspaces-");
    const test = 'test("opens", () => screen.getByText("Go"));';
    put(work, {
      "pnpm-workspace.yaml": "packages:\n  - 'modules/*'\n",
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@common/*": ["modules/common/src/*"] } } }),
      "modules/common/src/Nav.tsx": "export const Nav = () => <a>Go</a>;",
      "modules/common/nav.test.ts": test,
      "modules/common/search.test.ts": test.replace("Go", "Google"),
      "modules/store/page.ts": 'import { Nav } from "@common/Nav";',
      "modules/store/page.test.ts": test,
      "modules/other/page.test.ts": test,
    });
    const markers = changedMarkers(files(hunk("modules/common/src/Nav.tsx", ["-<a>Start</a>", "+<a>Go</a>"])));
    const found = await testsUsingMarkers(markers, work, fakeDeps(), { run: false });
    expect(found.tests.map((t) => t.file)).toEqual(["modules/common/nav.test.ts", "modules/store/page.test.ts"]);
  });

  const saveTest = 'test("renders", () => screen.getByText("Save"));';
  async function selected(work: string, ...diffs: string[]) {
    const found = await testsUsingMarkers(changedMarkers(files(...diffs)), work, fakeDeps(), { run: false });
    return found.tests.map((t) => t.file);
  }

  test("only the touched package and its importers are searched: another app's own suite, shared suites and notes stay out", async () => {
    const work = temp("fleet-scope-");
    const uses = 'test("routes", () => expect(user.role).toBe("reviewer"));';
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
      "apps/app-a/package.json": JSON.stringify({ name: "app-a" }),
      "apps/app-a/worker/access.ts": 'export const canReview = (user: User) => user.role === "reviewer";',
      "apps/app-a/worker/access.test.ts": uses,
      "apps/app-a/tests/README.md": 'Sign in with the "reviewer" role.',
      "apps/portal/package.json": "{}",
      "apps/portal/src/gate.ts": 'import { canReview } from "../../app-a/worker/access";',
      "apps/portal/tests/gate.test.ts": uses,
      "apps/app-b/package.json": "{}",
      "apps/app-b/src/App.tsx": "export const App = () => <main />;",
      "apps/app-b/playwright.config.ts": "export default {};",
      "apps/app-b/e2e/review.spec.ts": uses,
      "apps/app-a-e2e/tests/review.spec.ts": uses,
      "e2e/review.spec.ts": uses,
      "docs/tests/roles.md": 'The "reviewer" role approves messages.',
    });
    expect(await selected(work, hunk("apps/app-a/worker/access.ts", [
      '-export const canReview = (user: User) => user.role === "reviewer";',
      '+export const canReview = (user: User) => user.role === "approver";',
    ]))).toEqual(["apps/app-a/worker/access.test.ts", "apps/portal/tests/gate.test.ts"]);
  });

  test("every changed source file is read: a role string renamed in server code reaches the tests that use it", () => {
    const roles = (path: string, before: string, after: string) => changedMarkers(files(hunk(path, [`-${before}`, `+${after}`])))
      .map((m) => `${m.kind}:${m.value}${m.quoted ? ":quoted" : ""}`);
    expect(roles("server/access.ts", 'if (user.role === "reviewer") return;', 'if (user.role === "approver") return;')).toEqual(["role:reviewer:quoted", "role:approver:quoted"]);
    expect(roles("server/access.ts", 'const ROLES = ["owner", "reviewer"];', 'const ROLES = ["owner", "approver"];')).toEqual(["role:reviewer:quoted", "role:approver:quoted"]);
    expect(roles("api/auth.py", '    if role == "reviewer":', '    if role == "approver":')).toEqual(["role:reviewer:quoted", "role:approver:quoted"]);
    expect(roles("server/log.ts", 'log("role changed", detail);', 'log("role changed", detail, now);')).toEqual([]);
    expect(roles("README.md", 'The "reviewer" role.', 'The "approver" role.')).toEqual([]);
  });

  test("dist subpath exports resolve the actual nested source entry", async () => {
    const work = temp("fleet-dist-");
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "packages/ui/package.json": JSON.stringify({ name: "@acme/ui", exports: {
        "./buttons": { import: "./dist/components/buttons/index.mjs" }, "./cards": "./dist/cards.js",
      } }),
      "packages/ui/src/components/buttons/index.ts": 'export * from "./Button"',
      "packages/ui/src/components/buttons/Button.tsx": "export const Button = () => <button/>",
      "packages/ui/src/cards.ts": "export const Card = 1",
      "apps/admin/page.ts": 'import { Button } from "@acme/ui/buttons"',
      "apps/admin/save.test.ts": saveTest,
      "apps/cards/page.ts": 'import { Card } from "@acme/ui/cards"',
      "apps/cards/save.test.ts": saveTest,
    });
    expect(await selected(work, hunk("packages/ui/src/components/buttons/Button.tsx", ["-<b>Save</b>"]))).toEqual(["apps/admin/save.test.ts"]);
  });

  test("inherited TS paths resolve relative to their declaring config", async () => {
    const work = temp("fleet-extends-");
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "tsconfig.base.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@widgets/*": ["packages/ui/src/*"] } } }),
      "config/tsconfig.shared.json": '{"extends":"../tsconfig.base.json"}',
      "apps/shop/tsconfig.json": '{"extends":"../../config/tsconfig.shared"}',
      "packages/ui/src/Button.tsx": "export const Button = () => <button/>",
      "apps/shop/page.ts": 'import { Button } from "@widgets/Button"',
      "apps/shop/save.test.ts": saveTest,
      "apps/other/page.ts": 'import { Button } from "@widgets/Button"',
      "apps/other/save.test.ts": saveTest,
    });
    expect(await selected(work, hunk("packages/ui/src/Button.tsx", ["-<b>Save</b>"]))).toEqual(["apps/shop/save.test.ts"]);
  });

  test("dynamic locale JSON reaches consumers of its package", async () => {
    const work = temp("fleet-locale-");
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "packages/i18n/package.json": '{"name":"@acme/i18n"}',
      "packages/i18n/locales/en.json": '{"save":"Submit"}',
      "packages/i18n/src/index.ts": 'export const messages = import.meta.glob("../locales/*.json")',
      "apps/static/main.ts": 'import en from "../../packages/i18n/locales/en.json"',
      "apps/static/save.test.ts": saveTest,
      "apps/web/main.ts": 'import { messages } from "@acme/i18n"',
      "apps/web/save.test.ts": saveTest,
      "apps/other/save.test.ts": saveTest,
    });
    expect(await selected(work, hunk("packages/i18n/locales/en.json", ['-"save":"Save"', '+"save":"Submit"'])))
      .toEqual(["apps/static/save.test.ts", "apps/web/save.test.ts"]);
  });

  test("a delete and add move checks both old and new copy in the component's consumers", async () => {
    const work = temp("fleet-move-");
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "packages/ui/src/buttons/Button.tsx": "export const Button = () => <button>Submit</button>",
      "packages/ui/src/Card.tsx": "export const Card = () => <div/>",
      "apps/web/main.ts": 'import { Button } from "../../packages/ui/src/buttons/Button"',
      "apps/web/old.test.ts": saveTest,
      "apps/web/new.test.ts": saveTest.replace("Save", "Submit"),
      "apps/other/main.ts": 'import { Card } from "../../packages/ui/src/Card"',
      "apps/other/save.test.ts": saveTest,
    });
    const removed = hunk("packages/ui/src/Button.tsx", ["-<button>Save</button>"]).replace("--- a/", "deleted file mode 100644\n--- a/");
    expect(await selected(work, removed, hunk("packages/ui/src/buttons/Button.tsx", ["+<button>Submit</button>"], { isNew: true })))
      .toEqual(["apps/web/new.test.ts", "apps/web/old.test.ts"]);
  });

  test("an unrelated index edit cannot take a deleted view away from its package consumers", async () => {
    const work = temp("fleet-index-");
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "packages/ui/src/index.ts": "export const Card = 1;",
      "apps/admin/main.ts": 'import { Card } from "../../packages/ui/src";',
      "apps/admin/save.test.ts": saveTest,
      "apps/web/src/Landing/index.tsx": "export const Home = () => <b>Next</b>",
      "apps/web/save.test.ts": saveTest,
      "apps/web/next.test.ts": saveTest.replace("Save", "Next"),
    });
    const removed = hunk("packages/ui/src/Legacy/index.tsx", ["-<button>Save</button>"]).replace("--- a/", "deleted file mode 100644\n--- a/");
    const home = "apps/web/src/Landing/index.tsx";
    expect(await selected(work, removed, hunk(home, ["-<b>Back</b>", "+<b>Next</b>"])))
      .toEqual(["apps/admin/save.test.ts", "apps/web/next.test.ts"]);
    expect(await selected(work, removed, hunk(home, ["+<b>Next</b>"], { isNew: true })))
      .toEqual(["apps/admin/save.test.ts"]);
  });

  test("ambiguous moves retain the original package and both potential consumers", async () => {
    const work = temp("fleet-ambiguous-");
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "packages/ui/src/index.ts": "export const Card = 1;",
      "apps/admin/main.ts": 'import { Card } from "../../packages/ui/src";',
      "apps/admin/save.test.ts": saveTest,
      "apps/shop/Button.tsx": "export const Button = () => <button>Buy</button>",
      "apps/shop/save.test.ts": saveTest,
      "apps/web/Button.tsx": "export const Button = () => <button>Submit</button>",
      "apps/web/save.test.ts": saveTest,
    });
    const removed = hunk("packages/ui/src/Button.tsx", ["-<button>Save</button>"]).replace("--- a/", "deleted file mode 100644\n--- a/");
    expect(await selected(work, removed,
      hunk("apps/shop/Button.tsx", ["+<button>Buy</button>"], { isNew: true }),
      hunk("apps/web/Button.tsx", ["+<button>Submit</button>"], { isNew: true }),
    )).toEqual(["apps/admin/save.test.ts", "apps/shop/save.test.ts", "apps/web/save.test.ts"]);
    const second = removed.replaceAll("packages/ui", "packages/other");
    expect(await selected(work, removed, second,
      hunk("apps/web/Button.tsx", ["+<button>Submit</button>"], { isNew: true }),
    )).toEqual(["apps/admin/save.test.ts", "apps/web/save.test.ts"]);
  });

  test("marker scope follows each file even for repeated values and separate cases in one test file", async () => {
    const work = temp("fleet-scopes-");
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["units/*"] }),
      "units/a/package.json": "{}",
      "units/b/package.json": "{}",
      "units/a/view.test.ts": 'import { test } from "bun:test";\ntest("local", () => "Shared label");\ntest.skip("foreign", () => "Remote label");',
      "units/b/view.test.ts": 'import { test } from "bun:test";\ntest("local", () => "Shared label");',
      "units/c/view.test.ts": 'test("unrelated", () => "Shared label");',
    });
    const markers = changedMarkers(files(
      hunk("units/a/view.tsx", ["-<span>Shared label</span>"]),
      hunk("units/b/view.tsx", ["-<span>Shared label</span>", "-<span>Remote label</span>"]),
    ));
    const found = await testsUsingMarkers(markers, work, fakeDeps(), { run: true });
    expect(found.tests.map((t) => [t.file, t.markers, t.cases, t.status])).toEqual([
      ["units/a/view.test.ts", ["Shared label"], ["local"], "pass"],
      ["units/b/view.test.ts", ["Shared label"], ["local"], "pass"],
    ]);
  });

  test("a marker inside a table or loop test passes only when the tests that table or loop made ran and passed", async () => {
    const work = temp("fleet-computed-");
    const plain = 'import { expect, test } from "bun:test";\ntest("plain", () => {});\n';
    put(work, {
      "package.json": "{}",
      "table.test.ts": `${plain}test.each([1, 2])("saves %i", (n) => { expect("Send invoice").toBeTruthy(); });`,
      "loop.test.ts": `${plain}for (const n of [1, 2]) test(\`saves \${n}\`, () => { expect("Send invoice").toBeTruthy(); });`,
      "failing.test.ts": `${plain}test.each([1, 2])("saves %i", (n) => { expect("Send invoice" && n).toBe(1); });`,
      "skipped.test.ts": `${plain}for (const n of [1]) test.skip(\`saves \${n}\`, () => { expect("Send invoice").toBeTruthy(); });`,
      "other.test.ts": `${plain}for (const n of [] as number[]) test(\`saves \${n}\`, () => { expect("Send invoice").toBeTruthy(); });\nfor (const n of [1]) test(\`loads \${n}\`, () => {});`,
      "neighbour.test.ts": `${plain}for (const n of [1]) test.skip(\`loads \${n}\`, () => {});\ntest.each([\n  ["a (b)", 1],\n  ["c", 2],\n])("saves %s ($)", (n) => { expect("Send invoice").toBeTruthy(); });`,
      "variable.test.ts": `${plain}const title = "saves";\ntest.each([1])(title, () => { expect("Send invoice").toBeTruthy(); });`,
      "empty.test.ts": `${plain}test.each([] as number[])("saves %i", () => { expect("Send invoice").toBeTruthy(); });`,
    });
    const found = await testsUsingMarkers(changedMarkers(files(hunk("view.tsx", ["-<b>Send invoice</b>"]))), work, fakeDeps(), { run: true });
    expect(Object.fromEntries(found.tests.map((t) => [t.file, t.status]))).toEqual({
      "table.test.ts": "pass", "loop.test.ts": "pass", "failing.test.ts": "fail", "skipped.test.ts": "not-run", "empty.test.ts": "not-run",
      "other.test.ts": "not-run", "neighbour.test.ts": "pass", "variable.test.ts": "pass",
    });
    expect(found.tests.find((t) => t.file === "skipped.test.ts")!.note).toContain("saves ${n}");
  });

  test("a marker in a helper runs the tests that import it, through other helpers and path aliases", async () => {
    const work = temp("fleet-helper-");
    const spec = (from: string, value = '"Send invoice"') =>
      `import { expect, test } from "bun:test";\nimport { label } from "${from}";\ntest("shows it", () => { expect(label).toBe(${value}); });`;
    put(work, {
      "package.json": "{}",
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"], "@/help/*": ["./tests/helpers/*"] } } }),
      "tests/helpers/label.ts": 'export const label = "Send invoice";',
      "tests/helpers/again.ts": 'export { label } from "./label";',
      "tests/direct.test.ts": spec("./helpers/label"),
      "tests/through.test.ts": spec("./helpers/again"),
      "tests/alias.test.ts": spec("@/help/label"),
      "tests/vitest.setup.ts": 'import { label } from "./helpers/label";\nexport const seeded = label;',
      "tests/helpers/fixture.ts": 'import { adminTest } from "../fixtures";\nexport const title = "Send invoice";\nadminTest.skip("checkout", () => {});',
      "tests/uses-fixture.test.ts": 'import { test } from "bun:test";\nimport { title } from "./helpers/fixture";\ntest("smoke", () => { title; });',
      "tests/helpers/unclear.ts": 'export const heading = "Send invoice";',
      "tests/uses-unclear.test.ts": 'import { test } from "bun:test";\nimport { heading } from "./helpers/unclear";\ntest("smoke", () => { heading; });',
      "tests/checkout.ts": 'import { test } from "bun:test";\nimport { heading } from "./helpers/unclear";\ntest("checkout", () => { heading; });',
      "tests/wrong.test.ts": spec("./helpers/label", '"Send" + " bill"'),
      "tests/unrelated.test.ts": 'import { test } from "bun:test";\ntest("other", () => {});',
      "tests/helpers/unused.ts": 'export const title = "Send invoice";',
      "tests/helpers/declares.ts": 'import { test } from "bun:test";\nexport const check = (name: string) => test(name, () => "Send invoice");',
      "tests/uses-declares.test.ts": 'import { check } from "./helpers/declares";\ncheck("made elsewhere");',
    });
    const markers = changedMarkers(files(hunk("view.tsx", ["-<b>Send invoice</b>"])));
    const found = await testsUsingMarkers(markers, work, fakeDeps(), { run: true });
    expect(Object.fromEntries(found.tests.map((t) => [t.file, t.status]))).toEqual({
      "tests/alias.test.ts": "pass", "tests/direct.test.ts": "pass", "tests/through.test.ts": "pass", "tests/wrong.test.ts": "fail",
      "tests/helpers/unused.ts": "not-run", "tests/uses-declares.test.ts": "pass",
      "tests/helpers/fixture.ts": "not-run", "tests/helpers/unclear.ts": "not-run",
    });
    expect(found.tests.find((t) => t.file === "tests/through.test.ts")).toMatchObject({ markers: ["Send invoice"], cases: ["shows it"] });
  });

  test("every matching file runs past 50, including the component's own test sorted last", async () => {
    const work = temp("fleet-partial-");
    const patch = Buffer.from(hunk("packages/ui/view.tsx", ["-<b>Send message</b>"]));
    const input = { patch, work, builderModel: "claude", evidence: "", repo: "", repoUrl: "", slug: "q" };
    let calls = 0, failLast = false;
    const deps = fakeDeps({ runTests: async (argv) => {
      calls++;
      const failure = failLast && argv[2] === "./packages/ui/view.test.ts";
      writeFileSync(argv.at(-1)!.split("=")[1]!, `<testcase name="renders" line="1">${failure ? "<failure/>" : ""}</testcase>`);
      return { code: failure ? 1 : 0, out: "", err: "" };
    } });
    const body = 'test("renders", () => screen.getByText("Send message"));';
    put(work, {
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "packages/ui/view.tsx": "export const View = () => <b/>",
      "apps/web/main.ts": 'import { View } from "../../packages/ui/view"',
      "apps/other/unrelated.test.ts": body,
      ...Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`apps/web/${i}.test.ts`, body])),
      "packages/ui/view.test.ts": body,
    });
    const listed = await runQuality({ ...input, runTests: false }, deps);
    expect(listed.markers.tests.filter((t) => t.status === "not-run")).toHaveLength(51);
    expect(listed.ok).toBe(false);
    const q = await runQuality(input, deps);
    expect(calls).toBe(51);
    expect(q.markers.tests).toHaveLength(51);
    expect(q.ok).toBe(true);
    failLast = true;
    const failed = await runQuality(input, deps);
    expect(failed.markers.tests.at(-1)).toMatchObject({ file: "packages/ui/view.test.ts", status: "fail" });
    expect(failed.pr_body).toContain("packages/ui/view.test.ts");
    expect(failed.ok).toBe(false);
  });

  test("previously recorded partial evidence cannot clear a PR even if every listed file passed", () => {
    expect(qualityProblems({
      review: { status: "off", builder: "anthropic", changedLines: 2, findings: [], counts_as_post_pr_review: false, reason: "off" },
      fail_before: [], timeouts: { raises: [], violations: [] },
      markers: { changed: [], partial: true, matched: 2, tests: [{ file: "a.test.ts", markers: ["Save"], command: [], status: "pass" }] },
    })).toEqual([expect.stringMatching(/partial marker coverage/i)]);
  });

  test("finds the test files that use them with rg, runs them, and lists the run commands", async () => {
    const r = run(
      { "src/ui.tsx": "<button data-testid=\"save-btn\" role=\"tab\">Welcome back</button>\n", "e2e/save.spec.ts": spec("save", "save-btn", false), "tests/tabs.test.ts": "import { test } from \"bun:test\";\n// getByRole('tab')\ntest(\"tabs\", () => {});\n", "tests/other.test.ts": spec("other", "unrelated", true) },
      { "src/ui.tsx": "<button data-testid=\"submit-btn\" role=\"link\">Submit</button>\n" },
    );
    const markers = changedMarkers(parsePatch(r.patch));
    expect(markers.map((m) => `${m.kind}:${m.value}`)).toEqual(["testid:save-btn", "role:tab", "string:Welcome back", "testid:submit-btn", "role:link", "string:Submit"]);
    const found = await testsUsingMarkers(markers, r.work, fakeDeps(), { run: true });
    expect(found.tests.map((t) => [t.file, t.markers, t.status, t.command])).toEqual([
      ["e2e/save.spec.ts", ["save-btn"], "fail", ["bun", "test", "./e2e/save.spec.ts"]],
      ["tests/tabs.test.ts", ["tab"], "pass", ["bun", "test", "./tests/tabs.test.ts"]],
    ]);
    expect(found.tests[0]!.exit).toBe(1);

    const listed = await testsUsingMarkers(markers, r.work, fakeDeps(), { run: false });
    expect(listed.tests.every((t) => t.status === "not-run")).toBe(true);
    const body = prBody({ review: { status: "off", builder: "anthropic", changedLines: 2, findings: [], counts_as_post_pr_review: false, reason: "x" }, simplify: [], fail_before: [], timeouts: { raises: [], violations: [] }, markers: { changed: found.markers, tests: found.tests } });
    expect(found.tests.map((t) => t.cases)).toEqual([["save"], ["tabs"]]);
    expect(body).toContain("| e2e/save.spec.ts | `save-btn` | `bun test ./e2e/save.spec.ts` | fail (exit 1); cases save |");
  });

  test("a long list of passing marker tests is named without its cases, so the PR body stays inside GitHub's limit", () => {
    const row = (file: string, status: "pass" | "fail" | "left-for-mac") => ({ file, status, markers: ["save-btn"], command: ["bun", "test", file, "-t", "saves the order".repeat(20)], cases: ["saves", "saves twice"] });
    const body = (count: number) => prBody({ review: { status: "off", builder: "anthropic", changedLines: 2, findings: [], counts_as_post_pr_review: false, reason: "x" }, simplify: [], fail_before: [],
      timeouts: { raises: [], violations: [] },
      markers: { changed: [], tests: [...Array.from({ length: count }, (_, i) => row(`tests/pass-${i}.test.ts`, "pass")), row("tests/broken.test.ts", "fail"),
        { ...row("tests/partly-off.test.ts", "pass"), note: "already off on main: saves" }] } });

    const long = body(400);
    expect(long.length).toBeLessThan(25_000);
    expect(long).toContain("400 more test files pass:");
    // The post-merge check picks its tests from the names in the body.
    expect(namedTests(long)).toHaveLength(402);
    expect(long).toContain("| tests/broken.test.ts |");
    expect(long).toContain("already off on main: saves");

    const noted = prBody({ review: { status: "off", builder: "anthropic", changedLines: 2, findings: [], counts_as_post_pr_review: false, reason: "x" }, simplify: [], fail_before: [],
      timeouts: { raises: [], violations: [] },
      markers: { changed: [], tests: Array.from({ length: 200 }, (_, i) => ({ ...row(`tests/mac-${i}.test.ts`, "left-for-mac"), command: ["bun", "test", `tests/mac-${i}.test.ts`],
        cases: Array.from({ length: 15 }, () => "saves the order once"), note: "not run here, run it on the Mac" })) } });
    expect(noted.length).toBeLessThan(40_000);
    expect(noted).toContain("| tests/mac-199.test.ts | `save-btn` | `bun test tests/mac-199.test.ts` | left-for-mac: not run here, run it on the Mac |");

    const short = body(3);
    expect(short).toContain("| tests/pass-0.test.ts |");
    expect(short).not.toContain("more test files pass");
  });

  test("picks the runner from package.json and finds rg", async () => {
    expect(ripgrep().argv.length).toBeGreaterThan(0);
    const dir = temp("fleet-runner-");
    const { testCommand } = await import("../lib/quality");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vitest: "1" } }));
    expect(testCommand(dir, "a.test.ts")).toEqual(["bunx", "vitest", "run", "a.test.ts"]);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { "@playwright/test": "1" } }));
    expect(testCommand(dir, "e2e/a.spec.ts")).toEqual(["bunx", "playwright", "test", "e2e/a.spec.ts"]);
  });

  test("a diff that removes no marker searches nothing", async () => {
    const none = await testsUsingMarkers(changedMarkers(files(hunk("src/a.ts", ["-const a = 1;", "+const a = 2;"]))), "/nonexistent", fakeDeps(), { run: true });
    expect(none).toEqual({ markers: [], tests: [] });
  });
});

describe("fleet quality <run-dir>", () => {
  /** A finished run folder: the worktree, its patch, and the report CodexProgress wrote. */
  function runDir(o: { ui?: boolean } = {}) {
    const BUG = { "package.json": "{}", "src/add.ts": "export const add = (a: number, b: number) => a - b;\n", ...(o.ui ? { "src/ui.tsx": "<b data-testid=\"save-btn\"/>\n", "e2e/save.spec.ts": "import { expect, test } from \"bun:test\";\n// getByTestId(\"save-btn\")\ntest(\"s\", () => { expect(1).toBe(2); });\n" } : {}) };
    const AFTER = { "src/add.ts": "export const add = (a: number, b: number) => a + b;\n", "tests/add.test.ts": "import { expect, test } from \"bun:test\";\nimport { add } from \"../src/add\";\ntest(\"adds\", () => { expect(add(2, 3)).toBe(5); });\n", ...(o.ui ? { "src/ui.tsx": "<b data-testid=\"submit-btn\"/>\n" } : {}) };
    const dir = temp("fleet-run-dir-");
    const built = run(BUG, AFTER);
    Bun.spawnSync(["mv", built.work, join(dir, "work")]);
    writeFileSync(join(dir, "run.patch"), built.patch);
    writeFileSync(join(dir, "sol-result.json"), JSON.stringify({ verdict: "success", model: "gpt-6.2-sol", co_authored_by: "Co-Authored-By: gpt-6.2-sol", final_message: "done", checks_status: "pass" }) + "\n");
    return dir;
  }
  const report = (dir: string) => JSON.parse(readFileSync(join(dir, "sol-result.json"), "utf8"));
  const quality = (dir: string) => JSON.parse(readFileSync(join(dir, "sol-quality.json"), "utf8"));
  const quiet = async <T>(f: () => Promise<T>) => { const log = console.log; console.log = () => {}; try { return await f(); } finally { console.log = log; } };

  test("runs every gate on the patch and worktree and writes the result beside the report, which keeps every byte", async () => {
    const dir = runDir();
    const before = readFileSync(join(dir, "sol-result.json"));
    const d = fakeDeps({ workerOut: reply("pass", []) });
    expect(await quiet(() => qualityCli([dir], d))).toBe(0);
    const q = quality(dir);
    expect(readFileSync(join(dir, "sol-result.json")).equals(before)).toBe(true);
    expect(report(dir)).toMatchObject({ verdict: "success", model: "gpt-6.2-sol", checks_status: "pass" });
    expect(q).toMatchObject({ ok: true, review: { status: "reviewed", builder: "openai", reviewer: "anthropic" }, simplify: [], timeouts: { violations: [] } });
    expect(q.fail_before).toEqual([{ file: "tests/add.test.ts", test: "adds", proved: true, failedBefore: true, passedAfter: true, exitBefore: 1, exitAfter: 0 }]);
    expect(q.pr_body).toContain("### Fail-before proof");
    expect(d.calls[0]!.argv).toContain("opus");
  });

  for (const withNote of [false, true]) test(`a medium finding nobody answered says so in the report and PR ${withNote ? "and never borrows the unit's note" : "without a unit note"}`, async () => {
    const dir = runDir(), saved = process.env.FLEET_LEDGER;
    try {
      process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
      const ledger = new Ledger(process.env.FLEET_LEDGER);
      const reason = "R1: yes, give this overflow guard fix to Fleet";
      await ledger.triage("fleet/tools#77", "take", withNote ? { override: { judged: "blocked", reason } } : {});
      await ledger.dispatch("fleet/tools#77", { runId: basename(dir), host: "box", leaseMs: 60000 });
      const d = fakeDeps({ workerOut: reply("concerns", [{ severity: "medium", summary: "Add an overflow guard" }]) });
      const args = [dir, "--repo", "https://github.com/fleet/tools.git"];
      expect(await quiet(() => qualityCli(args, d))).toBe(0);
      const q = quality(dir);
      const note = "advisory, not fixed: below the blocking severity";
      expect(q.review.findings).toMatchObject([{ id: "R1", status: "rebutted", note }]);
      expect(q.pr_body).toContain(`| R1 | medium |  | Add an overflow guard | not fixed | ${note} |`);
      writeFileSync(join(dir, "review-responses.json"), JSON.stringify([{ review_id: q.review.review_id, patch_sha256: q.patch_sha256,
        id: "R1", status: "rebutted", note: "Inputs are\nalready bounded" }]));
      expect(await quiet(() => qualityCli(args, d))).toBe(0);
      expect(quality(dir).review.findings[0].note).toBe("Inputs are already bounded");
      expect(quality(dir).pr_body).toContain("| rebutted | Inputs are already bounded |");
    } finally {
      if (saved === undefined) delete process.env.FLEET_LEDGER;
      else process.env.FLEET_LEDGER = saved;
    }
  });

  test("evidence saved while advisory rows still read rebutted stays valid", () => {
    const dir = mkdtempSync(join(tmpdir(), "fleet-evidence-")), head = "b".repeat(40);
    try {
      const f = { id: "R1", severity: "medium" as const, summary: "Add a guard", status: "rebutted" as const, note: "advisory, not fixed: below the blocking severity" };
      const save = (row: string) => recordEvidence({ repo: "fleet/tools", base: "main", base_sha: "a".repeat(40), head, files: [],
        quality: { review: { findings: [f] }, pr_body: row } } as never, dir);
      save(findingRow(f));
      expect(findingRow(f)).toContain("| not fixed |");
      expect(savedEvidence("fleet/tools", "main", head, dir)).not.toBeNull();
      save(findingRow(f).replace("| not fixed |", "| rebutted |"));
      expect(savedEvidence("fleet/tools", "main", head, dir)).not.toBeNull();
      save("| R1 | something else |");
      expect(savedEvidence("fleet/tools", "main", head, dir)).toBeNull();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("findings open the gate shut until the builder answers them; a second run keeps the review it already paid for", async () => {
    const dir = runDir();
    const d = fakeDeps({ workerOut: reply("concerns", [{ severity: "high", file: "src/add.ts", line: 1, summary: "no overflow guard" }]) });
    expect(await quiet(() => qualityCli([dir], d))).toBe(1);
    expect(quality(dir).review.findings[0]).toMatchObject({ id: "R1", status: "open" });

    writeFileSync(join(dir, "review-responses.json"), JSON.stringify([{ review_id: quality(dir).review.review_id, patch_sha256: quality(dir).patch_sha256, id: "R1", status: "rebutted", note: "numbers are doubles here; overflow is not a failure mode" }]));
    expect(await quiet(() => qualityCli([dir], d))).toBe(0);
    expect(d.calls).toHaveLength(1);
    expect(quality(dir).review.findings[0]).toMatchObject({ status: "rebutted", note: expect.stringContaining("doubles") });
    expect(quality(dir).pr_body).toContain("rebutted");
    await quiet(() => qualityCli([dir, "--rereview"], d));
    expect(d.calls).toHaveLength(2);
  });

  test("the summary counts a marker test left for the Mac apart from those not passing", async () => {
    const dir = runDir({ ui: true }), out: string[] = [], log = console.log;
    console.log = (line: string) => { out.push(line); };
    try { expect(await qualityCli([dir], fakeDeps({ macTests: () => ["e2e/*.spec.ts"] }))).toBe(0); } finally { console.log = log; }
    expect(out.join("\n")).toContain("0 marker tests not passing, 1 left for the Mac (e2e/save.spec.ts)");
  });

  test("a failing marker test fails the run and lands in the PR body", async () => {
    const dir = runDir({ ui: true });
    expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(1);
    const q = quality(dir);
    expect(q.ok).toBe(false);
    expect(q.markers.tests).toMatchObject([{ file: "e2e/save.spec.ts", markers: ["save-btn"], status: "fail" }]);
    expect(q.pr_body).toContain("bun test ./e2e/save.spec.ts");
  });

  test("bad input is refused and a secret never reaches the report", async () => {
    const silent = async (args: string[]) => { const err = console.error; console.error = () => {}; try { return await qualityCli(args, fakeDeps()); } finally { console.error = err; } };
    expect(await silent([])).toBe(2);
    expect(await silent([join(tmpdir(), "no-such-run-dir")])).toBe(2);
    const dir = runDir();
    writeFileSync(join(dir, "other-result.json"), "{\"verdict\":\"success\"}\n");
    expect(() => reportFileFor(dir)).toThrow("2 run reports");
    expect(reportFileFor(dir, "Sol")).toBe(join(dir, "sol-result.json"));
    const file = join(dir, "sol-result.json"), before = readFileSync(file, "utf8");
    const result = await runQuality({ patch: readFileSync(join(dir, "run.patch")), work: join(dir, "work"), builderModel: "gpt", evidence: "", repo: "", repoUrl: "", slug: "s", runTests: false }, fakeDeps());
    expect(() => writeQuality(file, { ...result, pr_body: `key sk-ant-api03-${"a".repeat(40)}` })).toThrow("credential-shaped");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(existsSync(join(dir, ".sol-result.json.tmp"))).toBe(false);
  });
});


describe("quality gates before publication", () => {
  const quiet = async <T>(f: () => Promise<T>) => { const log = console.log, err = console.error; console.log = () => {}; console.error = () => {}; try { return await f(); } finally { console.log = log; console.error = err; } };
  const BUG = { "package.json": "{}", "src/add.ts": "export const add = (a: number, b: number) => a - b;\n" };
  const FIX = { "package.json": "{}", "src/add.ts": "export const add = (a: number, b: number) => a + b;\n" };
  const spec = (...cases: [string, string][]) => `import { expect, test } from "bun:test";\nimport { add } from "../src/add";\n${cases.map(([name, body]) => `test(${JSON.stringify(name)}, () => { expect(${body}).toBe(true); });`).join("\n")}\n`;
  /** A run folder whose worktree goes from `base` to `after`, with its patch and the builder's report. */
  function folder(base: Record<string, string>, after: Record<string, string>, finalMessage = "done") {
    const dir = temp("fleet-run-dir-");
    const built = run(base, after);
    Bun.spawnSync(["mv", built.work, join(dir, "work")]);
    writeFileSync(join(dir, "run.patch"), built.patch);
    writeFileSync(join(dir, "sol-result.json"), JSON.stringify({ verdict: "success", model: "gpt-6.2-sol", final_message: finalMessage }) + "\n");
    return dir;
  }
  const quality = (dir: string) => JSON.parse(readFileSync(join(dir, "sol-quality.json"), "utf8"));

  test("full runner output stays in the run notes and out of gate problems", async () => {
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    const output = "runner start " + "mismatch ".repeat(1500) + "runner end";
    expect(await quiet(() => qualityCli([dir], fakeDeps({ runTests: async () => ({ code: 1, out: "", err: output }) })))).toBe(1);
    expect(readFileSync(join(dir, "sol-quality.log"), "utf8").includes(output)).toBe(true);
    expect(qualityProblems(quality(dir)).join(" ")).not.toContain("runner end");
    expect(quality(dir).pr_body).not.toContain("runner end");
  });

  test("one proved case clears the gate and a case passing both ways is a regression guard", async () => {
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"], ["adds zero", "add(2, 0) === 2"]) });
    expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(0);
    expect(quality(dir).pr_body).toContain("regression guard");
    expect(quality(dir).fail_before.map((p: { test: string; proved: boolean; failedBefore: boolean }) => [p.test, p.proved, p.failedBefore])).toEqual([["adds", true, true], ["adds zero", false, false]]);
  });

  test("a new constant beside a guard doesn't let an older failing test prove the change", async () => {
    const dir = folder({ ...BUG, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) },
      { ...FIX, "tests/add.test.ts": "const two = [2];\n_.each(two, () => {});\n" + spec(["adds", "add(2, 3) === 5"], ["adds zero", "add(two[0], 0) === 2"]) });
    expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(1);
  });

  test("an ordinary loop inside an older test doesn't let its failure prove a new guard", async () => {
    const loop = 'test("adds", () => { for (const n of [2]) expect(add(n, 3)).toBe(5); });\n';
    const guard = 'const zero = 0;\ntest("adds zero", () => { expect(add(2, zero)).toBe(2); });\n';
    const dir = folder({ ...BUG, "tests/add.test.ts": spec() + loop }, { ...FIX, "tests/add.test.ts": spec() + guard + loop });
    expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(1);
    expect(quality(dir).fail_before).toMatchObject([{ test: "adds zero", proved: false }]);
  });

  test("an unchanged table doesn't let an older failing test prove a new guard", async () => {
    const rest = 'test.each([[0, 0]])("keeps %i and %i", (a, b) => { expect(a * b).toBe(0); });\ntest("adds", () => { expect(add(2, 3)).toBe(5); });\n';
    const guard = 'const zero = 0;\ntest("adds zero", () => { expect(add(2, zero)).toBe(2); });\n';
    const dir = folder({ ...BUG, "tests/add.test.ts": spec() + rest }, { ...FIX, "tests/add.test.ts": spec() + guard + rest });
    expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(1);
  });

  test("a new passing case can't borrow the failure of a same-titled case in another describe group", async () => {
    const block = (name: string, value: number) => `describe("${name}", () => {\n  it("returns zero", () => { expect(total(${value})).toBe(0); });\n});\n`;
    const text = 'import { describe, expect, it } from "vitest";\nimport { total } from "../src/total";\n' + block("cart", 0) + block("order", 1);
    const work = temp("fleet-same-title-");
    put(work, { "package.json": '{"devDependencies":{"vitest":"3"}}', "tests/total.test.ts": text });
    const patch = files(hunk("src/total.ts", ["-const a = 1;", "+const a = 2;"]),
      hunk("tests/total.test.ts", [...block("cart", 0).trimEnd().split("\n").map(l => " " + l), ...block("order", 1).trimEnd().split("\n").map(l => "+" + l)])
        .replace("+1,6", "+3,6"));
    const report = (suites: [string, string][], ancestry: boolean) => JSON.stringify({ testResults: [{ assertionResults: suites.map(([suite, status]) =>
      ({ title: "returns zero", status, ...(ancestry && { ancestorTitles: [suite] }) })) }] });
    const passing: [string, string][] = [["cart", "passed"], ["order", "passed"]];
    const judged = async (before: [string, string][], ancestry = true) => (await failBeforeProof(patch, work, fakeDeps({ boxTests: async (_, plan) => plan.files.map(f => ({
      before: { code: 1, outcomes: f.cases.map(c => caseOutcome("vitest", report(before, ancestry), c)), tail: "" },
      after: { code: 0, outcomes: f.cases.map(c => caseOutcome("vitest", report(passing, ancestry), c)), tail: "" } })) })));
    const old: [string, string][] = [["cart", "failed"], ["order", "passed"]], fresh: [string, string][] = [["cart", "passed"], ["order", "failed"]];
    expect(await judged(old)).toMatchObject([{ test: "returns zero", proved: false }]);
    expect(await judged(fresh)).toMatchObject([{ test: "returns zero", proved: true }]);
    for (const before of [old, fresh]) expect(await judged(before, false)).toMatchObject([{ proved: false, note: expect.stringContaining("share this name") }]);
  });

  test("one declaration run for several groups is still one case", () => {
    const c = { name: "returns zero", line: 3 };
    const report = JSON.stringify({ testResults: [{ assertionResults: ["passed", "failed"].map(status => ({ title: c.name, status })) }] });
    expect(caseOutcome("vitest", report, c)).toBe("failed");
  });

  test("a table's cases beside a regression guard prove the change through their file", async () => {
    const guard = spec(["adds zero", "add(2, 0) === 2"]);
    const table = (rows: string, body: string) => `${rows}test.each(${rows ? "rows" : "[[2, 3], [4, 1]]"})("adds %i and %i", (a, b) => { expect(${body}).toBe(5); });\n`;
    for (const rows of ["", "const rows = [[2, 3], [4, 1]];\n"]) {
      const dir = folder(BUG, { ...FIX, "tests/add.test.ts": guard + table(rows, "add(a, b)") });
      expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(0);
      expect(quality(dir).fail_before).toMatchObject([{ test: "adds zero", proved: false, failedBefore: false }, { file: "tests/add.test.ts", proved: true, exitBefore: 1, exitAfter: 0 }]);
    }
    const loop = (rows: string) => `const rows = ${rows};\nfor (const [a, b] of rows) test(\`adds \${a} and \${b}\`, () => { expect(add(a!, b!)).toBe(5); });\n`;
    const looped = folder({ ...BUG, "tests/add.test.ts": spec() + loop("[\n  [5, 0],\n]") }, { ...FIX, "tests/add.test.ts": loop("[\n  [5, 0],\n  [2, 3],\n]").replace(/^/, spec()) + 'test("adds zero", () => { expect(add(2, 0)).toBe(2); });\n' });
    expect(await quiet(() => qualityCli([looped], fakeDeps()))).toBe(0);
    const added = folder({ ...BUG, "tests/add.test.ts": spec() + table("const rows = [\n  [5, 0],\n];\n", "add(a, b)") },
      { ...FIX, "tests/add.test.ts": spec() + table("const rows = [\n  [5, 0],\n  [2, 3],\n];\n", "add(a, b)") + 'test("adds zero", () => { expect(add(2, 0)).toBe(2); });\n' });
    expect(await quiet(() => qualityCli([added], fakeDeps()))).toBe(0);
  });

  test("a table that passes without the change, or a file that cannot load without it, proves nothing beside a guard", async () => {
    const guard = spec(["adds zero", "add(2, 0) === 2"]);
    const passing = folder(BUG, { ...FIX, "tests/add.test.ts": guard + 'test.each([[2, 3]])("adds %i and %i", (a, b) => { expect(a + b).toBe(5); });\n' });
    const unloaded = folder(BUG, { ...FIX, "src/new.ts": "export const one = 1;\n", "tests/add.test.ts": 'import { one } from "../src/new";\n' + guard + 'test.each([[1]])("is %i", n => { expect(one).toBe(n); });\n' });
    for (const dir of [passing, unloaded]) {
      expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(1);
      expect(quality(dir).fail_before.map((p: { test?: string }) => p.test)).toEqual(["adds zero"]);
    }
  });

  test("a helper kept in a test folder owes no proof of its own, alone or beside a test", async () => {
    const helper = { "tests/setup.ts": "export const ready = /ok/.test(\"ok\");\n" };
    const beside = folder(BUG, { ...FIX, ...helper, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    expect(await quiet(() => qualityCli([beside], fakeDeps()))).toBe(0);
    expect(quality(beside).fail_before).toMatchObject([{ file: "tests/add.test.ts", proved: true }, { file: "tests/setup.ts", notApplicable: true }]);
    const alone = folder(BUG, { ...BUG, ...helper });
    expect(await quiet(() => qualityCli([alone], fakeDeps()))).toBe(0);
    for (const plain of ['import { test } from "bun:test";\ntest("zero", () => {});\n', 'import { test as check } from "bun:test";\ncheck("zero", () => {});\n',
      'import * as t from "bun:test";\nt.test("zero", () => {});\n', 'const { test: check } = require("bun:test");\ncheck("zero", () => {});\n', 'test.each<[number]>([[1]])("is %i", () => {});\n', 'const check = test;\ncheck("zero", () => {});\n', 'globalThis.test("zero", () => {});\n'])
      expect(await quiet(() => qualityCli([folder(BUG, { ...BUG, "tests/plain.ts": plain })], fakeDeps()))).toBe(1);
  });

  test("a Playwright helper that declares no test owes no proof, and one that can declare a test still does", async () => {
    const from = 'from "@playwright/test";\n';
    const owes = async (text: string) => {
      const dir = folder(BUG, { ...BUG, "e2e/helpers/page.ts": text });
      await quiet(() => qualityCli([dir], fakeDeps()));
      return !quality(dir).fail_before[0].notApplicable;
    };
    for (const helper of [
      `import { test } ${from}// Skips the test when the API is down.\nexport const url = () => test.info().project.use.baseURL;\nexport const off = (why: string) => test.skip(true, why);\n`,
      `import { expect, type Page } ${from}export const open = async (page: Page) => { await expect(page.locator("h1")).toBeVisible(); };\n`,
      `import { test as base, chromium, type Page } ${from}export function signedIn(url: string) {\n  return base.extend<{ page: Page }>({ page: async ({}, provide) => provide(await (await chromium.launch()).newPage()) });\n}\n`,
      `import {\n  expect,\n  test,\n} ${from}export const step = (name: string) => test.step(name, async () => { expect(name).toBeTruthy(); });\n`,
      `import { type Page } ${from}export const open = async (page: Page) => { const context = page.context(); await context.newPage(); };\n`,
      `import type { Page } ${from}export const tab = (page: Page) => { const { context } = { context: page.context() }; return context.pages(); };\n`,
      `import { test } ${from}export const skipMobile = () => test.skip(/mobile/i.test(test.info().project.name));\n`,
      `import { expect } ${from}import { getLatest } from "./api";\nexport const checkStatus = async () => expect(await getLatest()).toBeDefined();\n`,
    ]) expect(await owes(helper)).toBe(false);
    for (const suite of [
      `import { test } ${from}test("zero", () => {});\n`,
      `import { test as check } ${from}check("zero", () => {});\n`,
      `import { test } ${from}test.skip("zero", () => {});\n`,
      `import { test } ${from}test.describe("cart", () => {});\n`,
      `import { test } ${from}const check = test;\ncheck("zero", () => {});\n`,
      `import { test as base } ${from}const check = base.extend({});\ncheck("zero", () => {});\n`,
      `import * as t ${from}t.test("zero", () => {});\n`,
      `import { test } ${from}export const url = () => test.info().project.use.baseURL;\ntest("zero", () => {});\n`,
      `import { expect } ${from}import { adminTest } from "./fixtures";\nadminTest("zero", async ({ page }) => { await expect(page).toHaveURL("/"); });\n`,
      `import { expect } ${from}import { adminTest } from "./fixtures";\nfor (const n of [1, 2]) adminTest("case " + n, () => { expect(n).toBe(n); });\n`,
      `import { test, type Page } ${from}const stub = (page: Page) => page.route("**/*", r => r.abort());\ntest("zero", () => {});\nconst rest = "**/*";\n`,
      `import { test } ${from}import { it } from "vitest";\nexport const url = () => test.info().title;\nit("zero", () => {});\n`,
      `import { type Page } ${from}export const cart = (page: Page) => { context("cart", () => { it("zero", () => {}); }); };\n`,
      `import { type Page } ${from}export const cart = (page: Page) => { it("zero", () => {}); };\n`,
      `import { expect } ${from}import { adminTest } from "./fixtures";\nexport function cartSuite() {\n  adminTest("cart", async ({ page }) => { await expect(page).toHaveTitle("Cart"); });\n}\n`,
      `import { expect } ${from}import { adminTest } from "./fixtures";\nexport const cases = ["cart"].map(n => adminTest(n, async ({ page }) => { await expect(page).toHaveTitle(n); }));\n`,
      `import { test } ${from}import * as admin from "./fixtures";\nexport const cases = ["cart"].map(n => admin.test(n, async ({ page }) => { await test.step(n, () => page.goto(n)); }));\n`,
    ]) expect(await owes(suite)).toBe(true);
    const step = (label: string) => `import { test } ${from}export const save = () =>\n  test.step("${label}", async () => {});\n`;
    const edited = async (before: string, after: string) => {
      const dir = folder({ ...BUG, "e2e/helpers/page.ts": before }, { ...BUG, "e2e/helpers/page.ts": after });
      await quiet(() => qualityCli([dir], fakeDeps()));
      return !quality(dir).fail_before[0].notApplicable;
    };
    expect(await edited(step("save"), step("save the order"))).toBe(false);
    expect(await edited(step("save") + 'test("zero", () => {});\n', step("save"))).toBe(true);
    const aliased = `import { test as check } ${from}export const title = () => check.info().title;\n`;
    expect(await edited(aliased + 'check("cart", async ({ page }) => { await page.goto("/cart"); });\n', aliased)).toBe(true);
  });

  test("a document kept beside the tests owes no proof", async () => {
    const notes = { "e2e/walk.md": "# Walk\n\n1. test the order page\n" };
    const beside = folder(BUG, { ...FIX, ...notes, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    expect(await quiet(() => qualityCli([beside], fakeDeps()))).toBe(0);
    expect(await quiet(() => qualityCli([folder(BUG, { ...BUG, ...notes })], fakeDeps()))).toBe(0);
    expect(await quiet(() => qualityCli([folder(BUG, { ...BUG, "src/cart.cy.md": "# Cart\n" })], fakeDeps()))).toBe(1);
  });

  test("a data file kept beside the tests owes no proof, and one a runner reads as its own settings still does", async () => {
    const spec2 = spec(["adds", "add(2, 3) === 5"]);
    for (const name of ["tests/fixtures/branches.json", "tests/fixtures/customer-settings.json", "tests/fixtures/majestic.json", "tests/tsconfig.md", "tests/fixtures/orders.csv", "tests/fixtures/orders.tsv", "tests/seed.sql", "tests/fixtures/reply.xml"]) {
      const beside = folder({ ...BUG, [name]: '{"timeout": 1000}\n' }, { ...FIX, [name]: '{"timeout": 2000}\n', "tests/add.test.ts": spec2 });
      expect(await quiet(() => qualityCli([beside], fakeDeps()))).toBe(0);
      const row = quality(beside).fail_before.find((r: { file: string }) => r.file === name);
      expect(row.notApplicable).toBe(true);
    }
    for (const name of ["tests/package.json", "tests/tsconfig.json", "tests/tsconfig.node.json", "tests/jest.config.json", "tests/jest.json", "tests/jest-integration.json", "tests/vitest.workspace.json", "tests/vitest.projects.json", "tests/.mocharc.json", "tests/cart.spec.json"])
      expect(await quiet(() => qualityCli([folder(BUG, { ...BUG, [name]: "{}\n" })], fakeDeps()))).toBe(1);
  });

  test("a helper keeps its proof where a runner would pick it up, or when the change removes a test from it", async () => {
    const jest = folder(BUG, { ...BUG, "__tests__/cart.ts": "export const zero = 0;\n" });
    expect(await quiet(() => qualityCli([jest], fakeDeps()))).toBe(1);
    for (const name of ["tests/auth.setup.ts", "tests/auth.ts", "tests/test.ts", "tests/checkout.e2e.ts"])
      expect(await quiet(() => qualityCli([folder(BUG, { ...BUG, [name]: name === "tests/auth.ts" ? 'import { test as setup } from "./fixtures";\nsetup("sign in", () => {});\n' : "export const zero = 0;\n" })], fakeDeps()))).toBe(1);
    const old = 'import { test } from "bun:test";\nexport const zero = 0;\ntest("zero", () => {});\n';
    expect(await quiet(() => qualityCli([folder({ ...BUG, "tests/cart.ts": old }, { ...BUG, "tests/cart.ts": "export const zero = 0;\n" })], fakeDeps()))).toBe(1);
    const noted = folder(BUG, { ...BUG, "tests/port.ts": "// Shared by every test.\nexport const port = 1234;\n" });
    expect(await quiet(() => qualityCli([noted], fakeDeps()))).toBe(0);
  });

  test("a test file that could not load without the change says how to prove its cases", async () => {
    const added = { ...FIX, "src/new.ts": "export const one = 1;\n" };
    const stuck = folder(BUG, { ...added, "tests/add.test.ts": 'import { expect, test } from "bun:test";\nimport { one } from "../src/new";\ntest("is one", () => { expect(one).toBe(1); });\n' });
    expect(await quiet(() => qualityCli([stuck], fakeDeps()))).toBe(1);
    expect(quality(stuck).fail_before[0]).toMatchObject({ proved: false, failedBefore: null, note: expect.stringContaining("await import") });
    const inside = folder(BUG, { ...added, "tests/add.test.ts": 'import { expect, test } from "bun:test";\ntest("is one", async () => { expect((await import("../src/new")).one).toBe(1); });\n' });
    expect(await quiet(() => qualityCli([inside], fakeDeps()))).toBe(0);
  });

  test("guards alone and a failure after the change both block publication", async () => {
    for (const cases of [spec(["zero", "add(2, 0) === 2"]), spec(["adds", "add(2, 3) === 5"], ["wrong", "add(2, 3) === 4"])]) {
      const dir = folder(BUG, { ...FIX, "tests/add.test.ts": cases });
      expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(1);
    }
  });

  test("a runner that never ran the test before the change (timeout) is not proof that it failed", async () => {
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    let runs = 0;
    const timesOut = fakeDeps({ runTests: async (argv, o) => (++runs === 1 ? { code: 124, out: "", err: "killed: timeout" } : spawnExec(argv, o)) });
    expect(await quiet(() => qualityCli([dir], timesOut))).toBe(1);
    expect(quality(dir).fail_before[0]).toMatchObject({ test: "adds", proved: false, failedBefore: null, exitBefore: 124, note: expect.stringContaining("did not report it without the change") });
  });

  test("a review is reused only for the same patch bytes; a changed patch is read again", async () => {
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    const d = fakeDeps();
    expect(await quiet(() => qualityCli([dir], d))).toBe(0);
    expect(await quiet(() => qualityCli([dir], d))).toBe(0);
    expect(d.calls).toHaveLength(1);
    writeFileSync(join(dir, "work", "src", "add.ts"), "export const add = (a: number, b: number) => b + a;\n");
    git(join(dir, "work"), "add", "-A");
    writeFileSync(join(dir, "run.patch"), git(join(dir, "work"), "diff", "--cached", "--binary", "--no-renames", "HEAD"));
    expect(await quiet(() => qualityCli([dir], d))).toBe(0);
    expect(d.calls).toHaveLength(2);
    expect(quality(dir).review.patch_sha256).toBe(new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, "run.patch"))).digest("hex"));
  });

  test("a fail verdict with no findings, an unreadable finding, or a diff too big to show never clears the review", async () => {
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    expect(await quiet(() => qualityCli([dir, "--rereview"], fakeDeps({ workerOut: reply("fail", []) })))).toBe(1);
    expect(await quiet(() => qualityCli([dir, "--rereview"], fakeDeps({ workerOut: reply("concerns", [{ severity: "high" }]) })))).toBe(1);
    expect(quality(dir).review.findings).toMatchObject([{ id: "R1", status: "open", summary: expect.stringContaining("unreadable finding") }]);

    const big = folder(BUG, { ...FIX, "src/table.ts": Array.from({ length: 6000 }, (_, i) => `export const row${i} = "${"x".repeat(20)}";`).join("\n") + "\n", "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    const d = fakeDeps();
    expect(await quiet(() => qualityCli([big], d))).toBe(1);
    expect(quality(big).review).toMatchObject({ status: "failed", reason: expect.stringContaining("unreviewed: src/table.ts") });
    expect(d.calls).toHaveLength(0);
  });

  test("a review launched here is sized by this machine's readings; an Opus review runs on the host it was sized by", async () => {
    const small = files(hunk("src/a.ts", ["-const a = 1;", "+const a = 2;"]));
    const sol = fakeDeps({ accounts: () => POOL(ACCOUNT("codex", 98, "box"), ACCOUNT("codex", 10, "remote")), localHost: () => "box" });
    expect(await reviewDiff({ files: small, work: "/w", builderModel: "claude", repo: "", repoUrl: "", slug: "s" }, sol)).toMatchObject({ status: "deferred", headroom: 2 });
    const opus = fakeDeps({ accounts: () => POOL(ACCOUNT("claude", 90, "mini"), ACCOUNT("claude", 20, "studio")) });
    await reviewDiff({ files: small, work: "/w", builderModel: "gpt-6.2-sol", repo: "", repoUrl: "", slug: "s" }, opus);
    const argv = opus.calls[0]!.argv;
    expect(argv.slice(argv.indexOf("--host"), argv.indexOf("--host") + 2)).toEqual(["--host", "studio"]);
  });

  test("every test using a changed marker runs, and an unrun one (--no-run-tests) never passes", async () => {
    const specs = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`e2e/s${String(i).padStart(2, "0")}.spec.ts`, `import { expect, test } from "bun:test";\n// getByTestId("save-btn")\ntest("s${i}", () => { expect(1).toBe(1); });\n`]));
    const dir = folder({ ...BUG, "src/ui.tsx": "<b data-testid=\"save-btn\"/>\n", ...specs }, { ...FIX, "src/ui.tsx": "<b data-testid=\"submit-btn\"/>\n", "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(0);
    expect(quality(dir).markers.tests).toHaveLength(21);
    expect(quality(dir).markers.tests.every((t: { status: string }) => t.status === "pass")).toBe(true);
    expect(await quiet(() => qualityCli([dir, "--no-run-tests"], fakeDeps()))).toBe(1);
    expect(quality(dir).ok).toBe(false);
  });

  test("the value that replaces a marker, and strings in locale files, are searched for too", () => {
    const m = changedMarkers(files(
      hunk("src/ui.tsx", ["-<b>Save draft</b>", "+<b>Keep draft</b>"]),
      hunk("src/locales/en.json", ["-  \"save\": \"Save the draft\",", "+  \"save\": \"Store the draft\","]),
    ));
    expect(m.map((x) => `${x.kind}:${x.value}`)).toEqual(["string:Save draft", "string:Keep draft", "string:Save the draft", "string:Store the draft"]);
  });

  test("raising a named timeout constant is a raise; a neighbour's spawn or another test's timing table does not excuse it", async () => {
    const constant = timeoutRaises(files(hunk("tests/slow.test.ts", ["-const LIMIT_MS = 5_000;", "+const LIMIT_MS = 90_000;", " ", " test.setTimeout(LIMIT_MS);"])), { evidence: "" });
    expect(constant).toMatchObject([{ form: "named constant", before: 5000, after: 90000, allowed: false }]);
    const lowered = timeoutRaises(files(hunk("tests/slow.test.ts", ["-const LIMIT_MS = 90_000;", "+const LIMIT_MS = 5_000;", " test.setTimeout(LIMIT_MS);"])), { evidence: "" });
    expect(lowered).toEqual([]);

    const text = [
      "import { spawnSync } from \"node:child_process\";",
      "test(\"boots the cli\", () => { spawnSync(\"bun\", [\"--version\"]); }, 5000);",
      "test(\"parses\", () => {",
      "  expect(parse(\"x\")).toBe(1);",
      "  // why: the parser is slow on CI because it loads a large grammar",
      "}, 30000);",
    ].join("\n");
    const table = (name: string) => `| test | before | after |\n|---|---|---|\n| ${name} | 4.1s | 11.8s |\n`;
    const neighbour = timeoutRaises(files(hunk("tests/cli.test.ts", [" " + text.split("\n").slice(0, 4).join("\n "), "+" + text.split("\n")[4], "-}, 5000);", "+}, 30000);"])), { evidence: table("cli.test.ts"), read: () => text });
    expect(neighbour).toMatchObject([{ line: 6, spawns: false, why: true, timingTable: true, allowed: false }]);
    const other = timeoutRaises(files(hunk("tests/cli.test.ts", [" " + text.split("\n").slice(0, 4).join("\n "), "+" + text.split("\n")[4], "-}, 5000);", "+}, 30000);"])), { evidence: table("other.test.ts"), read: () => text });
    expect(other[0]).toMatchObject({ timingTable: false });
  });

  test("a plain unified diff is refused, not read as fewer files", async () => {
    const plain = "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n";
    expect(() => parsePatch(Buffer.from(plain))).toThrow("outside any `diff --git` section");
    const embedded = hunk("src/a.ts", ["-const a = 1;", "+const s = \"diff --git a/x b/x\";"]);
    expect(parsePatch(Buffer.from(embedded)).map((f) => f.path)).toEqual(["src/a.ts"]);
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    writeFileSync(join(dir, "plain.patch"), plain);
    expect(await quiet(() => qualityCli([dir, "--patch", join(dir, "plain.patch")], fakeDeps()))).toBe(1);
  });

  test("production runs checks only through Fleet's box adapter", async () => {
    expect(realDeps().boxTests).toBe(boxTests);
  });

  test("--checkout records the result for that repo, base and head, and open-pr publishes exactly that with its evidence", async () => {
    const env = ["FLEET_QUALITY_DIR", "FLEET_POLICY", "FLEET_POLICY_ASKS", "FLEET_LEDGER"] as const;
    const saved = Object.fromEntries(env.map((k) => [k, process.env[k]]));
    const state = temp("fleet-quality-state-");
    for (const k of env) process.env[k] = join(state, k.toLowerCase());
    writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ default: { push: "auto", "open-pr": "auto" }, repos: {} }));
    try {
      const checkout = temp("fleet-checkout-");
      git(checkout, "init", "-q", "-b", "main");
      put(checkout, BUG);
      git(checkout, "add", "-A"); git(checkout, "commit", "-q", "-m", "base");
      git(checkout, "checkout", "-q", "-b", "work");
      put(checkout, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
      git(checkout, "add", "-A"); git(checkout, "commit", "-q", "-m", "fix");
      const head = git(checkout, "rev-parse", "HEAD").trim();
      const dir = temp("fleet-run-dir-");
      writeFileSync(join(dir, "sol-result.json"), JSON.stringify({ verdict: "success", model: "gpt-6.2-sol", final_message: "done" }) + "\n");
      writeFileSync(join(dir, "sol-run.patch"), git(checkout, "diff", "--binary", "--no-renames", "main", "HEAD"));
      const d = fakeDeps();
      expect(await quiet(() => qualityCli([dir, "--checkout", checkout, "--base", "main", "--repo", "https://github.com/fleet/tools.git"], d))).toBe(0);
      expect(d.calls[0]!.input).toContain("+export const add = (a: number, b: number) => a + b;");

      const sent: string[][] = [];
      const runner: Runner = async (file, args) => {
        sent.push([file, ...args]);
        if (args.join(" ") === "rev-parse HEAD") return `${head}\n`;
        if (args[0] === "ls-remote") return args[1] === "--get-url" ? "https://github.com/fleet/tools.git\n" : `${head}\t${args.at(-1)}\n`;
        if (args[0] === "config") return "";
        if (args[3] === "repos/fleet/tools/git/ref/heads/main") return git(checkout, "rev-parse", "main");
        if (file === "gh" && args[1] === "list") return "[]";
        if (args.at(-1) === ".object.sha" || args.at(-1) === ".head.sha") return head;
        if (file === "gh" && args[0] === "pr") return "https://github.com/fleet/tools/pull/40\n";
        return "";
      };
      const op = { action: "open-pr", repo: "fleet/tools", worktree: checkout, branch: `fleet/add-${head.slice(0, 12)}`, base: "main", title: "Fix add", body: "Fixes #3." } as const;
      expect(await act(op, runner)).toMatchObject({ allow: true, output: "https://github.com/fleet/tools/pull/40" });
      const create = sent.find((c) => c[0] === "gh" && c[1] === "pr" && c[2] === "create")!;
      const body = create[create.indexOf("--body") + 1]!;
      expect(body).toStartWith(attribute("Fixes #3.\n\n## Pre-PR quality gates"));
      expect(body).toContain("**pass**, 0 findings");
      expect(body).toContain("### Tests that use a changed string, role or data marker");
      expect(await act({ ...op, base: "release" }, runner)).toMatchObject({ allow: false, reason: "quality" });
    } finally {
      for (const k of env) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
    }
  });


  const answer = (dir: string, id: string, status: "fixed" | "rebutted", note: string) =>
    ({ review_id: quality(dir).review.review_id, patch_sha256: quality(dir).patch_sha256, id, status, note });
  const respond = (dir: string, ...rows: object[]) => writeFileSync(join(dir, "review-responses.json"), JSON.stringify(rows));
  const updateSource = (dir: string, text: string) => {
    writeFileSync(join(dir, "work", "src", "add.ts"), text);
    git(join(dir, "work"), "add", "-A");
    writeFileSync(join(dir, "run.patch"), git(join(dir, "work"), "diff", "--cached", "--binary", "--no-renames", "HEAD"));
  };

  test("an answer to R1 of one review never closes R1 of a fresh review of a changed patch", async () => {
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    expect(await quiet(() => qualityCli([dir], fakeDeps({ workerOut: reply("concerns", [{ severity: "low", summary: "rename add to sum" }]) })))).toBe(0);
    const first = quality(dir).review.review_id;
    respond(dir, answer(dir, "R1", "rebutted", "add is the name every caller uses"));
    updateSource(dir, "export const add = (a: number, b: number) => b + a;\n");
    const fresh = fakeDeps({ workerOut: reply("concerns", [{ severity: "high", summary: "b + a breaks string concatenation order" }]) });
    expect(await quiet(() => qualityCli([dir], fresh))).toBe(1);
    expect(fresh.calls).toHaveLength(1);
    expect(quality(dir).review.review_id).not.toBe(first);
    expect(quality(dir).review.findings).toMatchObject([{ id: "R1", status: "open", summary: "b + a breaks string concatenation order" }]);
  });

  test("marking a finding fixed clears it only once a re-review of the changed patch no longer reports it", async () => {
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]) });
    const d = fakeDeps({ workerOut: reply("concerns", [{ severity: "high", file: "src/add.ts", summary: "missing a doc comment" }]) });
    expect(await quiet(() => qualityCli([dir], d))).toBe(1);
    respond(dir, answer(dir, "R1", "fixed", "added the comment"));
    expect(await quiet(() => qualityCli([dir], d))).toBe(1);
    expect(d.calls).toHaveLength(1);
    expect(quality(dir).review.findings[0]).toMatchObject({ status: "open", note: expect.stringContaining("marked fixed") });

    updateSource(dir, "/** Adds two numbers. */\nexport const add = (a: number, b: number) => a + b;\n");
    const clean = fakeDeps({ workerOut: reply("pass", []) });
    expect(await quiet(() => qualityCli([dir], clean))).toBe(0);
    expect(quality(dir).review).toMatchObject({ findings: [], fixed: [{ id: "R1", status: "fixed", summary: "missing a doc comment", note: "added the comment" }] });
    expect(quality(dir).pr_body).toContain("Fixed since the previous review");
  });

  test("a test file whose changed case has no selectable name is proved at file level when it failed without the change and passed with it", async () => {
    const dir = folder(BUG, { ...FIX, "tests/add.test.ts": "import { expect, test } from \"bun:test\";\nimport { add } from \"../src/add\";\nconst n = 3;\ntest(`adds ${n}`, () => { expect(add(2, n)).toBe(5); });\n" });
    expect(await quiet(() => qualityCli([dir], fakeDeps()))).toBe(0);
    expect(quality(dir).fail_before).toMatchObject([{ file: "tests/add.test.ts", proved: true, failedBefore: true, passedAfter: true, note: expect.stringContaining("file-level") }]);
  });

  const stagedBox: BoxTests = async ({ checkout }, plan) => {
    const root = temp("quality-staged-");
    git(root, "clone", "-q", "--shared", checkout, join(root, "work"));
    mkdirSync(join(root, "tmp"));
    const result = await checkFiles(root, plan, await import("../jobs/claude-play"), (cmd, { cwd }) => {
      const r = Bun.spawnSync(["sh", "-c", cmd.at(-1)!], { cwd });
      return { started: true, out: "", status: r.exitCode, timedOut: false };
    });
    return result && "prerequisite" in result ? { prerequisite: { ...result.prerequisite, host: "test" } } : result;
  };
  async function renamed(main: Record<string, string>, change: Record<string, string> = {}) {
    const ui = (id: string) => `<b data-testid="${id}"/>\n`;
    const dir = folder({ ...BUG, "src/ui.tsx": ui("save-btn"), ...main },
      { ...FIX, "src/ui.tsx": ui("submit-btn"), "tests/add.test.ts": spec(["adds", "add(2, 3) === 5"]), ...change });
    const code = await quiet(() => qualityCli([dir], fakeDeps({ boxTests: stagedBox })));
    return { code, tests: quality(dir).markers.tests, body: quality(dir).pr_body as string };
  }
  const HEAD = "import { describe, expect, test } from \"bun:test\";\n";
  const uses = (call: string, name: string) => `${call}("${name}", () => { expect("save-btn").toBeTruthy(); });\n`;
  const PLAIN = "test(\"other\", () => { expect(1).toBe(1); });\n";

  test("a marker test file that exits 0 without running the case that uses the marker is not a pass", async () => {
    const r = await renamed({ "e2e/save.spec.ts": HEAD + "if (Date.now() < 0) " + uses("test", "saves") + PLAIN });
    expect(r.code).toBe(1);
    expect(r.tests).toMatchObject([{ file: "e2e/save.spec.ts", cases: ["saves"], status: "not-run", exit: 0, note: expect.stringContaining("\"saves\"") }]);
  });

  test("a marker test already off on main, in a file the change does not touch, is named and does not fail the gate", async () => {
    const r = await renamed({ "e2e/save.spec.ts": HEAD + "describe.skip(\"archive\", () => {\n  " + uses("test", "saves") + "});\n" + uses("test.skip", "later") + PLAIN });
    expect(r.tests).toMatchObject([{ status: "pass", exit: 0, note: "already off on main: \"saves\", \"later\"" }]);
    expect(r.code).toBe(0);
    expect(r.body).toContain("already off on main");
    const whole = await renamed({ "e2e/save.spec.ts": HEAD + "describe.skip(\"archive\", () => {\n  " + uses("test", "saves") + "});\n" });
    expect(whole.tests).toMatchObject([{ status: "pass", note: "already off on main: \"saves\"" }]);
    expect(whole.code).toBe(0);
  });

  for (const [where, flag] of [["source", "src/flag.ts"], ["a test helper", "tests/helpers/flag.ts"]] as const) {
    test(`a marker test the change switches off through ${where} is refused`, async () => {
      const file = HEAD + `import { on } from "../${flag}";\n(on ? describe : describe.skip)("archive", () => {\n  ${uses("test", "saves")}});\n`;
      const r = await renamed({ [flag]: "export const on = true;\n", "e2e/save.spec.ts": file }, { [flag]: "export const on = false;\n" });
      expect(r.tests).toMatchObject([{ file: "e2e/save.spec.ts", status: "not-run", note: expect.stringContaining("\"saves\"") }]);
      expect(r.code).toBe(1);
    });
  }

  test("a skipped marker test in a file the change touches is refused, whether or not main already skipped it", async () => {
    const off = HEAD + uses("test.skip", "saves") + PLAIN;
    for (const [main, after] of [[off, off + "// reviewed\n"], [HEAD + uses("test", "saves") + PLAIN, off]] as const) {
      const r = await renamed({ "e2e/save.spec.ts": main }, { "e2e/save.spec.ts": after });
      expect(r.tests).toMatchObject([{ status: "not-run", note: expect.stringContaining("\"saves\"") }]);
      expect(r.code).toBe(1);
    }
  });

  test("a case the report lacks is refused beside one already off on main, and a failing run excuses neither", async () => {
    const lacking = await renamed({ "e2e/save.spec.ts": HEAD + uses("test.skip", "later") + "if (Date.now() < 0) " + uses("test", "gone") + PLAIN });
    expect(lacking.tests).toMatchObject([{ status: "not-run", note: expect.stringContaining("show \"gone\" as run") }]);
    expect(lacking.code).toBe(1);
    const broken = await renamed({ "e2e/save.spec.ts": HEAD + uses("test.skip", "later") + "test(\"broken\", () => { expect(1).toBe(2); });\n" });
    expect(broken.tests).toMatchObject([{ status: "not-run", exit: 1 }]);
    expect(broken.code).toBe(1);
  });

  test("a case is excused only when the base reports the very same tests: a vanished twin or table row is refused", async () => {
    const flag = "tests/helpers/flag.ts", head = HEAD + "import { on } from \"../tests/helpers/flag\";\n";
    const twins = head + "for (const suite of on ? [\"old\", \"new\"] : [\"old\"]) describe(suite, () => {\n  " +
      "test.skipIf(suite === \"old\")(\"saves\", () => { expect(\"save-btn\").toBeTruthy(); });\n});\n" + PLAIN;
    const rows = head + "for (const row of on ? [0, 1] : [0]) test.skipIf(row === 0)(`saves ${row}`, () => { expect(\"save-btn\").toBeTruthy(); });\n" + PLAIN;
    for (const file of [twins, rows]) {
      const main = { [flag]: "export const on = true;\n", "e2e/save.spec.ts": file };
      const lost = await renamed(main, { [flag]: "export const on = false;\n" });
      expect(lost.tests).toMatchObject([{ status: "not-run", note: expect.stringContaining("show \"saves") }]);
      expect(lost.code).toBe(1);
      const same = await renamed(main);
      expect(same.tests).toMatchObject([{ status: "pass" }]);
      expect(same.code).toBe(0);
    }
  });

  test("the compared tests carry their suite, count and project, and twins the report can't tell apart are never excused", () => {
    const vitest = (...tests: [string, string][]) => JSON.stringify({ testResults: [{ assertionResults: tests.map(([suite, status]) => ({ title: "saves", ancestorTitles: [suite], status })) }] });
    const saves = { name: "saves", line: 1 };
    const base = caseOff("vitest", vitest(["old", "skipped"], ["new", "passed"]), saves)!;
    expect(base).toHaveLength(2);
    expect(caseOff("vitest", vitest(["old", "skipped"]), saves)).not.toEqual(base);
    expect(caseOff("vitest", vitest(["old", "skipped"], ["other", "passed"]), saves)).not.toEqual(base);
    expect(caseOff("vitest", vitest(["new", "skipped"], ["old", "passed"]), saves)).not.toEqual(base);
    expect(caseOff("vitest", vitest(["new", "passed"], ["old", "skipped"]), saves)).toEqual(base);
    expect(caseOff("vitest", vitest(["old", "skipped"], ["old", "passed"]), saves)).toBeNull();
    const playwright = (...projects: [string, string][]) => JSON.stringify({ suites: [{ title: "a.spec.ts", specs: [{ title: "saves", line: 1,
      tests: projects.map(([projectName, status]) => ({ status, projectName, annotations: status === "skipped" ? [{ type: "skip" }] : [] })) }] }] });
    const both = caseOff("playwright", playwright(["wide", "expected"], ["phone", "skipped"]), saves)!;
    expect(both).toHaveLength(2);
    expect(caseOff("playwright", playwright(["phone", "skipped"]), saves)).not.toEqual(both);
  });

  const CONDITIONAL: [string, string, number][] = [
    ["it.skipIf", "it.skipIf(!on)(\"saves\", () => { click(\"save-btn\"); });", 2],
    ["test.runIf", "test.runIf(flag(env()))(\"saves\", () => { click(\"save-btn\"); });", 2],
    ["a wrapped title", "test.skipIf(process.platform === \"win32\")(\n  \"saves\",\n  () => { click(\"save-btn\"); },\n);", 3],
    ["a wrapped condition", "it.runIf(\n  on && !off(),\n)(\"saves\", () => {\n  click(\"save-btn\");\n});", 4],
  ];
  for (const [shape, declaration, title] of CONDITIONAL) {
    test(`a marker line belongs to the conditional declaration around it: ${shape}`, () => {
      const text = "test(\"other\", () => {});\n" + declaration + "\n";
      expect(markerCases(text, [text.split("\n").findIndex(l => l.includes("save-btn")) + 1])).toEqual([{ name: "saves", line: title }]);
    });
  }

  test("a marker line in a conditional group or behind Playwright's skip(condition) finds its own test", () => {
    const grouped = "describe.skipIf(!on)(\"g\", () => {\n  it(\"saves\", () => { click(\"save-btn\"); });\n});\ndescribe.runIf(on)(\"h\", () => {\n  it(\"loads\", () => {});\n});\n";
    expect(markerCases(grouped, [2])).toEqual([{ name: "saves", line: 2 }]);
    const inside = "test(\"other\", () => {});\ntest(\"saves\", async ({ page }) => {\n  test.skip(phone, \"no save-btn there\");\n  click(\"save-btn\");\n});\n";
    expect(markerCases(inside, [3, 4])).toEqual([{ name: "saves", line: 2 }]);
  });

  for (const [shape, call] of [["on one line", "test.skipIf(!on)(\"saves\", "], ["wrapped", "test.skipIf(\n  !on,\n)(\n  \"saves\",\n  "], ["test.if", "test.if(on)(\"saves\", "]] as const) {
    test(`a condition the change flips to off is refused, and one main already had off is excused (${shape})`, async () => {
      const flag = "tests/helpers/flag.ts";
      const file = HEAD + "import { on } from \"../tests/helpers/flag\";\n" + PLAIN + call + "() => { expect(\"save-btn\").toBeTruthy(); });\n";
      const main = (on: boolean) => ({ [flag]: `export const on = ${on};\n`, "e2e/save.spec.ts": file });
      const flipped = await renamed(main(true), { [flag]: "export const on = false;\n" });
      expect(flipped.tests).toMatchObject([{ status: "not-run", cases: ["saves"], note: expect.stringContaining("\"saves\"") }]);
      expect(flipped.code).toBe(1);
      const already = await renamed(main(false));
      expect(already.tests).toMatchObject([{ status: "pass", cases: ["saves"], note: "already off on main: \"saves\"" }]);
      expect(already.code).toBe(0);
    });
  }

  test("only a test the runner reports as switched off counts, not one a run never reached", () => {
    const spec = (title: string, line: number, ...types: string[]) => ({ title, line, tests: [{ status: "skipped", projectName: "wide", annotations: types.map(type => ({ type })) }] });
    const playwright = JSON.stringify({ suites: [{ title: "a.spec.ts", specs: [spec("declared", 2, "skip"), spec("later", 3, "fixme"), spec("after a serial failure", 4)] }] });
    expect(caseOff("playwright", playwright, { name: "declared", line: 2 })).toHaveLength(1);
    expect(caseOff("playwright", playwright, { name: "later", line: 3 })).toHaveLength(1);
    expect(caseOff("playwright", playwright, { name: "after a serial failure", line: 4 })).toBeNull();
    expect(caseOff("playwright", playwright, { name: "gone", line: 5 })).toBeNull();
    const vitest = JSON.stringify({ testResults: [{ assertionResults: [{ title: "a", ancestorTitles: ["off"], status: "skipped" }, { title: "b", status: "todo" }, { title: "c", status: "passed" }] }] });
    expect(caseOff("vitest", vitest, { name: "a", line: 1 })).toHaveLength(1);
    expect(caseOff("vitest", vitest, { name: "b", line: 2 })).toHaveLength(1);
    expect(caseOff("vitest", vitest, { name: "c", line: 3 })).toBeNull();
    expect(caseOff("vitest", vitest, { name: "gone", line: 4 })).toBeNull();
    expect(markerCases("test(\"a\", () => {});\ntest.fixme(\"b\", () => { click(\"save-btn\"); });\n", [2])).toEqual([{ name: "b", line: 2 }]);
  });

  describe("--checkout judges the exact base and head commits, built by the run named", () => {
    const env = ["FLEET_QUALITY_DIR", "FLEET_LEDGER"] as const;
    const saved = Object.fromEntries(env.map((k) => [k, process.env[k]]));
    afterAll(() => { for (const k of env) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]); });
    /** A checkout whose HEAD commits the fix and its test on top of main, and the run folder whose handed-back patch built it. */
    function built(o: { runPatch?: (checkout: string) => string; testOnly?: boolean } = {}) {
      process.env.FLEET_QUALITY_DIR = temp("fleet-quality-state-");
      const checkout = temp("fleet-checkout-");
      git(checkout, "init", "-q", "-b", "main");
      put(checkout, o.testOnly ? { ...FIX, "tests/add.test.ts": spec(["adds", "add(5, 0) === 5"]) } : BUG);
      git(checkout, "add", "-A"); git(checkout, "commit", "-q", "-m", "base");
      git(checkout, "checkout", "-q", "-b", "work");
      put(checkout, { ...FIX, "tests/add.test.ts": spec(["adds", o.testOnly ? "add(5, 0) === 5 && add(2, 3) === 5" : "add(2, 3) === 5"]) });
      git(checkout, "add", "-A"); git(checkout, "commit", "-q", "-m", "fix");
      const dir = temp("fleet-run-dir-");
      writeFileSync(join(dir, "sol-result.json"), JSON.stringify({ verdict: "success", model: "gpt-6.2-sol", final_message: "done" }) + "\n");
      writeFileSync(join(dir, "sol-run.patch"), o.runPatch?.(checkout) ?? git(checkout, "diff", "--binary", "--no-renames", "main", "HEAD"));
      return { checkout, dir, head: git(checkout, "rev-parse", "HEAD").trim(), base: git(checkout, "rev-parse", "main").trim() };
    }
    let errors: string[] = [];
    const cli = async (b: { dir: string; checkout: string }, d = fakeDeps()) => {
      const log = console.log, err = console.error;
      errors = [];
      console.log = () => {}; console.error = (line: string) => { errors.push(String(line)); };
      try { return await qualityCli([b.dir, "--checkout", b.checkout, "--base", "main", "--repo", "https://github.com/fleet/tools.git"], d); } finally { console.log = log; console.error = err; }
    };

    test("a tightened assertion proves a test-only HEAD without adding sabotage to the PR or review", async () => {
      const b = built({ testOnly: true });
      const sabotage_patch = hunk("src/add.ts", ["-" + FIX["src/add.ts"].trim(), "+" + BUG["src/add.ts"].trim()]);
      put(b.dir, { "sol-result.json": JSON.stringify({ verdict: "success", model: "gpt-6.2-sol", final_message: "Checked addition.\n" + JSON.stringify({ sabotage_patch }) }) });
      const d = fakeDeps();
      const original = readFileSync(join(b.dir, "sol-run.patch"), "utf8");
      expect(await cli(b, d)).toBe(0);
      const q = quality(b.dir);
      expect(q.fail_before).toMatchObject([{ test: "adds", sabotage: true, proved: true, exitBefore: 1, exitAfter: 0 }]);
      expect(q.pr_body).toContain("fails with sabotage");
      expect(q.pr_body).not.toContain("a - b");
      expect(d.calls[0]!.input).not.toContain("a - b");
      expect(readFileSync(join(b.dir, "sol-run.patch"), "utf8")).toBe(original);
      expect(git(b.checkout, "diff", "--name-only", "main")).toBe("tests/add.test.ts\n");
      expect(git(b.checkout, "status", "--porcelain")).toBe("");
      const { evidenceFor } = await import("../lib/pr-evidence");
      expect(evidenceFor("fleet/tools", "main", b.head)).toMatchObject({ files: ["tests/add.test.ts"], quality: { ok: true, sabotage_patch } });
    });

    test("a test-only repair reuses the newest lineage patch and rechecks it against HEAD", async () => {
      const b = built({ testOnly: true });
      const sabotage_patch = hunk("src/add.ts", ["-" + FIX["src/add.ts"].trim(), "+" + BUG["src/add.ts"].trim()]);
      const stale = sabotage_patch.replace("a + b", "a * b");
      const report = (patch?: string) => JSON.stringify({ model: "sol", final_message: JSON.stringify({ sabotage_patch: patch }) });
      const builtOn = [join(b.dir, "sol-run.patch")];
      put(b.dir, { "sol-result.json": report(stale) });
      const repair = (n: number, patch?: string) => {
        const dir = temp("fleet-repair-");
        put(b.checkout, { "tests/add.test.ts": spec(["adds", `add(2, ${n}) === ${2 + n}`]) });
        put(dir, { "sol-result.json": report(patch), "sol-run.patch": git(b.checkout, "diff") });
        git(b.checkout, "commit", "-qam", "adjust assertion");
        return dir;
      };
      const latest = repair(4, sabotage_patch);
      builtOn.push(join(latest, "sol-run.patch"), join(repair(5), "sol-run.patch"));
      const runDir = repair(6);
      const judge = () => judgeRun({ runDir, checkout: b.checkout, base: "main", repoUrl: "https://github.com/example/shop.git", builtOn }, fakeDeps());
      const { result } = await judge();
      expect(result).toMatchObject({ ok: true, sabotage_patch, fail_before: [{ test: "adds", sabotage: true, proved: true }] });
      put(latest, { "sol-result.json": report(stale) });
      expect((await judge()).result.retry).toContain("sabotage_patch");
      put(runDir, { "sol-result.json": report(sabotage_patch) });
      expect((await judge()).result.ok).toBe(true);
    });

    test("a generated merge patch can recover proof only from the matching PR head", async () => {
      const b = built({ testOnly: true });
      const sabotage_patch = hunk("src/add.ts", ["-" + FIX["src/add.ts"].trim(), "+" + BUG["src/add.ts"].trim()]);
      put(b.dir, { "sol-result.json": JSON.stringify({ model: "sol", final_message: JSON.stringify({ sabotage_patch }) }) });
      expect(await cli(b)).toBe(0);
      const runDir = temp("fleet-merge-");
      put(b.checkout, { "tests/add.test.ts": spec(["adds", "add(2, 6) === 8"]) });
      put(runDir, {
        "merge-run.patch": readFileSync(join(b.dir, "sol-run.patch"), "utf8"),
        "sol-run.patch": git(b.checkout, "diff"),
        "sol-result.json": JSON.stringify({ model: "sol", final_message: "Resolved the assertion conflict." }),
      });
      git(b.checkout, "commit", "-qam", "resolve");
      const judge = (priorHead: string) => judgeRun({ runDir, checkout: b.checkout, base: "main", repoUrl: "https://github.com/fleet/tools.git",
        builtOn: [join(runDir, "merge-run.patch")], priorHead }, fakeDeps());
      expect((await judge(b.base)).result.retry).toContain("sabotage_patch");
      expect((await judge(b.head)).result).toMatchObject({ ok: true, sabotage_patch, fail_before: [{ proved: true }] });
    });

    test("the detached parent process reserves the box before spawn and hands back a lineage error", async () => {
      const b = built({ runPatch: () => "" });
      const original = process.env.FLEET_ROSTER;
      process.env.FLEET_ROSTER = join(b.dir, "roster.json");
      try {
        saveRoster({ machines: ["first", "second"].map(name => ({ name, ssh: name, os: "linux", owned: true, enrolled: new Date().toISOString() })) });
        let id = "";
        const result = await launchQuality({
          runDir: b.dir, checkout: b.checkout, base: "main", lane: "sol", repoUrl: "https://github.com/fleet/tools.git", avoid: "first",
          reserve: async run => {
            id = run.runId;
            expect(run.host).toBe("second");
            expect(lookQuality(b.dir, id)).toEqual({ kind: "running" });
          },
        }, async (dir, args, fd, input) => {
          expect(JSON.parse(input!)).toMatchObject({ runId: id, host: "second", checkout: b.checkout });
          await launchWorker(dir, ["--preload", join(import.meta.dir, "offline.ts"), ...args], fd, input);
        });
        expect(result).toEqual({ running: "second" });
        for (let i = 0; i < 200 && lookQuality(b.dir, id).kind === "running"; i++) await Bun.sleep(10);
        expect(lookQuality(b.dir, id)).toMatchObject({ kind: "error", why: expect.stringContaining("did not build") });
      } finally {
        if (original === undefined) delete process.env.FLEET_ROSTER;
        else process.env.FLEET_ROSTER = original;
      }
    });

    test("a detached job returns the verdict and records evidence for its original build", async () => {
      const b = built();
      process.env.FLEET_LEDGER = join(b.dir, "ledger.jsonl");
      const ledger = new Ledger(process.env.FLEET_LEDGER);
      const evidence = { doneCheckSource: "drafted", doneCheck: "Adding 2 and 3 returns 5", files: ["src/add.ts"],
        prSearch: { command: "gh pr list", output: "[]" }, mainRead: { command: "git show main:src/add.ts", output: BUG["src/add.ts"] } };
      await ledger.triage("fleet/tools#77", "take", { evidence });
      await ledger.dispatch("fleet/tools#77", { runId: basename(b.dir), host: "builder", leaseMs: 60000 });
      const job = { runDir: b.dir, checkout: b.checkout, base: "main", lane: "sol", repoUrl: "https://github.com/fleet/tools.git",
        runId: "quality-test", host: "box" };
      mkdirSync(join(b.dir, job.runId));
      await runQualityJob(job, fakeDeps());
      expect(lookQuality(b.dir, job.runId)).toEqual({ kind: "result", verdict: { ok: true, problems: [], findings: [] } });
      const { evidenceFor } = await import("../lib/pr-evidence");
      expect(evidenceFor("fleet/tools", "main", b.head)).toMatchObject({ base_sha: b.base,
        quality: { ok: true, pr_body: expect.stringContaining("Done check (drafted by Fleet): Adding 2 and 3 returns 5") } });
    });

    test("a detached job hands back the medium findings nobody answered beside the blocking ones", async () => {
      const b = built();
      const job = { runDir: b.dir, checkout: b.checkout, base: "main", lane: "sol", repoUrl: "https://github.com/fleet/tools.git", runId: "quality-medium", host: "box" };
      mkdirSync(join(b.dir, job.runId));
      const found = [["R1", "high"], ["R2", "medium"], ["R3", "low"]].map(([id, severity]) => ({ id, severity, file: "src/add.ts", line: 1, summary: `${severity} finding` }));
      await runQualityJob(job, fakeDeps({ workerOut: reply("fail", found as never) }));
      expect(lookQuality(b.dir, job.runId)).toMatchObject({ kind: "result", verdict: { ok: false,
        findings: [{ id: "R1", severity: "high" }], advisory: [{ id: "R2", severity: "medium", file: "src/add.ts", line: 1, summary: "medium finding" }] } });
    });

    test("a detached run on a box lacking a browser prerequisite hands back that line, records no evidence and notes it", async () => {
      const b = built();
      const job = { runDir: b.dir, checkout: b.checkout, base: "main", lane: "sol", repoUrl: "https://github.com/fleet/tools.git",
        runId: "quality-browser", host: "box3" };
      mkdirSync(join(b.dir, job.runId));
      await runQualityJob(job, fakeDeps({ boxTests: async () => ({ prerequisite: GAP("box3") }) }));
      const line = prerequisiteLine(GAP("box3"));
      expect(lookQuality(b.dir, job.runId)).toEqual({ kind: "result", verdict: { prerequisite: line, ok: false, problems: [line], findings: [] } });
      expect(quality(b.dir).prerequisite).toBe(line);
      expect(readFileSync(join(b.dir, "sol-quality.log"), "utf8")).toBe(line + "\n");
      const { evidenceFor } = await import("../lib/pr-evidence");
      expect(evidenceFor("fleet/tools", "main", b.head)).toBeNull();
    });

    test("quality placement avoids a box a run found lacking the repo's browser prerequisites until that box is checked again", async () => {
      const b = built({ runPatch: () => "" });
      const saved = { roster: process.env.FLEET_ROSTER, state: process.env.FLEET_STATE };
      process.env.FLEET_ROSTER = join(b.dir, "roster.json");
      process.env.FLEET_STATE = join(b.dir, "check.json");
      try {
        saveRoster({ machines: ["first", "second"].map(name => ({ name, ssh: name, os: "linux", owned: true, enrolled: new Date().toISOString() })) });
        const key = repoKey(b.checkout);
        const hosts: string[] = [];
        const launch = () => launchQuality({ runDir: b.dir, checkout: b.checkout, base: "main", lane: "sol", repoUrl: "https://github.com/fleet/tools.git",
          reserve: async run => { hosts.push(run.host); } }, async () => {});
        recordGap(key, GAP("first"), Date.now() - 1000);
        expect(await launch()).toEqual({ running: "second" });
        recordGap(key, GAP("second"));
        const line = prerequisiteLine(GAP("first"));
        expect(await launch()).toEqual({ ok: false, prerequisite: line, problems: [line], findings: [] });
        expect(hosts).toEqual(["second"]);
        const checked = { name: "first", at: new Date().toISOString(), reachable: true, facts: null, capabilities: { jobs: false, why: { jobs: "not enrolled for jobs" } } };
        saveState({ at: checked.at, machines: [checked] } as unknown as Parameters<typeof saveState>[0]);
        expect(await launch()).toEqual({ running: "first" });
      } finally {
        for (const [name, value] of [["FLEET_ROSTER", saved.roster], ["FLEET_STATE", saved.state]] as const) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    });

    test("deferred review requests another pass and records no PR evidence", async () => {
      const b = built();
      expect(await cli(b, fakeDeps({ accounts: () => POOL(ACCOUNT("claude", 97)) }))).toBe(1);
      expect(quality(b.dir).review.status).toBe("deferred");
      expect(quality(b.dir).retry).toContain("review deferred");
      const { evidenceFor } = await import("../lib/pr-evidence");
      expect(evidenceFor("fleet/tools", "main", b.head)).toBeNull();
      expect(await cli(b)).toBe(0);
    });

    describe("a review whose worker could not start", () => {
      const full = "no fleet machine can take a Claude Code run: box has no room under the load ceiling — load 14.26 over 14";
      const answers = (...replies: object[]) => {
        const waits: number[] = [];
        let calls = 0;
        const d = fakeDeps({ sleep: async ms => { waits.push(ms); }, runWorker: async () => {
          const said = replies[Math.min(calls++, replies.length - 1)]!;
          return "final_message" in said ? { code: 0, out: JSON.stringify(said), err: "" } : { code: 2, out: JSON.stringify(said), err: "" };
        } });
        return { d, waits, calls: () => calls };
      };

      test("waits for room on a full box, then reviews", async () => {
        const b = built();
        const a = answers({ verdict: "unavailable", reason: full }, { verdict: "unavailable", reason: full }, JSON.parse(reply("pass", [])));
        expect(await cli(b, a.d)).toBe(0);
        expect(a.calls()).toBe(3);
        expect(a.waits).toHaveLength(2);
        expect(quality(b.dir).review.status).toBe("reviewed");
      });

      test("stops waiting after a set time and names the full box", async () => {
        const b = built();
        const a = answers({ verdict: "unavailable", reason: full });
        expect(await cli(b, a.d)).toBe(1);
        const waited = a.waits.reduce((sum, ms) => sum + ms, 0);
        expect(waited).toBeGreaterThanOrEqual(10 * 60_000);
        expect(waited).toBeLessThanOrEqual(30 * 60_000);
        expect(quality(b.dir).review).toMatchObject({ status: "failed", reason: expect.stringContaining(full) });
      });

      test("keeps the earlier review's answers after a review that never finished", async () => {
        const b = built();
        const raised = answers(JSON.parse(reply("concerns", [{ severity: "high", file: "src/add.ts", line: 1, summary: "adds the wrong way" }])));
        expect(await cli(b, raised.d)).toBe(1);
        const id = quality(b.dir).review.findings[0].id;
        const runDir = temp("fleet-repair-");
        put(b.checkout, { "tests/add.test.ts": spec(["adds", "add(2, 6) === 8"]) });
        put(runDir, { "sol-run.patch": git(b.checkout, "diff"), "sol-result.json": JSON.stringify({ model: "sol",
          final_message: JSON.stringify({ review_responses: [{ id, status: "rebutted", note: "the order cannot matter" }] }) }) });
        git(b.checkout, "commit", "-qam", "answer");
        const judge = async (d: ReturnType<typeof fakeDeps>) => (await judgeRun({ runDir, checkout: b.checkout, base: "main",
          repoUrl: "https://github.com/fleet/tools.git", builtOn: [join(b.dir, "sol-run.patch")] }, d)).result.review;
        expect(await judge(answers({ verdict: "unavailable", reason: "codex CLI not found" }).d)).toMatchObject({ status: "failed" });
        const again = await judge(answers(JSON.parse(reply("pass", []))).d);
        expect(again.answered).toMatchObject([{ note: "the order cannot matter" }]);
      });

      test("does not wait for anything but room", async () => {
        const b = built();
        const a = answers({ verdict: "unavailable", reason: "codex CLI not found" });
        expect(await cli(b, a.d)).toBe(1);
        expect([a.calls(), a.waits]).toEqual([1, []]);
        expect(quality(b.dir).review).toMatchObject({ status: "failed", reason: expect.stringContaining("codex CLI not found") });
      });
    });

    test("the lane checkpoint selects the build host and a missed run records no PR evidence", async () => {
      const b = built();
      put(b.dir, { "fleet-run-sol.json": JSON.stringify({ host: "box7", settings: { agent: "sol" } }) });
      const seen: unknown[] = [];
      const d = fakeDeps({ boxTests: async ctx => { seen.push(ctx); return null; } });
      expect(await cli(b, d)).toBe(1);
      expect(seen).toEqual([{ host: "box7", base: b.base, checkout: b.checkout }]);
      expect(quality(b.dir).retry).toBe("not run, deps unavailable");
      const { evidenceFor } = await import("../lib/pr-evidence");
      expect(evidenceFor("fleet/tools", "main", b.head)).toBeNull();
      expect(await cli(b)).toBe(0);
      expect(evidenceFor("fleet/tools", "main", b.head)?.quality.ok).toBe(true);
    });

    test("an uncommitted edit in the live worktree reaches no gate, and the record holds both SHAs and the files", async () => {
      const b = built();
      // Uncommitted, the live tree has the bug back: a gate reading the worktree would see a fix that does not reverse.
      put(b.checkout, BUG);
      expect(await cli(b)).toBe(0);
      expect(quality(b.dir).fail_before).toMatchObject([{ test: "adds", proved: true }]);
      const { evidenceFor } = await import("../lib/pr-evidence");
      expect(evidenceFor("fleet/tools", "main", b.head)).toMatchObject({ base_sha: b.base, head: b.head, files: ["src/add.ts", "tests/add.test.ts"] });
    });

    test("the builder is the run whose handed-back patch is this HEAD; another run's patch names no builder and records nothing", async () => {
      const b = built({ runPatch: (checkout) => git(checkout, "diff", "--binary", "--no-renames", "main", "HEAD", "--", "src/add.ts") });
      const d = fakeDeps();
      expect(await cli(b, d)).toBe(1);
      expect(errors.join("\n")).toContain(`did not build ${b.head}`);
      expect(d.calls).toHaveLength(0);
      const { evidenceFor } = await import("../lib/pr-evidence");
      expect(evidenceFor("fleet/tools", "main", b.head)).toBeNull();
      rmSync(join(b.dir, "sol-run.patch"));
      expect(await cli(b, d)).toBe(1);
      expect(errors.join("\n")).toContain("holds no patch its run handed back");
      expect(evidenceFor("fleet/tools", "main", b.head)).toBeNull();
    });
  });
});

describe("edge cases in test attribution", () => {
  const each = ['import { expect, test } from "bun:test";', 'test("adds", () => { expect(1 + 1).toBe(2); });', 'test.each([[1], [2]])("doubles %i", (n) => {', "  expect(n * 2).toBe(n + n);", "});"];

  test("a changed line in a test.each case is never credited to the plain test above it", () => {
    const [f] = files(hunk("tests/math.test.ts", [` ${each[0]}`, ` ${each[1]}`, ` ${each[2]}`, `+${each[3]}`, ` ${each[4]}`]));
    expect(changedCases(f!, each.join("\n"))).toEqual({ cases: [], whole: true });
    const plain = ['test("adds", () => {', "  expect(1 + 1).toBe(2);", "});"];
    const [g] = files(hunk("tests/math.test.ts", [` ${plain[0]}`, `+${plain[1]}`, ` ${plain[2]}`]));
    expect(changedCases(g!, plain.join("\n"))).toEqual({ cases: [{ name: "adds", line: 1 }], whole: false });
  });

  test("a marker used inside a test.each case is judged by the tests that table makes, never by the test above", () => {
    expect(markerCases(each.join("\n"), [4])).toEqual([{ name: "doubles %i", line: 3, generated: ["adds"], pattern: "doubles .*" }]);
    expect(markerCases(each.join("\n"), [2, 4])).toHaveLength(2);
    expect(markerCases(each.join("\n"), [2])).toEqual([{ name: "adds", line: 2 }]);
  });

  test("a test name joined with + is read as computed, for a marker and for a changed line", () => {
    const joined = ['test("adds", () => {});', "for (const kind of KINDS) test('keeps ' + kind + ' rows', () => {", "  show(kind);", "});"];
    expect(markerCases(joined.join("\n"), [3])).toEqual([{ name: "keeps ", line: 2, generated: ["adds"], pattern: "keeps .* rows" }]);
    const title = (code: string) => markerCases(`test(${code}, () => { show(); });`, [1])![0]!.pattern;
    expect(title("'a ' + kind(1) + ' b'")).toMatch(/^a \.\*/);
    expect(title("'a ' + (x ? 'b' : 'c') + ' d'")).toBe("a .*");
    expect(title("'a ' + n + ' rows ' + label(1, 2)")).toBe("a .* rows .*");
    expect(title("'is %s ' + n + m")).toBe("is %s .*");
    expect(title("`costs $10 for ${plan} on ` + device")).toBe("costs \\$10 for .* on .*");
    expect(title("`costs $10 for ${plan}`")).toBe("costs \\$10 for .*");
    expect(markerCases('test("adds", () => {\n  expect(re.test("save-btn")).toBe(true);\n});', [2])).toEqual([{ name: "adds", line: 1 }]);
    expect(title("'a.' + n + '(b)'")).toBe("a\\..*\\(b\\)");
    const [f] = files(hunk("tests/rows.test.ts", [` ${joined[0]}`, ` ${joined[1]}`, `+${joined[2]}`, ` ${joined[3]}`]));
    expect(changedCases(f!, joined.join("\n"))).toEqual({ cases: [], whole: true });
  });

  test("a marker in a shared file that declares its tests runs every test of the files that import it", async () => {
    const work = temp("fleet-matrix-");
    put(work, {
      "package.json": "{}",
      "tests/helpers/matrix.ts": 'import { expect, test } from "bun:test";\nexport const matrix = (shown: string) => { for (const n of [1, 2]) test("row " + n, () => expect(shown).toBe("Send invoice")); };',
      "tests/good.test.ts": 'import { matrix } from "./helpers/matrix";\nmatrix("Send invoice");',
      "tests/bad.test.ts": 'import { matrix } from "./helpers/matrix";\nmatrix("Send bill");',
      "tests/none.test.ts": 'import { matrix } from "./helpers/matrix";\nif (process.env.NEVER_SET) matrix("Send invoice");',
    });
    const markers = changedMarkers(files(hunk("view.tsx", ["-<b>Send invoice</b>"])));
    const found = await testsUsingMarkers(markers, work, fakeDeps(), { run: true });
    expect(Object.fromEntries(found.tests.map((t) => [t.file, t.status]))).toEqual({
      "tests/bad.test.ts": "fail", "tests/good.test.ts": "pass", "tests/none.test.ts": expect.not.stringMatching(/^pass$/),
    });
  });

  test("a test that uses the marker itself must run even where a shared matrix passes", async () => {
    const work = temp("fleet-matrix-own-");
    put(work, {
      "package.json": "{}",
      "tests/helpers/matrix.ts": 'import { expect, test } from "bun:test";\nexport const matrix = (shown: string) => { for (const n of [1, 2]) test("row " + n, () => expect(shown).toBe("Send invoice")); };',
      "tests/own.test.ts": 'import { test } from "bun:test";\nimport { matrix } from "./helpers/matrix";\nmatrix("Send invoice");\nif (process.env.NEVER_SET) {\n  test("own label", () => { "Send invoice"; });\n}',
    });
    const found = await testsUsingMarkers(changedMarkers(files(hunk("view.tsx", ["-<b>Send invoice</b>"]))), work, fakeDeps(), { run: true });
    expect(found.tests).toMatchObject([{ file: "tests/own.test.ts", status: "not-run", note: expect.stringContaining("own label") }]);
  });

  test("a skipped test beside a shared matrix is not lost when the importing file changed too", async () => {
    const importer = (n: number) => 'import { test } from "bun:test";\nimport { matrix } from "./helpers/matrix";\nmatrix("Send invoice");\n'
      + `for (const k of [1]) test("own " + k, () => { if (${n} !== 2) throw new Error("no"); });\ntest("plain", () => { if (${n} !== 2) throw new Error("no"); });\ntest.skip("later", () => {});\n`;
    const shared = { "package.json": "{}", "tests/helpers/matrix.ts": 'import { expect, test } from "bun:test";\nexport const matrix = (shown: string) => { for (const n of [1, 2]) test("row " + n, () => expect(shown).toBe("Send invoice")); };' };
    const { patch, work } = run({ ...shared, "view.tsx": "<b>Send invoice</b>\n", "tests/both.test.ts": importer(1) },
      { ...shared, "view.tsx": "<b>Send bill</b>\n", "tests/both.test.ts": importer(2) });
    const q = await runQuality({ patch, work, builderModel: "claude", evidence: "", repo: "", repoUrl: "", slug: "q" }, fakeDeps());
    expect(q.markers.tests).toMatchObject([{ file: "tests/both.test.ts", status: "not-run" }]);
  });

  test("a test timeout raised in a call split over lines is caught, whichever line of it changed", () => {
    const opened = timeoutRaises(files(hunk("tests/slow.test.ts", [' test("boots the server", async () => {', "+  test.setTimeout(", "+    90_000,", "+  );", " });"])), { evidence: "" });
    expect(opened).toEqual([expect.objectContaining({ line: 2, form: "test.setTimeout", before: null, after: 90_000, allowed: false })]);
    const valueOnly = timeoutRaises(files(hunk("tests/slow.test.ts", [" jest.setTimeout(", "-  5_000", "+  60_000", " );"])), { evidence: "" });
    expect(valueOnly).toEqual([expect.objectContaining({ line: 2, form: "jest.setTimeout", before: 5_000, after: 60_000 })]);
    const trailing = timeoutRaises(files(hunk("tests/slow.test.ts", ["   },", "-  5_000,", "+  60_000,", " );"])), { evidence: "" });
    expect(trailing).toMatchObject([{ form: "trailing timeout argument", before: 5_000, after: 60_000, why: false, allowed: false }]);
    expect(timeoutRaises(files(hunk("tests/slow.test.ts", [" jest.setTimeout(", "-  60_000", "+  5_000", " );"])), { evidence: "" })).toEqual([]);
  });

  test("--no-run-tests runs no test at all: fail-before is reported unproved, never run", async () => {
    const ran: string[][] = [];
    const spy = async (argv: string[]) => { ran.push(argv); return { code: 0, out: "", err: "" }; };
    const patch = Buffer.from(hunk("src/a.ts", ["-const a = 1;", "+const a = 2;"]) + hunk("tests/a.test.ts", ['+test("a is two", () => expect(2).toBe(2));'], { isNew: true }));
    const work = temp("fleet-no-run-");
    put(work, { "package.json": "{}" });
    const result = await runQuality({ patch, work, builderModel: "claude-opus", evidence: "", repo: "fleet/tools", repoUrl: "", slug: "q", runTests: false },
      fakeDeps({ exec: spy, runTests: spy }));
    expect(ran).toEqual([]);
    expect(result.fail_before).toEqual([expect.objectContaining({ file: "tests/a.test.ts", proved: false, failedBefore: null, note: expect.stringContaining("--no-run-tests") })]);
    expect(result.ok).toBe(false);
  });
});

describe("box quality checks", () => {
  test("the detached service uses the reserved id and distinguishes lost output from missing dependencies", async () => {
    const file: TestFile = { file: "sum.test.ts", dir: ".", runner: "bun", before: false, cases: [] };
    const plan = { files: [file], tests: "", source: "" };
    let state = "finished", exit = "0", output = JSON.stringify([{ after: { outcomes: [], code: 0, tail: "" } }]);
    const remote = async (command: string, input?: Blob) => {
      expect(command).toContain("quality-one");
      if (command.includes("systemd-run")) {
        expect(command).toContain("--unit=fleet-run-quality-one.service");
        expect(command).not.toContain("--wait");
        expect(await input!.json()).toMatchObject({ plan });
      } else if (command.includes("systemctl")) return state;
      else if (command.endsWith("/exit")) return exit;
      else if (command.endsWith("/pairs.json")) return output;
      else expect(command).toEndWith("/quality-checks.ts");
      return "";
    };
    const run = () => runQualityService("quality-one", plan, { workers: 1, budget: 1 }, remote);
    expect(await run()).toEqual(JSON.parse(output));
    output = JSON.stringify([{ setupFailure: "missing installer" }]);
    await expect(run()).rejects.toThrow("incomplete quality output");
    output = "null";
    expect(await run()).toBeNull();
    exit = "137";
    await expect(run()).rejects.toThrow("exited 137");
    state = "gone";
    await expect(run()).rejects.toThrow("without output (gone)");
  });

  const fixture = () => {
    const work = temp("quality-workspace-");
    const spec = 'import { test } from "vitest";\ntest("renders", () => screen.getByText("Save changes"));';
    put(work, {
      "package.json": '{"workspaces":["apps/*"]}',
      "apps/web/package.json": '{"devDependencies":{"vitest":"1"}}',
      "apps/web/view.test.ts": spec,
      "apps/web/old.test.ts": spec,
      "apps/web/view.tsx": "<b>Submit changes</b>\n",
    });
    const patch = Buffer.from(hunk("apps/web/view.tsx", ["-<b>Save changes</b>", "+<b>Submit changes</b>"])
      + hunk("apps/web/view.test.ts", spec.split("\n").map(l => "+" + l), { isNew: true }));
    return { work, patch, host: "builder", builderModel: "claude", evidence: "", repo: "", repoUrl: "", slug: "q" };
  };

  async function withWaiver(check: (input: ReturnType<typeof fixture> & { runId: string }, quote: string) => Promise<void>) {
    const input = { ...fixture(), repo: "fleet/tools", runId: "build-one" };
    const saved = process.env.FLEET_LEDGER;
    try {
      process.env.FLEET_LEDGER = join(input.work, "ledger.jsonl");
      const ledger = new Ledger(process.env.FLEET_LEDGER);
      const key = input.repo + "#1", quote = "ok if it's just that one pr sure";
      for (const [unit, runId] of [[key, input.runId], [input.repo + "#2", "build-two"]] as const) {
        await ledger.triage(unit, "take");
        await ledger.dispatch(unit, { runId, files: [runId], host: "box", leaseMs: 60000 });
      }
      const answer = answerFor(failBeforeRef(key), quote, [{ kind: "transcript", role: "user", text: quote }]);
      if (!answer.ok) throw Error(answer.reason);
      await ledger.waiveFailBefore(key, answer.ruling);
      await check(input, quote);
    } finally {
      if (saved === undefined) delete process.env.FLEET_LEDGER;
      else process.env.FLEET_LEDGER = saved;
    }
  }

  const removed = hunk("apps/web/old.test.ts", [' import { test } from "vitest";', '-test("obsolete", () => obsolete());',
    ' test("renders", () => screen.getByText("Save changes"));']);

  test("fail-before waiver applies only to the matching build and repo, even without review findings", () => withWaiver(async (input, quote) => {
    const patch = Buffer.from(hunk("apps/web/view.tsx", ["-export const obsolete = true;"]) + removed);
    const deps = fakeDeps({ boxTests: async () => { throw Error("unexpected test run"); } });
    const q = await runQuality({ ...input, patch }, deps);
    expect(q.ok).toBe(true);
    expect(q.fail_before).toEqual([]);
    expect(q.pr_body).toContain("fail-before waived by the principal for removal-only test changes");
    expect(q.pr_body).toContain(`> ${quote}`);
    expect(q.pr_body).not.toContain("No new or changed test files");
    for (const scope of [{ runId: "build-two" }, { repo: "else/tools" }, { runId: undefined }]) {
      const other = await runQuality({ ...input, patch, ...scope, runTests: false }, deps);
      expect(other.ok).toBe(false);
      expect(other.fail_before).toMatchObject([{ file: "apps/web/old.test.ts", proved: false }]);
      expect(other.pr_body).not.toContain(quote);
    }
    const blocked = await runQuality({ ...input, patch }, fakeDeps({ workerOut: reply("fail", [{ severity: "high", summary: "Broken import" }]) }));
    expect(qualityProblems(blocked)).toEqual([expect.stringContaining("review finding")]);
    expect(blocked.ok).toBe(false);
    const ledger = new Ledger(process.env.FLEET_LEDGER!);
    await ledger.triage("fleet/tools#3", "take");
    await ledger.dispatch("fleet/tools#3", { runId: input.runId, files: ["another.ts"], host: "box", leaseMs: 60000 });
    const ambiguous = await runQuality({ ...input, patch, runTests: false }, deps);
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.pr_body).not.toContain(quote);
  }));

  test("fail-before waiver preserves added-line proof and the after run for a marker in a removal-only file", () => withWaiver(async (input, quote) => {
    const patch = Buffer.concat([input.patch, Buffer.from(removed)]);
    const q = await runQuality({ ...input, patch }, fakeDeps({ boxTests: async (_, plan) => {
      expect(plan.tests).toContain(removed);
      expect(plan.files.find(f => f.file.endsWith("old.test.ts"))?.before).toBe(false);
      expect(plan.files.find(f => f.file.endsWith("view.test.ts"))?.before).toBe(true);
      return plan.files.map(f => ({
        before: f.before ? { code: 0, outcomes: ["passed" as const], tail: "" } : undefined,
        after: { code: 0, outcomes: ["passed" as const], tail: "" },
      }));
    } }));
    expect(q.fail_before).toMatchObject([{ file: "apps/web/view.test.ts", proved: false }]);
    expect(q.markers.tests.map(t => t.status)).toEqual(["pass", "pass"]);
    expect(q.pr_body).toContain(quote);
    expect(qualityProblems(q)).toEqual([expect.stringContaining("view.test.ts")]);
    expect(q.ok).toBe(false);
    const edit = removed + "@@ -9 +8 @@\n-old();\n+newCall();\n";
    const mixed = await runQuality({ ...input, patch: Buffer.from(edit), runTests: false }, fakeDeps());
    expect(mixed.fail_before).toMatchObject([{ file: "apps/web/old.test.ts", proved: false }]);
    expect(mixed.pr_body).not.toContain(quote);
    expect(mixed.ok).toBe(false);
  }));

  test("a parent config cannot move the check outside the nearest package", async () => {
    const input = fixture();
    put(input.work, { "vitest.config.ts": "export default {};", "package.json": '{"devDependencies":{"jest":"1"}}' });
    const { testCommand, testRunner } = await import("../lib/quality");
    expect(testRunner(input.work)).toBe("jest");
    expect(testRunner(input.work, "apps/web/view.test.ts")).toBe("vitest");
    const q = await runQuality(input, fakeDeps({ boxTests: async (_, plan) => {
      for (const f of plan.files) expect([f.dir, f.runner]).toEqual(["apps/web", "vitest"]);
      return null;
    } }));
    expect(testCommand(input.work, "apps/web/view.test.ts")).toEqual(["bunx", "vitest", "run", "view.test.ts"]);
    expect(q.markers.tests[0]!.command).toContain("old.test.ts");
  });

  test("a nested package without its own vitest setup runs its tests from the package above that does", async () => {
    const work = temp("fleet-nested-");
    const { testCommand } = await import("../lib/quality");
    const uses = (scripts: Record<string, string>) => JSON.stringify({ scripts, devDependencies: { vitest: "1" } });
    put(work, { "apps/web/package.json": uses({ "test:server": "vitest run --root . --dir server" }), "apps/web/vitest.config.ts": "export default {};",
      "apps/web/server/package.json": uses({ "test:d1": "vitest run --config vitest.d1.config.ts" }), "apps/web/server/a.test.ts": 'import { test } from "vitest";' });
    const command = () => testCommand(work, "apps/web/server/a.test.ts");
    expect(command()).toEqual(["bunx", "vitest", "run", "server/a.test.ts"]);
    // Its own plain vitest script, or its own config, keeps the tests where they are.
    put(work, { "apps/web/server/package.json": uses({ test: "vitest run" }) });
    expect(command()).toEqual(["bunx", "vitest", "run", "a.test.ts"]);
    put(work, { "apps/web/server/package.json": uses({}), "apps/web/server/vite.config.ts": "export default {};" });
    expect(command()).toEqual(["bunx", "vitest", "run", "a.test.ts"]);
  });

  test("the nearest package test script chooses the runner for tests with globals", async () => {
    const work = temp("test-scripts-");
    const file = "src/math.test.ts";
    const spec = 'it("adds", () => expect(add(2, 3)).toBe(5));';
    put(work, { "package.json": '{"scripts":{"test":"vitest run"}}', [file]: spec });
    const patch = files(hunk("src/math.ts", ["-const sum = a - b", "+const sum = a + b"]), hunk(file, ["+" + spec], { isNew: true }));
    const [proof] = await failBeforeProof(patch, work, fakeDeps({ boxTests: async (_, plan) => {
      expect(plan.files).toMatchObject([{ file, runner: "vitest", dir: "." }]);
      return [{ before: { code: 1, outcomes: ["failed"], tail: "" }, after: { code: 0, outcomes: ["passed"], tail: "" } }];
    } }));
    expect(proof?.proved).toBe(true);
  });

  test("a dedicated CI job cannot replace the package runner for fail-before proof", async () => {
    const work = temp("quality-workflow-"), file = "apps/data/value.test.ts";
    const spec = 'it("adds", () => expect(add(2, 3)).toBe(5));';
    put(work, { "apps/data/package.json": JSON.stringify({ name: "@acme/data", scripts: { test: "vitest run" } }),
      [file]: spec, ".github/workflows/data.yml": `on: pull_request
jobs:
  workspace:
    steps:
      - run: bunx turbo run test --filter='!@acme/data'
  data:
    steps:
      - working-directory: apps/data
        run: bun test --timeout=5000
` });
    const patch = files(hunk("apps/data/value.ts", ["-const sum = a - b", "+const sum = a + b"]), hunk(file, ["+" + spec], { isNew: true }));
    const [proof] = await failBeforeProof(patch, work, fakeDeps({ boxTests: async (_, plan) => {
      expect(plan.files).toMatchObject([{ file, runner: "vitest", dir: "apps/data" }]);
      expect(plan.files[0]).not.toHaveProperty("ci");
      return [{ before: { code: 1, outcomes: ["failed"], tail: "" }, after: { code: 0, outcomes: ["passed"], tail: "" } }];
    } }));
    expect(proof?.proved).toBe(true);
  });

  test("a manifest-free repo reports fail-before as not applicable and starts no test runner", async () => {
    const work = temp("no-manifest-");
    const spec = 'test("renders", () => expect(render()).toBe("ready"));';
    put(work, { "tests/view.test.ts": spec });
    const patch = Buffer.from(hunk("view.ts", ["-export const render = () => null;", '+export const render = () => "ready";'])
      + hunk("tests/view.test.ts", ["+" + spec], { isNew: true }));
    const q = await runQuality({ ...fixture(), work, patch }, fakeDeps({ boxTests: async () => { throw Error("unexpected test runner"); } }));
    expect(q.fail_before[0]?.note).toContain("not applicable");
    expect(q.pr_body).toContain("not applicable");
    expect(q.ok).toBe(true);
  });

  test("both gates use the builder's workspace runner even without local dependencies", async () => {
    let runs = 0;
    const q = await runQuality(fixture(), fakeDeps({
      runTests: async () => { throw Error("local test execution"); },
      boxTests: async (context, plan) => {
        runs++;
        expect(context.host).toBe("builder");
        expect(plan.files.map(f => f.file).sort()).toEqual(["apps/web/old.test.ts", "apps/web/view.test.ts"]);
        expect(plan.tests).toContain("view.test.ts");
        expect(plan.source).not.toContain("view.test.ts");
        return plan.files.map(f => {
          expect(f).toMatchObject({ dir: "apps/web", runner: "vitest" });
          return {
            before: f.before ? { code: 1, outcomes: ["failed"], tail: "" } : undefined,
            after: { code: 0, outcomes: f.cases.map(() => "passed" as const), tail: "" },
          };
        });
      },
    }));
    expect(runs).toBe(1);
    expect(q.fail_before[0]?.proved).toBe(true);
    expect(q.markers.tests.map(t => t.status)).toEqual(["pass", "pass"]);
    expect(q.ok).toBe(true);
  });

  test("a case that only failed on a run that passed on retry, or ran out of time, proves nothing", async () => {
    const c = { name: "a", line: 1 };
    const flaky = caseOutcome("playwright", JSON.stringify({ suites: [{ specs: [{ title: "a", line: 1, tests: [{ status: "flaky" }] }] }] }), c);
    // Exit 1 with a flaky case: another case in the file failed for good.
    for (const [code, outcome, why] of [[0, flaky, "passed on a retry"], [1, flaky, "passed on a retry"], [124, "failed" as const, "ended with exit 124"]] as const) {
      const q = await runQuality(fixture(), fakeDeps({ boxTests: async (_, plan) => plan.files.map(f => ({
        before: { code, outcomes: f.cases.map(() => outcome), tail: "" }, after: { code: 0, outcomes: f.cases.map(() => "passed" as const), tail: "" } })) }));
      expect(q.fail_before.length).toBeGreaterThan(0);
      expect(q.fail_before.some(p => p.proved)).toBe(false);
      expect(q.pr_body).not.toContain("regression guard");
      expect(q.pr_body).toContain(why);
    }
  });

  test("a browser test under the repo's local app carries its start command, and no other test does", async () => {
    const work = temp("quality-app-");
    const spec = 'import { test } from "@playwright/test";\ntest("opens", async () => {});';
    const unit = 'import { test } from "vitest";\ntest("adds", () => {});';
    put(work, { "package.json": "{}", "apps/web/package.json": "{}", "apps/site/package.json": "{}", "apps/web/e2e/view.spec.ts": spec, "apps/site/e2e/view.spec.ts": spec, "apps/web/unit.test.ts": unit });
    const add = (file: string, text: string) => hunk(file, text.split("\n").map(l => "+" + l), { isNew: true });
    const patch = parsePatch(Buffer.from(hunk("apps/web/view.ts", ["-1", "+2"]) + add("apps/web/e2e/view.spec.ts", spec)
      + add("apps/site/e2e/view.spec.ts", spec) + add("apps/web/unit.test.ts", unit)));
    let files: TestFile[] = [];
    await failBeforeProof(patch, work, fakeDeps({ boxTests: async (_, plan) => { files = plan.files; return null; },
      localApp: repo => repo === "fleet/tools" ? { paths: ["apps/web/**"], command: ["apps/web/serve.sh", "--"] } : undefined }), { repo: "fleet/tools" });
    expect(Object.fromEntries(files.map(f => [f.file, f.localApp]))).toEqual({
      "apps/web/e2e/view.spec.ts": ["apps/web/serve.sh", "--"], "apps/site/e2e/view.spec.ts": undefined, "apps/web/unit.test.ts": undefined });
  });

  test("a browser run that never reached the app proves no case and no file", async () => {
    const work = temp("quality-refused-");
    const named = 'import { test } from "@playwright/test";\ntest("opens", async () => {});';
    const computed = 'import { test } from "@playwright/test";\ntest(String("opens"), async () => {});';
    put(work, { "package.json": "{}", "e2e/named.spec.ts": named, "e2e/computed.spec.ts": computed });
    const add = (file: string, text: string) => hunk(file, text.split("\n").map(l => "+" + l), { isNew: true });
    const patch = parsePatch(Buffer.from(hunk("view.ts", ["-1", "+2"]) + add("e2e/named.spec.ts", named) + add("e2e/computed.spec.ts", computed)));
    const report = (status: string, message?: string) => JSON.stringify({ suites: [{ specs: [{ title: "opens", line: 2,
      tests: [{ status: status === "passed" ? "expected" : "unexpected", results: [{ status, ...(message && { error: { message } }) }] }] }] }] });
    const proofs = async (message: string) => failBeforeProof(patch, work, fakeDeps({ boxTests: async (_, plan) => plan.files.map((f, i) => {
      const path = join(work, `report-${i}`);
      writeFileSync(path, report("failed", message));
      const before = sample(f, path, 1, "", true);
      writeFileSync(path, report("passed"));
      return { before, after: sample(f, path, 0, "") };
    }) }));
    const down = await proofs("page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:5173/");
    expect(down.map(p => [p.proved, p.failedBefore])).toEqual([[false, null], [false, null]]);
    expect(down.map(p => p.note)).toEqual([expect.stringContaining("refused the connection"), expect.stringContaining("refused the connection")]);
    expect((await proofs("expect(locator).toBeVisible() failed")).map(p => p.proved)).toEqual([true, true]);
  });

  test("a full quality run looks the local app up by the change's own repo", async () => {
    const asked: string[] = [];
    await runQuality({ ...fixture(), repo: "fleet/tools" }, fakeDeps({ boxTests: async () => null, localApp: repo => { asked.push(repo); return undefined; } }));
    expect(asked).toContain("fleet/tools");
  });

  describe("marker tests the repo lists in macTests", () => {
    const WALK = "apps/web/e2e/invoice-walk-1.spec.ts", OLD = "apps/web/old.test.ts";
    const walk = 'import { test } from "@playwright/test";\ntest("walks", async ({ page }) => { await page.getByText("Save changes").click(); });';
    const added = hunk(WALK, walk.split("\n").map(l => "+" + l), { isNew: true });
    const input = (...patches: string[]) => {
      const f = fixture();
      put(f.work, { [WALK]: walk, "apps/web/package.json": '{"devDependencies":{"vitest":"1","@playwright/test":"1"}}' });
      return { ...f, patch: Buffer.concat([f.patch, Buffer.from(patches.join(""))]) };
    };
    /** A box that never shows the cases of `unseen` as run, and records what it was sent. */
    const setup = (macTests: string[] | undefined, unseen = [WALK]) => {
      const sent: string[] = [];
      const deps = fakeDeps({ now: () => 0, repoQuality: () => ({ review: false }), ...(macTests && { macTests: () => macTests }),
        boxTests: async (_, plan) => plan.files.map(f => {
          sent.push(f.file);
          return { before: f.before ? { code: 1, outcomes: f.cases.map(() => "failed" as const), tail: "" } : undefined,
            after: { code: 0, outcomes: f.cases.map(() => unseen.includes(f.file) ? null : "passed" as const), tail: "" } };
        }) });
      return { deps, sent };
    };
    const LISTED = ["apps/web/e2e/*-walk-*.spec.ts"];

    test("are not sent to a box, do not fail the build, and are named as not run here", async () => {
      const { deps, sent } = setup(LISTED);
      const q = await runQuality(input(), deps);
      expect(sent.sort()).toEqual([OLD, "apps/web/view.test.ts"]);
      expect(qualityProblems(q)).toEqual([]);
      expect(q.ok).toBe(true);
      expect(q.retry).toBeUndefined();
      expect(q.markers.tests.find(t => t.file === WALK)).toEqual({ file: WALK, markers: ["Save changes"], command: ["bunx", "playwright", "test", "e2e/invoice-walk-1.spec.ts"],
        cases: ["walks"], status: "left-for-mac", note: "not run here, run it on the Mac" });
      expect(q.pr_body.split("\n").find(l => l.startsWith(`| ${WALK} |`)))
        .toBe(`| ${WALK} | \`Save changes\` | \`bunx playwright test e2e/invoice-walk-1.spec.ts\` | left-for-mac; cases walks: not run here, run it on the Mac |`);
    });

    test("without a list, or with an empty one, still fail the build when they did not run", async () => {
      const work = input();
      const { deps, sent } = setup(undefined);
      const q = await runQuality(work, deps);
      expect(sent).toContain(WALK);
      expect(qualityProblems(q)).toEqual([expect.stringContaining(`marker test ${WALK} was not run`)]);
      expect(JSON.stringify(await runQuality(work, setup([]).deps))).toBe(JSON.stringify(q));
    });

    test("give no cover to another marker test that did not run", async () => {
      const q = await runQuality(input(), setup(LISTED, [WALK, OLD]).deps);
      expect(qualityProblems(q)).toEqual([expect.stringContaining(`marker test ${OLD} was not run`)]);
      expect(q.ok).toBe(false);
    });

    test("are judged as if unlisted when the change itself adds or edits them", async () => {
      const edited = hunk(WALK, [' import { test } from "@playwright/test";', '-test("walks", async ({ page }) => {});', "+" + walk.split("\n")[1]]);
      for (const patch of [added, edited]) for (const unseen of [[WALK], []]) {
        const work = input(patch), { deps, sent } = setup(LISTED, unseen);
        const q = await runQuality(work, deps);
        expect(sent).toContain(WALK);
        expect(q.markers.tests.find(t => t.file === WALK)!.status).toBe(unseen.length ? "not-run" : "pass");
        expect(q.ok).toBe(!unseen.length);
        expect(JSON.stringify(q)).toBe(JSON.stringify(await runQuality(work, setup(undefined, unseen).deps)));
      }
    });

    test("leave the decision to the other gates when nothing else uses the marker", async () => {
      const f = input();
      for (const file of [OLD, "apps/web/view.test.ts"]) rmSync(join(f.work, file));
      const patch = Buffer.from(hunk("apps/web/view.tsx", ["-<b>Save changes</b>", "+<b>Submit changes</b>"]));
      const judge = (more: Parameters<typeof fakeDeps>[0] = {}, runTests = true) => runQuality({ ...f, patch, runTests },
        fakeDeps({ macTests: () => LISTED, boxTests: async () => { throw Error("unexpected box run"); }, ...more }));
      for (const runTests of [true, false]) {
        const q = await judge({}, runTests);
        expect(q.markers.tests.map(t => [t.file, t.status])).toEqual([[WALK, "left-for-mac"]]);
        expect(q.ok).toBe(true);
      }
      const reviewed = await judge({ workerOut: reply("fail", [{ severity: "high", summary: "Broken import" }]) });
      expect(qualityProblems(reviewed)).toEqual([expect.stringContaining("review finding")]);
      expect(reviewed.ok).toBe(false);
    });

    test("come from the change's own repo entry, and an unreadable config lists none", () => {
      const file = join(temp("quality-mac-"), "fleet-repos.json"), saved = process.env.FLEET_REPOS;
      try {
        process.env.FLEET_REPOS = file;
        writeFileSync(file, JSON.stringify({ orchestrate: { pollIntervalSec: 120, digestAt: "18:00", repos: [
          { repo: "fleet/tools", clone: "/c", macTests: LISTED }, { repo: "fleet/docs", clone: "/d" }] } }));
        const { macTests } = realDeps();
        expect(macTests?.("Fleet/Tools")).toEqual(LISTED);
        expect(macTests?.("fleet/docs")).toBeUndefined();
        writeFileSync(file, "{");
        expect(macTests?.("fleet/tools")).toBeUndefined();
      } finally {
        if (saved === undefined) delete process.env.FLEET_REPOS;
        else process.env.FLEET_REPOS = saved;
      }
    });
  });

  test("a box lacking a browser prerequisite stops both gates with its one line, neither a failed build nor a retry", async () => {
    const line = prerequisiteLine(GAP("box3"));
    const q = await runQuality(fixture(), fakeDeps({
      boxTests: async () => ({ prerequisite: GAP("box3") }), runTests: async () => { throw Error("local fallback"); },
    }));
    expect(q.prerequisite).toBe(line);
    expect(q.retry).toBeUndefined();
    expect(q.ok).toBe(false);
    expect(qualityProblems(q)).toEqual([line]);
    expect(q.fail_before[0]).toMatchObject({ proved: false, failedBefore: null, passedAfter: null, note: line });
    expect(q.markers.tests.every(t => t.status === "not-run" && t.note === line)).toBe(true);
  });

  test("an unavailable box gives neither a test failure nor publishable evidence", async () => {
    const q = await runQuality(fixture(), fakeDeps({
      boxTests: async () => null, runTests: async () => { throw Error("local fallback"); },
    }));
    expect(q.retry).toBe("not run, deps unavailable");
    expect(q.fail_before[0]).toMatchObject({ failedBefore: null, passedAfter: null, note: q.retry });
    expect(q.markers.tests.every(t => t.status === "not-run" && t.note === q.retry)).toBe(true);
    expect(q.ok).toBe(false);
    expect(qualityProblems(q)).toContain(q.retry!);
  });
});

for (const sabotage of [false, true]) test(`the staged supervisor runs the changed case before and after, then markers (sabotage: ${sabotage})`, async () => {
  const supervisor = await import("../jobs/claude-play");
  const run = temp("quality-box-"), work = join(run, "work");
  const file = "apps/web/view.test.ts";
  put(work, {
    "apps/web/view.ts": `export const value = ${sabotage ? 2 : 1};\n`,
    "apps/web/package.json": '{"devDependencies":{"vitest":"1"}}',
    "apps/web/marker.test.ts": 'test("marker", () => expect(value).toBe(2));',
    "node_modules/.bin/vitest": "#!/bin/sh\nexit 1\n",
  });
  mkdirSync(join(run, "tmp"));
  const plan = {
    files: [
      { file, dir: "apps/web", runner: "vitest" as const, before: true, cases: [{ name: "renders", line: 1 }] },
      { file: "apps/web/marker.test.ts", dir: "apps/web", runner: "vitest" as const, before: false, cases: [{ name: "marker", line: 1 }] },
    ],
    tests: hunk(file, ['+test("renders", () => expect(value).toBe(2));'], { isNew: true }),
    ...(sabotage && { sabotage: true as const }),
    source: hunk("apps/web/view.ts", sabotage
      ? ["-export const value = 2;", "+export const value = 1;"]
      : ["-export const value = 1;", "+export const value = 2;"]),
  };
  const phases: string[] = [];
  const results = await checkFiles(run, plan, supervisor, (cmd, { cwd }) => {
    expect(cmd[0]).toBe("bwrap");
    expect(cmd).toContain("--unshare-net");
    expect(cwd).toBe(join(work, "apps/web"));
    expect(cmd.at(-2)).toContain(join(work, "node_modules/.bin"));
    expect(existsSync(join(work, file))).toBe(true);
    const body = cmd.at(-1)!;
    expect(body).toStartWith("vitest --maxWorkers=1 run ");
    const log = / > '([^']+)' 2>&1$/.exec(body)![1]!;
    writeFileSync(log, "runner details " + "x".repeat(3000));
    const title = body.includes("'marker.test.ts'") ? "marker" : "renders";
    const passed = readFileSync(join(cwd, "view.ts"), "utf8").includes("= 2");
    const status = passed ? "passed" : "failed";
    phases.push(title + " " + status);
    const report = /--outputFile=([^']+)/.exec(body)![1]!;
    writeFileSync(report, JSON.stringify({ testResults: [{ assertionResults: [{ title, status }] }] }));
    return { started: true, out: "", status: passed ? 0 : 1, timedOut: false };
  });
  expect(results?.[0]?.before?.output?.length).toBe(3015);
  expect(phases).toEqual(["renders failed", "renders passed", "marker passed"]);
  expect(results?.map(r => [r.before?.outcomes, r.after?.outcomes])).toEqual([[["failed"], ["passed"]], [undefined, ["passed"]]]);
});

test("a file that cannot load without a module the change adds runs again with that module empty", async () => {
  const supervisor = await import("../jobs/claude-play");
  const run = temp("quality-added-"), work = join(run, "work"), file = "apps/web/view.test.ts", added = join(work, "apps/web/added.ts");
  put(work, { "apps/web/package.json": '{"devDependencies":{"vitest":"1"}}', "node_modules/.bin/vitest": "#!/bin/sh\nexit 1\n" });
  mkdirSync(join(run, "tmp"));
  const seen: string[] = [];
  const results = await checkFiles(run, {
    files: [{ file, dir: "apps/web", runner: "vitest", before: true, cases: [{ name: "renders", line: 1 }, { name: "guards", line: 2 }] }],
    tests: hunk(file, ['+test("renders", () => {});', '+test("guards", () => {});'], { isNew: true }),
    source: hunk("apps/web/added.ts", ["+export const value = 2;"], { isNew: true }),
  }, supervisor, (cmd) => {
    const text = existsSync(added) ? readFileSync(added, "utf8") : "";
    seen.push(text.trim());
    const passed = text.includes("= 2"), report = /--outputFile=([^']+)/.exec(cmd.at(-1)!)![1]!;
    writeFileSync(report, JSON.stringify({ testResults: [{ assertionResults: text ? [{ title: "renders", status: passed ? "passed" : "failed" }, { title: "guards", status: "passed" }] : [] }] }));
    return { started: true, out: "", status: passed ? 0 : 1, timedOut: false };
  });
  expect(seen).toEqual(["", "export {};", "export const value = 2;"]);
  expect(Array.isArray(results) && results.map(r => [r.before?.outcomes, r.after.outcomes])).toEqual([[["failed", "passed"], ["passed", "passed"]]]);
});

test("a missing installed runner returns unavailable before starting any check", async () => {
  const run = temp("quality-missing-");
  put(run, { "work/package.json": '{"devDependencies":{"vitest":"1"}}' });
  expect(await checkFiles(run, {
    files: [{ file: "view.test.ts", dir: ".", runner: "vitest", before: true, cases: [] }], tests: "", source: "",
  }, await import("../jobs/claude-play"), () => { throw Error("no binary"); })).toBeNull();
});

test("a conditional skip that only moved within its file is not a new one", () => {
  const skip = "test.skip(info.project.name !== 'wide', 'A wide-screen claim.');";
  const weakened = (del: string[], add: string[]) => simplifyPass(files(hunk("e2e/a.spec.ts", [...del.map(l => "-" + l), ...add.map(l => "+" + l)]))).filter(x => x.kind === "weakened-test").map(x => x.line);
  const open = "test('fits', async ({ page }, info) => {", loop = "  test(`fits ${tab}`, async ({ page }, info) => {";
  expect(weakened([loop, "    " + skip], [open, "  " + skip])).toEqual([]);
  expect(weakened([open, "  " + skip], ["for (const tab of tabs) {", loop, "    " + skip])).toEqual([3]);
  expect(weakened([open, skip], [open, skip, open, skip])).toEqual([4]);
  expect(weakened([open, skip], ["test.beforeEach(async ({}, info) => {", skip])).toEqual([2]);
  expect(weakened([open, "if (narrow) {", skip], [open, skip])).toEqual([2]);
  expect(weakened([open, "// " + skip], [open, skip])).toEqual([2]);
  expect(weakened(["/*", open, skip, "*/"], [open, skip])).toEqual([2]);
  expect(weakened([open, skip.replace("wide", "tall")], [open, skip])).toEqual([2]);
  for (const always of ["test.skip();", "test.skip(true, 'Broken.');", "test.skip(true === true, 'Broken.');", "test.skip(reasons.broken);", "test.skip(row.name, run);", "test.skip(info.project.name !==",
    "test.skip('adds an item', async () => {", "it.skip(name, () => {", "describe.skip('cart', () => {"]) expect(weakened([open, "  " + always], [open, always])).toEqual([2]);
});

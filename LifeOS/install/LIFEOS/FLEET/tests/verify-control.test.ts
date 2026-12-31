import { useBoxState } from "./box-state";
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlRun, prepareViteMounts, sandboxPrefix, seatbeltProfile } from "../jobs/claude-play";
import type { Unit } from "../lib/ledger";
import { beforeCommand, controlCommand, controlRuns, proves, reverseSetup, verification, verifyBrief, verifyCommand, type VerifyPlan } from "../lib/verify";
import { stage } from "../lib/worker";

const roots: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "fleet-control-")); roots.push(d); return d; };
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
useBoxState(temp(), "box");

const git = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@google.com", ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const brief = (files: string[], verifyPlan: VerifyPlan) => verifyBrief({ key: "team/shop#42",
  triage: { verifyPr: "https://github.com/team/shop/pull/501", evidence: { files, verifyPlan } } } as unknown as Unit);
const bashEvents = (command: string, content: string, failed: boolean) => [
  { type: "assistant", message: { content: [{ type: "tool_use", id: "check", name: "Bash", input: { command } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "check", is_error: failed, content }] } },
];

/** A fix, a later change to the same lines, and the committed test and fixtures at each, taken through real staging and the box's own steps. */
async function certify(o: { source: [before: string, fix: string, main: string]; test: [fix: string, main: string];
  fixtures?: Record<string, [fix: string | null, main: string | null]> }) {
  const dir = temp(), tree = join(dir, "shop"), file = "tests/coupon.test.ts", source = "apps/web/coupon.ts";
  for (const part of ["apps/web", "tests"]) mkdirSync(join(tree, part), { recursive: true });
  git(tree, "init", "-q");
  const commit = (code: string, body?: string) => {
    writeFileSync(join(tree, source), code + "\n");
    if (body) writeFileSync(join(tree, file), `import { expect, test } from "bun:test";\nimport { coupon } from "../${source.slice(0, -3)}";\n${body}\n`);
    git(tree, "add", "-A");
    git(tree, "commit", "-qm", "step");
    return git(tree, "rev-parse", "HEAD");
  };
  const fixtures = (at: 0 | 1) => {
    for (const [name, versions] of Object.entries(o.fixtures ?? {})) {
      const path = join(tree, "tests/fixtures", name), text = versions[at];
      mkdirSync(join(tree, "tests/fixtures"), { recursive: true });
      if (text === null) rmSync(path, { force: true });
      else writeFileSync(path, text);
    }
  };
  commit(o.source[0]);
  fixtures(0);
  const fix = commit(o.source[1], o.test[0]);
  fixtures(1);
  const sha = commit(o.source[2], o.test[1]), events: object[] = [];
  const plan: VerifyPlan = { sha, targets: { [file]: { dir: ".", runner: "bun" } },
    close: { proofClass: "logic", need: "fail-before", fix, workers: ["shop-staging"], paths: [file, source], locations: {} } };
  const home = join(dir, "box-home"), id = "certify";
  mkdirSync(join(home, ".bun/bin"), { recursive: true });
  symlinkSync(process.execPath, join(home, ".bun/bin/bun"));
  await stage({ host: { name: "box", ssh: "box" }, id, cwd: tree, runner: "claude", verify: true, verifyReverse: fix,
    prompt: brief([file], plan), onToolchain: note => events.push({ type: "fleet.worker.toolchain", note }),
    git: { root: tree, key: "a".repeat(16), sub: ".", url: "https://forge.invalid/shop", base: sha },
    transport: (_, command) => ({ argv: ["/bin/sh", "-c", command], env: { HOME: home, FLEET_TEST_ANY_OS: "1" } }) });
  const box = realpathSync(join(home, "fleet/worker", id)), work = join(box, "work"), before = join(box, "before");
  const env = { PATH: process.env.PATH!, HOME: join(box, "home"), TMPDIR: join(box, "tmp") };
  const fault = controlRun({ os: "linux", realHome: home, run: box, work, audit: true }, () => ["env"], {}, () => 30_000, e => events.push(e));
  if (!fault) for (const command of [verifyCommand(file, plan), beforeCommand(file, plan)]) {
    const r = Bun.spawnSync(["bash", "-c", command], { cwd: work, env });
    events.push(...bashEvents(command, (r.exitCode ? `Exit code ${r.exitCode}\n` : "") + r.stdout + r.stderr, !!r.exitCode));
  }
  const path = join(dir, "certify-events");
  writeFileSync(path, events.map(e => JSON.stringify(e)).join("\n"));
  expect(git(work, "rev-parse", "HEAD")).toBe(sha);
  expect(git(work, "status", "--porcelain")).toBe("");
  return { fault, dir, file, plan, events, box, sha, fix, proof: verification(path, [file], plan, { verdict: fault ? "error" : "success", reason: fault }),
    base: git(before, "rev-parse", "HEAD"), test: readFileSync(join(before, file), "utf8"), mainTest: readFileSync(join(work, file), "utf8") };
}
const gives = (n: number) => `test("coupon", () => expect(coupon()).toBe(${n}));`;

test("a fix whose lines were later reworded is certified at its merge commit, after main's test passes there with it in", async () => {
  const r = await certify({ source: ["export const coupon = () => 0;", "export const coupon = () => 1;", "export const coupon = () => 1; // one off"],
    test: [gives(1), gives(1) + "\n// reviewed"] });
  expect(r.fault).toBeUndefined();
  expect(r.proof.status).toBe("pass");
  expect(r.base).toBe(r.fix);
  expect(r.test).toBe(r.mainTest);
  expect(r.proof.checks[0]!.before).toMatchObject({ exit: 1, output: "1 fail", control: { command: controlCommand(r.file, r.plan), exit: 0 } });
  // The control is held to the same bar as the run on main.
  for (const control of [{ exit: 1 }, { exit: null }, { output: "0 pass, 0 fail" }, { output: "1 pass, 1 skip" }, { command: "true" }]) {
    const [check] = structuredClone(r.proof.checks);
    Object.assign(check!.before!.control!, control);
    expect(proves([r.file], [check!], r.plan)).toBe(false);
  }
  const path = join(r.dir, "skipped-events");
  writeFileSync(path, r.events.map(e => JSON.stringify("output" in e ? { ...e, output: "1 pass\n1 skip\n0 fail" } : e)).join("\n"));
  expect(verification(path, [r.file], r.plan, { verdict: "success" })).toMatchObject({ status: "fail", reason: expect.stringContaining("with the fix in") });
});

test("a comment-only fix whose behaviour came from a later change is not certified", async () => {
  const r = await certify({ source: ["export const coupon = () => 0;", "export const coupon = () => 0; // one", "export const coupon = () => 1; // one"],
    test: [gives(1), gives(1)] });
  expect(r.proof.status).toBe("fail");
  expect(r.fault).toContain(`${r.file} does not pass at merge ${r.fix.slice(0, 12)} with the fix in`);
  expect(r.proof.reason).toContain(r.fault!);
  expect(readFileSync(join(r.box, "reverse-ok"), "utf8")).not.toBe(`${r.sha}:${r.fix}\n`);
});

test("a test weakened later is not certified on its older version", async () => {
  const r = await certify({ source: ["export const coupon = () => 0;", "export const coupon = () => 1;", "export const coupon = () => 2;"],
    test: [gives(1), `test("coupon", () => expect(coupon()).toBeNumber());`] });
  expect(r.fault).toBeUndefined();
  expect(r.proof).toMatchObject({ status: "fail", reason: expect.stringContaining("no test proof") });
  expect(r.proof.checks[0]!.before!.exit).toBe(0);
});

test("a fix that comes out of main cleanly needs no control", async () => {
  const r = await certify({ source: ["export const coupon = () => 0;", "export const coupon = () => 1;", "export const coupon = () => 1;"],
    test: [gives(1), gives(1) + "\n// reviewed"] });
  expect(r.base).toBe(r.sha);
  expect(JSON.stringify(r.events)).not.toMatch(/fleet\.control|Comparing at merge/);
  expect(r.proof.status).toBe("pass");
  expect(r.proof.checks[0]!.before!.control).toBeUndefined();
});

const flag = (name: string) => `existsSync(new URL("./fixtures/${name}", import.meta.url))`;
for (const [change, kind, fixtures] of [
  ["replaced", `readFileSync(new URL("./fixtures/kind", import.meta.url), "utf8")`, { kind: ["new", "old"] }],
  ["added", `${flag("old")} ? "old" : "new"`, { old: [null, ""] }],
  ["removed", `${flag("new")} ? "new" : "old"`, { new: ["", null] }],
] as const) {
  test(`a fixture ${change} after the merge cannot hide a fix that main has lost`, async () => {
    const body = `import { existsSync, readFileSync } from "node:fs";\ntest("coupon", () => expect(coupon(${kind})).toBe(1));`;
    const code = (yes: string) => `export const coupon = (kind: string) => ${yes};`;
    const r = await certify({ source: [code('kind === "old" ? 1 : 0'), code("1"), code('Number(kind === "old")')], test: [body, body],
      fixtures: structuredClone(fixtures) as unknown as Record<string, [string | null, string | null]> });
    expect(r.fault).toBeUndefined();
    expect(r.base).toBe(r.fix);
    expect(r.proof).toMatchObject({ status: "fail", reason: expect.stringContaining("no test proof") });
  });
}

test("the comparison at the merge counts only with one control per file, run before the agent and matching main's run", async () => {
  const r = await certify({ source: ["export const coupon = () => 0;", "export const coupon = () => 1;", "export const coupon = () => 1; // one off"],
    test: [gives(1), gives(1)] });
  const type = (e: object) => (e as { type: string }).type;
  const control = r.events.find(e => type(e) === "fleet.control") as { output: string }, agent = r.events.filter(e => /^(?:assistant|user)$/.test(type(e)));
  const notes = r.events.filter(e => type(e) === "fleet.worker.toolchain");
  const judge = (...events: object[]) => {
    const path = join(r.dir, "judged-events");
    writeFileSync(path, events.map(e => JSON.stringify(e)).join("\n"));
    return verification(path, [r.file], r.plan, { verdict: "success" }).status;
  };
  const reversed = (from: string, to: string) => {
    const text = JSON.stringify(agent.at(-1));
    expect(text).toContain(from); // a replacement that finds nothing would test nothing
    return [...notes, control, ...agent.slice(0, -1), JSON.parse(text.replace(from, to))];
  };
  expect(control.output).toContain("(pass) coupon");
  const cases: [what: string, status: string, events: object[]][] = [
    ["one control", "pass", [...notes, control, ...agent]],
    ["one control and a line the agent wrote", "pass", [...notes, control, ...agent, { ...control, exit: 1 }]],
    ["a second staging in the same log", "pass", [...notes, control, ...notes, control, ...agent]],
    ["the control lost", "fail", [...notes, ...agent]],
    ["the control twice", "fail", [...notes, control, control, ...agent]],
    ["the control after the agent started", "fail", [...notes, agent[0]!, control, ...agent.slice(1)]],
    ["a control setup did not ask for", "fail", [control, ...agent]],
    ["another number of tests", "fail", [...notes, { ...control, output: control.output.replace(/1 pass/, "2 pass") }, ...agent]],
    ["another test case", "fail", [...notes, { ...control, output: control.output.replace("(pass) coupon", "(pass) refund") }, ...agent]],
    ["the fix taken out fails a case that never passed", "fail", reversed("(fail) coupon", "(fail) legacy price")],
    ["the fix taken out runs another number of tests", "fail", reversed(" 0 pass", " 1 pass")],
  ];
  expect(cases.map(([what, , events]) => [what, judge(...events)])).toEqual(cases.map(([what, status]) => [what, status]));
});

test("a digest without case names must still count the same tests with the fix taken out", () => {
  const file = "a.test.ts", dir = temp(), sha = "a".repeat(40), fix = "b".repeat(40);
  const plan: VerifyPlan = { sha, targets: { [file]: { dir: ".", runner: "vitest" } },
    close: { proofClass: "logic", need: "fail-before", fix, workers: [], paths: [file, "a.ts"], locations: {} } };
  const digest = (passed: number, failed: number) => JSON.stringify({ file, success: !failed, total: passed + failed, passed, failed, skipped: 0, todo: 0, ...(failed && { assertions: failed }) });
  const judge = (red: string) => {
    const path = join(dir, "events");
    writeFileSync(path, [{ type: "fleet.worker.toolchain", note: `The fix no longer comes out of main cleanly. Comparing at merge ${fix}.` },
      { type: "fleet.control", command: controlCommand(file, plan), exit: 0, output: digest(2, 0) },
      ...bashEvents(verifyCommand(file, plan), digest(2, 0), false), ...bashEvents(beforeCommand(file, plan), "Exit code 1\n" + red, true)].map(e => JSON.stringify(e)).join("\n"));
    return verification(path, [file], plan, { verdict: "success" }).status;
  };
  expect(judge(digest(1, 1))).toBe("pass");
  expect(judge(digest(0, 1))).toBe("fail");
});

test("the control has its own home, temp folder and Vite caches", async () => {
  const r = await certify({ source: ["export const coupon = () => 0;", "export const coupon = () => 1;", "export const coupon = () => 1; // one off"],
    test: [gives(1), `console.log("dirs " + process.env.HOME + " " + process.env.TMPDIR);\n${gives(1)}`] });
  expect(r.proof.status).toBe("pass");
  const [control, main, reversed] = [...JSON.stringify(r.events).matchAll(/dirs (\S+?) ([^\s\\]+)/g)].map(m => [m[1], m[2]]);
  expect(main).toEqual([join(r.box, "home"), join(r.box, "tmp")]);
  expect(reversed).toEqual(main!);
  expect(control).toEqual([join(r.box, "control/home"), join(r.box, "control/tmp")]);

  mkdirSync(join(r.box, "work/apps/web"), { recursive: true });
  const box = { os: "linux" as const, realHome: r.dir, run: r.box, work: join(r.box, "work"), audit: true, verifyVite: ["apps/web"] };
  const writable = (b: typeof box & { scratch?: string }) => {
    prepareViteMounts(b);
    const args = sandboxPrefix(b);
    return args.flatMap((arg, i) => arg === "--bind" ? [args[i + 1]!] : []);
  };
  const own = join(r.box, "control"), shared = writable(box), controls = writable({ ...box, scratch: own });
  expect(controls).toHaveLength(6);
  expect(controls.every(path => path.startsWith(own + "/"))).toBe(true);
  expect(shared.some(path => path.startsWith(own + "/"))).toBe(false);
  expect(seatbeltProfile({ ...box, scratch: own } as typeof box)).not.toContain(`(subpath "${join(r.box, "tmp")}")`);
});

test("Playwright's own case names must match between the control and main's run", () => {
  const file = "e2e/cart.spec.ts", dir = temp(), sha = "a".repeat(40), fix = "b".repeat(40);
  const plan: VerifyPlan = { sha, targets: { [file]: { dir: ".", runner: "playwright" } },
    close: { proofClass: "logic", need: "fail-before", fix, workers: [], paths: [file, "a.ts"], locations: {} } };
  const report = (title: string, root: string, red = false) => root + "\n" + JSON.stringify({ config: { rootDir: root }, errors: [],
    stats: { expected: red ? 0 : 1, unexpected: red ? 1 : 0, skipped: 0, flaky: 0 },
    suites: [{ title: file, file, specs: [{ title, file, tests: [{ status: red ? "unexpected" : "expected",
      results: [{ status: red ? "failed" : "passed", ...(red && { errors: [{ message: "Error: expect(page).toHaveTitle(expected) failed" }] }) }] }] }] }] });
  const judge = (title: string, reversed = "totals") => {
    const path = join(dir, "events");
    writeFileSync(path, [{ type: "fleet.worker.toolchain", note: `The fix no longer comes out of main cleanly. Comparing at merge ${fix}.` },
      { type: "fleet.control", command: controlCommand(file, plan), exit: 0, output: report(title, "/run/before") },
      ...bashEvents(verifyCommand(file, plan), report("totals", "/run/work"), false),
      ...bashEvents(beforeCommand(file, plan), "Exit code 1\n" + report(reversed, "/run/before", true), true)].map(e => JSON.stringify(e)).join("\n"));
    return verification(path, [file], plan, { verdict: "success" }).status;
  };
  expect(judge("totals")).toBe("pass");
  expect(judge("refunds")).toBe("fail");
  expect(judge("totals", "refunds")).toBe("fail");
});

test("a worker's own reason is redacted before it is clipped", () => {
  const plan: VerifyPlan = { sha: "a".repeat(40), targets: {} };
  const { reason } = verification(join(temp(), "none"), [], plan, { verdict: "error", reason: "x".repeat(470) + " password: hunter2-and-more " + "y".repeat(5000) });
  expect(reason).toContain("worker did not finish cleanly (error): xxx");
  expect(reason).not.toContain("hunter2");
  expect(Buffer.byteLength(reason!)).toBeLessThan(1000);
});

test("only a content conflict moves the comparison to the merge commit", () => {
  const cwd = join(temp(), "work"), file = "cart.test.ts";
  mkdirSync(cwd);
  git(cwd, "init", "-q");
  for (const name of [file, "cart.ts"]) writeFileSync(join(cwd, name), "one\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "fix");
  const sha = git(cwd, "rev-parse", "HEAD");
  writeFileSync(join(cwd, "../main-tests"), "");
  const once = (says: string, code: number) => `git() { case "$*" in *"apply -R"*) if [ ! -e ../failed ]; then : > ../failed; echo "${says}" >&2; return ${code}; fi;; esac; command git "$@"; }; `;
  for (const [says, code, ok] of [["fatal: index file corrupt", 128, false], ["error: failed to read cart.ts", 1, false],
    ["", 1, false], ["error: cart.ts: patch does not apply", 1, true]] as const) {
    const r = Bun.spawnSync(["bash", "-c", once(says, code) + reverseSetup(sha, sha, [file, "cart.ts"], true)], { cwd });
    expect([says, r.exitCode === 0]).toEqual([says, ok]);
    expect(existsSync(join(cwd, "../reverse-ok"))).toBe(ok);
    git(cwd, "worktree", "remove", "--force", "../before");
    rmSync(join(cwd, "../failed"));
  }
});

test("the brief's own commands name each control and its file, for every runner", () => {
  const sha = "a".repeat(40), fix = "b".repeat(40);
  const targets: VerifyPlan["targets"] = {
    "a.test.ts": { dir: ".", runner: "bun" }, "apps/web/b.test.ts": { dir: "apps/web", runner: "bun" },
    "apps/web/c.test.ts": { dir: "apps/web", runner: "node", testData: ["orders"] },
    "apps/web/src/d.test.ts": { dir: "apps/web/src", runner: "vitest" }, "apps/web/e.test.tsx": { dir: "apps/web", runner: "jest" },
    "apps/web/e2e/f.spec.ts": { dir: "apps/web", runner: "playwright", localApp: ["scripts/start.sh", "--"], testData: ["orders"] },
  };
  for (const target of Object.values(targets)) target.packageDir ??= ".";
  const files = Object.keys(targets);
  const plan: VerifyPlan = { sha, targets, close: { proofClass: "logic", need: "fail-before", fix, workers: [], paths: ["a.ts"], locations: {} } };
  const text = brief(files, plan);
  expect(controlRuns("Worker rules.\n\n" + text + "\n", sha, fix)).toEqual(files.map(file => ({ file, command: controlCommand(file, plan) })));
  expect(controlRuns(text, sha, sha)).toEqual([]);
});

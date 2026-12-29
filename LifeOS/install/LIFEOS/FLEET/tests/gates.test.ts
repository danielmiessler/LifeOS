import "./offline";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActResult, Operation, Runner } from "../lib/act";

const gates = await import("../lib/gates");
const { act } = await import("../lib/act");
const { fingerprint } = await import("../lib/refusal");
const { Ledger } = await import("../lib/ledger");
const { attribute, attributionHeader } = await import("../../TOOLS/AgentComment");

const { acquireSlot, awaitSlot, releaseSlot, readSlots, checkOverlap, verifyRuling, actOnRuling, parkRefusal, approveRefusal, askPrincipal, answerQuestion, principalLogin, questionId } = gates;
type Source = import("../lib/gates").RulingSource;
type Comment = import("../lib/gates").IssueComment;
type OpenPr = import("../lib/gates").OpenPr;

const ENV_KEYS = ["LIFEOS_DIR", "FLEET_LEDGER", "FLEET_POLICY", "FLEET_POLICY_ASKS", "FLEET_PRINCIPAL", "FLEET_QUESTIONS"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let dir: string;
let now: number;
let ledger: InstanceType<typeof Ledger>;

beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".gates-test-"));
  now = 1_000_000;
  process.env.LIFEOS_DIR = dir;
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  process.env.FLEET_POLICY = join(dir, "policy.json");
  process.env.FLEET_POLICY_ASKS = join(dir, "asks.jsonl");
  process.env.FLEET_PRINCIPAL = join(dir, "principal.json");
  process.env.FLEET_QUESTIONS = join(dir, "questions.jsonl");
  writeFileSync(process.env.FLEET_PRINCIPAL, JSON.stringify({ githubLogin: "The-Principal" }));
  ledger = new Ledger(process.env.FLEET_LEDGER, { now: () => now });
});

afterEach(() => {
  for (const k of ENV_KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  rmSync(dir, { recursive: true, force: true });
});

// ── ──────────────────────────────────────────────────────────────────────────────────────────────────────────

test("a second unit waits for the Chrome slot instead of sharing it, and gets it on release", async () => {
  const path = join(dir, "slots.json");
  const a = acquireSlot("chrome", { owner: "unit-a", ttlMs: 60_000, path });
  if (!a.ok) throw new Error("first unit should take the slot");
  const b = acquireSlot("chrome", { owner: "unit-b", ttlMs: 60_000, path });
  expect(b).toMatchObject({ ok: false, heldBy: { owner: "unit-a", id: a.slot.id } });
  expect(readSlots(path)).toHaveLength(1);

  let clock = Date.now();
  const sleeps: number[] = [];
  const waited = await awaitSlot("chrome", {
    owner: "unit-b", ttlMs: 60_000, timeoutMs: 5_000, pollMs: 100, path, now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; if (sleeps.length === 3) releaseSlot(a.slot.id, "unit-a", path); },
  });
  expect(sleeps).toEqual([100, 100, 100]);
  expect(waited).toMatchObject({ ok: true, slot: { owner: "unit-b", name: "chrome" } });
  expect(readSlots(path).map((s) => s.owner)).toEqual(["unit-b"]);
});

test("waiting gives up naming the holder, and different slots do not block each other", async () => {
  const path = join(dir, "slots.json");
  acquireSlot("chrome", { owner: "unit-a", ttlMs: 60_000, path });
  expect(acquireSlot("test-host:mini", { owner: "unit-b", ttlMs: 60_000, path }).ok).toBe(true);
  let clock = Date.now();
  const gaveUp = await awaitSlot("chrome", { owner: "unit-c", ttlMs: 1000, timeoutMs: 300, pollMs: 100, path, now: () => clock, sleep: async (ms) => { clock += ms; } });
  expect(gaveUp).toMatchObject({ ok: false, heldBy: { owner: "unit-a" } });
});

test("no number of racing units ever holds one slot twice", () => {
  const path = join(dir, "slots.json");
  const wins = Array.from({ length: 25 }, (_, i) => acquireSlot("chrome", { owner: `unit-${i}`, ttlMs: 60_000, path })).filter((r) => r.ok);
  expect(wins).toHaveLength(1);
  expect(readSlots(path)).toHaveLength(1);
});

test("a slot never outlives its holder: dead process, expiry and release all free it", () => {
  const path = join(dir, "slots.json");
  const dead = Bun.spawnSync(["true"]).pid;
  expect(acquireSlot("chrome", { owner: "crashed", ttlMs: 60_000, pid: dead, path }).ok).toBe(true);
  expect(acquireSlot("chrome", { owner: "next", ttlMs: 60_000, pid: process.pid, path })).toMatchObject({ ok: true, slot: { owner: "next" } });

  const t0 = Date.parse("2026-12-01T00:00:00Z");
  const held = acquireSlot("test-host:mini", { owner: "slow", ttlMs: 1000, pid: null, nowMs: t0, path });
  expect(acquireSlot("test-host:mini", { owner: "early", ttlMs: 1000, pid: null, nowMs: t0 + 999, path }).ok).toBe(false);
  expect(acquireSlot("test-host:mini", { owner: "late", ttlMs: 1000, pid: null, nowMs: t0 + 1000, path })).toMatchObject({ ok: true, slot: { owner: "late" } });
  if (!held.ok) throw new Error("unreachable");
  expect(releaseSlot(held.slot.id, "slow", path)).toBe(false);
});

test("only the owner releases, and releasing twice is a no-op", () => {
  const path = join(dir, "slots.json");
  const a = acquireSlot("chrome", { owner: "unit-a", ttlMs: 60_000, path });
  if (!a.ok) throw new Error("slot");
  expect(() => releaseSlot(a.slot.id, "unit-b", path)).toThrow("held by unit-a");
  expect(readSlots(path)).toHaveLength(1);
  expect(releaseSlot(a.slot.id, "unit-a", path)).toBe(true);
  expect(releaseSlot(a.slot.id, "unit-a", path)).toBe(false);
  expect(acquireSlot("chrome", { owner: "unit-b", ttlMs: 60_000, path }).ok).toBe(true);
});

// ── ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

/** A throwaway repo on main with a.txt (20 lines) and b.txt, plus helpers to make PR heads and candidate patches. */
function scratch() {
  const root = mkdtempSync(join(dir, "repo-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@localhost");
  writeFileSync(join(root, "a.txt"), numbered(20).join("\n") + "\n");
  writeFileSync(join(root, "b.txt"), "b\n");
  writeFileSync(join(root, "x.txt"), "x\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
  const edit = (branch: string, changes: Record<string, string>) => {
    git(root, "checkout", "-q", "-b", branch, "main");
    for (const [file, text] of Object.entries(changes)) {
      const lines = readFileSync(join(root, file), "utf8").split("\n");
      const [n, value] = text.split("=");
      lines[Number(n) - 1] = value;
      writeFileSync(join(root, file), lines.join("\n"));
    }
    git(root, "commit", "-q", "-am", branch);
    const sha = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "main");
    return sha;
  };
  const pr = (number: number, branch: string, changes: Record<string, string>): OpenPr =>
    ({ number, url: `https://github.com/o/r/pull/${number}`, headRef: branch, headSha: edit(branch, changes), files: Object.keys(changes) });
  const patch = (branch: string, changes: Record<string, string>) => { edit(branch, changes); return git(root, "diff", "--binary", "main", branch) + "\n"; };
  return { root, pr, patch, git: (...a: string[]) => git(root, ...a) };
}
const reader = (prs: OpenPr[]) => async () => prs;

test("a candidate on the same lines as a Fleet PR is stacked on that PR's head, never built beside it", async () => {
  const r = scratch();
  const pr1 = r.pr(1, "fleet/one", { "a.txt": "3=pr one" });
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  const got = await checkOverlap({ files: ["a.txt"], patch }, { repoDir: r.root, base: "main", openPrs: reader([pr1]) });
  expect(got).toMatchObject({ decision: "stack", base: pr1.headSha, pr: { number: 1 } });
});

test("the same file on different lines is no conflict: merge-tree is clean, so the unit builds", async () => {
  const r = scratch();
  const pr1 = r.pr(1, "fleet/one", { "a.txt": "3=pr one" });
  const patch = r.patch("cand", { "a.txt": "18=candidate" });
  expect(await checkOverlap({ files: ["a.txt"], patch }, { repoDir: r.root, base: "main", openPrs: reader([pr1]) })).toEqual({ decision: "build", clean: [pr1] });
});

test("a candidate the open PR already carries is skipped", async () => {
  const r = scratch();
  const pr1 = r.pr(1, "fleet/one", { "a.txt": "3=same change" });
  const patch = r.patch("cand", { "a.txt": "3=same change" });
  expect(await checkOverlap({ files: ["a.txt"], patch }, { repoDir: r.root, base: "main", openPrs: reader([pr1]) })).toMatchObject({ decision: "skip", pr: { number: 1 } });
});

test("conflicts with two PRs, or with a PR that is not a Fleet branch, hold the unit until they merge", async () => {
  const r = scratch();
  const one = r.pr(1, "fleet/one", { "a.txt": "3=pr one" });
  const two = r.pr(2, "fleet/two", { "a.txt": "3=pr two" });
  const human = r.pr(3, "feature/human", { "a.txt": "4=pr human" });
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  const both = await checkOverlap({ files: ["a.txt"], patch }, { repoDir: r.root, base: "main", openPrs: reader([one, two]) });
  expect(both).toMatchObject({ decision: "hold", prs: [{ number: 1 }, { number: 2 }] });
  const patch4 = r.patch("cand4", { "a.txt": "4=candidate" });
  expect(await checkOverlap({ files: ["a.txt"], patch: patch4 }, { repoDir: r.root, base: "main", openPrs: reader([human]) })).toMatchObject({ decision: "hold", prs: [{ number: 3 }] });
});

test("a unit never stacks on a PR whose branch lacks main's newer changes to its files", async () => {
  const r = scratch();
  const pr1 = r.pr(1, "fleet/one", { "a.txt": "3=pr one", "x.txt": "1=pr x" });
  const check = (files: string[], pr = pr1, patch?: string) => checkOverlap({ files, patch }, { repoDir: r.root, base: "main", openPrs: reader([pr]) });
  r.git("merge", "-q", "--ff-only", r.pr(2, "merged-b", { "b.txt": "1=landed" }).headSha);
  expect(await check(["a.txt"])).toMatchObject({ decision: "stack", base: pr1.headSha });
  r.git("merge", "-q", "--ff-only", r.pr(3, "merged-a", { "a.txt": "18=landed" }).headSha);
  expect(await check(["x.txt"])).toMatchObject({ decision: "stack", base: pr1.headSha });
  const waits = { decision: "hold", prs: [{ number: 1 }], reason: expect.stringMatching(/a\.txt.*#1.*lacks/) };
  expect(await check(["./a.txt"])).toMatchObject(waits);
  expect(await check(["a.txt"], pr1, r.patch("cand", { "a.txt": "3=candidate" }))).toMatchObject(waits);
  r.git("checkout", "-q", "fleet/one");
  r.git("merge", "-q", "--no-edit", "main");
  const updated = { ...pr1, headSha: r.git("rev-parse", "HEAD") };
  r.git("checkout", "-q", "main");
  expect(await check(["a.txt"], updated)).toMatchObject({ decision: "stack", base: updated.headSha });
});

test("the head is read live: the same candidate builds, then stacks once the PR moves onto its lines", async () => {
  const r = scratch();
  const early = r.pr(1, "fleet/one", { "a.txt": "10=elsewhere" });
  const moved = { ...early, headSha: r.pr(9, "fleet/one-v2", { "a.txt": "3=now on its lines" }).headSha };
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  let live = early;
  const o = { repoDir: r.root, base: "main", openPrs: async () => [live] };
  expect(await checkOverlap({ files: ["a.txt"], patch }, o)).toEqual({ decision: "build", clean: [early] });
  live = moved;
  expect(await checkOverlap({ files: ["a.txt"], patch }, o)).toMatchObject({ decision: "stack", base: moved.headSha });
});

test("a PR sharing no file never conflicts; expected files alone count a shared file as a conflict", async () => {
  const r = scratch();
  const other = r.pr(1, "fleet/one", { "b.txt": "1=changed b" });
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  expect(await checkOverlap({ files: ["a.txt"], patch }, { repoDir: r.root, base: "main", openPrs: reader([other]) })).toEqual({ decision: "build", clean: [other] });
  expect(await checkOverlap({ files: ["a.txt"] }, { repoDir: r.root, base: "main", openPrs: reader([other]) })).toEqual({ decision: "build" });
  expect(await checkOverlap({ files: ["./b.txt"] }, { repoDir: r.root, base: "main", openPrs: reader([other]) })).toMatchObject({ decision: "stack", pr: { number: 1 } });
});

test("without a patch only shared non-lockfiles can conflict", async () => {
  const r = scratch();
  const pr = r.pr(1, "updates/tools", { "a.txt": "3=updated" });
  const locks = ["package-lock.json", "npm-shrinkwrap.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml"];
  const files = locks.flatMap(name => [name, `packages/tools/${name}`]);
  const update = { ...pr, files: [...files, "a.txt"] };
  const gate = { repoDir: r.root, base: "main", openPrs: reader([update]) };
  expect(await checkOverlap({ files: [...files, "b.txt"] }, gate)).toEqual({ decision: "build", clean: [update] });
  expect(await checkOverlap({ files: [...files, "./a.txt"] }, gate)).toMatchObject({ decision: "hold", prs: [{ number: 1 }] });
});

test("a lockfile conflict in a real patch still holds the build", async () => {
  const r = scratch();
  writeFileSync(join(r.root, "bun.lock"), "base\n");
  r.git("add", "bun.lock");
  r.git("commit", "-qm", "Track lockfile");
  const pr = r.pr(1, "updates/tools", { "bun.lock": "1=tools" });
  const patch = r.patch("candidate", { "bun.lock": "1=app" });
  expect(await checkOverlap({ files: ["bun.lock"], patch }, { repoDir: r.root, base: "main", openPrs: reader([pr]) }))
    .toMatchObject({ decision: "hold", prs: [{ number: 1 }] });
});

test("a retry ignores a stale PR's conflict with main but holds or stacks on its own conflict", async () => {
  const r = scratch();
  const stale = r.pr(1, "fleet/stale", { "x.txt": "1=other" });
  const same = r.pr(2, "feature/a", { "x.txt": "1=other", "a.txt": "3=changed a" });
  writeFileSync(join(r.root, "x.txt"), "main\n");
  r.git("commit", "-qam", "advance main");
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  const check = (pr: OpenPr, files = ["a.txt"]) => checkOverlap({ files, patch },
    { repoDir: r.root, base: "main", openPrs: reader([pr]) });
  expect(await check(stale)).toMatchObject({ decision: "build" });
  expect(await check(same)).toMatchObject({ decision: "hold", prs: [same] });
  expect(await check({ ...same, headRef: "fleet/a" }, ["b.txt"])).toMatchObject({ decision: "stack", base: same.headSha });
});

test("a clean shared file clears a PR that conflicts with main only outside the candidate", async () => {
  const r = scratch();
  const pr = r.pr(1, "feature/a", { "a.txt": "3=other", "x.txt": "1=other" });
  writeFileSync(join(r.root, "x.txt"), "main\n");
  r.git("commit", "-qam", "advance main");
  const patch = r.patch("cand", { "a.txt": "18=candidate" });
  expect(await checkOverlap({ files: ["a.txt"], patch }, { repoDir: r.root, base: "main", openPrs: reader([pr]) }))
    .toEqual({ decision: "build", clean: [pr] });
});

test("a patch cannot clear an expected file it did not edit", async () => {
  const r = scratch();
  const other = r.pr(2, "feature/b", { "b.txt": "1=changed b" });
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  const result = await checkOverlap({ files: ["a.txt", "b.txt"], patch },
    { repoDir: r.root, base: "main", openPrs: reader([other]) });
  expect(result).toMatchObject({ decision: "hold", prs: [other] });
});

test("fetch a missing pull ref and merge against the listed commit only", async () => {
  const r = scratch();
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  const remote = join(dir, "remote");
  r.git("clone", "-q", r.root, remote);
  const git = (...args: string[]) => r.git("-C", remote, ...args);
  writeFileSync(join(remote, "a.txt"), readFileSync(join(remote, "a.txt"), "utf8").replace("line 3", "remote change"));
  git("-c", "user.name=Fleet", "-c", "user.email=fleet@google.com", "commit", "-qam", "Remote edit");
  const headSha = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/9/head", headSha);
  r.git("remote", "add", "origin", remote);
  const pr = { number: 9, url: "https://github.com/example/shop/pull/9", headRef: "feature/cart", headSha, files: ["a.txt"] };
  const runner: Runner = async (_file, args, cwd) => {
    expect(cwd).toBe(r.root);
    return r.git(...args);
  };
  const options = { repoDir: r.root, base: "main", openPrs: reader([pr]), runner };
  const candidate = { files: ["a.txt"], patch };
  expect(await checkOverlap(candidate, options)).toMatchObject({ decision: "hold", reason: expect.stringContaining("same lines") });
  expect(r.git("rev-parse", "FETCH_HEAD")).toBe(headSha);
  pr.headSha = "f".repeat(40);
  expect(await checkOverlap(candidate, options)).toMatchObject({ decision: "hold", reason: expect.stringContaining("not in this clone") });
});

test("a PR head this clone lacks cannot be checked, so the unit is held; an unappliable patch is an error", async () => {
  const r = scratch();
  const ghost: OpenPr = { number: 5, url: "https://github.com/o/r/pull/5", headRef: "fleet/ghost", headSha: "f".repeat(40), files: ["a.txt"] };
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  expect(await checkOverlap({ files: ["a.txt"], patch }, { repoDir: r.root, base: "main", openPrs: reader([ghost]) })).toMatchObject({ decision: "hold", prs: [{ number: 5 }] });
  await expect(checkOverlap({ files: ["a.txt"], patch: "not a patch\n" }, { repoDir: r.root, base: "main", openPrs: reader([]) })).rejects.toThrow("does not apply");
});

test("checking leaves the repo's branches, working tree and index alone", async () => {
  const r = scratch();
  const pr1 = r.pr(1, "fleet/one", { "a.txt": "3=pr one" });
  const patch = r.patch("cand", { "a.txt": "3=candidate" });
  const before = [r.git("branch", "--list"), r.git("status", "--porcelain"), r.git("rev-parse", "HEAD")];
  await checkOverlap({ files: ["a.txt"], patch }, { repoDir: r.root, base: "main", openPrs: reader([pr1]) });
  expect([r.git("branch", "--list"), r.git("status", "--porcelain"), r.git("rev-parse", "HEAD")]).toEqual(before);
});

// ── ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const said = "Merge it, but only after CI is green.";
const principalComment: Source = { kind: "issue-comment", author: "the-principal", text: `Okay.\n\nMerge   it, but only\nafter CI is green.\n`, url: "https://github.com/o/r/issues/5#c1" };

test("a ruling found verbatim in the principal's issue comment, transcript line or ISA is verified, whitespace aside", () => {
  expect(verifyRuling(said, [principalComment])).toEqual({ verified: true, source: "issue-comment", where: principalComment.kind === "issue-comment" ? principalComment.url : undefined });
  expect(verifyRuling(said, [{ kind: "transcript", role: "user", text: `${said} Thanks` }])).toMatchObject({ verified: true, source: "transcript" });
  expect(verifyRuling(said, [{ kind: "isa", text: `- ruling: "${said}"`, path: "ISA.md" }])).toEqual({ verified: true, source: "isa", where: "ISA.md" });
});

test("words on both sides of a quoted line are not one ruling, and a reply under a quote still is", () => {
  const from = (text: string): Source[] => [{ kind: "transcript", role: "user", text }, { ...principalComment, text } as Source];
  for (const source of from("Yes\n> should I wait?\nmerge shop#12")) {
    expect(verifyRuling("Yes merge shop#12", [source])).toMatchObject({ verified: false });
    expect(verifyRuling("merge shop#12", [source])).toMatchObject({ verified: true });
  }
  for (const source of from("> may I merge?\n\nYes merge shop#12\n> thanks")) expect(verifyRuling("Yes merge shop#12", [source])).toMatchObject({ verified: true });
});

test("a summarized or relayed ruling is not verified", () => {
  const sources: Source[] = [
    principalComment,
    { kind: "issue-comment", author: "some-bot", text: said },
    { kind: "transcript", role: "assistant", text: said },
  ];
  expect(verifyRuling("The principal said to merge once CI passes.", sources)).toMatchObject({ verified: false });
  expect(verifyRuling("merge it, but only after ci is green.", sources)).toMatchObject({ verified: false });
  expect(verifyRuling(said, sources.slice(1))).toMatchObject({ verified: false, reason: expect.stringContaining("principal's own words") });
  expect(verifyRuling("   ", sources)).toMatchObject({ verified: false });
});

test("the principal's login comes from config; with none configured no issue comment counts", () => {
  expect(principalLogin()).toBe("The-Principal");
  writeFileSync(process.env.FLEET_PRINCIPAL!, "{}");
  expect(() => verifyRuling(said, [principalComment])).toThrow("githubLogin");
  expect(verifyRuling(said, [{ kind: "isa", text: said }])).toMatchObject({ verified: true });
});

test("an action cites a ruling and runs only when it verifies; otherwise it is held and nothing runs", async () => {
  const ran: string[] = [];
  const held = await actOnRuling("Merge it now.", [principalComment], async () => { ran.push("merged"); });
  expect(held).toEqual({ acted: false, held: true, reason: expect.stringContaining("no verbatim source") });
  expect(ran).toEqual([]);
  const acted = await actOnRuling(said, [principalComment], async (v) => { ran.push(v.source); return 7; });
  expect(acted).toEqual({ acted: true, result: 7 });
  expect(ran).toEqual(["issue-comment"]);
});

// ── ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const repo = "fleet/tools";
const prUrl = `https://github.com/${repo}/pull/31`;
const head = "a".repeat(40);
const merge: Operation = { action: "merge", prUrl };
const KEY = "fleet/tools#1";
const OTHER = "fleet/tools#2";

function policyAuto() {
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ default: { push: "auto", merge: "auto", "open-pr": "auto", "answer-review": "auto", comment: "auto" }, repos: {} }));
}
function fakeRunner() {
  const calls: string[][] = [];
  const runner: Runner = async (file, args) => {
    calls.push([file, ...args]);
    if (args.at(-1) === ".head.sha") return head;
    if (args.at(-1) === ".base.ref, (.stack.base.ref // empty)") return "main\n";
    if (args.at(-1) === ".data.repository.mergeQueue.id // empty") return "";
    if (args.at(-1) === ".base.repo.default_branch") return "main\n";
    if (args[3] === `repos/${repo}/rulesets`) return "[[]]";
    if (args.at(-1) === ".mergeable_state") return "clean";
    if (args.includes("PUT")) return "true";
    return "https://github.com/fleet/tools/issues/5#issuecomment-1\n";
  };
  // GraphQL reads carry -f too; a write is a PUT, a mutation or a field sent to a REST endpoint.
  const read = (c: string[]) => c.some((a) => a.startsWith("query=query"));
  return { runner, calls, writes: () => calls.filter((c) => c.includes("PUT") || (c.includes("-f") && !read(c))) };
}
async function triaged(...keys: string[]) { for (const k of keys) await ledger.triage(k, "take"); }

test("a refusal parks the unit by action fingerprint and no other worker or session performs the action", async () => {
  policyAuto();
  await triaged(KEY, OTHER);
  const fp = await parkRefusal(ledger, KEY, merge, { source: "classifier", reason: "merge to main is not authorised" });
  expect(fp).toBe(fingerprint({ action: "merge", prUrl: prUrl + "/" }));

  const unit = await ledger.get(KEY);
  expect(unit?.parked).toEqual([{ kind: "refusal", ref: fp, reason: "classifier: merge to main is not authorised", at: now }]);
  expect(unit?.refusals?.[fp]).toMatchObject({ action: "merge" });
  expect((await ledger.due()).map((u) => u.key)).toEqual([OTHER]);

  const fake = fakeRunner();
  const again = await act(merge, fake.runner);
  expect(again).toMatchObject({ allow: false, reason: "refused", fingerprint: fp, key: KEY, why: expect.stringContaining("classifier") });
  expect(fake.calls).toEqual([]);
  // The same action reached through another worker's call, or with forged extras, is the same fingerprint.
  expect(await act({ ...merge, prUrl: prUrl.toUpperCase().replace("HTTPS", "https") }, fake.runner)).toMatchObject({ reason: "refused" });
  expect(fake.calls).toEqual([]);
  // A different action is untouched.
  expect(await act({ action: "merge", prUrl: `https://github.com/${repo}/pull/32` }, fake.runner)).toMatchObject({ allow: true });
});

test("a parked unit cannot be dispatched, and a refusal of the action holds for every unit until the principal's verified yes", async () => {
  policyAuto();
  await triaged(KEY, OTHER);
  const fp = await parkRefusal(ledger, KEY, merge, { source: "permission", reason: "denied" });
  now += 10;
  await parkRefusal(ledger, OTHER, merge, { source: "classifier", reason: "denied again" });
  await expect(ledger.dispatch(KEY, { runId: "r1", host: "h", leaseMs: 1000 })).rejects.toThrow("parked for the principal");

  const sources: Source[] = [{ kind: "issue-comment", author: "The-Principal", text: "Yes, merge tools#31 now.", url: "u" }];
  const fake = fakeRunner();
  for (const bad of ["Yes, merge #31 tomorrow.", "Merge #31 please", "The principal said yes"]) {
    expect(await approveRefusal(ledger, fp, bad, sources)).toMatchObject({ approved: false });
  }
  expect(await approveRefusal(ledger, fp, "yes to #31", [{ kind: "issue-comment", author: "someone-else", text: "yes to #31" }])).toMatchObject({ approved: false });
  expect(await act(merge, fake.runner)).toMatchObject({ reason: "refused" });
  expect(fake.writes()).toEqual([]);

  now += 10;
  expect(await approveRefusal(ledger, fp, "Yes,  merge tools#31\nnow.", sources)).toEqual({ approved: true, keys: [KEY, OTHER] });
  expect((await ledger.get(KEY))?.parked).toBeUndefined();
  expect((await ledger.get(OTHER))?.parked).toBeUndefined();
  expect((await ledger.get(KEY))?.refusals?.[fp]?.permit).toMatchObject({ quote: "Yes, merge tools#31 now.", source: "issue-comment" });
  expect(await act(merge, fake.runner)).toMatchObject({ allow: true });
  expect(fake.writes()).toHaveLength(1);

  now += 10;
  await parkRefusal(ledger, KEY, merge, { source: "classifier", reason: "refused afresh" });
  expect(await act(merge, fake.runner)).toMatchObject({ reason: "refused" });
});

test("an earlier permit cannot lift another unit's fresh refusal in the same clock tick", async () => {
  policyAuto();
  await triaged(KEY, OTHER);
  const fp = await parkRefusal(ledger, KEY, merge, { source: "permission", reason: "approval required" });
  const yes = "Yes, merge tools#31.";
  expect(await approveRefusal(ledger, fp, yes, [{ kind: "isa", text: yes }])).toMatchObject({ approved: true });
  await parkRefusal(ledger, OTHER, merge, { source: "classifier", reason: "blocked again" });
  const fake = fakeRunner();
  expect(await act(merge, fake.runner)).toMatchObject({ reason: "refused", key: OTHER });
  expect(fake.calls).toEqual([]);
});

test("lifting a refusal still passes policy: an ask-mode merge keeps waiting for the TTY decision", async () => {
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ default: { merge: "ask" }, repos: {} }));
  await triaged(KEY);
  const fp = await parkRefusal(ledger, KEY, merge, { source: "permission", reason: "denied" });
  expect(await approveRefusal(ledger, fp, "Yes, merge tools#31.", [{ kind: "isa", text: "Yes, merge tools#31." }])).toMatchObject({ approved: true });
  const result = await act(merge, fakeRunner().runner);
  expect(result).toMatchObject({ allow: false, reason: "ask" });
});

test("refusing an unknown unit, or permitting a refusal that was never made, is an error and records nothing", async () => {
  await expect(parkRefusal(ledger, KEY, merge, { source: "classifier", reason: "x" })).rejects.toThrow("No triage");
  await triaged(KEY);
  await expect(ledger.permit(KEY, { kind: "permit", ref: "nope", quote: "q", source: "isa" })).rejects.toThrow("verified approval");
  expect(await approveRefusal(ledger, "nope", "q", [{ kind: "isa", text: "q" }])).toEqual({ approved: false, reason: "no refusal of that action is waiting" });
  expect(await ledger.refusal(fingerprint(merge))).toBeNull();
});

test("the refusal check reads a missing ledger without creating it", async () => {
  policyAuto();
  const fake = fakeRunner();
  expect(await act(merge, fake.runner)).toMatchObject({ allow: true });
  expect(existsSync(process.env.FLEET_LEDGER!)).toBe(false);
});

// ── ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const issueUrl = "https://github.com/fleet/tools/issues/5";
const question = "Should the parser accept a trailing comma?";

function world(o: { allow?: boolean; memory?: { quote: string; answer: string } | null; advice?: string | null } = {}) {
  const comments: Comment[] = [{ author: "reporter", body: "Parser rejects `[1,]`.", url: `${issueUrl}#c0` }];
  const posts: Operation[] = [];
  const seen = { advice: 0, memory: 0, parkedAtPost: [] as boolean[] };
  const deps = {
    ledger, issueUrl, principal: "The-Principal",
    readComments: async () => [...comments],
    readSources: async (): Promise<Source[]> => transcript,
    searchMemory: async () => { seen.memory++; return o.memory ?? null; },
    advise: async () => { seen.advice++; return o.advice ?? null; },
    post: async (op: Operation): Promise<ActResult> => {
      posts.push(op);
      seen.parkedAtPost.push(Boolean((await ledger.get(KEY))?.parked?.length));
      if (o.allow === false) return { allow: false, reason: "off" };
      if (op.action !== "comment") throw new Error("only comments go through the poster");
      comments.push({ author: "fleet-bot", body: op.body, url: `${issueUrl}#c${comments.length}` });
      return { allow: true };
    },
  };
  const transcript: Source[] = [];
  return { comments, posts, seen, deps, transcript };
}
const principalSays = (w: ReturnType<typeof world>, body: string) => w.comments.push({ author: "the-principal", body, url: `${issueUrl}#c${w.comments.length}` });
const questionLines = () => (existsSync(process.env.FLEET_QUESTIONS!) ? readFileSync(process.env.FLEET_QUESTIONS!, "utf8").trim().split("\n") : []);

test("an open question posts once as Needs-user with one questions-file line, parks that unit and no other", async () => {
  await triaged(KEY, OTHER);
  const w = world();
  const first = await askPrincipal(KEY, question, {}, w.deps);
  expect(first).toMatchObject({ status: "parked", posted: true });
  const again = await askPrincipal(KEY, `  ${question.toLowerCase()} `, {}, w.deps);
  expect(again).toMatchObject({ status: "parked", posted: true });

  expect(w.posts).toHaveLength(1);
  expect(w.posts[0]).toMatchObject({ action: "comment", issueUrl, body: expect.stringContaining("**Needs-user:**") });
  expect(questionLines()).toHaveLength(1);
  expect(JSON.parse(questionLines()[0])).toMatchObject({ key: KEY, question, issue: issueUrl });
  expect((await ledger.get(KEY))?.parked).toMatchObject([{ kind: "question" }]);
  // The unit parks before the comment goes out, and every other unit stays due.
  expect(w.seen.parkedAtPost).toEqual([true]);
  expect((await ledger.due()).map((u) => u.key)).toEqual([OTHER]);
  await ledger.dispatch(OTHER, { runId: "r1", host: "h", files: ["x.ts"], leaseMs: 1000 });
  expect((await ledger.get(OTHER))?.state).toBe("dispatched");
});

test("the principal's reply on the issue resumes the unit, with the answer on record", async () => {
  await triaged(KEY);
  const w = world();
  await askPrincipal(KEY, question, {}, w.deps);
  expect(await answerQuestion(KEY, question, {}, w.deps)).toEqual({ status: "waiting" });
  principalSays(w, `> **Needs-user:** ${question}\n\nYes, allow it,\nbut warn.`);
  expect(await answerQuestion(KEY, question, {}, w.deps)).toEqual({ status: "resumed", quote: "Yes, allow it, but warn." });
  const unit = await ledger.get(KEY);
  expect(unit?.parked).toBeUndefined();
  expect(Object.values(unit?.answers ?? {})).toMatchObject([{ quote: "Yes, allow it, but warn.", source: "issue-comment" }]);
  expect(w.posts).toHaveLength(1);
  expect((await ledger.due()).map((u) => u.key)).toEqual([KEY]);
  // A repeat ask of a ruling already on record is answered from the record: no new comment, no new line.
  expect(await askPrincipal(KEY, question, {}, w.deps)).toEqual({ status: "answered", via: "ledger", answer: "Yes, allow it, but warn." });
  expect(w.posts).toHaveLength(1);
  expect(questionLines()).toHaveLength(1);
});

test("a reply with quoted text in the middle is asked again once, and a clean one after it counts", async () => {
  await triaged(KEY);
  const w = world();
  await askPrincipal(KEY, question, {}, w.deps);
  const ref = questionId(question);
  principalSays(w, `answer ${ref}: Yes, allow it\n> with a warning?\nand log it.`);
  for (let i = 0; i < 2; i++) expect((await answerQuestion(KEY, question, {}, w.deps)).status).not.toBe("resumed");
  expect(w.posts).toHaveLength(2);
  expect(JSON.stringify(w.posts[1])).toContain("quoted text in the middle");
  principalSays(w, `answer ${ref}: Yes, allow it and log it.`);
  expect(await answerQuestion(KEY, question, {}, w.deps)).toEqual({ status: "resumed", quote: "Yes, allow it and log it." });
});

test("an agent comment under the principal's login cannot supply or stand in for a ruling", async () => {
  await triaged(KEY);
  const w = world(), quote = "Allow trailing commas.";
  await askPrincipal(KEY, question, {}, w.deps);
  principalSays(w, attribute(`answer ${questionId(question)}: ${quote}`, attributionHeader("Agent", "Principal")));
  expect(await answerQuestion(KEY, question, {}, w.deps)).toEqual({ status: "waiting" });
  expect(await answerQuestion(KEY, question, { quote }, w.deps)).toMatchObject({ status: "held" });
  w.transcript.push({ kind: "transcript", role: "user", text: quote });
  expect(await answerQuestion(KEY, question, { quote }, w.deps)).toEqual({ status: "resumed", quote });
  expect(w.posts[1]).toMatchObject({ body: expect.stringContaining(`> ${quote}`) });
});

test("an answer given outside the issue is quoted verbatim on the issue before the unit resumes", async () => {
  await triaged(KEY);
  const w = world();
  await askPrincipal(KEY, question, {}, w.deps);
  w.transcript.push({ kind: "transcript", role: "user", text: "ok so: no trailing commas, ever. thanks" });
  const done = await answerQuestion(KEY, question, { quote: "no trailing commas, ever." }, w.deps);
  expect(done).toEqual({ status: "resumed", quote: "no trailing commas, ever." });
  expect(w.posts).toHaveLength(2);
  expect(w.posts[1]).toMatchObject({ action: "comment", body: expect.stringContaining("> no trailing commas, ever.") });
  expect(w.seen.parkedAtPost).toEqual([true, true]);
  expect((await ledger.get(KEY))?.parked).toBeUndefined();
});

test("a reply that repeats the question before answering is read by its answer", async () => {
  const retryOptions = ["retry the build", "skip the issue", "ask the principal"];
  let n = 0;
  const reads = async (text: string, option: string) => {
    const key = `o/r#${900 + n++}`;
    await triaged(key);
    const w = world(), asked = `2 builds failed. How should Fleet proceed? ${retryOptions.map((o, i) => `${"abc"[i]}) ${o}`).join(" ")}`;
    await askPrincipal(key, asked, { judgment: true, options: retryOptions }, w.deps);
    w.transcript.push({ kind: "transcript", role: "user", text });
    return (await answerQuestion(key, asked, { quote: text, option }, w.deps)).status;
  };
  expect(await reads("q: Retry #12, #13 and #14 on the other lane? A: yes", "a")).toBe("resumed");
  expect(await reads("Question: retry it? Answer: option b", "b")).toBe("resumed");
  expect(await reads("q: Retry it? A: option b", "a")).toBe("held");
  expect(await reads("q: Retry it? A: yes q: Skip it? A: no", "a")).toBe("held");
  expect(await reads("q: Retry it?", "a")).toBe("held");
  expect(await reads("Q: Retry #1? No. Q: Retry #2? A: yes", "a")).toBe("held");
  expect(await reads("Q: Retry #1\nA: no\nQ: Retry #2?\nA: yes", "a")).toBe("held");
  expect(await reads("q: Retry it? A: Retry the build.", "a")).toBe("resumed");
  for (const other of ["go with B.", "skip the issue. It's stale.", "B or C", "yes, but skip it", "skip the issue?", "yes.\nSkip #13? A: no"])
    for (const option of ["a", "b"]) expect(await reads(`q: Retry it? A: ${other}`, option)).toBe("held");
});

test("a paraphrased or unquotable answer never resumes the unit", async () => {
  await triaged(KEY);
  const w = world();
  await askPrincipal(KEY, question, {}, w.deps);
  w.transcript.push({ kind: "transcript", role: "user", text: "no trailing commas, ever." });
  expect(await answerQuestion(KEY, question, { quote: "The principal does not want trailing commas." }, w.deps)).toMatchObject({ status: "held" });
  expect(w.posts).toHaveLength(1);
  expect((await ledger.get(KEY))?.parked).toHaveLength(1);

  const blocked = world({ allow: false });
  blocked.transcript.push({ kind: "transcript", role: "user", text: "no trailing commas, ever." });
  expect(await answerQuestion(KEY, question, { quote: "no trailing commas, ever." }, blocked.deps)).toEqual({ status: "held", reason: "the answer could not be quoted on the issue" });
  expect((await ledger.get(KEY))?.parked).toHaveLength(1);
  await expect(ledger.resume(KEY, { kind: "answer", ref: (await ledger.get(KEY))!.parked![0].ref, quote: "no trailing commas, ever.", source: "transcript" })).rejects.toThrow("verified answer");
});

test("memory, then the advisor for a judgment call, answer before anything is posted or parked", async () => {
  await triaged(KEY);
  const w = world({ memory: { quote: "Trailing commas are fine.", answer: "allow" } });
  w.transcript.push({ kind: "transcript", role: "user", text: "Trailing commas are fine." });
  expect(await askPrincipal(KEY, question, {}, w.deps)).toEqual({ status: "answered", via: "memory", answer: "Trailing commas are fine." });
  expect(w.posts).toEqual([]);
  expect((await ledger.get(KEY))?.parked).toBeUndefined();

  const hearsay = world({ memory: { quote: "He likes trailing commas.", answer: "allow" }, advice: "allow" });
  expect(await askPrincipal(KEY, question, {}, hearsay.deps)).toMatchObject({ status: "parked", posted: true });
  expect(hearsay.seen.advice).toBe(0);

  await ledger.triage(OTHER, "take");
  const judged = world({ advice: "prefer allow" });
  expect(await askPrincipal(OTHER, question, { judgment: true }, judged.deps)).toEqual({ status: "answered", via: "advisor-text", answer: "prefer allow" });
  expect(judged.posts).toEqual([]);
  expect(judged.seen.memory).toBe(1);
});

test("the comment goes through act.ts, so policy gates it: off posts nothing, auto posts once", async () => {
  await triaged(KEY);
  const fake = fakeRunner();
  const w = world();
  const deps = { ...w.deps, post: (op: Operation) => act(op, fake.runner) };
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ default: { comment: "off" }, repos: {} }));
  expect(await askPrincipal(KEY, question, {}, deps)).toMatchObject({ status: "parked", posted: false });
  expect(fake.calls).toEqual([]);
  // With the comment off the principal still has the question: its line is in the questions file.
  expect(questionLines()).toHaveLength(1);
  expect((await ledger.get(KEY))?.parked).toHaveLength(1);

  policyAuto();
  expect(await askPrincipal(KEY, question, {}, deps)).toMatchObject({ status: "parked", posted: true });
  const post = fake.calls.find((c) => c.some((a) => a.includes("issues/5/comments")));
  expect(post).toEqual(["gh", "api", "--hostname", "github.com", "repos/fleet/tools/issues/5/comments", "-f", expect.stringContaining("**Needs-user:** Should the parser"), "--jq", ".html_url"]);
  expect(questionLines()).toHaveLength(1);
});


const fromPrincipal = (text: string): Source[] => [{ kind: "issue-comment", author: "The-Principal", text, url: `${issueUrl}#c9` }];

test("the principal's no, or a yes to some other action, never lifts a refusal", async () => {
  policyAuto();
  await triaged(KEY);
  const fp = await parkRefusal(ledger, KEY, merge, { source: "permission", reason: "denied" });
  for (const quote of ["No, never merge #31.", "Don't merge #31 yet.", "Yes, merge #32.", "Yes, push it.", "ok"]) {
    expect(await approveRefusal(ledger, fp, quote, fromPrincipal(quote))).toMatchObject({ approved: false, reason: expect.stringContaining("not an approval") });
  }
  expect((await ledger.get(KEY))?.parked).toHaveLength(1);
  expect(await act(merge, fakeRunner().runner)).toMatchObject({ reason: "refused" });
});

test("words the principal quotes from someone else are not their ruling", async () => {
  policyAuto();
  await triaged(KEY);
  const fp = await parkRefusal(ledger, KEY, merge, { source: "classifier", reason: "denied" });
  const bot = "Merge #31 now.";
  for (const text of [`> ${bot}\n\nAbsolutely not.`, `The bot says "${bot}" and I disagree.`, `The bot says \u201c${bot}\u201d and I disagree.`]) {
    expect(verifyRuling(bot, fromPrincipal(text))).toMatchObject({ verified: false });
    expect(await approveRefusal(ledger, fp, bot, fromPrincipal(text))).toMatchObject({ approved: false });
  }
  expect(await act(merge, fakeRunner().runner)).toMatchObject({ reason: "refused" });
  // A sentence of the principal's own that carries a quoted word is still theirs.
  expect(verifyRuling('Rename it to "parse" and merge #31.', fromPrincipal('Ok. Rename it to "parse" and merge #31.'))).toMatchObject({ verified: true });
});

test("the ledger takes a permit or a resume only as a verified token, never a caller's quote", async () => {
  await triaged(KEY);
  const fp = await parkRefusal(ledger, KEY, merge, { source: "permission", reason: "denied" });
  await ledger.ask(KEY, "q1", "a question");
  await expect(ledger.permit(KEY, { kind: "permit", ref: fp, quote: "Yes, merge #31.", source: "issue-comment" })).rejects.toThrow("verified approval");
  await expect(ledger.resume(KEY, { kind: "answer", ref: "q1", quote: "yes", source: "issue-comment" })).rejects.toThrow("verified answer");
  expect((await ledger.get(KEY))?.parked).toHaveLength(2);
});

test("a refused comment on an issue is refused on its PR URL too: one thread, one fingerprint", async () => {
  policyAuto();
  await triaged(KEY);
  const onIssue: Operation = { action: "comment", issueUrl: "https://github.com/fleet/tools/issues/31", body: "Merging now." };
  await parkRefusal(ledger, KEY, onIssue, { source: "classifier", reason: "no" });
  const fake = fakeRunner();
  expect(await act({ ...onIssue, issueUrl: "https://github.com/fleet/tools/pull/31" }, fake.runner)).toMatchObject({ reason: "refused" });
  expect(fake.calls).toEqual([]);
});

test("only a reply to the question resumes it; the principal's next unrelated comment does not", async () => {
  await triaged(KEY);
  const w = world();
  await askPrincipal(KEY, question, {}, w.deps);
  principalSays(w, "The staging login is fixed.");
  expect(await answerQuestion(KEY, question, {}, w.deps)).toEqual({ status: "waiting" });
  expect(await askPrincipal(KEY, question, {}, w.deps)).toMatchObject({ status: "parked" });
  expect((await ledger.get(KEY))?.parked).toHaveLength(1);
  principalSays(w, `answer ${questionId(question)}: no, reject them`);
  expect(await answerQuestion(KEY, question, {}, w.deps)).toEqual({ status: "resumed", quote: "no, reject them" });
  expect((await ledger.get(KEY))?.parked).toBeUndefined();
});

test("a tagged prior ruling answers a new question even if its original marker is gone", async () => {
  await triaged(KEY);
  const w = world({ advice: "allow" });
  principalSays(w, "answer " + questionId(question) + ": reject trailing commas");
  expect(await askPrincipal(KEY, question, { judgment: true }, w.deps)).toEqual({ status: "resumed", quote: "reject trailing commas" });
  expect(w.posts).toEqual([]);
  expect(w.seen.advice).toBe(0);
  expect(questionLines()).toEqual([]);
});

test("escalation comments omit hosts and output, and the full local question still accepts a quoted reply", async () => {
  await triaged(KEY, OTHER);
  const reason = `quality run quality-42 on box-17 lost after retry: google.com ${"diagnostic ".repeat(300)}end`;
  const options = ["retry the build", "skip the issue"];
  const w = world();
  const { ref } = await gates.askEscalation(KEY, reason, options, w.deps);
  const local = JSON.parse(questionLines()[0]!);
  expect(local.question).toContain(reason);
  expect(local.ref).toBe(ref);
  const visible = w.comments.at(-1)!.body;
  expect(visible).toContain("Quality checks could not finish");
  expect(visible).toContain("a) retry the build");
  expect(visible).not.toMatch(/box-17|google\.com|diagnostic/);
  expect(visible.length).toBeLessThan(400);
  const quote = visible.split("\n\n")[0]!.split("\n").map(line => "> " + line).join("\n");
  principalSays(w, quote + "\n\nskip the issue");
  expect(await askPrincipal(KEY, local.question, {}, w.deps)).toEqual({ status: "resumed", quote: "skip the issue" });

  const advisor = world({ advice: "retry the build\nFailure on box-17" });
  expect((await gates.askEscalation(OTHER, reason, options, advisor.deps)).choice).toBe(options[0]);
  const body = advisor.comments.at(-1)!.body;
  expect(body).toContain("**Advisor's call**");
  expect(body).not.toMatch(/box-17|google\.com|diagnostic/);
  expect(body.length).toBeLessThan(400);
});

test("worker questions about action terminology can reach the advisor and reuse one lock per unit", async () => {
  await triaged(KEY);
  const w = world({ advice: "use the shorter label" });
  for (const text of ["Which label fits a merge conflict?", "Should the push notification mention deploy status?",
    "Which permission error should the parser return?", "Should we merge duplicate cart rows?"]) {
    expect(await askPrincipal(KEY, text, { judgment: true }, w.deps)).toMatchObject({ status: "answered", via: "advisor-text" });
  }
  expect(w.seen.advice).toBe(4);
  expect(readdirSync(dir).filter(name => name.startsWith("questions.jsonl.") && name.endsWith(".lock"))).toHaveLength(1);
});

for (const action of ["merge the PR", "push to main", "deploy to production", "make the repo public", "grant permission", "publish the package"]) {
  test(`a request to ${action} stays with the principal`, async () => {
    await triaged(KEY);
    const w = world({ advice: "yes" });
    expect(await askPrincipal(KEY, `Is it safe to ${action}?`, { judgment: true }, w.deps)).toMatchObject({ status: "parked" });
    expect(w.seen.advice).toBe(0);
  });
}

test("one advisor command in progress does not block another unit's question", async () => {
  await triaged(KEY, OTHER);
  const first = world(), second = world();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const pending = askPrincipal(KEY, question, { judgment: true }, { ...first.deps, advise: async () => {
    entered.resolve();
    await release.promise;
    return null;
  } });
  await entered.promise;
  try {
    expect(await askPrincipal(OTHER, question, {}, second.deps)).toMatchObject({ status: "parked" });
  } finally {
    release.resolve();
    await pending;
  }
  expect(questionLines()).toHaveLength(2);
});

test("a recorded classifier refusal bypasses both memory and the advisor", async () => {
  await triaged(KEY);
  await parkRefusal(ledger, KEY, merge, { source: "classifier", reason: "approval required" });
  const w = world({ advice: "approve" });
  expect(await askPrincipal(KEY, question, { judgment: true }, w.deps)).toMatchObject({ status: "held" });
  expect(w.seen).toMatchObject({ memory: 0, advice: 0 });
  expect(w.posts).toEqual([]);
  expect((await ledger.get(KEY))?.parked).toMatchObject([{ kind: "refusal" }]);
});

test("two callers asking at once post the question once", async () => {
  await triaged(KEY);
  const w = world();
  const slow = { ...w.deps, readComments: async () => { const seen = await w.deps.readComments(); await Bun.sleep(10); return seen; } };
  const results = await Promise.all([askPrincipal(KEY, question, {}, slow), askPrincipal(KEY, question, {}, slow)]);
  expect(results.map((r) => r.status)).toEqual(["parked", "parked"]);
  expect(w.posts).toHaveLength(1);
  expect(questionLines()).toHaveLength(1);
});

test("a question posted by a caller that then died still has its questions-file line, written once", async () => {
  await triaged(KEY);
  const w = world();
  const dying = { ...w.deps, post: async (op: Operation) => { await w.deps.post(op); throw new Error("coordinator died"); } };
  await expect(askPrincipal(KEY, question, {}, dying)).rejects.toThrow("died");
  expect(await askPrincipal(KEY, question, {}, w.deps)).toMatchObject({ status: "parked", posted: true });
  expect(w.posts).toHaveLength(1);
  expect(questionLines()).toHaveLength(1);
});

test("an answer on record survives re-triage, so the question is never asked again", async () => {
  await triaged(KEY);
  const w = world();
  await askPrincipal(KEY, question, {}, w.deps);
  principalSays(w, `answer ${questionId(question)}: allow them`);
  expect(await answerQuestion(KEY, question, {}, w.deps)).toMatchObject({ status: "resumed" });
  await ledger.triage(KEY, "take");
  w.comments.splice(1);
  expect(await askPrincipal(KEY, question, {}, w.deps)).toEqual({ status: "answered", via: "ledger", answer: "allow them" });
  expect(w.posts).toHaveLength(1);
});


test("a no in the sentence around the quoted words keeps the refusal, and the yes must name the repo as well as the PR", async () => {
  policyAuto();
  await triaged(KEY);
  const fp = await parkRefusal(ledger, KEY, merge, { source: "permission", reason: "denied" });
  const { approvalGap } = await import("../lib/ruling");
  expect(approvalGap("merge #31", { action: "merge", target: "#31" }, "Do not merge #31 until the release is cut.")).toBe("the quote says no");
  expect((await ledger.get(KEY))?.refusals?.[fp]).toMatchObject({ action: "merge", target: "#31", repo: "fleet/tools" });
  for (const [quote, text] of [
    ["merge tools#31", "Do not merge tools#31 until the release is cut."],
    ["Yes, merge tools#31", "Yes, merge tools#31, but not today."],
    ["merge #31", "Yes, merge #31."],
    ["merge other#31", "Yes, merge other#31."],
  ]) {
    expect(await approveRefusal(ledger, fp, quote!, fromPrincipal(text!))).toMatchObject({ approved: false, reason: expect.stringContaining("not an approval") });
  }
  expect(await act(merge, fakeRunner().runner)).toMatchObject({ reason: "refused" });
  expect(await approveRefusal(ledger, fp, "merge fleet/tools#31", fromPrincipal("CI is green. Yes, merge fleet/tools#31 now."))).toEqual({ approved: true, keys: [KEY] });
  expect(await act(merge, fakeRunner().runner)).toMatchObject({ allow: true });
});

test("an off-limits release is minted only from the principal's affirmative ruling for exactly this unit", async () => {
  const key = "fleet/tools#2";
  await triaged(key);
  const release = { change: "https://github.com/fleet/tools/pull/9@" + "a".repeat(40), files: ["auth/key.ts"] };
  const words = `allow off-limits auth/key.ts for ${key}`;
  const ask = `${key} is held because its change touches off-limits paths: auth/key.ts.`;
  await ledger.ask(key, questionId(ask), ask, undefined, release);
  for (const said of [`Do not allow off-limits auth/key.ts for ${key}`, `Don't. ${words}`, `${words} once the audit says yes, not before`,
    `Should we \`${words}\`?`, `Would ${words} be safe here?`, `${words}0`, `dis${words}`]) {
    const w = world();
    principalSays(w, said);
    expect(await answerQuestion(key, ask, { quote: words }, w.deps), said).toMatchObject({ status: "held" });
  }
  // A ruling for another unit is not one for this unit, even when the text contains this unit's key as a prefix.
  const other = world();
  principalSays(other, `allow off-limits auth/key.ts for ${key}0`);
  expect(await answerQuestion(key, ask, { quote: `allow off-limits auth/key.ts for ${key}0` }, other.deps)).toMatchObject({ status: "held" });
  // An answer minted by the plain answer path cannot resume a release question.
  const { answerFor } = await import("../lib/ruling");
  const plain = answerFor(questionId(ask), words, fromPrincipal(words));
  if (!plain.ok) throw new Error(plain.reason);
  await expect(ledger.resume(key, plain.ruling)).rejects.toThrow("affirmative ruling");
  expect((await ledger.get(key))?.parked).toHaveLength(1);
  const w = world();
  principalSays(w, `Checked with security. ${words}.`);
  expect(await answerQuestion(key, ask, { quote: words }, w.deps)).toMatchObject({ status: "resumed", quote: words });
  expect((await ledger.get(key))?.answers?.[questionId(ask)]).toMatchObject({ quote: words, release });
});

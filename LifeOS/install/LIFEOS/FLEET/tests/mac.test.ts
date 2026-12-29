import "./offline";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../lib/act";
import type { Ledger as LedgerType } from "../lib/ledger";
import { parseOrchestrate, type RepoOrchestration } from "../lib/orchestrate-config";

const { Ledger, macPush } = await import("../lib/ledger");
const { digest } = await import("../lib/digest");
const { heldForPrincipal } = await import("../lib/refusal");
const { orchestrateCli, poll, retriageBlocked } = await import("../lib/orchestrator");
const { PROOF_VERSION } = await import("../lib/close-proof");
const { waitingOnPrincipal } = await import("../lib/live");
const { approvalFor, releaseFor } = await import("../lib/ruling");
const { claimMac, finishMac, MAC_LEASE_MS, MAC_WAIT_TIMEOUT_EXIT, macItems, releaseMac, repairNotes, waitMac } = await import("../lib/mac");

const SLUG = "acme/shop";
const key = (n: number) => `${SLUG}#${n}`;
const HEAD = "a".repeat(40), BASE = "b".repeat(40);
const PR = `https://github.com/${SLUG}/pull/7`;

let dir: string;
let now: number;
let ledger: LedgerType;
let repo: RepoOrchestration;
let prs: Map<string, Record<string, unknown>>;
const saved = { ...process.env };

const runner: Runner = async (file, args) => {
  if (file === "gh" && args[0] === "pr" && args[1] === "view") {
    const pr = prs.get(args[2]!);
    if (pr) return JSON.stringify(pr);
  }
  throw new Error(`unexpected command: ${file} ${args.join(" ")}`);
};

const openPr = (files: string[], extra: Record<string, unknown> = {}) => ({
  state: "OPEN", number: 7, url: PR, headRefName: "principal/sign", headRefOid: HEAD, isCrossRepository: false,
  author: { login: "owner" }, labels: [], changedFiles: files.length, files: files.map(path => ({ path })), ...extra,
});

beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".mac-test-"));
  now = Date.UTC(2026, 11, 15);
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_STATE = join(dir, "check.json");
  process.env.LIFEOS_DIR = dir;
  ledger = new Ledger(process.env.FLEET_LEDGER, { now: () => now, onCorrupt: message => { throw new Error(message); } });
  repo = { repo: SLUG, clone: join(dir, "clone"), priority: [], hold: ["on-hold"], slots: [],
    offLimits: ["apps/mac", "apps/auth"], macOnly: ["apps/mac/sign.ts", "apps/mac/notarize.ts"], macLabels: ["needs-mac"] };
  writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ orchestrate: { pollIntervalSec: 120, digestAt: "18:00", repos: [repo] } }));
  prs = new Map();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env = { ...saved };
});

const items = async (repos = [repo]) => macItems(await ledger.list(), repos, now);
const listed = async () => (await items()).map(i => i.key);
const take = (n: number, files: string[]) => ledger.triage(key(n), "take", { evidence: {
  prSearch: { command: "gh pr list", output: "[]" }, mainRead: { command: "git grep", output: "hit" }, files, doneCheck: "works",
} });
const attempt = { command: "git grep", output: "touches off-limits paths" };
const releaseQuestion = (n: number) => `${key(n)} is held because it touches off-limits paths`;

async function triageBlocked(n: number, files: string[]) {
  const release = { change: "take:0123456789abcdef", files };
  await ledger.triage(key(n), "blocked", { reason: `touches off-limits paths: ${files.join(", ")}`, attempt, release });
  await ledger.ask(key(n), `q${n}`, releaseQuestion(n), undefined, release);
}

const own = (n: number) => n === 1 ? "apps/web/cart.ts" : `apps/web/cart${n}.ts`;

async function pushRefused(n: number, offFiles: string[], changed = [own(n), ...offFiles], heldRun = `run-${n}`) {
  const runId = `run-${n}`;
  await take(n, [own(n)]);
  await ledger.dispatch(key(n), { runId, host: "box", files: [own(n)], leaseMs: 60_000 });
  const runDir = join(dir, runId);
  await ledger.refuse(key(n), { fingerprint: `fp-${runId}`, action: "push", target: `fleet/shop-${n}`, repo: SLUG,
    reason: `the change touches off-limits paths: ${offFiles.join(", ")}`,
    held: { runId: heldRun, files: offFiles, changed, runDir, head: HEAD, base: BASE, baseBranch: "main", branch: `fleet/shop-${n}`, patch: join(runDir, "refused.patch") } });
  return runDir;
}

async function labelHeld(n: number, label: string, files = ["apps/web/cart.ts"]) {
  await take(n, files);
  await ledger.reconcile(key(n), "held", { reason: `hold label ${label}` });
}

test("macOnly entries are exact files under offLimits, and anything else is refused at load", () => {
  const load = (extra: Record<string, unknown>) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: "/c", offLimits: ["apps/mac/", "Makefile"], ...extra }],
  }, dir).repos[0]!;
  expect(load({ macOnly: ["apps/mac/sign.ts", "Makefile"], macLabels: ["needs-mac"] })).toMatchObject({
    macOnly: ["apps/mac/sign.ts", "Makefile"], macLabels: ["needs-mac"],
  });
  const plain = load({});
  expect("macOnly" in plain || "macLabels" in plain).toBe(false);
  for (const bad of ["apps/mac/", "apps/mac/*.ts", "apps/mac/s?gn.ts", "apps/[m]ac/sign.ts", "/apps/mac/sign.ts",
    "./apps/mac/sign.ts", "apps/mac/../mac/sign.ts", "apps//mac/sign.ts", "apps\\mac\\sign.ts", "apps/mac/{a,b}.ts", "."])
    expect(() => load({ macOnly: [bad] })).toThrow(/macOnly.*exact/);
  expect(() => load({ macOnly: ["apps/web/cart.ts"] })).toThrow(/macOnly.*offLimits/);
  expect(() => load({ macOnly: ["apps/machine/sign.ts"] })).toThrow(/macOnly.*offLimits/);
  expect(() => load({ macOnly: ["apps/mac/sign.ts"], offLimits: undefined })).toThrow(/macOnly.*offLimits/);
  expect(() => load({ macOnly: "apps/mac/sign.ts" })).toThrow(/macOnly/);
  expect(() => load({ macLabels: [""] })).toThrow(/macLabels/);
});

test("macTests entries are repo-relative patterns that need no offLimits, and anything else is refused at load", () => {
  const load = (extra: Record<string, unknown>) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: "/c", ...extra }],
  }, dir).repos[0]!;
  expect(load({ macTests: ["apps/web/e2e/*-walk-*.spec.ts", " apps/web/e2e/print.spec.ts "] }).macTests)
    .toEqual(["apps/web/e2e/*-walk-*.spec.ts", "apps/web/e2e/print.spec.ts"]);
  expect("macTests" in load({})).toBe(false);
  // A leading ! matches every other file, so one such entry would excuse the whole suite.
  for (const bad of ["/apps/web/a.spec.ts", "./apps/web/a.spec.ts", "apps/../web/a.spec.ts", "apps//a.spec.ts", "apps/web/e2e/", "!apps/web/e2e/*.spec.ts"])
    expect(() => load({ macTests: [bad] })).toThrow(/macTests.*repo-relative/);
  for (const bad of ["apps/web/a.spec.ts", [""], [3], null]) expect(() => load({ macTests: bad })).toThrow(/macTests/);
});

test("a triage block lists only when every off-limits file it covers is macOnly", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  await triageBlocked(2, ["apps/mac/sign.ts", "apps/auth/login.ts"]);
  await triageBlocked(3, ["apps/mac/other.ts"]);
  await ledger.triage(key(4), "blocked", { reason: "vague", attempt });
  expect(await items()).toEqual([{ key: key(1), kind: "triage", reason: "touches off-limits paths: apps/mac/sign.ts", files: ["apps/mac/sign.ts"] }]);
  const { macOnly: _, macLabels: __, ...plain } = repo;
  expect(await items([plain])).toEqual([]);
  expect(await items([])).toEqual([]);
});

test("a refused push lists with its run folder, head and base only when every refused file is macOnly", async () => {
  const runDir = await pushRefused(1, ["apps/mac/sign.ts", "apps/mac/notarize.ts"]);
  await pushRefused(2, ["apps/mac/sign.ts", "apps/auth/login.ts"]);
  expect(await items()).toEqual([{ key: key(1), kind: "push", reason: "the change touches off-limits paths: apps/mac/sign.ts, apps/mac/notarize.ts",
    files: ["apps/mac/sign.ts", "apps/mac/notarize.ts"], runDir, head: HEAD, base: BASE }]);
});

test("a refused push whose diff also carries a released off-limits file stays with the principal", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"], ["apps/mac/sign.ts", "apps/auth/login.ts"]);
  await pushRefused(2, ["apps/mac/notarize.ts"]);
  expect(await listed()).toEqual([key(2)]);
});

test("a refusal from an earlier run, or one whose attempt has ended, is not listed", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"], undefined, "run-earlier");
  await pushRefused(2, ["apps/mac/notarize.ts"]);
  expect(await listed()).toEqual([key(2)]);
  await ledger.abandon(key(2), "run-2", "stale");
  expect(await listed()).toEqual([]);
});

test("a unit held by a macLabels label lists, and one held by another label does not", async () => {
  await labelHeld(1, "Needs-Mac");
  await labelHeld(2, "on-hold");
  await labelHeld(3, "needs-mac", ["apps/auth/login.ts"]);
  expect(await items()).toEqual([{ key: key(1), kind: "label", reason: "hold label Needs-Mac", files: ["apps/web/cart.ts"] }]);
});

test("claiming a triage block withdraws the release question with a reason and grants nothing", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  const brief = await claimMac(ledger, [repo], key(1));
  expect(brief).toMatchObject({ key: key(1), kind: "triage", files: ["apps/mac/sign.ts"], until: new Date(now + MAC_LEASE_MS).toISOString() });
  expect(brief.lease).toMatch(/^mac-[a-f0-9]{12}$/);
  expect(MAC_LEASE_MS).toBe(4 * 60 * 60_000);
  const unit = (await ledger.get(key(1)))!;
  expect(unit.parked).toBeUndefined();
  expect(unit.answers).toBeUndefined();
  expect(unit.withdrawn).toMatchObject([{ ref: "q1", why: expect.stringContaining("Nothing was permitted") }]);
  expect(unit.mac).toMatchObject({ lease: brief.lease, kind: "triage", by: expect.any(String) });
  expect(await items()).toEqual([]);
  await expect(claimMac(ledger, [repo], key(1))).rejects.toThrow(/claimed by .* until/);
  await expect(ledger.triage(key(1), "take")).rejects.toThrow(/claimed for the principal's machine/);
  await expect(ledger.retry(key(1), "again")).rejects.toThrow(/claimed for the principal's machine/);
});

test("a claimed unit reserves only its own files", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  await claimMac(ledger, [repo], key(1));
  expect((await ledger.conflicts(SLUG, ["apps/web/cart.ts"])).map(u => u.key)).toEqual([]);
  expect((await ledger.conflicts(SLUG, ["apps/mac/sign.ts"])).map(u => u.key)).toEqual([key(1)]);
  await take(2, ["apps/web/cart.ts"]);
  await ledger.dispatch(key(2), { runId: "other", host: "box", files: ["apps/web/cart.ts"], leaseMs: 60_000 });
  now += MAC_LEASE_MS;
  expect((await ledger.conflicts(SLUG, ["apps/mac/sign.ts"])).map(u => u.key)).toEqual([]);
});

test("claiming a refused push ends the attempt, hands over the head and patch, and the refusal still covers the push", async () => {
  const runDir = await pushRefused(1, ["apps/mac/sign.ts"]);
  await take(2, ["apps/web/other.ts"]);
  const brief = await claimMac(ledger, [repo], key(1));
  expect(brief).toMatchObject({ kind: "push", head: HEAD, base: BASE, baseBranch: "main", branch: "fleet/shop-1", runDir, patch: join(runDir, "refused.patch") });
  const unit = (await ledger.get(key(1)))!;
  expect(unit.state).toBe("held");
  expect(unit.attempts.at(-1)).toMatchObject({ outcome: "abandoned", finishedAt: now });
  expect(unit.parked).toBeUndefined();
  expect(unit.refusals!["fp-run-1"]!.permit).toBeUndefined();
  expect(heldForPrincipal(unit)).toContain("refused push");
  expect(await ledger.refusal("other", { repo: SLUG, branch: "fleet/shop-1" })).toMatchObject({ key: key(1) });
  expect((await ledger.conflicts(SLUG, ["apps/web/cart.ts"])).map(u => u.key)).toEqual([key(1)]);
  expect((await ledger.conflicts(SLUG, ["apps/web/other.ts"])).map(u => u.key)).toEqual([]);
  await expect(ledger.dispatch(key(1), { runId: "again", host: "box", files: [], leaseMs: 1 })).rejects.toThrow(/claimed|cannot be dispatched/);
});

test("release and lease expiry both return the item to the queue", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"]);
  const first = await claimMac(ledger, [repo], key(1));
  await releaseMac(ledger, key(1), first.lease, "no signing certificate here");
  expect((await ledger.get(key(1)))!.mac!.ended).toEqual({ at: now, how: "released", reason: "no signing certificate here" });
  expect(await listed()).toEqual([key(1)]);
  const second = await claimMac(ledger, [repo], key(1));
  expect(second).toMatchObject({ kind: "push", head: HEAD, patch: first.patch });
  now += MAC_LEASE_MS - 1;
  expect(await listed()).toEqual([]);
  now += 1;
  expect(await listed()).toEqual([key(1)]);
});

test("a late finish from an expired or replaced lease is refused", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  const first = await claimMac(ledger, [repo], key(1));
  now += MAC_LEASE_MS;
  prs.set(PR, openPr(["apps/mac/sign.ts"]));
  expect(await finishMac(ledger, [repo], key(1), first.lease, PR, runner)).toMatchObject({ ok: false, message: expect.stringContaining("no live claim") });
  await expect(releaseMac(ledger, key(1), first.lease, "late")).rejects.toThrow(/no live claim/);
  const second = await claimMac(ledger, [repo], key(1));
  expect(second.lease).not.toBe(first.lease);
  expect(await finishMac(ledger, [repo], key(1), first.lease, PR, runner)).toMatchObject({ ok: false });
  await expect(releaseMac(ledger, key(1), first.lease, "late")).rejects.toThrow(/no live claim/);
  expect((await ledger.get(key(1)))!.state).toBe("blocked");
});

test("finishing with a PR hands it to Fleet to follow, flagged so it is never merged for macOnly files", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"]);
  const { lease } = await claimMac(ledger, [repo], key(1));
  prs.set(PR, openPr(["apps/web/cart.ts", "apps/mac/sign.ts"]));
  expect(await finishMac(ledger, [repo], key(1), lease, PR, runner)).toMatchObject({ ok: true });
  const unit = (await ledger.get(key(1)))!;
  expect(unit.state).toBe("pr-open");
  expect(unit.dependencyPr).toEqual({ prUrl: PR, head: HEAD, branch: "principal/sign", files: ["apps/web/cart.ts", "apps/mac/sign.ts"], principal: true, mac: true });
  expect(unit.mac!.ended).toEqual({ at: now, how: "pr", prUrl: PR });
  expect(heldForPrincipal(unit)).toBeNull();
  expect(unit.refusals!["fp-run-1"]!.permit).toBeUndefined();
  expect(await items()).toEqual([]);
  await expect(releaseMac(ledger, key(1), lease, "late")).rejects.toThrow(/no live claim/);
});

test("finishing a PR that also touches another off-limits file leaves it held", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  const { lease } = await claimMac(ledger, [repo], key(1));
  prs.set(PR, openPr(["apps/mac/sign.ts", "apps/auth/login.ts"]));
  expect(await finishMac(ledger, [repo], key(1), lease, PR, runner)).toMatchObject({ ok: true, message: expect.stringContaining("held") });
  const unit = (await ledger.get(key(1)))!;
  expect(unit.state).toBe("held");
  expect(unit.note!.reason).toContain("off-limits paths: apps/auth/login.ts");
  expect(unit.note!.reason).not.toContain("apps/mac/sign.ts");
});

test("finishing refuses a closed PR, a fork and another repository, and keeps the claim", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  const { lease } = await claimMac(ledger, [repo], key(1));
  prs.set(PR, openPr(["apps/mac/sign.ts"], { state: "CLOSED" }));
  expect(await finishMac(ledger, [repo], key(1), lease, PR, runner)).toMatchObject({ ok: false, message: expect.stringContaining("closed") });
  prs.set(PR, openPr(["apps/mac/sign.ts"], { isCrossRepository: true }));
  expect(await finishMac(ledger, [repo], key(1), lease, PR, runner)).toMatchObject({ ok: false, message: expect.stringContaining("fork") });
  expect(await finishMac(ledger, [repo], key(1), lease, "https://github.com/acme/other/pull/7", runner)).toMatchObject({ ok: false });
  expect((await ledger.get(key(1)))!.mac!.ended).toBeUndefined();
});

test("finishing with a PR Fleet already tends for another issue is refused, and its own PR is not", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  await triageBlocked(2, ["apps/mac/sign.ts"]);
  prs.set(PR, openPr(["apps/mac/sign.ts"]));
  const first = await claimMac(ledger, [repo], key(1)), second = await claimMac(ledger, [repo], key(2));
  expect(await finishMac(ledger, [repo], key(1), first.lease, PR, runner)).toMatchObject({ ok: true });
  expect(await finishMac(ledger, [repo], key(2), second.lease, PR + "/", runner)).toMatchObject({ ok: false, message: expect.stringContaining(key(1)) });
  expect((await ledger.get(key(2)))!.mac!.ended).toBeUndefined();
});

test("mac-claim refuses a unit that is not waiting for this machine", async () => {
  await triageBlocked(2, ["apps/mac/sign.ts", "apps/auth/login.ts"]);
  await take(3, ["apps/web/cart.ts"]);
  await expect(claimMac(ledger, [repo], key(2))).rejects.toThrow(/not waiting for the principal's machine/);
  await expect(claimMac(ledger, [repo], key(3))).rejects.toThrow(/not waiting for the principal's machine/);
  await expect(claimMac(ledger, [repo], key(9))).rejects.toThrow(/No triage/);
  expect((await ledger.get(key(2)))!.parked).toHaveLength(1);
});

test("a ledger written before mac work loads, and its old refusal is not listed", async () => {
  await take(1, ["apps/web/cart.ts"]);
  await ledger.dispatch(key(1), { runId: "run-1", host: "box", files: ["apps/web/cart.ts"], leaseMs: 60_000 });
  appendFileSync(process.env.FLEET_LEDGER!, JSON.stringify({ type: "refuse", key: key(1), at: now, fingerprint: "old", action: "push",
    target: "fleet/shop-1", repo: SLUG, reason: "the change touches off-limits paths: apps/mac/sign.ts" }) + "\n");
  expect((await ledger.get(key(1)))!.refusals!.old!.reason).toContain("apps/mac/sign.ts");
  expect(await items()).toEqual([]);
  await triageBlocked(2, ["apps/mac/sign.ts"]);
  expect(await listed()).toEqual([key(2)]);
});

test("waiting returns at once for waiting work, picks up work that appears, and times out", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  expect((await waitMac(items, { timeoutMs: 0, pollMs: 1 }))!.map(i => i.key)).toEqual([key(1)]);
  await claimMac(ledger, [repo], key(1));
  expect(await waitMac(items, { timeoutMs: 20, pollMs: 5 })).toBeNull();
  let reads = 0;
  const later = await waitMac(async () => {
    if (++reads === 3) await triageBlocked(2, ["apps/mac/sign.ts"]);
    return items();
  }, { pollMs: 1 });
  expect(later!.map(i => i.key)).toEqual([key(2)]);
  expect(reads).toBeGreaterThanOrEqual(3);
});

test("the digest counts and lists unclaimed mac work, only for repos that configure it", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  await labelHeld(2, "needs-mac");
  const text = digest(await ledger.list(), now, [repo]);
  expect(text).toContain("## Waiting for the principal's machine (2 unclaimed)");
  expect(text).toContain(`- ${key(1)} triage: touches off-limits paths: apps/mac/sign.ts (apps/mac/sign.ts)`);
  expect(text).toContain(`- ${key(2)} label: hold label needs-mac (apps/web/cart.ts)`);
  const { macOnly: _, macLabels: __, ...plain } = repo;
  expect(digest(await ledger.list(), now, [plain])).toBe(digest(await ledger.list(), now));
  expect(digest(await ledger.list(), now)).not.toContain("principal's machine");
});

test("the CLI lists, claims, waits and finishes mac work", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  const out: string[] = [], err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => { out.push(line); });
  const error = spyOn(console, "error").mockImplementation((line: string) => { err.push(line); });
  const cli = async (...args: string[]) => { out.length = err.length = 0; return orchestrateCli(args, runner); };
  try {
    expect(await cli("mac-work", "--json")).toBe(0);
    expect(JSON.parse(out.join("\n"))).toMatchObject([{ key: key(1), kind: "triage" }]);
    expect(await cli("mac-work", "--repo", SLUG)).toBe(0);
    expect(out.join("\n")).toContain(`${key(1)}  triage`);
    expect(await cli("mac-work", "--repo", "acme/none")).toBe(1);
    expect(await cli("mac-work", "--wait", "--json", "--timeout-sec", "5")).toBe(0);
    expect(JSON.parse(out.join("\n"))).toHaveLength(1);
    expect(await cli("mac-claim", key(1))).toBe(0);
    expect(out).toHaveLength(1);
    const { lease } = JSON.parse(out[0]!);
    expect(await cli("mac-claim", key(1))).toBe(1);
    expect(MAC_WAIT_TIMEOUT_EXIT).toBe(3);
    expect(await cli("mac-work", "--wait", "--timeout-sec", "0")).toBe(MAC_WAIT_TIMEOUT_EXIT);
    expect(await cli("mac-finish", key(1), lease)).toBe(2);
    expect(await cli("mac-finish", key(1), lease, "--release", " ")).toBe(2);
    expect(await cli("mac-work", "--timeout-sec", "5")).toBe(2);
    expect(await cli("mac-work", "--wait", "--timeout-sec", "soon")).toBe(2);
    expect(await cli("mac-finish", key(1), "mac-000000000000", "--release", "wrong lease")).toBe(1);
    expect(await cli("mac-finish", key(1), lease, "--release", "cannot sign here")).toBe(0);
    expect(await cli("questions")).toBe(0);
    expect(out.join("\n")).toContain("returned by the principal's machine: cannot sign here");
    expect(await cli("mac-claim", key(1))).toBe(0);
    prs.set(PR, openPr(["apps/mac/sign.ts"]));
    expect(await cli("mac-finish", key(1), JSON.parse(out[0]!).lease, "--pr", PR)).toBe(0);
    expect((await ledger.get(key(1)))!.state).toBe("pr-open");
    expect(readFileSync(process.env.FLEET_LEDGER!, "utf8")).toContain('"type":"mac-finish"');
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

test("a claimed batch push reserves the whole batch, and its members cannot rebuild over it", async () => {
  const batchable = (n: number, files: string[]) => ledger.triage(key(n), "take", { batchable: true, evidence: {
    prSearch: { command: "gh pr list", output: "[]" }, mainRead: { command: "git grep", output: "hit" }, files, doneCheck: "works",
  } });
  await batchable(1, ["apps/web/cart.ts"]);
  await batchable(2, ["apps/web/cart.ts", "apps/web/coupon.ts"]);
  const files = ["apps/web/cart.ts", "apps/web/coupon.ts"];
  await ledger.dispatch(key(1), { runId: "run-1", host: "box", files, leaseMs: 60_000, batchKeys: [key(1), key(2)] });
  await ledger.refuse(key(1), { fingerprint: "fp", action: "push", target: "fleet/shop", repo: SLUG, reason: "off-limits",
    held: { runId: "run-1", files: ["apps/mac/sign.ts"], changed: ["apps/mac/sign.ts", ...files], runDir: dir, head: HEAD, base: BASE, baseBranch: "main", branch: "fleet/shop", patch: join(dir, "p") } });
  const { lease } = await claimMac(ledger, [repo], key(1));
  expect((await ledger.get(key(2)))!.state).toBe("batched");
  expect((await ledger.conflicts(SLUG, ["apps/web/coupon.ts"])).map(u => u.key)).toEqual([key(1)]);
  await expect(ledger.dispatch(key(2), { runId: "run-2", host: "box", files, leaseMs: 60_000 })).rejects.toThrow(/batched|belongs/);
  await ledger.refuse(key(1), { fingerprint: "other", action: "comment", reason: "off" });
  expect((await ledger.get(key(2)))!.state).toBe("batched");
  await releaseMac(ledger, key(1), lease, "cannot sign here");
  expect(await ledger.get(key(1))).toMatchObject({ state: "dispatched", batch: { leader: key(1), runId: "run-1" }, members: [{ key: key(1) }, { key: key(2) }] });
  expect((await ledger.get(key(2)))!.state).toBe("batched");
  const again = await claimMac(ledger, [repo], key(1));
  prs.set(PR, openPr(files));
  expect(await finishMac(ledger, [repo], key(1), again.lease, PR, runner)).toMatchObject({ ok: true });
  expect((await ledger.get(key(1)))!.members).toBeUndefined();
  expect((await ledger.get(key(2)))!.state).toBe("triaged");
});

const OWNER = "owner";
const said = (text: string) => [{ kind: "issue-comment" as const, author: OWNER, text, url: `https://github.com/${SLUG}/issues/1#issuecomment-1` }];

async function permitPush(n: number) {
  const yes = `Yes, push fleet/shop-${n} on ${SLUG}.`;
  const approval = approvalFor(`fp-run-${n}`, (await ledger.get(key(n)))!.refusals![`fp-run-${n}`]!, yes, said(yes), OWNER);
  if (!("ruling" in approval)) throw new Error(approval.reason);
  return ledger.permit(key(n), approval.ruling);
}

test("releasing a refused push puts the same refusal question back and resumes the held build", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"]);
  const before = (await ledger.get(key(1)))!;
  const { lease } = await claimMac(ledger, [repo], key(1));
  now += 120_000;
  await releaseMac(ledger, key(1), lease, "no signing certificate here");
  const unit = (await ledger.get(key(1)))!;
  expect(unit.state).toBe("dispatched");
  expect(unit.parked).toEqual([{ ...before.parked![0]!, returned: "no signing certificate here" }]);
  expect(unit.refusals).toEqual(before.refusals);
  expect(unit.note).toEqual(before.note);
  expect(unit.withdrawn ?? []).toEqual([]);
  const { leaseUntil, ...resumed } = unit.attempts.at(-1)!;
  const { leaseUntil: was, ...original } = before.attempts.at(-1)!;
  expect(resumed).toEqual(original);
  expect(leaseUntil).toBe(now + 60_000);
  expect(waitingOnPrincipal([unit])).toMatchObject([{ kind: "refusal", id: "fp-run-1", returned: "no signing certificate here" }]);
  expect(digest([unit], now, [repo])).toContain("returned by the principal's machine: no signing certificate here");
  const permitted = await permitPush(1);
  expect(permitted).toMatchObject({ state: "dispatched", refusals: { "fp-run-1": { permit: { source: "issue-comment" } } } });
  expect(permitted.parked).toBeUndefined();
  expect(await items()).toEqual([]);
  await expect(claimMac(ledger, [repo], key(1))).rejects.toThrow(/not waiting for the principal's machine/);
});

test("releasing a triage block puts the same release question back, and its answer releases as it would have", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  await triageBlocked(2, ["apps/mac/sign.ts"]);
  const before = (await ledger.get(key(1)))!;
  const { lease } = await claimMac(ledger, [repo], key(1));
  await releaseMac(ledger, key(1), lease, "cannot sign here");
  const unit = (await ledger.get(key(1)))!;
  expect(unit.parked).toEqual([{ ...before.parked![0]!, returned: "cannot sign here" }]);
  expect(unit.withdrawn ?? []).toEqual([]);
  now += 1000;
  for (const n of [1, 2]) {
    const words = `allow off-limits apps/mac/sign.ts for ${key(n)}`;
    const answer = releaseFor(`q${n}`, key(n), words, said(words), OWNER);
    if (!("ruling" in answer)) throw new Error(answer.reason);
    await ledger.resume(key(n), answer.ruling);
  }
  const [released, control] = [(await ledger.get(key(1)))!, (await ledger.get(key(2)))!];
  expect(released.answers!.q1!.release).toEqual(control.answers!.q2!.release!);
  expect(released.parked).toBeUndefined();
  expect(await items()).toEqual([]);
});

test("a new claim after a release withdraws the question again, and only one claim holds", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"]);
  await triageBlocked(2, ["apps/mac/notarize.ts"]);
  for (const n of [1, 2]) {
    const first = await claimMac(ledger, [repo], key(n));
    await releaseMac(ledger, key(n), first.lease, "first try");
    expect((await ledger.get(key(n)))!.parked).toHaveLength(1);
    const second = await claimMac(ledger, [repo], key(n));
    expect((await ledger.get(key(n)))!.parked).toBeUndefined();
    await expect(claimMac(ledger, [repo], key(n))).rejects.toThrow(/claimed by .* until/);
    await releaseMac(ledger, key(n), second.lease, "second try");
    expect((await ledger.get(key(n)))!.parked).toMatchObject([{ returned: "second try" }]);
  }
});

test("the next poll restores the question of a claim whose lease ran out, and not of a live one", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"]);
  await triageBlocked(2, ["apps/mac/notarize.ts"]);
  await claimMac(ledger, [repo], key(1));
  await claimMac(ledger, [repo], key(2), { leaseMs: 2 * MAC_LEASE_MS });
  const pass = () => expect(poll(repo, ledger, { runner: async () => { throw new Error("no network"); } })).rejects.toThrow("no network");
  now += MAC_LEASE_MS - 1;
  await pass();
  expect((await ledger.get(key(1)))!.parked).toBeUndefined();
  now += 1;
  await pass();
  const unit = (await ledger.get(key(1)))!;
  expect(unit).toMatchObject({ state: "dispatched", parked: [{ ref: "fp-run-1", returned: "the lease ran out" }], mac: { ended: { how: "released", reason: "the lease ran out" } } });
  expect(await listed()).toEqual([key(1)]);
  expect((await ledger.get(key(2)))!.parked).toBeUndefined();
  now += MAC_LEASE_MS;
  await pass();
  expect((await ledger.get(key(2)))!.parked).toMatchObject([{ ref: "q2", returned: "the lease ran out" }]);
});

test("a claim taken after a lapsed one, before any poll, still gives the question back on release", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"]);
  await triageBlocked(2, ["apps/mac/notarize.ts"]);
  for (const n of [1, 2]) await claimMac(ledger, [repo], key(n));
  now += MAC_LEASE_MS;
  for (const n of [1, 2]) {
    const { lease } = await claimMac(ledger, [repo], key(n));
    await releaseMac(ledger, key(n), lease, "again");
    expect((await ledger.get(key(n)))!.parked).toMatchObject([{ returned: "again" }]);
  }
  expect((await ledger.get(key(1)))!.state).toBe("dispatched");
});

test("a claimed triage block is not re-triaged until the claim ends", async () => {
  await triageBlocked(1, ["apps/mac/sign.ts"]);
  const { lease } = await claimMac(ledger, [repo], key(1));
  const dry = () => retriageBlocked({ ...repo }, ledger, { runner: async () => { throw new Error("read"); }, olderThanMs: 0, max: 5, now: now + 1, dryRun: true });
  expect(await dry()).toEqual({ rows: [], errors: [] });
  await releaseMac(ledger, key(1), lease, "later");
  expect(await dry()).toEqual({ rows: [], errors: [] });
  await ledger.triage(key(2), "blocked", { reason: "vague", attempt });
  await expect(dry()).rejects.toThrow("read");
});

// Issue `n` is the only one listed. Triage reads past that fail, so a poll that takes the issue up again reports an error.
const polled = (n: number, labels: string[]) => poll(repo, ledger, { runner: async (file, args) => {
  if (file === "git") return "";
  if (file === "gh" && args[0] === "issue" && args[1] === "view") return JSON.stringify({ state: "OPEN" });
  if (file === "gh" && args[0] === "issue" && args[1] === "list") return JSON.stringify([{ number: n, title: "Sign", body: "",
    labels: labels.map(name => ({ name })), createdAt: "2026-12-01T00:00:00Z", url: `https://github.com/${SLUG}/issues/${n}` }]);
  throw new Error(`read ${args.join(" ")}`);
} });

test("a released claim stops counting, so a hold label on the resumed issue is an ordinary one", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"]);
  const { lease } = await claimMac(ledger, [repo], key(1));
  await releaseMac(ledger, key(1), lease, "cannot sign here");
  await ledger.reconcile(key(1), "held", { reason: "hold label on-hold" }, "run-1");
  expect(await listed()).toEqual([]);
  await expect(claimMac(ledger, [repo], key(1))).rejects.toThrow(/not waiting for the principal's machine/);
  expect((await polled(1, [])).errors.map(e => e.key)).toEqual([key(1)]);
});

test("a claimed push stops counting once it is permitted, or once a newer attempt replaces the refused one", async () => {
  await pushRefused(1, ["apps/mac/sign.ts"]);
  await pushRefused(2, ["apps/mac/notarize.ts"]);
  for (const n of [1, 2]) await claimMac(ledger, [repo], key(n));
  await permitPush(1);
  now += MAC_LEASE_MS;
  expect(await listed()).toEqual([key(2)]);
  expect((await ledger.list()).filter(macPush).map(u => u.key)).toEqual([key(2)]);
  await take(2, [own(2)]);
  await ledger.dispatch(key(2), { runId: "run-new", host: "box", files: [own(2)], leaseMs: 60_000 });
  await ledger.reconcile(key(2), "held", { reason: "hold label on-hold" }, "run-new");
  expect(await listed()).toEqual([]);
});

test("work finished on this machine is not held or listed again by its label once verification drops the PR", async () => {
  for (const n of [1, 2]) {
    await labelHeld(n, "needs-mac");
    const { lease } = await claimMac(ledger, [repo], key(n));
    prs.set(PR, openPr(["apps/web/cart.ts"]));
    expect(await finishMac(ledger, [repo], key(n), lease, PR, runner)).toMatchObject({ ok: true });
    await ledger.reconcile(key(n), "held", { reason: "Merged PR awaiting verification", prUrl: PR });
    await ledger.triage(key(n), "blocked", { reason: "Missing verification plan", verifyPr: PR, attempt });
    expect((await ledger.get(key(n)))!.dependencyPr).toBeUndefined();
    const report = await polled(n, ["needs-mac"]);
    expect(report.reconciled).toEqual([]);
    expect((await ledger.get(key(n)))!.state).toBe("blocked");
    expect(await listed()).toEqual([]);
  }
  // A fresh take names no finished PR, so the label holds that work for this machine as before.
  await take(1, ["apps/web/cart.ts"]);
  expect((await polled(1, ["needs-mac"])).reconciled).toMatchObject([{ key: key(1), to: "held" }]);
  expect(await listed()).toEqual([key(1)]);
});

test("a retained label does not stall the verification of work finished on this machine", async () => {
  const file = "apps/web/cart.test.ts";
  const finished = async (n: number) => {
    await labelHeld(n, "needs-mac");
    const { lease } = await claimMac(ledger, [repo], key(n));
    prs.set(PR, openPr([file]));
    await finishMac(ledger, [repo], key(n), lease, PR, runner);
    await ledger.reconcile(key(n), "held", { reason: "Merged PR awaiting verification", prUrl: PR });
  };
  await finished(1);
  await ledger.triage(key(1), "blocked", { reason: "Missing verification plan", verifyPr: PR, attempt });
  const again = await retriageBlocked(repo, ledger, { olderThanMs: 0, max: 5, now: now + 1, dryRun: true, runner: async (cmd, args) => {
    if (cmd === "git") return "";
    if (args[1] === "list") return JSON.stringify([{ number: 1, title: "Sign", body: "", labels: [{ name: "needs-mac" }],
      createdAt: "2026-12-01T00:00:00Z", url: `https://github.com/${SLUG}/issues/1` }]);
    throw new Error("read");
  } });
  expect(again.errors).toEqual([{ key: key(1), reason: "read" }]);
  await finished(2);
  await ledger.triage(key(2), "verify", { verifyPr: PR, reason: "merged reference", evidence: {
    prSearch: { command: "gh pr list", output: PR }, mainRead: { command: "git grep", output: "hit" }, files: [file], doneCheck: "works",
    verifySource: "explicit-pr", verifyPlan: { sha: HEAD, targets: { [file]: { dir: ".", runner: "bun" } },
      close: { proofClass: "remote", proofVersion: PROOF_VERSION, need: "hosted-walk", hold: "not deployed yet", fix: HEAD, paths: [file], workers: [], locations: {} } },
  } });
  expect(await ledger.get(key(2))).toMatchObject({ state: "held", deployHolds: 1 });
  expect((await polled(2, ["needs-mac"])).errors.map(e => e.key)).toEqual([key(2)]);
});

test("a repair brief quotes a refusal and the principal's ruling, never where its build sits on this machine", async () => {
  const runDir = await pushRefused(1, ["apps/mac/sign.ts"]);
  const refusal = { action: "push", target: "fleet/shop-1", repo: SLUG, reason: "the change touches off-limits paths: apps/mac/sign.ts", at: now };
  const quoted = async () => JSON.stringify(repairNotes((await ledger.get(key(1)))!));
  expect(await quoted()).not.toContain(runDir);
  expect(JSON.parse(await quoted()).refusals).toEqual({ "fp-run-1": refusal });
  await permitPush(1);
  expect(JSON.parse(await quoted()).refusals).toMatchObject({ "fp-run-1": { ...refusal, permit: { source: "issue-comment" } } });
});

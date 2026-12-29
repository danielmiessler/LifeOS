import "./offline";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../lib/act";
import type { Ledger as LedgerType, Route, Unit } from "../lib/ledger";
import { parseOrchestrate, type RepoOrchestration } from "../lib/orchestrate-config";
import type { Place, Router } from "../lib/orchestrator";
import { APPROVAL_REASON, approvalQuestion, areaOf, confirmed, defaultJudge, deployableAreas, fallbackDue, gather, type Issue, type Judge, keyStrings, locate, modelDraft, notVisibleFallback, overriding, TRIAGE_CODE, uiPath } from "../lib/triage";
import { modelConfirm } from "../lib/judge-model";
import type { Git } from "../lib/gates";
import { checkedProof, type ClosePlan, classify, confirmsDeploy, policyId, type ProofConfig, proofClass, withoutQualityReport, workersFor, writeViolation } from "../lib/close-proof";
import { prBody, type DiffReview } from "../lib/quality";
import { beforeCommand, committedTests, planTests, verifyCommand } from "../lib/verify";

// Install the offline mocks before loading modules that depend on the surrounding hooks.
const { buildBrief } = await import("../lib/brief");
const { SABOTAGE_NAME } = await import("../lib/pr-evidence");
const { openPrsVia } = await import("../lib/dispatch-gates");
const { digest, digestDue, writeDigest } = await import("../lib/digest");
const { Ledger } = await import("../lib/ledger");
const { backoffRunner, RateLimited } = await import("../lib/github-errors");
const { dispatchReady, nextDispatches, openIssues, orchestrateCli, PLACE_WITHIN_MS, poll, retriageBlocked, takeOrder, triageIssue } = await import("../lib/orchestrator");
const { evidenceFor, recordEvidence, withRunEvidence } = await import("../lib/pr-evidence");
const { readSlots } = await import("../lib/gates");
const { laneRouter } = await import("../lib/live");
const { claimMac, finishMac, macItems, releaseMac } = await import("../lib/mac");

const SLUG = "owner/name";
const approve = async () => ({ take: true, reason: "one fix" });
const NO_JUDGE = APPROVAL_REASON;
const SHA = "c".repeat(40);
const DAY = Date.UTC(2026, 11, 15);

type FakeIssue = { number: number; title: string; body: string; labels?: string[]; createdAt?: string };
type FakePr = { labels?: { name: string }[]; number: number; url: string; title: string; body: string };
type Thread = { title: string; body: string; url: string; author: { login: string }; createdAt: string; comments: { author: { login: string }; createdAt: string; body: string }[] };

/** GitHub and the standing clone as fixture data. Any command outside this read-only set is a failure. */
class FakeGitHub {
  issues: FakeIssue[] = [];
  closed = new Map<number, { state: string; stateReason?: string; closedAt?: string }>();
  merged: FakePr[] = [];
  prs = new Map<string, { state: string; headRefOid?: string; baseRefName?: string; mergedAt?: string; mergeCommit?: { oid: string }; closedAt?: string; files?: { path: string }[];
    number?: number; url?: string; title?: string; body?: string; headRefName?: string; labels?: { name: string }[]; isCrossRepository?: boolean; changedFiles?: number }>();
  changedPaths: [string, string | null][] = [];
  threads = new Map<number, Thread>();
  open: { number: number; url: string; headRefName: string; headRefOid: string; files: { path: string; changeType?: string }[];
    author?: { login: string }; labels?: { name: string }[]; isCrossRepository?: boolean; changedFiles?: number }[] = [];
  tree: Record<string, string> = {};
  remoteSha = SHA;
  localSha = SHA;
  /** Main restores the merged PR's paths to the commit before it. */
  reverted = false;
  fetches = 0;
  calls: string[] = [];

  constructor(readonly clone: string) {}

  runner: Runner = async (file, args) => {
    this.calls.push(`${file} ${args.join(" ")}`);
    const json = (value: unknown) => JSON.stringify(value);
    if (file === "gh") {
      const [a, b] = args;
      if (a === "issue" && b === "list") {
        return json(this.issues.slice(0, Number(args[args.indexOf("--limit") + 1])).map(i => ({
          number: i.number, title: i.title, body: i.body, labels: (i.labels ?? []).map(name => ({ name })),
          createdAt: i.createdAt ?? "2026-12-01T00:00:00Z", url: `https://github.com/${SLUG}/issues/${i.number}`,
        })));
      }
      if (a === "pr" && b === "list" && args.includes("merged")) return json(this.merged.map(pr => ({ ...pr, mergeCommit: { oid: SHA } })));
      if (a === "pr" && b === "list" && args.includes("open")) return json(this.open.slice(0, Number(args[args.indexOf("--limit") + 1])));
      if (a === "api" && b === "--paginate" && args[2]?.endsWith("/files?per_page=100")) return this.changedPaths.map(json).join("\n");
      if (a === "api" && b === `repos/${SLUG}` && args.at(-1) === ".default_branch") return "main";
      if (a === "api" && b === `repos/${SLUG}/git/ref/heads/main`) return this.remoteSha + "\n";
      if (a === "pr" && b === "view") return json(this.prs.get(args[2]!) ?? { state: "OPEN", files: [{ path: "logic.ts" }] });
      if (a === "issue" && b === "view") {
        const number = Number(args[2]);
        if (args.at(-1)?.startsWith("state,number,") && this.closed.has(number)) return json(this.closed.get(number));
        if (args.at(-1) === "state,stateReason,closedAt") return json(this.closed.get(number) ?? { state: "OPEN" });
        if (args.at(-1) === "state,labels") {
          const open = this.issues.find(i => i.number === number);
          return json(this.closed.get(number) ?? { state: "OPEN", labels: (open?.labels ?? []).map(name => ({ name })) });
        }
        return json(this.threads.get(number));
      }
    }
    if (file === "git" && args[0] === "-C" && args[1] === this.clone) {
      const [, , verb, ...rest] = args;
      if (verb === "fetch" && rest.join(" ") === "--quiet origin main") { this.fetches++; return ""; }
      if (verb === "rev-parse" && rest[0] === "origin/main") return this.localSha + "\n";
      if (verb === "merge-base") return "";
      if (verb === "--literal-pathspecs" && rest[0] === "diff" && rest[1] === "--quiet") {
        if (this.reverted) return "";
        throw Object.assign(new Error("git diff: paths differ"), { code: 1 });
      }
      if (verb === "ls-tree") {
        const separator = rest.includes("-z") ? "\0" : "\n";
        return Object.keys(this.tree).join(separator) + separator;
      }
      if (verb === "show") return this.tree[rest[0]!.split(":")[1]!]!;
      if (verb === "grep") {
        const keys = rest.flatMap((arg, i) => (rest[i - 1] === "-e" ? [arg] : []));
        const fold = rest.includes("-i");
        // POSIX classes become their JS equivalents, so an -E pattern matches what git would.
        const res = rest.includes("-E") ? keys.map(k => new RegExp(k.replaceAll("[:space:]", "\\s").replaceAll("[:alnum:]", "A-Za-z0-9"), fold ? "i" : "")) : [];
        const hit = (line: string) => res.length ? res.some(re => re.test(line))
          : keys.some(k => (fold ? line.toLowerCase().includes(k.toLowerCase()) : line.includes(k)));
        const lines = Object.entries(this.tree).flatMap(([path, text]) =>
          text.split("\n").flatMap((line, n) => (hit(line) ? [`origin/main:${path}:${n + 1}:${line}`] : [])));
        if (!lines.length) throw Object.assign(new Error("git grep: no match"), { code: 1 });
        return lines.join("\n") + "\n";
      }
    }
    throw new Error(`not a read this fake allows: ${file} ${args.join(" ")}`);
  };
}

let dir: string;
let now: number;
let ledger: LedgerType;
let gh: FakeGitHub;
let repo: RepoOrchestration;
const saved = { ...process.env };

const shopProof = checkedProof({
  classes: { remote: "hosted-walk", logic: "fail-before" }, defaultClass: "logic",
  uiPaths: ["**/print*.ts"], uiIssue: "missing from demo",
  rules: [{ class: "remote", issue: "login|permissions|missing from demo|PDF", paths: ["**/print*.ts"] },
    { class: "logic", allPaths: true, paths: ["**/*.ts", "**/*.js", "README.md"] }],
  deploy: { production: "default-branch", check: "Release {worker}", timeoutMs: 1234, files: ["release.jsonc", "release.toml"],
    matrix: "docs/releases.md", requiredPaths: ["apps/**"], hosts: ["shop.google.com"] }, lanes: { "hosted-walk": "principal-machine" },
});

beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".orchestrator-test-"));
  now = DAY;
  ledger = new Ledger(join(dir, "ledger.jsonl"), { now: () => now, onCorrupt: message => { throw new Error(message); } });
  gh = new FakeGitHub(join(dir, "clone"));
  repo = { repo: SLUG, clone: gh.clone, proof: shopProof, priority: ["apps/web", "apps/api"], hold: ["on-hold"], slots: [], rulesFile: join(dir, "shop-rules.md") };
  gh.tree = {
    "release.jsonc": '{"name":"shop-staging"}',
    "AGENTS.md": "Run bun test before you hand back.",
    "CLAUDE.md": "Never touch migrations.",
    ".github/copilot-instructions.md": "Prefer small diffs.",
    ".github/instructions/style.md": "Two-space indent.",
    "apps/web/AGENTS.md": "The web app uses Svelte.",
    "apps/api/AGENTS.md": "The API is Hono.",
    "apps/web/cart.ts": "export function cartTotal() {\n  return applyCoupon(0);\n}",
    "apps/web/checkout.ts": "import { cartTotal } from './cart';",
    "apps/api/orders.ts": "export const orderTotal = () => applyCoupon(1);",
    "apps/web/cart.test.ts": "import { test } from 'bun:test';",
    "apps/web/checkout.spec.ts": "import { test } from '@playwright/test';",
    "apps/web/coupon.spec.ts": "import { test } from 'vitest';",
    "apps/api/orders.test.ts": "import { test } from 'bun:test';",
    "apps/api/old.spec.ts": "import { test } from 'bun:test';",
    "README.md": "shop",
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  process.env = { ...saved };
});

const done = "## Done when\nThe cart total includes the coupon.";
const issue = (number: number, title: string, body: string, extra: Partial<FakeIssue> = {}) => ({ number, title, body, ...extra });
const key = (n: number) => `${SLUG}#${n}`;
const rows = () => readFileSync(join(dir, "ledger.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));

test("second look accepts both opt-outs per repo and requires box worktree lanes when enabled", () => {
  const settings = (secondLook: unknown) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [
      { repo: SLUG, clone: gh.clone, secondLook }, { repo: "acme/other", clone: gh.clone },
    ],
  }, dir).repos;
  const config = { lanes: ["sonnet", "opus"] };
  expect(settings(config).map(r => r.secondLook)).toEqual([config, undefined]);
  for (const off of [false, { lanes: [] }]) expect(settings(off).map(r => r.secondLook)).toEqual([off, undefined]);
  for (const bad of [null, true, {}, { lanes: "opus" }, { lanes: ["../lane"] }, { lanes: ["local"] }])
    expect(() => settings(bad)).toThrow(/secondLook/);
});

test("secondLook accepts astra and sol while excluding Morph lanes", () => {
  const settings = (secondLook: unknown) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone, secondLook }],
  }, dir).repos[0]!.secondLook;
  const config = { lanes: ["opus", "sonnet", "astra", "sol"] };
  expect(settings(config)).toEqual(config);
  for (const lanes of [["deepseek"], ["kimi"], ["terra"], ["luna"], ["opus", "deepseek"], ["kimi", "sol"]])
    expect(() => settings({ lanes })).toThrow(/secondLook/);
});

test("buildLanes is ordered, scoped to one repo and defaults to opus then sonnet", async () => {
  const settings = (buildLanes: unknown) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [
      { repo: SLUG, clone: gh.clone, buildLanes }, { repo: "acme/other", clone: gh.clone },
    ],
  }, dir).repos;
  const config = ["sol", "opus", "sonnet"];
  const [shop, other] = settings(config);
  expect([shop!.buildLanes, other!.buildLanes]).toEqual([config, undefined]);
  expect(settings(undefined)[0]!.buildLanes).toBeUndefined();
  const unit = {} as Parameters<ReturnType<typeof laneRouter>>[0];
  const router = laneRouter(shop!.buildLanes);
  expect([(await router(unit, []))?.lane, (await router(unit, ["sol"]))?.lane]).toEqual(["sol", "opus"]);
  const fallback = laneRouter(other!.buildLanes);
  expect([(await fallback(unit, []))?.lane, (await fallback(unit, ["opus"]))?.lane]).toEqual(["opus", "sonnet"]);
});

test("buildLanes rejects empty, duplicate, unknown and non-Fleet lanes", () => {
  const settings = (buildLanes: unknown) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone, buildLanes }],
  }, dir).repos;
  for (const bad of [[], ["opus", "opus"], ["unknown"], ["neon"], ["carbon"], ["argon"], ["gemini"], ["Opus"], [" opus"], "opus", null, [1]])
    expect(() => settings(bad)).toThrow(/buildLanes/);
});

for (const base of ["main", "fleet/parent", "deleted-parent"]) test(`merge confirmation uses the PR base ${base}`, async () => {
  const url = prUrl(41);
  await ledger.triage(key(1), "take");
  await ledger.dispatch(key(1), { runId: "build", host: "box", files: ["cart.ts"], leaseMs: 1000 });
  await ledger.finish(key(1), "build", { type: "pr-open", prUrl: url });
  gh.prs.set(url, { state: "MERGED", baseRefName: base, mergeCommit: { oid: SHA },
    ...(base !== "fleet/parent" && { mergedAt: "2026-01-01T00:00:00Z" }) });
  gh.closed.set(1, { state: "CLOSED" });
  const runner: Runner = async (file, args) => {
    if (file === "git" && args.includes("fetch") && args.at(-1) === "fleet/parent") return "";
    if (file === "git" && args.includes("merge-base") && args.at(-1) !== "refs/remotes/origin/fleet/parent")
      throw new Error("commit absent from branch");
    return gh.runner(file, args);
  };
  const report = await poll(repo, ledger, { runner });
  expect(report.errors).toEqual([]);
  const unit = (await ledger.get(key(1)))!;
  expect(unit.state).toBe(base === "main" ? "pr-open" : "merged");
  expect(unit.secondLookJob?.sha).toBe(base === "main" ? undefined : SHA);
  expect(gh.calls.some(call => call.startsWith("gh pr view") && call.includes("baseRefName"))).toBe(true);
});

test("second look queues one owner per merge commit and rejects duplicate or stale reservations", async () => {
  repo.secondLook = { lanes: ["opus", "astra"] };
  const first = `https://github.com/${SLUG}/pull/41`;
  for (const n of [1, 2]) {
    const prUrl = `https://github.com/${SLUG}/pull/${40 + n}`;
    await ledger.triage(key(n), "take");
    await ledger.dispatch(key(n), { runId: `build-${n}`, host: "box", files: [`file${n}`], leaseMs: 1000,
      route: { lane: "opus", tier: "high", why: "build" } });
    await ledger.finish(key(n), `build-${n}`, { type: "pr-open", prUrl });
    gh.prs.set(prUrl, { state: "MERGED", mergeCommit: { oid: SHA } });
    gh.closed.set(n, { state: "CLOSED" });
  }
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.list()).map(u => u.secondLookJob?.sha)).toEqual([SHA, undefined]);
  const run = { runId: "review", lane: "astra", sha: SHA };
  await expect(ledger.startLook(key(1), first, { ...run, lane: "opus" })).rejects.toThrow("reservation");
  await expect(ledger.startLook(key(1), first, { ...run, lane: "deepseek" })).rejects.toThrow("reservation");
  await ledger.startLook(key(1), first, run);
  await expect(ledger.startLook(key(1), first, { ...run, runId: "duplicate" })).rejects.toThrow("reservation");
  await expect(ledger.finishLook(key(1), "stale", { verdict: "APPROVE" })).rejects.toThrow("run changed");
  await ledger.finishLook(key(1), run.runId, { verdict: "APPROVE" });
  await expect(ledger.startLook(key(1), first, run)).rejects.toThrow("reservation");
});

test("second-look independence is per lane, and a PR with no recorded builder is reviewable", async () => {
  const { independentReviewer } = await import("../lib/ledger");
  expect(independentReviewer(new Set(), "opus")).toBe(true);
  expect(independentReviewer(new Set(["opus"]), "sonnet")).toBe(true);
  expect(independentReviewer(new Set(["opus"]), "opus")).toBe(false);
  expect(independentReviewer(new Set(["sol"]), "astra")).toBe(true);
  expect(independentReviewer(new Set(["astra"]), "astra")).toBe(false);
  expect(independentReviewer(new Set([undefined]), "opus")).toBe(false);
});

test("merge gates are optional, validated and scoped to one repo", () => {
  const settings = (mergeGate: unknown) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [
      { repo: SLUG, clone: gh.clone, mergeGate }, { repo: "acme/other", clone: gh.clone },
    ],
  }, dir).repos;
  const gate = { reviewers: ["Team"], exactHead: true, verdicts: [{ pattern: "^audit: pass", name: "Audit" }], blockingSeverity: ["P[01]", "HIGH"],
    maxRounds: 2, queueDepth: 8, queueReruns: 0, queueEntriesPerDay: 4, verifyChangedTests: false, stalledPasses: 4, stickyBots: ["scanner[bot]"], ignoreBots: ["semgrep-app[bot]"],
    deltaReview: { lane: "sonnet", name: "Release audit" },
    requestReview: { comment: "@codex review", reviewers: ["copilot-pull-request-reviewer[bot]"] },
    commentReviews: [{ author: "review-app[bot]", head: "^### Review of ([0-9a-f]{9})", pass: "^approve" }] };
  const [shop, other] = settings(gate);
  expect(shop!.mergeGate).toEqual(gate);
  const delta = (fallbacks: unknown) => settings({ deltaReview: { ...gate.deltaReview, fallbacks } })[0]!.mergeGate!.deltaReview;
  const routes = [{ lane: "second_lane" }, { model: "high" }];
  expect(delta(routes)).toEqual({ ...gate.deltaReview, fallbacks: routes });
  expect(delta([])).toEqual({ ...gate.deltaReview, fallbacks: [] });
  for (const invalid of [null, "lane", {}, 1]) expect(() => delta(invalid)).toThrow(/deltaReview\.fallbacks must be a list/);
  for (const invalid of [null, [], "second", {}, { lane: "Bad lane" }, { lane: "" }, { lane: "second", model: "third" },
    { lane: "second", typo: true }, { model: 1 }, { model: " " }, { model: "abc\ndef" }, { model: "dynamic/route-a" }])
    expect(() => delta([routes[0], invalid])).toThrow(/deltaReview\.fallbacks\[1\]/);
  expect(() => delta([...routes, { lane: "third" }])).toThrow(/three attempts/);
  expect(other!.mergeGate).toBeUndefined();
  expect(settings({})[0]!.mergeGate).toEqual({});
  expect(settings({ stickyBots: [] })[0]!.mergeGate).toEqual({ stickyBots: [] });
  expect(settings({ maxRounds: 0 })[0]!.mergeGate).toEqual({ maxRounds: 0 });
  for (const requestReview of [{ comment: "@bot check" }, { reviewers: ["Team"] }, { comment: "@bot check", waitMinutes: 0 }, { reviewers: ["Team"], waitMinutes: 45 }])
    expect(settings({ requestReview })[0]!.mergeGate).toEqual({ requestReview });
  expect(settings({ reviewers: [], exactHead: false, blockingSeverity: [] })[0]!.mergeGate)
    .toEqual({ reviewers: [], exactHead: false, blockingSeverity: [] });
  for (const bad of [null, [], false, { reviewers: "Team" }, { reviewers: [""] }, { exactHead: 1 },
    { verifyChangedTests: "false" }, { stalledPasses: 0 }, { stalledPasses: 1.5 }, { stalledPasses: "3" },
    { stickyBots: "scanner" }, { stickyBots: ["two words"] }, { ignoreBots: "scanner" }, { ignoreBots: ["two words"] },
    { maxRounds: -1 }, { maxRounds: 1.5 }, { maxRounds: "2" }, { queueDepth: 0 }, { queueDepth: 1.5 }, { queueDepth: "8" },
    { queueReruns: -1 }, { queueReruns: 1.5 }, { queueReruns: "1" }, { queueEntriesPerDay: 0 }, { queueEntriesPerDay: 2.5 }, { queueEntriesPerDay: "6" },
    ...[null, [], {}, { comment: 1 }, { comment: " " }, { reviewers: "Team" }, { reviewers: [] },
      { reviewers: [""] }, { reviewers: ["two names"] }, { waitMinutes: 30 }, { comment: "@bot check", waitMinutes: -1 },
      { comment: "@bot check", waitMinutes: 1.5 }, { comment: "@bot check", waitMinutes: "30" }].map(requestReview => ({ requestReview })),
    ...[null, [], {}, { name: "Check", lane: "../lane" }, { lane: "opus", name: " " }, { lane: "opus", name: "a\nb" }].map(deltaReview => ({ deltaReview })),
    { blockingSeverity: "P1" }, { blockingSeverity: [null] }, { blockingSeverity: ["("] }, { verdicts: {} },
    ...[null, "pass", {}, { name: " ", pattern: "pass" }, { name: "Audit", pattern: "" },
      { name: "Audit", pattern: "[" }].map(rule => ({ verdicts: [rule] })),
    { commentReviews: {} },
    ...[null, "app", {}, { head: "(a)", pass: "b" }, { author: "two names", head: "(a)", pass: "b" }, { author: "app", pass: "b" },
      { author: "app", head: "(", pass: "b" }, { author: "app", head: "no group", pass: "b" }, { author: "app", head: "(a)" },
      { author: "app", head: "(a)", pass: "[" }].map(rule => ({ commentReviews: [rule] }))])
    expect(() => settings(bad)).toThrow(/mergeGate/);
});

test("dependency discovery is opt-in and validates both filters", async () => {
  const settings = (dependencyPrs: unknown) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone, dependencyPrs }],
  }, dir).repos[0]!;
  expect(settings(undefined).dependencyPrs).toBeUndefined();
  await poll(settings(undefined), ledger, { runner: gh.runner });
  expect(gh.calls.some(c => c.startsWith("gh pr list"))).toBe(false);
  const config = { branchPrefixes: ["deps/", "updates/"], authors: ["release-team"] };
  expect(settings(config).dependencyPrs).toEqual(config);
  for (const bad of [null, {}, { branchPrefixes: [] }, { branchPrefixes: [" "] }, { ...config, authors: "any" }])
    expect(() => settings(bad)).toThrow(/dependencyPrs/);
});

test("match prefix and optional login, dedupe by PR, and reconcile without a backing issue", async () => {
  repo.dependencyPrs = { branchPrefixes: ["deps/", "updates/"], authors: ["Team"] };
  const pr = (number: number, headRefName: string, login: string) => ({
    number, headRefName, author: { login }, url: `https://github.com/${SLUG}/pull/${number}`,
    headRefOid: SHA, files: [{ path: "package.json" }], changedFiles: 1,
  });
  const first = pr(81, "deps/lib", "team"), second = pr(82, "updates/lib", "TEAM");
  gh.open = [first, first, second, pr(83, "feature/deps/lib", "Team"), pr(84, "deps/lib2", "other"),
    { ...pr(85, "deps/fork", "team"), isCrossRepository: true }];
  const run = () => poll(repo, ledger, { runner: gh.runner });
  expect((await run()).triaged.map(r => r.key)).toEqual([key(81), key(82)]);
  expect(await ledger.get(key(81))).toMatchObject({ state: "pr-open", dependencyPr: { prUrl: first.url, head: SHA } });
  expect(takeOrder(await ledger.list())).toEqual([]);
  expect((await run()).triaged).toEqual([]);
  expect(rows()).toHaveLength(2);
  repo.dependencyPrs = { branchPrefixes: ["deps/", "updates/"] };
  expect((await run()).triaged.map(r => r.key)).toEqual([key(84)]);
  gh.open = [];
  gh.prs.set(first.url, { state: "MERGED", mergeCommit: { oid: SHA } });
  gh.prs.set(second.url, { state: "CLOSED" });
  await run();
  expect((await ledger.get(key(81)))?.state).toBe("merged");
  expect((await ledger.get(key(82)))?.state).toBe("closed");
  expect(gh.calls.some(c => c.startsWith("gh issue view"))).toBe(false);
});

const prUrl = (n: number) => `https://github.com/${SLUG}/pull/${n}`;
const openPr = (number: number, body: string, paths = ["apps/web/cart.ts"], extra: { labels?: { name: string }[]; isCrossRepository?: boolean } = {}) => {
  const pr = { state: "OPEN", number, url: prUrl(number), body, headRefName: `feature/${number}`, headRefOid: SHA, isCrossRepository: false,
    labels: [], files: paths.map(path => ({ path })), changedFiles: paths.length, ...extra };
  gh.prs.set(pr.url, pr);
  return pr;
};
async function adopt(...args: string[]) {
  writeFileSync(join(dir, "fleet-repos.json"), JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 120, digestAt: "18:00", repos: [repo] } }));
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  const out: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => { out.push(line); });
  const err = spyOn(console, "error").mockImplementation((line: string) => { out.push(line); });
  try {
    return { code: await orchestrateCli(["adopt", ...args], gh.runner), out: out.join("\n") };
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
}

test("adopt keys a PR by --issue, else the first issue its body links, else the PR, with the PR's files", async () => {
  gh.issues = [issue(5, "Cart", done), issue(6, "Orders", done)];
  openPr(40, "Fixes #5, and refs #6.", ["apps/web/cart.ts", "apps/web/cart.test.ts"]);
  openPr(41, "Refs #5", ["apps/api/orders.ts"]);
  openPr(42, "Tidy the README", ["README.md"]);
  expect(await adopt(key(40))).toEqual({ code: 0, out: `${key(5)} adopted ${prUrl(40)}; the next pass tends it` });
  expect((await adopt(prUrl(41), "--issue", key(6))).code).toBe(0);
  expect((await adopt(prUrl(42))).code).toBe(0);
  expect(await ledger.get(key(5))).toMatchObject({ state: "pr-open", triage: { verdict: "take" },
    dependencyPr: { prUrl: prUrl(40), head: SHA, branch: "feature/40", files: ["apps/web/cart.ts", "apps/web/cart.test.ts"], principal: true } });
  expect((await ledger.get(key(6)))?.dependencyPr).toMatchObject({ prUrl: prUrl(41), files: ["apps/api/orders.ts"] });
  expect((await ledger.get(key(42)))?.dependencyPr).toMatchObject({ prUrl: prUrl(42), files: ["README.md"] });
  expect((await ledger.list()).map(u => u.key)).toEqual([key(5), key(6), key(42)]);
  expect((await adopt(key(40), "--issue", "other/shop#5")).code).toBe(2);
  expect(gh.calls.some(c => c.startsWith("gh pr list"))).toBe(false);
});

test("adopt takes over an issue whose work has not started, and refuses one already building", async () => {
  gh.issues = [issue(5, "Cart", done), issue(6, "Orders", done)];
  openPr(40, "Fixes #5");
  openPr(41, "Fixes #6");
  await ledger.triage(key(5), "blocked", { reason: "too broad", attempt: { command: "gh issue view 5", output: "three apps" } });
  await ledger.triage(key(6), "take");
  await ledger.dispatch(key(6), { runId: "build", host: "box", leaseMs: 1000 });
  expect((await adopt(key(40))).code).toBe(0);
  expect(await ledger.get(key(5))).toMatchObject({ state: "pr-open", triage: { verdict: "take", reason: `Adopted ${prUrl(40)} on the principal's word` } });
  expect(await adopt(key(41))).toEqual({ code: 1, out: `${key(6)} cannot be adopted while dispatched` });
  expect((await ledger.get(key(6)))?.state).toBe("dispatched");
});

test("adopting a PR already tracked changes nothing and says so", async () => {
  gh.issues = [issue(5, "Cart", done)];
  openPr(40, "Fixes #5");
  openPr(43, "Fixes #5");
  await ledger.triage(key(7), "take");
  await ledger.dispatch(key(7), { runId: "build", host: "box", leaseMs: 1000 });
  await ledger.finish(key(7), "build", { type: "pr-open", prUrl: prUrl(43) });
  expect((await adopt(key(40))).code).toBe(0);
  const before = rows().length;
  gh.calls = [];
  for (const [ref, unit] of [[prUrl(40), key(5)], [key(43), key(7)]] as const)
    expect(await adopt(ref)).toEqual({ code: 0, out: expect.stringContaining(`already tracked as ${unit}`) });
  expect(rows()).toHaveLength(before);
  expect(gh.calls).toEqual([]);
});

test("adopt holds off-limits paths and hold labels with the reason, and refuses forks and closed PRs", async () => {
  repo.offLimits = ["src/auth"];
  gh.issues = [issue(5, "Cart", done, { labels: ["on-hold"] })];
  openPr(50, "Session fix", ["src/auth/session.ts", "README.md"]);
  openPr(51, "Bump", ["package.json"], { labels: [{ name: "ON-HOLD" }] });
  openPr(52, "From a fork", ["README.md"], { isCrossRepository: true });
  openPr(53, "Fixes #5", ["README.md"]);
  gh.prs.set(prUrl(54), { ...openPr(54, "Done"), state: "MERGED" });
  expect(await adopt(key(50))).toEqual({ code: 0, out: `${key(50)} held: ${prUrl(50)} off-limits paths: src/auth/session.ts` });
  expect(await ledger.get(key(50))).toMatchObject({ state: "held", note: { reason: `${prUrl(50)} off-limits paths: src/auth/session.ts`, prUrl: prUrl(50) } });
  expect((await adopt(key(51))).code).toBe(0);
  expect(await ledger.get(key(51))).toMatchObject({ state: "held", note: { reason: `${prUrl(51)} hold label ON-HOLD` } });
  expect((await adopt(key(53))).code).toBe(0);
  expect(await ledger.get(key(5))).toMatchObject({ state: "held", note: { reason: `${prUrl(53)} hold label on-hold` } });
  expect(await adopt(key(52))).toEqual({ code: 1, out: expect.stringContaining("fork") });
  expect(await adopt(key(54))).toEqual({ code: 1, out: `${prUrl(54)} is merged, not open` });
  gh.closed.set(6, { state: "CLOSED" });
  openPr(55, "Fixes #6");
  expect(await adopt(key(55))).toEqual({ code: 1, out: `${key(6)} is not an open issue` });
  expect((await ledger.list()).map(u => u.key)).toEqual([key(50), key(51), key(5)]);
});

test("an adopted PR stays tended through head moves and holds, and its merge verifies the linked issue", async () => {
  gh.issues = [issue(5, "Coupon ignored", done)];
  const pr = openPr(40, "Refs #5. See apps/web/coupon.spec.ts");
  expect((await adopt(key(40))).code).toBe(0);
  const run = () => poll(repo, ledger, { runner: gh.runner });
  expect(await run()).toMatchObject({ triaged: [], reconciled: [], held: [], errors: [] });
  expect((await ledger.get(key(5)))?.state).toBe("pr-open");
  pr.headRefOid = "d".repeat(40);
  await run();
  expect((await ledger.get(key(5)))?.dependencyPr).toMatchObject({ head: pr.headRefOid, principal: true });
  repo.offLimits = ["apps/web"];
  expect((await run()).reconciled).toEqual([{ key: key(5), to: "held", reason: `${prUrl(40)} off-limits paths: apps/web/cart.ts` }]);
  repo.offLimits = [];
  expect((await run()).reconciled).toEqual([{ key: key(5), to: "pr-open", reason: "Adopted PR hold lifted" }]);
  gh.merged = [{ number: 40, url: prUrl(40), title: "Keep the coupon", body: pr.body }];
  gh.prs.set(prUrl(40), { state: "MERGED", mergeCommit: { oid: SHA }, files: [{ path: "apps/web/cart.ts" }] });
  await run();
  const unit = (await ledger.get(key(5)))!;
  expect(unit.triage).toMatchObject({ verdict: "verify", verifyPr: prUrl(40) });
  expect(unit.dependencyPr).toBeUndefined();
});

test("an adopted PR is not dropped when dependency discovery is off, nor taken over by it", async () => {
  openPr(60, "Bump the SDK", ["package.json"]);
  expect((await adopt(key(60))).code).toBe(0);
  const run = () => poll(repo, ledger, { runner: gh.runner });
  await run();
  expect((await ledger.get(key(60)))?.state).toBe("pr-open");
  repo.dependencyPrs = { branchPrefixes: ["feature/"] };
  gh.open = [{ number: 60, url: prUrl(60), headRefName: "feature/60", headRefOid: SHA, files: [{ path: "package.json" }] }];
  await run();
  expect((await ledger.get(key(60)))?.dependencyPr?.principal).toBe(true);
  gh.prs.set(prUrl(60), { state: "CLOSED" });
  gh.open = [];
  await run();
  expect((await ledger.get(key(60)))?.state).toBe("closed");
});

test("older updates are discovered beyond the first list limit", async () => {
  repo.dependencyPrs = { branchPrefixes: ["deps/"] };
  gh.open = Array.from({ length: 501 }, (_, i) => ({
    number: 501 - i, url: `https://github.com/${SLUG}/pull/${501 - i}`, headRefName: i === 500 ? "deps/lib" : `feature/${i}`,
    headRefOid: SHA, files: [{ path: "package.json" }],
  }));
  expect((await poll(repo, ledger, { runner: gh.runner })).triaged.map(r => r.key)).toEqual([key(1)]);
});

test("a PR already tracked by an issue keeps its original unit", async () => {
  const url = `https://github.com/${SLUG}/pull/90`;
  repo.dependencyPrs = { branchPrefixes: ["deps/"] };
  gh.open = [{ number: 90, url, headRefName: "deps/tool", headRefOid: SHA, files: [{ path: "manifest.json" }] }];
  gh.issues = [issue(1, "Upgrade", done)];
  await ledger.triage(key(1), "take");
  await ledger.dispatch(key(1), { runId: "upgrade", host: "builder", leaseMs: 1000 });
  await ledger.finish(key(1), "upgrade", { type: "pr-open", prUrl: url });
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.list()).map(u => u.key)).toEqual([key(1)]);
});

test("truncated lists need all paths at the listed head, including the source of a rename", async () => {
  const url = `https://github.com/${SLUG}/pull/90`;
  repo.dependencyPrs = { branchPrefixes: ["deps/"] };
  repo.offLimits = ["auth"];
  gh.open = [{ number: 90, url, headRefName: "deps/sdk", headRefOid: SHA, files: [{ path: "package.json" }], changedFiles: 2 }];
  gh.prs.set(url, { state: "OPEN", headRefOid: SHA });
  const run = () => poll(repo, ledger, { runner: gh.runner });
  gh.changedPaths = [["package.json", null], ["sdk.ts", "auth/session.ts"]];
  expect((await run()).held[0]?.reason).toContain("auth/session.ts");
  gh.changedPaths[1] = ["sdk.ts", null];
  gh.prs.set(url, { state: "OPEN", headRefOid: "d".repeat(40) });
  expect((await run()).held[0]?.reason).toContain("incomplete");
  expect(await ledger.list()).toEqual([]);
  gh.prs.set(url, { state: "OPEN", headRefOid: SHA });
  await run();
  expect((await ledger.get(key(90)))?.dependencyPr?.files).toEqual(["package.json", "sdk.ts"]);
});

test("held paths and labels are listed every pass and reconsidered when clear", async () => {
  repo.dependencyPrs = { branchPrefixes: ["updates/"] };
  repo.offLimits = ["src/auth", ".github/workflows/release.yml"];
  const pr = { number: 71, url: `https://github.com/${SLUG}/pull/71`, headRefName: "updates/sdk", headRefOid: SHA,
    files: [{ path: "src/auth/token.ts" }, { path: ".github/workflows/release.yml" }] };
  gh.open = [pr, { ...pr, number: 72, url: pr.url.slice(0, -1) + "2", files: [{ path: "runtime" }], labels: [{ name: "ON-HOLD" }] }];
  const run = () => poll(repo, ledger, { runner: gh.runner });
  for (let pass = 0; pass < 2; pass++) {
    expect((await run()).held).toEqual([
      { key: key(71), reason: expect.stringContaining("src/auth/token.ts, .github/workflows/release.yml") },
      { key: key(72), reason: expect.stringContaining("ON-HOLD") },
    ]);
    expect(await ledger.list()).toEqual([]);
  }
  pr.files = [{ path: "src/authors.ts" }, { path: ".github/workflows/ci.yml" }];
  await run();
  expect((await ledger.get(key(71)))?.state).toBe("pr-open");
  repo.offLimits.push("src/authors.ts");
  await run();
  expect((await ledger.get(key(71)))?.state).toBe("held");
  repo.offLimits.pop();
  await run();
  expect((await ledger.get(key(71)))?.state).toBe("pr-open");
  expect(await ledger.list()).toHaveLength(1);
});

test("a poll lists each configured repo's open issues and records one verdict per issue", async () => {
  gh.issues = [
    issue(1, "Coupon ignored in `cartTotal`", `The cart drops coupons.\n\n${done}`),
    issue(2, "Crash in `orderTotal`", `Already handled.\n\n${done}`),
    issue(3, "Something is slow", "No code named."),
  ];
  gh.merged = [{ number: 40, url: `https://github.com/${SLUG}/pull/40`, title: "Guard orderTotal", body: "Fixes #2" }];
  const report = await poll(repo, ledger, { runner: gh.runner });
  expect(report.open).toBe(3);
  expect(report.triaged.map(r => [r.key, r.verdict])).toEqual([[key(1), "take"], [key(2), "verify"], [key(3), "blocked"]]);
  expect(rows().filter(r => r.type === "triage")).toHaveLength(3);
  expect((await ledger.get(key(3)))!.triage).toMatchObject({ verdict: "blocked", reason: "the issue names no code string to locate" });
  expect((await ledger.get(key(3)))!.triage.attempt!.command).toContain("rev-parse origin/main");

  // A second poll triages nothing again: one verdict per issue.
  const again = await poll(repo, ledger, { runner: gh.runner });
  expect(again.triaged).toEqual([]);
  expect(rows().filter(r => r.type === "triage")).toHaveLength(3);
});

test("a poll fetches origin/main first, skips bare-word spans as keys, and one failed issue read leaves the rest triaged", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", `Uses \`Set\` and \`entries\` at \`:392\`.\n\n${done}`), issue(2, "Crash in `orderTotal`", done)];
  const runner: Runner = async (file, args, cwd) => {
    if (file === "gh" && args.join(" ").includes("--search 2 ")) throw new Error("gh search timed out");
    return gh.runner(file, args, cwd);
  };
  const report = await poll(repo, ledger, { runner });
  expect(gh.fetches).toBe(1);
  expect(report.triaged.map(r => r.key)).toEqual([key(1)]);
  expect(report.errors).toEqual([{ key: key(2), reason: "gh search timed out" }]);
  expect(await ledger.get(key(2))).toBeUndefined();
  expect(keyStrings("`Set` `entries` `:392` `cartTotal` `a.b()`")).toEqual(["cartTotal", "a.b()"]);
  // org/project#101: a Windows-style path key made git grep -F fail with a PCRE2 \E error.
  expect(keyStrings("`Data\\Folder\\File.txt` and `Data\\Folder\\Report.txt`").some(k => k.includes("\\"))).toBe(false);
});

test("locate drops keys that hit 3+ areas and prefers code over docs; spans are counted by apps/x, not the priority list", () => {
  const hits = [
    "origin/main:apps/a/.gitignore:1:node_modules", "origin/main:apps/b/.gitignore:1:node_modules", "origin/main:apps/c/.gitignore:1:node_modules",
    "origin/main:apps/app-a/worker/zip.ts:9:inspectArchive(", "origin/main:apps/app-a/docs/zip.md:3:inspectArchive(",
  ];
  expect(locate(["node_modules", "inspectArchive("], hits)).toEqual(["apps/app-a/worker/zip.ts"]);
  expect(areaOf("packages/untrusted-file/src/index.ts")).toBe("packages/untrusted-file");
  const mapHits = ["origin/main:apps/web/cart.ts:4:cartTotal(", "origin/main:packages/map/map.json:9:cartTotal("];
  expect(locate(["cartTotal("], mapHits)).toEqual(["apps/web/cart.ts", "packages/map/map.json"]);
  expect(locate(["cartTotal("], mapHits, ["packages/map"])).toEqual(["apps/web/cart.ts"]);
  expect(areaOf("README.md")).toBe("(root)");
});

test("a take on an off-limits path is blocked by code; others stand only on the model's yes; a failed judge is not a take", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", `See apps/web/cart.ts.\n\n${done}`)];
  const take = { verdict: "take" as const, reason: "rule", files: ["apps/web/cart.ts"], doneCheck: "x" };
  const input = { issue: gh.issues[0]!, gathered: {} as never, repo: { ...repo, offLimits: ["apps/web"] } };
  let asked = 0;
  const yes = async () => { asked++; return { take: true, reason: "one fix" }; };
  expect(await confirmed(() => take, yes)(input)).toMatchObject({ verdict: "blocked", reason: "touches off-limits paths: apps/web/cart.ts" });
  expect(asked).toBe(0);
  const open = { ...input, repo };
  expect(await confirmed(() => take, yes)(open)).toMatchObject({ verdict: "take", reason: "rule; judge: one fix" });
  expect(await confirmed(() => take, async () => ({ take: false, reason: "waits on the owner" }))(open)).toEqual({ verdict: "blocked", reason: "judge: waits on the owner" });
  expect((await confirmed(() => take, async () => { throw new Error("gateway 502"); })(open)).verdict).toBe("blocked");
  const confirm = modelConfirm(async () => "here you go {\"take\": false, \"reason\": \"bundles three changes\"}");
  expect(await confirm({ ...open, judged: take })).toEqual({ take: false, reason: "bundles three changes" });
  await expect(modelConfirm(async () => "{\"take\": \"yes\"}")({ ...open, judged: take })).rejects.toThrow("lacks take/reason");
  const prompts: string[] = [];
  const seen = modelConfirm(async (_s, p) => { prompts.push(p); return "{\"take\": true, \"reason\": \"owner decided\"}"; });
  await seen({ ...open, judged: { ...take, override: { reason: "Owner: adopt the shared normalizer, no backfill", judged: "blocked" } } });
  await seen({ ...open, judged: take });
  expect(prompts[0]).toContain("Decision recorded by the supervising session (settles any wait on the owner it covers): Owner: adopt the shared normalizer, no backfill");
  expect(prompts[1]).not.toContain("Decision recorded");
});

test("take carries the merged-PR search, the origin/main read, files and a done check", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", `See apps/web/cart.ts.\n\n${done}`)];
  gh.merged = [{ number: 9, url: `https://github.com/${SLUG}/pull/9`, title: "Mentions #12 only", body: "Related to #12" }];
  await poll(repo, ledger, { runner: gh.runner });
  const unit = (await ledger.get(key(1)))!;
  expect(unit.state).toBe("triaged");
  const evidence = unit.triage.evidence!;
  expect(evidence.prSearch.command).toBe(`gh pr list --repo ${SLUG} --state merged --search 1 in:title,body`);
  expect(evidence.prSearch.output).toBe("1 merged PR(s) matched the search; none closes #1");
  expect(evidence.mainRead.command).toContain(`grep -n -I -F --max-count 3 -e cartTotal -e apps/web/cart.ts origin/main`);
  expect(evidence.mainRead.output).toContain(`origin/main ${SHA}`);
  expect(evidence.mainRead.output).toContain("origin/main:apps/web/cart.ts:1:export function cartTotal() {");
  expect(evidence.files).toEqual(["apps/web/cart.ts", "apps/web/checkout.ts"]);
  expect(evidence.doneCheck).toBe("The cart total includes the coupon.");
  expect(unit.triage.rank).toBe(0);
});

test("a feedback issue no key string locates is taken on the judge model's word, from files in the area its title names", async () => {
  repo.feedback = { label: "feedback", titlePrefix: "^\\[([^\\]]+)\\]" };
  gh.tree["apps/web/coupon-label.ts"] = "export const couponLabel = (amount) => formatMoney(amount);";
  gh.tree["apps/api/coupon.ts"] = "export const coupon = (amount) => amount;";
  gh.issues = [
    issue(1, "[Web] Coupon label shows the amount as money", "The coupon reads as a price.\n\nExpected: the coupon label reads as a percent.", { labels: ["feedback"] }),
    issue(2, "[Web] Coupon label overlaps the total", "It overlaps.\n\nExpected: no overlap.", { labels: ["feedback"] }),
  ];
  gh.merged = [{ number: 9, url: `https://github.com/${SLUG}/pull/9`, title: "Space the coupon label", body: "Fixes #2" }];
  const prompts: string[] = [];
  const judge = confirmed(defaultJudge, modelConfirm(async (system, prompt) => {
    prompts.push(`${system}\n${prompt}`);
    return JSON.stringify({ take: true, reason: "one label format fix", files: ["apps/web/coupon-label.ts"] });
  }), "high");
  await poll(repo, ledger, { runner: gh.runner, judge, judgeModel: "high" });
  const unit = (await ledger.get(key(1)))!;
  expect(unit.triage).toMatchObject({ verdict: "take", evidence: { files: ["apps/web/coupon-label.ts"], doneCheck: "the coupon label reads as a percent." } });
  expect(unit.triage.reason).toContain("judge: one label format fix");
  expect(unit.triage.evidence!.mainRead.output).toContain("feedback area apps/web:");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("App area: apps/web");
  const candidates = /best match first: (.*)/.exec(prompts[0]!)![1]!.split(", ");
  expect(candidates[0]).toBe("apps/web/coupon-label.ts");
  expect(candidates.every(file => file.startsWith("apps/web/"))).toBe(true);
  expect((await ledger.get(key(2)))!.triage.reason).toContain(`merged https://github.com/${SLUG}/pull/9 refs this issue`);
});

test("a backticked label found only in a test leads the judge to the component rendering it in lowercase", async () => {
  repo.feedback = { label: "feedback" };
  const component = "apps/web/pages/Editor.tsx";
  gh.tree["apps/web/pages/Editor.test.tsx"] = 'expect(label).toHaveTextContent("Gross Margin");';
  gh.tree[component] = "<span>gross margin</span>";
  gh.issues = [issue(1, "The `Gross Margin` label is too low", "Expected: Align the label with the total.", { labels: ["feedback", "web"] })];
  let prompt = "";
  const judge = confirmed(defaultJudge, modelConfirm(async (_, text) => {
    prompt = text;
    return JSON.stringify({ take: true, reason: "The editor renders the label", files: [component] });
  }), "judge-x");
  await poll(repo, ledger, { runner: gh.runner, judge, judgeModel: "judge-x" });
  const candidates = /best match first: (.*)/.exec(prompt)![1]!.split(", ");
  expect(candidates[0]).toBe(component);
  expect(candidates.at(-1)).toBe("apps/web/pages/Editor.test.tsx");
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "take", evidence: { files: [component] } });
});

test("without a judge model, or without the feedback label, an unlocated issue stays blocked as before", async () => {
  repo.feedback = { label: "feedback", titlePrefix: "^\\[([^\\]]+)\\]" };
  gh.issues = [issue(1, "[Web] Coupon label shows the amount as money", `The coupon reads as a price.\n\n${done}`, { labels: ["feedback"] }),
    issue(2, "[Web] Coupon label shows the amount as money", `The coupon reads as a price.\n\n${done}`)];
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "blocked", reason: "the issue names no code string to locate" });
  expect((await ledger.get(key(2)))!.triage).toMatchObject({ verdict: "blocked", reason: "the issue names no code string to locate" });
  expect(() => parseOrchestrate({ pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone, feedback: { titlePrefix: "^\\[" } }] }, dir)).toThrow(/feedback/);
  expect(() => parseOrchestrate({ pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone, feedback: { label: "feedback", titlePrefix: "([" } }] }, dir)).toThrow(/titlePrefix/);
  expect(parseOrchestrate({ pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone, feedback: { label: " feedback " } }] }, dir).repos[0]!.feedback)
    .toEqual({ label: "feedback" });
});

test("feedback areas default to apps/* and packages/*, and a repo can name its own workspace directories", async () => {
  gh.tree["services/billing/invoice-total.ts"] = "export const invoiceTotal = (lines) => lines.reduce((sum, line) => sum + line.amount, 0);";
  gh.tree["web/invoice-view.tsx"] = "export const InvoiceView = () => <span>Invoice total</span>;";
  const asked: Issue = { repo: SLUG, number: 1, title: "[Billing] Invoice total skips the discount", body: "The invoice total ignores the discount.",
    labels: ["feedback"], createdAt: "2026-12-01T00:00:00Z", url: `https://github.com/${SLUG}/issues/1` };
  repo.feedback = { label: "feedback", titlePrefix: "^\\[([^\\]]+)\\]" };
  expect((await gather(asked, repo, gh.runner)).feedback).toMatchObject({ files: [] });
  expect((await gather(asked, repo, gh.runner)).feedback!.area).toBeUndefined();
  const areas = { ...repo, areas: ["services/*", "web"] };
  const billing = (await gather(asked, areas, gh.runner)).feedback!;
  expect(billing.area).toBe("services/billing");
  expect(billing.files).toEqual(["services/billing/invoice-total.ts"]);
  expect((await gather({ ...asked, title: "[Web] Invoice total skips the discount" }, areas, gh.runner)).feedback!.area).toBe("web");
});

/** A feedback widget's report: what the tester wrote, then the metadata the widget appends after a horizontal rule. */
const widgetReport = (said: string, n: number) => [said, "", "---", "",
  "**Reported by** tester@google.com  ", "**App** `app-a` at `0a1b2c3d4e5f`  ", "**Page** https://app-a.google.com/  ", "**Viewport** 1912×914  ",
  `**Session** \`s-${n}\`  `, `**Report** \`r-${n}\`  `, "", "**Artifacts** (login required)",
  `- [snapshot.svg](https://feedback.google.com/artifact/r-${n}/snapshot.svg)`, `- [console.json](https://feedback.google.com/artifact/r-${n}/console.json)`, "",
  "<details><summary>Console (0)</summary>", "", "```json", "[]", "```", "", "</details>", "",
  "<details><summary>Network (1)</summary>", "", "```json", JSON.stringify([{ method: "PUT", path: "/api/orders/1001", status: 200 }]), "```", "", "</details>"].join("\n");
const widgetIssue = (number: number, said: string): Issue => ({ repo: SLUG, number, title: `[feedback] app-a: ${said.length > 80 ? `${said.slice(0, 80)}…` : said}`,
  body: widgetReport(said, number), labels: ["feedback"], createdAt: "2026-12-01T00:00:00Z", url: `https://github.com/${SLUG}/issues/${number}` });

/** An app laid out like the one the widget reports came from: its UI, server reports, lib helpers, e2e specs, scripts and a label schema. */
function widgetApp() {
  repo.feedback = { label: "feedback", titlePrefix: "^\\[feedback\\]\\s*([\\w-]+):\\s*" };
  // Code that mentions the words testers and the widget use without rendering what the tester saw.
  const chatter = "// reported by the console: session, viewport, network and snapshot; forced and required; others take a different location; " +
    "the order report for billing, packing and dispatch; header label; click back to the order; multiple orders commonly; great";
  Object.assign(gh.tree, {
    "apps/app-a/src/components/orders/OrderHeader.tsx": 'export const OrderHeader = ({ order }) => <header className="order-header">\n  <span className="np-label">Net Profit</span>\n</header>;',
    "apps/app-a/src/components/orders/OrderTabs.tsx": 'export const tabs = ["Quote", "All", "Prep", "Assembly", "Packing/Dispatch", "Billing"];',
    "apps/app-a/src/components/orders/SkuInput.tsx": '<label htmlFor="sku">SKU</label>\n<input id="sku" onChange={e => onChange(e.target.value.replace(/\\D/g, ""))} />',
    "apps/app-a/src/components/layout/TopBar.tsx": '<button aria-label="Support chat" className="fab" />\n<button aria-label="Side navigation" />',
    "apps/app-a/src/pages/reports/Aging.tsx": "<h1>Overdue Report</h1>\n{rows.map(row => <Link to={`/orders/${row.id}`}>{row.ref}</Link>)}",
    "apps/app-a/src/pages/orders/BillingTab.tsx": "<OrderHeader order={order} />\n<h2>Billing</h2>",
    "apps/app-a/src/styles/order-header.css": ".np-label { float: right; }",
    "apps/app-a/server/reports/usage-events.ts": `${chatter}\nexport const usageEvents = [];`,
    "apps/app-a/server/reports/order-report.ts": `${chatter}\nexport const orderReport = () => [];`,
    "apps/app-a/server/reports/billing-location.ts": `${chatter}\nexport const billingByLocation = () => [];`,
    "apps/app-a/server/reports/packing-dispatch.ts": `${chatter}\nexport const packing = () => [];`,
    "apps/app-a/server/reports/overdue.ts": "// orders past due for the overdue report\nexport const overdue = 'select id from orders';",
    "apps/app-a/server/orders/sku.ts": "export const normalizeSku = (sku: string) => sku.replace(/-/g, '');",
    "apps/app-a/src/lib/validate.ts": `${chatter}\nexport const validate = () => true;`,
    "apps/app-a/src/lib/session-expiry.ts": `${chatter}\nexport const sessionExpiry = 0;`,
    "apps/app-a/src/lib/report-links.ts": `${chatter}\nexport const reportLinks = [];`,
    "apps/app-a/src/schema/label-schema.ts": `${chatter}\nexport const labels = {};`,
    "apps/app-a/scripts/backfill-report-numbers.ts": `${chatter}\nbackfill();`,
    "apps/app-a/scripts/relabel-headers.ts": `${chatter}\nrelabel();`,
    "apps/app-a/e2e/order-header.spec.ts": `${chatter}\ntest("Net Profit sits in the header", () => {});`,
    "apps/app-a/e2e/overdue-report.spec.ts": `${chatter}\ntest("Overdue Report links open the order", () => {});`,
    "apps/app-a/e2e/support-chat.spec.ts": `${chatter}\ntest("Support chat stays put", () => {});`,
    "apps/app-a/e2e/session.spec.ts": `${chatter}\ntest("session", () => {});`,
    "apps/app-a/docs/labels.md": "The Net Profit label and the Overdue Report heading.",
    "apps/app-b/src/components/Header.tsx": "<span>Net Profit</span><button aria-label=\"Support chat\" />",
  });
}

test("the widget reports' candidates hold the file a person would edit, led by UI files that hold the text the tester saw", async () => {
  widgetApp();
  const cases = [
    { said: "SKU's were forced to be 1230045 and 1230046 which should be 12-30045 or 12-30046",
      file: "apps/app-a/src/components/orders/SkuInput.tsx", text: ["SKU"], data: true },
    { said: "Net Profit label in the header is in a different location on the billing tab than the packing/dispatch tab (and all the others)",
      file: "apps/app-a/src/components/orders/OrderHeader.tsx", text: ["Net Profit", "billing", "packing/dispatch"] },
    { said: "The Support chat icon in the top right moves on every tab (quote, all, prep, assembly, packing, billing).  it should be consistent and fixed to the top right by the side navigation button.",
      file: "apps/app-a/src/components/layout/TopBar.tsx", text: ["Support chat", "side navigation"] },
    { said: "When I click an order from the overdue report, it takes me to the order - which is great!  But I commonly need to go into multiple orders and I need a way to get back to the overdue report.  The same would hold true for any report that gives me a link to an order, invoice, purchase order, etc - I need to be able to get back to the report.  If you can't navigate me back, how about opening it in a new tab.",
      file: "apps/app-a/src/pages/reports/Aging.tsx", text: ["overdue"] },
  ];
  for (const [i, c] of cases.entries()) {
    const gathered = await gather(widgetIssue(i + 1, c.said), repo, gh.runner);
    const { area, files, text, ui } = gathered.feedback!;
    expect(gathered.mainRead.files).toEqual([]);
    expect(area).toBe("apps/app-a");
    expect(files).toContain(c.file);
    expect(text).toEqual(c.text);
    expect(ui).toBeUndefined();
    expect(files.every(file => file.startsWith("apps/app-a/") && !file.endsWith(".md"))).toBe(true);
    // Unless the issue is about data, no test or server file ranks above the UI file.
    if (!c.data) expect(files.slice(0, files.indexOf(c.file) + 1).every(uiPath)).toBe(true);
    expect(gathered.mainRead.output).toContain(`feedback area apps/app-a: `);
    expect(gathered.mainRead.output).toContain("grep -n -I -i -E --max-count 20 -e ");
  }
});

test("without the tester's text on main, the judge may name any UI file the area holds, and nothing outside it", async () => {
  widgetApp();
  gh.tree["apps/app-a/src/components/layout/StickyBar.tsx"] = "export const StickyBar = () => <div className=\"sticky\" />;";
  const said = "Everything jumps around while scrolling down.\n\nExpected: nothing moves while scrolling.";
  gh.issues = [{ ...widgetIssue(1, said), labels: ["feedback"] }, { ...widgetIssue(2, said), labels: ["feedback"] }];
  const prompts: string[] = [];
  const named: Record<number, string[]> = {
    1: ["apps/app-a/src/components/layout/StickyBar.tsx", "apps/app-b/src/components/Header.tsx", "apps/app-a/src/components/layout/Ghost.tsx"],
    2: ["apps/app-b/src/components/Header.tsx", "apps/app-a/src/components/layout/Ghost.tsx", "apps/app-a/docs/labels.md"],
  };
  const judge = confirmed(defaultJudge, modelConfirm(async (_, prompt) => {
    prompts.push(prompt);
    return JSON.stringify({ take: true, reason: "the sticky bar shifts", files: named[Number(/#(\d+):/.exec(prompt)![1])] });
  }), "high");
  await poll(repo, ledger, { runner: gh.runner, judge, judgeModel: "high" });
  const listed = /Other UI files in that area on origin\/main: (.*)/.exec(prompts[0]!)![1]!.split(", ");
  const candidates = /best match first: (.*)/.exec(prompts[0]!)![1]!.split(", ");
  expect(listed).toContain("apps/app-a/src/components/layout/StickyBar.tsx");
  expect(candidates).not.toContain("apps/app-a/src/components/layout/StickyBar.tsx");
  expect(listed.every(file => file.startsWith("apps/app-a/") && uiPath(file))).toBe(true);
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "take", evidence: { files: ["apps/app-a/src/components/layout/StickyBar.tsx"] } });
  expect((await ledger.get(key(2)))!.triage).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("without naming 1 to 8 of the candidate files") });
  expect((await ledger.get(key(1)))!.triage.evidence!.mainRead.output).toContain("other UI path(s) listed");
});

test("dry poll drafts from the thread, confirms, and dispatches a previously blocked issue once", async () => {
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ orchestrate: { pollIntervalSec: 120, digestAt: "18:00", judgeModel: "medium", repos: [repo] } }));
  gh.issues = [issue(1, "Fix coupon handling in `cartTotal`", "The cart drops coupons.")];
  gh.threads.set(1, { ...gh.issues[0]!, url: "https://github.com/owner/name/issues/1", author: { login: "ana" },
    createdAt: "2026-12-01", comments: [{ author: { login: "ben" }, createdAt: "2026-12-02", body: "Only with two coupons." }] });
  await ledger.triage(key(1), "blocked", { reason: "the issue states no done condition",
    attempt: { command: "gh issue view 1", output: "no Done when, Acceptance or Expected section" } });
  const check = "Apply both coupons in cartTotal and assert in a cart test that both discounts reduce the total.";
  const prompts: string[] = [];
  const inference = spyOn(await import("../lib/judge-model"), "judgeInfer").mockImplementation(() => async (system, prompt) => {
    prompts.push(system + "\n" + prompt);
    return JSON.stringify(prompts.length === 1 ? { doneCheck: check } : { take: true, reason: "one fix" });
  });
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    for (let i = 0; i < 2; i++) expect(await orchestrateCli(["poll", "--dry"], gh.runner)).toBe(0);
  } finally {
    inference.mockRestore();
    log.mockRestore();
  }
  expect(prompts).toHaveLength(2);
  for (const text of [gh.issues[0]!.title, gh.issues[0]!.body, "Only with two coupons.", "one testable sentence"])
    expect(prompts[0]).toContain(text);
  expect(prompts[1]).toContain(`Done check: ${check}`);
  expect(prompts[1]).toContain("Only with two coupons.");
  expect(prompts[1]).toContain("testable result");
  expect(ledger.peek()[0]!.triage).toMatchObject({ verdict: "take", evidence: { doneCheck: check, doneCheckSource: "drafted" } });
  const { deps, placed } = dispatchDeps();
  await dispatchReady(ledger, 1, now, deps);
  expect(placed[0]!.brief).toContain(`Done check (drafted by Fleet): ${check}`);
});

test("concurrent PR evidence labels only the run with a drafted check", async () => {
  gh.issues = [issue(1, "Test discounts in `cartTotal`", ""), issue(2, "Fix `orderTotal` rounding", "Expected: Round once.")];
  gh.threads.set(1, { ...gh.issues[0]!, url: "https://github.com/owner/name/issues/1", author: { login: "ana" },
    createdAt: "2026-12-01", comments: [] });
  const check = "Add a cartTotal test asserting that a ten percent coupon reduces 100 to 90.";
  const draft = modelDraft(async () => JSON.stringify({ doneCheck: check }), gh.runner);
  const judge = confirmed(defaultJudge, async () => ({ take: true, reason: "one fix" }), "medium", draft);
  await poll(repo, ledger, { runner: gh.runner, judgeModel: "medium", judge });
  expect(gh.calls.filter(c => c.startsWith("gh issue view"))).toEqual([`gh issue view 1 --repo ${SLUG} --json comments`]);
  const body = "## Pre-PR quality gates\n";
  const runs = [];
  for (const unit of ledger.peek()) {
    const runId = `worker-${runs.length + 1}`, files = unit.triage.evidence!.files;
    await ledger.dispatch(unit.key, { runId, host: "box", files, leaseMs: 60_000 });
    runs.push({ runId, files });
  }
  const bodies = await Promise.all(runs.map(({ runId, files }, i) =>
    withRunEvidence(ledger, join(dir, runId), async () => {
      await Promise.resolve();
      const head = String(i + 1).repeat(40);
      recordEvidence({ repo: SLUG, base: "main", base_sha: SHA, head, files, quality: {
        at: new Date(now).toISOString(), ok: true, patch_sha256: head, pr_body: body,
        review: { status: "reviewed", builder: "openai", verdict: "pass", changedLines: 2, findings: [], counts_as_post_pr_review: false },
        simplify: [], fail_before: [], timeouts: { raises: [], violations: [] }, markers: { changed: [], tests: [] },
      } }, dir);
      return evidenceFor(SLUG, "main", head, dir)!.quality.pr_body;
    })));
  expect(bodies).toEqual([`Done check (drafted by Fleet): ${check}\n\n${body}`, body]);
});

test("retry an unread thread, then keep a model refusal with its reason", async () => {
  gh.issues = [issue(1, "Change `cartTotal` rounding", "Use a different rule.")];
  let reads = 0;
  const runner: Runner = async (file, args, cwd) => {
    if (args.at(-1) !== "comments") return gh.runner(file, args, cwd);
    if (++reads === 1) throw new Error("thread unavailable");
    return '{"comments":[]}';
  };
  const reason = "No rounding rule is specified.";
  const draft = modelDraft(async () => JSON.stringify({ doneCheck: null, reason }), runner);
  const judge = confirmed(defaultJudge, async () => ({ take: true, reason: "one fix" }), "medium", draft);
  const opts = { runner, judge, judgeModel: "medium" };
  expect((await poll(repo, ledger, opts)).errors).toEqual([{ key: key(1), reason: "thread unavailable" }]);
  expect(ledger.peek()).toHaveLength(0);
  expect((await poll(repo, ledger, opts)).triaged).toEqual([{ key: key(1), verdict: "blocked", reason: expect.stringContaining(reason) }]);
  expect((await poll(repo, ledger, opts)).triaged).toHaveLength(0);
  expect(reads).toBe(2);
});

test("the brief tells the agent to report close asks to the principal", () => {
  const brief = readFileSync(join(import.meta.dir, "..", "ORCHESTRATOR.md"), "utf8").replace(/\s+/g, " ");
  expect(brief).toMatch(/report (?:this|the) (?:close )?ask/i);
  expect(brief).toMatch(/the principal runs `fleet policy decide <id> yes`/i);
  expect(brief).not.toMatch(/(?:use|run) `fleet policy decide <id> yes` or/i);
});

test("only explicit fix links in a merged PR title or body trigger verification", async () => {
  const links = ["Ref", "Refs", "Fix", "Fixes", "Fixed", "Close", "Closes", "Closed", "Resolve", "Resolves", "RESOLVED:"];
  gh.issues = links.map((_, i) => issue(i + 1, "Coupon ignored", "Run apps/web/cart.test.ts"));
  gh.merged = links.map((word, i) => {
    const link = `${word} #${i + 1}.`;
    return { number: 100 + i, url: `https://github.com/${SLUG}/pull/${100 + i}`, title: i % 2 ? link : "coupon", body: i % 2 ? "" : link };
  });
  const report = await poll(repo, ledger, { runner: gh.runner });
  expect(report.triaged.map(r => r.verdict)).toEqual(links.map(() => "verify"));
});

test("bare mentions and links to other issues leave the build eligible", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  gh.merged = [{ number: 9, url: `https://github.com/${SLUG}/pull/9`, title: "See #1, part of #1", body:
    "Also #1. Refs #10. Prefixes #1. Fixes other/shop#1. See owner/name#1 and https://github.com/owner/name/issues/1. tests/other.spec.ts" }];
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.triage.verdict).toBe("take");
});

test("only the explicitly linked PR supplies named tests, even when the issue names another", async () => {
  const url = `https://github.com/${SLUG}/pull/9`;
  gh.issues = [issue(1, "Coupon ignored", "Regression: `bun test ./apps/web/cart.test.ts`")];
  gh.merged = [
    { number: 8, url: `https://github.com/${SLUG}/pull/8`, title: "See #1", body: "apps/api/other.spec.ts" },
    { number: 9, url, title: "keep coupon", body: "Refs #1. See apps/web/coupon.spec.ts" },
  ];
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  await poll(repo, ledger, { runner: gh.runner, judge: () => ({ verdict: "take", files: ["a.ts"], doneCheck: "build" }) });
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "verify", verifyPr: url, evidence: { files: ["apps/web/coupon.spec.ts"] } });
  expect(gh.calls.filter(c => c.startsWith("gh pr view"))).toEqual([`gh pr view ${url} --json files`]);
});

test("an ambiguous basename blocks even when the PR changed one candidate", async () => {
  const url = `https://github.com/${SLUG}/pull/9`;
  gh.issues = [issue(1, "Cart", "See apps/web/cart.ts")];
  gh.merged = [{ number: 9, url, title: "Closes #1", body: "Run cart.test.ts" }];
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/web/cart.test.ts" }] });
  gh.tree["apps/api/cart.test.ts"] = "cart API";
  gh.tree["apps/web/cart.test.ts"] = "cart UI";
  gh.tree["apps/web/legacy/cart.test.ts"] = "old cart UI";
  await poll(repo, ledger, { runner: gh.runner });
  expect(await ledger.get(key(1))).toMatchObject({ state: "blocked", triage: { reason: expect.stringMatching(/ambiguous.*cart\.test\.ts/i) } });
});

test("resolve whole trailing segments at the recorded SHA, prefer exact files and deduplicate aliases", async () => {
  const audit = "server/settings-audit.test.ts";
  const file = `apps/app-b/${audit}`;
  gh.tree[file] = "import { test } from 'vitest';";
  gh.tree[`apps/web/other${audit}`] = "import { test } from 'bun:test';";
  gh.tree["apps/app-b/server/hash.test.ts"] = "import { test } from 'bun:test';";
  gh.tree["server/hash.test.ts"] = "import { test } from 'bun:test';";
  gh.issues = [issue(111, "Audit", done)];
  gh.merged = [{ number: 112, url: `https://github.com/${SLUG}/pull/112`, title: "Refs #111", body: `${audit} ./${file} server/hash.test.ts` }];
  const report = await poll(repo, ledger, { runner: gh.runner });
  expect(report.errors).toEqual([]);
  expect((await ledger.get(key(111)))!.triage.evidence).toMatchObject({
    files: [file, "server/hash.test.ts"], mainRead: { output: expect.stringContaining(SHA) },
  });
  expect(gh.calls.filter(c => c.includes(" ls-tree "))).toEqual([expect.stringContaining(SHA)]);
});

for (const kind of ["missing", "ambiguous", "removed from main"]) {
  test(`test path ${kind} blocks the whole verification and names the path`, async () => {
    const path = "server/cart.test.ts", url = `https://github.com/${SLUG}/pull/9`;
    gh.issues = [issue(1, "Cart", done)];
    gh.merged = [{ number: 9, url, title: "Refs #1", body: kind === "removed from main" ? "" : `apps/web/cart.test.ts ${path}` }];
    gh.prs.set(url, { state: "MERGED", files: [{ path }] });
    if (kind === "ambiguous") {
      gh.tree[`apps/web/${path}`] = "import { test } from 'bun:test';";
      gh.tree[`apps/api/${path}`] = "import { test } from 'vitest';";
    }
    await poll(repo, ledger, { runner: gh.runner });
    expect(await ledger.get(key(1))).toMatchObject({ state: "blocked", triage: { reason: expect.stringContaining(path) } });
    expect(takeOrder(await ledger.list())).toEqual([]);
  });
}

test("a resolved test in a disjoint app blocks even when the PR touches the issue app", async () => {
  const url = `https://github.com/${SLUG}/pull/9`;
  gh.issues = [issue(1, "See apps/web/cart.ts", done)];
  gh.merged = [{ number: 9, url, title: "Refs #1", body: "server/orders.test.ts" }];
  gh.tree["apps/api/server/orders.test.ts"] = "import { test } from 'vitest';";
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  await poll(repo, ledger, { runner: gh.runner });
  expect(await ledger.get(key(1))).toMatchObject({ state: "blocked", triage: { reason: expect.stringMatching(/apps\/web.*apps\/api/) } });
});

test("Node imports override the package runner only for the importing test", async () => {
  const sources: Record<string, string> = {
    "apps/app-b/scripts/build-schema.test.mjs": "import { test } from 'node:test';",
    "apps/app-b/scripts/paths.test.cjs": "const test = require('node:test');",
    "apps/app-b/scripts/format.test.js": "import test from 'test';",
    "apps/app-b/scripts/page.test.js": "// import test from 'node:test';\nimport test from './test';",
    "tests/root.test.mjs": "import { expect } from 'vitest'; import test from 'node:test';",
  };
  const files = Object.keys(sources);
  const tree = new Set([...files, "package.json", "apps/app-b/package.json", "apps/app-b/scripts/vitest.config.ts"]);
  const plan = await planTests(SHA, files, tree, async path =>
    sources[path] ?? JSON.stringify({ devDependencies: { "@playwright/test": "1" } }));
  expect(files.map(file => verifyCommand(file, plan))).toEqual([
    expect.stringContaining("(cd apps/app-b && set -o pipefail && node --test --test-reporter=tap ./scripts/build-schema.test.mjs "),
    expect.stringContaining("(cd apps/app-b && set -o pipefail && node --test --test-reporter=tap ./scripts/paths.test.cjs "),
    expect.stringContaining("(cd apps/app-b && set -o pipefail && node --test --test-reporter=tap ./scripts/format.test.js "),
    expect.stringContaining('cd ./apps/app-b && for bin in "$root"/apps/app-b/node_modules/.bin/playwright '),
    expect.stringContaining("node --test --test-reporter=tap ./tests/root.test.mjs "),
  ]);
});

test("default configs win across package boundaries for each runner and extension", async () => {
  const file = "apps/web/server/src/cart.test.ts";
  for (const [runner, extensions] of [
    ["vitest", ["ts", "mts", "js", "mjs", "cts", "cjs"]],
    ["jest", ["ts", "js", "mjs", "cjs"]],
  ] as const) {
    for (const ext of extensions) {
      const tree = new Set([file, "apps/web/server/package.json", `apps/web/${runner}.config.${ext}`, `${runner}.config.js`]);
      const plan = await planTests(SHA, [file], tree, async path => path === file
        ? "test('total', () => expect(2 + 2).toBe(4));"
        : JSON.stringify({ devDependencies: { [runner]: "1" } }));
      expect(plan.targets[file]).toMatchObject({ dir: "apps/web", runner });
    }
  }
});

test("Playwright, Vite and Vitest workspace/project defaults outrank farther configs and nearer manifests", async () => {
  const file = "apps/web/server/src/a.test.ts";
  for (const base of ["playwright.config", "vite.config", "vitest.workspace", "vitest.projects"]) {
    const playwright = base === "playwright.config";
    const extensions = ["ts", "mts", "cts", "js", "mjs", "cjs"];
    if (base.startsWith("vitest.")) extensions.push("json");
    for (const ext of extensions) {
      const config = `apps/web/${base}.${ext}`;
      const tree = new Set([file, "apps/web/server/package.json", "vitest.config.ts", "playwright.config.js", config]);
      const plan = await planTests(SHA, [file], tree, async () =>
        playwright ? "import { test } from '@playwright/test'" : "import { test } from 'vitest'");
      expect([config, plan.targets[file]!.dir]).toEqual([config, "apps/web"]);
      expect(verifyCommand(file, plan)).toContain("cd ./apps/web &&");
    }
  }
});

test("external runners use only package then root binaries, even under a different config", async () => {
  const file = "apps/web/server/a.test.ts";
  const pkg = join(dir, "apps/web/server/node_modules/.bin");
  const root = join(dir, "node_modules/.bin");
  const unrelated = join(dir, "apps/web/node_modules/.bin");
  for (const folder of [pkg, root, unrelated]) mkdirSync(folder, { recursive: true });
  for (const [runner, source, args] of [
    ["jest", "@jest/globals", "--json --runTestsByPath ./server/a.test.ts"],
    ["vitest", "vitest", "run --reporter=json ./server/a.test.ts"],
    ["playwright", "@playwright/test", "test --reporter=json ./server/a.test.ts"],
  ] as const) {
    const tree = new Set([file, "apps/web/server/package.json", `apps/web/${runner}.config.ts`]);
    const plan = await planTests(SHA, [file], tree, async () => `import { test } from '${source}'`);
    const command = verifyCommand(file, plan);
    expect(command).not.toMatch(/\b(?:bunx|npx)\b/);
    const run = () => Bun.spawnSync(["bash", "-c", command], { cwd: dir, env: { PATH: `${unrelated}:${process.env.PATH}` } });
    const invocation = join(dir, "invocation");
    const install = (folder: string, label: string, exit = 0) => writeFileSync(join(folder, runner),
      `#!/bin/sh\necho "${label} $PWD $*" > ../../invocation\nexit ${exit}\n`, { mode: 0o755 });
    install(unrelated, "wrong");
    symlinkSync(join(unrelated, runner), join(pkg, runner));
    const missing = run();
    expect(missing.exitCode).toBe(127);
    expect(missing.stdout.toString()).toContain(`No executable ${runner}`);
    install(root, "root");
    expect(run().exitCode).toBe(0);
    expect(readFileSync(invocation, "utf8").trim()).toBe(`root ${dir}/apps/web ${args}`);
    rmSync(join(pkg, runner));
    install(pkg, "package", 9);
    const failed = run();
    expect(readFileSync(invocation, "utf8").trim()).toBe(`package ${dir}/apps/web ${args}`);
    expect(failed.exitCode).toBe(9);
  }
});

test("default configs are runner-specific and include the checkout root", async () => {
  const cart = "apps/web/server/cart.test.ts", tax = "apps/web/server/src/tax.test.ts";
  const tree = new Set([cart, tax, "apps/web/server/package.json", "apps/web/server/jest.config.mts",
    "apps/web/server/src/vitest.config.ts", "apps/web/vitest.config.ts", "jest.config.cjs"]);
  const plan = await planTests(SHA, [cart, tax], tree, async path => path === cart
    ? "import { test } from '@jest/globals';"
    : "import { test } from 'vitest';");
  expect(verifyCommand(cart, plan)).toContain("--runTestsByPath ./apps/web/server/cart.test.ts");
  expect(verifyCommand(tax, plan)).toContain("cd ./apps/web/server/src &&");
  expect(verifyCommand(tax, plan)).toContain("run --reporter=json ./tax.test.ts");
});

test("without a matching default config each command uses the nearest tracked package and its own runner", async () => {
  gh.tree["vitest.d1.config.ts"] = "export default {};";
  gh.tree["apps/web/jest.config.cts"] = "export default {};";
  gh.tree["package.json"] = JSON.stringify({ devDependencies: { jest: "1" } });
  gh.tree["apps/web/package.json"] = JSON.stringify({ devDependencies: { vitest: "1" } });
  gh.tree["apps/web/nested/package.json"] = JSON.stringify({ dependencies: { jest: "1" } });
  gh.tree["apps/web/nested/src/total.test.ts"] = "test('total', () => expect(2 + 2).toBe(4));";
  gh.tree["apps/web/server/hash.test.ts"] = "test('case', () => expect('A'.toLowerCase()).toBe('a'));";
  gh.tree["tests/root.spec.ts"] = "import { test } from 'bun:test';";
  gh.issues = [issue(1, "Cart", done)];
  gh.merged = [{ number: 9, url: `https://github.com/${SLUG}/pull/9`, title: "Refs #1",
    body: "src/total.test.ts server/hash.test.ts apps/web/cart.test.ts tests/root.spec.ts" }];
  await poll(repo, ledger, { runner: gh.runner });
  const unit = (await ledger.get(key(1)))!;
  const commands = unit.triage.evidence!.files.map(file => verifyCommand(file, unit.triage.evidence!.verifyPlan!));
  const { text } = await buildBrief(unit, [repo], gh.runner);
  expect(text.split("\n").filter(line => /^(\(root|bun)/.test(line))).toEqual([commands[0]!]);
  expect(commands).toEqual([
    expect.stringContaining("cd ./apps/web/nested &&"),
    expect.stringContaining("cd ./apps/web &&"),
    "(cd apps/web && bun test ./cart.test.ts)",
    "bun test ./tests/root.spec.ts",
  ]);
  expect(commands[0]).toContain("--runTestsByPath ./src/total.test.ts");
  expect(commands[1]).toContain("run --reporter=json ./server/hash.test.ts");
  expect(gh.calls.filter(c => c.includes(" show ")).every(c => c.includes(` show ${SHA}:`))).toBe(true);
  const run = { runId: "packages", host: "box", leaseMs: 1000, files: unit.triage.evidence!.files };
  await expect(ledger.dispatch(key(1), { ...run, verifySha: "a".repeat(40) })).rejects.toThrow("origin/main moved");
  await ledger.dispatch(key(1), { ...run, verifySha: SHA });
  const finish = (runId: string, lines: string[], nextRunId?: string) => ledger.finish(key(1), runId, { type: "verification", nextRunId, proof: {
    status: "pass", sha: SHA, checks: lines.map(command => ({ command, exit: 0, output: "1 passed",
      before: { command: commands.includes(command) ? beforeCommand(run.files[commands.indexOf(command)]!, unit.triage.evidence!.verifyPlan!) : command,
        exit: 1, output: "1 failed", assertions: 1, reportedFile: run.files[commands.indexOf(command)] },
      ...(command === commands[0] && { reportedFile: "apps/web/nested/src/total.test.ts" }),
      ...(command === commands[1] && { reportedFile: "apps/web/server/hash.test.ts" }) })),
  } });
  await expect(finish(run.runId, [commands[0]!.replace("cd ./apps/web/nested", "cd ./apps/web")], "web")).rejects.toThrow("Missing passing test evidence");
  await expect(finish(run.runId, commands)).rejects.toThrow();
  expect((await finish(run.runId, commands.slice(0, 1), "web")).state).toBe("dispatched");
  expect((await finish("web", commands.slice(1, 3), "root")).state).toBe("dispatched");
  expect((await finish("root", commands.slice(3))).state).toBe("verified");
});

test("replan an old multi-package block as one dispatch even with a shared runner config", async () => {
  gh.tree["apps/web/package.json"] = "{}";
  gh.tree["apps/web/server/package.json"] = "{}";
  gh.tree["apps/web/server/total.test.ts"] = "import { test } from 'vitest';";
  gh.tree["apps/web/vitest.config.ts"] = "export default {}";
  gh.issues = [issue(1, "Cart", done)];
  gh.merged = [{ number: 9, url: `https://github.com/${SLUG}/pull/9`, title: "Refs #1",
    body: "apps/web/cart.test.ts apps/web/server/total.test.ts" }];
  await ledger.triage(key(1), "blocked", { reason: "Split verification across multiple packages: apps/web, apps/web/server",
    attempt: { command: "git rev-parse origin/main", output: SHA } });
  await poll(repo, ledger, { runner: gh.runner });
  const result = await nextDispatches(ledger, 1, DAY, { repos: [repo], runner: gh.runner, openPrs: async () => [] });
  expect(result.held).toEqual([]);
  expect(result.units.map(u => u.key)).toEqual([key(1)]);
  expect(result.units[0]!.triage.evidence!.files).toEqual(["apps/web/cart.test.ts", "apps/web/server/total.test.ts"]);
});

test("a queued suffix must still be unique when main advances", async () => {
  gh.issues = [issue(1, "Cart", done)];
  gh.threads.set(1, { ...gh.issues[0]!, url: `https://github.com/${SLUG}/issues/1`, author: { login: "buyer" }, createdAt: "2026-12-01T00:00:00Z", comments: [] });
  gh.merged = [{ number: 9, url: `https://github.com/${SLUG}/pull/9`, title: "Refs #1", body: "server/cart.test.ts" }];
  gh.tree["apps/web/server/cart.test.ts"] = "import { test } from 'bun:test';";
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.triage.evidence!.files).toEqual(["apps/web/server/cart.test.ts"]);
  gh.localSha = gh.remoteSha = "a".repeat(40);
  gh.tree["apps/api/server/cart.test.ts"] = "import { test } from 'vitest';";
  const result = await nextDispatches(ledger, 1, now, { repos: [repo], runner: gh.runner, openPrs: async () => [] });
  expect(result.units).toEqual([]);
  expect(await ledger.get(key(1))).toMatchObject({ state: "blocked", triage: { verifyPr: prUrl(9), reason: expect.stringContaining("server/cart.test.ts") } });
});

test("an explicit verification queued before package planning must resolve again before dispatch", async () => {
  const url = `https://github.com/${SLUG}/pull/9`, path = "server/cart.test.ts";
  await ledger.triage(key(1), "verify", {
    verifyPr: url, reason: `merged ${url} refs this issue`,
    evidence: { prSearch: { command: "gh pr list", output: url }, mainRead: { command: "git rev-parse origin/main", output: SHA },
      files: [path], doneCheck: `Run ${path}`, verifySource: "explicit-pr" },
  });
  expect(takeOrder(await ledger.list())).toEqual([]);
  gh.issues = [issue(1, "Cart", done)];
  gh.merged = [{ number: 9, url, title: "Refs #1", body: path }];
  gh.tree[`apps/web/${path}`] = "import { test } from 'vitest';";
  gh.tree["apps/web/package.json"] = JSON.stringify({ devDependencies: { vitest: "1" } });
  await poll(repo, ledger, { runner: gh.runner });
  const [unit] = takeOrder(await ledger.list());
  expect(unit!.triage.evidence!.files).toEqual([`apps/web/${path}`]);
  const brief = (await buildBrief(unit!, [repo], gh.runner)).text;
  expect(brief).toContain("cd ./apps/web &&");
  expect(brief).toContain(`run --reporter=json ./${path}`);
});

test("verify blocks off-limits tests and PR changes independently, but allows sibling paths", async () => {
  const auth = "packages/auth-core";
  const resolved = `${auth}/server/login.spec.ts`, source = `${auth}/session.ts`, fallback = `${auth}/token.test.ts`;
  const sibling = "packages/auth-core-ui/login.test.ts";
  for (const path of [resolved, sibling, fallback, "tests/session.spec.ts"]) gh.tree[path] = "import { test } from 'bun:test';";
  const cases = [
    { named: "server/login.spec.ts", touched: ["README.md"] },
    { named: "tests/session.spec.ts", touched: ["apps/web/cart.ts", source] },
    { named: "", touched: [fallback] },
    { named: sibling, touched: [sibling, "packages/auth-core-ui/login.tsx"] },
  ];
  for (const [i, { named, touched }] of cases.entries()) {
    const number = i + 1, url = `https://github.com/${SLUG}/pull/${number + 10}`;
    gh.issues.push(issue(number, "Login", done));
    gh.merged.push({ number: number + 10, url, title: `Refs #${number}`, body: named });
    gh.prs.set(url, { state: "MERGED", files: touched.map(path => ({ path })) });
  }
  const report = await poll({ ...repo, offLimits: [auth] }, ledger, { runner: gh.runner });
  expect(report.errors).toEqual([]);
  for (const [i, path] of [resolved, source, fallback].entries()) {
    expect(await ledger.get(key(i + 1))).toMatchObject({
      state: "blocked", triage: { verdict: "blocked", reason: expect.stringContaining(path) }, attempts: [],
    });
    expect(report.triaged[i]!.reason).toContain("off-limits");
  }
  expect((await ledger.get(key(4)))!.state).toBe("awaiting-deploy");
});

test("verify blocks dispatch until the linked PR file list can be checked", async () => {
  const url = `https://github.com/${SLUG}/pull/9`;
  gh.issues = [issue(1, "Cart", done)];
  gh.merged = [{ number: 9, url, title: "Refs #1", body: "apps/web/cart.test.ts" }];
  await poll(repo, ledger, { runner: gh.runner });
  gh.prs.set(url, { state: "MERGED" });
  repo.offLimits = ["packages/auth-core"];
  const gates = { repos: [repo], runner: gh.runner, openPrs: async () => [] };
  await expect(nextDispatches(ledger, 1, now, gates)).rejects.toThrow("Cannot check off-limits paths");
  expect(await ledger.get(key(1))).toMatchObject({ state: "triaged", attempts: [] });
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  expect((await nextDispatches(ledger, 1, now, gates)).units.map(u => u.key)).toEqual([key(1)]);
});

test("disjoint app paths block verification even with a named test, any touched overlap suffices", async () => {
  gh.tree["tests/coupon.spec.ts"] = "import { test } from 'bun:test';";
  const url = `https://github.com/${SLUG}/pull/9`;
  gh.issues = [issue(1, "Coupon in apps/web/cart.ts", done), issue(2, "Coupon ignored in `cartTotal`", done),
    issue(3, "Sync apps/web/ and apps/api/", done)];
  gh.merged = [{ number: 9, url, title: "Refs #1", body: "Fixes #2. Resolves #3. Run tests/coupon.spec.ts" }];
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/api/orders.ts" }, { path: "README.md" }] });
  const report = await poll(repo, ledger, { runner: gh.runner });
  expect(report.triaged.map(r => r.verdict)).toEqual(["blocked", "blocked", "verify"]);
  for (const n of [1, 2]) {
    const unit = (await ledger.get(key(n)))!;
    expect(unit.state).toBe("blocked");
    expect(unit.triage.reason).toContain("apps/web");
    expect(unit.triage.reason).toContain("apps/api");
    expect(unit.triage.reason).toContain(url);
  }
  expect(takeOrder(await ledger.list()).map(u => u.key)).toEqual([key(3)]);
});

const oldPr = `https://github.com/${SLUG}/pull/113`;
const oldTest = "apps/api/old.spec.ts";
function oldVerify(n: number, files = [oldTest]) {
  return ledger.triage(key(n), "verify", {
    verifyPr: oldPr, reason: `merged ${oldPr} refs this issue`,
    evidence: { prSearch: { command: "gh pr list", output: `refs #113 ${oldPr} checkout` },
      mainRead: { command: "git rev-parse origin/main", output: SHA }, files, doneCheck: "Run regression tests" },
  });
}

test("poll replaces a pre-policy deploy with a fresh plan even outside the issue list", async () => {
  const files = [oldTest], fix = SHA;
  const events = [
    { type: "triage", verdict: "verify", verifyPr: oldPr, reason: "merged reference", evidence: {
      prSearch: { command: "gh pr list", output: oldPr }, mainRead: { command: "git rev-parse origin/main", output: SHA },
      files, doneCheck: "Verify orders", verifySource: "explicit-pr", verifyPlan: {
        sha: SHA, targets: { [oldTest]: { dir: ".", runner: "bun" } },
        close: { proofClass: "remote", need: "hosted-walk", fix, paths: files, workers: [], locations: {} },
      },
    } },
    { type: "deploy", id: "legacy", sha: SHA, deploy: { fix, checks: ["Publish"] } },
  ];
  for (const event of events) appendFileSync(join(dir, "ledger.jsonl"), JSON.stringify({ ...event, key: key(1), at: now }) + "\n");
  expect(ledger.peek()[0]).toMatchObject({ state: "held", deploy: { id: "legacy" } });
  const runner: Runner = async (file, args, cwd) => {
    if (args[0] === "issue" && args[1] === "view") return JSON.stringify({
      ...issue(1, "Orders", done), state: "OPEN", labels: [], createdAt: "2026-12-01T00:00:00Z",
      url: `https://github.com/${SLUG}/issues/1`,
    });
    return gh.runner(file, args, cwd);
  };
  gh.merged = [{ number: 113, url: oldPr, title: "Refs #1", body: oldTest }];
  gh.prs.set(oldPr, { state: "MERGED", files: [oldTest, "apps/api/orders.ts"].map(path => ({ path })) });
  const result = await poll(repo, ledger, { runner });
  expect(result.errors).toEqual([]);
  expect(result.triaged.map(t => t.verdict)).toEqual(["verify"]);
  const fresh = ledger.peek()[0]!;
  expect(fresh.deploy).toBeUndefined();
  expect(fresh.triage.evidence?.verifyPlan?.close).toMatchObject({ need: "fail-before", policyId: expect.any(String) });
});

test("a legacy walk escalated for the owner stays escalated and is not triaged again by migration", async () => {
  const files = [oldTest], fix = SHA;
  const events = [
    { type: "triage", verdict: "verify", verifyPr: oldPr, reason: "merged reference", evidence: {
      prSearch: { command: "gh pr list", output: oldPr }, mainRead: { command: "git rev-parse origin/main", output: SHA },
      files, doneCheck: "Verify orders", verifySource: "explicit-pr", verifyPlan: {
        sha: SHA, targets: { [oldTest]: { dir: ".", runner: "bun" } },
        close: { proofClass: "remote", need: "hosted-walk", hostedLane: "mac", fix, paths: files, workers: [], locations: {} },
      },
    } },
    { type: "deploy", id: "legacy", sha: SHA, deploy: { fix, checks: ["Publish"] } },
    { type: "walk-violation", id: "legacy", slotId: "chrome-1" },
  ];
  for (const event of events) appendFileSync(join(dir, "ledger.jsonl"), JSON.stringify({ ...event, key: key(1), at: now }) + "\n");
  expect(ledger.peek()[0]).toMatchObject({ state: "escalated", note: { needsOwner: true } });
  const runner: Runner = async (file, args, cwd) => {
    if (args[0] === "issue" && args[1] === "view") return JSON.stringify({
      ...issue(1, "Orders", done), state: "OPEN", labels: [], createdAt: "2026-12-01T00:00:00Z",
      url: `https://github.com/${SLUG}/issues/1`,
    });
    return gh.runner(file, args, cwd);
  };
  gh.issues = [issue(1, "Orders", done)];
  gh.merged = [{ number: 113, url: oldPr, title: "Refs #1", body: oldTest }];
  gh.prs.set(oldPr, { state: "MERGED", files: [oldTest, "apps/api/orders.ts"].map(path => ({ path })) });
  const result = await poll(repo, ledger, { runner });
  expect(result.errors).toEqual([]);
  expect(result.triaged).toEqual([]);
  expect(gh.calls.some(call => call.startsWith("gh pr list") && call.includes("merged"))).toBe(false);
  expect(ledger.peek()[0]).toMatchObject({ state: "escalated", deploy: { id: "legacy" },
    note: { reason: expect.stringContaining("Owner review required"), needsOwner: true } });
});

test("verify blocks an unchanged legacy test plan when its PR touched an off-limits file", async () => {
  await oldVerify(1);
  const path = "packages/auth-core/session.ts";
  gh.issues = [issue(1, "Orders", done)];
  gh.merged = [{ number: 113, url: oldPr, title: "Refs #1", body: oldTest }];
  gh.prs.set(oldPr, { state: "MERGED", files: [{ path }] });
  const report = await poll({ ...repo, offLimits: ["packages/auth-core"] }, ledger, { runner: gh.runner });
  expect(report.errors).toEqual([]);
  expect(report.triaged).toEqual([{ key: key(1), verdict: "blocked", reason: expect.stringContaining(path) }]);
});

test("stale queued and blocked verify rows migrate once, respecting terminal rows and the current judge", async () => {
  gh.issues = [11, 2, 3, 4].map(n => issue(n, "Coupon ignored in `cartTotal`", done));
  gh.merged = [{ number: 113, url: oldPr, title: "checkout", body: "See #11, #2 and #3. Refs #110" }];
  for (const n of [11, 3, 4]) await oldVerify(n);
  await oldVerify(2, []);
  await ledger.reconcile(key(3), "closed", { reason: "closed upstream" });
  const opts = { runner: gh.runner, judge: confirmed(defaultJudge, async ({ issue }) => ({ take: issue.number !== 2, reason: "reviewed" }), "medium"), judgeModel: "medium" };
  const first = await poll(repo, ledger, opts);
  expect(first.errors).toEqual([]);
  expect(first.triaged.map(r => [r.key, r.verdict])).toEqual([[key(11), "take"], [key(2), "blocked"], [key(4), "take"]]);
  expect((await ledger.get(key(11)))!.triage.evidence!.files).toEqual(["apps/web/cart.ts", "apps/web/checkout.ts"]);
  expect((await ledger.get(key(3)))!.state).toBe("closed");
  expect((await poll(repo, ledger, opts)).triaged).toEqual([]);
  expect(rows().filter(r => r.type === "triage")).toHaveLength(7);
});

test("an unchecked plan cannot dispatch during an outage, then replaces issue-only tests on the same PR", async () => {
  gh.issues = [issue(1, "Orders", `Run ${oldTest}`)];
  gh.merged = [{ number: 113, url: oldPr, title: "Refs #1", body: "Orders" }];
  const files = ["apps/api/orders.test.ts"];
  gh.prs.set(oldPr, { state: "MERGED", files: [...files, "apps/api/orders.ts"].map(path => ({ path })) });
  await oldVerify(1);
  const runner: Runner = async (file, args, cwd) => {
    if (args[0] === "pr" && args[1] === "view") throw new Error("files unavailable");
    return gh.runner(file, args, cwd);
  };
  expect((await poll(repo, ledger, { runner })).errors).toEqual([{ key: key(1), reason: "files unavailable" }]);
  expect(takeOrder(await ledger.list())).toEqual([]);
  expect((await poll(repo, ledger, { runner: gh.runner })).triaged.map(r => r.verdict)).toEqual(["verify"]);
  expect((await ledger.get(key(1)))!.triage.evidence!.files).toEqual(files);
  expect(takeOrder(await ledger.list()).map(u => u.key)).toEqual([key(1)]);
});

test("a stale verified row outside the issue list loses only its obsolete close request", async () => {
  await oldVerify(1);
  await ledger.dispatch(key(1), { runId: "old", verifySha: SHA, host: "box", leaseMs: 1000 });
  const oldProof = { type: "verification", proof: { status: "pass", sha: SHA,
    checks: [{ command: `bun test ./${oldTest}`, exit: 0, output: "1 pass" }] } };
  for (const event of [{ type: "finish", runId: "old", outcome: oldProof },
    { type: "ask", ref: "close-old", reason: "Close as fixed?", policy: "close" }]) {
    appendFileSync(join(dir, "ledger.jsonl"), JSON.stringify({ ...event, key: key(1), at: now }) + "\n");
  }
  await ledger.ask(key(1), "review", "Review the change");
  gh.merged = [{ number: 113, url: oldPr, title: "See #1", body: oldTest }];
  const unavailable: Runner = async (file, args, cwd) => {
    if (args[0] === "issue" && args[1] === "view") throw new Error("issue unavailable");
    return gh.runner(file, args, cwd);
  };
  expect((await poll(repo, ledger, { runner: unavailable })).errors).toEqual([{ key: key(1), reason: "issue unavailable" }]);
  const runner: Runner = async (file, args, cwd) => {
    if (args[0] === "issue" && args[1] === "view") return JSON.stringify({
      ...issue(1, "Coupon ignored in `cartTotal`", done), state: "OPEN", labels: [], createdAt: "2026-12-01T00:00:00Z",
      url: `https://github.com/${SLUG}/issues/1`,
    });
    return gh.runner(file, args, cwd);
  };
  const report = await poll(repo, ledger, { runner });
  expect(report.triaged.map(r => r.verdict)).toEqual(["take"]);
  const unit = (await ledger.get(key(1)))!;
  expect(unit.parked?.map(p => p.ref)).toEqual(["review"]);
  expect(unit.attempts[0]!.verification?.status).toBe("pass");
});

test("replace a bare PR and replan a legacy dispatch that cannot prove fail-before", async () => {
  const url = `https://github.com/${SLUG}/pull/9`;
  gh.issues = [issue(1, "Coupon", "Run apps/web/issue.test.ts"), issue(2, "Orders", "See apps/api/orders.ts")];
  gh.merged = [{ number: 9, url, title: "Fixes #1. Refs #2", body: "coupon" },
    { number: 113, url: oldPr, title: "See #1", body: `Refs #2. Run ${oldTest}` }];
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/web/cart.test.ts" }, { path: "apps/web/logic.ts" }] });
  gh.prs.set(oldPr, { state: "MERGED", files: [{ path: "apps/api/orders.ts" }] });
  await oldVerify(1);
  await oldVerify(2);
  await ledger.dispatch(key(2), { runId: "valid", verifySha: SHA, host: "box", leaseMs: 1000 });
  const first = await poll(repo, ledger, { runner: gh.runner });
  expect(first.errors).toEqual([]);
  expect(first.triaged.map(r => r.key)).toEqual([key(1), key(2)]);
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verifyPr: url, evidence: { files: ["apps/web/cart.test.ts"] } });
  expect((await ledger.get(key(2)))!.state).toBe("triaged");
  gh.calls = [];
  expect((await poll(repo, ledger, { runner: gh.runner })).triaged).toEqual([]);
  expect(gh.calls.filter(c => c.startsWith("gh pr list"))).toEqual([]);
});

for (const when of ["at triage", "before dispatch"]) {
  test(`a take override wins over a reference merged ${when}`, async () => {
    const pr = { number: 9, url: `https://github.com/${SLUG}/pull/9`, title: "Refs #1", body: "tests/other.spec.ts" };
    gh.issues = [issue(1, "Coupon ignored", done)];
    gh.threads.set(1, { ...gh.issues[0]!, url: `https://github.com/${SLUG}/issues/1`, author: { login: "buyer" }, createdAt: "2026-12-01T00:00:00Z", comments: [] });
    if (when === "at triage") gh.merged = [pr];
    const reason = "The coupon bug remains";
    const judge = overriding(defaultJudge, { verdict: "take", reason, files: ["apps/web/cart.ts"], doneCheck: "coupon applies" });
    await poll(repo, ledger, { runner: gh.runner, judge });
    gh.merged = [pr];
    const { units } = await nextDispatches(ledger, 1, now, { repos: [repo], runner: gh.runner, openPrs: async () => [] });
    expect(units[0]!.triage).toMatchObject({
      verdict: "take", override: { reason, judged: when === "at triage" ? "verify" : "blocked" },
      evidence: { files: ["apps/web/cart.ts"], doneCheck: "coupon applies" },
    });
  });
}

test("migrate old merged-ref blocks, prefer a PR's named tests, never build without a check", async () => {
  const url = `https://github.com/${SLUG}/pull/9`;
  gh.issues = [issue(1, "Coupon ignored", done), issue(2, "Other", "Run apps/web/unrelated.spec.ts")];
  await ledger.triage(key(1), "blocked", { reason: `merged ${url} refs this issue: check whether it fixed it before building`, attempt: { command: "gh pr list", output: url } });
  gh.tree["apps/web/cart.spec.ts"] = "test('coupon', () => expect(total).toBe(10))";
  gh.merged = [{ number: 9, url, title: "Refs #1", body: "Check cart.spec.ts" },
    { number: 10, url: `https://github.com/${SLUG}/pull/10`, title: "Refs #2", body: "no test" }];
  expect((await poll(repo, ledger, { runner: gh.runner })).triaged.map(r => r.verdict)).toEqual(["verify", "verify"]);
  expect((await ledger.get(key(1)))!.triage.evidence!.files).toEqual(["apps/web/cart.spec.ts"]);
  expect(await ledger.get(key(2))).toMatchObject({ state: "blocked", triage: { verdict: "verify", reason: expect.stringContaining("No named or touched") } });
  expect((await poll(repo, ledger, { runner: gh.runner })).triaged).toEqual([]);
});

test("a test-only block sees a later fix and keeps both links in the verification evidence", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  gh.merged = [{ number: 9, url: prUrl(9), title: "Add failing test, refs #1", body: "" }];
  gh.prs.set(prUrl(9), { state: "MERGED", files: [{ path: "apps/web/cart.test.ts" }] });
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.triage).toMatchObject({
    verdict: "blocked", verifyPr: prUrl(9), reason: expect.stringContaining("test hygiene"),
  });
  gh.merged.unshift({ number: 12, url: prUrl(12), title: "Fixes #1", body: "Run cart.test.ts" });
  gh.prs.set(prUrl(12), { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  now += 3 * DAY_MS;
  const report = await retriageBlocked(repo, ledger, { runner: gh.runner, now, olderThanMs: 3 * DAY_MS, max: 5 });
  expect(report.rows.map(r => r.to)).toEqual(["verify"]);
  const { triage } = (await ledger.get(key(1)))!;
  expect(triage.verifyPr).toBe(prUrl(12));
  expect(triage.evidence!.prSearch.output).toContain(prUrl(9));
  expect(triage.evidence!.prSearch.output).toContain(prUrl(12));
});

test("an area mismatch gives another link a turn even when search still ranks the blocked PR first", async () => {
  gh.issues = [issue(1, "Coupon ignored", "See apps/web/cart.ts")];
  gh.merged = [{ number: 9, url: prUrl(9), title: "Refs #1", body: "Run orders.test.ts" }];
  gh.prs.set(prUrl(9), { state: "MERGED", files: [{ path: "apps/api/orders.ts" }] });
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "blocked", verifyPr: prUrl(9), reason: expect.stringContaining("does not overlap") });
  gh.merged.push({ number: 12, url: prUrl(12), title: "Fixes #1", body: "Run cart.test.ts" });
  gh.prs.set(prUrl(12), { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  gh.calls = [];
  await retriageBlocked(repo, ledger, { runner: gh.runner, now, olderThanMs: 0, max: 1 });
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "verify", verifyPr: prUrl(12) });
  expect(gh.calls.some(call => call.startsWith(`gh pr view ${prUrl(9)} `))).toBe(false);
});

test("skipped re-triages take no slot and back off, so other stale blocks are still judged", async () => {
  for (const n of [1, 2, 3, 4, 5]) {
    gh.issues.push(issue(n, `Legacy ${n}`, done));
    const reason = `merged ${prUrl(100 + n)} refs this issue: check whether it fixed it before building`;
    appendFileSync(join(dir, "ledger.jsonl"), JSON.stringify({ type: "triage", key: key(n), at: now - DAY_MS, verdict: "blocked", reason,
      attempt: { command: "gh pr list", output: `refs #${100 + n}` } }) + "\n");
    gh.prs.set(prUrl(100 + n), { state: "MERGED", title: `See #${n}`, body: "Refs #10" });
  }
  gh.issues.push(issue(6, "Coupon ignored in `cartTotal`", done));
  gh.merged = [{ number: 9, url: prUrl(9), title: "Add failing test, refs #6", body: "" }];
  gh.prs.set(prUrl(9), { state: "MERGED", files: [{ path: "apps/web/cart.test.ts" }] });
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(6)))!.triage).toMatchObject({ verdict: "blocked", verifyPr: prUrl(9) });
  gh.merged.unshift({ number: 12, url: prUrl(12), title: "Fixes #6", body: "Run cart.test.ts" });
  gh.prs.set(prUrl(12), { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  now += 3 * DAY_MS;
  const options = { runner: gh.runner, olderThanMs: 3 * DAY_MS, max: 5 };
  const report = await retriageBlocked(repo, ledger, { ...options, now });
  expect(report.rows.map(r => [r.key, r.to])).toEqual([...[1, 2, 3, 4, 5].map(n => [key(n), "blocked"]), [key(6), "verify"]]);
  expect((await ledger.get(key(6)))!.triage.verifyPr).toBe(prUrl(12));
  for (const n of [1, 2, 3, 4, 5]) expect((await ledger.get(key(n)))!.retriageFailure).toMatchObject({ at: now, count: 1 });
  now += 5 * 60_000;
  expect(await retriageBlocked(repo, ledger, { ...options, now })).toEqual({ rows: [], errors: [] });
});

test("a new off-limits ruling is applied to the PR it names, ahead of other links", async () => {
  repo.offLimits = ["apps/auth"];
  gh.tree["apps/auth/x.ts"] = "export const x = 1;";
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  gh.merged = [{ number: 9, url: prUrl(9), title: "Fixes #1", body: "Run cart.test.ts" }];
  gh.prs.set(prUrl(9), { state: "MERGED", files: [{ path: "apps/web/cart.ts" }, { path: "apps/auth/x.ts" }] });
  await poll(repo, ledger, { runner: gh.runner });
  const blocked = (await ledger.get(key(1)))!;
  expect(blocked).toMatchObject({ state: "blocked", triage: { verdict: "blocked", verifyPr: prUrl(9) } });
  const asked = blocked.parked!.find(p => p.release)!;
  expect(asked.release!.files).toEqual(["apps/auth/x.ts"]);
  gh.merged.push({ number: 12, url: prUrl(12), title: "Add failing test, refs #1", body: "" });
  gh.prs.set(prUrl(12), { state: "MERGED", files: [{ path: "apps/web/cart.test.ts" }] });
  const { releaseFor } = await import("../lib/ruling");
  const words = `allow off-limits apps/auth/x.ts for ${key(1)}`;
  now += 60_000;
  const ruling = releaseFor(asked.ref, key(1), words, [{ kind: "transcript", role: "user", text: words }]);
  if (!ruling.ok) throw new Error(ruling.reason);
  await ledger.resume(key(1), ruling.ruling);
  expect((await poll(repo, ledger, { runner: gh.runner })).triaged.map(r => r.verdict)).toEqual(["verify"]);
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "verify", verifyPr: prUrl(9) });
});

const scan = ".github/workflows/shop-security-scan.yml";
const audit = "npm audit --omit=dev --audit-level=high --workspace=apps/shop";
const lock = "apps/shop/package-lock.json";
const ci = ".github/workflows/ci.yml";

async function scanIssue(files: Record<string, string>) {
  repo.offLimits = [".github/workflows", "apps/shop/package.json"];
  gh.tree = { [scan]: `- run: ${audit}`, ...files };
  const doneCheck = `\`${audit}\` no longer lists dompurify.`;
  gh.issues = [issue(1, "`dompurify` is flagged by the shop's security scan", `Done: ${doneCheck}`)];
  const judge = confirmed(defaultJudge, async () => ({ take: true, reason: "Check the installed dependency" }),
    "judge", async () => ({ doneCheck, comments: "" }));
  await poll(repo, ledger, { runner: gh.runner, judge, judgeModel: "judge" });
  return (await ledger.get(key(1)))!;
}

test("the audit command in a protected workflow is context for the lockfile fix", async () => {
  const unit = await scanIssue({ [lock]: '{"packages":{"node_modules/dompurify":{"version":"3.0.0"}}}' });
  expect(unit.triage.verdict).toBe("take");
  expect(unit.triage.evidence!.files).toEqual([lock]);
  expect(unit.triage.evidence!.doneCheck).toBe(`\`${audit}\` no longer lists dompurify.`);
  expect(unit.triage.evidence!.mainRead.output).toContain(`origin/main:${scan}:1:- run: ${audit}`);
});

test("a protected manifest hit still asks for its release before a dependency fix", async () => {
  const unit = await scanIssue({ [lock]: '{"packages":{"node_modules/dompurify":{"version":"3.0.0"}}}',
    "apps/shop/package.json": '{"dependencies":{"dompurify":"3.0.0"}}' });
  expect(unit.triage).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("apps/shop/package.json") });
  expect(unit.parked?.find(p => p.release)?.release?.files).toContain("apps/shop/package.json");
});

test("with no judge model a take asks the principal, and only the approval reply takes it", async () => {
  gh.issues = [issue(1, "Crash in `shipQuote`", done)];
  gh.tree["apps/web/ship.ts"] = "export const shipQuote = () => 0;";
  const run = () => poll(repo, ledger, { runner: gh.runner, judge: confirmed(defaultJudge) });
  await run();
  const held = (await ledger.get(key(1)))!;
  expect(held.triage).toMatchObject({ verdict: "blocked", reason: APPROVAL_REASON });
  const asked = held.parked!.find(p => p.reason === approvalQuestion(key(1)))!;
  expect(asked).toBeDefined();
  await run();
  expect((await ledger.get(key(1)))!.parked!.filter(p => p.ref === asked.ref)).toHaveLength(1);
  const { answerFor } = await import("../lib/ruling");
  const answer = async (words: string) => {
    const r = answerFor(asked.ref, words, [{ kind: "transcript", role: "user", text: words }]);
    if (!r.ok) throw new Error(r.reason);
    now += 60_000;
    await ledger.resume(key(1), r.ruling);
    await run();
  };
  await answer("not yet");
  expect((await ledger.get(key(1)))!.triage.verdict).toBe("blocked");
  await ledger.ask(key(1), asked.ref, asked.reason);
  await answer(`approve take for ${key(1)}`);
  const { triage } = (await ledger.get(key(1)))!;
  expect(triage).toMatchObject({ verdict: "take", override: { judged: "blocked" } });
  expect(triage.evidence!.files).toEqual(["apps/web/ship.ts"]);
});

test("a named protected code file narrows the take to its app once released", async () => {
  repo.offLimits = ["apps/web/cart.ts"];
  gh.tree["apps/api/pricing.ts"] = "export const price = applyCoupon(1);";
  gh.issues = [issue(1, "Coupon ignored in apps/web/cart.ts: `applyCoupon`", done)];
  const run = () => poll(repo, ledger, { runner: gh.runner, judge: confirmed(defaultJudge, approve) });
  await run();
  const held = (await ledger.get(key(1)))!;
  expect(held.triage).toMatchObject({ verdict: "blocked", reason: "touches off-limits paths: apps/web/cart.ts" });
  const asked = held.parked!.find(p => p.release)!;
  const { releaseFor } = await import("../lib/ruling");
  const words = `allow off-limits ${asked.release!.files.join(", ")} for ${key(1)}`;
  const ruling = releaseFor(asked.ref, key(1), words, [{ kind: "transcript", role: "user", text: words }]);
  if (!ruling.ok) throw new Error(ruling.reason);
  now += 60_000;
  await ledger.resume(key(1), ruling.ruling);
  await run();
  const { triage } = (await ledger.get(key(1)))!;
  expect(triage.verdict).toBe("take");
  expect(triage.evidence!.files).toEqual(["apps/web/cart.ts"]);
});

test("a protected workflow alone gives no fix location or release question", async () => {
  const unit = await scanIssue({});
  expect(unit.triage).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("no fix location") });
  expect(unit.parked?.some(p => p.release) ?? false).toBe(false);
});

test("a protected cartTotal definition still blocks alongside its caller", async () => {
  repo.offLimits = ["apps/web/cart.ts"];
  gh.tree["apps/web/checkout.ts"] += "\nexport const total = cartTotal();";
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  await poll(repo, ledger, { runner: gh.runner, judge: confirmed(defaultJudge, approve) });
  const unit = (await ledger.get(key(1)))!;
  expect(unit.triage).toMatchObject({ verdict: "blocked", reason: "touches off-limits paths: apps/web/cart.ts" });
  expect(unit.parked?.[0]?.release?.files).toEqual(["apps/web/cart.ts"]);
});

for (const files of [[], ["apps/web/cart.ts"]]) {
  test(`a named protected workflow blocks ${files.length ? "beside app code without a split" : "on its own"}`, async () => {
    repo.offLimits = [".github/workflows"];
    gh.tree[ci] = "name: CI";
    gh.issues = [issue(1, `CI fails in ${ci}.${files.length ? " Fix apps/web/cart.ts." : ""}`, done)];
    const [report] = await openIssues(SLUG, gh.runner);
    const gathered = await gather(report!, repo, gh.runner);
    await poll(repo, ledger, { runner: gh.runner });
    const unit = (await ledger.get(key(1)))!;
    expect(unit.triage.verdict).toBe("blocked");
    expect(unit.parked?.[0]?.release?.files).toEqual([ci]);
    expect(gathered.mainRead.files).toEqual(files);
  });
}

async function triageCart(title: string) {
  gh.issues = [issue(1, title, done)];
  const [report] = await openIssues(SLUG, gh.runner);
  return triageIssue(report!, repo, ledger, gh.runner, confirmed(defaultJudge, approve));
}

test("a dependency take withdraws the old workflow release and can dispatch", async () => {
  repo.offLimits = [".github/workflows"];
  gh.tree[ci] = "name: CI";
  const blocked = await triageCart(`Fix the scan in ${ci}`);
  expect(blocked.triage.verdict).toBe("blocked");
  const asked = blocked.parked![0]!;
  expect(asked.release?.files).toEqual([ci]);

  now += 60_000;
  const files = ["package-lock.json", "apps/shop/package.json"];
  await take(1, files, blocked.triage.opened!);
  const plan = await nextDispatches(ledger, 1, now);
  expect(plan.held).toEqual([]);
  expect(plan.units.map(u => u.key)).toEqual([key(1)]);
  const unit = (await ledger.get(key(1)))!;
  expect(unit.parked).toBeUndefined();
  expect(unit.withdrawn).toEqual([{ ref: asked.ref, question: asked.reason, release: asked.release, at: now,
    why: expect.stringContaining("newer triage no longer touches") }]);
});

test("a repeated block keeps the original release question until the change differs", async () => {
  repo.offLimits = [".github/workflows"];
  gh.tree[ci] = "name: CI";
  const title = `Fix the scan in ${ci}`;
  const first = await triageCart(title);
  const asked = first.parked![0]!;
  now += 60_000;
  const same = await triageCart(title);
  expect(same.parked).toEqual([asked]);
  expect(same.withdrawn).toBeUndefined();

  now += 60_000;
  const changed = await triageCart(`${title} and update apps/web/cart.ts`);
  expect(changed.parked).toHaveLength(1);
  expect(changed.parked![0]!.release?.files).toEqual([ci]);
  expect(changed.parked![0]!.release?.change).not.toBe(asked.release!.change);
  expect(changed.withdrawn).toMatchObject([{ ref: asked.ref, at: now }]);
});

test("changing protected targets on the same change withdraws only obsolete releases", async () => {
  const title = "Coupon ignored in `cartTotal`";
  repo.offLimits = ["apps/web/cart.ts"];
  const first = await triageCart(title);
  const asked = first.parked![0]!;
  const other = await ledger.ask(key(1), "coupon", "Which coupon wins?");
  const coupon = other.parked!.find(p => p.ref === "coupon")!;

  now += 60_000;
  repo.offLimits = ["apps/web/checkout.ts"];
  const changed = await triageCart(title);
  expect(changed.parked).toMatchObject([coupon, { release: { change: asked.release!.change, files: repo.offLimits } }]);
  expect(changed.withdrawn).toMatchObject([{ ref: asked.ref, at: now }]);

  now += 60_000;
  repo.offLimits = [];
  const cleared = await triageCart(title);
  expect(cleared.triage).toMatchObject({ verdict: "take", change: asked.release!.change });
  expect(cleared.parked).toEqual([coupon]);
  expect(cleared.withdrawn?.map(w => w.ref)).toEqual([asked.ref, changed.parked![1]!.ref]);
});

test("a release adds every named protected target alongside the app files", async () => {
  const notes = "docs/cart.md";
  repo.offLimits = [".github/workflows", "docs", "apps/web/cart.ts"];
  gh.tree[ci] = "name: CI";
  gh.tree[notes] = "Cart totals";
  gh.issues = [issue(1, `Update ${ci} and ${notes} for \`cartTotal\`.`, done)];
  const run = () => poll(repo, ledger, { runner: gh.runner, judge: confirmed(defaultJudge, approve) });
  await run();
  const asked = (await ledger.get(key(1)))!.parked!.find(p => p.release)!;
  const { releaseFor } = await import("../lib/ruling");
  const words = `allow off-limits ${asked.release!.files.join(", ")} for ${key(1)}`;
  const ruling = releaseFor(asked.ref, key(1), words, [{ kind: "transcript", role: "user", text: words }]);
  if (!ruling.ok) throw new Error(ruling.reason);
  now += 60_000;
  await ledger.resume(key(1), ruling.ruling);
  await run();
  const { triage } = (await ledger.get(key(1)))!;
  expect(triage.verdict).toBe("take");
  expect(triage.evidence!.files.slice().sort()).toEqual([ci, notes, "apps/web/cart.ts", "apps/web/checkout.ts"].sort());
  expect(triage.change).toBe(asked.release!.change);
});

test("a new off-limits ruling on a take with no merged PR triages the issue again and takes it", async () => {
  repo.offLimits = ["apps/web/cart.ts"];
  gh.issues = [issue(42, "Coupon ignored in `cartTotal`", done)];
  await poll(repo, ledger, { runner: gh.runner });
  const blocked = (await ledger.get(key(42)))!;
  expect(blocked).toMatchObject({ state: "blocked", triage: { verdict: "blocked" } });
  const asked = blocked.parked!.find(p => p.release)!;
  expect(asked.release).toEqual({ change: expect.stringMatching(/^take:[0-9a-f]{16}$/), files: ["apps/web/cart.ts"] });
  const { releaseFor } = await import("../lib/ruling");
  const words = `allow off-limits apps/web/cart.ts for ${key(42)}`;
  now += 60_000;
  const ruling = releaseFor(asked.ref, key(42), words, [{ kind: "transcript", role: "user", text: words }]);
  if (!ruling.ok) throw new Error(ruling.reason);
  await ledger.resume(key(42), ruling.ruling);
  const report = await poll(repo, ledger, { runner: gh.runner });
  expect(report.errors).toEqual([]);
  expect(report.triaged.map(r => [r.key, r.verdict])).toEqual([[key(42), "take"]]);
  expect(await ledger.get(key(42))).toMatchObject({ state: "triaged", triage: { verdict: "take", change: asked.release!.change } });
  expect(gh.calls.filter(c => c.startsWith("gh pr view"))).toEqual([]);
});

test("with three links, each blocked PR rotates to the back until every link is judged", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  gh.merged = [{ number: 9, url: prUrl(9), title: "Add failing test, refs #1", body: "" },
    { number: 10, url: prUrl(10), title: "Add another failing test, refs #1", body: "" },
    { number: 12, url: prUrl(12), title: "Fixes #1", body: "Run cart.test.ts" }];
  for (const n of [9, 10]) gh.prs.set(prUrl(n), { state: "MERGED", files: [{ path: "apps/web/cart.test.ts" }] });
  gh.prs.set(prUrl(12), { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  await poll(repo, ledger, { runner: gh.runner });
  const verdict = async () => (await ledger.get(key(1)))!.triage;
  expect(await verdict()).toMatchObject({ verdict: "blocked", verifyPr: prUrl(9) });
  const options = { runner: gh.runner, olderThanMs: 0, max: 1 };
  await retriageBlocked(repo, ledger, { ...options, now: now += 60_000 });
  expect(await verdict()).toMatchObject({ verdict: "blocked", verifyPr: prUrl(10) });
  await retriageBlocked(repo, ledger, { ...options, now: now += 60_000 });
  expect(await verdict()).toMatchObject({ verdict: "verify", verifyPr: prUrl(12) });
});

test("poll refreshes an existing verification against its recorded PR when another fix ranks first", async () => {
  await oldVerify(1);
  gh.issues = [issue(1, "Orders", "See apps/api/orders.ts")];
  gh.merged = [{ number: 6200, url: prUrl(6200), title: "Fixes #1", body: "Run orders.test.ts" },
    { number: 6180, url: oldPr, title: "Refs #1", body: "Run orders.test.ts" }];
  gh.prs.set(oldPr, { state: "MERGED", files: [{ path: "apps/api/orders.ts" }] });
  expect((await poll(repo, ledger, { runner: gh.runner })).triaged.map(r => r.verdict)).toEqual(["verify"]);
  expect((await ledger.get(key(1)))!.triage.verifyPr).toBe(oldPr);
});

test("poll recovers a split block's missing PR without hiding a later fix", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  await ledger.triage(key(1), "blocked", { verifyPr: prUrl(9), reason: "Split verification across multiple packages: apps/web, apps/api",
    attempt: { command: "git rev-parse origin/main", output: SHA } });
  gh.prs.set(prUrl(9), { state: "MERGED", title: "Add failing test, refs #1", body: "", mergeCommit: { oid: SHA } });
  gh.merged = [{ number: 12, url: prUrl(12), title: "Fixes #1", body: "Run cart.test.ts" }];
  gh.prs.set(prUrl(12), { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  expect((await poll(repo, ledger, { runner: gh.runner })).triaged.map(r => r.verdict)).toEqual(["verify"]);
  const { triage } = (await ledger.get(key(1)))!;
  expect(triage.verifyPr).toBe(prUrl(12));
  expect(triage.evidence!.prSearch.output).toContain(prUrl(9));
});

test("a failed direct PR read leaves other fixes available unless GitHub rate limits the pass", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  await ledger.triage(key(1), "blocked", { verifyPr: prUrl(9), reason: "Test hygiene only",
    attempt: { command: "gh pr list", output: "refs #9" } });
  gh.merged = [{ number: 12, url: prUrl(12), title: "Fixes #1", body: "Run cart.test.ts" }];
  gh.prs.set(prUrl(12), { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  const attempt = (error: Error) => retriageBlocked(repo, ledger, {
    now, olderThanMs: 0, max: 1, runner: async (file, args, cwd) => {
      if (args[0] === "pr" && args[1] === "view" && args[2] === prUrl(9)) throw error;
      return gh.runner(file, args, cwd);
    },
  });
  const limited = new RateLimited(now + 60_000);
  await expect(attempt(limited)).rejects.toBe(limited);
  expect(rows()).toHaveLength(1);
  expect((await attempt(new Error("PR unavailable"))).rows.map(r => r.to)).toEqual(["verify"]);
  expect((await ledger.get(key(1)))!.triage.verifyPr).toBe(prUrl(12));
});

test("a temporary search miss keeps a known merged reference through poll, re-triage and dispatch", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  const reason = `merged ${prUrl(9)} refs this issue: check whether it fixed it before building`;
  appendFileSync(join(dir, "ledger.jsonl"), JSON.stringify({ type: "triage", key: key(1), at: now, verdict: "blocked", reason,
    attempt: { command: "gh pr list", output: "refs #9" } }) + "\n");
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.state).toBe("blocked");
  const options = { runner: gh.runner, now, olderThanMs: 3 * DAY_MS, max: 5 };
  const skipped = { rows: [{ key: key(1), from: "blocked", to: "blocked", reason: expect.stringMatching(/skipped.*pull\/9/i) }], errors: [] };
  expect(await retriageBlocked(repo, ledger, { ...options, dryRun: true })).toEqual(skipped);
  expect(rows()).toHaveLength(1);
  expect(await retriageBlocked(repo, ledger, options)).toEqual(skipped);
  expect((await ledger.get(key(1)))!.retriageFailure).toMatchObject({ at: now, count: 1 });
  expect(await retriageBlocked(repo, ledger, options)).toEqual({ rows: [], errors: [] });
  expect((await dispatchReady(ledger, 1, now, dispatchDeps().deps)).placed).toEqual([]);
  expect((await ledger.get(key(1)))!.triage.reason).toBe(reason);
  expect(takeOrder(await ledger.list())).toEqual([]);

  gh.prs.set(prUrl(9), { state: "MERGED", title: "See #1", body: "Refs #10" });
  now += 15 * 60_000;
  expect(await retriageBlocked(repo, ledger, { ...options, now })).toEqual(skipped);
  expect((await ledger.get(key(1)))!.retriageFailure).toMatchObject({ at: now, count: 2 });
  gh.prs.set(prUrl(9), { state: "MERGED", title: "Coupon", body: "Refs #1. Check cart.test.ts", mergeCommit: { oid: SHA },
    files: [{ path: "apps/web/cart.ts" }] });
  now += 30 * 60_000;
  expect((await retriageBlocked(repo, ledger, { ...options, now })).rows.map(r => r.to)).toEqual(["verify"]);
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verifyPr: prUrl(9),
    evidence: { files: ["apps/web/cart.test.ts"], verifyPlan: { close: { fix: SHA } } } });
});

test("dispatch keeps the merged PR when an off-limits path blocks verification", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  gh.merged = [{ number: 9, url: prUrl(9), title: "Refs #1", body: "Check cart.test.ts" }];
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.state).toBe("triaged");
  repo.offLimits = ["apps/web/cart.test.ts"];
  expect((await nextDispatches(ledger, 1, now, dispatchDeps().deps)).units).toEqual([]);
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "blocked", verifyPr: prUrl(9) });
  gh.merged = [];
  now += 4 * DAY_MS;
  const report = await retriageBlocked(repo, ledger, { runner: gh.runner, now, olderThanMs: 3 * DAY_MS, max: 5 });
  expect(report.rows).toEqual([{ key: key(1), from: "blocked", to: "blocked", reason: expect.stringMatching(/skipped.*pull\/9/i) }]);
  expect(takeOrder(await ledger.list())).toEqual([]);
});

test("a merged ref uses only the PR's touched tests and ignores open PR stacks", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", `See apps/web/cart.ts.\n\n${done}`)];
  gh.merged = [{ number: 9, url: `https://github.com/${SLUG}/pull/9`, title: "web: keep coupon in total", body: "Refs #1" }];
  const files = ["apps/web/cart.test.ts", "apps/web/checkout.spec.ts"];
  gh.prs.set(gh.merged[0]!.url, { state: "MERGED", files: [...files, "apps/web/cart.ts", "../outside.test.ts"].map(path => ({ path })) });
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "verify", evidence: { files } });
  const { deps } = dispatchDeps();
  const result = await dispatchReady(ledger, 1, now, { ...deps, openPrs: async () => { throw new Error("should not stack"); },
    place: async ({ unit, brief, reserve, stackOn }) => {
      expect(stackOn).toBeUndefined();
      expect(unit.triage.verdict).toBe("verify");
      for (const path of files) expect(brief.text).toContain(path);
      expect(brief.text).not.toContain("Resolve the issue");
      await reserve({ runId: "check", host: "box", leaseMs: 60_000, verifySha: SHA });
    } });
  expect(result.placed[0]!.attempts[0]).toMatchObject({ verifySha: SHA, files });
  await expect(ledger.finish(key(1), "check", "closed")).rejects.toThrow("recorded result");
  await expect(ledger.finish(key(1), "check", { type: "verification", proof: { sha: SHA, status: "pass",
    checks: [{ command: `bun test ./${files[0]}`, exit: 0, output: "1 pass" }] } })).rejects.toThrow("Missing passing test evidence");
});

test("a qualified closing link on a still-open issue needs proof too", async () => {
  for (let i = 0; i < 9; i++) gh.tree[`apps/web/widgets/w${i}.ts`] = "uses legacyFormat()";
  gh.issues = [
    issue(1, "Coupon ignored in `cartTotal`", done),
    issue(2, "`applyCoupon` wrong in web and api", done),
    issue(3, "Remove `legacyFormat`", done),
  ];
  gh.merged = [{ number: 41, url: `https://github.com/${SLUG}/pull/41`, title: "Coupon fix", body: "This closes owner/name#1." }];
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!).toMatchObject({
    state: "blocked", triage: { verdict: "verify", verifyPr: `https://github.com/${SLUG}/pull/41` },
  });
  expect((await ledger.get(key(2)))!).toMatchObject({
    state: "split", triage: { verdict: "split", parts: ["apps/web: apps/web/cart.ts", "apps/api: apps/api/orders.ts"] },
  });
  expect((await ledger.get(key(3)))!).toMatchObject({ state: "blocked", triage: { verdict: "blocked", reason: "too large for one unit: 9 files match" } });
});

test("a take without files, a done check or over a merged fix never reaches the ledger as a take", async () => {
  gh.issues = [issue(1, "`cartTotal`", "no section"), issue(2, "`cartTotal` again", done)];
  gh.merged = [{ number: 41, url: `https://github.com/${SLUG}/pull/41`, title: "fix", body: "Fixes owner/name#2" }];
  const careless: Judge = ({ issue: { number } }) => number === 1
    ? { verdict: "take", reason: "looks easy" }
    : { verdict: "take", reason: "looks easy", files: ["apps/web/cart.ts"], doneCheck: "it works" };
  await poll(repo, ledger, { runner: gh.runner, judge: careless });
  expect((await ledger.get(key(1)))!.triage).toMatchObject({ verdict: "blocked", reason: "take refused: it lacks files and a done check" });
  expect((await ledger.get(key(2)))!.triage).toMatchObject({ verdict: "verify", verifyPr: `https://github.com/${SLUG}/pull/41` });
  expect(rows().filter(r => r.type === "triage" && r.verdict === "take")).toEqual([]);
});

test("the agent session can override the judge, and its reason is recorded", async () => {
  const reposFile = join(dir, "fleet-repos.json");
  writeFileSync(reposFile, JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 300, digestAt: "18:00", repos: [repo] } }));
  process.env.FLEET_REPOS = reposFile;
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  gh.issues = [issue(5, "Slow page", "No code named.")];
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const code = await orchestrateCli(["triage", key(5), "take", "--reason", "I read it: it is the cart", "--files", "apps/web/cart.ts", "--done", "page loads under 1s"], gh.runner);
    expect(code).toBe(0);
  } finally {
    log.mockRestore();
  }
  const unit = new Ledger(join(dir, "ledger.jsonl"));
  expect((await unit.get(key(5)))!.triage).toMatchObject({
    verdict: "take", reason: "I read it: it is the cart", override: { reason: "I read it: it is the cart", judged: "blocked" },
    evidence: { files: ["apps/web/cart.ts"], doneCheck: "page loads under 1s" },
  });
});

const DAY_MS = 86_400_000;

test("retriage is configurable per repo and validates its settings", () => {
  const settings = (retriage: unknown) => parseOrchestrate({ pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone, retriage }] }, dir).repos[0]!.retriage;
  expect(settings({})).toEqual({ perPass: 5, olderThanMs: 3 * DAY_MS });
  expect(settings({ perPass: 0, olderThan: "12h" })).toEqual({ perPass: 0, olderThanMs: 12 * 3_600_000 });
  expect(parseOrchestrate({ pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone }] }, dir).repos[0]!.retriage).toBeUndefined();
  for (const bad of [null, [], { perPass: -1 }, { perPass: 1.5 }, { perPass: "5" }, { olderThan: 3 }, { olderThan: "3 days" }, { olderThan: "0d" }])
    expect(() => settings(bad)).toThrow(/retriage/);
});

test("retriage judges stale blocked units again, oldest first, and leaves the principal's units alone", async () => {
  const stuck = "none of the issue's key strings is on origin/main: it may be fixed already or need a person";
  gh.issues = [1, 2, 4, 5, 7].map(n => issue(n, `Crash in \`shipQuote\` (${n})`, done));
  await poll(repo, ledger, { runner: gh.runner });
  gh.issues.push(issue(6, "Crash in `shipQuote` (6)", done));
  await ledger.triage(key(6), "blocked", { reason: "the owner decides this", attempt: { command: "read", output: "by hand" }, override: { reason: "the owner decides this", judged: "blocked" } });
  await ledger.ask(key(5), "q-5", "Which carrier wins?");
  await ledger.escalate(key(7), "the owner must choose a carrier");
  now = DAY + DAY_MS;
  gh.issues.push(issue(3, "Crash in `freightQuote`", done));
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.list()).filter(u => u.state === "blocked").map(u => u.key)).toEqual([1, 2, 4, 5, 6, 3].map(key));

  // Main moves; nothing about the issues changes, so a poll alone never looks at them again.
  gh.tree["apps/web/ship.ts"] = "export const shipQuote = () => 0;";
  gh.issues.find(i => i.number === 4)!.labels = ["on-hold"];
  now = DAY + 3 * DAY_MS + 3_600_000;
  const options = { runner: gh.runner, olderThanMs: 3 * DAY_MS, now };
  const first = await retriageBlocked(repo, ledger, { ...options, max: 1 });
  expect(first).toEqual({ rows: [{ key: key(1), from: "blocked", to: "take", reason: "1 file(s) on origin/main match the issue" }], errors: [] });
  const rest = await retriageBlocked(repo, ledger, { ...options, max: 20 });
  expect(rest.rows.map(r => [r.key, r.to])).toEqual([[key(2), "take"]]);
  expect((await ledger.get(key(2)))!.state).toBe("triaged");
  for (const n of [4, 5, 6]) expect((await ledger.get(key(n)))!.triage.at).toBe(DAY);
  expect((await ledger.get(key(7)))!.state).toBe("escalated");
  expect(rows().filter(r => r.type === "triage" && r.key === key(1)).map(r => r.verdict)).toEqual(["blocked", "take"]);

  // A unit blocked again starts a fresh wait.
  now = DAY + 5 * DAY_MS;
  const again = await retriageBlocked(repo, ledger, { ...options, now, max: 20 });
  expect(again.rows).toEqual([{ key: key(3), from: "blocked", to: "blocked", reason: stuck }]);
  expect((await ledger.get(key(3)))!.triage.at).toBe(now);
  expect((await retriageBlocked(repo, ledger, { ...options, now, max: 20 })).rows).toEqual([]);
  expect(rows().filter(r => r.type === "triage" && r.key === key(3))).toHaveLength(2);
});

test("retriage looks at once at units blocked under other triage code, oldest first, within the cap and the same exclusions", async () => {
  const stuck = "none of the issue's key strings is on origin/main: it may be fixed already or need a person";
  gh.issues = [1, 2, 3, 4, 6, 7].map(n => issue(n, `Crash in \`shipQuote\` (${n})`, done));
  await poll(repo, ledger, { runner: gh.runner });
  await ledger.triage(key(6), "blocked", { reason: "the owner decides this", attempt: { command: "read", output: "by hand" }, override: { reason: "the owner decides this", judged: "blocked" } });
  await ledger.escalate(key(7), "the owner must choose a carrier");
  gh.issues.find(i => i.number === 4)!.labels = ["on-hold"];
  // A verdict recorded before verdicts carried a stamp.
  appendFileSync(join(dir, "ledger.jsonl"), JSON.stringify({ type: "triage", key: key(5), at: DAY, verdict: "blocked", reason: stuck, attempt: { command: "git grep", output: "" } }) + "\n");
  gh.issues.push(issue(5, "Crash in `shipQuote` (5)", done));
  expect(rows().filter(r => r.type === "triage" && r.key !== key(5)).every(r => r.code === TRIAGE_CODE)).toBe(true);

  now = DAY + 3_600_000;
  const options = { runner: gh.runner, olderThanMs: 3 * DAY_MS, now, max: 20 };
  const unchanged = await retriageBlocked(repo, ledger, options);
  expect(unchanged).toEqual({ rows: [{ key: key(5), from: "blocked", to: "blocked", reason: stuck }], errors: [] });
  expect((await ledger.get(key(5)))!.triage).toMatchObject({ at: now, code: TRIAGE_CODE });
  expect((await retriageBlocked(repo, ledger, options)).rows).toEqual([]);

  const changed = { ...options, code: "0123456789ab" };
  expect((await retriageBlocked(repo, ledger, { ...changed, max: 2 })).rows.map(r => r.key)).toEqual([key(1), key(2)]);
  expect((await retriageBlocked(repo, ledger, changed)).rows.map(r => r.key)).toEqual([3, 1, 2, 5].map(key));
  for (const n of [4, 6]) expect((await ledger.get(key(n)))!.triage.at).toBe(DAY);
  expect((await ledger.get(key(7)))!.state).toBe("escalated");
});

test("a follow-up from an open PR waits for that PR, whose code is not on main yet", async () => {
  const from = (repoName: string, n: number) => `${done}\n\nFrom https://github.com/${repoName}/pull/${n} at ${SHA} (apps/web/cart.ts:3).\n\n<!-- fleet-follow-up:PRRT_${n} -->`;
  gh.issues.push(issue(1, "Coupon ignored in `cartTotal`", from(SLUG, 41)), issue(2, "Coupon ignored in `cartTotal`", from(SLUG, 42)),
    issue(3, "Coupon ignored in `cartTotal`", from("other/shop", 41)), issue(4, "Coupon ignored in `cartTotal`", `${done}\n\nSeen in https://github.com/${SLUG}/pull/41 at noon.`),
    issue(5, "Coupon ignored in `cartTotal`", `A follow-up reads:\n${from(SLUG, 41)}\n\nIt should name the cart.`));
  gh.prs.set(prUrl(41), { state: "OPEN" }).set(prUrl(42), { state: "CLOSED" });
  const run = async () => (await poll(repo, ledger, { runner: gh.runner })).triaged.map(r => r.key);
  expect(await run()).toEqual([2, 3, 4, 5].map(key));
  expect(await ledger.get(key(1))).toBeUndefined();
  gh.prs.set(prUrl(41), { state: "MERGED" });
  expect(await run()).toEqual([key(1)]);
});

async function blockedCartIssues(count: number) {
  for (let n = 1; n <= count; n++) {
    gh.issues.push(issue(n, "Coupon ignored in `cartTotal`", done));
    await ledger.triage(key(n), "blocked", { reason: "No matching files", attempt: { command: "git grep", output: "" } });
    now++;
  }
}

test("a secondary rate limit on the first merged search leaves all five issues immediately eligible", async () => {
  await blockedCartIssues(5);
  const github = backoffRunner(async (file, args, cwd) => {
    if (args[0] === "pr" && args[1] === "list") throw new Error("HTTP 403: You have exceeded a secondary rate limit");
    return gh.runner(file, args, cwd);
  }, () => now);
  const options = { now, olderThanMs: 0, max: 5 };
  await expect(retriageBlocked(repo, ledger, { ...options, runner: github.runner })).rejects.toBeInstanceOf(RateLimited);
  expect(rows().map(r => r.type)).toEqual(Array(5).fill("triage"));
  expect((await retriageBlocked(repo, ledger, { ...options, runner: gh.runner })).rows.map(r => r.key)).toEqual([1, 2, 3, 4, 5].map(key));
});

test("five oversized PR failures back off across reloads and rotate behind newer blocked issues", async () => {
  await blockedCartIssues(7);
  repo.offLimits = ["auth"];
  gh.merged = [{ number: 9, url: prUrl(9), title: "Refs #1, #2, #3, #4, #5", body: "" }];
  gh.prs.set(prUrl(9), { state: "MERGED", changedFiles: 3100, files: Array.from({ length: 100 }, (_, i) => ({ path: `src/${i}.ts` })) });
  const reason = "Cannot check off-limits paths without the linked PR's files";
  const errors = [1, 2, 3, 4, 5].map(n => ({ key: key(n), reason }));
  const options = { runner: gh.runner, olderThanMs: 3 * DAY_MS, max: 5, code: "0123456789ab" };
  const before = (await ledger.get(key(1)))!.triage;
  expect(await retriageBlocked(repo, ledger, { ...options, now, dryRun: true })).toEqual({ rows: [], errors });
  expect(rows()).toHaveLength(7);
  expect(await retriageBlocked(repo, ledger, { ...options, now })).toEqual({ rows: [], errors });
  const reopened = new Ledger(join(dir, "ledger.jsonl"), { now: () => now });
  expect(await reopened.get(key(1))).toMatchObject({ triage: before, retriageFailure: { at: now, error: reason } });
  now += 60_000;
  const next = await retriageBlocked(repo, reopened, { ...options, now, max: 1 });
  expect(next.rows.map(r => r.key)).toEqual([key(6)]);
  expect(await retriageBlocked(repo, reopened, { ...options, now, dryRun: true }))
    .toMatchObject({ errors: [], rows: [{ key: key(7) }] });
  now += 14 * 60_000;
  expect((await retriageBlocked(repo, reopened, { ...options, now, max: 1 })).rows.map(r => r.key)).toEqual([key(7)]);
  expect((await retriageBlocked(repo, reopened, { ...options, now })).errors).toEqual(errors);
  for (const minutes of [30, 60, 120, 240, 480, 960, 1440, 1440]) {
    now += minutes * 60_000 - 1;
    expect(await retriageBlocked(repo, reopened, { ...options, now })).toEqual({ rows: [], errors: [] });
    now++;
    expect((await retriageBlocked(repo, reopened, { ...options, now })).errors).toEqual(errors);
  }
  gh.prs.set(prUrl(9), { state: "MERGED", files: [{ path: "apps/web/cart.ts" }, { path: "apps/web/cart.test.ts" }] });
  now += DAY_MS;
  expect((await retriageBlocked(repo, reopened, { ...options, now })).rows.map(r => r.to)).toEqual(Array(5).fill("verify"));
  expect((await reopened.get(key(1)))!.retriageFailure).toBeUndefined();
});

test("a manual block on the next candidate wins while re-triage judges the first", async () => {
  await blockedCartIssues(3);
  const override = { reason: "Wait for pricing approval", judged: "blocked" as const };
  const judge: Judge = async input => {
    if (input.issue.number === 1) await ledger.triage(key(2), "blocked", {
      reason: override.reason, override, attempt: { command: "read", output: "by hand" },
    });
    return defaultJudge(input);
  };
  const report = await retriageBlocked(repo, ledger, { runner: gh.runner, judge, now, olderThanMs: 0, max: 2 });
  expect(report.rows.map(r => r.key)).toEqual([key(1), key(3)]);
  expect(report.errors).toEqual([]);
  expect((await ledger.get(key(2)))!.triage.override).toEqual(override);
});

test("a hold or a replacement verdict at the same timestamp wins during judgment", async () => {
  await blockedCartIssues(2);
  const other = new Ledger(join(dir, "ledger.jsonl"), { now: () => DAY + 1 });
  const judge: Judge = async input => {
    if (input.issue.number === 1) await other.ask(key(1), "pricing", "Should coupons stack?");
    else await other.triage(key(2), "blocked", { reason: "Different evidence", attempt: { command: "read", output: "new" } });
    return defaultJudge(input);
  };
  expect(await retriageBlocked(repo, ledger, { runner: gh.runner, judge, now, olderThanMs: 0, max: 5 })).toEqual({ rows: [], errors: [] });
  expect(await ledger.get(key(1))).toMatchObject({ state: "blocked", parked: [{ ref: "pricing" }] });
  expect((await ledger.get(key(2)))!.triage.reason).toBe("Different evidence");
});

test("a late judgment failure cannot put a new manual verdict into backoff", async () => {
  await blockedCartIssues(1);
  const judge: Judge = async () => {
    await ledger.triage(key(1), "blocked", { reason: "Await approval", override: { reason: "Await approval", judged: "blocked" },
      attempt: { command: "read", output: "by hand" } });
    throw new Error("Judgment timed out");
  };
  const report = await retriageBlocked(repo, ledger, { runner: gh.runner, judge, now, olderThanMs: 0, max: 5 });
  expect(report.errors).toEqual([{ key: key(1), reason: "Judgment timed out" }]);
  expect(rows().map(r => r.type)).toEqual(["triage", "triage"]);
  expect((await ledger.get(key(1)))!.triage.override?.reason).toBe("Await approval");
});

test("fleet orchestrate retriage prints old and new verdicts, and a dry run records nothing", async () => {
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ orchestrate: { pollIntervalSec: 120, digestAt: "18:00", repos: [repo] } }));
  gh.issues = [issue(1, "Crash in `shipQuote`", done), issue(2, "Crash in `shipQuote` too", done)];
  await poll(repo, new Ledger(process.env.FLEET_LEDGER, { now: () => Date.now() - 4 * DAY_MS }), { runner: gh.runner });
  gh.tree["apps/web/ship.ts"] = "export const shipQuote = () => 0;";
  const out: string[] = [], err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => { out.push(line); });
  const error = spyOn(console, "error").mockImplementation((line: string) => { err.push(line); });
  try {
    expect(await orchestrateCli(["retriage", "--repo", SLUG, "--max", "1", "--dry-run"], gh.runner)).toBe(0);
    expect(out).toEqual([`${SLUG}: 1 re-triaged (dry run, nothing recorded)`, `  ${key(1)} blocked -> blocked: ${NO_JUDGE}`]);
    expect(rows().filter(r => r.type === "triage")).toHaveLength(2);
    expect(await orchestrateCli(["retriage", "--repo", SLUG, "--older-than", "3d"], gh.runner)).toBe(0);
    expect(out.slice(2)).toEqual([`${SLUG}: 2 re-triaged`, ...[1, 2].map(n => `  ${key(n)} blocked -> blocked: ${NO_JUDGE}`)]);
    expect(rows().filter(r => r.type === "triage").map(r => r.verdict)).toEqual(["blocked", "blocked", "blocked", "blocked"]);
    expect(await orchestrateCli(["retriage", "--repo", SLUG, "--older-than", "5d"], gh.runner)).toBe(0);
    expect(out.at(-1)).toBe(`${SLUG}: 0 re-triaged`);
    for (const args of [[], ["--repo"], ["--repo", SLUG, "--max", "0"], ["--repo", SLUG, "--older-than", "3 days"], ["--repo", SLUG, "--dry"]])
      expect(await orchestrateCli(["retriage", ...args], gh.runner)).toBe(2);
    expect(err.every(line => line.includes("retriage --repo owner/name [--older-than 3d] [--max N] [--dry-run]"))).toBe(true);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});

test("the brief carries the full thread, the repo's agent rules at origin/main and the per-repo rules file", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  gh.threads.set(1, {
    title: "Coupon ignored", body: "The cart drops coupons.", url: `https://github.com/${SLUG}/issues/1`,
    author: { login: "ana" }, createdAt: "2026-12-01T00:00:00Z",
    comments: [
      { author: { login: "ben" }, createdAt: "2026-12-02T00:00:00Z", body: "Only with two coupons." },
      { author: { login: "ana" }, createdAt: "2026-12-03T00:00:00Z", body: "Also on mobile." },
    ],
  });
  writeFileSync(repo.rulesFile!, "Ask before renaming exports.");
  await poll(repo, ledger, { runner: gh.runner });
  const brief = await buildBrief((await ledger.get(key(1)))!, [repo], gh.runner);
  expect(brief.agentRules).toEqual([".github/copilot-instructions.md", ".github/instructions/style.md", "AGENTS.md", "CLAUDE.md", "apps/web/AGENTS.md"]);
  for (const text of ["The cart drops coupons.", "@ben commented", "Only with two coupons.", "Also on mobile.",
    "Run bun test before you hand back.", "Never touch migrations.", "Prefer small diffs.", "Two-space indent.",
    "The web app uses Svelte.", "Ask before renaming exports.", "Done check: The cart total includes the coupon.", `origin/main ${SHA.slice(0, 12)}`]) {
    expect(brief.text).toContain(text);
  }
  expect(brief.text).not.toContain("The API is Hono.");
  // Only placement knows which commit the checkout starts from.
  expect(brief.text).not.toContain("starting from");
  expect(brief.userRules).toBe(repo.rulesFile);

  rmSync(repo.rulesFile!);
  gh.tree = { "apps/web/cart.ts": "cartTotal" };
  const bare = await buildBrief((await ledger.get(key(1)))!, [repo], gh.runner);
  expect(bare.agentRules).toEqual([]);
  // The proof refuses a table test, so the builder has to know before it writes one.
  expect(bare.text).toContain(SABOTAGE_NAME);
  expect(bare.userRules).toBeUndefined();
  expect(bare.text).toContain("Also on mobile.");

  const macTests = ["apps/web/e2e/*-walk-*.spec.ts", "apps/web/e2e/print.spec.ts"];
  const told = (await buildBrief((await ledger.get(key(1)))!, [{ ...repo, macTests }], gh.runner)).text;
  expect(told).toContain("## Tests that run only on the Mac");
  expect(told).toContain("`apps/web/e2e/*-walk-*.spec.ts`, `apps/web/e2e/print.spec.ts`");
  expect(told).toContain("Do not run them here");
  expect((await buildBrief((await ledger.get(key(1)))!, [{ ...repo, macTests: [] }], gh.runner)).text).toBe(bare.text);
});

test("verifying a merged PR never picks a macTests file its body lists, unless the PR changed that file", async () => {
  const url = `https://github.com/${SLUG}/pull/9`, walk = "apps/web/e2e/cart-walk-1.spec.ts", own = "apps/web/cart.test.ts";
  const listing = { ...repo, macTests: ["apps/web/e2e/*-walk-*.spec.ts"] };
  const twin = "apps/admin/e2e/cart-walk-1.spec.ts", short = "e2e/cart-walk-1.spec.ts";
  for (const path of [walk, own]) gh.tree[path] = "import { test } from 'bun:test';";
  gh.issues = [issue(1, "Coupon ignored", done)];
  const row = (file: string, status: string, ...command: string[]) => ({ file, markers: ["Save"], command, cases: ["saves"], status });
  const report = (...tests: ReturnType<typeof row>[]) => prBody({
    review: { status: "off", reason: "off", findings: [] } as unknown as DiffReview, simplify: [], fail_before: [],
    timeouts: { raises: [], violations: [] }, markers: { changed: [], tests, matched: tests.length, partial: false },
  } as unknown as Parameters<typeof prBody>[0]);
  const ownRow = row(own, "pass", "bun", "test", "cart.test.ts"), walkRow = row(walk, "left-for-mac", "bunx", "playwright", "test", short);
  gh.merged = [{ number: 9, url, title: "Refs #1", body: report(ownRow, walkRow) }];
  const picked = async (entry: typeof repo, ...changed: string[]) => {
    gh.prs.set(url, { state: "MERGED", files: ["apps/web/cart.ts", ...changed].map(path => ({ path })) });
    const [report] = await openIssues(SLUG, gh.runner);
    return (await gather(report!, entry, gh.runner)).prSearch.refs[0]!.tests;
  };
  expect(await picked(repo, own)).toEqual([own, walk]);
  expect(await picked(listing, own)).toEqual([own]);
  expect(await picked(listing, own, walk)).toEqual([own, walk]);
  for (const body of [walk, `Ran bunx playwright test ${short}`, report(walkRow)]) {
    gh.merged[0]!.body = body;
    expect(await picked(listing, own)).toEqual([own]);
  }

  // The command's shorter path now fits two tracked files.
  gh.tree[twin] = gh.tree[walk]!;
  gh.merged[0]!.body = report(ownRow, walkRow);
  expect(await picked(listing, own)).toEqual([own]);
  gh.merged[0]!.body = report(ownRow, walkRow, row(twin, "pass", "bunx", "playwright", "test", short));
  expect(await picked(listing, own)).toEqual([own, twin]);
});

async function take(n: number, files: string[], opened: string, rank = repo.priority.length) {
  return ledger.triage(key(n), "take", {
    opened, rank, evidence: { prSearch: { command: "gh pr list", output: "none" }, mainRead: { command: "git grep", output: "hit" }, files, doneCheck: "tests pass" },
  });
}

test("one issue list read includes the oldest issue beyond the first 500", async () => {
  gh.issues = Array.from({ length: 501 }, (_, i) => issue(501 - i, "Fix rounding", done));
  const issues = await openIssues(SLUG, gh.runner);
  expect(gh.calls.filter(call => call.startsWith("gh issue list"))).toHaveLength(1);
  expect(issues).toHaveLength(501);
  expect(issues.at(-1)?.number).toBe(1);
});

test("take units run by app priority then age; a lower one starts only when every higher one conflicts", async () => {
  await take(1, ["apps/api/orders.ts"], "2026-01-01T00:00:00Z", 1);
  await take(2, ["apps/web/cart.ts"], "2026-06-01T00:00:00Z", 0);
  await take(3, ["apps/web/checkout.ts"], "2026-03-01T00:00:00Z", 0);
  expect(takeOrder(await ledger.list()).map(u => u.key)).toEqual([key(3), key(2), key(1)]);
  expect((await nextDispatches(ledger, 1, now)).units.map(u => u.key)).toEqual([key(3)]);

  // A run in flight on checkout.ts blocks #3; the next web unit goes before the older API one.
  await take(4, ["apps/web/checkout.ts"], "2025-01-01T00:00:00Z", 5);
  await ledger.dispatch(key(4), { runId: "r4", host: "box", files: ["apps/web/checkout.ts"], leaseMs: 60_000 });
  expect((await nextDispatches(ledger, 1, now)).units.map(u => u.key)).toEqual([key(2)]);
  expect((await nextDispatches(ledger, 3, now)).units.map(u => u.key)).toEqual([key(2), key(1)]);

  // Two candidates on the same file: only the higher one starts this round.
  await take(5, ["apps/web/cart.ts"], "2025-01-01T00:00:00Z", 0);
  expect((await nextDispatches(ledger, 3, now)).units.map(u => u.key)).toEqual([key(5), key(1)]);
});

test("bumps naming different importers reserve the same app manifest and lockfile", async () => {
  const vite = "apps/web/vite.config.ts", lint = "apps/web/eslint.config.ts";
  const manifest = "apps/web/package.json", lock = "apps/web/bun.lock";
  gh.tree = {
    [vite]: 'import react from "@vitejs/plugin-react";',
    [lint]: 'import js from "@eslint/js";',
    [manifest]: '{"devDependencies":{"@vitejs/plugin-react":"4.3.0","@eslint/js":"9.0.0"}}',
    [lock]: '{"packages":{"@vitejs/plugin-react":["@vitejs/plugin-react@4.3.0"],"@eslint/js":["@eslint/js@9.0.0"]}}',
  };
  gh.issues = [
    issue(1, `Bump \`@vitejs/plugin-react\` to 5 and update ${vite}`, "Done when the web app builds."),
    issue(2, `Bump \`@eslint/js\` to 10 and update ${lint}`, "Done when lint passes."),
  ];
  await poll(repo, ledger, { runner: gh.runner });
  const takes = takeOrder(await ledger.list());
  expect(takes.map(unit => unit.triage.evidence!.files.toSorted())).toEqual([[lock, manifest, vite], [lock, lint, manifest]]);
  expect((await nextDispatches(ledger, 2, now)).units.map(unit => unit.key)).toEqual([key(1)]);
});

test("the poll ranks take units by the configured app prefixes", async () => {
  gh.issues = [
    issue(1, "`orderTotal` off by one", done, { createdAt: "2026-01-01T00:00:00Z" }),
    issue(2, "`cartTotal` rounding", done, { createdAt: "2026-11-01T00:00:00Z" }),
  ];
  gh.tree = { "apps/web/cart.ts": "cartTotal", "apps/api/orders.ts": "orderTotal" };
  await poll(repo, ledger, { runner: gh.runner });
  expect(takeOrder(await ledger.list()).map(u => [u.key, u.triage.rank])).toEqual([[key(2), 0], [key(1), 1]]);
});

const routes: Record<string, Route> = {
  codex: { lane: "codex", tier: "builder", why: "default builder for a small diff" },
  claude: { lane: "claude", tier: "builder", why: "next builder lane" },
};

function dispatchDeps(overrides: Partial<{ route: Router; place: Place }> = {}) {
  let run = 0;
  const placed: { key: string; at: number; lane: string; brief: string; stackOn?: unknown }[] = [];
  const route: Router = async (_unit, avoid) => [routes.codex!, routes.claude!].find(r => !avoid.includes(r.lane)) ?? null;
  const place: Place = async ({ unit, route: r, brief, stackOn, reserve }) => {
    await reserve({ runId: `run-${++run}`, host: "box", leaseMs: 60_000 });
    placed.push({ key: unit.key, at: now, lane: r.lane, brief: brief.text, ...(stackOn && { stackOn }) });
  };
  return { placed, deps: { route, place, repos: [repo], runner: gh.runner, openPrs: openPrsVia(gh.runner), ...overrides } };
}

test("live labels and path globs rank queued takes, with age breaking ties and conflicts freeing slots", async () => {
  gh.tree = { "lib/parse/input.ts": "parseInput", "lib/format.ts": "formatValue", "lib/output.ts": "printResult", "cli.ts": "runCommand" };
  gh.issues = ["runCommand", "formatValue", "parseInput", "printResult"].map((name, i) =>
    issue(i + 1, `Fix \`${name}\``, done, { createdAt: `2026-01-0${i + 1}T00:00:00Z` }));
  repo.priority = [];
  await poll(repo, ledger, { runner: gh.runner });
  const queue = async (slots: number) => (await nextDispatches(ledger, slots, now, dispatchDeps().deps)).units.map(u => u.key);
  expect(await queue(4)).toEqual([1, 2, 3, 4].map(key));
  repo.priority = ["label:urgent", "lib/**/*.ts"];
  gh.issues[3]!.labels = ["Urgent"];
  await poll(repo, ledger, { runner: gh.runner });
  expect(await queue(3)).toEqual([4, 2, 3].map(key));
  await take(5, ["lib/output.ts"], "2025-01-01");
  await ledger.dispatch(key(5), { runId: "busy", host: "box", files: ["lib/output.ts"], leaseMs: 1000 });
  expect(await queue(2)).toEqual([key(2), key(3)]);
  expect(await queue(3)).toEqual([2, 3, 1].map(key));
});

async function smallIssues() {
  gh.tree["src/cart.ts"] = "roundPrice countItems";
  gh.tree["src/tax.ts"] = "roundPrice";
  gh.issues = [issue(1, "Fix \`roundPrice\`", "## Done when\nRound the tax once."),
    issue(2, "Fix \`countItems\`", "## Done when\nCount free items.", { labels: ["urgent"] })];
  for (const i of gh.issues) gh.threads.set(i.number, { ...i, author: { login: "tester" }, createdAt: "2026-01-02",
    url: `https://github.com/${SLUG}/issues/${i.number}`, comments: [{ body: `Reproduction for ${i.number}` }] });
  repo.priority = ["label:urgent"];
  await poll(repo, ledger, { runner: gh.runner });
}

test("batching is opt-in per repo and rejects invalid settings", async () => {
  const config = (batching: unknown, priority = ["src/**", "label:release"]) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "08:30", repos: [{ ...repo, priority, batching }, { repo: "other/tools", clone: gh.clone }],
  }, dir).repos;
  expect(config(true).map(r => !!r.batching)).toEqual([true, false]);
  expect(() => config("false")).toThrow("batching");
  expect(() => config(true, ["label: "])).toThrow("priority");
  expect(() => config(true, ["../lib/**"])).toThrow("priority");
  await smallIssues();
  const { deps } = dispatchDeps();
  for (const batching of [undefined, false]) {
    repo.batching = batching;
    const plan = await nextDispatches(ledger, 2, now, deps);
    expect(plan.units.map(u => u.key)).toEqual([key(2)]);
    expect(plan.units[0]!.members).toBeUndefined();
    expect(plan.waiting).toBe(1);
  }
});

test("one placement covers both threads, checks and reservations, then a failed build releases both", async () => {
  repo.batching = true;
  await smallIssues();
  const { placed, deps } = dispatchDeps();
  const result = await dispatchReady(ledger, 2, now, deps);
  expect(result.waiting).toBe(0);
  expect(placed.map(p => p.key)).toEqual([key(2)]);
  for (const text of ["Reproduction for 1", "Reproduction for 2", "Done check: Round the tax once.", "Done check: Count free items."])
    expect(placed[0]!.brief).toContain(text);
  expect(rows().filter(r => r.type === "dispatch")).toMatchObject([{ key: key(2), files: ["src/cart.ts", "src/tax.ts"], batchKeys: [key(2), key(1)] }]);
  const loaded = new Ledger(join(dir, "ledger.jsonl"), { now: () => now });
  expect(await loaded.get(key(1))).toMatchObject({ state: "batched", attempts: [], batch: { leader: key(2), runId: "run-1" } });
  expect((await buildBrief((await loaded.get(key(2)))!, [repo], gh.runner)).text).toEqual(placed[0]!.brief);
  expect((await loaded.conflicts(key(9), ["src/tax.ts"])).map(u => u.key)).toEqual([key(2)]);
  expect((await loaded.due(now + 90_000)).map(u => u.key)).toEqual([key(2)]);
  expect((await nextDispatches(loaded, 2, now, deps)).units).toEqual([]);
  await loaded.finish(key(2), "run-1", { type: "failed", reason: "worker stopped" });
  expect(takeOrder(await loaded.list()).map(u => [u.key, u.batch])).toEqual([[key(2), undefined], [key(1), undefined]]);
  expect((await loaded.get(key(2)))!.triage.evidence!.files).toEqual(["src/cart.ts"]);
});

test("a batch cannot take a new file from an earlier independent issue", async () => {
  repo.batching = true;
  await smallIssues();
  await take(3, ["src/tax.ts"], "2025-01-01", 0);
  const result = await nextDispatches(ledger, 2, now, dispatchDeps().deps);
  expect(result.units.map(u => u.key)).toEqual([key(3), key(2)]);
  expect(result.units[1]!.members).toBeUndefined();
  await ledger.priority(key(3), 1);
  const reordered = await nextDispatches(ledger, 2, now, dispatchDeps().deps);
  expect(reordered.units.map(u => u.key)).toEqual([key(2), key(3)]);
  expect(reordered.units[0]!.members).toBeUndefined();
});

test("when the batch exceeds available capacity, its leader still starts first", async () => {
  repo.batching = true;
  await smallIssues();
  await take(3, ["src/orders.ts"], "2026-02-01", 2);
  threads(3);
  const { deps } = dispatchDeps();
  const result = await dispatchReady(ledger, 1, now, { ...deps, project: unit => unit.members ? undefined : () => {} });
  expect(result.placed.map(u => u.key)).toEqual([key(2)]);
  expect(result.placed[0]!.members).toBeUndefined();
  expect(result.waiting).toBe(2);
});

test("a batch avoids every member's struck-out lanes, and the leader builds alone when none is shared", async () => {
  repo.batching = true;
  await smallIssues();
  const { placed, deps } = dispatchDeps();
  const strike = async (n: number, lane: string) => {
    for (let i = 0; i < 2; i++) {
      const runId = `strike-${n}-${lane}-${i}`;
      await ledger.dispatch(key(n), { runId, host: "box", files: [], leaseMs: 1000, route: { lane, tier: "high", why: "test" } });
      await ledger.finish(key(n), runId, { type: "failed", reason: "reset", transport: true });
    }
  };
  const lanes: string[][] = [];
  const route: Router = async (unit, avoid) => { lanes.push([...avoid]); return deps.route(unit, avoid); };
  const usual = (await deps.route({} as Unit, []))!.lane, other = (await deps.route({} as Unit, [usual]))!.lane;
  await strike(1, usual);
  await dispatchReady(ledger, 1, now, { ...deps, route, project: () => undefined });
  expect(lanes[0]).toEqual([usual]);
  await strike(2, other);
  const result = await dispatchReady(ledger, 1, now, { ...deps, route });
  expect(result.placed.map(u => [u.key, u.members])).toEqual([[key(2), undefined]]);
  expect(placed.at(-1)!.lane).toBe(usual);
  expect(result.escalated).toEqual([]);
});

test("a leader without a lane leaves the slot and its batch member available", async () => {
  repo.batching = true;
  await smallIssues();
  const { deps } = dispatchDeps({ route: async u => u.key === key(2) ? null : routes.codex! });
  const result = await dispatchReady(ledger, 1, now, deps);
  expect(result.escalated.map(u => u.key)).toEqual([key(2)]);
  expect(result.placed.map(u => u.key)).toEqual([key(1)]);
  expect(result.waiting).toBe(0);
});

test("a late batchable take stacks by default and waits only with batching enabled", async () => {
  await smallIssues();
  const { deps } = dispatchDeps();
  await dispatchReady(ledger, 1, now, deps);
  const url = `https://github.com/${SLUG}/pull/42`;
  await ledger.finish(key(2), "run-1", { type: "pr-open", prUrl: url });
  gh.open = [{ number: 42, url, headRefName: "fleet/cart", headRefOid: SHA, files: [{ path: "src/cart.ts" }] }];
  for (const batching of [undefined, false]) {
    repo.batching = batching;
    const plan = await nextDispatches(ledger, 1, now, { ...deps, git: cloneWith(SHA) });
    expect(plan.stackOn.get(key(1))).toEqual({ prUrl: url, branch: "fleet/cart", sha: SHA });
  }
  repo.batching = true;
  const plan = await nextDispatches(ledger, 1, now, { ...deps, git: cloneWith(SHA) });
  expect(plan.units).toEqual([]);
  expect(plan.held).toEqual([{ key: key(1), reason: expect.stringContaining(url) }]);
  await ledger.reconcile(key(2), "merged", { reason: "merged", prUrl: url });
  gh.open = [];
  expect((await nextDispatches(ledger, 1, now, deps)).units.map(u => u.key)).toEqual([key(1)]);
});

test("a connected batch grows in order up to eight distinct paths", async () => {
  repo.batching = true;
  await smallIssues();
  const evidence = (await ledger.get(key(1)))!.triage.evidence!;
  let previous = "src/tax.ts";
  for (let n = 3; n <= 9; n++) {
    const next = `src/item${n}.ts`;
    await ledger.triage(key(n), "take", { rank: 2, batchable: true, evidence: { ...evidence, files: [previous, next] } });
    previous = next;
  }
  const plan = await nextDispatches(ledger, 2, now, dispatchDeps().deps);
  expect(plan.units).toHaveLength(1);
  expect(plan.units[0]!.members?.map(member => member.key)).toEqual([2, 1, 3, 4, 5, 6, 7, 8].map(key));
  expect(plan.units[0]!.triage.evidence!.files).toHaveLength(8);
  expect(plan.waiting).toBe(1);
});

test("a blocked member cannot stall the leader or bypass its own hold", async () => {
  repo.batching = true;
  await smallIssues();
  await take(3, ["src/tax.ts"], "2025-01-01");
  await ledger.dispatch(key(3), { runId: "busy", files: ["src/tax.ts"], host: "box", leaseMs: 1000 });
  const { deps } = dispatchDeps();
  const plan = () => nextDispatches(ledger, 2, now, deps);
  expect((await plan()).units.map(u => u.triage.evidence!.files)).toEqual([["src/cart.ts"]]);
  await ledger.finish(key(3), "busy", "merged");
  expect((await plan()).units[0]!.members?.map(u => u.key)).toEqual([key(2), key(1)]);
  await ledger.ask(key(1), "tax", "Which tax rate?");
  expect((await plan()).units[0]!.members).toBeUndefined();
  await expect(ledger.dispatch(key(2), { runId: "stale", files: ["src/cart.ts", "src/tax.ts"], host: "box", leaseMs: 1000,
    batchKeys: [key(2), key(1)] })).rejects.toThrow("cannot join");
  expect((await ledger.get(key(2)))!.state).toBe("triaged");
});

test("a unit carrying an off-limits release is never batched, as leader or member", async () => {
  repo.batching = true;
  await smallIssues();
  const { deps } = dispatchDeps();
  const plan = () => nextDispatches(ledger, 2, now, deps);
  expect((await plan()).units[0]!.members?.map(u => u.key)).toEqual([key(2), key(1)]);
  const { releaseFor } = await import("../lib/ruling");
  for (const k of [key(1), key(2)]) {
    const words = `allow off-limits src/tax.ts for ${k}`;
    await ledger.ask(k, `release-${k}`, "Release src/tax.ts?", undefined, { change: (await ledger.get(k))!.triage.change!, files: ["src/tax.ts"] });
    const ruling = releaseFor(`release-${k}`, k, words, [{ kind: "transcript", role: "user", text: words }]);
    if (!ruling.ok) throw new Error(ruling.reason);
    await ledger.resume(k, ruling.ruling);
    // The two share src/cart.ts, so unbatched only the leader starts.
    const { units, waiting } = await plan();
    expect(units.map(u => [u.key, u.members])).toEqual([[key(2), undefined]]);
    expect(waiting).toBe(1);
  }
});

test("a hold on a member cancels publication and prevents immediate redispatch", async () => {
  repo.batching = true;
  await smallIssues();
  const { deps } = dispatchDeps();
  await dispatchReady(ledger, 1, now, deps);
  gh.issues[0]!.labels = ["on-hold"];
  const pending = new Map();
  await poll(repo, ledger, { runner: gh.runner, pending });
  expect(pending.get("run-1")).toEqual({ to: "held", reason: `${key(1)}: hold label on-hold` });
  await ledger.reconcile(key(2), "held", { reason: pending.get("run-1").reason }, "run-1");
  expect(takeOrder(await ledger.list())).toEqual([]);
  await poll(repo, ledger, { runner: gh.runner });
  expect(takeOrder(await ledger.list()).map(u => u.key)).toEqual([key(2)]);
});

test("large, unmarked, unrelated and other-repo takes stay separate", async () => {
  repo.batching = true;
  await smallIssues();
  for (const name of ["one", "two"]) gh.tree[`src/${name}.ts`] = "countItems";
  gh.issues.push(issue(3, "Fix \`countItems\` again", done));
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(3)))!.triage.batchable).toBeFalsy();
  await take(4, ["src/cart.ts"], "2026-02-01");
  const evidence = (await ledger.get(key(2)))!.triage.evidence!;
  await ledger.triage("other/tools#1", "take", { evidence, batchable: true });
  await ledger.triage(key(5), "take", { evidence: { ...evidence, files: ["src/stock.ts"] }, batchable: true });
  const plan = await nextDispatches(ledger, 2, now, dispatchDeps().deps);
  expect(plan.units.map(u => u.key)).toEqual([key(2), key(5)]);
  expect(plan.units[0]!.members?.map(u => u.key)).toEqual([key(2), key(1)]);
});

for (const state of ["MERGED", "CLOSED"]) test(`a ${state} PR reconciles each issue after restart even with batching switched off`, async () => {
  repo.batching = true;
  repo.secondLook = { lanes: ["sonnet"] };
  await smallIssues();
  await dispatchReady(ledger, 1, now, dispatchDeps().deps);
  const url = `https://github.com/${SLUG}/pull/42`;
  await ledger.finish(key(2), "run-1", { type: "pr-open", prUrl: url });
  const loaded = new Ledger(join(dir, "ledger.jsonl"), { now: () => now });
  repo.batching = false;
  expect((await poll(repo, loaded, { runner: gh.runner })).reconciled).toEqual([]);
  expect((await loaded.list()).map(u => u.batch?.prUrl)).toEqual([url, url]);
  gh.prs.set(url, { state, mergeCommit: { oid: SHA }, files: [{ path: "src/cart.ts" }] });
  if (state === "MERGED") {
    gh.issues = gh.issues.slice(0, 1);
    gh.closed.set(2, { state: "CLOSED" });
    gh.tree["src/cart.test.ts"] = "import { test } from 'bun:test';";
    gh.merged = [{ url, number: 42, title: "Cart fixes", body: "Refs #2, #1\n\nRun src/cart.test.ts" }];
  }
  const released: string[] = [];
  const report = await poll(repo, loaded, { runner: gh.runner, onPrEnded: async u => { released.push(u.key); } });
  expect(report.reconciled).toHaveLength(2);
  expect(released).toEqual([key(2)]);
  expect((await loaded.list()).filter(u => u.secondLookJob).map(u => u.key)).toEqual(state === "MERGED" ? [key(2)] : []);
  if (state === "MERGED") {
    expect(await loaded.get(key(2))).toMatchObject({ state: "merged", note: { prUrl: url } });
    expect(await loaded.get(key(1))).toMatchObject({ triage: { verdict: "verify", verifyPr: url }, batch: { leader: key(2) } });
  } else {
    for (const unit of await loaded.list()) expect(unit).toMatchObject({ state: "blocked", note: { prUrl: url, attempt: { command: expect.stringContaining("gh pr view") } } });
  }
  expect((await poll(repo, loaded, { runner: gh.runner })).reconciled).toEqual([]);
});

test("every dispatch records the router's lane, tier and why; two transport failures move to the next lane", async () => {
  gh.threads.set(1, { title: "t", body: "b", url: "u", author: { login: "a" }, createdAt: "", comments: [] });
  await take(1, ["apps/web/cart.ts"], "2026-01-01T00:00:00Z", 0);
  const { placed, deps } = dispatchDeps();
  const lanes: string[] = [];
  for (let i = 0; i < 3; i++) {
    const { placed: units } = await dispatchReady(ledger, 1, now, deps);
    const attempt = units[0]!.attempts.at(-1)!;
    lanes.push(attempt.route!.lane);
    if (i < 2) await ledger.finish(key(1), attempt.runId, { type: "failed", reason: "ssh: connection reset", transport: true });
  }
  expect(lanes).toEqual(["codex", "codex", "claude"]);
  expect(placed.map(p => p.lane)).toEqual(lanes);
  const unit = (await ledger.get(key(1)))!;
  expect(unit.attempts.at(-1)!.route).toEqual({ lane: "claude", tier: "builder", why: "next builder lane; codex failed 2 times on transport" });
  for (const row of rows().filter(r => r.type === "dispatch")) expect(row.route).toMatchObject({ lane: expect.any(String), tier: "builder", why: expect.any(String) });

  // A non-transport failure is no strike; with every lane struck the unit is escalated, not placed.
  await ledger.finish(key(1), unit.attempts.at(-1)!.runId, { type: "failed", reason: "tests failed" });
  const next = await dispatchReady(ledger, 1, now, deps);
  expect(next.placed[0]!.attempts.at(-1)!.route!.lane).toBe("claude");
  await ledger.finish(key(1), next.placed[0]!.attempts.at(-1)!.runId, { type: "failed", reason: "reset", transport: true });
  await dispatchReady(ledger, 1, now, deps).then(r => ledger.finish(key(1), r.placed[0]!.attempts.at(-1)!.runId, { type: "failed", reason: "reset", transport: true }));
  const last = await dispatchReady(ledger, 1, now, deps);
  expect(last.placed).toEqual([]);
  expect(last.escalated.map(u => [u.state, u.note?.reason])).toEqual([["escalated", "no builder lane left after transport failures on codex, claude"]]);

  await ledger.retry(key(1), "Builder connectivity restored");
  const retried = await dispatchReady(ledger, 1, now, deps);
  expect(retried.placed[0]?.attempts.at(-1)?.route?.lane).toBe("codex");
});

test("the reconcile line names the new ledger state when a merged PR becomes verification", async () => {
  repo.secondLook = { lanes: ["sonnet"] };
  const url = `https://github.com/${SLUG}/pull/42`;
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ orchestrate: { pollIntervalSec: 120, digestAt: "18:00", repos: [repo] } }));
  gh.issues = [issue(1, "Cart", done)];
  await ledger.triage(key(1), "take");
  await ledger.dispatch(key(1), { runId: "r1", host: "box", files: ["cart.ts"], leaseMs: 1000 });
  await ledger.finish(key(1), "r1", { type: "pr-open", prUrl: url });
  gh.prs.set(url, { state: "MERGED", mergeCommit: { oid: SHA }, files: [{ path: "apps/web/cart.ts" }] });
  gh.merged = [{ url, number: 42, title: "Refs #1", body: "Run apps/web/cart.test.ts" }];
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation(line => { lines.push(line); });
  try { expect(await orchestrateCli(["poll", "--dry"], gh.runner)).toBe(0); }
  finally { log.mockRestore(); }
  const unit = (await ledger.get(key(1)))!;
  expect(unit.triage.verdict).toBe("verify");
  expect(unit.secondLookJob).toEqual({ prUrl: url, sha: SHA, failures: 0 });
  expect(lines.find(line => line.includes("reconcile "))).toContain(`${unit.key} -> ${unit.state}:`);
});

test("each poll moves units to match GitHub: closed issue, merged or closed PR, hold label", async () => {
  gh.issues = [1, 2, 3, 4, 5].map(n => issue(n, `\`cartTotal\` bug ${n}`, done));
  gh.tree = { "apps/web/cart.ts": "cartTotal" };
  await poll(repo, ledger, { runner: gh.runner });
  for (const n of [2, 3, 5]) {
    await ledger.dispatch(key(n), { runId: `r${n}`, host: "box", files: [`f${n}.ts`], leaseMs: 1000 });
  }
  await ledger.finish(key(2), "r2", { type: "pr-open", prUrl: `https://github.com/${SLUG}/pull/22` });
  await ledger.finish(key(3), "r3", { type: "pr-open", prUrl: `https://github.com/${SLUG}/pull/33` });
  gh.prs.set(`https://github.com/${SLUG}/pull/22`, { state: "MERGED", mergeCommit: { oid: SHA }, mergedAt: "2026-12-15T01:00:00Z" });
  gh.prs.set(`https://github.com/${SLUG}/pull/33`, { state: "CLOSED", closedAt: "2026-12-15T01:00:00Z" });
  gh.issues = gh.issues.filter(i => i.number !== 1 && i.number !== 2);
  gh.closed.set(1, { state: "CLOSED", stateReason: "NOT_PLANNED", closedAt: "2026-12-15T02:00:00Z" });
  gh.closed.set(2, { state: "CLOSED", stateReason: "COMPLETED" });
  gh.issues.find(i => i.number === 4)!.labels = ["On-Hold"];
  gh.issues.find(i => i.number === 5)!.labels = ["on-hold"];
  now += 10_000;

  const report = await poll(repo, ledger, { runner: gh.runner });
  expect(report.reconciled.map(r => [r.key, r.to])).toEqual([[key(1), "closed"], [key(2), "merged"], [key(3), "blocked"], [key(4), "held"]]);
  expect((await ledger.get(key(1)))!.note!.reason).toBe("issue closed (not_planned) 2026-12-15T02:00:00Z");
  expect((await ledger.get(key(2)))!).toMatchObject({ state: "merged", note: { prUrl: `https://github.com/${SLUG}/pull/22` } });
  expect((await ledger.get(key(2)))!.secondLookJob).toMatchObject({ sha: SHA, failures: 0 });
  expect((await ledger.get(key(3)))!).toMatchObject({
    state: "blocked", note: { reason: "PR closed without merge by someone else", attempt: { command: expect.stringContaining("gh pr view") } },
  });
  expect((await ledger.get(key(5)))!.state).toBe("dispatched");

  // Nothing changed on GitHub: nothing moves. Then the hold label comes off and the unit is triaged afresh.
  expect((await poll(repo, ledger, { runner: gh.runner })).reconciled).toEqual([]);
  gh.issues.find(i => i.number === 4)!.labels = [];
  const released = await poll(repo, ledger, { runner: gh.runner });
  expect(released.triaged.map(r => [r.key, r.verdict])).toEqual([[key(4), "take"]]);
  expect((await ledger.get(key(4)))!.state).toBe("triaged");
});

test("the digest lists merged, parked, blocked and escalated units, and every line is backed by the ledger", async () => {
  for (const n of [1, 2, 3, 4, 5, 6]) await take(n, [`f${n}.ts`], "2026-01-01T00:00:00Z");
  await ledger.dispatch(key(6), { runId: "r6", host: "box", files: ["f6.ts"], leaseMs: 60_000 });
  await ledger.finish(key(6), "r6", "merged");
  now += 2 * 24 * 60 * 60_000;
  for (const n of [1, 2]) await ledger.dispatch(key(n), { runId: `r${n}`, host: "box", files: [`f${n}.ts`], leaseMs: 60_000 });
  await ledger.finish(key(1), "r1", { type: "pr-open", prUrl: `https://github.com/${SLUG}/pull/11` });
  await ledger.reconcile(key(1), "merged", { reason: "PR merged", prUrl: `https://github.com/${SLUG}/pull/11` });
  await ledger.finish(key(2), "r2", { type: "parked", question: "Keep the v1 API\nor drop it?" });
  await ledger.triage(key(3), "blocked", { reason: "tests fail on main", attempt: { command: "bun test", output: "3 fail" } });
  await ledger.escalate(key(4), "no builder lane left");
  await ledger.triage(key(5), "skip", { reason: "duplicate" });

  const text = digest(await ledger.list(), now);
  expect(text).toContain("## Merged since");
  expect(text).toContain(`- ${key(1)} merged https://github.com/${SLUG}/pull/11`);
  expect(text).not.toContain(key(6)); // merged two days earlier: outside the window
  expect(text).not.toContain(key(5));
  expect(text).toContain(`- ${key(2)} asks: Keep the v1 API or drop it?`);
  expect(text).toContain(`- ${key(3)} tests fail on main (tried \`bun test\`)`);
  expect(text).toContain(`- ${key(4)} no builder lane left`);

  const units = new Map((await ledger.list()).map(u => [u.key, u]));
  const states: Record<string, string> = { Merged: "merged", Parked: "parked", Blocked: "blocked", Escalated: "escalated" };
  let section = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) section = states[line.slice(3).split(" ")[0]!]!;
    if (!line.startsWith("- ") || line === "- none") continue;
    const unitKey = line.slice(2).split(" ")[0]!;
    const unit = units.get(unitKey)!;
    expect(unit.state).toBe(section);
    const rest = line.slice(2 + unitKey.length + 1);
    if (section === "merged") expect(rest).toBe(`merged ${unit.note!.prUrl}`);
    if (section === "parked") expect(rest).toBe(`asks: ${unit.note!.question!.replace(/\s+/g, " ")}`);
    if (section === "blocked") expect(rest).toBe(`${unit.triage.reason} (tried \`${unit.triage.attempt!.command}\`)`);
    if (section === "escalated") expect(rest).toBe(unit.note!.reason);
  }
});

test("the digest is due once a day from the configured time", async () => {
  const at = (h: number, m: number) => new Date(2026, 11, 15, h, m);
  const digests = join(dir, "digests");
  expect(digestDue("18:00", digests, at(17, 59))).toBe(false);
  expect(digestDue("18:00", digests, at(18, 0))).toBe(true);
  const path = writeDigest(await ledger.list(), digests, at(18, 0));
  expect(path.endsWith("digest-2026-12-15.md")).toBe(true);
  expect(readFileSync(path, "utf8")).toContain("## Escalated\n- none");
  expect(digestDue("18:00", digests, at(23, 0))).toBe(false);
  expect(digestDue("18:00", digests, new Date(2026, 11, 16, 18, 1))).toBe(true);
});

test("with triaged work and a free slot a run is placed within 5 minutes (fake clock)", async () => {
  const config = parseOrchestrate({ pollIntervalSec: 300, digestAt: "18:00", repos: [{ ...repo }] }, dir);
  expect(() => parseOrchestrate({ pollIntervalSec: 301, digestAt: "18:00", repos: [repo] }, dir)).toThrow("60..300");
  gh.threads.set(1, { title: "t", body: "b", url: "u", author: { login: "a" }, createdAt: "", comments: [] });
  gh.threads.set(2, { title: "t", body: "b", url: "u", author: { login: "a" }, createdAt: "", comments: [] });
  const { placed, deps } = dispatchDeps();
  const start = now;
  now = start + 7_000;
  await take(1, ["a.ts"], "2026-01-01T00:00:00Z");
  const triagedAt = now;
  // The only slot is busy until 11 minutes in; a second unit is triaged at 13 minutes.
  const slotFreeAt = start + 11 * 60_000;
  let second = 0;
  for (now = start; now <= start + 30 * 60_000; now += config.pollIntervalSec * 1000) {
    if (!second && now >= start + 13 * 60_000) { await take(2, ["b.ts"], "2026-01-02T00:00:00Z"); second = now; }
    const busy = (await ledger.list()).filter(u => u.state === "dispatched").length;
    const slots = now < slotFreeAt ? 0 : 2 - busy;
    const result = await dispatchReady(ledger, slots, now, deps);
    if (result.waiting) expect(result.checkBy! - now).toBeLessThanOrEqual(PLACE_WITHIN_MS);
  }
  expect(placed.map(p => p.key)).toEqual([key(1), key(2)]);
  expect(placed[0]!.at - Math.max(triagedAt, slotFreeAt)).toBeLessThanOrEqual(PLACE_WITHIN_MS);
  expect(placed[1]!.at - second).toBeLessThanOrEqual(PLACE_WITHIN_MS);
});

test("the orchestrator only polls: no server socket, and its standing brief calls these commands", async () => {
  const sources = ["orchestrator", "live", "triage", "brief", "digest", "orchestrate-config"].map(name => readFileSync(join(import.meta.dir, "..", "lib", `${name}.ts`), "utf8"));
  for (const source of sources) {
    expect(source).not.toMatch(/Bun\.serve|Bun\.listen|createServer|\.listen\(|from "node:(net|http|https|dgram|http2)"|webhook\s*\(/);
  }
  const serve = spyOn(Bun, "serve"), listen = spyOn(Bun, "listen"), netServer = spyOn(net, "createServer"), httpServer = spyOn(http, "createServer");
  try {
    gh.issues = [issue(1, "`cartTotal`", done)];
    gh.threads.set(1, { title: "t", body: "b", url: "u", author: { login: "a" }, createdAt: "", comments: [] });
    await poll(repo, ledger, { runner: gh.runner });
    await dispatchReady(ledger, 1, now, dispatchDeps().deps);
    for (const spy of [serve, listen, netServer, httpServer]) expect(spy).not.toHaveBeenCalled();
  } finally {
    for (const spy of [serve, listen, netServer, httpServer]) spy.mockRestore();
  }
  const brief = readFileSync(join(import.meta.dir, "..", "ORCHESTRATOR.md"), "utf8");
  for (const command of ["fleet orchestrate poll --dry", "fleet orchestrate run --repo", "fleet orchestrate questions", "fleet orchestrate answer", "fleet policy answer-review", "fleet orchestrate digest", "fleet orchestrate triage", "fleet orchestrate retry owner/name#N --reason"]) expect(brief).toContain(command);
  expect(brief).toMatch(/no webhook/i);
});

test("retry CLI requires a key and reason, records a single retry and never looks up an issue", async () => {
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  await ledger.triage(key(1), "take");
  await ledger.escalate(key(1), "no builder lane left");
  const retry = (...args: string[]) => orchestrateCli(["retry", ...args], gh.runner);
  const log = spyOn(console, "log").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await retry(key(1))).toBe(2);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("retry <owner/name#N> --reason <why>"));
    expect(await retry("bad-key", "--reason", "fixed")).toBe(2);
    expect(await retry(key(1), "--reason", "  ")).toBe(2);
    expect(await retry(key(2), "--reason", "fixed")).toBe(1);
    expect(await retry(key(1), "--reason", "Lane restored")).toBe(0);
    expect(await retry(key(1), "--reason", "again")).toBe(1);
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
  expect(gh.calls).toEqual([]);
  expect(rows().filter(r => r.type === "retry")).toMatchObject([{ key: key(1), reason: "Lane restored" }]);
  expect((await ledger.get(key(1)))?.state).toBe("triaged");
});

test("dry poll from the CLI reads GitHub, writes only the ledger and refuses to run live", async () => {
  const reposFile = join(dir, "fleet-repos.json");
  writeFileSync(reposFile, JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 120, digestAt: "18:00", repos: [{ ...repo, clone: gh.clone }] } }));
  process.env.FLEET_REPOS = reposFile;
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  process.env.FLEET_DIGEST_DIR = join(dir, "digests");
  gh.issues = [issue(1, "`cartTotal`", done), issue(2, "vague", "nothing")];
  const out: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => { out.push(line); });
  const err = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await orchestrateCli(["poll"], gh.runner)).toBe(2);
    expect(existsSync(join(dir, "ledger.jsonl"))).toBe(false);
    expect(await orchestrateCli(["poll", "--dry", "--repo", "acme/other"], gh.runner)).toBe(1);
    expect(await orchestrateCli(["poll", "--dry", "--repo", SLUG], gh.runner)).toBe(0);
    expect(await orchestrateCli(["digest", "--force"], gh.runner)).toBe(0);
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
  expect(out[0]).toBe(`${SLUG}: 2 open, 2 triaged, 0 reconciled`);
  expect(out).toContain(`  triage    ${key(1)} blocked: ${NO_JUDGE}`);
  expect(gh.calls.every(call => /^gh (issue list|issue view|pr list|pr view|api repos\/[\w-]+\/[\w.-]+\/git\/ref\/heads\/main --jq)|^git -C \S+ (rev-parse|grep|ls-tree|show) |^git -C \S+ fetch --quiet origin main$/.test(call))).toBe(true);
  expect(existsSync(join(dir, "ledger.jsonl"))).toBe(true);
  expect(readFileSync(out.at(-1)!, "utf8")).toContain(`- ${key(2)} the issue names no code string to locate`);
});

test("key strings come from inline code and paths, never from fenced blocks", () => {
  expect(keyStrings("Fails in `cartTotal` at apps/web/cart.ts\n```\nstack `ignored`\n```\n`x`")).toEqual(["cartTotal", "apps/web/cart.ts"]);
});

test("config: $HOME paths expand, and bad blocks are refused", () => {
  expect(() => parseOrchestrate({ pollIntervalSec: 60, digestAt: "07:30", judgeModel: "unknown", repos: [repo] }, dir)).toThrow("inference level");
  const config = parseOrchestrate({ pollIntervalSec: 60, digestAt: "07:30", repos: [{ repo: SLUG, clone: "$HOME/src/shop", rulesFile: "~/rules/shop.md", priority: ["apps/web/"] }] }, "/srv/fleet-test/p");
  expect(config.repos[0]).toEqual({ repo: SLUG, clone: "/srv/fleet-test/p/src/shop", rulesFile: "/srv/fleet-test/p/rules/shop.md", priority: ["apps/web"], hold: [], slots: [] });
  expect(() => parseOrchestrate({ pollIntervalSec: 60, digestAt: "7:30", repos: [{ repo: SLUG, clone: "/x" }] }, "/h")).toThrow("HH:MM");
  expect(() => parseOrchestrate({ pollIntervalSec: 60, digestAt: "07:30", repos: [{ repo: SLUG, clone: "src/shop" }] }, "/h")).toThrow("absolute");
});

test("slot names are validated per repo before dispatch", () => {
  const parse = (slots: unknown) => parseOrchestrate({
    pollIntervalSec: 60, digestAt: "07:30", repos: [{ ...repo, slots }, { repo: "acme/docs", clone: dir }],
  }, dir);
  expect(parse(["chrome", "test-host:mini"]).repos.map(r => r.slots)).toEqual([["chrome", "test-host:mini"], []]);
  for (const bad of [null, "chrome", ["chrome", 2], ["test host"]]) expect(() => parse(bad)).toThrow("slots");
});

// ── the gates at dispatch and the ledger findings, through dispatchReady and the CLI ────────────────

const thread: Thread = { title: "t", body: "b", url: "u", author: { login: "a" }, createdAt: "", comments: [] };
const threads = (...ns: number[]) => { for (const n of ns) gh.threads.set(n, thread); };

test("waive accepts only fail-before and the principal's verbatim issue comment for an existing unit", async () => {
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  process.env.FLEET_PRINCIPAL = join(dir, "principal.json");
  process.env.CLAUDE_CONFIG_DIR = dir;
  writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ orchestrate: { pollIntervalSec: 120, digestAt: "18:00", repos: [repo] } }));
  writeFileSync(process.env.FLEET_PRINCIPAL, JSON.stringify({ githubLogin: "Owner" }));
  await ledger.triage(key(1), "take");
  const quote = "ok if it's just that one pr sure";
  const comment = (login: string, body: string) => ({ author: { login }, body, createdAt: "" });
  const comments = [comment("someone", quote), comment("Owner", "> " + quote)];
  gh.threads.set(1, { ...thread, comments });
  const waive = (...args: string[]) => orchestrateCli(["waive", ...args], gh.runner);
  const err = spyOn(console, "error").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await waive(key(1), "review", quote)).toBe(2);
    expect(await waive(key(1), "fail-before", " ")).toBe(2);
    expect(await waive("bad-key", "fail-before", quote)).toBe(2);
    expect(await waive(key(2), "fail-before", quote)).toBe(1);
    expect(await waive(key(1), "fail-before", quote)).toBe(1);
    comments.push(comment("owner", quote));
    expect(await waive(key(1), "fail-before", "ok for one pr")).toBe(1);
    expect(rows()).toHaveLength(1);
    expect(await waive(key(1), "fail-before", quote)).toBe(0);
    expect((await ledger.get(key(1)))?.failBeforeWaiver).toMatchObject({ quote, source: "issue-comment" });
    expect(rows()).toHaveLength(2);
  } finally {
    err.mockRestore();
    log.mockRestore();
  }
});

test("a unit parked or refused for the principal is never dispatched, and the next one is", async () => {
  await take(1, ["apps/web/cart.ts"], "2026-01-01T00:00:00Z", 0);
  await take(2, ["apps/web/coupon.ts"], "2026-01-02T00:00:00Z", 0);
  await take(3, ["apps/web/checkout.ts"], "2026-01-03T00:00:00Z", 0);
  threads(1, 2, 3);
  await ledger.ask(key(1), "q1", "keep the v1 API?");
  await ledger.refuse(key(2), { fingerprint: "f".repeat(64), action: "merge", reason: "classifier: not to main" });
  const { placed, deps } = dispatchDeps();
  const result = await dispatchReady(ledger, 3, now, deps);
  expect(placed.map(p => p.key)).toEqual([key(3)]);
  expect(result.held).toEqual([
    { key: key(1), reason: "parked on a question: keep the v1 API?" },
    { key: key(2), reason: "parked on a refusal: classifier: not to main" },
  ]);
});

test("re-triage from the CLI keeps the unit's refusals and parks, so it stays undispatched", async () => {
  const reposFile = join(dir, "fleet-repos.json");
  writeFileSync(reposFile, JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 300, digestAt: "18:00", repos: [repo] } }));
  process.env.FLEET_REPOS = reposFile;
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  gh.issues = [issue(5, "Coupon ignored in `cartTotal`", done)];
  await poll(repo, ledger, { runner: gh.runner });
  const fp = "f".repeat(64);
  await ledger.refuse(key(5), { fingerprint: fp, action: "merge", reason: "classifier: not to main" });
  await ledger.ask(key(5), "q1", "which coupon wins?");
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await orchestrateCli(["triage", key(5), "take", "--reason", "read it again", "--files", "apps/web/cart.ts", "--done", "coupon applies"], gh.runner)).toBe(0);
  } finally {
    log.mockRestore();
  }
  const unit = (await ledger.get(key(5)))!;
  expect(unit.triage.reason).toBe("read it again");
  expect(unit.parked?.map(p => [p.kind, p.ref])).toEqual([["refusal", fp], ["question", "q1"]]);
  expect(unit.refusals?.[fp]).toMatchObject({ action: "merge" });
  expect((await nextDispatches(ledger, 1, now)).units).toEqual([]);
});

test("a run that parked and outlived its lease is due for recovery, and its files are free", async () => {
  await take(1, ["apps/web/cart.ts"], "2026-01-01T00:00:00Z", 0);
  await take(2, ["apps/web/cart.ts"], "2026-01-02T00:00:00Z", 0);
  threads(1, 2);
  const { placed, deps } = dispatchDeps();
  await dispatchReady(ledger, 1, now, deps);
  await ledger.ask(key(1), "q1", "which coupon wins?");
  expect((await dispatchReady(ledger, 1, now, deps)).placed).toEqual([]);
  now += 60_001;
  expect((await ledger.due()).find(u => u.key === key(1))).toMatchObject({ stale: "run-1" });
  expect((await dispatchReady(ledger, 1, now, deps)).placed.map(u => u.key)).toEqual([key(2)]);
  await ledger.abandon(key(1), "run-1", "parked and gone");
  expect(placed.map(p => p.key)).toEqual([key(1), key(2)]);
  expect((await ledger.get(key(1)))!).toMatchObject({ state: "triaged", parked: [{ kind: "question" }] });
});

const sha = (c: string) => c.repeat(40);
/** git as the standing clone sees it: only the commits in `has` are there, and each branch carries all of main. */
const cloneWith = (...has: string[]): Git => async (args) => {
  if (args[0] === "diff") return { code: 0, stdout: "" };
  const rev = args.at(-1)!.replace("^{commit}", "");
  return has.includes(rev) ? { code: 0, stdout: `${rev}\n` } : { code: 1, stdout: "" };
};

test("each pass reads open PRs once per repo and the next pass sees new conflicts", async () => {
  await take(1, ["a.txt"], "2026-01-01");
  await take(2, ["b.txt"], "2026-01-02");
  const gates = { repos: [repo], openPrs: openPrsVia(gh.runner), git: cloneWith(SHA) };
  const reads = () => gh.calls.filter(call => call.startsWith("gh pr list"));
  expect((await nextDispatches(ledger, 2, now, gates)).units.map(u => u.key)).toEqual([key(1), key(2)]);
  expect(reads()).toHaveLength(1);
  gh.open = [{ number: 1, url: prUrl(1), headRefName: "docs", headRefOid: SHA, files: [{ path: "a.txt" }] }];
  expect((await nextDispatches(ledger, 2, now, gates)).units.map(u => u.key)).toEqual([key(2)]);
  expect(reads()).toHaveLength(2);
});

test("at most eight PR file reads run together and each requests 100 paths per page", async () => {
  gh.open = Array.from({ length: 19 }, (_, i) => ({
    number: i + 1, url: prUrl(i + 1), headRefName: "docs", headRefOid: SHA, files: [], changedFiles: 1,
  }));
  for (const pr of gh.open) gh.prs.set(pr.url, { state: "OPEN", headRefOid: SHA });
  gh.changedPaths = [["README.md", null]];
  let active = 0, peak = 0;
  const read = openPrsVia(async (file, args) => {
    if (args[0] !== "api") return gh.runner(file, args);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return gh.runner(file, args);
  });
  const prs = await read(repo);
  expect(peak).toBe(8);
  expect(gh.calls.filter(c => c.includes("/files?per_page=100"))).toHaveLength(19);
  expect(prs.map(pr => pr.url)).toEqual(gh.open.map(pr => pr.url));
  expect(prs.every(pr => pr.files.includes("README.md"))).toBe(true);
});

test("an oversized PR holds builds in its repo, logs once and leaves the slot for another repo", async () => {
  await take(1, ["a.txt"], "2026-01-01");
  await take(2, ["b.txt"], "2026-01-02");
  const other = { ...repo, repo: "example/tools" };
  await ledger.triage("example/tools#3", "take", { evidence: (await ledger.get(key(1)))!.triage.evidence });
  gh.open = [{ number: 8, url: prUrl(8), headRefName: "fleet/large", headRefOid: SHA, files: [{ path: "x.txt" }], changedFiles: 3001 }];
  const read = openPrsVia(gh.runner);
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const plan = await nextDispatches(ledger, 1, now, {
      repos: [repo, other], openPrs: async r => r.repo === SLUG ? read(r) : [], git: cloneWith(SHA),
    });
    expect(plan.held.map(h => h.key)).toEqual([key(1), key(2)]);
    expect(plan.held.every(h => h.reason.includes("#8"))).toBe(true);
    expect(plan.units.map(u => u.key)).toEqual(["example/tools#3"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(prUrl(8)));
  } finally { warn.mockRestore(); }
});

test("an older open PR and the old path of a small rename both reach the gate", async () => {
  const url = `https://github.com/${SLUG}/pull/1`;
  gh.open = Array.from({ length: 201 }, (_, i) => ({
    number: 201 - i, url: `https://github.com/${SLUG}/pull/${201 - i}`, headRefName: "docs", headRefOid: SHA,
    files: [{ path: "README.md" }], changedFiles: 1,
  }));
  gh.open.at(-1)!.files = [{ path: "src/new.ts", changeType: "RENAMED" }];
  gh.changedPaths = [["src/new.ts", "src/old.ts"]];
  gh.prs.set(url, { state: "OPEN", headRefOid: SHA });
  const read = openPrsVia(gh.runner);
  const prs = await read(repo);
  expect(prs).toHaveLength(201);
  expect(prs.at(-1)!.files).toEqual(["src/new.ts", "src/old.ts"]);
  gh.prs.set(url, { state: "OPEN", headRefOid: sha("b") });
  const moved = await read(repo);
  expect(moved.at(-1)).toMatchObject({ url, unreadable: true });
  expect(moved.filter(pr => !pr.unreadable)).toHaveLength(200);
  const failed = await openPrsVia(async (file, args) => {
    if (args[0] === "api") throw new Error("file request failed");
    return gh.runner(file, args);
  })(repo);
  expect(failed.filter(pr => pr.unreadable).map(pr => pr.url)).toEqual([url]);
});

test("an overlapping file beyond the nested file cap holds the unit and truncated pages fail closed", async () => {
  const url = `https://github.com/${SLUG}/pull/8`;
  const files = Array.from({ length: 100 }, (_, i) => ({ path: `src/${i}.ts` }));
  gh.open = [{ number: 8, url, headRefName: "feature/cart", headRefOid: SHA, files, changedFiles: 101 }];
  gh.prs.set(url, { state: "OPEN", headRefOid: SHA });
  gh.changedPaths = files.map(({ path }) => [path, null]);
  expect(await openPrsVia(gh.runner)(repo)).toMatchObject([{ url, unreadable: true }]);
  gh.changedPaths.push(["src/cart.ts", null]);
  await take(1, ["src/cart.ts"], "2026-01-01");
  const plan = await nextDispatches(ledger, 1, now, { ...dispatchDeps().deps, git: cloneWith(SHA) });
  expect(plan.units).toEqual([]);
  expect(plan.held[0]!.reason).toContain("#8");
});

test("a unit whose files a person's open PR edits waits; one that conflicts with a single open Fleet PR is stacked on it", async () => {
  await take(9, ["apps/web/cart.ts"], "2025-01-01T00:00:00Z", 0);
  threads(1, 9);
  const { placed, deps } = dispatchDeps();
  await dispatchReady(ledger, 1, now, deps);
  const fleetPr = `https://github.com/${SLUG}/pull/90`;
  await ledger.finish(key(9), "run-1", { type: "pr-open", prUrl: fleetPr });
  await take(1, ["apps/web/cart.ts"], "2026-01-01T00:00:00Z", 0);
  gh.open = [{ number: 90, url: fleetPr, headRefName: "fleet/cart-bbbbbbbbbbbb", headRefOid: sha("b"), files: [{ path: "apps/web/cart.ts" }] }];

  const stacked = await dispatchReady(ledger, 1, now, { ...deps, git: cloneWith(sha("b")) });
  expect(stacked.placed.map(u => u.key)).toEqual([key(1)]);
  expect(placed.at(-1)!.stackOn).toEqual({ prUrl: fleetPr, branch: "fleet/cart-bbbbbbbbbbbb", sha: sha("b") });
  expect((await ledger.get(key(1)))!.attempts.at(-1)!.stackOn).toBe(fleetPr);

  await ledger.abandon(key(1), "run-2", "redo");
  gh.open.push({ number: 7, url: `https://github.com/${SLUG}/pull/7`, headRefName: "feature/human", headRefOid: sha("c"), files: [{ path: "apps/web/cart.ts" }] });
  const human = await dispatchReady(ledger, 1, now, { ...deps, git: cloneWith(sha("b"), sha("c")) });
  expect(human.placed).toEqual([]);
  expect(human.held).toEqual([{ key: key(1), reason: "edits the same lines as #90, #7; wait for them to merge" }]);
});

test("a PR head the standing clone does not hold is never stacked on: the unit waits", async () => {
  await take(1, ["apps/web/cart.ts"], "2026-01-01T00:00:00Z", 0);
  threads(1);
  gh.open = [{ number: 90, url: `https://github.com/${SLUG}/pull/90`, headRefName: "fleet/cart-bbbbbbbbbbbb", headRefOid: sha("b"), files: [{ path: "apps/web/cart.ts" }] }];
  const { placed, deps } = dispatchDeps();
  const result = await dispatchReady(ledger, 1, now, { ...deps, git: cloneWith() });
  expect(placed).toEqual([]);
  expect(result.held).toEqual([{ key: key(1), reason: "head of #90 is not in this clone, so the overlap cannot be checked" }]);
});

test("two units needing the Chrome slot run one at a time; the slot frees when the first run stops building", async () => {
  await take(1, ["apps/web/cart.ts"], "2026-01-01T00:00:00Z", 0);
  await take(2, ["apps/api/orders.ts"], "2026-01-02T00:00:00Z", 1);
  threads(1, 2);
  const slotFile = join(dir, "slots.json");
  const { placed, deps } = dispatchDeps();
  const withSlots = { ...deps, slotFile, slotsFor: () => ["chrome"] };
  const first = await dispatchReady(ledger, 2, now, withSlots);
  expect(placed.map(p => p.key)).toEqual([key(1)]);
  expect(first.held).toEqual([{ key: key(2), reason: expect.stringContaining(`waits for slot chrome, held by fleet-unit:${key(1)}`) }]);
  expect(first.checkBy! - now).toBeLessThanOrEqual(PLACE_WITHIN_MS);
  expect((await dispatchReady(ledger, 2, now, withSlots)).placed).toEqual([]);

  await ledger.finish(key(1), "run-1", { type: "pr-open", prUrl: `https://github.com/${SLUG}/pull/11` });
  await dispatchReady(ledger, 2, now, withSlots);
  expect(placed.map(p => p.key)).toEqual([key(1), key(2)]);
  expect(readSlots(slotFile).map(s => s.owner)).toEqual([`fleet-unit:${key(2)}`]);

  const failing = { ...withSlots, place: async () => { throw new Error("no machine"); } };
  await ledger.abandon(key(2), "run-2", "redo");
  await expect(dispatchReady(ledger, 2, now, failing)).rejects.toThrow("no machine");
  expect(readSlots(slotFile)).toEqual([]);
});

test("another pass cannot release Chrome while the first placement is awaiting its ledger entry", async () => {
  await take(1, ["cart.ts"], "2026-01-02T00:00:00Z");
  threads(1, 2);
  const { deps, placed } = dispatchDeps();
  const shared = { ...deps, slotsFor: () => ["chrome"], slotFile: join(dir, "slots.json") };
  await dispatchReady(ledger, 1, now, { ...shared, place: async input => {
    await take(2, ["orders.ts"], "2026-01-01T00:00:00Z");
    const concurrent = await dispatchReady(ledger, 1, now, shared);
    expect(concurrent.placed).toEqual([]);
    expect(concurrent.held[0]).toMatchObject({ key: key(2), reason: expect.stringContaining(`held by fleet-unit:${key(1)}`) });
    return deps.place(input);
  } });
  expect(placed.map(p => p.key)).toEqual([key(1)]);
});

test("an override cannot take an off-limits issue, and with a judgeModel configured no take stands without it", async () => {
  const reposFile = join(dir, "fleet-repos.json");
  writeFileSync(reposFile, JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 300, digestAt: "18:00", judgeModel: "medium", repos: [{ ...repo, offLimits: ["apps/web"] }] } }));
  process.env.FLEET_REPOS = reposFile;
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  const unavailable = spyOn(await import("../lib/judge-model"), "judgeInfer").mockImplementation(() => async () => {
    throw new Error("judge unavailable");
  });
  gh.issues = [issue(5, "Slow page", "No code named."), issue(6, "Crash in `orderTotal`", done)];
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await orchestrateCli(["triage", key(5), "take", "--reason", "I read it: it is the cart", "--files", "apps/web/cart.ts", "--done", "page loads under 1s"], gh.runner)).toBe(0);
    expect(await orchestrateCli(["triage", key(6), "take", "--reason", "the API total", "--files", "apps/api/orders.ts", "--done", "no crash"], gh.runner)).toBe(0);
  } finally {
    unavailable.mockRestore();
    log.mockRestore();
  }
  const cli = new Ledger(join(dir, "ledger.jsonl"));
  expect((await cli.get(key(5)))!.triage).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("off-limits paths: apps/web/cart.ts"), override: { judged: "blocked" } });
  expect((await cli.get(key(6)))!.triage).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("judge") });

  // A judge that skips confirmed() altogether still cannot record a take on an off-limits path.
  gh.issues = [issue(3, "Coupon ignored in `cartTotal`", `The cart drops coupons.\n\n${done}`)];
  const bare = new Ledger(join(dir, "bare.jsonl"), { now: () => now });
  await poll({ ...repo, offLimits: ["apps/web"] }, bare, { runner: gh.runner });
  expect((await bare.get(key(3)))!.triage).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("take refused: it touches off-limits paths: apps/web/cart.ts") });

  // The poll entry point with a configured judge model but no confirmation step given: blocked, not taken.
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", `The cart drops coupons.\n\n${done}`)];
  const own = new Ledger(join(dir, "own.jsonl"), { now: () => now });
  await poll(repo, own, { runner: gh.runner, judgeModel: "medium" });
  expect((await own.get(key(1)))!.triage).toMatchObject({ verdict: "blocked", reason: "take refused: the judge model medium did not confirm it" });
  gh.issues = [issue(2, "Coupon ignored in `cartTotal`", `The cart drops coupons.\n\n${done}`)];
  await poll(repo, own, { runner: gh.runner, judgeModel: "medium", judge: confirmed(async () => ({ verdict: "take", reason: "rule", files: ["apps/web/cart.ts"], doneCheck: done }), async () => ({ take: true, reason: "one fix" }), "medium") });
  expect((await own.get(key(2)))!.triage).toMatchObject({ verdict: "take", reason: "rule; judge: one fix" });
});

test("an override naming an off-limits path as ./path is blocked, as the ledger would record it", async () => {
  const reposFile = join(dir, "fleet-repos.json");
  writeFileSync(reposFile, JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 300, digestAt: "18:00", repos: [{ ...repo, offLimits: ["apps/web"] }] } }));
  process.env.FLEET_REPOS = reposFile;
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  gh.issues = [issue(5, "Slow page", "No code named.")];
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await orchestrateCli(["triage", key(5), "take", "--reason", "it is the cart", "--files", "./apps/web/cart.ts", "--done", "loads fast"], gh.runner)).toBe(0);
  } finally {
    log.mockRestore();
  }
  expect((await new Ledger(join(dir, "ledger.jsonl")).get(key(5)))!.triage).toMatchObject({ verdict: "blocked", reason: expect.stringContaining("off-limits paths: ./apps/web/cart.ts") });
});

test("the digest lists every park the ledger holds, a refusal or an asked question, whatever the unit's state", async () => {
  await take(1, ["f1.ts"], "2026-01-01T00:00:00Z");
  await take(2, ["f2.ts"], "2026-01-01T00:00:00Z");
  await ledger.refuse(key(1), { fingerprint: "a".repeat(64), action: "merge", target: "#9", repo: SLUG, reason: "permission: the principal denied policy ask x" });
  await ledger.ask(key(2), "0123456789ab", "Keep the v1 API?");
  const text = digest(await ledger.list(), now);
  expect(text).toContain(`- ${key(1)} refused (aaaaaaaaaaaa): permission: the principal denied policy ask x`);
  expect(text).toContain(`- ${key(2)} asks (0123456789ab): Keep the v1 API?`);
  expect(text.split("## Parked")[1]!.split("##")[0]).not.toContain("- none");
});

test("org/project#102: a linked PR over gh's 100-file cap is read in full, and an incomplete read fails closed", async () => {
  const { prFiles, verifyOffLimits } = await import("../lib/triage");
  const url = "https://github.com/org/project/pull/102";
  const first100 = Array.from({ length: 100 }, (_, i) => `apps/a/f${i}.ts`);
  const all = [...first100, "packages/auth-core/src/x.ts"];
  const repo = { repo: "org/project", clone: "", priority: [], hold: [], slots: [], offLimits: ["packages/auth-core"] };
  const run = (paged: string[] | Error, changed: number, state = "MERGED") => async (_cmd: string, args: string[]) => {
    if (args[0] === "pr" && args.at(-1) === "files") return JSON.stringify({ files: first100.map(path => ({ path })) });
    if (args[0] === "api") { if (paged instanceof Error) throw paged; return paged.map(p => JSON.stringify(p)).join("\n"); }
    if (args.at(-1) === "changedFiles,state") return JSON.stringify({ changedFiles: changed, state });
    throw new Error(`unexpected ${args.join(" ")}`);
  };
  const full = await prFiles(url, run(all, all.length) as never);
  expect(full).toEqual(all);
  expect(verifyOffLimits([], full, repo as never)).toContain("packages/auth-core");
  expect(await prFiles(url, run(first100, all.length) as never)).toBeUndefined();
  expect(await prFiles(url, run(new Error("rate limited"), all.length) as never)).toBeUndefined();
  expect(await prFiles(url, run(all, all.length, "OPEN") as never)).toBeUndefined();
  expect(await prFiles(url, run(all, 3001) as never)).toBeUndefined();
  const nl = [...first100, "apps/a/odd\nname.ts"];
  expect(await prFiles(url, run(nl, nl.length) as never)).toEqual(nl);
  expect(() => verifyOffLimits([], undefined, repo as never)).toThrow();
});

test("a verify command never leaves the shell in another folder (Bash keeps a successful cd into the next call)", async () => {
  const nested = "apps/web/src/x.test.ts", root = "src/x.test.ts";
  const tree = new Set([nested, root, "apps/web/package.json", "package.json"]);
  const plan = await planTests(SHA, [nested, root], tree, async path => path.endsWith("package.json") ? "{}" : "import { test } from 'bun:test';");
  const commands = [nested, root].map(file => verifyCommand(file, plan));
  expect(commands).toEqual(["(cd apps/web && bun test ./src/x.test.ts)", "bun test ./src/x.test.ts"]);
  for (const command of commands.filter(c => c.includes("cd "))) expect(command.startsWith("(") && command.endsWith(")")).toBe(true);
});

test("configured browser paths and issue vocabulary supplement common UI evidence", () => {
  expect(proofClass(["src/printPreview.ts", "lib/x.ts"], "local only", shopProof)).toBe("remote");
  expect(proofClass(["x.ts"], "Missing from demo", shopProof)).toBe("remote");
  expect(proofClass(["ui/button.tsx"], "Printing", shopProof)).toBe("remote");
  expect(proofClass(["src/printPreview.ts"], "login")).toBeUndefined();
  expect(() => checkedProof({ ...shopProof, rules: [{ class: "unknown", paths: ["**"] }] })).toThrow();
});

test("a change no rule or UI evidence claims takes the repo's default class, not a walk", () => {
  const cfg = checkedProof({ ...shopProof, rules: [{ class: "remote", issue: "login" }] });
  expect(proofClass(["worker/queue-consumer.go"], "a failed cleanup skips the notification", cfg)).toBe("logic");
  expect(proofClass(["worker/queue-consumer.go"], "a failed cleanup skips the notification",
    checkedProof({ ...cfg, defaultClass: "remote" }))).toBe("remote");
  expect(proofClass(["worker/queue-consumer.go"], "login breaks", cfg)).toBe("remote");
});

test("a class records why it was chosen, and only a UI guess with a committed test may fall back from a walk", () => {
  const cfg = checkedProof({
    classes: { remote: "hosted-walk", logic: "fail-before" }, uiPaths: ["**/print*.ts"],
    rules: [{ class: "remote", paths: ["**/storage/**"] }, { class: "remote", issue: "permissions" }, { class: "remote", signals: "pdf" }],
  });
  expect(classify(["api/storage/put.ts"], "Upload fails", cfg)).toEqual({ name: "remote", from: "rule" });
  expect(classify(["api/user.ts"], "Check permissions", cfg)).toEqual({ name: "remote", from: "rule" });
  expect(classify(["api/pdfExport.ts"], "Export fails", cfg)).toEqual({ name: "remote", from: "rule" });
  expect(classify(["api/cart.ts"], "The Save button does nothing", cfg)).toEqual({ name: "remote", from: "ui" });
  expect(classify(["src/printLabel.ts"], "Wrong total", cfg)).toEqual({ name: "remote", from: "ui" });
  expect(classify(["api/cart.ts"], "Wrong total", cfg, ["remote"])).toEqual({ name: "remote", from: "label" });
  expect(classify(["api/cart.ts"], "Wrong total", cfg, [], "remote")).toEqual({ name: "remote", from: "owner" });
  expect(classify(["api/cart.ts"], "Wrong total", cfg)).toEqual({ name: "remote", from: "default" });
  expect(classify(["api/cart.test.ts"], "Wrong total", cfg)).toEqual({ name: "logic", from: "tests" });
  // Issue words can ask for a walk only when something the walk could show was changed.
  expect(classify(["api/cart.test.ts"], "Check permissions", cfg)).toEqual({ name: "logic", from: "tests" });
  expect(classify(["infra/entrypoint.test.sh"], "Check permissions", cfg)).toEqual({ name: "logic", from: "tests" });
  expect(classify(["infra/entrypoint.sh", "infra/entrypoint.test.sh"], "Check permissions", cfg)).toEqual({ name: "remote", from: "rule" });
  expect(classify(["api/cart.test.ts"], "Check permissions", cfg, ["remote"])).toEqual({ name: "remote", from: "label" });
  expect(classify(["api/cart.ts"], "Wrong total", shopProof)).toEqual({ name: "logic", from: "rule" });

  const tested = ["api/cart.ts", "api/cart.test.ts"];
  expect(notVisibleFallback("ui", tested, cfg)).toBe("logic");
  expect(notVisibleFallback("ui", tested, shopProof)).toBe("logic");
  for (const from of ["rule", "label", "owner", "default", undefined] as const) expect(notVisibleFallback(from, tested, cfg), from).toBeUndefined();
  expect(notVisibleFallback("ui", ["api/cart.ts", "api/fixtures/cart.json"], cfg)).toBeUndefined();
  expect(notVisibleFallback("ui", tested, checkedProof({ classes: { remote: "hosted-walk" }, rules: [] }))).toBeUndefined();
  for (const from of ["rule", "label", "owner", "default", "ui", undefined] as const) expect(notVisibleFallback(from, ["api/cart.ts"], cfg, true), from).toBe("logic");
  expect(notVisibleFallback("rule", tested, checkedProof({ classes: { remote: "hosted-walk" }, rules: [] }), true)).toBeUndefined();
});

test("a repo can let its committed test prove any fix a walk cannot show, except where a rule is walk-only or a person asked for the walk", () => {
  const rules = [{ class: "remote", issue: "permissions", walkOnly: true }, { class: "remote", signals: "pdf" }];
  const base = { classes: { remote: "hosted-walk", logic: "fail-before" }, rules };
  const cfg = checkedProof({ ...base, notVisible: "test" });
  const tested = ["api/cart.ts", "api/cart.test.ts"];
  for (const from of ["rule", "default", "ui"] as const) expect(notVisibleFallback(from, tested, cfg), from).toBe("logic");
  for (const from of ["label", "owner"] as const) expect(notVisibleFallback(from, tested, cfg), from).toBeUndefined();
  expect(notVisibleFallback("rule", ["api/cart.ts"], cfg)).toBeUndefined();
  expect(notVisibleFallback("rule", tested, cfg, false, true)).toBeUndefined();
  expect(notVisibleFallback("rule", tested, cfg, true, true)).toBe("logic");
  for (const off of [checkedProof(base), checkedProof({ ...base, notVisible: "walk" })]) expect(notVisibleFallback("rule", tested, off)).toBeUndefined();

  expect(classify(["api/pdfExport.ts"], "Export fails", cfg)).toEqual({ name: "remote", from: "rule" });
  expect(classify(["api/pdfExport.ts"], "Check permissions", cfg)).toEqual({ name: "remote", from: "rule", walkOnly: true });
  // A walk-only rule counts whatever its place in the list.
  expect(classify(["api/pdfExport.ts"], "Check permissions", checkedProof({ ...base, rules: [...rules].reverse() }))).toEqual({ name: "remote", from: "rule", walkOnly: true });

  // A rule that also matches does not hide that a label or the principal asked for the walk.
  expect(classify(["api/pdfExport.ts"], "Export fails", cfg, ["remote"])).toEqual({ name: "remote", from: "rule", walkOnly: true });
  expect(classify(["api/pdfExport.ts"], "Export fails", cfg, [], "remote")).toEqual({ name: "remote", from: "rule", walkOnly: true });
  expect(classify(["api/pdfExport.ts"], "Export fails", cfg, [], "logic")).toEqual({ name: "remote", from: "rule" });

  // A plan recorded under the walk-only mark is triaged once more when the mark goes, and not again after that.
  const queued = (now: ProofConfig, made = now, walkOnly?: true) => fallbackDue({ state: "walk-queued", notVisible: { pr: "pr", reason: "r", at: 1 },
    triage: { verifyPr: "pr", evidence: { verifyPlan: { close: { need: "hosted-walk", classFrom: "rule", paths: tested, policyId: policyId(made), walkOnly } } } } } as unknown as Unit, { proof: now } as RepoOrchestration);
  const open = checkedProof({ ...base, rules: [rules[1]!], notVisible: "test" });
  expect(queued(cfg, cfg, true)).toBe(false);
  expect(queued(open, cfg, true)).toBe(true);
  expect(queued(cfg)).toBe(true);

  expect(() => checkedProof({ ...base, notVisible: "maybe" })).toThrow("Invalid proof notVisible");
  expect(() => checkedProof({ ...base, rules: [{ class: "logic", issue: "x", walkOnly: true }] })).toThrow("Invalid proof rule");
  expect(() => checkedProof({ ...base, rules: [{ class: "remote", issue: "x", walkOnly: "yes" }] })).toThrow("Invalid proof rule");
});

test("the quality report Fleet writes into a PR body never decides how its fix is proven", () => {
  const cfg = checkedProof({ classes: { remote: "hosted-walk", logic: "fail-before" }, defaultClass: "logic",
    rules: [{ class: "remote", signals: "\\b(roles?|pdf)\\b", walkOnly: true }] });
  const report = prBody({
    review: { status: "off", reason: "no pdf role", findings: [] } as unknown as DiffReview, simplify: [], fail_before: [],
    timeouts: { raises: [], violations: [] }, markers: { changed: [], tests: [], matched: 0, partial: false },
  } as unknown as Parameters<typeof prBody>[0]);
  expect(report).toContain("role or data marker");
  const kind = (body: string) => classify(["api/cart.ts"], withoutQualityReport(body), cfg);
  expect(kind(`Refs #42\n\n${report}`)).toEqual({ name: "logic", from: "default" });
  expect(kind(`Refs #42\n\n${report}\n## Notes\n\nChanges who holds the role.\n`)).toEqual({ name: "remote", from: "rule", walkOnly: true });
  expect(kind(`Changes the admin role.\n\n${report}`)).toEqual({ name: "remote", from: "rule", walkOnly: true });
  expect(withoutQualityReport("No report here")).toBe("No report here");
});

test("a change outside every app with a deploy config deploys nothing, and a deployed app with no target walks and is reported once per area", async () => {
  // Apps deploy from their own configs. The matrix is missing at the merge and every app is a required path.
  delete gh.tree["release.jsonc"];
  gh.tree["apps/web/edge/release.toml"] = 'name = "web-staging"';
  const changes: Record<number, string[]> = {
    1: [".github/workflows/review.yml", "scripts/check-limits.mjs", "scripts/check-limits.test.ts"],
    2: ["apps/cli/main.ts", "apps/cli/main.test.ts"],
    3: ["apps/web/cart.ts", "apps/web/cart.test.ts"],
    4: ["apps/web/checkout.ts", "apps/web/cart.test.ts"],
  };
  for (const [n, paths] of Object.entries(changes)) {
    const url = `https://github.com/${SLUG}/pull/7${n}`;
    for (const path of paths) gh.tree[path] ??= path.includes(".test.") ? "import { test } from 'bun:test';" : "export {};";
    gh.prs.set(url, { state: "MERGED", files: paths.map(path => ({ path })) });
    gh.merged.push({ number: 70 + Number(n), url, title: `Fix ${n}`, body: `Refs #${n}` });
  }
  gh.issues = [issue(1, "Review config skips the limits check", done), issue(2, "apps/cli reports the wrong total", done),
    issue(3, "apps/web cart total is wrong", done), issue(4, "apps/web checkout total is wrong", done)];
  expect((await poll(repo, ledger, { runner: gh.runner })).errors).toEqual([]);
  const close = async (n: number) => (await ledger.get(key(n)))!.triage.evidence!.verifyPlan!.close!;
  for (const n of [1, 2]) {
    expect(await ledger.get(key(n))).toMatchObject({ state: "triaged", triage: { verdict: "verify" } });
    expect(await close(n)).toMatchObject({ need: "fail-before", noDeploy: true, workers: [] });
    for (const field of ["untargeted", "hold", "unhostedAreas"] as const) expect((await close(n))[field]).toBeUndefined();
  }
  for (const n of [3, 4]) expect(await close(n)).toMatchObject({ untargeted: true, unhostedAreas: ["apps/web"], workers: [] });
  const areas = digest(await ledger.list(), now).split("## Deployable areas with no production host\n")[1]!.split("\n\n")[0];
  expect(areas).toBe(`- deployable area apps/web has no production host configured (${key(3)}, ${key(4)})`);
});

test("a repo's configured areas decide its deployable workspaces, and the default stays apps and packages", async () => {
  const cartConfig = "services/cart/edge/release.toml";
  const changed = ["services/cart/total.ts", "services/cart/total.test.ts"];
  const tree = new Set([cartConfig, ...changed, "apps/web/release.toml", "apps/web/cart.ts"]);
  expect(deployableAreas(changed, tree, ["release.toml"])).toEqual(new Map());
  expect(deployableAreas(["apps/web/cart.ts"], tree, ["release.toml"])).toEqual(new Map([["apps/web", ["apps/web/cart.ts"]]]));
  expect(deployableAreas(changed, tree, ["release.toml"], ["services/*"])).toEqual(new Map([["services/cart", changed]]));
  expect(areaOf("services/cart/total.ts", ["services/*"])).toBe("services/cart");
  expect(areaOf("services/cart/total.ts")).toBe("(root)");
  expect(areaOf("services/cart", ["services/*"])).toBe("(root)");

  const settings = (areas: unknown) => parseOrchestrate({ pollIntervalSec: 120, digestAt: "18:00", repos: [{ repo: SLUG, clone: gh.clone, areas }] }, dir).repos[0]!.areas;
  expect(settings(["services/*", "web/"])).toEqual(["services/*", "web"]);
  for (const bad of [[], "services/*", ["/services/*"], ["services/../*"], ["services//*"]]) expect(() => settings(bad)).toThrow(/areas/);

  delete gh.tree["release.jsonc"];
  gh.tree[cartConfig] = 'name = "cart-staging"';
  const url = `https://github.com/${SLUG}/pull/71`;
  for (const path of changed) gh.tree[path] = path.includes(".test.") ? "import { test } from 'bun:test';" : "export {};";
  gh.prs.set(url, { state: "MERGED", files: changed.map(path => ({ path })) });
  gh.merged.push({ number: 71, url, title: "Fix cart total", body: "Refs #1" });
  gh.issues = [issue(1, "services/cart total is wrong", done)];
  expect((await poll({ ...repo, areas: ["services/*"] }, ledger, { runner: gh.runner })).errors).toEqual([]);
  const close = (await ledger.get(key(1)))!.triage.evidence!.verifyPlan!.close!;
  expect(close).toMatchObject({ need: "fail-before", untargeted: true, unhostedAreas: ["services/cart"], workers: [] });
  expect(close.noDeploy).toBeUndefined();
});

test("an open issue after Fleet's own merge enters verification instead of disappearing", async () => {
  const url = `https://github.com/${SLUG}/pull/90`;
  gh.issues = [issue(1, "Cart total in `cartTotal`", done)];
  await poll(repo, ledger, { runner: gh.runner });
  await ledger.dispatch(key(1), { runId: "build", host: "box", leaseMs: 100 });
  await ledger.finish(key(1), "build", { type: "pr-open", prUrl: url });
  gh.prs.set(url, { state: "MERGED", mergeCommit: { oid: SHA }, files: [{ path: "apps/web/cart.ts" }, { path: "apps/web/cart.test.ts" }] });
  gh.merged = [{ number: 90, url, title: "Cart", body: "Refs #1" }];
  await poll(repo, ledger, { runner: gh.runner });
  expect(ledger.peek()[0]).toMatchObject({ state: "triaged", triage: { verdict: "verify", verifyPr: url } });
});

test("every app needs a configured worker and the configured local stack wraps both Playwright commands", async () => {
  const configs: Record<string, string> = {
    "apps/a/release.jsonc": '{// worker\n"name":"production","env":{"staging":{"name":"a-stage"}}}',
    "apps/b/release.toml": 'name = "b-stage"',
    "docs/releases.md": "| Worker | Watch paths |\n|---|---|\n| front | apps/front/** |",
  };
  const tree = new Set(Object.keys(configs));
  const read = async (path: string) => configs[path]!;
  expect(await workersFor(["apps/a/x.ts", "apps/b/sub/y.ts"], tree, read, shopProof.deploy!)).toEqual(["a-stage", "b-stage"]);
  expect(await workersFor(["apps/a/x.ts", "apps/c/y.ts"], tree, read, shopProof.deploy!)).toBeNull();
  // A path outside every deployed app and every required path has nothing to deploy, which is not a failure to resolve.
  expect(await workersFor(["scripts/build.ts", "packages/util/x.ts"], tree, read, shopProof.deploy!)).toEqual([]);
  const file = "apps/demo/e2e/cart.spec.ts";
  const plan = await planTests(SHA, [file], new Set([file, "apps/demo/scripts/start.sh"]),
    async () => 'import { test } from "@playwright/test";', { paths: ["apps/demo/**"], command: ["apps/demo/scripts/start.sh", "--"] });
  plan.close = { proofClass: "browser", need: "local-app", fix: SHA, workers: ["shop"], paths: ["apps/demo/cart.ts"], locations: {} };
  expect(verifyCommand(file, plan)).toContain("apps/demo/scripts/start.sh --");
  expect(beforeCommand(file, plan)).toContain(verifyCommand(file, plan));
});

test("the deploy matrix maps all watched apps and never supplies a name for an unmatched app", async () => {
  const tree = new Set(["docs/releases.md"]);
  const read = async () => "| Worker | Watch paths |\n|---|---|\n| `front-staging` | `apps/web/**` |\n| api | apps/api |";
  expect(await workersFor(["apps/web/main.ts", "apps/api/index.ts"], tree, read, shopProof.deploy!)).toEqual(["api", "front-staging"]);
  expect(await workersFor(["apps/web/main.ts", "apps/website/main.ts"], tree, read, shopProof.deploy!)).toBeNull();
  expect(await workersFor(["tools/lint.ts"], tree, read, shopProof.deploy!)).toEqual([]);
});

test("the deploy matrix matches top-level apps and root-file triggers, and an unreadable matrix holds instead of meaning no deploy", async () => {
  const tree = new Set(["docs/releases.md"]);
  const deploy = { ...shopProof.deploy!, requiredPaths: undefined };
  const matrix = (text: string) => async () => text;
  const table = "Targets:\n\n| Worker | Watch |\n| :-- | :-- |\n| web | `web/**` |\n| shop | `package.json`, apps/shop |\n\n| Owner | Notes |\n|---|---|\n| ops | weekly |";
  expect(await workersFor(["web/index.ts"], tree, matrix(table), deploy)).toEqual(["web"]);
  expect(await workersFor(["package.json"], tree, matrix(table), deploy)).toEqual(["shop"]);
  expect(await workersFor(["apps/shop/x.ts", "website/x.ts"], tree, matrix(table), deploy)).toEqual(["shop"]);
  expect(await workersFor(["docs/readme.md"], tree, matrix(table), deploy)).toEqual([]);
  for (const unreadable of ["| Worker | Notes |\n|---|---|\n| web | the web app |", "| Worker | Watch |\n|---|---|\n| web | |",
    "| Worker | Watch |\n|---|---|\n| web app | web/** |", "| Worker | Watch |\n|---|---|\n| web | ../web/** |", "no table here"])
    expect(await workersFor(["web/index.ts"], tree, matrix(unreadable), deploy), unreadable).toBeNull();
  // A configured matrix missing at the merge cannot say what deploys either.
  expect(await workersFor(["web/index.ts"], new Set(), matrix(table), deploy)).toBeNull();
});

test("the documented migration honors mandatory hosted signals even for backend changes", () => {
  const doc = readFileSync(join(import.meta.dir, "../ORCHESTRATOR.md"), "utf8");
  const entry = JSON.parse(doc.split("### Migration")[1]!.split("```json")[1]!.split("```")[0]!);
  const cfg = parseOrchestrate({ pollIntervalSec: 300, digestAt: "18:00", repos: [entry] }, dir).repos[0]!.proof!;
  const logic = ["src/validation/input.ts"];
  expect(proofClass(logic, "Invalid input", cfg)).toBe("logic");
  for (const signal of ["roles", "RBAC", "login", "sign-in", "export", "seed data missing", "deploy config"])
    expect(proofClass(logic, signal, cfg, ["logic"]), signal).toBe("hosted");
  for (const path of ["src/index.ts", "ui/Cart.tsx", "deploy.jsonc"])
    expect(proofClass([...logic, path], "Team B", cfg), path).toBe("hosted");
  expect(proofClass(["ui/Cart.test.tsx"], "Team B", cfg)).toBe("logic");
  for (const bad of [{ deploy: { ...cfg.deploy, production: "guess" } }, { deploy: { check: "preview", timeoutMs: 0 } }, { hostedLane: "" },
    { rules: [{ class: "logic", issue: "[" }] }, { localApp: { paths: ["**"], command: ["../other", ";"] } }]) {
    expect(() => checkedProof({ ...cfg, ...bad })).toThrow();
  }
});

test("each repo reads its own proof lanes, walk command and sign-in", () => {
  const entry = (name: string, proof: object) => ({ repo: `acme/${name}`, clone: `$HOME/${name}`, proof: { ...shopProof, ...proof } });
  const repos = parseOrchestrate({ pollIntervalSec: 300, digestAt: "18:00", repos: [
    entry("shop", {}),
    entry("desk", { lanes: { "fail-before": "boxa", "local-app": "auto", "hosted-walk": "principal-machine" }, unavailable: "park",
      hostedWalk: { command: ["/opt/walk/run", "--profile", "test"], tool: "pagecheck", signIn: "principal-session", timeoutMs: 600000, minIdleSec: 900 } }),
  ] }, dir).repos;
  expect(repos[0]!.proof).toMatchObject({ lanes: { "hosted-walk": "principal-machine" } });
  expect(repos[0]!.proof!.hostedWalk).toBeUndefined();
  expect(repos[1]!.proof).toMatchObject({
    lanes: { "fail-before": "boxa", "local-app": "auto", "hosted-walk": "principal-machine" }, unavailable: "park",
    hostedWalk: { command: ["/opt/walk/run", "--profile", "test"], tool: "pagecheck", signIn: "principal-session", timeoutMs: 600000, minIdleSec: 900 },
  });
});

test("a principal session needs the principal machine, and walk settings fail closed", () => {
  for (const lanes of [undefined, { "hosted-walk": "boxa" }, { "fail-before": "boxa" }])
    expect(() => checkedProof({ ...shopProof, lanes, hostedWalk: { signIn: "principal-session" } })).toThrow("principal-machine");
  for (const lanes of [{ "fail-before": "principal-machine" }, { "local-app": "Box A" }, { "hosted-walk": "auto" }, { "hosted-walk": "boxa" }, { deploy: "auto" }])
    expect(() => checkedProof({ ...shopProof, lanes })).toThrow("lanes");
  for (const hostedWalk of [{ command: ["walk"] }, { command: [] }, { command: "/opt/walk" }, { tool: "" }, { signIn: "cookie" },
    { timeoutMs: 0 }, { timeoutMs: 31 * 60_000 }, { minIdleSec: -1 }, { browser: "x" }])
    expect(() => checkedProof({ ...shopProof, hostedWalk })).toThrow("hostedWalk");
  expect(() => checkedProof({ ...shopProof, unavailable: "retry" })).toThrow("unavailable");
});

test("hostedLane is refused and names its replacement", () => {
  const { lanes: _lanes, ...rest } = shopProof;
  expect(() => checkedProof({ ...rest, hostedLane: "mac" })).toThrow('lanes["hosted-walk"]');
});

test("a hosted-walk lane with a deploy check but no production hosts is refused at load, naming deploy.hosts", () => {
  const { hosts: _hosts, ...deploy } = shopProof.deploy!;
  const message = 'proof.deploy.hosts is required with lanes["hosted-walk"]';
  expect(() => checkedProof({ ...shopProof, deploy })).toThrow(message);
  expect(() => parseOrchestrate({ pollIntervalSec: 300, digestAt: "18:00",
    repos: [{ repo: SLUG, clone: "$HOME/shop", proof: { ...shopProof, deploy } }] }, dir)).toThrow(message);
  const { lanes: _lanes, ...laneless } = shopProof;
  expect(checkedProof({ ...laneless, deploy }).deploy).toEqual(deploy);
  const { deploy: _deploy, ...undeployed } = shopProof;
  expect(checkedProof(undeployed).lanes).toEqual({ "hosted-walk": "principal-machine" });
});

test("a host that is both deployed and a walk staging host is valid and a deploy walk there confirms; a separate staging host never does", () => {
  const fix = "a".repeat(40);
  const plan = (cfg: ProofConfig): ClosePlan => ({ proofVersion: 3, proofClass: "remote", need: "hosted-walk", policyId: policyId(cfg),
    deploy: cfg.deploy, walkWrites: cfg.walkWrites, fix, paths: ["apps/web/print.ts"], workers: ["shop"], locations: {} });
  const walked = (host: string, served = host) => ({ url: `https://${host}/orders`, status: 200, rendered: "Order printed", cfRay: "1-EWR",
    nonGetWrites: 0, passed: true, deployed: { host: served, commit: fix } });
  const single = checkedProof({ ...shopProof, walkWrites: { stagingHosts: ["shop.google.com"], forbidden: ["/billing"] } });
  expect(confirmsDeploy(plan(single), walked("shop.google.com"))).toBe(true);
  expect(confirmsDeploy(plan(single), { ...walked("shop.google.com"), deployed: { host: "shop.google.com", commit: "b".repeat(40) } })).toBe(false);
  const separate = checkedProof({ ...shopProof, walkWrites: { stagingHosts: ["shop-staging.google.com"], forbidden: [] } });
  expect(confirmsDeploy(plan(separate), walked("shop.google.com"))).toBe(true);
  expect(confirmsDeploy(plan(separate), walked("shop-staging.google.com"))).toBe(false);
  expect(confirmsDeploy(plan(separate), walked("shop-staging.google.com", "shop.google.com"))).toBe(false);
});

test("a browser issue defaults to a walk even with a legacy layout exception", () => {
  const cfg = checkedProof({ ...shopProof, rules: [{ class: "logic", signals: "wide" }] });
  for (const path of ["src/hooks/useCart.ts", "ui/price.ts", "custom/Save.tsx"])
    expect(proofClass([path, "qty.test.ts"], "Wrong result", cfg)).toBe("remote");
  expect(proofClass(["server/calc.ts"], "On wide screens the Save button does nothing", cfg)).toBe("remote");
  expect(proofClass(["ui/Save.tsx"], "logic", cfg)).toBe("remote");
  expect(proofClass(["ui/Save.tsx"], "", cfg, ["logic"])).toBe("remote");
  expect(proofClass(["server/calc.ts"], "Wrong result", { ...cfg, defaultClass: "remote" })).toBe("remote");
});

test("PR title and body override a test label and verified owner answers are explicit", async () => {
  const { gather } = await import("../lib/triage");
  const url = `https://github.com/${SLUG}/pull/9`;
  const row = { repo: SLUG, number: 1, title: "Cart", body: "", createdAt: new Date(now).toISOString(), url, labels: ["logic"] };
  gh.prs.set(url, { state: "MERGED", files: [{ path: "src/ui/cart.ts" }] });
  for (const [title, body] of [["PDF preview", "Refs #1"], ["Refs #1", "Permissions fail"]]) {
    gh.merged = [{ number: 9, url, title: title!, body: body! }];
    expect((await gather(row, repo, gh.runner)).verifyPlan!.close!.proofClass).toBe("remote");
  }
  gh.merged = [{ number: 9, url, title: "Refs #1", body: "" }];
  expect((await gather(row, repo, gh.runner)).verifyPlan!.close!.proofClass).toBe("remote");
  gh.merged[0]!.labels = [{ name: "logic" }];
  expect((await gather({ ...row, labels: [] }, repo, gh.runner)).verifyPlan!.close!.proofClass).toBe("remote");
  gh.merged[0]!.labels = [];
  for (const quote of ["logic", "not logic", `proof logic for ${url}0`, `proof logic for ${url}`]) {
    const proof = await gather({ ...row, labels: [] }, repo, gh.runner, undefined, { ruling: { quote, source: url, at: now } });
    expect(proof.verifyPlan!.close!.proofClass).toBe(quote === `proof logic for ${url}` ? "logic" : "remote");
  }
});

test("the older default-to-test classification is rechecked before dispatch", async () => {
  const url = `https://github.com/${SLUG}/pull/9`, file = "apps/web/cart.test.ts";
  gh.issues = [issue(1, "Coupon button ignored", done)];
  gh.merged = [{ number: 9, url, title: "Refs #1", body: file }];
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/web/cart.ts" }, { path: file }] });
  await ledger.triage(key(1), "verify", { verifyPr: url, reason: "merged reference", evidence: {
    prSearch: { command: "gh pr list", output: url }, mainRead: { command: "git rev-parse origin/main", output: SHA },
    files: [file], doneCheck: "Run cart tests", verifySource: "explicit-pr",
    verifyPlan: { sha: SHA, targets: { [file]: { runner: "bun", dir: "." } },
      close: { proofVersion: 2, proofClass: "logic", need: "fail-before", policyId: "old", fix: SHA, paths: ["apps/web/cart.ts", file], workers: ["shop-staging"], locations: {} } },
  } });
  expect(takeOrder(ledger.peek())).toEqual([]);
  await poll(repo, ledger, { runner: gh.runner });
  expect(ledger.peek()[0]!.state).toBe("awaiting-deploy");
});

test("catch-all walk beats an earlier backend exception and an owner answer", async () => {
  const url = `https://github.com/${SLUG}/pull/9`;
  const file = "apps/api/button.test.ts";
  gh.tree[file] = "import { test } from 'bun:test';";
  gh.issues = [issue(1, "Cache invalidation", "Incorrect TTL")];
  gh.merged = [{ number: 9, url, title: "Refs #1", body: file }];
  gh.prs.set(url, { state: "MERGED", files: [file, "apps/api/cache.ts"].map(path => ({ path })) });
  const proof = checkedProof({ ...shopProof, defaultClass: "remote", rules: [{ class: "logic", allPaths: true, paths: ["**"] }, { class: "remote", paths: ["**"] }] });
  await poll({ ...repo, proof }, ledger, { runner: gh.runner });
  expect(ledger.peek()[0]).toMatchObject({ state: "awaiting-deploy", triage: { evidence: {
    verifyPlan: { close: { proofClass: "remote", need: "hosted-walk" } } } } });
  expect(proofClass(["apps/api/cache.ts"], "TTL", proof, [], "logic")).toBe("remote");
  expect(proofClass(["apps/api/cache.ts"], "Click refresh", proof)).toBe("remote");
});

test("docs, research and hygiene changes explain why no walk is needed", async () => {
  for (const [i, paths] of [["docs/buttons.md"], ["research/orders.json"], ["ui/cart.spec.tsx", "vitest.setup.ts"], ["notes/findings.txt", "tests/fixtures/db.ts"]].entries()) {
    const number = i + 1, url = `https://github.com/${SLUG}/pull/${number}`;
    gh.issues.push(issue(number, "Login button", done));
    gh.merged.push({ number, url, title: "Refs #" + number, body: "Button" });
    gh.prs.set(url, { state: "MERGED", files: paths.map(path => ({ path })) });
  }
  await poll(repo, ledger, { runner: gh.runner });
  expect(ledger.peek()).toHaveLength(4);
  for (const unit of ledger.peek()) expect(unit).toMatchObject({
    state: "blocked", triage: { reason: expect.stringContaining("No walk needed") },
  });
});

test("malformed write and browser policies fail closed", () => {
  const stagingHosts = ["stage.google.com"];
  for (const walkWrites of [true, { stagingHosts: [], forbidden: [] }, { stagingHosts }, { stagingHosts, forbidden: [""] },
    { stagingHosts: ["*.google.com"], forbidden: [] }, { stagingHosts, forbidden: ["../live"] },
    { stagingHosts, forbidden: ["https://live.google.com"] }, { stagingHosts, forbidden: [], allowAll: true }])
    expect(() => checkedProof({ ...shopProof, walkWrites })).toThrow();
  for (const bad of [{ uiPaths: ["../ui"] }, { uiIssue: "[" }])
    expect(() => checkedProof({ ...shopProof, ...bad })).toThrow();
});

test("a keyword miss, partial glob, loose rule or class label cannot waive a walk", () => {
  const cfg = checkedProof({ ...shopProof, defaultClass: "remote", rules: [
    { class: "logic", paths: ["lib/**"], allPaths: true, issue: "calculation" },
    { class: "logic", signals: "calculation" }, { class: "remote", signals: "deploy config" },
  ] });
  expect(proofClass(["lib/rate.ts", "calc.test.ts"], "calculation", cfg)).toBe("logic");
  expect(proofClass(["lib/rate.ts", "api/data.ts"], "calculation", cfg, ["logic"])).toBe("remote");
  expect(proofClass(["api/data.ts"], "unrecognized", cfg)).toBe("remote");
  expect(proofClass(["lib/rate.ts"], "deploy config", cfg)).toBe("remote");
  expect(proofClass(["app.ts"], "", { ...cfg, classes: { logic: "fail-before" }, rules: [] })).toBeUndefined();
  expect(proofClass(["ui/price.test.tsx"], "calculation", cfg)).toBe("logic");
});

for (const phrase of ["Totals column renders blank", "Counter displays zero", "List shows duplicates",
    "Clicked Save", "Report prints stale values", "Blank screen", "Small screens", "Charts show stale values"]) {
  test(`UI wording adds a walk for '${phrase}'`, () => {
    expect(proofClass(["src/lib/rate.ts"], phrase, shopProof, ["logic"])).toBe("remote");
  });
}

test("a request the app sends by itself is allowed at its exact address only", () => {
  const renewal = "https://login.google.com/api/session";
  const policy = { stagingHosts: ["shop-staging.google.com"], forbidden: ["/sync", "billing.google.com"], appWrites: [renewal] };
  const refused = (url: string, rules: object = policy) => writeViolation({ url: "https://shop-staging.google.com/", status: 200, rendered: "ok",
    cfRay: "r", nonGetWrites: 1, writeUrls: [url], passed: true } as never, rules as never);
  expect(refused(renewal)).toBe(false);
  expect(refused(renewal, { ...policy, appWrites: undefined })).toBe(true);
  for (const url of ["https://login.google.com/api/users", "https://login.google.com/api/session/1", "https://login.google.com/api/session?as=admin",
    "https://login.google.com/api/session#x", "http://login.google.com/api/session", "https://login.google.com:8443/api/session",
    "https://admin.login.google.com/api/session", "https://login.google.com/api/x/../session"])
    expect(refused(url), url).toBe(true);
  expect(refused(renewal, { ...policy, forbidden: ["login.google.com"] })).toBe(true);
  expect(refused(renewal, { ...policy, forbidden: ["/api/session"] })).toBe(true);
  expect(checkedProof({ ...shopProof, walkWrites: policy }).walkWrites).toEqual(policy);
  for (const bad of ["login.google.com", "https://login.google.com", "https://login.google.com/", "https://login.google.com/api/*",
    "https://login.google.com/api/session?x=1", "http://login.google.com/api/session", "https://login.google.com/api/../session", 1])
    expect(() => checkedProof({ ...shopProof, walkWrites: { ...policy, appWrites: [bad] } }), String(bad)).toThrow();
});

test("a walk write with a query string on an allowed host and path is allowed; forbidden paths and fragments are not", () => {
  const policy = { stagingHosts: ["shop-staging.google.com"], forbidden: ["/sync"] };
  const walk = (url: string) => ({ url: "https://shop-staging.google.com/", status: 200, rendered: "ok", cfRay: "r", nonGetWrites: 1, writeUrls: [url], passed: true });
  expect(writeViolation(walk("https://shop-staging.google.com/api/orders/1/refresh?event=tab-switch") as never, policy)).toBe(false);
  expect(writeViolation(walk("https://shop-staging.google.com/sync/run?x=1") as never, policy)).toBe(true);
  expect(writeViolation(walk("https://shop-staging.google.com/api/orders#x") as never, policy)).toBe(true);
  expect(writeViolation(walk("https://other.google.com/api/orders?event=1") as never, policy)).toBe(true);
});

test("a macLabels label holds an issue, and removing it under a live claim re-triages nothing", async () => {
  repo = { ...repo, macLabels: ["needs-mac"] };
  gh.issues = [issue(1, "Coupon", "`applyCoupon(0)` drops it.\n" + done, { labels: ["needs-mac"] })];
  const run = () => poll(repo, ledger, { runner: gh.runner, judge: confirmed(defaultJudge, approve) });
  await run();
  await run();
  expect(await ledger.get(key(1))).toMatchObject({ state: "held", note: { reason: "hold label needs-mac" } });
  const { lease } = await claimMac(ledger, [repo], key(1));
  gh.issues[0]!.labels = [];
  const events = rows().length;
  expect((await run()).triaged).toEqual([]);
  expect(rows()).toHaveLength(events);
  await releaseMac(ledger, key(1), lease, "not needed");
  expect((await run()).triaged).toMatchObject([{ key: key(1), verdict: "take" }]);
});

async function claimedPush(n: number) {
  repo = { ...repo, offLimits: ["apps/api"], macOnly: ["apps/api/orders.ts"] };
  await ledger.triage(key(n), "take", { evidence: { prSearch: { command: "gh pr list", output: "[]" }, mainRead: { command: "git grep", output: "hit" }, files: ["apps/web/cart.ts"], doneCheck: "works" } });
  await ledger.dispatch(key(n), { runId: "run-1", host: "box", files: ["apps/web/cart.ts"], leaseMs: 60_000 });
  await ledger.refuse(key(n), { fingerprint: "fp", action: "push", target: "fleet/shop", repo: SLUG, reason: "the change touches off-limits paths: apps/api/orders.ts",
    held: { runId: "run-1", files: ["apps/api/orders.ts"], changed: ["apps/api/orders.ts"], runDir: dir, head: SHA, base: SHA, baseBranch: "main", branch: "fleet/shop", patch: join(dir, "refused.patch") } });
  return (await claimMac(ledger, [repo], key(n))).lease;
}

test("a refused push claimed for this machine is never re-triaged, claimed or given back", async () => {
  gh.issues = [issue(1, "Coupon", "`applyCoupon(0)` drops it.\n" + done)];
  const lease = await claimedPush(1);
  const run = () => poll(repo, ledger, { runner: gh.runner, judge: confirmed(defaultJudge, approve) });
  for (const release of [false, true]) {
    if (release) await releaseMac(ledger, key(1), lease, "cannot sign here");
    const events = rows().length;
    expect((await run()).triaged).toEqual([]);
    expect(rows()).toHaveLength(events);
  }
  expect(macItems(await ledger.list(), [repo], now).map(i => i.key)).toEqual([key(1)]);
});

test("a closed issue waits for the claim to end before Fleet closes its unit", async () => {
  gh.issues = [];
  gh.closed.set(1, { state: "CLOSED" });
  const lease = await claimedPush(1);
  const pending = new Map();
  const run = () => poll(repo, ledger, { runner: gh.runner, pending });
  await run();
  expect((await ledger.get(key(1)))!.state).toBe("held");
  expect(pending.size).toBe(0);
  await releaseMac(ledger, key(1), lease, "closed upstream");
  await run();
  // A released push is a running unit again, so the live pass closes it when it collects the run.
  expect(pending.get("run-1")).toMatchObject({ to: "closed" });
});

test("a claimed repair of an adopted PR is not adopted back into pr-open", async () => {
  repo = { ...repo, offLimits: ["apps/api"], macOnly: ["apps/api/orders.ts"] };
  const pr8 = openPr(8, "", ["apps/web/cart.ts"]);
  await ledger.adoptDependencyPr(key(8), { prUrl: pr8.url, head: pr8.headRefOid, branch: pr8.headRefName, files: ["apps/web/cart.ts"], principal: true });
  await ledger.dispatch(key(8), { runId: "repair", host: "box", files: [], leaseMs: 60_000,
    prRepair: { prUrl: pr8.url, head: pr8.headRefOid, branch: pr8.headRefName, threadIds: ["t"], checks: [] } });
  await ledger.refuse(key(8), { fingerprint: "fp", action: "push", target: pr8.headRefName, repo: SLUG, reason: "the change touches off-limits paths: apps/api/orders.ts",
    held: { runId: "repair", files: ["apps/api/orders.ts"], changed: ["apps/api/orders.ts"], runDir: dir, head: SHA, base: SHA, baseBranch: "main", branch: pr8.headRefName, patch: join(dir, "refused.patch") } });
  const brief = await claimMac(ledger, [repo], key(8));
  expect(brief.prUrl).toBe(pr8.url);
  const events = rows().length;
  await poll(repo, ledger, { runner: gh.runner });
  expect(rows()).toHaveLength(events);
  expect((await ledger.get(key(8)))!.state).toBe("held");
});

test("a PR handed back keeps its macLabels label without being held, and another hold label still holds it", async () => {
  repo = { ...repo, macLabels: ["needs-mac"] };
  gh.issues = [issue(1, "Coupon", "`applyCoupon(0)` drops it.\n" + done, { labels: ["needs-mac"] })];
  const run = () => poll(repo, ledger, { runner: gh.runner, judge: confirmed(defaultJudge, approve) });
  await run();
  await run();
  const { lease } = await claimMac(ledger, [repo], key(1));
  const pr = openPr(9, "Fixes #1", ["apps/web/cart.ts"], { labels: [{ name: "needs-mac" }] });
  expect(await finishMac(ledger, [repo], key(1), lease, pr.url, gh.runner)).toMatchObject({ ok: true });
  for (let i = 0; i < 2; i++) await run();
  expect(await ledger.get(key(1))).toMatchObject({ state: "pr-open", dependencyPr: { mac: true } });
  gh.issues[0]!.labels = ["needs-mac", "on-hold"];
  await run();
  expect(await ledger.get(key(1))).toMatchObject({ state: "held" });
  gh.issues[0]!.labels = ["needs-mac"];
  await run();
  expect(await ledger.get(key(1))).toMatchObject({ state: "pr-open", dependencyPr: { mac: true } });
});

test("the committed tests are the named ones, else the test files, and never a helper beside them", () => {
  const paths = ["src/cart.ts", "tests/helpers.ts", "tests/cart.test.ts", "tests/pay.test.ts"];
  expect(committedTests(paths, ["tests/pay.test.ts", "tests/elsewhere.test.ts"])).toEqual(["tests/pay.test.ts"]);
  expect(committedTests(paths, ["cart.test.ts"])).toEqual(["tests/cart.test.ts"]);
  expect(committedTests(paths, ["tests/elsewhere.test.ts"])).toEqual(["tests/cart.test.ts", "tests/pay.test.ts"]);
  expect(committedTests(["__tests__/cart.ts"])).toEqual(["__tests__/cart.ts"]);
});

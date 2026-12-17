import "./offline";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner } from "../lib/act";
import { buildBrief } from "../lib/brief";
import { digest, digestDue, writeDigest } from "../lib/digest";
import { Ledger, type Route } from "../lib/ledger";
import { parseOrchestrate, type RepoOrchestration } from "../lib/orchestrate-config";
import {
  dispatchReady, nextDispatches, orchestrateCli, PLACE_WITHIN_MS, poll, type Place, type Router, takeOrder,
} from "../lib/orchestrator";
import { areaOf, confirmed, defaultJudge, type Judge, keyStrings, locate, modelDraft, overriding } from "../lib/triage";
import { modelConfirm } from "../lib/judge-model";
import { evidenceFor, recordEvidence, withRunEvidence } from "../lib/pr-evidence";
import { type Git, readSlots } from "../lib/gates";
import { checkedProof, proofClass, workersFor } from "../lib/close-proof";
import { beforeCommand, planTests, verifyCommand } from "../lib/verify";

const SLUG = "acme/shop";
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
  prs = new Map<string, { state: string; headRefOid?: string; mergedAt?: string; closedAt?: string; files?: { path: string }[] }>();
  changedPaths: [string, string | null][] = [];
  threads = new Map<number, Thread>();
  open: { number: number; url: string; headRefName: string; headRefOid: string; files: { path: string }[];
    author?: { login: string }; labels?: { name: string }[]; isCrossRepository?: boolean; changedFiles?: number }[] = [];
  tree: Record<string, string> = {};
  remoteSha = SHA;
  localSha = SHA;
  fetches = 0;
  calls: string[] = [];

  constructor(readonly clone: string) {}

  runner: Runner = async (file, args) => {
    this.calls.push(`${file} ${args.join(" ")}`);
    const json = (value: unknown) => JSON.stringify(value);
    if (file === "gh") {
      const [a, b] = args;
      if (a === "issue" && b === "list") {
        return json(this.issues.map(i => ({
          number: i.number, title: i.title, body: i.body, labels: (i.labels ?? []).map(name => ({ name })),
          createdAt: i.createdAt ?? "2026-12-01T00:00:00Z", url: `https://github.com/${SLUG}/issues/${i.number}`,
        })));
      }
      if (a === "pr" && b === "list" && args.includes("merged")) return json(this.merged.map(pr => ({ ...pr, mergeCommit: { oid: SHA } })));
      if (a === "pr" && b === "list" && args.includes("open")) return json(this.open.slice(0, Number(args[args.indexOf("--limit") + 1])));
      if (a === "api" && b === "--paginate" && args[2]?.endsWith("/files")) return this.changedPaths.map(json).join("\n");
      if (a === "api" && b === `repos/${SLUG}/git/ref/heads/main`) return this.remoteSha + "\n";
      if (a === "pr" && b === "view") return json(this.prs.get(args[2]!) ?? { state: "OPEN", files: [{ path: "logic.ts" }] });
      if (a === "issue" && b === "view") {
        const number = Number(args[2]);
        if (args.at(-1)?.startsWith("state,number,") && this.closed.has(number)) return json(this.closed.get(number));
        if (args.at(-1) === "state,stateReason,closedAt") return json(this.closed.get(number) ?? { state: "OPEN" });
        return json(this.threads.get(number));
      }
    }
    if (file === "git" && args[0] === "-C" && args[1] === this.clone) {
      const [, , verb, ...rest] = args;
      if (verb === "fetch" && rest.join(" ") === "--quiet origin main") { this.fetches++; return ""; }
      if (verb === "rev-parse" && rest[0] === "origin/main") return this.localSha + "\n";
      if (verb === "merge-base") return "";
      if (verb === "ls-tree") {
        const separator = rest.includes("-z") ? "\0" : "\n";
        return Object.keys(this.tree).join(separator) + separator;
      }
      if (verb === "show") return this.tree[rest[0]!.split(":")[1]!]!;
      if (verb === "grep") {
        const keys = rest.flatMap((arg, i) => (rest[i - 1] === "-e" ? [arg] : []));
        const lines = Object.entries(this.tree).flatMap(([path, text]) =>
          text.split("\n").flatMap((line, n) => (keys.some(k => line.includes(k)) ? [`origin/main:${path}:${n + 1}:${line}`] : [])));
        if (!lines.length) throw Object.assign(new Error("git grep: no match"), { code: 1 });
        return lines.join("\n") + "\n";
      }
    }
    throw new Error(`not a read this fake allows: ${file} ${args.join(" ")}`);
  };
}

let dir: string;
let now: number;
let ledger: Ledger;
let gh: FakeGitHub;
let repo: RepoOrchestration;
const saved = { ...process.env };

const shopProof = checkedProof({
  classes: { remote: "hosted-walk", logic: "fail-before" }, defaultClass: "logic",
  uiPaths: ["**/print*.ts"], uiIssue: "missing from demo",
  rules: [{ class: "remote", issue: "login|permissions|missing from demo|PDF", paths: ["**/print*.ts"] },
    { class: "logic", allPaths: true, paths: ["**/*.ts", "**/*.js", "README.md"] }],
  deploy: { production: "default-branch", check: "Release {worker}", timeoutMs: 1234, files: ["release.jsonc", "release.toml"],
    matrix: "docs/releases.md", requiredPaths: ["apps/**"] }, hostedLane: "desk",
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

test("merge gates are optional, validated and scoped to one repo", () => {
  const settings = (mergeGate: unknown) => parseOrchestrate({
    pollIntervalSec: 120, digestAt: "18:00", repos: [
      { repo: SLUG, clone: gh.clone, mergeGate }, { repo: "acme/other", clone: gh.clone },
    ],
  }, dir).repos;
  const gate = { reviewers: ["Team"], exactHead: true, verdicts: [{ pattern: "^audit: pass", name: "Audit" }], blockingSeverity: ["P[01]", "HIGH"],
    maxRounds: 2, queueDepth: 8, deltaReview: { lane: "sonnet", name: "Release audit" },
    requestReview: { comment: "@codex review", reviewers: ["copilot-pull-request-reviewer[bot]"] } };
  const [shop, other] = settings(gate);
  expect(shop!.mergeGate).toEqual(gate);
  expect(other!.mergeGate).toBeUndefined();
  expect(settings({})[0]!.mergeGate).toEqual({});
  expect(settings({ maxRounds: 0 })[0]!.mergeGate).toEqual({ maxRounds: 0 });
  for (const requestReview of [{ comment: "@bot check" }, { reviewers: ["Team"] }])
    expect(settings({ requestReview })[0]!.mergeGate).toEqual({ requestReview });
  expect(settings({ reviewers: [], exactHead: false, blockingSeverity: [] })[0]!.mergeGate)
    .toEqual({ reviewers: [], exactHead: false, blockingSeverity: [] });
  for (const bad of [null, [], false, { reviewers: "Team" }, { reviewers: [""] }, { exactHead: 1 },
    { maxRounds: -1 }, { maxRounds: 1.5 }, { maxRounds: "2" }, { queueDepth: 0 }, { queueDepth: 1.5 }, { queueDepth: "8" },
    ...[null, [], {}, { comment: 1 }, { comment: " " }, { reviewers: "Team" }, { reviewers: [] },
      { reviewers: [""] }, { reviewers: ["two names"] }].map(requestReview => ({ requestReview })),
    ...[null, [], {}, { name: "Check", lane: "../lane" }, { lane: "opus", name: " " }, { lane: "opus", name: "a\nb" }].map(deltaReview => ({ deltaReview })),
    { blockingSeverity: "P1" }, { blockingSeverity: [null] }, { blockingSeverity: ["("] }, { verdicts: {} },
    ...[null, "pass", {}, { name: " ", pattern: "pass" }, { name: "Audit", pattern: "" },
      { name: "Audit", pattern: "[" }].map(rule => ({ verdicts: [rule] }))])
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
  gh.prs.set(first.url, { state: "MERGED" });
  gh.prs.set(second.url, { state: "CLOSED" });
  await run();
  expect((await ledger.get(key(81)))?.state).toBe("merged");
  expect((await ledger.get(key(82)))?.state).toBe("closed");
  expect(gh.calls.some(c => c.startsWith("gh issue view"))).toBe(false);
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
  expect(prompts[0]).toContain("Owner decision recorded by the supervising session (settles any wait on the owner it covers): Owner: adopt the shared normalizer, no backfill");
  expect(prompts[1]).not.toContain("Owner decision");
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

test("dry poll drafts from the thread, confirms, and dispatches a previously blocked issue once", async () => {
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ orchestrate: { pollIntervalSec: 120, digestAt: "18:00", judgeModel: "medium", repos: [repo] } }));
  gh.issues = [issue(1, "Fix coupon handling in `cartTotal`", "The cart drops coupons.")];
  gh.threads.set(1, { ...gh.issues[0]!, url: "https://github.com/acme/shop/issues/1", author: { login: "ana" },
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
  gh.threads.set(1, { ...gh.issues[0]!, url: "https://github.com/acme/shop/issues/1", author: { login: "ana" },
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
    "Also #1. Refs #10. Prefixes #1. Fixes other/shop#1. See acme/shop#1 and https://github.com/acme/shop/issues/1. tests/other.spec.ts" }];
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
  expect(await ledger.get(key(1))).toMatchObject({ state: "blocked", triage: { reason: expect.stringContaining("server/cart.test.ts") } });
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
  const opts = { runner: gh.runner, judge: confirmed(defaultJudge, async ({ issue }) => ({ take: issue.number !== 2, reason: "reviewed" }), "judge"), judgeModel: "judge" };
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

test("a temporary search miss cannot turn a known merged reference into a fresh build", async () => {
  gh.issues = [issue(1, "Coupon ignored in `cartTotal`", done)];
  await ledger.triage(key(1), "blocked", { reason: `merged https://github.com/${SLUG}/pull/9 refs this issue: check whether it fixed it before building`,
    attempt: { command: "gh pr list", output: "refs #9" } });
  await poll(repo, ledger, { runner: gh.runner });
  expect((await ledger.get(key(1)))!.state).toBe("blocked");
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
  gh.merged = [{ number: 41, url: `https://github.com/${SLUG}/pull/41`, title: "Coupon fix", body: "This closes acme/shop#1." }];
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
  gh.merged = [{ number: 41, url: `https://github.com/${SLUG}/pull/41`, title: "fix", body: "Fixes acme/shop#2" }];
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
    "The web app uses Svelte.", "Ask before renaming exports.", "Done check: The cart total includes the coupon.", `origin/main ${SHA}`]) {
    expect(brief.text).toContain(text);
  }
  expect(brief.text).not.toContain("The API is Hono.");
  expect(brief.userRules).toBe(repo.rulesFile);

  rmSync(repo.rulesFile!);
  gh.tree = { "apps/web/cart.ts": "cartTotal" };
  const bare = await buildBrief((await ledger.get(key(1)))!, [repo], gh.runner);
  expect(bare.agentRules).toEqual([]);
  expect(bare.userRules).toBeUndefined();
  expect(bare.text).toContain("Also on mobile.");
});

async function take(n: number, files: string[], opened: string, rank = repo.priority.length) {
  return ledger.triage(key(n), "take", {
    opened, rank, evidence: { prSearch: { command: "gh pr list", output: "none" }, mainRead: { command: "git grep", output: "hit" }, files, doneCheck: "tests pass" },
  });
}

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
  return { placed, deps: { route, place, repos: [repo], runner: gh.runner, ...overrides } };
}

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
});

test("the reconcile line names the new ledger state when a merged PR becomes verification", async () => {
  const url = `https://github.com/${SLUG}/pull/42`;
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ orchestrate: { pollIntervalSec: 120, digestAt: "18:00", repos: [repo] } }));
  gh.issues = [issue(1, "Cart", done)];
  await ledger.triage(key(1), "take");
  await ledger.dispatch(key(1), { runId: "r1", host: "box", files: ["cart.ts"], leaseMs: 1000 });
  await ledger.finish(key(1), "r1", { type: "pr-open", prUrl: url });
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/web/cart.ts" }] });
  gh.merged = [{ url, number: 42, title: "Refs #1", body: "Run apps/web/cart.test.ts" }];
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation(line => { lines.push(line); });
  try { expect(await orchestrateCli(["poll", "--dry"], gh.runner)).toBe(0); }
  finally { log.mockRestore(); }
  const unit = (await ledger.get(key(1)))!;
  expect(unit.triage.verdict).toBe("verify");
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
  gh.prs.set(`https://github.com/${SLUG}/pull/22`, { state: "MERGED", mergedAt: "2026-12-15T01:00:00Z" });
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
  for (const command of ["fleet orchestrate poll --dry", "fleet orchestrate run --repo", "fleet orchestrate questions", "fleet orchestrate answer", "fleet policy answer-review", "fleet orchestrate digest", "fleet orchestrate triage"]) expect(brief).toContain(command);
  expect(brief).toMatch(/no webhook/i);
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
  expect(out).toContain(`  queue 1. ${key(1)} rank 0 apps/web/cart.ts, apps/web/checkout.ts`);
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
/** git as the standing clone sees it: only the commits in `has` are there. */
const cloneWith = (...has: string[]): Git => async (args) => {
  const rev = args.at(-1)!.replace("^{commit}", "");
  return has.includes(rev) ? { code: 0, stdout: `${rev}\n` } : { code: 1, stdout: "" };
};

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

test("an open issue after Fleet's own merge enters verification instead of disappearing", async () => {
  const url = `https://github.com/${SLUG}/pull/90`;
  gh.issues = [issue(1, "Cart total in `cartTotal`", done)];
  await poll(repo, ledger, { runner: gh.runner });
  await ledger.dispatch(key(1), { runId: "build", host: "box", leaseMs: 100 });
  await ledger.finish(key(1), "build", { type: "pr-open", prUrl: url });
  gh.prs.set(url, { state: "MERGED", files: [{ path: "apps/web/cart.ts" }, { path: "apps/web/cart.test.ts" }] });
  gh.merged = [{ number: 90, url, title: "Cart", body: "Refs #1" }];
  await poll(repo, ledger, { runner: gh.runner });
  expect(ledger.peek()[0]).toMatchObject({ state: "triaged", triage: { verdict: "verify", verifyPr: url } });
});

test("every app needs a configured worker and the configured local stack wraps both Playwright commands", async () => {
  const configs: Record<string, string> = {
    "apps/a/release.jsonc": '{// worker\n"name":"production","env":{"staging":{"name":"a-stage"}}}',
    "apps/b/release.toml": 'name = "b-stage"',
  };
  const tree = new Set(Object.keys(configs));
  const read = async (path: string) => configs[path]!;
  expect(await workersFor(["apps/a/x.ts", "apps/b/sub/y.ts"], tree, read, shopProof.deploy!)).toEqual(["a-stage", "b-stage"]);
  expect(await workersFor(["apps/a/x.ts", "apps/c/y.ts"], tree, read, shopProof.deploy!)).toEqual([]);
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
  expect(await workersFor(["apps/web/main.ts", "apps/website/main.ts"], tree, read, shopProof.deploy!)).toEqual([]);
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
  for (const bad of [{ deploy: { ...cfg.deploy, production: "guess" } }, { deploy: { check: "preview", timeoutMs: 0 } }, { hostedLane: "" },
    { rules: [{ class: "logic", issue: "[" }] }, { localApp: { paths: ["**"], command: ["../other", ";"] } }]) {
    expect(() => checkedProof({ ...cfg, ...bad })).toThrow();
  }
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
  const cfg = checkedProof({ ...shopProof, rules: [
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

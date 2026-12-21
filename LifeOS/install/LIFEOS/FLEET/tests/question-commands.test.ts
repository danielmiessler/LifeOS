import "./offline";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { offlineStdin } from "./command-stdin";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QuestionDeps } from "../lib/gates";

const { acquireSlot, askEscalation, askPrincipal, questionId, verifyRuling } = await import("../lib/gates");
const { Ledger } = await import("../lib/ledger");
const { parseOrchestrate } = await import("../lib/orchestrate-config");
const { orchestrateCli } = await import("../lib/orchestrator");
const { questionCommands } = await import("../lib/question-commands");

const repo = "example/shop", key = repo + "#7", issueUrl = "https://github.com/example/shop/issues/7";
const question = "Keep the old format?\nEven for `import` and $HOME?";
const decision = "Keep it.\nWarn on import.";
const ref = questionId(question);
const envKeys = ["LIFEOS_DIR", "CLAUDE_CONFIG_DIR", "FLEET_LEDGER", "FLEET_POLICY", "FLEET_POLICY_ASKS",
  "FLEET_REPOS", "FLEET_PRINCIPAL", "FLEET_QUESTIONS", "FLEET_DIGEST_DIR"];
const saved = new Map(envKeys.map(k => [k, process.env[k]]));
let dir: string, ledger: InstanceType<typeof Ledger>;
const path = (name: string) => join(dir, name);
const command = (mode: string, output = "") => [process.execPath, "--no-env-file", path("fake command.ts"), mode, output];
const config = (settings: object) => ({
  digestAt: "06:00", pollIntervalSec: 60, repos: [{ repo, clone: dir, slots: ["build"], ...settings }],
});

offlineStdin("lastArgument");

beforeEach(async () => {
  dir = mkdtempSync(join(import.meta.dir, ".question-test-"));
  for (const name of envKeys) process.env[name] = path(name);
  process.env.LIFEOS_DIR = dir;
  ledger = new Ledger(path("FLEET_LEDGER"));
  await ledger.triage(key, "take");
  writeFileSync(path("fake command.ts"), `
    import { appendFileSync } from "node:fs";
    const [, , mode, output] = process.argv;
    const input = JSON.parse(process.argv[4] ?? await Bun.stdin.text());
    appendFileSync(import.meta.dir + "/calls", JSON.stringify({ mode, input }) + "\\n");
    console.log(output);
    if (mode === "slow search") await Bun.sleep(450);
    if (mode === "overflow") console.log("a".repeat(256 * 1024));
    if (mode === "fail") { console.error("\\n  config file unreadable\\nsecond line"); process.exit(1); }
    if (mode === "wait") await Bun.sleep(5000);
  `);
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

function fixture(settings: object, timeout?: number, defaultSearch: QuestionDeps["searchMemory"] = async () => null) {
  const entry = parseOrchestrate(config(settings), dir).repos[0]!;
  const posts: string[] = [], failures: string[] = [];
  const deps: QuestionDeps = {
    ledger, issueUrl, principal: "owner", questionsPath: path("questions"),
    readComments: async () => [],
    readSources: async () => [],
    post: async op => {
      if (op.action !== "comment") throw new Error(op.action);
      posts.push(op.body);
      return { allow: true };
    },
    ...questionCommands(entry, defaultSearch, timeout, line => failures.push(line)),
  };
  const ask = (judgment = true) => askPrincipal(key, question, { judgment }, deps);
  return { deps, posts, ask, failures };
}

const choices = ["retry the build with a sabotage proof", "skip the issue"];
const failure = "cart.test.ts has no fail-before proof";

test("ISC-120: a real command receives frameable options after memory, and its advice is reused", async () => {
  const { deps, posts } = fixture({ memorySearch: command("search"), advisor: command("decide", choices[0]) });
  const result = await askEscalation(key, failure, choices, deps);
  expect(result.choice).toBe(choices[0]);
  const unit = (await ledger.get(key))!;
  const prompt = unit.advice![result.ref]!.question;
  expect(prompt).toBe([
    failure + " How should Fleet proceed?",
    "a) " + choices[0], "b) " + choices[1], "c) ask the principal",
  ].join("\n"));
  expect(readFileSync(path("calls"), "utf8").trim().split("\n").map(s => JSON.parse(s))).toEqual(
    [{ mode: "search", input: { question: prompt, repo, issueUrl } },
     { mode: "decide", input: { question: prompt, repo, issueUrl, timeoutMs: 40_000 } }]);
  expect(await askEscalation(key, failure, choices, deps)).toEqual(result);
  expect(posts).toHaveLength(1);
  expect(unit.answers).toBeUndefined();
  expect(unit.failBeforeWaiver).toBeUndefined();
});

for (const [mode, output] of [["fail", choices[0]], ["decide", "defer"], ["decide", "retry the build with a sabotage proof or waive the gate"]]) {
  test("ISC-120: an escalation parks once on " + mode + " " + output, async () => {
    const { deps, posts } = fixture({ advisor: command(mode!, output) });
    deps.readComments = async () => posts.map(body => ({ body, author: "agent", url: issueUrl }));
    const ask = () => askEscalation(key, failure, choices, deps);
    expect((await ask()).choice).toBeUndefined();
    await ask();
    expect(posts).toEqual([expect.stringContaining("Needs-user")]);
    expect(JSON.parse(readFileSync(path("questions"), "utf8")).key).toBe(key);
    expect(readFileSync(path("calls"), "utf8").trim().split("\n")).toHaveLength(1);
    expect((await ledger.get(key))!.advice).toBeUndefined();
  });
}

test("ISC-85: a verified escalation choice in shared memory is quoted before continuing", async () => {
  const quote = choices[0]!;
  const { deps, posts } = fixture({ advisor: command("decide", choices[1]) }, undefined, async () => ({ quote }));
  deps.readSources = async () => [{ kind: "transcript", role: "user", text: quote }];
  const result = await askEscalation(key, failure, choices, deps);
  expect(result.choice).toBe(quote);
  expect(posts).toEqual([expect.stringContaining("> " + quote)]);
  expect(existsSync(path("calls"))).toBe(false);
  expect((await ledger.get(key))?.answers?.[result.ref]?.quote).toBe(quote);
  expect(await askEscalation(key, failure, choices, deps)).toEqual(result);
  expect(posts).toHaveLength(1);
});

test("ISC-96: refusing an advice comment parks the action without attempting a second comment", async () => {
  const { parkRefusal } = await import("../lib/gates");
  const { deps } = fixture({ advisor: command("decide", choices[0]) });
  let attempts = 0;
  deps.post = async op => {
    attempts++;
    const fingerprint = await parkRefusal(ledger, key, op, { source: "classifier", reason: "comment denied" });
    return { allow: false, reason: "refused", fingerprint, key, why: "comment denied" };
  };
  expect((await askEscalation(key, failure, choices, deps)).choice).toBeUndefined();
  expect((await askEscalation(key, failure, choices, deps)).choice).toBeUndefined();
  expect(attempts).toBe(1);
  const unit = (await ledger.get(key))!;
  expect(unit.parked).toMatchObject([{ kind: "refusal" }]);
  expect(unit.advice).toBeUndefined();
  expect(existsSync(path("questions"))).toBe(false);
});

test("the documented repo example configures both commands", () => {
  const doc = readFileSync(join(import.meta.dir, "../ORCHESTRATOR.md"), "utf8");
  const example = doc.split("### Optional commands for questions")[1]!.split("```json\n")[1]!.split("```")[0]!;
  const entry = parseOrchestrate({ ...config({}), repos: [JSON.parse(example)] }, dir).repos[0]!;
  expect(entry.advisor?.length).toBeGreaterThan(0);
  expect(entry.memorySearch?.length).toBeGreaterThan(0);
});

test("the documented chain and Claude-only example parse in the stated order", () => {
  const doc = readFileSync(join(import.meta.dir, "../ORCHESTRATOR.md"), "utf8");
  const example = (heading: string) => {
    const json = doc.split(heading)[1]!.split("```json\n")[1]!.split("```")[0]!;
    const entry = parseOrchestrate(config(JSON.parse(json)), dir).repos[0]!;
    expect(entry.advisorTimeoutMs).toBe(120_000);
    return entry.advisor;
  };
  const claude = ["bun", "<LIFEOS>/FLEET/jobs/advisor-inference.ts", "--level", "high"];
  expect(example("#### Advisor failover")).toEqual([["review-question", "--format", "text"], claude]);
  expect(example("#### Claude as the advisor")).toEqual(claude);
});

test("command settings reject shell strings, missing executables and invalid arguments", () => {
  for (const field of ["advisor", "memorySearch"]) {
    for (const value of ["tool --flag", [], [" "], ["tool", 3], ["tool", "bad\0arg"]])
      expect(() => fixture({ [field]: value })).toThrow(field);
  }
});

test("advisor config preserves a single argv or a list and identifies malformed entries", () => {
  const parse = (advisor: unknown) => parseOrchestrate(config({ advisor }), dir).repos[0]!.advisor;
  const first = ["review-question", "--format", "text"];
  const chain = [first, ["second opinion", ""]];
  for (const advisor of [first, [first], chain]) expect(parse(advisor)).toEqual(advisor);
  for (const advisor of [[], null, [3], ["tool", 3], ["tool", first]])
    expect(() => parse(advisor)).toThrow("orchestrate repos[0] advisor");
  for (const bad of [[], [" "], ["tool", 3], ["tool", "bad\0arg"], "command", [first]])
    expect(() => parse([first, bad])).toThrow("orchestrate repos[0] advisor[1]");
  expect(() => fixture({ memorySearch: chain })).toThrow("orchestrate repos[0] memorySearch");
});

test("advisorTimeoutMs is a positive whole timer duration per repo", () => {
  const base = config({});
  const repos = [base.repos[0]!, { ...base.repos[0]!, repo: "example/cart", advisorTimeoutMs: 40_000 }];
  const parsed = parseOrchestrate({ ...base, repos }, dir).repos;
  expect(parsed[0]!.advisorTimeoutMs).toBeUndefined();
  expect(parsed[1]!.advisorTimeoutMs).toBe(40_000);
  for (const advisorTimeoutMs of [0, -1, 0.5, Infinity, NaN, 2_147_483_648, "1000", false, null])
    expect(() => fixture({ advisorTimeoutMs })).toThrow(/orchestrate repos\[0\] advisorTimeoutMs.*positive.*millisecond/);
});

test("a repo timeout applies afresh to each advisor and leaves memory search alone", async () => {
  const { ask, failures } = fixture({
    advisorTimeoutMs: 300, memorySearch: command("slow search"),
    advisor: [command("wait", "too late"), command("winner", decision)],
  });
  expect(await ask()).toEqual({ status: "answered", via: "advisor", answer: decision });
  expect(failures).toEqual([expect.stringContaining("timed out after 300 ms")]);
  expect(readFileSync(path("calls"), "utf8").trim().split("\n").map(line => JSON.parse(line).input.timeoutMs))
    .toEqual([undefined, 300, 300]);
}, 7000);

test("an advisor over the output limit falls through without publishing partial output", async () => {
  const { ask, failures } = fixture({ advisor: [command("overflow", "discard"), command("winner", decision)] });
  expect(await ask()).toEqual({ status: "answered", via: "advisor", answer: decision });
  expect(failures).toHaveLength(1);
  expect(failures[0]).toContain("overflow");
});

test("advisors receive identical input once in order until the first successful decision", async () => {
  const { ask, failures, posts } = fixture({ advisor: [
    command("fail", "discard this"), command("blank", "  "), command("wait", "too late"),
    command("winner", decision), command("unused", "different answer"),
  ] }, 300);
  expect(await ask()).toEqual({ status: "answered", via: "advisor", answer: decision });
  expect(readFileSync(path("calls"), "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual(
    ["fail", "blank", "wait", "winner"].map(mode => ({ mode, input: { question, repo, issueUrl, timeoutMs: 300 } })));
  expect(failures).toEqual([
    expect.stringContaining(' fail "discard this": exit 1: config file unreadable'),
    expect.stringContaining(' wait "too late": timed out after 300 ms'),
  ]);
  expect(posts).toEqual([expect.stringContaining("Advisor's call")]);
});

test("an exhausted advisor chain parks once with the principal and reports each failed command", async () => {
  const { ask, failures, posts } = fixture({ advisor: [[path("missing")], command("fail", "ignored"), command("blank")] });
  expect(await ask()).toEqual({ status: "parked", ref, posted: true });
  expect(failures).toEqual([
    `advisor command failed for ${issueUrl}: ${path("missing")}: ENOENT`,
    expect.stringContaining(" fail ignored: exit 1: config file unreadable"),
  ]);
  expect(posts).toEqual([expect.stringContaining("Needs-user")]);
  expect(JSON.parse(readFileSync(path("questions"), "utf8"))).toMatchObject({ key, ref, issue: issueUrl });
  expect((await ledger.get(key))?.advice).toBeUndefined();
});

test("an explicit choice to ask the principal ends the chain", async () => {
  const { deps, posts, failures } = fixture({ advisor: [
    command("decide", "ask the principal"), command("unused", choices[0]),
  ] });
  expect((await askEscalation(key, failure, choices, deps)).choice).toBeUndefined();
  expect(JSON.parse(readFileSync(path("calls"), "utf8")).mode).toBe("decide");
  expect(posts).toEqual([expect.stringContaining("Needs-user")]);
  expect(failures).toEqual([]);
});

test("run --once quotes the advisor's decision and re-triages with a durable record separate from rulings", async () => {
  const run = "build-7";
  await ledger.dispatch(key, { runId: run, host: "builder", leaseMs: 60_000 });
  await ledger.finish(key, run, { type: "parked", question });
  const runDir = path("MEMORY/WORK/" + run);
  mkdirSync(runDir, { recursive: true });
  expect(acquireSlot("build", { owner: "other", ttlMs: 60_000 }).ok).toBe(true);
  const settings = {
    memorySearch: command("search", JSON.stringify({ quote: "Unverified", source: "owner" })),
    advisor: command("decide $HOME", decision),
    advisorTimeoutMs: 40_000,
  };
  writeFileSync(path("FLEET_REPOS"), JSON.stringify({ orchestrate: config(settings) }));
  writeFileSync(path("FLEET_POLICY"), JSON.stringify({ repos: { [repo]: { comment: "auto" } } }));
  writeFileSync(path("FLEET_PRINCIPAL"), JSON.stringify({ githubLogin: "owner" }));
  const posts: string[] = [];
  const result = await orchestrateCli(["run", "--repo", repo, "--once"], async (file, args) => {
    if (file === "git" && args.includes("fetch")) return "";
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify([{ number: 7, labels: [], url: issueUrl }]);
    if (args[0] === "issue" && args[1] === "view") return '{"comments":[]}';
    if (args[0] === "pr" && args[1] === "list") return "[]";
    if (args[0] === "api" && args.includes("repos/example/shop/issues/7/comments")) {
      posts.push(args.find(a => a.startsWith("body="))!.slice(5));
      return issueUrl + "#comment";
    }
    throw new Error("Unexpected request " + args.join(" "));
  });
  expect(result).toBe(0);
  const input = { repo, issueUrl, question };
  expect(readFileSync(path("calls"), "utf8").trim().split("\n").map(s => JSON.parse(s))).toEqual([
    { mode: "search", input }, { mode: "decide $HOME", input: { ...input, timeoutMs: 40_000 } },
  ]);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toContain("**Advisor's call**\n\n> Keep it.\n> Warn on import.");
  expect(posts[0]).not.toContain("Needs-user");
  expect(verifyRuling(decision, [{ kind: "issue-comment", author: "owner", text: posts[0]! }], "owner").verified).toBe(false);
  const unit = await ledger.get(key);
  expect(unit?.state).toBe("triaged");
  expect(unit?.advice?.[ref]).toMatchObject({ question, decision });
  expect(unit?.answers).toBeUndefined();
  expect(unit?.parked).toBeUndefined();
  expect(JSON.parse(readFileSync(join(runDir, "answer.json"), "utf8"))).toEqual({ question, answer: decision, via: "advisor" });
  const again = fixture(settings);
  expect(await again.ask()).toEqual({ status: "answered", via: "advisor", answer: decision });
  expect(again.posts).toEqual([]);
});

test("search replaces the default and checks candidates in order against independent principal text", async () => {
  const rows = [
    "bad json", "null", '{"quote":123}', '{"quote":"Missing source"}',
    JSON.stringify({ quote: "Allow imports.", source: "owner" }),
    JSON.stringify({ quote: "Keep   exports.", source: "archive" }),
    JSON.stringify({ quote: "Reject imports.", source: "archive" }),
  ];
  const { ask, deps, posts } = fixture({ memorySearch: command("search", rows.join("\n")), advisor: command("decide", decision) },
    undefined, async () => { throw new Error("unexpected default search"); });
  deps.readComments = async () => [{ author: "reporter", body: "Allow imports.", url: issueUrl }];
  deps.readSources = async () => [{ kind: "transcript", role: "user", text: "Missing source. Keep exports. Reject imports." }];
  expect(await ask()).toEqual({ status: "answered", via: "memory", answer: "Keep exports." });
  expect(posts).toEqual([]);
  expect(readFileSync(path("calls"), "utf8").trim().split("\n")).toHaveLength(1);
});

test("unset commands retain the local search and its verification", async () => {
  const search = async () => ({ quote: "Use the default." });
  const { deps, ask } = fixture({}, undefined, search);
  expect(deps.searchMemory).toBe(search);
  expect(deps.advise).toBeUndefined();
  deps.readComments = async () => [{ author: "owner", body: "Use the default.", url: issueUrl }];
  expect(await ask()).toEqual({ status: "answered", via: "memory", answer: "Use the default." });
});

test("comment policy can prevent using a decision without losing the principal's question", async () => {
  const { ask, deps } = fixture({ advisor: command("decide", decision) });
  deps.post = async () => ({ allow: false, reason: "off" });
  expect(await ask()).toEqual({ status: "parked", ref, posted: false });
  expect((await ledger.get(key))?.advice).toBeUndefined();
  expect(readFileSync(path("questions"), "utf8")).toContain(ref);
});

test("ordinary questions bypass the advisor and a pending principal question stays parked", async () => {
  const { ask, posts } = fixture({ advisor: command("decide", decision) });
  expect(await ask(false)).toEqual({ status: "parked", ref, posted: true });
  expect(await ask()).toMatchObject({ status: "parked" });
  expect(existsSync(path("calls"))).toBe(false);
  expect(posts[0]).toContain("Needs-user");
});

for (const [reason, advisor, why] of [
  ["unset", () => undefined, null],
  ["blank", () => command("decide", "  "), null],
  ["failed", () => command("fail", decision), ": exit 1: config file unreadable"],
  ["timed out", () => command("wait", decision), ": timed out after 150 ms"],
  ["missing", () => [path("missing")], "/missing: ENOENT"],
] as const) {
  test(`the principal gets the usual question when the advisor is ${reason}`, async () => {
    const { ask, posts, failures } = fixture({ advisor: advisor() }, reason === "timed out" ? 150 : undefined);
    expect(await ask()).toEqual({ status: "parked", ref, posted: true });
    if (why === null) expect(failures).toEqual([]);
    else {
      expect(failures).toHaveLength(1);
      expect(failures[0]).toStartWith(`advisor command failed for ${issueUrl}: `);
      expect(failures[0]).toEndWith(why);
    }
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain("Needs-user");
    expect((await ledger.get(key))?.parked?.[0]?.ref).toBe(ref);
    expect((await ledger.get(key))?.advice).toBeUndefined();
    expect(JSON.parse(readFileSync(path("questions"), "utf8"))).toMatchObject({ key, ref, issue: issueUrl });
  });
}

test("a failed search discards partial output and leaves judgment to the advisor", async () => {
  const { ask, deps, failures } = fixture({
    memorySearch: command("fail", JSON.stringify({ quote: "Stale.", source: "archive" })),
    advisor: command("decide", decision),
  });
  deps.readSources = async () => [{ kind: "transcript", role: "user", text: "Stale." }];
  expect(await ask()).toEqual({ status: "answered", via: "advisor", answer: decision });
  expect(failures).toEqual([expect.stringMatching(/^memorySearch command failed for \S+: .*fake command\.ts" fail .*: exit 1: config file unreadable$/)]);
});

test("a pass prints one line naming a failed advisor and why, and still asks the principal", async () => {
  const run = "build-7";
  await ledger.dispatch(key, { runId: run, host: "builder", leaseMs: 60_000 });
  await ledger.finish(key, run, { type: "parked", question });
  mkdirSync(path("MEMORY/WORK/" + run), { recursive: true });
  writeFileSync(path("FLEET_REPOS"), JSON.stringify({ orchestrate: config({ memorySearch: command("search"), advisor: [path("no such advisor")] }) }));
  writeFileSync(path("FLEET_POLICY"), JSON.stringify({ repos: { [repo]: { comment: "auto" } } }));
  writeFileSync(path("FLEET_PRINCIPAL"), JSON.stringify({ githubLogin: "owner" }));
  const errors: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  const posts: string[] = [];
  try {
    expect(await orchestrateCli(["run", "--repo", repo, "--once"], async (file, args) => {
      if (file === "git" && args.includes("fetch")) return "";
      if (args[0] === "issue" && args[1] === "list") return JSON.stringify([{ number: 7, labels: [], url: issueUrl }]);
      if (args[0] === "issue" && args[1] === "view") return '{"comments":[]}';
      if (args[0] === "pr" && args[1] === "list") return "[]";
      if (args[0] === "api" && args.includes("repos/example/shop/issues/7/comments")) {
        posts.push(args.find(a => a.startsWith("body="))!.slice(5));
        return issueUrl + "#comment";
      }
      throw new Error("Unexpected request " + args.join(" "));
    }), errors.join("\n")).toBe(0);
  } finally { spy.mockRestore(); }
  expect(errors.filter(line => line.includes("advisor"))).toEqual([
    `  command   advisor command failed for ${issueUrl}: ${JSON.stringify(path("no such advisor"))}: ENOENT`,
  ]);
  expect(posts).toEqual([expect.stringContaining("Needs-user")]);
  expect((await ledger.get(key))?.parked?.[0]?.ref).toBe(ref);
});

import "./offline";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { Writable } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { QuestionDeps } from "../lib/gates";

const { acquireSlot, askPrincipal, questionId, verifyRuling } = await import("../lib/gates");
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

// Some offline Linux sandboxes reject writes to the subprocess stdin socket pair.
// Capture the same bytes and hand them to the fixture as its last argument.
if (process.env.FLEET_TEST_OFFLINE && process.platform === "linux") {
  type Run = (file: string, args: string[], options: childProcess.ExecFileOptionsWithStringEncoding,
    callback: (error: childProcess.ExecFileException | null, stdout: string, stderr: string) => void) =>
    Pick<childProcess.ChildProcess, "stdin">;
  const commands: { execFile: Run } = childProcess;
  const execFile = commands.execFile;
  const spy = spyOn(commands, "execFile").mockImplementation((file, args, options, callback) => ({
    stdin: new Writable({
      write(chunk, _, done) {
        execFile(file, [...args, chunk.toString()], options, callback);
        done();
      },
    }),
  }));
  afterAll(() => spy.mockRestore());
}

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

test("the documented repo example configures both commands", () => {
  const doc = readFileSync(join(import.meta.dir, "../ORCHESTRATOR.md"), "utf8");
  const example = doc.split("### Optional commands for questions")[1]!.split("```json\n")[1]!.split("```")[0]!;
  const entry = parseOrchestrate({ ...config({}), repos: [JSON.parse(example)] }, dir).repos[0]!;
  expect(entry.advisor?.length).toBeGreaterThan(0);
  expect(entry.memorySearch?.length).toBeGreaterThan(0);
});

test("command settings reject shell strings, missing executables and invalid arguments", () => {
  for (const field of ["advisor", "memorySearch"]) {
    for (const value of ["tool --flag", [], [" "], ["tool", 3], ["tool", "bad\0arg"]])
      expect(() => fixture({ [field]: value })).toThrow(field);
  }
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
    { mode: "search", input }, { mode: "decide $HOME", input },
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
  expect(deps.askJev).toBeUndefined();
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

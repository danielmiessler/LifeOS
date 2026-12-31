import { mock, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { limitHit, park, parkedRuns } from "../lib/accounts";
import type { RemoteSpec, Staged } from "../lib/worker";

// Run in a separate process so the coordinator's exit handlers and module mocks cannot affect other tests.
const dir = process.cwd(), file = join(dir, "parked.jsonl"), at = new Date().toISOString();
const mode = process.argv[2];
process.env.FLEET_PARKED = file;
process.env.FLEET_ACCOUNTS = join(dir, "pool.json");
park({ id: "run", entry: join(import.meta.dir, "../../TOOLS/CodexProgress.ts"), prompt: "brief",
  cwd: dir, reason: "limit", wakeAt: null, argv: ["--slug=example"] });
appendFileSync(file, JSON.stringify({ type: "claimed", id: "run", pid: process.ppid, at }) + "\n");
writeFileSync(process.env.FLEET_ACCOUNTS, JSON.stringify({ accounts: [
  { host: "box", slug: "a", lane: "claude", readAt: mode === "refresh" ? new Date(0).toISOString() : at,
    fiveHour: { pct: mode === "refresh" ? 100 : 0, resetsAt: new Date(Date.now() + 3600_000).toISOString() } },
] }));
process.env.FLEET_ROSTER = join(dir, "empty-roster.json");
process.env.FLEET_REPOS = join(dir, "repos.json");
writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ repos: ["sample"], checkWorkers: { sample: 2 },
  ...(mode === "mcp" && { mcpServers: { sample: [
    { name: "graph", url: "https://graph.invalid/mcp", key: "GRAPH_TOKEN", codeGraph: true },
    { name: "docs", url: "https://docs.invalid/mcp" },
  ] } }),
  checks: { sample: [{ kind: "test", script: "test", timeoutMs: 120_000 }] } }));
if (mode === "mcp" || mode === "checks") {
  const repo = await import("../lib/repo");
  mock.module("../lib/repo", () => ({ ...repo, gitSource: () => ({ ok: true, src: {
    root: dir, sub: ".", key: Bun.SHA256.hash("sample", "hex").slice(0, 16), url: "sample", base: "b".repeat(40),
  } }) }));
}
if (mode === "checks") writeFileSync(process.env.FLEET_ROSTER, JSON.stringify({ machines: [
  { name: "box", ssh: "box", owned: true, enrolled: at, os: "macos", checkWorkers: 3, checkBudget: 4 },
] }));

let handle: (req: Request) => Promise<Response>;
let checkBudgetMs: number | undefined;
let limits: RemoteSpec["limits"];
let stopped = false, saved = false, acknowledged = false, revokedBeforeCleanup = false, account: string | undefined, alias = false;
spyOn(Bun, "serve").mockImplementation(options => {
  handle = options.fetch as typeof handle;
  return { port: 32111, stop() {
    stopped = true;
    if (mode === "stalled") spyOn(performance, "now").mockReturnValue(performance.now() + 10_001);
  } } as unknown as Bun.Server<unknown>;
});
spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
mock.module("../../TOOLS/StartupContext", () => ({ withAgentCard: (prompt: string) => prompt }));
mock.module("../../../hooks/lib/herdr-tabs", () => ({ reportHerdrWorker() {} }));
mock.module("../../PULSE/endpoint", () => ({ PULSE_BASE: "http://invalid.test" }));
mock.module("../../TOOLS/lib/EnvKeys", () => ({
  envKeys(names: string[]) {
    if (mode === "mcp") return names.includes("GRAPH_TOKEN") ? { GRAPH_TOKEN: "synthetic-graph-token" } : {};
    alias = names.includes("GOOGLE_API_KEY");
    return { CF_ACCOUNT_ID: "coordinator" };
  },
  // CodexProgress also loads FLEET/lib/credentials, which lists Mac-held slugs from the env file.
  envFileValues() { return {}; },
}));
// Replay's append is synchronous (it spools to disk on failure), so the mock is too: a row can't still be pending at exit.
mock.module("../../REPLAY/index", () => ({
  append(row: { data: { provider: string } }) {
    saved = row.data.provider === "unknown";
    return { ok: true };
  },
}));
mock.module("../lib/leases", () => ({ reserveHost: () => ({ ok: true, host: { name: "box" } }) }));
mock.module("../lib/worker", () => ({
  privateTreeRefusal: () => null,
  textHoldsSecret: () => false,
  RUN_ID: /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,120}$/, stayReason: () => null, unsafeEntry: () => null, remoteDir: (id: string) => `"$HOME/fleet/worker/${id}"`, writeSpec: async () => {},
  stage: async (arg: Staged & { prompt: string }) => {
    if (mode === "stage") throw new Error("synthetic staging failure");
    if (mode === "mcp") writeFileSync(join(dir, "prompt.txt"), arg.prompt);
    return { ...arg, shipped: [], git: mode === "checks" ? { url: "sample" } : undefined };
  },
  forwardTransport: () => () => { throw new Error("unexpected SSH"); },
  async spawnRemote(_staged: Staged, spec: RemoteSpec) {
    if (mode === "checks") {
      checkBudgetMs = parkedRuns()[0]?.claim?.checkBudgetMs;
      limits = spec.limits;
    }
    account = spec.broker?.cfAccount;
    const response = await handle(new Request("http://127.0.0.1/" + (mode === "mcp" ? "mcp/graph" : "other"),
      { method: "POST", headers: { "x-fleet-grant": spec.broker!.grant } }));
    if (mode === "mcp") writeFileSync(join(dir, "dispatch.json"), JSON.stringify({ spec, status: response.status }));
    if (mode === "throw") throw new Error("synthetic launch failure");
    const command = mode === "checks" ? `console.log(JSON.stringify(${JSON.stringify({ type: "fleet.checks", run: spec.runId,
      checks: [{ kind: "test", script: "test", outcome: "pass", partial: true, exit: 0 }] })}))`
      : mode === "limit" || mode === "unsaved" ? 'console.error("usage limit reached"); process.exit(1)'
      : mode === "result" ? 'console.log(JSON.stringify({type:"result",is_error:true,result:"usage limit reached"}))'
      : mode === "noise" ? 'console.log(JSON.stringify({type:"assistant",text:"rate_limit_error"}));process.exit(1)'
      : "process.exit(0)";
    return spawn(process.execPath, ["--no-env-file", "-e", command], { stdio: "pipe", detached: true });
  },
  collect: async ({ limitOutput }: { limitOutput?: { stderrTail: string; events: string } }) => {
    if (mode === "noise" || mode === "unsaved") throw new Error("synthetic collection failure");
    return { final: "done", limited: limitHit(limitOutput?.stderrTail ?? "", limitOutput?.events, "claude") };
  },
  acknowledgeHandback: async () => { acknowledged = true; },
  cleanup: async () => { revokedBeforeCleanup = stopped; },
}));

const { default: main } = await import("../../TOOLS/CodexProgress");
const code = await main(["--slug=example", "--runner=claude", "--host=box", "--cwd", dir,
  ...(mode === "mcp" ? ["--worktree", "--sandbox=read-only"] : mode === "checks" ? ["--worktree", "--broker=gemini"] : ["--broker=gemini"]),
  "--prompt=brief", ...(mode === "parse" ? ["--unknown"] : []), "--park-id=run"]);
console.log(JSON.stringify({ code, acknowledged, revokedBeforeCleanup, saved, account, alias, checkBudgetMs, limits,
  pending: parkedRuns().map(p => [p.id, !!p.claim, readFileSync(p.promptFile!, "utf8")]) }));

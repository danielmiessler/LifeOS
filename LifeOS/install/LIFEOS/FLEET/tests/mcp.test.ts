import "./offline";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeArgs, claudeEnv, writeMcpConfig } from "../jobs/claude-play";
import { startInferenceEndpoint } from "../jobs/inference-endpoint";
import { startBroker, type BrokerCall } from "../lib/broker";
import { repoMcpServers } from "../lib/repo";

mock.module("../../../hooks/lib/herdr-tabs", () => ({ reportHerdrWorker() {} }));
const { claudeMcp } = await import("../../TOOLS/CodexProgress");
const graph = { name: "graph", url: "https://graph.invalid/mcp", key: "GRAPH_TOKEN", codeGraph: true };
const docs = { name: "docs", url: "https://docs.invalid/mcp" };
const commit = "b".repeat(40);
const model = { model: "sonnet", effort: "high" };
const source = { key: Bun.SHA256.hash("sample", "hex").slice(0, 16) };
let run: string;
beforeEach(() => { run = mkdtempSync(join(tmpdir(), "fleet-mcp-")); });
afterEach(() => { rmSync(run, { recursive: true, force: true }); });

function registry(list?: unknown[]) {
  const file = join(run, "fleet-repos.json");
  writeFileSync(file, JSON.stringify({ repos: ["sample.git", "other"],
    mcpServers: list && { sample: list, other: [{ name: "other", url: "https://other.invalid" }] } }));
  return file;
}

test("no repo entry leaves the brief and strict Claude launch unchanged", () => {
  for (const file of [registry(), join(run, "absent")]) {
    const plan = claudeMcp(repoMcpServers(run, source, file), commit, true);
    expect(plan).toEqual({ endpoints: [], routes: [], brief: "" });
    const config = writeMcpConfig(run, plan.endpoints);
    expect(config).toBeUndefined();
    const args = claudeArgs(model, false, config);
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");
  }
});

test("registered origin only, optional malformed entries do not become direct servers", () => {
  const file = registry([null, {}, { ...graph, key: "" }, { ...graph, key: "literal-value" },
    { ...graph, headers: {} }, { ...docs, url: "file:///local" }, { ...docs, url: "https://user:pass@docs.invalid" },
    { ...docs, name: "docs\nextra" }, graph, docs]);
  expect(repoMcpServers(run, source, file)).toEqual([graph, docs]);
  expect(repoMcpServers(run, { key: "0".repeat(16) }, file)).toEqual([]);
});

test("copied folders match their registered origin and remain usable without a readable registry", () => {
  const file = registry([docs]);
  for (const args of [["init", "-q"], ["config", "remote.origin.url", "sample.git"]]) {
    expect(Bun.spawnSync(["git", "-C", run, ...args]).exitCode).toBe(0);
  }
  expect(repoMcpServers(run, undefined, file)).toEqual([docs]);
  writeFileSync(file, "{");
  expect(repoMcpServers(run, undefined, file)).toEqual([]);
});

test("only graphs need a commit, only keyed servers need a relay", () => {
  const plain = claudeMcp([docs], commit, true);
  expect(plain.routes).toEqual([]);
  expect(plain.brief).not.toContain(commit);
  expect(claudeMcp([graph, docs], null, true)).toEqual(plain);
  expect(claudeMcp([graph, docs], commit, false)).toEqual(plain);
  const directGraph = claudeMcp([{ ...docs, codeGraph: true }], commit, false);
  expect(directGraph.brief).toContain(commit);
  expect(directGraph.routes).toEqual([]);
  const config = writeMcpConfig(run, plain.endpoints)!;
  expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ mcpServers: { docs: { type: "http", url: docs.url } } });
});

test("the real coordinator stages a one-line hint and starts an MCP-only broker without --broker", () => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "offline.ts"),
    join(import.meta.dir, "broker-coordinator.ts"), "mcp"], {
    cwd: run, timeout: 4000, env: { PATH: process.env.PATH, HOME: run, TMPDIR: run, NODE_ENV: "test",
      CLAUDE_CONFIG_DIR: join(run, "profile"), XDG_CACHE_HOME: join(run, "cache"), LIFEOS_DISPATCH_ID: "test" },
  });
  expect(result.exitCode, result.stderr.toString().slice(-500)).toBe(0);
  expect(JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!).code).toBe(0);
  const prompt = readFileSync(join(run, "prompt.txt"), "utf8");
  expect(prompt).toMatch(/^Optional MCP .*graph.*docs.*failed.*commit .*\n\nbrief$/);
  expect(prompt).toContain(commit);
  expect(prompt.length).toBeLessThan(280);
  const dispatch = readFileSync(join(run, "dispatch.json"), "utf8");
  expect(JSON.parse(dispatch)).toMatchObject({ status: 200, spec: { mcpServers: [{ name: "graph" }, docs] } });
  for (const text of [graph.url, graph.key, "synthetic-graph-token"]) expect(prompt + dispatch).not.toContain(text);
});

const token = "synthetic-graph-token";
const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup" } });
type Handler = (req: Request, server: { timeout(): void }) => Promise<Response>;

// Exercise both real HTTP handlers without sockets or a real secret store.
function fixture(key: string | undefined = token) {
  const plan = claudeMcp([docs, graph], commit, true);
  const serve = spyOn(Bun, "serve").mockReturnValue({ port: 43210, stop() {} } as unknown as Bun.Server<unknown>);
  const handler = () => serve.mock.calls.at(-1)![0].fetch as unknown as Handler;
  const server = { timeout() {} };
  const calls: BrokerCall[] = [];
  const send = mock(async (_url: string, _init: RequestInit) => Response.json({ jsonrpc: "2.0", id: 1, result: { text: token } },
    { headers: { "mcp-session-id": "session", "x-private": token } }));
  const broker = startBroker({ run: "run", providers: [], expiresAt: Date.now() + 60_000, mcpServers: plan.routes,
    keyFor: name => name === graph.key ? key : undefined, fetchImpl: send as unknown as typeof fetch, onCall(row) { calls.push(row); } });
  const forward = handler();
  const tunnel = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => forward(new Request(input, init), server)) as typeof fetch);
  mkdirSync(join(run, "broker"));
  writeFileSync(join(run, "broker", "grant"), broker.grant);
  const spec = { port: 23456 };
  const relay = startInferenceEndpoint([], {}, { ...spec, run });
  const handle = handler();
  serve.mockRestore();
  const file = writeMcpConfig(run, plan.endpoints, relay)!;
  const config = readFileSync(file, "utf8");
  const { mcpServers } = JSON.parse(config);
  const endpoint = mcpServers.graph;
  const request = (method = "POST", url = endpoint.url, grant = endpoint.headers["x-fleet-grant"], body = rpc) =>
    handle(new Request(url, { method, body: method === "POST" ? body : undefined,
      headers: { "x-fleet-grant": grant, "mcp-session-id": "session", authorization: "ignored", "content-type": "application/json" } }), server);
  return { send, request, calls, relay, broker, file, config, mcpServers, spec,
    [Symbol.dispose]() { tunnel.mockRestore(); relay.stop(); broker.stop(); } };
}

test("Claude gets direct and relayed HTTP tools, with no upstream key in the box, prompt or logs", async () => {
  using f = fixture();
  const args = claudeArgs(model, true, f.file);
  expect(args).toContain("--strict-mcp-config");
  expect(args[args.indexOf("--mcp-config") + 1]).toBe(f.file);
  expect(args).toContain("--disallowedTools");
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  expect(f.mcpServers).toEqual({ docs: { type: "http", url: docs.url },
    graph: { type: "http", url: f.relay.url + "/mcp/graph", headers: { "x-fleet-grant": f.relay.grant } } });
  expect(f.send).not.toHaveBeenCalled();
  const res = await f.request();
  expect(res.status).toBe(200);
  expect(res.headers.get("mcp-session-id")).toBe("session");
  expect(res.headers.get("x-private")).toBeNull();
  expect((await res.json()).result.text).toBe("[REDACTED]");
  const [url, init] = f.send.mock.calls[0]!;
  expect(url).toBe(graph.url);
  expect(init.redirect).toBe("manual");
  expect(await new Response(init.body).text()).toBe(rpc);
  const headers = new Headers(init.headers);
  expect(headers.get("authorization")).toBe("Bearer " + token);
  expect(headers.get("mcp-session-id")).toBe("session");
  expect(headers.has("x-fleet-grant")).toBe(false);
  const env = claudeEnv(run, "", { GRAPH_TOKEN: token }, f.spec, f.relay);
  expect(f.calls[0]).toMatchObject({ provider: "mcp", status: 200, model: null });
  for (const text of [token, graph.key, graph.url, f.broker.grant]) expect(JSON.stringify([env, args, f.config, f.calls])).not.toContain(text);
});

test("the run grant only authorizes its exact configured MCP routes", async () => {
  using f = fixture();
  expect((await f.request("POST", undefined, "wrong")).status).toBe(401);
  for (const path of ["/mcp/docs", "/mcp/graph/other", "/mcp/graph?override=1", "/anthropic/v1/messages"]) {
    expect((await f.request("POST", f.relay.url + path)).status).toBe(403);
  }
  expect(f.send).not.toHaveBeenCalled();
});

test("streamable HTTP forwards events before EOF, redacts split echoes and supports session teardown", async () => {
  using f = fixture();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  f.send.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { stream = c; } }),
    { headers: { "content-type": "text/event-stream" } }));
  const response = await f.request("GET");
  const reader = response.body!.getReader();
  stream.enqueue(Buffer.from("data: synthetic-"));
  stream.enqueue(Buffer.from("graph-token\n\n"));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: [REDACTED]\n\n");
  stream.close();
  expect((await f.request("DELETE")).ok).toBe(true);
  expect(f.send.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "DELETE"]);
});

test("an unset key fails explicitly and never sends a request", async () => {
  using f = fixture("");
  const res = await f.request();
  expect(res.status).toBe(503);
  expect(await res.text()).toContain("failed");
  expect(f.send).not.toHaveBeenCalled();
});

test("unreachable, failed, redirected, oversized and missing replies fail independently, then recover", async () => {
  using f = fixture();
  f.send.mockRejectedValueOnce(new Error(token))
    .mockResolvedValueOnce(new Response(token, { status: 500 }))
    .mockResolvedValueOnce(Response.redirect(docs.url))
    .mockResolvedValueOnce(new Response("x".repeat(1024 * 1024 + 1)))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  for (const status of [502, 500, 502, 502, 502]) {
    const res = await f.request();
    expect(res.status).toBe(status);
    expect(await res.text()).toBe("MCP request failed");
  }
  expect((await f.request()).ok).toBe(true);
  expect(JSON.stringify(f.calls)).not.toContain(token);
});

test("JSON-RPC and tool errors survive HTTP success, notifications can return 202", async () => {
  using f = fixture();
  for (const reply of [{ error: { code: -32603, message: "lookup failed" } }, { result: { isError: true, content: [] } }]) {
    f.send.mockResolvedValueOnce(Response.json(reply));
    expect(await (await f.request()).json()).toEqual(reply);
  }
  f.send.mockResolvedValueOnce(new Response(null, { status: 202 }));
  expect((await f.request("POST", undefined, undefined, '{"jsonrpc":"2.0","method":"notifications/initialized"}')).status).toBe(202);
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { startBroker, type BrokerCall, type BrokerOpts, type ProviderId } from "../lib/broker";

const paths = {
  "cf-gateway": "/cf-gateway/v1/account/fleet_1-2/openai/chat/completions",
  gemini: "/gemini/v1beta/models/gemini-2.5-flash:generateContent",
  "cf-ai-run": "/cf-ai-run/client/v4/accounts/account/ai/run/@cf/model",
  openai: "/openai/v1/responses",
  anthropic: "/anthropic/v1/messages",
};
const keys: Record<string, string> = {
  TEST_GATEWAY_KEY: "synthetic-gateway-token",
  CF_API_TOKEN: "synthetic-cloudflare-token",
  GEMINI_API_KEY: "synthetic-gemini-key",
  OPENAI_API_KEY_OPTIN: "synthetic-openai-key",
  ANTHROPIC_API_KEY_LIFEOS: "synthetic-anthropic-key",
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(overrides: Partial<BrokerOpts> = {}, live = false) {
  const calls: BrokerCall[] = [];
  const upstream = mock(async (_url: string, _init: RequestInit) => new Response(null, { status: 204 }));
  const opts: BrokerOpts = {
    run: "test-run",
    providers: Object.keys(paths) as ProviderId[],
    expiresAt: Date.now() + 60_000,
    cfAccount: "account",
    cfGatewayKey: "TEST_GATEWAY_KEY",
    keyFor: name => keys[name],
    fetchImpl: upstream as unknown as typeof fetch,
    onCall: row => { calls.push(row); },
    ...overrides,
  };

  // Capture the handler for in-process requests in sandboxes that prohibit binding a socket.
  const stop = mock(() => {});
  const serve = live ? null : spyOn(Bun, "serve").mockReturnValue({ port: 43123, stop } as unknown as Bun.Server<unknown>);
  let broker: ReturnType<typeof startBroker>;
  let handle: (request: Request) => Promise<Response>;
  try {
    broker = startBroker(opts);
    if (serve) {
      const config = serve.mock.calls[0][0];
      expect(config.hostname).toBe("127.0.0.1");
      expect(config.port).toBe(0);
      handle = config.fetch as typeof handle;
    }
  } finally {
    serve?.mockRestore();
  }

  cleanups.push(() => {
    broker.stop();
    for (const call of calls) {
      expect(call.run).toBe(opts.run);
      expect(call.duration_ms).toBeGreaterThanOrEqual(0);
      const serialized = JSON.stringify(call);
      for (const secret of [...Object.values(keys), broker.grant, "private-payload"]) {
        expect(serialized.includes(secret)).toBe(false);
      }
    }
  });

  async function request(path = paths.openai, init: RequestInit = {}, grant: string | null = broker.grant) {
    const headers = new Headers(init.headers);
    if (grant !== null) headers.set("x-fleet-grant", grant);
    const req = new Request(broker.url + path, { method: "POST", ...init, headers });
    return live ? fetch(req) : handle(req);
  }

  function refused(status: number, reason?: string) {
    expect(upstream).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].status).toBe(status);
    expect(calls[0].refused).toBeTruthy();
    if (reason) expect(calls[0].refused).toBe(reason);
  }

  return { broker, request, calls, upstream, refused, stop };
}

const routes = [
  ["cf-gateway", "https://gateway.ai.cloudflare.com", "cf-aig-authorization", "Bearer " + keys.TEST_GATEWAY_KEY],
  ["cf-ai-run", "https://api.cloudflare.com", "authorization", "Bearer " + keys.CF_API_TOKEN],
  ["gemini", "https://generativelanguage.googleapis.com", "x-goog-api-key", keys.GEMINI_API_KEY],
  ["openai", "https://api.openai.com", "authorization", "Bearer " + keys.OPENAI_API_KEY_OPTIN],
  ["anthropic", "https://api.anthropic.com", "x-api-key", keys.ANTHROPIC_API_KEY_LIFEOS],
] as const;

for (const [provider, origin, auth, value] of routes) {
  test(`${provider} forwards POST bytes, query and metadata with broker auth only`, async () => {
    const { request, upstream, calls } = fixture();
    const path = paths[provider] + "?a=x%2Fy&b=1&b=2";
    const body = '{ "model": "from-body", "prompt": "private-payload" }';
    const metadata = {
      "content-type": "application/json", "anthropic-version": "2023-06-01",
      "anthropic-beta": "beta", "cf-aig-metadata": '{"tag":"fleet"}', "openai-organization": "org",
    };
    const response = await request(path, {
      body,
      headers: {
        ...metadata,
        authorization: "caller", "x-api-key": "caller", "x-goog-api-key": "caller",
        "cf-aig-authorization": "caller", host: "caller", cookie: "caller",
        connection: "keep-alive, X-Local", "x-local": "caller", "keep-alive": "caller",
        "proxy-authenticate": "caller", "proxy-authorization": "caller", te: "trailers",
        trailer: "caller", "transfer-encoding": "chunked", upgrade: "caller",
      },
    });
    expect(response.status).toBe(204);
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe(origin + path.slice(provider.length + 1));
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(await new Response(init.body).text()).toBe(body);
    const expected = new Headers(metadata);
    expected.set(auth, value);
    if (provider === "cf-ai-run") expected.set("cf-aig-authorization", "Bearer " + keys.TEST_GATEWAY_KEY);
    expect(Object.fromEntries(new Headers(init.headers))).toEqual(Object.fromEntries(expected));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      provider, status: 204, input_tokens: null, output_tokens: null,
      model: provider === "gemini" ? "gemini-2.5-flash" : "from-body",
    });
    expect(calls[0].refused).toBeUndefined();
  });
}

test("cf-gateway requires a configured key name", async () => {
  const { request, refused } = fixture({ cfGatewayKey: undefined });
  expect((await request(paths["cf-gateway"])).status).toBe(503);
  refused(503, "gateway key not configured");
});

test("cf-ai-run accepts the base route without a gateway token", async () => {
  const { request, upstream } = fixture({ cfGatewayKey: undefined });
  expect((await request("/cf-ai-run/client/v4/accounts/account/ai/run")).status).toBe(204);
  const headers = new Headers(upstream.mock.calls[0][1].headers);
  expect(headers.has("cf-aig-authorization")).toBe(false);
});

for (const [name, grant] of [["missing", null], ["short", "abc"], ["wrong", "z".repeat(64)]] as const) {
  test(`${name} grant is refused`, async () => {
    const { request, refused } = fixture();
    expect((await request(paths.openai, {}, grant)).status).toBe(401);
    refused(401);
  });
}

test("expired grant is refused", async () => {
  const { request, refused } = fixture({ expiresAt: Date.now() - 1 });
  expect((await request()).status).toBe(403);
  refused(403);
});

test("a failed attempt checkpoint refuses the call before dispatch", async () => {
  const { request, refused } = fixture({ onAttempt() { throw new Error("disk full"); } });
  expect((await request()).status).toBe(503);
  refused(503, "attempt checkpoint failed");
});

test("the broker pins the supervisor deadline and never dispatches after it", async () => {
  const now = Date.now();
  const deadline = mock(async () => now + 1000);
  const { request, upstream } = fixture({ expiresAt: deadline });
  expect((await request()).status).toBe(204);
  const clock = spyOn(Date, "now").mockReturnValue(now + 1000);
  try {
    expect((await request()).status).toBe(403);
    expect(deadline).toHaveBeenCalledTimes(1);
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); }
});

test("a missing deadline blocks dispatch and a later request can recover", async () => {
  const deadline = mock(async () => Date.now() + 60_000).mockRejectedValueOnce(new Error("SSH disconnected"));
  const { request, upstream } = fixture({ expiresAt: deadline });
  expect((await request()).status).toBe(503);
  expect(upstream).not.toHaveBeenCalled();
  expect((await request()).status).toBe(204);
  expect(upstream).toHaveBeenCalledTimes(1);
});

test("a request already in flight is cancelled at the grant's deadline", async () => {
  let signal: AbortSignal | undefined;
  const hang = (async (_url: string, init: RequestInit) => {
    signal = init.signal!;
    await new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
  }) as unknown as typeof fetch;
  const { request } = fixture({ expiresAt: Date.now() + 150, fetchImpl: hang });
  const reply = await Promise.race([request(), Bun.sleep(2_000)]);
  expect(signal!.aborted).toBe(true);
  expect((reply as Response).status).toBe(502);
});

test("grant that expires during upload is refused", async () => {
  const now = Date.now();
  const { request, refused } = fixture({ expiresAt: now + 1000 });
  const clock = spyOn(Date, "now").mockReturnValueOnce(now).mockReturnValue(now + 1001);
  try {
    expect((await request(paths.openai, { body: "{}" })).status).toBe(403);
    refused(403);
  } finally {
    clock.mockRestore();
  }
});

test("provider outside grant is refused", async () => {
  const { request, refused, calls } = fixture({ providers: ["anthropic"] });
  expect((await request()).status).toBe(403);
  refused(403);
  expect(calls[0].provider).toBe("openai");
});

test("unknown provider is refused without recording the raw segment", async () => {
  const { request, refused, calls } = fixture({ providers: ["gemini"] });
  expect((await request("/private-payload/v1/responses")).status).toBe(403);
  refused(403, "unknown provider");
  expect(calls[0].provider).toBe("unknown");
});

for (const path of [
  "/cf-gateway/v1/other/fleet/openai", "/cf-gateway/v1/account/bad.gateway/foo",
  "/cf-ai-run/client/v4/accounts/other/ai/run", "/cf-ai-run/client/v4/accounts/account/ai/runs",
  "/gemini/v1beta/models/gemini/subpath", "/openai/v1/responses/extra", "/anthropic/v1/complete",
]) {
  test(`refuses ${path}`, async () => {
    const { request, refused } = fixture();
    expect((await request(path)).status).toBe(403);
    refused(403);
  });
}

test("Cloudflare requires a configured account", async () => {
  const { request, refused } = fixture({ cfAccount: undefined });
  expect((await request(paths["cf-gateway"])).status).toBe(403);
  refused(403);
});

for (const key of [undefined, ""]) {
  test(`${key === undefined ? "missing" : "empty"} key is refused`, async () => {
    const { request, refused } = fixture({ keyFor: () => key });
    expect((await request()).status).toBe(503);
    refused(503, "no key: OPENAI_API_KEY_OPTIN");
  });
}

test("GET is refused", async () => {
  const { request, refused } = fixture();
  expect((await request(paths.openai, { method: "GET" })).status).toBe(405);
  refused(405);
});

for (const [provider, usage] of [
  ["cf-gateway", { usage: { prompt_tokens: 11, completion_tokens: 0 } }],
  ["openai", { usage: { input_tokens: 11, output_tokens: 0 } }],
  ["anthropic", { usage: { input_tokens: 11, output_tokens: 0 } }],
  ["gemini", { usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 0 } }],
] as const) {
  test(`${provider} records usage and preserves response bytes and content type`, async () => {
    const { request, upstream, calls } = fixture();
    const body = JSON.stringify({ ...usage, text: "private-payload" }, null, 2);
    upstream.mockResolvedValueOnce(new Response(body, {
      status: 201, headers: { "content-type": "application/json", "set-cookie": "private-payload" },
    }));
    const response = await request(paths[provider]);
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(await response.text()).toBe(body);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status: 201, input_tokens: 11, output_tokens: 0 });
  });
}

test("non-JSON bodies and upstream errors pass through byte for byte", async () => {
  const { request, upstream, calls } = fixture();
  const bytes = new Uint8Array([255, 0, 254]);
  upstream.mockResolvedValueOnce(new Response(bytes, { status: 429 }));
  const response = await request(paths.openai, { body: bytes });
  expect(response.status).toBe(429);
  expect(await response.bytes()).toEqual(bytes);
  expect(calls[0]).toMatchObject({ model: null, status: 429, input_tokens: null, output_tokens: null });
});

test("redirects are returned without sending credentials to another origin", async () => {
  const { request, upstream, calls } = fixture();
  upstream.mockResolvedValueOnce(Response.redirect("https://graph.invalid/", 307));
  const response = await request();
  expect(response.status).toBe(307);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(upstream.mock.calls[0][1].redirect).toBe("manual");
  expect(calls[0].status).toBe(307);
});

test("structured model and token fields cannot copy payloads into call rows", async () => {
  const { request, upstream, calls } = fixture();
  const payload = { text: "private-payload" };
  upstream.mockResolvedValueOnce(Response.json({ usage: { input_tokens: payload, output_tokens: payload.text } }));
  await request(paths.openai, { body: JSON.stringify({ model: payload }) });
  expect(calls[0]).toMatchObject({ model: null, input_tokens: null, output_tokens: null });
});

test("network errors and sensitive model fields stay out of errors and call rows", async () => {
  const { request, broker, upstream, calls } = fixture();
  for (const secret of [broker.grant, keys.CF_API_TOKEN, keys.TEST_GATEWAY_KEY]) {
    upstream.mockRejectedValueOnce(new Error(secret));
    const response = await request(paths["cf-ai-run"], { body: JSON.stringify({ model: "prefix-" + secret }) });
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("");
  }
  expect(calls).toHaveLength(3);
  for (const call of calls) expect(call).toMatchObject({ status: 502, model: null });
});

test("request over 20 MiB is refused without a Content-Length", async () => {
  const { request, refused } = fixture();
  expect((await request(paths.openai, { body: new Uint8Array(20 * 1024 * 1024 + 1) })).status).toBe(413);
  refused(413);
});

test("declared request over 20 MiB is refused before reading the body", async () => {
  const { request, refused } = fixture();
  const body = new ReadableStream({ start(controller) { controller.error(new Error("unreadable")); } });
  const headers = { "content-length": String(20 * 1024 * 1024 + 1) };
  expect((await request(paths.openai, { headers, body })).status).toBe(413);
  refused(413);
});

test("response over 50 MiB is cancelled and recorded as 502", async () => {
  const { request, upstream, calls } = fixture();
  const chunk = new Uint8Array(1024 * 1024);
  const cancel = mock(() => {});
  upstream.mockResolvedValueOnce(new Response(new ReadableStream({
    pull(controller) { controller.enqueue(chunk); },
    cancel,
  })));
  expect((await request()).status).toBe(502);
  expect(cancel).toHaveBeenCalled();
  expect(calls[0].status).toBe(502);
});

test("stop closes the server and invalidates the grant for queued requests", async () => {
  const { request, broker, stop, refused } = fixture();
  expect(broker.grant).toMatch(/^[a-f0-9]{64}$/);
  expect(broker.url).toBe(`http://127.0.0.1:${broker.port}`);
  broker.stop();
  expect(stop).toHaveBeenCalledTimes(1);
  expect((await request()).status).toBe(403);
  refused(403);
});

test("Workers AI reads nested usage and the model path, and rejects invalid model strings", async () => {
  const { request, calls, upstream } = fixture();
  upstream.mockResolvedValueOnce(Response.json({ result: { usage: { prompt_tokens: 9, completion_tokens: 4 } } }));
  await request(paths["cf-ai-run"] + "?stream=false", { body: "{}" });
  expect(calls[0]).toMatchObject({ model: "@cf/model", input_tokens: 9, output_tokens: 4 });
  for (const model of ["bad model", "m".repeat(129), "a\nb", ""]) {
    await request(paths["cf-ai-run"], { body: JSON.stringify({ model }) });
    expect(calls.at(-1)?.model).toBeNull();
  }
  await request(paths.openai, { body: JSON.stringify({ model: "a".repeat(128) }) });
  expect(calls.at(-1)?.model).toBe("a".repeat(128));
});

test("both injected Workers AI values are redacted everywhere in error and success bodies", async () => {
  const { request, upstream } = fixture();
  for (const status of [200, 400]) {
    const body = [keys.CF_API_TOKEN, keys.TEST_GATEWAY_KEY, keys.CF_API_TOKEN].join(",");
    upstream.mockResolvedValueOnce(new Response(body, { status }));
    const response = await request(paths["cf-ai-run"]);
    expect(response.status).toBe(status);
    expect(await response.text()).toBe("[REDACTED],[REDACTED],[REDACTED]");
  }
});

test("Gemini uses the Google alias only without its own key", async () => {
  for (const primary of [undefined, "preferred"]) {
    const { request, upstream } = fixture({ keyFor: name => name === "GOOGLE_API_KEY" ? "alternate" : primary });
    expect((await request(paths.gemini)).status).toBe(204);
    expect(new Headers(upstream.mock.calls[0][1].headers).get("x-goog-api-key")).toBe(primary ?? "alternate");
  }
});

for (const [provider, events, model] of [
  ["openai", [{ model: "early", usage: { prompt_tokens: 1 } }, { model: "gpt-a", usage: { prompt_tokens: 12, completion_tokens: 7 } }], "gpt-a"],
  ["openai", [{ type: "response.completed", response: { model: "gpt-b", usage: { input_tokens: 12, output_tokens: 7 } } }], "gpt-b"],
  ["gemini", [{ modelVersion: "gemini-3", usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7 } }], "gemini-3"],
  ["anthropic", [{ type: "message_start", message: { model: "claude-4", usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: "message_delta", usage: { output_tokens: 7 } }, { type: "message_stop" }], "claude-4"],
] as const) {
  test(`event stream preserves bytes and records the last usage for ${model}`, async () => {
    const { request, upstream, calls } = fixture();
    const body = [": ping", "data: bad", ...events.map(e => "data: " + JSON.stringify(e)),
      "data: {}", "data: [DONE]", ""].join("\r\n\r\n");
    upstream.mockResolvedValueOnce(new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
    expect(await (await request(paths[provider], { body: '{"model":"requested"}' })).text()).toBe(body);
    expect(calls[0]).toMatchObject({ model, input_tokens: 12, output_tokens: 7 });
  });
}

test("remote exit and close each revoke the grant before stdout drains", async () => {
  for (const event of ["exit", "close"]) {
    const { broker, request, stop } = fixture();
    const child = new EventEmitter();
    broker.revokeOnExit(child);
    child.emit(event);
    expect(stop).toHaveBeenCalledTimes(1);
    expect((await request()).status).toBe(403);
    child.emit("close");
    expect(stop).toHaveBeenCalledTimes(1);
  }
});

test("a pending Replay row cannot hold the provider response", async () => {
  const write = Promise.withResolvers<void>();
  const { request, broker } = fixture({ onCall: () => write.promise });
  try {
    expect(await Promise.race([request().then(r => r.status), Bun.sleep(300).then(() => 0)])).toBe(204);
  } finally { write.resolve(); }
  broker.stop();
  expect(await broker.drain()).toBe(0);
});

test("stop aborts every upstream and drain counts stuck handlers and rows within one deadline", async () => {
  const row = Promise.withResolvers<void>(), reply = Promise.withResolvers<Response>();
  const { request, broker, upstream } = fixture({ onCall: () => row.promise });
  const started = Promise.withResolvers<void>();
  upstream.mockImplementationOnce(async () => reply.promise);
  upstream.mockImplementationOnce(async () => { started.resolve(); return reply.promise; });
  const requests = [request(), request(), request("/other")];
  await started.promise;
  broker.stop();
  try {
    const signals = upstream.mock.calls.map(([, init]) => init.signal);
    expect(new Set(signals).size).toBe(2);
    expect(signals.every(s => s?.aborted)).toBe(true);
    const start = performance.now();
    expect(await broker.drain()).toBe(3);
    expect(performance.now() - start).toBeLessThan(10_500);
  } finally {
    row.resolve();
    reply.resolve(Response.json({}));
    await Promise.all(requests);
  }
}, 12_000);

test("drain includes calls still upstream at stop and waits for Replay writes", async () => {
  const writing = Promise.withResolvers<void>(), written = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>(), reply = Promise.withResolvers<Response>();
  const { broker, request, upstream } = fixture({ onCall: async () => { writing.resolve(); await written.promise; } });
  upstream.mockImplementationOnce(async () => { sent.resolve(); return reply.promise; });
  const pending = request();
  await sent.promise;
  broker.stop();
  let done = false;
  const drain = broker.drain().then(() => { done = true; });
  reply.resolve(Response.json({}));
  await writing.promise;
  await Bun.sleep(1);
  expect(done).toBe(false);
  written.resolve();
  await Promise.all([pending, drain]);
  expect(done).toBe(true);
});

for (const mode of ["exit", "throw", "limit", "result", "stage", "refresh", "checks", "parse", "noise", "stalled", "unsaved"]) {
  test(`coordinator handles remote ${mode} and preserves pending work`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "fleet-coordinator-"));
    try {
      const log = join(cwd, "coordinator.stderr");
      const r = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "offline.ts"), join(import.meta.dir, "broker-coordinator.ts"), mode], {
        cwd, stderr: Bun.file(log), timeout: 4000, env: { PATH: process.env.PATH, HOME: cwd, NODE_ENV: "test", CLAUDE_CONFIG_DIR: join(cwd, "profile"),
          XDG_CACHE_HOME: join(cwd, "cache"), LIFEOS_DISPATCH_ID: "test" },
      });
      const stderr = readFileSync(log, "utf8");
      expect(r.exitCode, stderr).toBe(0);
      const beforeBroker = ["stage", "refresh", "parse"].includes(mode);
      const success = ["exit", "checks", "stalled"].includes(mode);
      // even with the clock pushed past the drain deadline, the call's row is already written.
      if (mode === "stalled") expect(stderr).not.toContain("broker drain timed out");
      if (mode === "unsaved") expect(stderr).toContain("retaining");
      const lines = r.stdout.toString().trim().split("\n");
      if (mode === "checks") expect(JSON.parse(lines.at(-2)!)).toMatchObject({
        verdict: "success", checks_status: "partial",
        checks: [{ command: "fleet-check test", source: "fleet", partial: true, outcome: "pass", exit: 0 }],
      });
      expect(JSON.parse(lines.at(-1)!)).toEqual({
        code: success ? 0 : ["stage", "refresh"].includes(mode) ? 2 : 1,
        acknowledged: success || mode === "limit" || mode === "result",
        revokedBeforeCleanup: !beforeBroker && mode !== "unsaved" && mode !== "noise", saved: !beforeBroker, alias: !beforeBroker,
        ...(!beforeBroker ? { account: "coordinator" } : {}),
        ...(mode === "checks" ? { checkBudgetMs: 1_980_000, limits: { workers: 2, budget: 4 } } : {}),
        pending: success || mode === "noise" ? [] : [["run", false, "brief"]],
      });
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

function loopbackPermitted() {
  try {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    listener.stop();
    return true;
  } catch (error) {
    if ((error as Error & { code?: string }).code === "EPERM") return false;
    throw error;
  }
}

test.skipIf(!!process.env.FLEET_TEST_OFFLINE || !loopbackPermitted())("live loopback accepts a grant then stops accepting connections", async () => {
  const { request, broker, calls } = fixture({}, true);
  expect(broker.port).toBeGreaterThan(0);
  expect((await request()).status).toBe(204);
  broker.stop();
  const afterStop = await request().catch(() => null);
  expect(afterStop === null || afterStop.status === 403).toBe(true);
  expect(calls[0].status).toBe(204);
});

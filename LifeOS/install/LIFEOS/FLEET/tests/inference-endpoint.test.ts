import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBroker } from "../lib/broker";
import { claudeEnv, sandboxPrefix, startAgentBudget } from "../jobs/claude-play";
import {
  allowedModel, claudeReply, createInferenceHandler, inferenceCommand,
  inferenceEndpoint, postInference, startInferenceEndpoint, validGrant, validateRequest,
} from "../jobs/inference-endpoint";

const grant = "ab".repeat(32);
const url = "http://127.0.0.1:43210";
const input = { system: "Translate into English", user: "bonjour", model: "sonnet", timeoutMs: 5000 };
const success = { ok: true, text: "hello" } as const;
const request = (body = JSON.stringify(input), key: string | null = grant) =>
  new Request(url + "/claude", { method: "POST", headers: key === null ? {} : { "x-fleet-grant": key }, body });

test("grant must match exactly", () => {
  expect(validGrant(grant, grant)).toBe(true);
  for (const wrong of [null, "", "cd".repeat(32), grant.slice(1), grant.toUpperCase(), "é".repeat(64)]) {
    expect(validGrant(grant, wrong)).toBe(false);
  }
});

test("only Claude aliases and Claude IDs are accepted", () => {
  for (const model of ["haiku", "sonnet", "opus", "fable", "claude-sonnet-4-5-20250929", "claude-3.5", "claude-opus-4-6[1m]"]) {
    expect(allowedModel(model)).toBe(true);
  }
  for (const model of ["", "gpt-5", "sonnet ", "Opus", "claude-", "claude-\n", "claude-x --tools", "--model", null, 42]) {
    expect(allowedModel(model)).toBe(false);
  }
});

test("only the agent receives the explicitly supplied endpoint", () => {
  const inherited = { FLEET_INFER_URL: url, FLEET_INFER_GRANT: "0".repeat(64) };
  const inner = claudeEnv("/run", "", inherited);
  expect(inner.FLEET_INFER_URL).toBeUndefined();
  expect(inner.FLEET_INFER_GRANT).toBeUndefined();
  const agent = claudeEnv("/run", "", inherited, undefined, { url, grant });
  expect(inferenceEndpoint(agent)).toEqual({ url, grant });
});

test("request needs string prompts, an allowed model and a positive integer timeout", () => {
  expect(validateRequest(input)).toEqual(input);
  expect(validateRequest({ ...input, system: "", timeoutMs: undefined })?.timeoutMs).toBe(300_000);
  expect(validateRequest({ ...input, timeoutMs: 900_001 })?.timeoutMs).toBe(900_000);
  for (const body of [null, [], {}, { ...input, user: 1 }, { ...input, system: null }, { ...input, model: "other" }]) {
    expect(validateRequest(body)).toBeUndefined();
  }
  for (const timeoutMs of [null, -1, 0, 1.5, "1", NaN, Infinity]) {
    expect(validateRequest({ ...input, timeoutMs })).toBeUndefined();
  }
});

test("caller accepts only an exact IPv4 loopback URL and a 32-byte lowercase hex grant", () => {
  const env = { FLEET_INFER_URL: url, FLEET_INFER_GRANT: grant };
  expect(inferenceEndpoint(env)).toEqual({ url, grant });
  for (const candidate of [undefined, "", "http://localhost:1", "https://127.0.0.1:1", "http://127.0.0.1",
    "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.0.0.10:80", url + "/", url + "@google.com",
    url + "?x", url + "#x", url + "\n"]) {
    expect(inferenceEndpoint({ ...env, FLEET_INFER_URL: candidate })).toBeUndefined();
  }
  for (const candidate of [undefined, "", grant.slice(1), grant + "a", grant.toUpperCase(), "g".repeat(64), grant + "\n"]) {
    expect(inferenceEndpoint({ ...env, FLEET_INFER_GRANT: candidate })).toBeUndefined();
  }
});

test("handler rejects bad routes, grants, JSON and request fields before starting a call", async () => {
  let calls = 0;
  const handle = createInferenceHandler(grant, async () => { calls++; return success; }, new AbortController().signal);
  expect((await handle(new Request(url + "/other", { method: "POST" }))).status).toBe(404);
  expect((await handle(new Request(url + "/claude"))).status).toBe(405);
  expect((await handle(request(undefined, null))).status).toBe(401);
  expect((await handle(request(undefined, "0".repeat(64)))).status).toBe(401);
  expect((await handle(request("{"))).status).toBe(400);
  expect((await handle(request(JSON.stringify({ ...input, model: "other" })))).status).toBe(400);
  expect((await handle(request("{}"))).status).toBe(400);
  expect(calls).toBe(0);
});

test("2 MiB limit counts actual bytes even without a Content-Length header", async () => {
  let calls = 0;
  const handle = createInferenceHandler(grant, async () => { calls++; return success; }, new AbortController().signal);
  const start = JSON.stringify({ ...input, user: "é" });
  const body = start + " ".repeat(2 * 1024 * 1024 - Buffer.byteLength(start));
  expect((await handle(request(body))).status).toBe(200);
  expect((await handle(request(body + " "))).status).toBe(413);
  const oversized = request();
  oversized.headers.set("content-length", "2097153");
  expect((await handle(oversized)).status).toBe(413);
  expect(calls).toBe(1);
});

test("caller and handler exchange prompts and result in memory", async () => {
  let received: unknown;
  const handle = createInferenceHandler(grant, async body => { received = body; return success; }, new AbortController().signal);
  const reply = await postInference({ url, grant }, input, undefined, handle);
  expect(received).toEqual(input);
  expect(reply).toEqual(success);
});

test("caller reports failed inference, HTTP failures and invalid responses without retrying", async () => {
  const failure = { ok: false, error: "Claude returned an error" } as const;
  const handle = createInferenceHandler(grant, async () => failure, new AbortController().signal);
  expect(await postInference({ url, grant }, input, undefined, handle)).toEqual(failure);
  expect(await postInference({ url, grant: "0".repeat(64) }, input, undefined, handle))
    .toEqual({ ok: false, error: "Fleet inference failed (HTTP 401)" });
  let calls = 0;
  const bad = await postInference({ url, grant }, input, undefined, async request => {
    calls++;
    expect(request.redirect).toBe("error");
    return Response.json({ ok: true });
  });
  expect(bad).toEqual({ ok: false, error: "Invalid Fleet inference response" });
  expect(calls).toBe(1);
});

test("two calls run at a time and queued calls get a slot as each finishes", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let active = 0, peak = 0, calls = 0;
  const handle = createInferenceHandler(grant, async () => {
    peak = Math.max(peak, ++active);
    if (++calls === 2) started.resolve();
    await gate.promise;
    active--;
    return success;
  }, new AbortController().signal);
  const pending = Array.from({ length: 6 }, () => handle(request()));
  await started.promise;
  expect(calls).toBe(2);
  gate.resolve();
  for (const response of await Promise.all(pending)) expect(await response.json()).toEqual(success);
  expect(peak).toBe(2);
  expect(calls).toBe(6);
});

test("timeout aborts the runner and cannot become a successful response", async () => {
  const handle = createInferenceHandler(grant, async (_, signal) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return success;
  }, new AbortController().signal);
  const response = await handle(request(JSON.stringify({ ...input, timeoutMs: 10 })));
  expect(await response.json()).toEqual({ ok: false, error: "Timeout after 10ms" });
});

test("timed out calls retain their slots until the runner finishes", async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const handle = createInferenceHandler(grant, async () => {
    calls++;
    await gate.promise;
    return success;
  }, new AbortController().signal);
  const short = () => handle(request(JSON.stringify({ ...input, timeoutMs: 10 })));
  const first = short(), second = short(), third = handle(request());
  for (const response of await Promise.all([first, second])) {
    expect(await response.json()).toEqual({ ok: false, error: "Timeout after 10ms" });
  }
  expect(calls).toBe(2);
  gate.resolve();
  expect(await (await third).json()).toEqual(success);
  expect(calls).toBe(3);
});

test("shutdown cancels active calls and prevents queued calls from running", async () => {
  const shutdown = new AbortController();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const handle = createInferenceHandler(grant, async (_, signal) => {
    if (++calls === 2) started.resolve();
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return success;
  }, shutdown.signal);
  const pending = [handle(request()), handle(request()), handle(request())];
  await started.promise;
  shutdown.abort();
  for (const response of await Promise.all(pending)) expect(await response.json()).toMatchObject({ ok: false });
  expect(calls).toBe(2);
});

test("runner exceptions and malformed CLI responses do not echo private input", async () => {
  const handle = createInferenceHandler(grant, async () => { throw new Error(input.user); }, new AbortController().signal);
  expect(await (await handle(request())).json()).toEqual({ ok: false, error: "Inference failed" });
  expect(claudeReply('{"result":"hello","is_error":false}', 0)).toEqual(success);
  for (const raw of ["{}", input.user, '{"result":1}', JSON.stringify({ is_error: true, result: input.user })]) {
    const reply = claudeReply(raw, 0);
    expect(reply.ok).toBe(false);
    expect(JSON.stringify(reply)).not.toContain(input.user);
  }
  expect(claudeReply('{"result":"hello"}', 1).ok).toBe(false);
});

test("inner command changes only bwrap's cwd and disables tools and persistence", () => {
  const prefix = ["bwrap", "--unshare-pid", "--die-with-parent", "--chdir", "/run/work"];
  const args = inferenceCommand(prefix, "/run/tmp/call", input.model, "/run/tmp/system");
  expect(args.slice(0, 5)).toEqual([...prefix.slice(0, -1), "/run/tmp/call"]);
  expect(prefix.at(-1)).toBe("/run/work");
  expect(args.slice(5, 15)).toEqual(["claude", "-p", "--model", "sonnet", "--output-format", "json",
    "--tools", "", "--system-prompt-file", "/run/tmp/system"]);
  expect(args).toContain("--no-session-persistence");
  expect(() => inferenceCommand([], "/run/tmp/call", input.model, "/run/tmp/system")).toThrow();
});

test("brokered Claude receives the coordinator Cloudflare account only", () => {
  const inherited = { CF_ACCOUNT_ID: "other" };
  expect(claudeEnv("/run", "", inherited).CF_ACCOUNT_ID).toBeUndefined();
  const env = claudeEnv("/run", "", inherited, { port: 25432, cfAccount: "coordinator" }, { url, grant });
  expect(env.CF_ACCOUNT_ID).toBe("coordinator");
  expect(env.FLEET_BROKER_URL).toBe(url);
});

test("the supervisor publishes a private, non-renewable deadline and the relay enforces it", async () => {
  const run = mkdtempSync(join(tmpdir(), "fleet-budget-"));
  const serve = spyOn(Bun, "serve").mockReturnValue({ port: 43210, stop() {} } as unknown as Bun.Server<unknown>);
  const send = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));
  const now = Date.now(), clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    mkdirSync(join(run, "broker"));
    const spec = { unit: true, agentMs: 5000, broker: { port: 25432 } };
    const deadline = startAgentBudget(run, spec);
    const file = join(run, "broker", "deadline");
    expect(deadline).toBe(now + spec.agentMs);
    expect(readFileSync(file, "utf8")).toBe(String(deadline));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const endpoint = startInferenceEndpoint([], {}, { run, port: spec.broker.port, deadline });
    const handle = serve.mock.calls.at(-1)![0].fetch as unknown as (req: Request, server: { timeout(): void }) => Promise<Response>;
    const call = () => handle(new Request(endpoint.url + "/openai/v1/responses", {
      method: "POST", headers: { "x-fleet-grant": endpoint.grant },
    }), { timeout() {} });
    writeFileSync(join(run, "broker", "grant"), grant, { mode: 0o600 });
    expect((await call()).status).toBe(503);
    writeFileSync(join(run, "broker", "grant"), grant + "\n25433");
    expect((await call()).status).toBe(200);
    clock.mockReturnValue(now + spec.agentMs);
    expect(() => startAgentBudget(run, spec)).toThrow();
    expect((await call()).status).toBe(403);
    expect(send).toHaveBeenCalledTimes(1);
    endpoint.stop();
  } finally {
    clock.mockRestore();
    send.mockRestore();
    serve.mockRestore();
    rmSync(run, { recursive: true, force: true });
  }
});

test("one agent survives a broker gap and rotation without inheriting either Mac grant", async () => {
  const run = mkdtempSync(join(tmpdir(), "fleet-endpoint-")), file = join(run, "broker", "grant");
  const serve = spyOn(Bun, "serve").mockReturnValue({ port: 43210, stop() {} } as unknown as Bun.Server<unknown>);
  let forward: ((req: Request) => Promise<Response>) | undefined;
  const send = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    if (!forward) throw new Error("forward disconnected");
    return forward(new Request(input, init));
  }) as typeof fetch);
  const open = () => {
    const broker = startBroker({ run: "run", providers: ["gemini"], expiresAt: Date.now() + 60_000,
      keyFor: () => "offline", onCall() {}, fetchImpl: (async (url, init) =>
        Response.json({ url, body: await new Response(init?.body).text() })) as typeof fetch });
    forward = serve.mock.calls.at(-1)![0].fetch as typeof forward;
    return broker;
  };
  try {
    const first = open();
    mkdirSync(join(run, "broker"));
    writeFileSync(file, first.grant, { mode: 0o600 });
    const prefix = sandboxPrefix({ os: "linux", run, work: join(run, "work"), realHome: run, audit: true });
    expect(prefix.slice(prefix.lastIndexOf("--tmpfs"), prefix.lastIndexOf("--tmpfs") + 2)).toEqual(["--tmpfs", join(run, "broker")]);
    const spec = { port: 25432, cfAccount: "account" };
    const endpoint = startInferenceEndpoint([], {}, { port: spec.port, run });
    const handle = serve.mock.calls.at(-1)![0].fetch as unknown as (req: Request, server: { timeout(): void }) => Promise<Response>;
    const env = claudeEnv(run, "", {}, spec, endpoint);
    expect(env.FLEET_BROKER_URL).toBe(endpoint.url);
    expect(env.FLEET_BROKER_GRANT === endpoint.grant).toBe(true);
    expect(JSON.stringify(env).includes(first.grant)).toBe(false);
    const call = (key = env.FLEET_BROKER_GRANT!) => handle(new Request(env.FLEET_BROKER_URL + "/gemini/v1beta/models/test?alt=json",
      { method: "POST", headers: { "x-fleet-grant": key }, body: "prompt" }), { timeout() {} });
    expect((await call(first.grant)).status).toBe(401);
    expect((await call()).status).toBe(200);
    first.stop();
    forward = undefined;
    const gap = await call();
    expect(gap.status).toBe(503);
    expect(await gap.json()).toMatchObject({ ok: false });
    const second = open();
    expect((await call()).status).toBe(401);
    unlinkSync(file);
    expect((await call()).status).toBe(503);
    // The original port could still accept connections on the abandoned SSH session.
    writeFileSync(file, second.grant + "\n25433", { mode: 0o600 });
    const resumed = await call();
    expect(resumed.status).toBe(200);
    expect(String(send.mock.calls.at(-1)![0])).toStartWith("http://127.0.0.1:25433/");
    expect(await resumed.json()).toEqual({ url: "https://generativelanguage.googleapis.com/v1beta/models/test?alt=json", body: "prompt" });
    for (const invalid of ["", "80", "65536", "25433/other", "25433\n"]) {
      writeFileSync(file, second.grant + "\n" + invalid);
      const attempts = send.mock.calls.length;
      expect((await call()).status).toBe(503);
      expect(send.mock.calls.length).toBe(attempts);
    }
    second.stop();
    endpoint.stop();
  } finally {
    send.mockRestore();
    serve.mockRestore();
    rmSync(run, { recursive: true, force: true });
  }
});

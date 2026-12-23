import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type InferenceEndpoint = { url: string; grant: string };
type InferenceRequest = { system: string; user: string; model: string; timeoutMs: number };
type Reply = { ok: true; text: string } | { ok: false; error: string };
type Runner = (input: InferenceRequest, signal: AbortSignal) => Promise<Reply>;

const MAX_BODY = 2 * 1024 * 1024;
const MAX_TIMEOUT = 900_000;
const grantPattern = /^[0-9a-f]{64}$/;
const failure = (error: string): Reply => ({ ok: false, error });

export function inferenceEndpoint(env: NodeJS.ProcessEnv): InferenceEndpoint | undefined {
  const { FLEET_INFER_URL: url, FLEET_INFER_GRANT: grant } = env;
  if (!url || !grant || !grantPattern.test(grant)) return;
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url)?.[1];
  if (port && Number(port) <= 65535) return { url, grant };
}

export async function postInference(endpoint: InferenceEndpoint, input: InferenceRequest, signal?: AbortSignal,
  send: (request: Request) => Promise<Response> = fetch): Promise<Reply> {
  if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0) return failure("Invalid inference timeout");
  const timeoutMs = Math.min(input.timeoutMs, MAX_TIMEOUT);
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    const response = await send(new Request(`${endpoint.url}/claude`, {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json", "x-fleet-grant": endpoint.grant },
      body: JSON.stringify(input),
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    }));
    if (!response.ok) return failure(`Fleet inference failed (HTTP ${response.status})`);
    const reply = await response.json() as Reply;
    if (reply?.ok === true && typeof reply.text === "string") return { ok: true, text: reply.text };
    if (reply?.ok === false && typeof reply.error === "string") return failure(reply.error);
    return failure("Invalid Fleet inference response");
  } catch {
    if (signal?.aborted) return failure("aborted");
    if (deadline.aborted) return failure(`Timeout after ${timeoutMs}ms`);
    return failure("Fleet inference request failed");
  }
}

export function validGrant(expected: string, actual: string | null): boolean {
  return actual !== null && grantPattern.test(actual) && grantPattern.test(expected)
    && timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

export function allowedModel(model: unknown): model is string {
  return typeof model === "string" && /^(?:haiku|sonnet|opus|fable|claude-[a-zA-Z0-9][a-zA-Z0-9._:-]*(?:\[1m\])?)$/.test(model);
}

export function validateRequest(body: unknown): InferenceRequest | undefined {
  if (!body || typeof body !== "object") return;
  const { system, user, model, timeoutMs = 300_000 } = body as Record<string, unknown>;
  if (typeof system !== "string" || typeof user !== "string" || !allowedModel(model)) return;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0) return;
  return { system, user, model, timeoutMs: Math.min(timeoutMs, MAX_TIMEOUT) };
}

export function createInferenceHandler(grant: string, run: Runner, shutdown: AbortSignal) {
  let active = 0;
  const waiting: Array<() => void> = [];
  function release() {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }

  return async (request: Request): Promise<Response> => {
    const reject = (status: number, error: string) => Response.json(failure(error), { status });
    if (new URL(request.url).pathname !== "/claude") return reject(404, "Not found");
    if (request.method !== "POST") return reject(405, "Method not allowed");
    if (!validGrant(grant, request.headers.get("x-fleet-grant"))) return reject(401, "Unauthorized");
    if (Number(request.headers.get("content-length")) > MAX_BODY) return reject(413, "Request too large");
    let input: InferenceRequest | undefined;
    try {
      const body = await request.arrayBuffer();
      if (body.byteLength > MAX_BODY) return reject(413, "Request too large");
      input = validateRequest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
    } catch { return reject(400, "Invalid JSON"); }
    if (!input) return reject(400, "Invalid inference request");

    if (active < 2) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    if (shutdown.aborted || request.signal.aborted) {
      release();
      return reject(503, "Inference cancelled");
    }
    const deadline = new AbortController();
    const signal = AbortSignal.any([shutdown, request.signal, deadline.signal]);
    const { timeoutMs } = input;
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const cancelled = Promise.withResolvers<Reply>();
    const cancel = () => cancelled.resolve(failure(deadline.signal.aborted ? `Timeout after ${timeoutMs}ms` : "Inference cancelled"));
    signal.addEventListener("abort", cancel, { once: true });
    // A timeout can answer immediately, but the slot belongs to the child until it exits.
    const execute = async (body: InferenceRequest) => {
      try { return await run(body, signal); }
      catch { return failure("Inference failed"); }
      finally {
        signal.removeEventListener("abort", cancel);
        clearTimeout(timer);
        release();
      }
    };
    return Response.json(await Promise.race([execute(input), cancelled.promise]));
  };
}

export function claudeReply(stdout: string, code: number): Reply {
  try {
    const envelope = JSON.parse(stdout);
    if (envelope?.is_error) return failure("Claude returned an error");
    if (envelope?.stop_reason === "refusal") return failure("Claude refused the request");
    if (code === 0 && typeof envelope?.result === "string") return { ok: true, text: envelope.result };
  } catch { /* Never echo CLI output on failure. */ }
  return failure("Claude inference failed");
}

export function inferenceCommand(prefix: string[], cwd: string, model: string, file: string): string[] {
  // bwrap overrides the spawn cwd with the agent's worktree.
  if (prefix[0] !== "bwrap" || prefix.at(-2) !== "--chdir") throw new Error("Expected Fleet Linux sandbox");
  return [...prefix.slice(0, -1), cwd, "claude", "-p", "--model", model, "--output-format", "json",
    "--tools", "", "--system-prompt-file", file, "--no-session-persistence", "--safe-mode", "--strict-mcp-config"];
}

function claudeRunner(prefix: string[], env: Record<string, string>): Runner {
  return async ({ system, user, model }, signal) => {
    const tmp = env.TMPDIR!;
    const file = join(tmp, `system-${randomBytes(16).toString("hex")}`);
    const cwd = mkdtempSync(join(tmp, "inference-"));
    try {
      writeFileSync(file, system, { flag: "wx", mode: 0o600 });
      const child = Bun.spawn(inferenceCommand(prefix, cwd, model, file), {
        cwd, env, stdin: new Blob([user]), stdout: "pipe", stderr: "ignore",
      });
      const kill = () => child.kill("SIGKILL");
      signal.addEventListener("abort", kill, { once: true });
      try {
        const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
        return claudeReply(stdout, code);
      } catch {
        kill();
        await child.exited;
        return failure("Claude inference failed");
      } finally {
        signal.removeEventListener("abort", kill);
      }
    } finally {
      rmSync(file, { force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

type BrokerTarget = { run: string; port: number; deadline?: number };
const MAX_BROKER_BODY = 20 * 1024 * 1024;

// The agent's environment is fixed for its lifetime. Only the supervisor follows grant rotations.
async function relayBroker(request: Request, grant: string, target: BrokerTarget, shutdown: AbortSignal, timeoutMs = 60_000) {
  const reject = (status: number, error: string) => Response.json(failure(error), { status });
  const { pathname, search } = new URL(request.url);
  const mcp = pathname.startsWith("/mcp/");
  if (request.method !== "POST" && !(mcp && ["GET", "DELETE"].includes(request.method))) return reject(405, "Method not allowed");
  if (!validGrant(grant, request.headers.get("x-fleet-grant"))) return reject(401, "Unauthorized");
  const { run, deadline } = target;
  try {
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BROKER_BODY) return reject(413, "Request too large");
    if (deadline !== undefined && Date.now() >= deadline) return reject(403, "Fleet broker expired");
    // One rename publishes both values. Never send a rotated grant down the old tunnel.
    const route = /^([0-9a-f]{64})(?:\n([1-9]\d{3,4}))?$/.exec(readFileSync(join(run, "broker", "grant"), "utf8"));
    if (!route || (deadline !== undefined && !route[2])) return reject(503, "Fleet broker unavailable");
    const current = route[1]!, port = route[2] ? Number(route[2]) : target.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return reject(503, "Fleet broker unavailable");
    const headers = new Headers(request.headers);
    for (const name of ["host", "connection", "content-length", "transfer-encoding"]) headers.delete(name);
    headers.set("x-fleet-grant", current);
    // A dead forward may still accept TCP. Bound the wait and never replay a billable POST.
    const signal = AbortSignal.any([shutdown, request.signal, AbortSignal.timeout(timeoutMs)]);
    return await fetch(`http://127.0.0.1:${port}${pathname}${search}`, {
      method: request.method, headers, body: request.method === "POST" ? body : undefined, redirect: "error", signal,
      // Bun's fetch gives up after five silent minutes by itself; the signal above is the limit here.
      ...{ timeout: false },
    });
  } catch {
    return reject(503, "Fleet broker unavailable");
  }
}

/** Codex gets a stable local grant. Only this relay sees the rotating SSH forward and Mac grant. */
export function startBrokerRelay(broker: BrokerTarget, path: string, timeoutMs = 300_000) {
  const grant = randomBytes(32).toString("hex");
  const shutdown = new AbortController();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, development: false, maxRequestBodySize: MAX_BROKER_BODY,
    fetch(request, server) {
      if (new URL(request.url).pathname !== path) return new Response(null, { status: 404 });
      // Buffered Responses calls may take several minutes before the first byte arrives.
      server.timeout(request, 0);
      return relayBroker(request, grant, broker, shutdown.signal, timeoutMs);
    },
    error: () => new Response(null, { status: 502 }),
  });
  return {
    url: `http://127.0.0.1:${server.port}`, grant,
    stop() { shutdown.abort(); void server.stop(true); },
  };
}

export function startInferenceEndpoint(prefix: string[], env: Record<string, string>, broker?: BrokerTarget) {
  const grant = randomBytes(32).toString("hex");
  const shutdown = new AbortController();
  const handle = createInferenceHandler(grant, claudeRunner(prefix, env), shutdown.signal);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, development: false, maxRequestBodySize: broker ? MAX_BROKER_BODY : MAX_BODY,
    fetch(request, server) {
      if (broker && new URL(request.url).pathname !== "/claude") {
        server.timeout(request, 65);
        return relayBroker(request, grant, broker, shutdown.signal);
      }
      server.timeout(request, 0);
      return handle(request);
    },
    error: () => Response.json(failure("Inference failed"), { status: 500 }),
  });
  return {
    url: `http://127.0.0.1:${server.port}`, grant,
    stop() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      void server.stop(true);
    },
  };
}

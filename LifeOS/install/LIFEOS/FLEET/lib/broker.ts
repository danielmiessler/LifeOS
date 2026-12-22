import type { EventEmitter } from "node:events";
import { VENDOR_IDS, vendorKeyName, vendorOrigin, vendorResponsesPath, type VendorId } from "../jobs/codex-vendor";

export type ProviderId = "cf-gateway" | "gemini" | "cf-ai-run" | "openai" | "anthropic" | VendorId;

export type BrokerCall = {
  run: string;
  provider: ProviderId | "mcp" | "unknown";
  model: string | null;
  status: number;
  duration_ms: number;
  input_tokens: number | null;
  output_tokens: number | null;
  refused?: string;
};

export type BrokerOpts = {
  run: string;
  providers: ProviderId[];
  mcpServers?: { name: string; url: string; key: string }[];
  expiresAt: number | (() => Promise<number>);
  keyFor: (name: string) => string | undefined;
  onAttempt?: () => void;
  onCall: (c: BrokerCall, attempted: boolean) => void | Promise<void>;
  fetchImpl?: typeof fetch;
  cfAccount?: string;
  /** Coordinator key name for cf-gateway and optional cf-ai-run gateway authorization. */
  cfGatewayKey?: string;
  /** A Mac-held Codex run's login, fresh and without its refresh token (lib/codex-refresh.ts), for POST /codex-login. */
  codexLogin?: (ask: { observed: string | null; force: boolean }) => Promise<{ ok: true; auth: string } | { ok: false; why: string }>;
};

const requestLimit = 20 * 1024 * 1024;
const responseLimit = 50 * 1024 * 1024;
const mcpLimit = 1024 * 1024;

const vendorRoute = (id: VendorId) => ({
  origin: vendorOrigin(id),
  path: new RegExp(`^${vendorResponsesPath(id)}$`),
  key: vendorKeyName(id),
  header: "authorization",
});

const routes = {
  morph: vendorRoute("morph"),
  subq: vendorRoute("subq"),
  "cf-gateway": {
    origin: "https://gateway.ai.cloudflare.com",
    path: /^\/v1\/([^/]+)\/[A-Za-z0-9_-]+\//,
    key: undefined,
    header: "cf-aig-authorization",
  },
  gemini: {
    origin: "https://generativelanguage.googleapis.com",
    path: /^\/v1beta\/models\/[A-Za-z0-9.:_-]+$/,
    key: "GEMINI_API_KEY",
    header: "x-goog-api-key",
  },
  "cf-ai-run": {
    origin: "https://api.cloudflare.com",
    path: /^\/client\/v4\/accounts\/([^/]+)\/ai\/run(?:\/(.*))?$/,
    key: "CF_API_TOKEN",
    header: "authorization",
  },
  openai: {
    origin: "https://api.openai.com",
    path: /^\/v1\/responses$/,
    key: "OPENAI_API_KEY_OPTIN",
    header: "authorization",
  },
  anthropic: {
    origin: "https://api.anthropic.com",
    path: /^\/v1\/messages$/,
    key: "ANTHROPIC_API_KEY_LIFEOS",
    header: "x-api-key",
  },
} satisfies Record<ProviderId, { origin: string; path: RegExp; key: string | undefined; header: string }>;

const dropHeaders = [
  "authorization", "x-api-key", "x-goog-api-key", "cf-aig-authorization", "x-fleet-grant",
  "host", "cookie", "content-length", "connection", "keep-alive", "proxy-connection",
  "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
];

function cleanHeaders(incoming: Headers) {
  const headers = new Headers(incoming);
  for (const name of dropHeaders) headers.delete(name);
  for (const name of incoming.get("connection")?.split(",") ?? []) {
    if (name.trim()) headers.delete(name.trim());
  }
  return headers;
}

async function readBody(message: Request | Response, limit: number): Promise<ArrayBuffer | null> {
  if (!message.body) return new ArrayBuffer(0);
  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return Bun.concatArrayBuffers(chunks);
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

function parseJson(bytes: ArrayBuffer) {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function recordUsage(call: BrokerCall, data: ReturnType<typeof parseJson>) {
  const usage = data?.usage ?? data?.result?.usage;
  const meta = data?.usageMetadata;
  call.input_tokens = tokenCount(usage?.input_tokens ?? usage?.prompt_tokens ?? meta?.promptTokenCount) ?? call.input_tokens;
  call.output_tokens = tokenCount(usage?.output_tokens ?? usage?.completion_tokens ?? meta?.candidatesTokenCount) ?? call.output_tokens;
}

function recordStream(call: BrokerCall, bytes: ArrayBuffer, recordModel: (model: unknown) => void) {
  for (const line of new TextDecoder().decode(bytes).split(/\r\n?|\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let event;
    try { event = JSON.parse(payload); } catch { continue; }
    // Anthropic splits the model and input count from the final output count.
    const data = event?.type === "message_start" ? event.message : event?.response ?? event;
    recordModel(data?.model ?? data?.modelVersion);
    recordUsage(call, data);
  }
}

function redact(bytes: ArrayBuffer, keys: string[]): ArrayBuffer | Buffer {
  const raw = Buffer.from(bytes);
  if (!keys.some(key => raw.includes(key))) return bytes;
  // Latin-1 maps each byte one-to-one, including non-UTF-8 content around the echo.
  let body = raw.toString("latin1");
  for (const key of keys.sort((a, b) => b.length - a.length)) {
    body = body.replaceAll(Buffer.from(key).toString("latin1"), "[REDACTED]");
  }
  return Buffer.from(body, "latin1");
}

// MCP event streams can stay open after a reply. Redact complete lines so a split echo cannot leak.
function mcpEvents(body: ReadableStream<Uint8Array>, key: string) {
  let pending = "", bytes = 0;
  const decoder = new TextDecoder(), encoder = new TextEncoder();
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > mcpLimit) throw new Error("MCP response too large");
      pending += decoder.decode(chunk, { stream: true });
      const end = pending.lastIndexOf("\n") + 1;
      if (end) {
        controller.enqueue(encoder.encode(pending.slice(0, end).replaceAll(key, "[REDACTED]")));
        pending = pending.slice(end);
      }
    },
    flush(controller) {
      if (pending) controller.enqueue(encoder.encode((pending + decoder.decode()).replaceAll(key, "[REDACTED]")));
    },
  }));
}

export function startBroker(o: BrokerOpts) {
  const grant = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const expected = Buffer.from(grant);
  const allowed = new Set(o.providers);
  const mcpRoutes = new Map(o.mcpServers?.map(s => [`/mcp/${s.name}`, s]));
  const { expiresAt, cfAccount } = o;
  let deadline = typeof expiresAt === "number" ? expiresAt : undefined;
  let reading: Promise<number> | undefined;
  const pending = new Set<Promise<unknown>>();
  const upstreams = new Set<AbortController>();
  const send = o.fetchImpl ?? fetch;
  let stoppedAt: number | undefined;

  function track<T>(task: Promise<T>) {
    pending.add(task);
    return task.finally(() => pending.delete(task));
  }

  function inactive() {
    return stoppedAt !== undefined || deadline === undefined || !(Date.now() < deadline);
  }

  /** The grant and the deadline, as every route checks them: a refusal's status and reason, or null to go on. */
  async function admit(req: Request, mcp = false): Promise<[number, string] | null> {
    const supplied = Buffer.from(req.headers.get("x-fleet-grant") ?? "");
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return [401, "invalid grant"];
    // A never-submitted unit has no deadline yet. The first authenticated request
    // reads the supervisor's fixed deadline, even if this is a new coordinator.
    if (stoppedAt === undefined && deadline === undefined && typeof expiresAt === "function") {
      try {
        reading ??= expiresAt().finally(() => { reading = undefined; });
        deadline = await reading;
      } catch { return [503, "agent deadline unavailable"]; }
    }
    if (inactive()) return [403, "inactive grant"];
    if (req.method !== "POST" && !(mcp && ["GET", "DELETE"].includes(req.method))) return [405, "method"];
    return null;
  }

  /** POST /codex-login: the run's supervisor asks for its Codex login before its copy runs out. No provider call, no row. */
  async function codexLogin(req: Request): Promise<Response> {
    try {
      const refused = await admit(req);
      if (refused) return new Response(null, { status: refused[0] });
      if (!o.codexLogin) return new Response(null, { status: 404 });
      const body = await readBody(req, 4096);
      const ask = body ? parseJson(body) : null;
      const observed = typeof ask?.observed === "string" && /^[0-9a-f]{64}$/.test(ask.observed) ? ask.observed : null;
      const got = await o.codexLogin({ observed, force: ask?.force === true });
      return got.ok ? Response.json({ auth: got.auth }) : Response.json({ error: got.why }, { status: 503 });
    } catch {
      return new Response(null, { status: 502 });
    }
  }

  async function handle(req: Request): Promise<Response> {
    const started = performance.now();
    const url = new URL(req.url);
    const segment = url.pathname.split("/", 2)[1] ?? "";
    const provider = Object.hasOwn(routes, segment) ? segment as ProviderId : "unknown";
    const mcp = !url.search ? mcpRoutes.get(url.pathname) : undefined;
    const call: BrokerCall = {
      run: o.run, provider: mcp ? "mcp" : provider, model: null, status: 502, duration_ms: 0,
      input_tokens: null, output_tokens: null,
    };

    function refuse(status: number, reason: string) {
      call.status = status;
      call.refused = reason;
      return new Response(mcp ? "MCP request failed" : null, { status });
    }

    const controller = new AbortController();
    let attempted = false;
    try {
      const refused = await admit(req, !!mcp);
      if (refused) return refuse(...refused);
      const path = url.pathname.slice(provider.length + 1);
      let target: string, keyName: string, header: string, pathModel: string | undefined;
      if (mcp) {
        target = mcp.url;
        keyName = mcp.key;
        header = "authorization";
      } else {
        if (provider === "unknown") return refuse(403, "unknown provider");
        if (!allowed.has(provider)) return refuse(403, "provider");
        const route = routes[provider];
        const match = route.path.exec(path);
        if (!match || (match[1] !== undefined && match[1] !== cfAccount)) return refuse(403, "path");
        target = route.origin + path + url.search;
        const name = route.key ?? o.cfGatewayKey;
        if (!name) return refuse(503, "gateway key not configured");
        keyName = name;
        header = route.header;
        pathModel = match[2];
      }

      if (Number(req.headers.get("content-length")) > requestLimit) return refuse(413, "request too large");
      const body = await readBody(req, requestLimit);
      if (!body) return refuse(413, "request too large");
      // The grant may expire while the caller uploads a body.
      if (inactive()) return refuse(403, "inactive grant");

      const key = o.keyFor(keyName)?.trim() || (provider === "gemini" ? o.keyFor("GOOGLE_API_KEY")?.trim() : undefined);
      if (!key) return refuse(503, mcp ? "MCP key unavailable" : `no key: ${keyName}`);
      const gatewayKey = provider === "cf-ai-run" && o.cfGatewayKey ? o.keyFor(o.cfGatewayKey)?.trim() : undefined;
      const headers = cleanHeaders(req.headers);
      headers.set(header, header.endsWith("authorization") ? `Bearer ${key}` : key);
      if (gatewayKey) headers.set("cf-aig-authorization", `Bearer ${gatewayKey}`);

      function recordModel(model: unknown) {
        if (typeof model === "string" && /^[A-Za-z0-9@._:/-]{1,128}$/.test(model) && ![grant, key, gatewayKey].some(s => s && model.includes(s))) {
          call.model = model;
        }
      }
      if (!mcp) recordModel(provider === "gemini"
        ? path.slice("/v1beta/models/".length).split(":", 1)[0]
        : parseJson(body)?.model ?? (provider === "cf-ai-run" ? pathModel : undefined));

      if (o.onAttempt) {
        try { o.onAttempt(); } catch { return refuse(503, "attempt checkpoint failed"); }
        attempted = true;
        // The durable write itself can take us past the agent deadline.
        if (inactive()) return refuse(403, "inactive grant");
      }
      upstreams.add(controller);
      const upstream = await send(target, {
        method: req.method, headers, body: req.method === "POST" ? body : undefined, redirect: "manual",
        signal: mcp ? AbortSignal.any([controller.signal, req.signal, AbortSignal.timeout(30_000)])
          : AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, Math.ceil(deadline! - Date.now())))]),
        // Bun's fetch gives up after five silent minutes by itself; the grant's deadline above is the limit here.
        ...{ timeout: false },
      });
      if (mcp) {
        if (!upstream.ok) {
          void upstream.body?.cancel();
          return refuse(upstream.status >= 400 ? upstream.status : 502, "MCP upstream failed");
        }
        const responseHeaders = new Headers();
        for (const name of ["content-type", "mcp-session-id", "mcp-protocol-version"]) {
          const value = upstream.headers.get(name);
          if (value && !value.includes(key)) responseHeaders.set(name, value);
        }
        const init = { status: upstream.status, headers: responseHeaders };
        if (upstream.body && responseHeaders.get("content-type")?.startsWith("text/event-stream")) {
          call.status = upstream.status;
          return new Response(mcpEvents(upstream.body, key), init);
        }
        const bytes = await readBody(upstream, mcpLimit);
        if (!bytes) return refuse(502, "MCP response too large");
        if (!bytes.byteLength && req.method === "POST" && parseJson(body)?.id != null) return refuse(502, "missing MCP reply");
        call.status = upstream.status;
        return new Response(bytes.byteLength ? redact(bytes, [key]) : null, init);
      }
      const bytes = await readBody(upstream, responseLimit);
      if (!bytes) return refuse(502, "response too large");
      const rawType = upstream.headers.get("content-type");
      const type = rawType?.includes(key) || (gatewayKey && rawType?.includes(gatewayKey)) ? null : rawType;
      if (type?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream") recordStream(call, bytes, recordModel);
      else recordUsage(call, parseJson(bytes));
      const response = new Response(bytes.byteLength ? redact(bytes, gatewayKey ? [key, gatewayKey] : [key]) : null, {
        status: upstream.status,
        headers: type ? { "content-type": type } : undefined,
      });
      call.status = response.status;
      return response;
    } catch {
      return mcp ? refuse(502, "MCP request failed") : new Response(null, { status: 502 });
    } finally {
      upstreams.delete(controller);
      call.duration_ms = Math.round(performance.now() - started);
      void track(Promise.resolve().then(() => o.onCall(call, attempted)))
        .catch(error => console.error("Fleet broker row write failed", error));
    }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    development: false,
    // Enforce the cap in handle so oversized requests also produce a call row.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch(req, server) {
      // Buffered Responses streams can outlast Bun's idle timeout.
      if (VENDOR_IDS.some(id => allowed.has(id))) server?.timeout(req, 0);
      else if (mcpRoutes.has(new URL(req.url).pathname)) server?.timeout(req, 35);
      return track(new URL(req.url).pathname === "/codex-login" ? codexLogin(req) : handle(req));
    },
    error: () => new Response(null, { status: 500 }),
  });
  function stop() {
    if (stoppedAt !== undefined) return;
    stoppedAt = performance.now();
    for (const controller of upstreams) controller.abort();
    void server.stop(true);
  }
  const port = server.port!;
  return {
    port, grant, url: `http://127.0.0.1:${port}`,
    stop,
    revokeOnExit(child: EventEmitter) {
      child.once("exit", stop);
      child.once("close", stop);
      child.once("error", stop);
    },
    async drain(): Promise<number> {
      const remaining = stoppedAt === undefined ? 10_000 : stoppedAt + 10_000 - performance.now();
      if (!pending.size || remaining <= 0) return pending.size;
      const deadline = Promise.withResolvers<void>();
      const timer = setTimeout(deadline.resolve, remaining);
      try {
        while (pending.size) {
          // Handlers can register a write after the first snapshot.
          const settled = await Promise.race([Promise.allSettled(pending), deadline.promise]);
          if (!settled) break;
        }
        return pending.size;
      } finally { clearTimeout(timer); }
    },
  };
}

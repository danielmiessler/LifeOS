/**
 * One Codex login, many runs (lib/codex-refresh.ts, decided 2026-12-16): a run is lent the login without its refresh
 * token, only the Mac spends it, once per rotation however many runs ask, and a crash between spending it and storing
 * the result never spends it again. The token endpoint is a fake on this machine (FLEET_CODEX_TOKEN_URL, honoured only
 * in a test run); nothing reaches OpenAI. Two coordinators are two real processes on the real kernel lock. Every value
 * here is fake.
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
/** A fake JWT: an `exp` `inMs` from now, for `account`, tagged so two tokens never collide. */
const jwt = (inMs: number, account = "acct-1", tag = "") => `${b64({ alg: "none" })}.${b64({ exp: Math.floor((Date.now() + inMs) / 1000), tag, "https://api.openai.com/auth": { chatgpt_account_id: account } })}.fakesig`;
const login = (access: string, refresh: string, account = "acct-1") => JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: access, access_token: access, refresh_token: refresh, account_id: account }, last_refresh: "2026-12-16T00:00:00Z" });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const HOUR = 3600_000, MIN = 60_000;

if (process.argv[2] === "--refresh-fixture") {
  // One coordinator process: argv mode, then the observed access token's hash. Prints the outcome as one JSON line.
  const [, , , mode, observed] = process.argv;
  const R = await import("../lib/codex-refresh");
  const exchange: import("../lib/codex-refresh").Exchange | undefined = mode === "crash"
    ? async (rt) => { const got = await R.exchangeRefreshToken(rt); process.kill(process.pid, "SIGKILL"); return got; }
    : undefined;
  const got = await R.codexAccess("c1", { force: true, observed, exchange });
  console.log(JSON.stringify(got.ok ? { ok: true, access: JSON.parse(got.auth).tokens.access_token, refresh: JSON.parse(got.auth).tokens.refresh_token, rotated: got.rotated } : got));
  process.exit(0);
} else {
  const root = mkdtempSync(join(tmpdir(), "fleet-codex-refresh-")), store = join(root, "codex-accounts");
  // The fake issuer: counts every refresh token spent, answers slowly enough that concurrent askers overlap.
  const spent: string[] = [];
  let answer: (n: number) => Record<string, unknown> = (n) => ({ access_token: jwt(2 * HOUR, "acct-1", `r${n}`), refresh_token: `refresh-rotated-${n}` });
  const issuer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { refresh_token: string; client_id: string; grant_type: string };
    spent.push(body.refresh_token);
    await Bun.sleep(300);
    return Response.json(answer(spent.length));
  } });
  const saved = { ...process.env };
  Object.assign(process.env, { FLEET_CODEX_ACCOUNTS: store, FLEET_CODEX_TOKEN_URL: `http://127.0.0.1:${issuer.port}/oauth/token` });
  afterAll(() => {
    issuer.stop(true);
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  });
  const R = await import("../lib/codex-refresh");
  const C = await import("../lib/credentials");
  const { startBroker } = await import("../lib/broker");
  const { renewCodexLogin } = await import("../jobs/run-credential");

  const file = join(store, "c1", "auth.json");
  const seed = (access: string, refresh = "refresh-original") => {
    rmSync(store, { recursive: true, force: true });
    mkdirSync(join(store, "c1"), { recursive: true, mode: 0o700 });
    writeFileSync(file, login(access, refresh), { mode: 0o600 });
  };
  const stored = () => JSON.parse(readFileSync(file, "utf8")) as { tokens: { access_token: string; refresh_token: string } };
  const intent = () => existsSync(C.codexRefreshIntent("c1")) ? JSON.parse(readFileSync(C.codexRefreshIntent("c1"), "utf8")) as { state: string } : null;
  const lentTokens = (got: Awaited<ReturnType<typeof R.codexAccess>>) => { if (!got.ok) throw new Error(got.why); return JSON.parse(got.auth).tokens as { access_token: string; refresh_token: string; account_id: string }; };
  const fixture = (mode: string, observed: string) => Bun.spawn([process.execPath, import.meta.path, "--refresh-fixture", mode, observed], {
    env: { ...process.env, NODE_ENV: "test" }, stdout: "pipe", stderr: "pipe" });
  const outcome = async (p: ReturnType<typeof fixture>) => {
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, signal: p.signalCode, err, line: out.trim() ? JSON.parse(out.trim().split("\n").at(-1)!) as Record<string, unknown> : null };
  };
  beforeEach(() => {
    spent.length = 0;
    answer = (n) => ({ access_token: jwt(2 * HOUR, "acct-1", `r${n}`), refresh_token: `refresh-rotated-${n}` });
  });

  describe("lending: a run never gets the refresh token", () => {
    test("a login with time left is lent as it is, refresh token blanked, and nothing is spent", async () => {
      const access = jwt(2 * HOUR);
      seed(access);
      const got = await R.codexAccess("c1");
      expect(lentTokens(got)).toMatchObject({ access_token: access, refresh_token: "", account_id: "acct-1" });
      expect(got).toMatchObject({ rotated: false });
      expect(spent).toEqual([]);
      expect(stored().tokens.refresh_token).toBe("refresh-original");
    });

    test("a login near its end is rotated once, stored durably mode 600, and lent without the new refresh token", async () => {
      seed(jwt(10 * MIN));
      const got = await R.codexAccess("c1");
      expect(got).toMatchObject({ ok: true, rotated: true });
      expect(spent).toEqual(["refresh-original"]);
      expect(lentTokens(got).refresh_token).toBe("");
      expect(stored().tokens).toMatchObject({ access_token: lentTokens(got).access_token, refresh_token: "refresh-rotated-1" });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(intent()).toBeNull();
    });

    test("a run is never handed a login that now belongs to another account than the one lent", async () => {
      seed(jwt(2 * HOUR));
      expect(await R.codexAccess("c1", { expectedAccount: "acct-other" })).toMatchObject({ ok: false, why: expect.stringContaining("different account") });
      expect(await R.codexAccess("nobody")).toMatchObject({ ok: false, why: expect.stringContaining("no longer holds") });
    });
  });

  describe("a forced refresh while two runs share the login rotates once", () => {
    test("two asks for the same stale token at once in one coordinator: one exchange, both get the rotated login", async () => {
      const access = jwt(2 * HOUR);
      seed(access);
      const [a, b] = await Promise.all([R.codexAccess("c1", { force: true, observed: sha(access) }), R.codexAccess("c1", { force: true, observed: sha(access) })]);
      expect(spent).toEqual(["refresh-original"]);
      expect(lentTokens(a).access_token).toBe(lentTokens(b).access_token);
      expect(lentTokens(a).access_token).not.toBe(access);
      expect([a, b].filter((x) => x.ok && x.rotated)).toHaveLength(1);
      expect(stored().tokens.refresh_token).toBe("refresh-rotated-1");
    });

    test("two coordinator processes at once: the kernel lock lets one spend it, the other is lent the result", async () => {
      const access = jwt(2 * HOUR);
      seed(access);
      const [a, b] = await Promise.all([outcome(fixture("force", sha(access))), outcome(fixture("force", sha(access)))]);
      expect(a.line, a.err).toMatchObject({ ok: true, refresh: "" });
      expect(b.line, b.err).toMatchObject({ ok: true, refresh: "" });
      expect(a.line!.access).toBe(b.line!.access);
      expect(spent).toEqual(["refresh-original"]);
      expect([a.line!.rotated, b.line!.rotated].sort()).toEqual([false, true]);
    });

    test("two boxes renewing through their brokers at once: one exchange, both scratch homes get the same new login", async () => {
      const access = jwt(10 * MIN);
      seed(access);
      const boxes = [0, 1].map((i) => {
        const dir = join(root, `box-${i}`);
        rmSync(dir, { recursive: true, force: true });
        mkdirSync(join(dir, "codexhome"), { recursive: true }); mkdirSync(join(dir, "broker"));
        writeFileSync(join(dir, "codexhome", "auth.json"), C.accessOnly(login(access, "refresh-original")), { mode: 0o600 });
        const b = startBroker({ run: `run-${i}`, providers: [], expiresAt: Date.now() + HOUR, keyFor: () => undefined, onCall: () => {},
          codexLogin: (ask) => R.codexAccess("c1", { ...ask, expectedAccount: "acct-1" }) });
        writeFileSync(join(dir, "broker", "grant"), b.grant, { mode: 0o600 });
        return { dir, b };
      });
      try {
        const results = await Promise.all(boxes.map(({ dir, b }) => renewCodexLogin(dir, { port: b.port })));
        expect(results).toEqual(["renewed", "renewed"]);
        expect(spent).toEqual(["refresh-original"]);
        const homes = boxes.map(({ dir }) => JSON.parse(readFileSync(join(dir, "codexhome", "auth.json"), "utf8")).tokens);
        expect(homes[0].access_token).toBe(homes[1].access_token);
        expect(homes[0].access_token).toBe(stored().tokens.access_token);
        expect(homes.map((t: { refresh_token: string }) => t.refresh_token)).toEqual(["", ""]);
        expect(statSync(join(boxes[0]!.dir, "codexhome", "auth.json")).mode & 0o777).toBe(0o600);
      } finally { for (const { b } of boxes) b.stop(); }
    });
  });

  describe("exchange failures", () => {
    const failure = (code: string) => Object.assign(new Error("transport failed"), { code });
    for (const code of ["ENOTFOUND", "EAI_AGAIN", "DNSResolutionFailed", "ECONNREFUSED", "TLSHandshakeFailed", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"]) {
      test(`before send: ${code} leaves the original login usable on the next request`, async () => {
        seed(jwt(10 * MIN));
        const original = readFileSync(file, "utf8");
        const error = code === "EAI_AGAIN" ? new TypeError("fetch failed", { cause: failure(code) }) : failure(code);
        const post = spyOn(globalThis, "fetch").mockRejectedValue(error);
        try {
          const got = await R.codexAccess("c1");
          expect(post).toHaveBeenCalledTimes(1);
          expect(intent()).toBeNull();
          expect(got).toMatchObject({ ok: false, why: expect.stringContaining("retry") });
          expect(readFileSync(file, "utf8")).toBe(original);
        } finally { post.mockRestore(); }
        expect(await R.codexAccess("c1")).toMatchObject({ ok: true, rotated: true });
        expect(spent).toEqual(["refresh-original"]);
      });
    }

    test("a timeout specifically during connect leaves the intent clear", async () => {
      seed(jwt(10 * MIN));
      const post = spyOn(globalThis, "fetch").mockRejectedValue(Object.assign(failure("ETIMEDOUT"), { syscall: "connect" }));
      try {
        expect(await R.codexAccess("c1")).toMatchObject({ ok: false });
        expect(intent()).toBeNull();
      } finally { post.mockRestore(); }
    });

    for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "ConnectionClosed", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE"]) {
      test(`possible send: ${code} quarantines and never repeats the POST`, async () => {
        seed(jwt(10 * MIN));
        const post = spyOn(globalThis, "fetch").mockRejectedValue(failure(code));
        try {
          expect(await R.codexAccess("c1")).toMatchObject({ ok: false, why: expect.stringContaining("sign in again") });
          expect(intent()?.state).toBe("unrecoverable");
          expect(await R.codexAccess("c1")).toMatchObject({ ok: false });
          expect(post).toHaveBeenCalledTimes(1);
        } finally { post.mockRestore(); }
      });
    }

    test("possible send: a response, a message or a later error cannot prove a failed connection", async () => {
      for (const reply of [new Response(null, { status: 503 }), new Response("invalid JSON"), new Error("ECONNREFUSED")]) {
        seed(jwt(10 * MIN));
        const post = spyOn(globalThis, "fetch");
        if (reply instanceof Error) post.mockRejectedValue(reply);
        else post.mockResolvedValue(reply);
        try {
          expect(await R.codexAccess("c1")).toMatchObject({ ok: false });
          expect(intent()?.state).toBe("unrecoverable");
        } finally { post.mockRestore(); }
      }
      seed(jwt(10 * MIN));
      const exchange = async (token: string) => { await R.exchangeRefreshToken(token); throw failure("ECONNREFUSED"); };
      expect(await R.codexAccess("c1", { exchange })).toMatchObject({ ok: false });
      expect(intent()?.state).toBe("unrecoverable");
      expect(await R.codexAccess("c1")).toMatchObject({ ok: false });
      expect(spent).toEqual(["refresh-original"]);
    });
  });

  describe("a crash between spending the refresh token and storing the result never spends it again", () => {
    test("the picker leaves a live rotation alone while the coordinator holds its lock", async () => {
      seed(jwt(10 * MIN));
      const exchange = async () => {
        expect(intent()?.state).toBe("rotating");
        expect(R.codexQuarantines(["c1"]).size).toBe(0);
        expect(intent()?.state).toBe("rotating");
        return { access_token: jwt(2 * HOUR), refresh_token: "refresh-new" };
      };
      expect(await R.codexAccess("c1", { exchange })).toMatchObject({ ok: true, rotated: true });
      expect(intent()).toBeNull();
    });

    test("killed right after the exchange: the next coordinator does not re-spend; the slug is quarantined until a new sign-in", async () => {
      const access = jwt(2 * HOUR);
      seed(access);
      const crashed = await outcome(fixture("crash", sha(access)));
      expect(crashed.signal).toBe("SIGKILL");
      expect(spent).toEqual(["refresh-original"]); // the issuer rotated it; the answer died with the process
      expect(stored().tokens.refresh_token).toBe("refresh-original");
      const afterCrash = intent();
      // Restart: another process asks for a refresh of the same token. It reconciles, finds nothing to recover, and refuses.
      const restarted = await outcome(fixture("force", sha(access)));
      expect(spent).toEqual(["refresh-original"]);
      expect(restarted.line, restarted.err).toMatchObject({ ok: false, why: expect.stringContaining("sign in again with fleet account add codex c1") });
      expect(afterCrash).toMatchObject({ state: "rotating" });
      expect(intent()).toMatchObject({ state: "unrecoverable" });
      // Even a long-lived access token cannot start another run while quarantined.
      expect(await C.credentialFor("codex", "c1")).toMatchObject({ ok: false, why: expect.stringContaining("sign in again") });
      expect(stored().tokens.access_token).toBe(access);
      expect(spent).toEqual(["refresh-original"]);
      // A new sign-in moves the store past the intent: the next rotation goes ahead.
      writeFileSync(file, login(access, "refresh-new-signin"), { mode: 0o600 });
      expect(await R.codexAccess("c1", { force: true, observed: sha(access) })).toMatchObject({ ok: true, rotated: true });
      expect(spent).toEqual(["refresh-original", "refresh-new-signin"]);
      expect(intent()).toBeNull();
    });

    test("an unresolved refresh refuses even an unexpired loan and leaves the existing run's copy alone", async () => {
      const access = jwt(10 * MIN);
      seed(access);
      const existing = lentTokens(await R.codexAccess("c1", { minValidMs: 0 }));
      writeFileSync(C.codexRefreshIntent("c1"), JSON.stringify({ op: "op-1", from: sha("refresh-original"), at: new Date().toISOString(), state: "rotating" }));
      expect(await C.credentialFor("codex", "c1")).toMatchObject({ ok: false, why: expect.stringContaining("sign in again") });
      expect(intent()?.state).toBe("unrecoverable");
      expect(stored().tokens.access_token).toBe(existing.access_token);
      expect(spent).toEqual([]);
    });

    test("killed after the result was recorded: the next coordinator stores that result, with no second exchange", async () => {
      const access = jwt(2 * HOUR), recovered = login(jwt(2 * HOUR, "acct-1", "recovered"), "refresh-recovered");
      seed(access);
      writeFileSync(C.codexRefreshIntent("c1"), JSON.stringify({ op: "op-1", from: sha("refresh-original"), at: "2026-12-16T00:00:00Z", state: "exchanged", login: recovered }), { mode: 0o600 });
      const got = await R.codexAccess("c1");
      expect(spent).toEqual([]);
      expect(readFileSync(file, "utf8")).toBe(recovered);
      expect(lentTokens(got)).toMatchObject({ access_token: JSON.parse(recovered).tokens.access_token, refresh_token: "" });
      expect(intent()).toBeNull();
    });

    test("an issuer answering for another account: nothing is stored and nothing is spent again", async () => {
      const access = jwt(2 * HOUR);
      seed(access);
      answer = (n) => ({ access_token: jwt(2 * HOUR, "acct-other", `r${n}`), id_token: jwt(2 * HOUR, "acct-other"), refresh_token: `refresh-rotated-${n}` });
      expect(await R.codexAccess("c1", { force: true, observed: sha(access) })).toMatchObject({ ok: false, why: expect.stringContaining("another account") });
      expect(stored().tokens.refresh_token).toBe("refresh-original");
      expect(await R.codexAccess("c1", { force: true, observed: sha(access) })).toMatchObject({ ok: false });
      expect(spent).toEqual(["refresh-original"]);
    });
  });

  describe("the broker and the box", () => {
    test("/codex-login answers only the grant holder, by POST, and writes no provider row", async () => {
      seed(jwt(2 * HOUR));
      const rows: unknown[] = [];
      const b = startBroker({ run: "run-x", providers: [], expiresAt: Date.now() + HOUR, keyFor: () => undefined, onCall: (c) => { rows.push(c); },
        codexLogin: (ask) => R.codexAccess("c1", ask) });
      const bare = startBroker({ run: "run-y", providers: [], expiresAt: Date.now() + HOUR, keyFor: () => undefined, onCall: () => {} });
      try {
        const ask = (port: number, grant?: string, method = "POST") => fetch(`http://127.0.0.1:${port}/codex-login`, { method, headers: grant ? { "x-fleet-grant": grant } : {}, ...(method === "POST" ? { body: "{}" } : {}) });
        expect((await ask(b.port)).status).toBe(401);
        expect((await ask(b.port, "0".repeat(64))).status).toBe(401);
        expect((await ask(b.port, b.grant, "GET")).status).toBe(405);
        const ok = await ask(b.port, b.grant);
        expect(ok.status).toBe(200);
        expect(JSON.parse(((await ok.json()) as { auth: string }).auth).tokens.refresh_token).toBe("");
        expect((await ask(bare.port, bare.grant)).status).toBe(404);
        await b.drain();
        expect(rows).toEqual([]);
      } finally { b.stop(); bare.stop(); }
    });

    test("a box keeps a login with time left, and refuses an answer that carries a refresh token or another account", async () => {
      const dir = join(root, "box-keep");
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(dir, "codexhome"), { recursive: true }); mkdirSync(join(dir, "broker"));
      writeFileSync(join(dir, "broker", "grant"), "a".repeat(64) + "\n24567");
      const near = C.accessOnly(login(jwt(10 * MIN), "refresh-original"));
      const asked: string[] = [];
      const reply = (auth: string) => (async (url: string | URL | Request) => { asked.push(String(url)); return Response.json({ auth }); }) as unknown as typeof fetch;
      writeFileSync(join(dir, "codexhome", "auth.json"), C.accessOnly(login(jwt(2 * HOUR), "refresh-original")), { mode: 0o600 });
      expect(await renewCodexLogin(dir, { port: 1, send: reply("") })).toBe("fresh");
      expect(asked).toEqual([]);
      writeFileSync(join(dir, "codexhome", "auth.json"), near, { mode: 0o600 });
      expect(await renewCodexLogin(dir, { port: 1, send: reply(login(jwt(2 * HOUR), "refresh-leaked")) })).toContain("not an access-only");
      expect(await renewCodexLogin(dir, { port: 1, send: reply(C.accessOnly(login(jwt(2 * HOUR, "acct-other"), "x", "acct-other"))) })).toContain("another account");
      for (const access of [jwt(MIN), "no-expiry"]) {
        expect(await renewCodexLogin(dir, { port: 1, send: reply(login(access, "")) })).toContain("does not extend");
      }
      expect(readFileSync(join(dir, "codexhome", "auth.json"), "utf8")).toBe(near);
      // The port the unit's follow connection forwards now, from the grant file, wins over the spec's.
      expect(asked.every((u) => u === "http://127.0.0.1:24567/codex-login")).toBe(true);
    });
  });
}

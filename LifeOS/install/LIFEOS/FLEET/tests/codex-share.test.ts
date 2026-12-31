/**
 * One Mac-held Codex login serves concurrent runs (decided 2026-12-16; the lease of one run per login is gone). CodexProgress
 * main runs in its own process per run with the box mocked. The credentials, refresher, broker, pool, roster, placement
 * leases and run record use scratch files. The token endpoint is a fake on this machine. The mocked box asks for its
 * login the way worker-play does: POST /codex-login on the broker forward, with the grant.
 * Every value here is fake.
 */
import { afterAll, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Lease } from "../lib/leases";

const leases = (root: string): Lease[] => JSON.parse(readFileSync(join(root, "MEMORY", "STATE", "fleet", "leases.json"), "utf8")).leases;

const auth = (n: number, account = "acct-1") => JSON.stringify({ tokens: { access_token: `access-fakevalue-${n}`, refresh_token: `refresh-fakevalue-${n}`, account_id: account }, last_refresh: `2026-12-1${n}T00:00:00Z` });
const envFor = (root: string, issuer: string): Record<string, string> => ({
  NODE_ENV: "test", HOME: root, LIFEOS_DIR: root, LIFEOS_DISPATCH_ID: "test", CLAUDE_CODE_SESSION_ID: "session", CLAUDE_CONFIG_DIR: join(root, "claude-config"),
  FLEET_ROSTER: join(root, "state", "fleet.json"), FLEET_STATE: join(root, "state", "check.json"), FLEET_ACCOUNTS: join(root, "state", "accounts.json"),
  FLEET_PARKED: join(root, "state", "parked.jsonl"), FLEET_CODEX_ACCOUNTS: join(root, "codex-accounts"), FLEET_CODEX_TOKEN_URL: issuer, PATH: process.env.PATH ?? "/usr/bin:/bin",
});

async function runFixture(mode: string, root: string, resumeId?: string) {
  const unused = () => { throw new Error("Unexpected external operation"); };
  const call = (what: string, detail: Record<string, unknown> = {}) => appendFileSync(join(root, "calls.jsonl"), JSON.stringify({ what, mode, resumed: !!resumeId, ...detail }) + "\n");
  const host = { name: "test", ssh: "test", linux: { caps: { memoryMax: "1G", cpuQuota: "100%" } } };
  const paths = { ...(await import("../../TOOLS/Paths")) };
  // The login the box holds, kept in a file as the box's scratch home keeps it, so a reattach (a new process) has it too.
  const lentFile = join(root, `lent-${mode}.json`);
  const lentLogin = () => (existsSync(lentFile) ? readFileSync(lentFile, "utf8") : null);
  mock.module("../../TOOLS/Paths", () => ({ ...paths, getClaudeDir: () => root, lifeosPath: (...parts: string[]) => join(root, ...parts) }));
  mock.module("../../TOOLS/models", () => ({ CROSS_VENDOR: { astra: "gpt-test" } }));
  mock.module("../../TOOLS/Overage", () => ({ priceFor: unused }));
  mock.module("../../TOOLS/Env", () => ({ parseEnv: unused }));
  mock.module("../../TOOLS/StartupContext", () => ({ withAgentCard: (prompt: string) => prompt }));
  mock.module("../../PULSE/endpoint", () => ({ PULSE_BASE: "https://pulse.invalid" }));
  mock.module("../../TOOLS/CodexObserved", () => ({ observeRun: unused, appendRun: unused, summarize: unused }));
  mock.module("../../TOOLS/lib/CacheDir", () => ({ codexHomesRoot: () => root }));
  mock.module("../../TOOLS/lib/Sandbox", () => ({ credentialReadDenies: unused }));
  mock.module("../../../hooks/lib/herdr-tabs", () => ({ reportHerdrWorker: unused }));
  mock.module("../../../hooks/lib/route-label", () => ({ agentLaneTag: unused, laneLabel: unused }));
  mock.module("../../TOOLS/lib/ModelUse", () => ({ recordModelUse: mock() }));
  mock.module("../../TOOLS/lib/WorkerRun", () => ({ baseCommit: () => null, recordWorkerRun: () => "recorded", codexTokens: () => null, checkRuns: () => [], fleetChecks: unused, checksStatus: () => null }));
  mock.module("../lib/use", () => ({ beginUse: unused }));
  mock.module("../../REPLAY/index", () => ({ append: () => ({ ok: true }) }));
  /** The box's supervisor asking for its login over the broker forward, as worker-play's renewCodexLogin does. */
  async function renew(grant: string | undefined, forward: { macPort: number } | undefined, force: boolean) {
    const lent = lentLogin();
    if (!grant || !forward || !lent) { call("renew", { status: null }); return; }
    const observed = createHash("sha256").update(JSON.parse(lent).tokens.access_token).digest("hex");
    const r = await fetch(`http://127.0.0.1:${forward.macPort}/codex-login`, { method: "POST", headers: { "x-fleet-grant": grant }, body: JSON.stringify({ observed, force }) });
    const body = await r.json().catch(() => null) as { auth?: string; error?: string } | null;
    const tokens = body?.auth ? JSON.parse(body.auth).tokens : null;
    call("renew", { status: r.status, access: tokens?.access_token ?? null, refresh: tokens?.refresh_token ?? null, error: body?.error ?? null });
  }
  mock.module("../lib/unit", () => ({
    unitArgv: () => ["systemd-run"],
    async followUnit(_host: unknown, _id: string, _start: number, _append: unknown, _launch: unknown, _t: unknown, grant?: string, forward?: { macPort: number }) {
      call("follow");
      if (mode.startsWith("share")) {
        // Both runs are live on the box at once, then both ask for a fresh login for the same token.
        writeFileSync(join(root, `ready-${mode}`), "");
        for (let i = 0; i < 300 && !(existsSync(join(root, "ready-share-a")) && existsSync(join(root, "ready-share-b"))); i++) await Bun.sleep(50);
        call("inflight", { count: readdirSync(join(root, "codex-accounts", ".c1.runs")).length });
        await renew(grant, forward, true);
      }
      if (mode === "detach" && !resumeId) throw new Error("SSH disconnected");
      if (mode === "acctchange" && !resumeId) throw new Error("SSH disconnected");
      if (mode === "acctchange" && resumeId) await renew(grant, forward, true);
      return { code: 0, endBytes: 0, stderrTail: "" };
    },
  }));
  const placement = await import("../lib/placement");
  const { RUN_SIZE } = placement;
  const pickWorkerHost = (want: string) => {
    call("pick", { want });
    return want === host.name ? { ok: true, host, why: "test" } : { ok: false, reason: `unexpected host ${want}` };
  };
  mock.module("../lib/placement", () => ({ ...placement, pickWorkerHost }));
  mock.module("../lib/worker", () => ({
    RUN_SIZE,
    pickWorkerHost,
    textHoldsSecret: () => false, RUN_ID: /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,120}$/, stayReason: () => null, unsafeEntry: () => null,
    remoteDir: (id: string) => `"$HOME/fleet/worker/${id}"`, privateTreeRefusal: () => null, forwardTransport: () => null,
    brokerDeadline: async () => Date.now() + 60_000,
    stage: async (input: { macHeld?: boolean }) => {
      call("stage", { macHeld: input.macHeld === true, pid: process.pid, leases: leases(root) });
      return { ...input, shipped: [], stayed: [], bytes: 0 };
    },
    async writeSpec(_host: unknown, _id: string, spec: { credential?: { slug: string; auth?: string }; accountHeld?: string; broker?: { port: number } }) {
      const lent = spec.credential?.auth ?? null;
      if (lent) writeFileSync(lentFile, lent, { mode: 0o600 });
      call("writeSpec", { credential: spec.credential?.slug ?? null, accountHeld: spec.accountHeld ?? null, broker: !!spec.broker,
        refresh: lent ? JSON.parse(lent).tokens.refresh_token : null, access: lent ? JSON.parse(lent).tokens.access_token : null });
      if (mode === "staging" && !resumeId) throw new Error("spec write interrupted");
    },
    collect: async () => { call("collect"); return { final: "done" }; },
    acknowledgeHandback: async () => call("acknowledge"),
    cleanup: async () => call("cleanup"),
  }));
  const { default: main, reattach } = await import("../../TOOLS/CodexProgress");
  if (resumeId) process.exit(await reattach(resumeId));
  process.exit(await main(["--slug", mode, "--cwd", root, "--host", "test", "--prompt", "check"]));
}

if (process.argv[2] === "--share-fixture") {
  await runFixture(process.argv[3]!, process.argv[4]!, process.argv[5]);
} else {
  const roots: string[] = [];
  // The fake issuer: every refresh token spent is counted; it answers slowly, so asks that overlap really overlap.
  const spent: string[] = [];
  const issuer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    spent.push(((await req.json()) as { refresh_token: string }).refresh_token);
    await Bun.sleep(300);
    return Response.json({ access_token: `access-fakevalue-rotated-${spent.length}`, refresh_token: `refresh-fakevalue-rotated-${spent.length}` });
  } });
  afterAll(() => { issuer.stop(true); for (const r of roots) rmSync(r, { recursive: true, force: true }); });
  const C = await import("../lib/credentials");

  function setup() {
    const root = mkdtempSync(join(tmpdir(), "fleet-codex-share-"));
    roots.push(root);
    spent.length = 0;
    for (const d of ["state", "claude-config", "codex-accounts/c1"]) mkdirSync(join(root, d), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "claude-config", ".env"), "", { mode: 0o600 });
    writeFileSync(join(root, "codex-accounts", "c1", "auth.json"), auth(1), { mode: 0o600 });
    writeFileSync(join(root, "state", "fleet.json"), JSON.stringify({ machines: [{ name: "test", ssh: "test", os: "linux", owned: true, enrolled: "2026-12-01T00:00:00Z" }] }));
    const now = Date.now(), soon = (h: number) => new Date(now + h * 3600_000).toISOString();
    writeFileSync(join(root, "state", "accounts.json"), JSON.stringify({ accounts: [{ host: "mac", lane: "codex", slug: "c1", readAt: new Date(now).toISOString(),
      fiveHour: { pct: 10, resetsAt: soon(1) }, sevenDay: { pct: 10, resetsAt: soon(24) } }] }));
    const env = envFor(root, `http://127.0.0.1:${issuer.port}/oauth/token`);
    const spawnRun = (mode: string, id?: string) => Bun.spawn([process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "offline.ts"), import.meta.path, "--share-fixture", mode, root, ...(id ? [id] : [])], { env, stdout: "pipe", stderr: "pipe" });
    const result = async (p: ReturnType<typeof spawnRun>) => {
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, line: JSON.parse(out.trim().split("\n").filter(Boolean).at(-1) ?? "{}") as Record<string, unknown>, err };
    };
    const launch = (mode: string, id?: string) => result(spawnRun(mode, id));
    const calls = () => existsSync(join(root, "calls.jsonl")) ? readFileSync(join(root, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { what: string; mode: string; resumed: boolean } & Record<string, unknown>) : [];
    const record = (mode: string) => JSON.parse(readFileSync(join(root, "MEMORY", "WORK", mode, "fleet-run.json"), "utf8")) as { runId: string; staging?: boolean; account?: string; accountHeld?: string; accountId?: string };
    const macCopy = () => readFileSync(join(root, "codex-accounts", "c1", "auth.json"), "utf8");
    const inFlight = () => C.codexInFlight(env).c1;
    return { root, env, spawnRun, result, launch, calls, record, macCopy, inFlight };
  }

  describe("quarantine at dispatch", () => {
    function withSpare() {
      const f = setup();
      mkdirSync(join(f.root, "codex-accounts", "c2"), { mode: 0o700 });
      writeFileSync(join(f.root, "codex-accounts", "c2", "auth.json"), auth(2, "acct-2"), { mode: 0o600 });
      const pool = f.env.FLEET_ACCOUNTS!;
      const [first] = JSON.parse(readFileSync(pool, "utf8")).accounts;
      const spare = { ...first, slug: "c2", sevenDay: { ...first.sevenDay, pct: 60 } };
      writeFileSync(pool, JSON.stringify({ accounts: [first, spare] }));
      return f;
    }

    test("a new run skips the best ranked login while quarantined and uses it again after sign-in", async () => {
      const f = withSpare();
      const { codexAccess } = await import("../lib/codex-refresh");
      const observed = createHash("sha256").update("access-fakevalue-1").digest("hex");
      const exchange = async () => { throw new Error("lost reply"); };
      expect(await codexAccess("c1", { env: f.env, force: true, observed, exchange })).toMatchObject({ ok: false });
      const run = await f.launch("fallback");
      expect(run.line.verdict, String(run.line.reason)).toBe("success");
      expect(run.line.account).toBe("c2");
      expect(f.calls().find(c => c.what === "writeSpec")).toMatchObject({ credential: "c2", access: "access-fakevalue-2", refresh: "" });
      expect(existsSync(C.codexRefreshIntent("c1", f.env))).toBe(true);
      writeFileSync(join(f.root, "codex-accounts", "c1", "auth.json"), auth(3), { mode: 0o600 });
      expect((await f.launch("restored")).line.account).toBe("c1");
      expect(spent).toEqual([]);
    });

    test("an abandoned rotation is skipped even before another run has tried to renew", async () => {
      const f = withSpare();
      const from = createHash("sha256").update("refresh-fakevalue-1").digest("hex");
      writeFileSync(C.codexRefreshIntent("c1", f.env), JSON.stringify({ op: "interrupted", from, at: new Date().toISOString(), state: "rotating" }));
      const run = await f.launch("after-crash");
      expect(run.line, run.err).toMatchObject({ verdict: "success", account: "c2" });
      expect(spent).toEqual([]);
    });

    test("a recoverable rotation keeps its place in the ranking", async () => {
      const f = withSpare();
      const from = createHash("sha256").update("refresh-fakevalue-1").digest("hex");
      writeFileSync(C.codexRefreshIntent("c1", f.env), JSON.stringify({ op: "recorded", from, at: new Date().toISOString(), state: "exchanged", login: auth(3) }));
      const run = await f.launch("recover");
      expect(run.line, run.err).toMatchObject({ verdict: "success", account: "c1" });
      expect(f.macCopy()).toBe(auth(3));
      expect(spent).toEqual([]);
    });

    test("the only login is quarantined so the run parks without lending it", async () => {
      const f = setup();
      const from = createHash("sha256").update("refresh-fakevalue-1").digest("hex");
      writeFileSync(C.codexRefreshIntent("c1", f.env), JSON.stringify({ op: "lost", from, at: new Date().toISOString(), state: "unrecoverable" }));
      const run = await f.launch("blocked");
      expect(run.line, run.err).toMatchObject({ verdict: "parked", reason: expect.stringContaining("sign in again") });
      expect(f.calls().some(c => c.what === "writeSpec")).toBe(false);
      expect(spent).toEqual([]);
    });
  });

  describe("two concurrent runs on one Codex login", () => {
    test("both finish; neither gets the refresh token; a forced refresh during both rotates once and both get it", async () => {
      const f = setup();
      const [a, b] = await Promise.all([f.result(f.spawnRun("share-a")), f.result(f.spawnRun("share-b"))]);
      expect(a.line.verdict, a.err).toBe("success");
      expect(b.line.verdict, b.err).toBe("success");
      expect([a.line.account, b.line.account]).toEqual(["c1", "c1"]);
      const specs = f.calls().filter((c) => c.what === "writeSpec");
      expect(specs).toHaveLength(2);
      for (const s of specs) expect(s).toMatchObject({ credential: "c1", accountHeld: "mac", broker: true, refresh: "", access: "access-fakevalue-1" });
      // Both were on the login at once, each counted by the pool.
      expect(f.calls().filter((c) => c.what === "inflight").map((c) => c.count)).toEqual([2, 2]);
      const renewed = f.calls().filter((c) => c.what === "renew");
      expect(renewed).toHaveLength(2);
      for (const r of renewed) expect(r).toMatchObject({ status: 200, access: "access-fakevalue-rotated-1", refresh: "" });
      expect(spent).toEqual(["refresh-fakevalue-1"]);
      expect(JSON.parse(f.macCopy()).tokens).toMatchObject({ access_token: "access-fakevalue-rotated-1", refresh_token: "refresh-fakevalue-rotated-1" });
      expect(f.inFlight()).toBe(0);
    }, 30_000);
  });

  describe("a run that outlives its coordinator", () => {
    test("a detached run stays counted and blocks no other run; its reattach finishes it and its mark goes", async () => {
      const f = setup();
      const first = await f.launch("detach");
      expect(first.line.verdict, first.err).toBe("detached");
      const runId = f.record("detach").runId;
      expect(f.record("detach")).toMatchObject({ account: "c1", accountHeld: "mac", accountId: "acct-1" });
      expect(f.inFlight()).toBe(1);
      const other = await f.launch("other");
      expect(other.line.verdict, other.err).toBe("success");
      expect(other.line.account).toBe("c1");
      expect(f.inFlight()).toBe(1);
      const second = await f.launch("detach", runId);
      expect(second.code, second.err).toBe(0);
      expect(second.line.verdict).toBe("success");
      expect(f.calls().filter((c) => c.resumed && c.what === "pick")).toEqual([]);
      expect(f.inFlight()).toBe(0);
      expect(spent).toEqual([]);
      expect(f.macCopy()).toBe(auth(1));
    }, 30_000);

    test("a reattached run is never handed the login once the slug holds another account's", async () => {
      const f = setup();
      expect((await f.launch("acctchange")).line.verdict).toBe("detached");
      const runId = f.record("acctchange").runId;
      writeFileSync(join(f.root, "codex-accounts", "c1", "auth.json"), auth(5, "acct-other"), { mode: 0o600 });
      const second = await f.launch("acctchange", runId);
      expect(second.line.verdict, second.err).toBe("success");
      const renewed = f.calls().filter((c) => c.what === "renew");
      expect(renewed).toHaveLength(1);
      expect(renewed[0]).toMatchObject({ status: 503, access: null, error: expect.stringContaining("different account") });
      expect(spent).toEqual([]);
    }, 30_000);
  });

  describe("an interrupted staging restages only with the Mac's credential", () => {
    test("restaging holds exactly one lease for the original item on the saved host", async () => {
      const f = setup();
      expect((await f.launch("staging")).line.verdict).toBe("detached");
      expect(leases(f.root)).toEqual([]);
      const resumed = await f.launch("staging", f.record("staging").runId);
      expect(resumed.line.verdict, String(resumed.line.reason)).toBe("success");
      expect(leases(f.root)).toEqual([]);
      const stages = f.calls().filter((c) => c.what === "stage");
      expect(stages).toHaveLength(2);
      for (const stage of stages) {
        expect(stage.leases).toEqual([expect.objectContaining({ item: "staging/astra", host: "test", runner: "codex", pid: stage.pid })]);
      }
    }, 30_000);

    test("the record keeps the source; without the Mac's login the restage refuses; with it the spec carries it, access only", async () => {
      const f = setup();
      const first = await f.launch("staging");
      expect(first.line.verdict, first.err).toBe("detached");
      const rec = f.record("staging");
      expect(rec).toMatchObject({ staging: true, account: "c1", accountHeld: "mac" });
      expect(f.inFlight()).toBe(1);
      const file = join(f.root, "codex-accounts", "c1", "auth.json");
      unlinkSync(file);
      const refused = await f.launch("staging", rec.runId);
      expect(refused.line.verdict, refused.err).toBe("detached");
      expect(String(refused.line.reason)).toContain("the Mac no longer holds the codex account c1");
      expect(leases(f.root)).toEqual([]);
      expect(f.calls().filter((c) => c.resumed)).toEqual([expect.objectContaining({ what: "pick", want: "test" })]);
      writeFileSync(file, auth(1), { mode: 0o600 });
      const resumed = await f.launch("staging", rec.runId);
      expect(resumed.code, resumed.err).toBe(0);
      const again = f.calls().filter((c) => c.resumed);
      expect(again.find((c) => c.what === "stage")).toMatchObject({ macHeld: true });
      expect(again.find((c) => c.what === "writeSpec")).toMatchObject({ credential: "c1", accountHeld: "mac", refresh: "" });
      expect(f.inFlight()).toBe(0);
    }, 30_000);
  });
}

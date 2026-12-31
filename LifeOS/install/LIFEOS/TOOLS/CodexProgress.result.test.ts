import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";

// Exercise main in a separate process so its real signal handlers and process.exit run.
// Keep the result file writer real. No install, network, account or provider is involved.
async function runFixture(mode: string, root: string, resumeId?: string) {
  const unused = () => { throw new Error("Unexpected external operation"); };
  globalThis.fetch = mock(async () => new Response()) as typeof fetch;
  class InvariantViolation extends Error {}
  mock.module("./Invariant", () => ({
    InvariantViolation,
    invariant(ok: boolean, message: string) { if (!ok) throw new InvariantViolation(message); },
  }));
  mock.module("./Paths", () => ({ getClaudeDir: () => root, lifeosPath: (...parts: string[]) => join(root, ...parts) }));
  mock.module("./StartupContext", () => ({ withAgentCard: (prompt: string) => prompt }));
  mock.module("./models", () => ({ CROSS_VENDOR: { astra: "claude" } }));
  mock.module("./Env", () => ({ parseEnv: unused }));
  mock.module("../PULSE/endpoint", () => ({ PULSE_BASE: "https://pulse.invalid" }));
  mock.module("./CodexObserved", () => ({ observeRun: unused, appendRun: unused, summarize: unused }));
  mock.module("./lib/CacheDir", () => ({ codexHomesRoot: () => root }));
  mock.module("./lib/Sandbox", () => ({ credentialReadDenies: unused }));
  mock.module("../../hooks/lib/herdr-tabs", () => ({ reportHerdrWorker: unused }));
  mock.module("../../hooks/lib/route-label", () => ({ agentLaneTag: unused, laneLabel: unused }));
  mock.module("./lib/ModelUse", () => ({ recordModelUse: mock() }));
  mock.module("./lib/WorkerRun", () => ({
    baseCommit: () => null, recordWorkerRun: () => "recorded", codexTokens: unused,
    checkRuns: () => [], fleetChecks: () => [], checksStatus: () => null,
  }));
  const oom = mode.startsWith("oom-");
  const packaged = mode === "package" || (oom && mode !== "oom-root");
  const worktree = mode === "package" || mode === "unmatched" || oom;
  const linux = worktree || mode === "disconnect" || mode.startsWith("stag") || mode.startsWith("SIG");
  const machine = { facts: { cores: 16, ramGb: 30 }, capabilities: { slots: 5 } };
  const rowCaps = mode === "oom-default" ? undefined : { memoryMax: "5G", cpuQuota: "300%" };
  const host = { name: "test", ssh: "test", linux: linux ? { caps: rowCaps, machine } : undefined };
  const packageSize = packaged && mode !== "oom-default" ? { cores: 8, ramGb: 9 } : undefined;
  const packageCap = packaged ? { prefix: "pkg", caps: { memoryMax: "10G", cpuQuota: "800%" } } : undefined;
  mock.module("../FLEET/lib/repo", () => ({
    gitSource: () => ({ ok: true, src: { root, key: "a".repeat(16), base: "b".repeat(40), url: "git@h:o/r", sub: packaged ? "pkg" : "." },
      packageSize: resumeId ? undefined : packageSize, packageCap: resumeId ? undefined : packageCap }),
    repoChecks: () => [], repoMcpServers: () => [], checkLimits: () => ({}), repoTestData: () => [],
  }));
  mock.module("../FLEET/lib/leases", () => ({
    reserveHost: (_host: string, options: { size?: unknown; packageCaps?: unknown; exclusive?: boolean }) => {
      if (resumeId && !worktree && !mode.startsWith("stag")) throw new Error("following a running unit reserved a second lease");
      if (worktree) {
        expect(options.size).toEqual(packageSize);
        expect(options.packageCaps).toEqual(packageCap?.caps);
      }
      if (oom) expect(options.exclusive).toBe(true);
      return { ok: true, host };
    },
  }));
  mock.module("../FLEET/lib/use", () => ({ beginUse: unused }));
  mock.module("../FLEET/lib/roster", () => ({ lifeosDir: () => root, loadRoster: () => ({ machines: [{ ...host, os: "linux" }] }) }));
  mock.module("../FLEET/lib/accounts", () => ({
    loadAccounts: () => [], needsRefresh: () => false, pickAccount: () => ({ ok: true, slug: "local" }), limitHit: () => false,
  }));
  // The Mac holds no account here, so the pool is the box's own, as before Mac-held credentials.
  mock.module("../FLEET/lib/credentials", () => ({
    MAC: "mac", poolHost: (host: string) => host, heldOnMac: () => false, credentialFor: unused, readPool: unused, codexInFlight: unused, markCodexInFlight: unused, clearCodexInFlight: unused,
  }));
  mock.module("./Overage", () => ({ priceFor: unused }));
  mock.module("./lib/EnvKeys", () => ({ envKeys: () => ({}), envFileValues: () => ({}) }));
  let row = 0;
  mock.module("../REPLAY/index", () => ({
    append() {
      switch (++row) {
        case 1: return { ok: true };
        case 2: return { ok: false, spooled: true };
        case 3: return { ok: false };
        default: throw new Error("append failed");
      }
    },
  }));
  mock.module("../FLEET/lib/broker", () => ({
    startBroker({ onCall }: { onCall: (call: { provider: string }) => void }) {
      return {
        stop() {}, revokeOnExit() {},
        async drain() {
          await Bun.sleep(1);
          for (let n = 0; n < 4; n++) onCall({ provider: "openai" });
          return 0;
        },
      };
    },
  }));
  mock.module("../FLEET/lib/unit", () => ({
    unitArgv: () => ["systemd-run"],
    async followUnit() {
      if (resumeId) return { code: 0, endBytes: 0, stderrTail: "" };
      if (mode === "disconnect") throw new Error("SSH disconnected");
      process.emit(mode as NodeJS.Signals, mode);
      return new Promise<never>(() => {});
    },
  }));
  mock.module("../FLEET/lib/worker", () => ({
    textHoldsSecret: () => false, RUN_ID: /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,120}$/, stayReason: () => null, unsafeEntry: () => null, remoteDir: (id: string) => `"$HOME/fleet/worker/${id}"`, privateTreeRefusal: () => null, forwardTransport: () => null, cleanup: async () => {},
    async writeSpec(_host: unknown, _id: string, _spec: unknown, caps: unknown) {
      if (worktree) expect(caps).toEqual(expectedCaps(mode));
      if ((mode === "staging" || worktree) && !resumeId) throw new Error("spec write interrupted");
    },
    async stage(input: { onToolchain: (note: string) => void }) {
      if (worktree) input.onToolchain("Using the box default toolchain.");
      if (mode === "stage-error") throw new Error("linking dependencies failed (exit 2)");
      return { ...input, shipped: [], stayed: [], bytes: 0 };
    },
    collect: async () => ({ final: "complete" }),
    async acknowledgeHandback() {
      const slug = join(root, "MEMORY", "WORK", mode);
      expect(JSON.parse(readFileSync(join(slug, "astra-result.json"), "utf8")).final_message).toBe("complete");
    },
    async spawnRemote() {
      if (mode === "error") throw new Error("launch failed");
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      if (mode === "success" || mode === "stderr") {
        // Real SSH events arrive after the caller awaits spawnRemote and installs its listeners.
        setImmediate(() => {
          child.stdout.end();
          if (mode === "stderr") child.stderr.write("x".repeat(380) + " GRAPH_TOKEN=synthetic-private-value\n");
          child.stderr.end();
          child.emit("exit", mode === "stderr" ? 1 : 0, null);
        });
        return child;
      }
      // A child that never reaps. Shorten only the escalation timers.
      const schedule = globalThis.setTimeout;
      globalThis.setTimeout = ((fn, ms, ...args) =>
        schedule(fn, ms === 10000 ? 10 : ms === 5000 ? 5 : ms, ...args)) as typeof setTimeout;
      if (mode === "orphan") Object.defineProperty(process, "ppid", { value: 1 });
      else setImmediate(() => process.emit("SIGTERM", "SIGTERM"));
      return child;
    },
  }));
  const { default: main, reattach } = await import("./CodexProgress");
  if (resumeId) process.exit(await reattach(resumeId));
  const code = await main(["--slug", mode, "--cwd", root, "--runner", "claude", "--host", "test", "--broker", "openai", "--prompt", "check",
    ...(worktree ? ["--worktree"] : []), ...(oom ? ["--oom-retry"] : [])]);
  if (mode === "success") await main(["--slug", "next", "--cwd", "relative"]);
  process.exit(code);
}

function expectedCaps(mode: string) {
  if (mode.startsWith("oom-")) return { memoryMax: String(27 * 1024 ** 3), cpuQuota: mode === "oom-root" ? "300%" : "800%" };
  return mode === "package" ? { memoryMax: "10G", cpuQuota: "800%" } : { memoryMax: "5G", cpuQuota: "300%" };
}

if (process.argv[2] === "--result-fixture") {
  await runFixture(process.argv[3], process.argv[4], process.argv[5]);
} else {
  const launch = (mode: string, dir: string, id?: string) =>
    Bun.spawnSync([process.execPath, import.meta.path, "--result-fixture", mode, dir, ...(id ? [id] : [])], {
      env: { HOME: dir, LIFEOS_DISPATCH_ID: "test", CLAUDE_CODE_SESSION_ID: "session" },
      stdout: "pipe", stderr: "pipe", timeout: 4000,
    });
  for (const mode of ["success", "error", "signal", "orphan"]) {
    test(`CodexProgress stamps drained broker losses on ${mode} exit`, () => {
      const dir = mkdtempSync(join(import.meta.dir, ".progress-test-"));
      try {
        const child = launch(mode, dir);
        const stderr = child.stderr.toString();
        expect(child.exitCode, stderr).toBe(mode === "success" ? 0 : 1);
        expect(stderr).toContain("broker row refused");
        expect(stderr).toContain("append failed");
        const result = (slug: string) => readFileSync(join(dir, "MEMORY", "WORK", slug, "astra-result.json"), "utf8");
        const line = result(mode);
        expect(JSON.parse(line)).toMatchObject({ verdict: mode === "success" ? "success" : "error", session_id: "session", agent_id: null, broker_rows_lost: 2 });
        if (mode === "success") {
          const next = result("next");
          expect(JSON.parse(next)).toMatchObject({ verdict: "refused", broker_rows_lost: 0 });
          expect(child.stdout.toString()).toBe(line + next);
        } else {
          expect(child.stdout.toString()).toBe(line);
        }
      } finally {
        rmSync(dir, { recursive: true });
      }
    });
  }
  test("a failure reason redacts stderr before it clips it", () => {
    const dir = mkdtempSync(join(import.meta.dir, ".progress-test-"));
    try {
      const { reason } = JSON.parse(launch("stderr", dir).stdout.toString());
      expect(reason).toContain("Claude Code exited 1: xxx");
      expect(reason).not.toContain("synthe");
    } finally { rmSync(dir, { recursive: true }); }
  });
  test("a repeated staging error publishes a terminal failure and retires the checkpoint", () => {
    const mode = "stage-error", dir = mkdtempSync(join(import.meta.dir, ".progress-test-"));
    try {
      const slug = join(dir, "MEMORY", "WORK", mode);
      const path = join(slug, "fleet-run.json"), result = join(slug, "astra-result.json");
      expect(JSON.parse(launch(mode, dir).stdout.toString()).verdict).toBe("detached");
      expect(existsSync(result)).toBe(false);
      const second = launch(mode, dir, JSON.parse(readFileSync(path, "utf8")).runId);
      expect(second.exitCode).toBe(1);
      expect(JSON.parse(second.stdout.toString())).toMatchObject({ verdict: "error", stagingFailed: true, reason: expect.stringContaining("linking dependencies failed (exit 2)") });
      expect(readFileSync(result, "utf8")).toBe(second.stdout.toString());
      expect(existsSync(path)).toBe(false);
      expect(existsSync(path + ".brief")).toBe(false);
    } finally { rmSync(dir, { recursive: true }); }
  });
  for (const mode of ["package", "unmatched", "oom-row", "oom-default", "oom-root"]) {
    test(`worktree ${mode} keeps caps and source when renewing admission after interrupted staging`, () => {
      const dir = mkdtempSync(join(import.meta.dir, ".progress-test-"));
      try {
        const slug = join(dir, "MEMORY", "WORK", mode);
        const first = launch(mode, dir);
        expect(JSON.parse(first.stdout.toString()).verdict, first.stderr.toString()).toBe("detached");
        const record = JSON.parse(readFileSync(join(slug, "fleet-run.json"), "utf8"));
        const caps = expectedCaps(mode);
        expect(record.caps).toEqual(caps);
        const second = launch(mode, dir, record.runId);
        expect(second.exitCode, second.stderr.toString()).toBe(0);
        const events = readFileSync(join(slug, "astra-events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        expect(events.find(e => e.type === "fleet.worker.toolchain")).toMatchObject({ runId: record.runId, note: "Using the box default toolchain." });
        const placed = events.filter(e => e.type === "fleet.worker.placed");
        expect(placed).toHaveLength(2);
        for (const event of placed) expect(event).toMatchObject({ caps, caps_source: mode.startsWith("oom-") ? "oom-retry" : mode === "package" ? "package:pkg" : "machine" });
      } finally {
        rmSync(dir, { recursive: true });
      }
    });
  }
  for (const mode of ["disconnect", "SIGINT", "SIGTERM", "SIGHUP", "staging"]) {
    test(`Linux ${mode} drains and retains broker losses through reattach`, () => {
      const dir = mkdtempSync(join(import.meta.dir, ".progress-test-"));
      try {
        const slug = join(dir, "MEMORY", "WORK", mode);
        const path = join(slug, "fleet-run.json"), result = join(slug, "astra-result.json");
        const first = launch(mode, dir);
        expect(first.exitCode, first.stderr.toString()).toBe(1);
        expect(JSON.parse(first.stdout.toString())).toMatchObject({ verdict: "detached", broker_rows_lost: 2 });
        expect(existsSync(result)).toBe(false);
        const record = JSON.parse(readFileSync(path, "utf8"));
        expect(record.brokerRowsLost).toBe(2);
        const second = launch(mode, dir, record.runId);
        expect(second.exitCode, second.stderr.toString()).toBe(0);
        // Reattach of a brokered run always starts a fresh broker, which loses two more rows during drain.
        expect(JSON.parse(second.stdout.toString())).toMatchObject({ verdict: "success", broker_rows_lost: 4 });
        expect(readFileSync(result, "utf8")).toBe(second.stdout.toString());
        expect(existsSync(path)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true });
      }
    });
  }
}

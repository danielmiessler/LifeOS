// This source snapshot omits the surrounding LifeOS install. Isolate those edges only in tests.
import { mock, spyOn } from "bun:test";
import { closeSync, existsSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// The identity reader only needs parse when the surrounding install lacks its YAML dependency.
try { Bun.resolveSync("yaml", import.meta.dir); } catch { mock.module("yaml", () => Bun.YAML); }

if (!existsSync(join(import.meta.dir, "../../TOOLS/Invariant.ts"))) {
  class InvariantViolation extends Error {}
  const assertions = () => ({
    InvariantViolation,
    invariant(ok: unknown, why: string) { if (!ok) throw new InvariantViolation(why); },
  });
  mock.module("../../TOOLS/Invariant.ts", assertions);
  mock.module("../../TOOLS/Invariant", assertions);
  const lifeosDirFor = () => process.env.LIFEOS_DIR ?? join(homedir(), ".claude", "LIFEOS");
  mock.module("../../TOOLS/Paths", () => ({
    lifeosDirFor, lifeosPath: (...p: string[]) => join(lifeosDirFor(), ...p),
    defaultClaudeDir: (home: string) => join(home, ".claude"), getClaudeDir: () => join(lifeosDirFor(), ".."),
    claudeDirFor: () => join(lifeosDirFor(), ".."), expandPathFrom: (p: string) => p,
  }));
  mock.module("../../TOOLS/LifeosConfig", () => ({ loadLifeosConfig: () => ({ paths: {}, integrations: {} }) }));
  mock.module("../../TOOLS/CodexUsage", () => ({ normalizeApi: JSON.parse }));
}
if (!existsSync(join(import.meta.dir, "../../../hooks/lib/egress-shapes.ts"))) {
  const shapes = [/ghp_[A-Za-z0-9]{36}/, /sk-ant-[A-Za-z0-9_-]{20,}/];
  mock.module("../../../hooks/lib/egress-shapes", () => ({
    redactSecretValues: (s: string) => shapes.reduce((out, re) => out.replace(re, "[redacted]"), s)
      .replace(/(\bpassword\s*[:=]\s*)\S+/gi, "$1[REDACTED]"),
    SECRET_VALUE_SHAPES: shapes, firstSecretShape: (s: string) => shapes.find(re => re.test(s)) ?? null,
  }));
}

if (!existsSync(join(import.meta.dir, "../../PULSE/endpoint.ts"))) {
  mock.module("../../PULSE/endpoint", () => ({ PULSE_BASE: "http://invalid.test" }));
}
if (!existsSync(join(import.meta.dir, "../../TOOLS/models.ts"))) {
  mock.module("../../TOOLS/models", () => ({ CROSS_VENDOR: { astra: "test-model" } }));
  mock.module("../../TOOLS/Env", () => ({ parseEnv: () => ({}) }));
  mock.module("../../TOOLS/CodexObserved", () => ({ summarize: (s: string) => s, observeRun: () => ({ observed: null }), appendRun() {} }));
  mock.module("../../../hooks/lib/route-label", () => ({ agentLaneTag: String, laneLabel: String }));
  mock.module("../../TOOLS/lib/ModelUse", () => ({ recordModelUse() {} }));
  mock.module("../../TOOLS/lib/WorkerRun", () => ({
    baseCommit: () => null, recordWorkerRun: () => "skipped", codexTokens: () => null,
    checksStatus: () => null, checkRuns: () => [], fleetChecks: () => [],
  }));
}

// The display hook imports Replay core, which is absent even in snapshots with TOOLS installed.
if (process.env.FLEET_TEST_OFFLINE || !existsSync(join(import.meta.dir, "../../TOOLS/models.ts"))) {
  mock.module("../../../hooks/lib/herdr-tabs", () => ({ reportHerdrWorker() {} }));
}
if (process.env.FLEET_TEST_OFFLINE) spyOn(globalThis, "fetch").mockResolvedValue(Response.json({}));

// Exercise the actual broker handler without a listener, a provider account or Replay storage.
if (process.env.FLEET_TEST_OFFLINE && process.env.TEST_BROKER) {
  const box = process.env.BOX!, phase = process.env.TEST_BROKER;
  // Bun's subprocess stdin uses a socket pair that a networkless Linux sandbox can refuse.
  // A FIFO still gives the fake SSH follower EOF on SIGKILL, which the recovery tests exercise.
  if (process.platform === "linux") {
    const spawn = Bun.spawn.bind(Bun);
    spyOn(Bun, "spawn").mockImplementation(((argv: string[], options: Bun.SpawnOptions) => {
      if (argv[0] !== "ssh" || options?.stdin !== "pipe") return spawn(argv, options);
      const fifo = join(box, "ssh-input-" + crypto.randomUUID());
      if (Bun.spawnSync(["mkfifo", fifo]).exitCode !== 0) throw new Error("cannot create test SSH input");
      const child = spawn(["/bin/sh", "-c", 'exec "$@" < "$0"', fifo, ...argv], { ...options, stdin: "ignore" });
      const writer = openSync(fifo, "w");
      unlinkSync(fifo);
      void child.exited.finally(() => closeSync(writer));
      return Object.defineProperty(child, "stdin", { value: { write: (data: string) => writeSync(writer, data), flush() {} } });
    }) as typeof Bun.spawn);
  }
  mock.module("../../TOOLS/lib/EnvKeys", () => ({ envKeys: () => ({ GEMINI_API_KEY: "offline" }), envFileValues: () => ({}) }));
  mock.module("../../REPLAY/index", () => ({ append: () => ({ ok: phase === "interrupted" }) }));
  if (phase === "interrupted") {
    spyOn(globalThis, "fetch").mockImplementation((async url => {
      if (String(url).endsWith("/models/pending")) {
        writeFileSync(join(box, "called-interrupted"), "dispatched");
        return new Promise<Response>(() => {});
      }
      return Response.json({});
    }) as typeof fetch);
  }
  spyOn(Bun, "serve").mockImplementation(options => {
    const handle = options.fetch as (req: Request) => Promise<Response>;
    const poll = setInterval(async () => {
      if (!existsSync(join(box, "ready-" + phase))) return;
      clearInterval(poll);
      const root = join(box, "fleet", "worker"), dir = join(root, readdirSync(root)[0]!);
      const file = join(dir, "broker", "grant");
      const [grant, port] = readFileSync(file, "utf8").split("\n");
      if (port && !readFileSync(join(box, "forwards"), "utf8").trim().split("\n").at(-1)?.startsWith("127.0.0.1:" + port + ":")) {
        throw new Error("installed port differs from the SSH forward");
      }
      const call = (path: string) => handle(new Request("http://127.0.0.1" + path, { method: "POST", headers: { "x-fleet-grant": grant } }));
      await call("/gemini/v1beta/models/test");
      if (phase === "interrupted") {
        await call("/gemini/v1beta/models/pending");
        throw new Error("interrupted call unexpectedly finished");
      }
      if (phase === "resume") {
        const record = readFileSync(join(process.env.LIFEOS_DIR!, "MEMORY", "WORK", "test", "fleet-run.json"), "utf8");
        if (record.includes(grant) || (statSync(file).mode & 0o777) !== 0o600) throw new Error("unsafe grant rotation");
        await call("/openai/v1/responses");
        const now = spyOn(Date, "now").mockReturnValue(Number(readFileSync(join(dir, "broker", "deadline"), "utf8")));
        try { await call("/gemini/v1beta/models/test"); } finally { now.mockRestore(); }
      }
      writeFileSync(join(box, "called-" + phase), Bun.SHA256.hash(grant, "hex"));
    }, 10);
    return { port: phase === "resume" ? 32112 : 32111, stop() { clearInterval(poll); } } as unknown as Bun.Server<unknown>;
  });
}

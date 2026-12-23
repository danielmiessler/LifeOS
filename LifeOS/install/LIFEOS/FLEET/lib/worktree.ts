import { readFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { FLEET_PATH } from "./probe";
import { bareDir, checkLimits, packageSizing, registeredProject, repoChecks, repoTestData, worktreeAddCommand, type GitSource } from "./repo";
import { sshTransport } from "./roster";
import { DEPS_CACHE_BYTES } from "./retention";
import { depsCommand, gcCommand, leaseCommand, setupCommand, toolchainCommand } from "./toolchain";
import { executionBudgetMs, workerWaitMs } from "../jobs/check-recipe";
import type { Transport } from "./types";
import type { WorkerHost } from "./placement";
import { holdPrime, liveLeases, readLeases, reserveHost, releaseLease } from "./leases";
import { runCaps } from "./run-caps";
import type { CheckResult } from "../jobs/claude-play";

/** The box-side layout for one run, under Fleet's own folder so fleet clean and the leftover probe see it (ISC-14). */
export function remoteDir(id: string): string {
  invariant(typeof id === "string" && RUN_ID.test(id), "invalid Fleet run id");
  return `"$HOME/fleet/worker/${id}"`;
}
/** Stops a reset or teardown from following a linked $HOME/fleet or worker folder outside Fleet. */
export const LINK_GUARD = `if [ -L "$HOME/fleet" ] || [ -L "$HOME/fleet/worker" ]; then echo "refusing: a fleet folder is a link" >&2; exit 3; fi`;
export const RUN_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,120}$/;

export async function pipe(transport: Transport, host: WorkerHost, command: string, input?: Uint8Array, timeoutMs = 600_000): Promise<{ code: number; out: Uint8Array; err: string }> {
  const { argv, env } = transport(host, command);
  const p = Bun.spawn(argv, { stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, out: new Uint8Array(out), err };
}
export const must = (r: { code: number; err: string }, what: string) => { if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${r.err.trim().slice(-300)}`); };

export const PLAYWRIGHT_FILE = join(import.meta.dir, "..", "jobs", "playwright.ts");
export const PLAY_FILE = join(import.meta.dir, "..", "jobs", "worker-play.ts");
/** The box-side supervisor for a Claude Code run: the same lifeline, inside the OS sandbox (ISC-125). */
export const CLAUDE_PLAY_FILE = join(import.meta.dir, "..", "jobs", "claude-play.ts");
/** claude-play.ts imports this from beside itself on the box for the run's subscription inference endpoint. */
export const INFERENCE_ENDPOINT_FILE = join(import.meta.dir, "..", "jobs", "inference-endpoint.ts");
/** claude-play.ts imports this from beside itself on the box: what its checks judge. */
export const CHECK_SCOPE_FILE = join(import.meta.dir, "..", "jobs", "check-scope.ts");
/** Both play scripts import this from beside themselves on the box: a Mac-held account's credential out of the spec. */
export const RUN_CREDENTIAL_FILE = join(import.meta.dir, "..", "jobs", "run-credential.ts");
export async function prepareWorktree(t: Transport, host: WorkerHost, id: string, fallback?: GitSource["defaultPins"],
  defaultBranch?: string, onToolchain?: (note: string) => void) {
  // The repo's own toolchain, setup and warm deps run here, outside the agent's sandbox, before the agent starts.
  // Setup runs before the deps are linked: the linked files are the shared master's inodes, which setup could change.
  const home = await pipe(t, host, `printf %s "$HOME"`);
  must(home, "reading the box's home folder");
  const runDir = `${new TextDecoder().decode(home.out)}/fleet/worker/${id}`;
  invariant(/^\/[A-Za-z0-9._\/-]+$/.test(runDir), `unexpected run folder on the box: ${runDir}`);
  const tools = await pipe(t, host, `export PATH=${FLEET_PATH}; ${toolchainCommand(runDir, { fallback: fallback?.pins })}`, undefined, 1_200_000);
  if (new TextDecoder().decode(tools.out).startsWith("fallback\n")) {
    const source = fallback ? `pins from origin/${defaultBranch} at ${fallback.commit}` : "the box default toolchain";
    onToolchain?.(`Checkout lacks Node/npm pins. Using ${source}.`);
  }
  must(tools, "fetching the repo's Node and npm");
  for (const [cmd, what, ms] of [[setupCommand(runDir), "running the repo's .fleet/setup.sh", 1_200_000], [depsCommand(runDir), "linking the repo's dependencies", 2_400_000], [gcCommand(DEPS_CACHE_BYTES), "trimming finished runs and caches", 600_000]] as const) {
    must(await pipe(t, host, `export PATH=${FLEET_PATH}; ${cmd}`, undefined, ms), what);
  }
  return runDir;
}

export async function primeChecks(host: WorkerHost, slug: string, transport: Transport = sshTransport, file?: string) {
  const { key, url } = registeredProject(slug, file);
  const checks = repoChecks(url, file).filter(c => c.caches);
  invariant(checks.length, "No cached checks configured for " + slug);
  const limits = checkLimits(url, host.name, file), testData = repoTestData(url, file);
  const read =await pipe(transport, host, `git -C ${bareDir(key)} rev-parse --verify 'refs/fleet/synced^{commit}'`);
  must(read, "reading the synced base for " + slug);
  const base = new TextDecoder().decode(read.out).trim();
  invariant(/^[a-f0-9]{40}$/.test(base), "Invalid synced base");
  const start = Date.now();
  const results: (CheckResult & { log: string })[] = [];
  const sizingFor = packageSizing(url, file);
  const { followUnit, unitArgv, unitRuntimeSeconds, unitStateCommand } = await import("./unit");
  const item = `prime/${host.name}/${key}`;
  const prior = liveLeases(readLeases(), Date.now()).find(l => l.item === item);
  if (prior?.prime) {
    const status = await pipe(transport, host, unitStateCommand(prior.prime.unit));
    if (status.code === 0 && ["finished", "gone"].includes(new TextDecoder().decode(status.out).trim())) releaseLease(prior.id);
  }
  for (const check of checks) {
    const sub = check.package ?? (check.when?.length === 1 ? check.when[0] : undefined);
    const sizing = sizingFor(sub ?? ".");
    const id = "prime-" + crypto.randomUUID(), d = remoteDir(id), git = { key, base };
    const reserved = await reserveHost(host.name, { ...sizing, runner: "prime", linuxOnly: true, transport,
      item, pid: process.pid });
    if (!reserved.ok) throw new Error(reserved.reason);
    const lease = reserved.lease;
    invariant(lease, "prime needs a placement lease");
    let phase: "claim" | "setup" | "detached" | "finished" = "claim";
    const workerLog = `~/fleet/worker/${id}/check.log`, savedLog = `~/fleet/${id}/check.log`;
    const cleanup = async (keepLog: boolean) => {
      const result = await pipe(transport, host, `set -e; ${LINK_GUARD}; d=${d}; b=${bareDir(key)}
        if [ -d "$d/work" ]; then git -C "$b" worktree remove --force "$d/work"; fi
        ${keepLog ? `logs="$HOME/fleet/${id}"
        mkdir -m 700 "$logs"
        for f in check.log out.jsonl err.log unit.result exit unit-fault; do
          if [ -f "$d/$f" ]; then ln "$d/$f" "$logs/"; fi
        done` : ""}
        rm -rf "$d"`).catch(() => null);
      if (result?.code === 0) return true;
      if (keepLog && (await pipe(transport, host, `test -f "$HOME/fleet/${id}/check.log"`).catch(() => null))?.code === 0) return true;
      console.warn(`${id}: cleanup on ${host.name} failed. Run fleet clean to retry.`);
      return false;
    };
    try {
      const linux = reserved.host.linux;
      invariant(linux, "prime needs an enrolled Linux worker");
      const caps = runCaps(sizing.packageCaps ?? linux.caps, linux.machine);
      must(await pipe(transport, host, `set -e; umask 077; ${LINK_GUARD}; export PATH=${FLEET_PATH}
        ${gcCommand(DEPS_CACHE_BYTES)}
        mkdir -p "$HOME/fleet/worker"; mkdir ${d}`), "claiming the prime folder");
      phase = "setup";
      must(await pipe(transport, host, `set -e; umask 077; export PATH=${FLEET_PATH}; d=${d}; ${leaseCommand('"$d"')}
        : > "$d/prime"; mkdir "$d/home" "$d/tmp"; : > "$d/check.log"; ${worktreeAddCommand("$d", git)}`), "checking out the synced base");
      await prepareWorktree(transport, host, id);
      await stageClaudeSupervisor(host, id, transport);
      await stageCaps(host, id, transport);
      const spec = { prime: true, checks: [check], git, limits, unit: true, caps, agentMs: workerWaitMs, ...(testData.length && { testData }) };
      await writeRunSpec(host, id, Buffer.from(JSON.stringify(spec)), transport);
      const budget = executionBudgetMs(spec.checks);
      const launch = unitArgv(id, spec, budget, caps);
      const output: Buffer[] = [];
      holdPrime(lease.id, id, unitRuntimeSeconds(spec.agentMs, budget));
      phase = "detached";
      const end = await followUnit(host, id, 0, lines => output.push(lines), { poll: launch }, transport);
      phase = end.neverLaunched ? "setup" : "finished";
      if (end.code || end.fault) throw new Error(`${id}: ${end.fault ?? "exit " + end.code} ${end.stderrTail}`);
      const ran = JSON.parse(Buffer.concat(output).toString()) as CheckResult[];
      invariant(Array.isArray(ran) && ran.length, "No checks reported by prime");
      const log = await cleanup(true) ? savedLog : workerLog;
      results.push(...ran.map(check => ({ ...check, log })));
    } catch (error) {
      if (phase === "detached") throw new Error(`${error}. ${id} may still be running on ${host.name}. Log at ${workerLog}`);
      if (phase === "finished") throw new Error(`${error}. Log on ${host.name} at ${workerLog}`);
      if (phase === "setup") await cleanup(false);
      throw error;
    } finally {
      if (phase !== "detached") {
        try { releaseLease(lease.id); }
        catch (error) { console.warn(`${id}: could not release the placement lease: ${error}`); }
      }
    }
  }
  return { base, checks: results, ms: Date.now() - start };
}

export async function stageCaps(host: WorkerHost, id: string, transport: Transport) {
  must(await pipe(transport, host, `d=${remoteDir(id)}; cat > "$d/run-caps.ts"`, readFileSync(join(import.meta.dir, "run-caps.ts"))), "writing the cap check");
}

export async function writeRunSpec(host: WorkerHost, id: string, bytes: Uint8Array, transport: Transport) {
  const cmd = `set -e; umask 077; cd ${remoteDir(id)}; cat >spec.tmp; chmod 600 spec.tmp; mv spec.tmp spec.json`;
  must(await pipe(transport, host, cmd, bytes), "writing the private run spec");
}

export async function stageCheckModules(host: WorkerHost, d: string, transport: Transport) {
  for (const [name, file] of [
    ["check-scope.ts", CHECK_SCOPE_FILE],
    ["task-runner.json", join(import.meta.dir, "../jobs/task-runner.json")],
    ["check-recipe.ts", join(import.meta.dir, "../jobs/check-recipe.ts")],
    ["KernelLockHandle.ts", join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts")],
  ] as const) {
    must(await pipe(transport, host, `d=${d}; cat > "$d/${name}"`, readFileSync(file)), "writing " + name);
  }
}

export async function stageClaudeSupervisor(host: WorkerHost, id: string, transport: Transport = sshTransport) {
  const d = remoteDir(id);
  await stageSandboxModules(host, id, transport);
  must(await pipe(transport, host, `d=${d}; cat > "$d/play.ts"`, readFileSync(CLAUDE_PLAY_FILE)), "writing the supervisor");
}

/** Shared by the Claude supervisor and command-play, which imports its sandbox. */
export async function stageSandboxModules(host: WorkerHost, id: string, transport: Transport) {
  const d = remoteDir(id);
  must(await pipe(transport, host, `d=${d}; cat > "$d/playwright.ts"`, readFileSync(PLAYWRIGHT_FILE)), "writing browser discovery");
  must(await pipe(transport, host, `d=${d}; cat > "$d/inference-endpoint.ts"`, readFileSync(INFERENCE_ENDPOINT_FILE)), "writing the inference endpoint");
  await stageCheckModules(host, d, transport);
  must(await pipe(transport, host, `d=${d}; cat > "$d/run-credential.ts"`, readFileSync(RUN_CREDENTIAL_FILE)), "writing the credential handoff");
}

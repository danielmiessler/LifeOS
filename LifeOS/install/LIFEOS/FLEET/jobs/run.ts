/**
 * The coordinator: one loop over plain SSH (Fleet ISA F4: ISC-10 to ISC-18).
 *
 * For each unit: build its payload here, copy the item's tree to a head once, copy the unit's own files, run the
 * adapter's bundle there with `play.ts`, read one `FLEET {json}` line back, and record it in the job's checkpoint.
 * Anything that goes wrong remotely plays the unit once more here. Fleet never names a job.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { gcCommand } from "../lib/toolchain";
import { DEPS_CACHE_BYTES, FINISHED_BYTES, LEASE_MINUTES } from "../lib/retention";
import { cannotPlay } from "./heads";
import { FLEET_PATH as HEAD_PATH, keepAwake } from "../lib/probe";
import { lifeosDir, sshTransport } from "../lib/roster";
import { beginUse } from "../lib/use";
import { leasesPath, releaseLease, startLocalLeaseHeartbeat, tryAcquireLocal } from "../lib/leases";
import { invariant } from "../../TOOLS/Invariant";
import { SECRET_VALUE_SHAPES } from "../../../hooks/lib/egress-shapes";
import type { Charge } from "../lib/leases";
import type { Sink } from "../lib/sink";
import type { Adapter, Bundle, FileBytes, HeadSpec, HeadsConfig, HeadStatus, InfraFault, Payload, Transport, Unit } from "../lib/types";

const PLAY_SOURCE = join(import.meta.dir, "play.ts");

// ── payload rule ─────────────────────────────────────────────────────────────────────────────────────────────
/** Example and template env files are documentation and may travel; every other env or credential file may not. */
export const ENV_TEMPLATE = /(^|\/)[^/]*\.env(\.[^/]*)?\.(example|sample|template|dist)$|(^|\/)\.env\.(example|sample|template|dist)$/i;
export const CREDENTIAL_NAMES = new RegExp([
  String.raw`(^|/)\.env(/|\.|$)`, String.raw`(^|/)[^/]+\.env$`, String.raw`(^|/)[^/]+\.env\.[^/]+$`, String.raw`(^|/)\.envrc$`, String.raw`(^|/)\.dev\.vars(\.|$)`,
  String.raw`(^|/)claude-oauth-token$`, String.raw`(^|/)\.git-credentials$`, String.raw`(^|/)\.netrc$`, String.raw`(^|/)\.pypirc$`, String.raw`(^|/)\.htpasswd$`,
  String.raw`(^|/)id_(rsa|dsa|ecdsa|ed25519)(\.|$)`, String.raw`\.(key|p8|p12|pem|pfx|keystore|jks)$`,
  String.raw`(^|/)[^/]*(service[-_]?account|adminsdk|client_secret)[^/]*\.json$`, String.raw`(^|/)(credentials|secrets)(\.json|\.ya?ml)?$`,
].join("|"), "i");
export const PRIVATE_PATHS = /(^|\/)(LIFEOS\/USER|LIFEOS\/MEMORY|\.config\/LIFEOS)(\/|$)|^(USER|MEMORY)(\/|$)/i;

/** Why a payload path is malformed (an adapter bug, never a head fault), or null. */
function pathFault(p: string): string | null {
  return normalize(p) === p && p.length > 0 && !p.startsWith("/") && !p.split("/").includes("..") ? null : `unsafe payload path ${JSON.stringify(p)}`;
}

/** Why a payload may not leave the coordinator, or null. Refusing errs toward playing the unit here. */
export function payloadRefusal(p: Pick<Payload, "tree" | "answerKey">): string | null {
  const decoder = new TextDecoder();
  for (const part of [p.tree, p.answerKey]) {
    const seen = new Set<string>();
    for (const f of part) {
      const bad = pathFault(f.path);
      if (bad) return bad;
      if (seen.has(f.path)) return `payload path ${f.path} appears twice`;
      seen.add(f.path);
      if (CREDENTIAL_NAMES.test(f.path) && !ENV_TEMPLATE.test(f.path)) return `credential-named file ${f.path}`;
      if (PRIVATE_PATHS.test(f.path)) return `USER or MEMORY path ${f.path}`;
      const contents = decoder.decode(f.bytes);
      if (SECRET_VALUE_SHAPES.some((shape) => shape.test(contents))) return `credential-shaped contents in ${f.path}`;
    }
  }
  return null;
}

function safePath(p: string): string {
  invariant(pathFault(p) === null, `unsafe payload path ${JSON.stringify(p)}`);
  return p;
}

function writeDir(dir: string, files: FileBytes[]): void {
  for (const f of files) {
    const full = join(dir, safePath(f.path));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.bytes, { flag: "wx" });
  }
}

/** Fleet's own content hash of a tree: paths, sizes and bytes, in path order. */
export function treeHash(files: FileBytes[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(f.path); h.update("\0"); h.update(String(f.bytes.length)); h.update("\0"); h.update(f.bytes);
  }
  return h.digest("hex");
}

// ── transport ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Pipes a tar of `dir` into `command` on the head. */
async function tarTo(transport: Transport, head: HeadSpec, dir: string, command: string): Promise<void> {
  const tar = Bun.spawn(["tar", "-cf", "-", "-C", dir, "."], { stdout: "pipe", stderr: "pipe" });
  const { argv, env } = transport(head, command);
  const ssh = Bun.spawn(argv, { stdin: tar.stdout, stdout: "ignore", stderr: "pipe", env: { ...process.env, ...env } });
  const [tc, sc, err] = await Promise.all([tar.exited, ssh.exited, new Response(ssh.stderr).text()]);
  if (tc !== 0) throw new Error(`tar exited ${tc}`);
  if (sc !== 0) throw new Error(`copy to ${head.name} exited ${sc}: ${err.trim().slice(-300)}`);
}

/** Runs `command` on the head with stdin held open as the lifeline; resolves with stdout once the command exits. */
function runHeld(transport: Transport, head: HeadSpec, command: string, timeoutMs: number): Promise<{ code: number; out: string; err: string }> {
  const { argv, env } = transport(head, command);
  const p = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const timer = setTimeout(() => { try { p.stdin.end(); } catch { /* already closed */ } p.kill(); }, timeoutMs);
  return Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => {
    clearTimeout(timer);
    try { p.stdin.end(); } catch { /* already closed */ }
    return { code, out, err };
  });
}

/** A batch run's id: its unit and tree folders on a head are its own, so two batches never remove each other's files. */
export const newBatchId = (): string => randomBytes(6).toString("hex");
const BATCH_ID = /^[a-f0-9]{12}$/;
const batchDirs = (batch: string) => {
  invariant(BATCH_ID.test(batch), `batch id ${JSON.stringify(batch)} is not ${BATCH_ID}`);
  return { units: `$HOME/fleet/u/${batch}`, trees: `$HOME/fleet/trees/${batch}` };
};
const putTreeCommand = (batch: string, hash: string) =>
  `set -e; R="${batchDirs(batch).trees}"; mkdir -p "$R"; d="$R/${hash}"; if [ -d "$d" ]; then cat >/dev/null; exit 0; fi; ` +
  `t=$(mktemp -d "$R/.in.XXXXXX"); tar -xf - -C "$t"; if [ -d "$d" ]; then rm -rf "$t"; else mv "$t" "$d"; fi`;
const putUnitCommand = (batch: string, dir: string) => `set -e; u="${batchDirs(batch).units}/${dir}"; rm -rf "$u"; mkdir -p "$u"; tar -xf - -C "$u"`;
const playCommand = (batch: string, dir: string, hash: string) =>
  `export PATH=${HEAD_PATH}; u="${batchDirs(batch).units}/${dir}"; ${keepAwake(`bun "$u/play.ts" "$u" "${batchDirs(batch).trees}/${hash}"`)}`;
/**
 * One batch run's own folders only: another batch on the same head keeps its units and trees, and worker runs under
 * $HOME/fleet/worker belong to other coordinators' live runs. A batch interrupted before its own clean leaves its
 * folders to `fleet clean`.
 */
export const batchCleanCommand = (batch: string): string => { const d = batchDirs(batch); return `rm -rf "${d.units}" "${d.trees}"`; };
/** How long a worker run's lease protects its folder from `fleet clean` once its supervisor is gone (staging to handback). */
export { LEASE_MINUTES };
/**
 * Keep live, leased and recoverable runs. Apply the retention budgets to completed runs and caches.
 * Run under /bin/sh whatever the login shell, so the login shell's glob rules never apply; hidden names and dangling links
 * are covered. A failed removal fails the command. Refuses when $HOME/fleet or its worker folder is a link, so nothing outside Fleet is touched.
 */
export function cleanCommand(results = FINISHED_BYTES): string {
  const script = [
    `F="$HOME/fleet"; W="$F/worker"`,
    `if [ -L "$F" ] || [ -L "$W" ]; then echo "refusing: $F or $W is a link" >&2; exit 3; fi`,
    `export PATH="$HOME/.bun/bin:$PATH"`,
    `if [ -d "$F" ]; then find "$F" -mindepth 1 -maxdepth 1 ! -name worker -exec rm -rf {} + || exit 4; fi`,
    // Globs (under /bin/sh) hand each name over whole: a newline in a name never splits it into a second path.
    `rc=0; if [ -d "$W" ]; then for d in "$W"/* "$W"/.[!.]* "$W"/..?*; do [ -e "$d" ] || [ -L "$d" ] || continue`,
    `  if [ -d "$d" ] && [ ! -L "$d" ]; then`,
    // Let retention distinguish a finished unit from a recoverable interruption.
    `    if [ -f "$d/ended" ] || [ -f "$d/exit" ] || [ -f "$d/unit.result" ] || [ -f "$d/out.jsonl" ] || { [ -f "$d/spec.json" ] && [ -f "$d/run-caps.ts" ]; }; then continue; fi`,
    `    p=$(cat "$d/play.pid" 2>/dev/null); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "kept live run \${d##*/}"; continue; fi`,
    `    if [ -n "$(find "$d/lease" -mmin -${LEASE_MINUTES} 2>/dev/null)" ]; then echo "kept leased run \${d##*/}"; continue; fi`,
    `    [ -d "$d" ] && find "$d" -type d -exec chmod u+rwx {} + 2>/dev/null`,
    `  fi`,
    `  rm -rf "$d" || rc=5`,
    `done; fi`,
    `if command -v bun >/dev/null || [ -d "$HOME/fleet-cache" ]; then ${gcCommand(DEPS_CACHE_BYTES, undefined, results, undefined, true)} || rc=6; fi`,
    `[ -d "$HOME/fleet-repos" ] && find "$HOME/fleet-repos" -mindepth 1 -maxdepth 1 -type d -name "*.git" -exec git -C {} worktree prune \\;`,
    `rmdir "$W" "$F" 2>/dev/null; exit $rc`,
  ].join("\n");
  return `/bin/sh -c '${script.replace(/'/g, `'\\''`)}'`;
}
export const CLEAN_COMMAND = cleanCommand();

// ── the run ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface RunOptions {
  /** This run's batch id (newBatchId); a fresh one when absent. */
  batch?: string;
  self?: string;
  local: number;              // units the coordinator plays at once; fallbacks still play here at 0
  /** When given, a local slot takes a unit only while this says yes, and waits otherwise; a playing unit finishes (ISC-54). */
  localGate?: () => boolean;
  localLeasePath?: string;
  transport?: Transport;
  statuses: HeadStatus[];     // each head's status at run start, from `fleet check`
  unitTimeoutMs?: number;
  sink?: Sink;
  log?: string;               // a JSONL file of one row per unit result (ISC-17's report reads it)
  say?: (s: string) => void;
  /** Whether a head is in trouble now (ISC-249); a slot re-asks before each unit, and once it says yes that head takes no
   *  more units for the rest of this run. */
  troubled?: (head: string) => string | null;
  /** Charges one unit against a machine's load ceiling before it starts: a head by name,
   *  this machine by `self`. A refused slot takes no more units this run; the slots already charged carry the queue. */
  charge: (machine: string | undefined) => Charge;
}

export interface RunSummary { units: number; recorded: number; remote: Record<string, number>; local: number; fallbacks: number; faulted: string[]; unrecorded: string[] }

type Outcome = { ok: true; record: unknown; executedModel?: string } | { ok: false; reason: string; fault?: InfraFault };

export async function run(adapter: Adapter, cfg: HeadsConfig, o: RunOptions): Promise<RunSummary> {
  const transport = o.transport ?? sshTransport;
  const leasePath = o.localLeasePath ?? leasesPath();
  const say = o.say ?? ((s: string) => console.error(s));
  const statuses = o.statuses;
  const statusOf = new Map(statuses.map((s) => [s.name, s]));
  const event = (what: string, severity: "info" | "medium" | "high", title: string, meta: Record<string, string | number | boolean | null>) => {
    try { o.sink?.write({ what, severity, title, summary: title, dedupKey: `fleet:${what}:${JSON.stringify(meta)}`, meta }); }
    catch (e) { say(`fleet: Replay row for ${what} failed: ${String(e)}`); }
  };

  const live = cfg.heads.filter((h) => {
    const s = statusOf.get(h.name);
    if (s?.reachable && s.tools.bun) return true;
    say(`fleet: ${h.name} takes nothing this run: ${s?.error ?? (s?.reachable ? "no bun" : "unreachable")}`);
    event("head-down", "medium", `Fleet head ${h.name} is unreachable at run start`, { head: h.name, error: s?.error ?? null });
    return false;
  });
  const batch = o.batch ?? newBatchId();
  const batchClean = batchCleanCommand(batch);
  for (const h of live) await runHeld(transport, h, batchClean, 60_000);

  const bundle: Bundle = await adapter.bundle();
  // The bundle travels to every head, so it passes the same rule as a unit's payload (ISC-15): no credential-named file, no USER or MEMORY path.
  const bundleRefused = payloadRefusal({ tree: bundle.files, answerKey: [] });
  if (bundleRefused) throw new Error(`fleet: the job's bundle may not leave this machine: ${bundleRefused}`);
  const stageRoot = mkdtempSync(join(tmpdir(), "fleet-"));
  const bundleDir = join(stageRoot, "bundle");
  writeDir(bundleDir, bundle.files);

  const queue: Unit[] = await adapter.units();
  const fallback: { unit: Unit; reason: string }[] = [];
  const summary: RunSummary = { units: queue.length, recorded: 0, remote: {}, local: 0, fallbacks: 0, faulted: [], unrecorded: [] };
  const faulted = new Set<string>();
  const held = new Map<string, Set<string>>(live.map((h) => [h.name, new Set()]));      // head → groups whose tree it holds
  const trees = new Map<string, Promise<void>>();                                           // `${head}:${hash}` → upload
  const busy = new Map<string, number>(live.map((h) => [h.name, 0]));
  let inFlight = 0, headsRunning = 0;

  /** Records one result; a recorder that throws leaves the unit unrecorded and named, never aborts the run. */
  const record = (unit: Unit, rec: unknown, head: string, ms: number, viaFallback: boolean) => {
    const tools = head === "local" ? bundle.toolchain : { ...statusOf.get(head)?.tools, bundleCommit: bundle.toolchain.bundleCommit };
    try { adapter.record(unit, rec, { head, bundle: bundle.hash, toolchain: tools }); }
    catch (e) { say(`fleet: recording ${unit.id} from ${head} failed: ${String(e)}`); summary.unrecorded.push(unit.id); return; }
    summary.recorded++;
    if (head === "local") summary.local++; else summary.remote[head] = (summary.remote[head] ?? 0) + 1;
    if (o.log) {
      try { mkdirSync(dirname(o.log), { recursive: true }); appendFileSync(o.log, JSON.stringify({ at: new Date().toISOString(), unit: unit.id, head, ms, fallback: viaFallback }) + "\n"); }
      catch (e) { say(`fleet: run log write failed: ${String(e)}`); }
    }
    event("result", "info", `Fleet recorded ${unit.id} from ${head}`, { unit: unit.id, head, ms, fallback: viaFallback });
  };

  const playRemote = async (head: HeadSpec, unit: Unit): Promise<Outcome> => {
    let p: Payload;
    try { p = await adapter.payload(unit); }
    catch (e) {
      if ((e as { fleetLocalOnly?: unknown })?.fleetLocalOnly || (e as Error)?.name === "LocalOnly") return { ok: false, reason: `local only: ${(e as Error).message}` };
      return { ok: false, reason: `payload: ${String(e)}` };
    }
    const refusal = payloadRefusal(p);
    if (refusal) return { ok: false, reason: `payload refused: ${refusal}` };
    const hash = treeHash(p.tree);
    const key = `${head.name}:${hash}`;
    if (!trees.has(key)) {
      const up = (async () => {
        const dir = join(stageRoot, `tree-${randomBytes(6).toString("hex")}`);
        mkdirSync(dir);
        try { writeDir(dir, p.tree); await tarTo(transport, head, dir, putTreeCommand(batch, hash)); }
        finally { rmSync(dir, { recursive: true, force: true }); }
      })();
      trees.set(key, up);
      up.catch(() => trees.delete(key));
    }
    try { await trees.get(key); } catch (e) { return { ok: false, reason: `tree copy: ${String(e)}`, fault: { kind: "transport", detail: String(e) } }; }
    if (unit.group) held.get(head.name)?.add(unit.group);

    const name = `${unit.id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80)}.${randomBytes(4).toString("hex")}`;
    const dir = join(stageRoot, name);
    try {
      mkdirSync(join(dir, "key"), { recursive: true });
      writeDir(join(dir, "key"), p.answerKey);
      writeFileSync(join(dir, "unit.json"), JSON.stringify({ unit, entry: bundle.entry }));
      writeFileSync(join(dir, "play.ts"), readFileSync(PLAY_SOURCE));
      Bun.spawnSync(["cp", "-R", bundleDir, join(dir, "bundle")]);
      await tarTo(transport, head, dir, putUnitCommand(batch, name));
    } catch (e) { return { ok: false, reason: `unit copy: ${String(e)}`, fault: { kind: "transport", detail: String(e) } }; }
    finally { rmSync(dir, { recursive: true, force: true }); }

    const r = await runHeld(transport, head, playCommand(batch, name, hash), o.unitTimeoutMs ?? 2 * 60 * 60_000);
    const line = r.out.split("\n").reverse().find((l) => l.startsWith("FLEET "));
    if (!line) return { ok: false, reason: `no result (exit ${r.code}): ${r.err.trim().slice(-300)}` };
    let msg: { unit?: string; record?: unknown; executedModel?: string; fault?: InfraFault; error?: string };
    try { msg = JSON.parse(line.slice(6)); } catch { return { ok: false, reason: "result line is not JSON" }; }
    if (msg.fault) return { ok: false, reason: `head fault: ${msg.fault.kind}: ${msg.fault.detail}`, fault: msg.fault };
    if (msg.error) return { ok: false, reason: `unit error: ${msg.error.split("\n")[0]}` };
    if (msg.unit !== unit.id) return { ok: false, reason: `result names ${msg.unit}, the unit is ${unit.id}` };
    const own = adapter.unitFailure?.(unit, msg.record) ?? null;
    if (own) return { ok: false, reason: `unit's own failure: ${own}` };
    return { ok: true, record: msg.record, executedModel: msg.executedModel };
  };

  /** The next unit `head` can play, preferring one whose tree it already holds. */
  const takeFor = (head: HeadSpec): Unit | undefined => {
    const s = statusOf.get(head.name)!;
    const groups = held.get(head.name)!;
    let pick = -1;
    for (let i = 0; i < queue.length; i++) {
      if (cannotPlay(s, queue[i]!.needs)) continue;
      if (pick < 0) pick = i;
      if (queue[i]!.group && groups.has(queue[i]!.group!)) { pick = i; break; }
    }
    return pick < 0 ? undefined : queue.splice(pick, 1)[0];
  };

  const troubleSaid = new Set<string>(), refusalSaid = new Set<string>();
  const refused = (reason: string) => { if (!refusalSaid.has(reason)) { refusalSaid.add(reason); say(`fleet: a slot takes no more units this run: ${reason}`); } };
  const headSlot = async (head: HeadSpec) => {
    while (!faulted.has(head.name)) {
      // A head that fell into trouble mid-run takes no more units; the others and the local slots carry the queue.
      const trouble = o.troubled?.(head.name) ?? null;
      if (trouble) {
        if (!troubleSaid.has(head.name)) { troubleSaid.add(head.name); say(`fleet: ${head.name} takes no more units this run: ${trouble}`); }
        return;
      }
      const charged = o.charge(head.name);
      if (!charged.ok) { refused(charged.reason); return; }
      const unit = takeFor(head);
      if (!unit) { charged.release(); return; }
      inFlight++; busy.set(head.name, busy.get(head.name)! + 1);
      invariant(busy.get(head.name)! <= head.slots, `${head.name} runs more units than its ${head.slots} slots`);
      const t0 = Date.now();
      try {
        const out = await playRemote(head, unit);
        if (out.ok) record(unit, out.record, head.name, Date.now() - t0, false);
        else {
          say(`fleet: ${unit.id} on ${head.name} falls back to local: ${out.reason}`);
          fallback.push({ unit, reason: out.reason });
          summary.fallbacks++;
          if (out.fault && !faulted.has(head.name)) {
            faulted.add(head.name); summary.faulted.push(head.name);
            event("head-fault", "medium", `Fleet head ${head.name} faulted and takes no more units this run`, { head: head.name, kind: out.fault.kind, detail: out.fault.detail.slice(0, 300) });
          }
        }
      } finally { inFlight--; busy.set(head.name, busy.get(head.name)! - 1); charged.release(); }
    }
  };

  let waitSaid = false;
  const localSlot = async (takesQueue: boolean) => {
    for (;;) {
      const refusal = o.self && o.troubled?.(o.self);
      if (o.self && refusal) {
        if (!troubleSaid.has(o.self)) { troubleSaid.add(o.self); say(`fleet: local slots stopped: ${refusal}`); }
        return;
      }
      const open = !o.localGate || o.localGate();
      const f = fallback[0];
      const unit = f?.unit ?? (takesQueue ? queue[0] : undefined);
      const lease = open && unit ? tryAcquireLocal(`${adapter.name}:${unit.id}`, process.pid, { path: leasePath }) : null;
      if (!lease || !unit) {
        if (inFlight === 0 && fallback.length === 0 && (takesQueue ? queue.length === 0 : headsRunning === 0)) return;
        if (!open && !waitSaid) { waitSaid = true; say("fleet: local slots wait: this machine is in use, or its idle time cannot be read"); }
        await Bun.sleep(open ? 100 : 2000);
        continue;
      }
      let charged: Charge | undefined;
      try {
        charged = o.charge(o.self);
        if (!charged.ok) { refused(charged.reason); return; }
        if (f) fallback.shift();
        else queue.shift();
        inFlight++;
        const t0 = Date.now();
        const stopHeartbeat = startLocalLeaseHeartbeat(lease.id, leasePath);
        try {
          const rec = await adapter.playLocal(unit);
          record(unit, rec, "local", Date.now() - t0, !!f);
        } catch (e) { say(`fleet: ${unit.id} failed locally: ${String(e)}`); summary.unrecorded.push(unit.id); }
        finally { stopHeartbeat(); inFlight--; }
      } finally {
        try { releaseLease(lease.id, leasePath); }
        catch (e) { say(`fleet: release of ${unit.id}'s local lease failed: ${String(e)}`); }
        if (charged?.ok) charged.release();
      }
    }
  };

  // Fleet ISA ISC-1121: one use row per head for the run, so the session that started it sees which machines play it.
  const endUse = new Map(live.map((h) => [h.name, beginUse({ root: lifeosDir(), host: h.name, kind: "job", label: adapter.name })]));
  const slotsLeft = new Map(live.map((h) => [h.name, h.slots]));
  try {
    const slots: Promise<void>[] = [];
    // A head's row ends when its last slot does, so a faulted or drained head stops showing while local units still play.
    for (const h of live) for (let i = 0; i < h.slots; i++) { headsRunning++; slots.push(headSlot(h).finally(() => { headsRunning--; const n = slotsLeft.get(h.name)! - 1; slotsLeft.set(h.name, n); if (n <= 0) endUse.get(h.name)?.(); })); }
    for (let i = 0; i < Math.max(1, o.local); i++) slots.push(localSlot(o.local > 0));
    await Promise.all(slots);
    // Units no live head could take and no local slot drained (--local 0): play them here, one at a time.
    while (queue.length) fallback.push({ unit: queue.shift()!, reason: "no head can play it" });
    await localSlot(false);
    for (const { unit } of fallback) summary.unrecorded.push(unit.id);
  } finally {
    for (const end of endUse.values()) end();
    rmSync(stageRoot, { recursive: true, force: true });
    for (const h of live) await runHeld(transport, h, batchClean, 60_000).catch(() => undefined);
    await adapter.close?.();
  }
  return summary;
}

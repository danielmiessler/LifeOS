/**
 * Heavy commands off a busy coordinator (Fleet ISA F30, ISC-1500..1505). `MachineLoad.ts heavy -- <command>` calls
 * placeCommand while the Mac is busy or over its limit: the command's git checkout (tracked and unignored files, minus
 * everything `stayReason` keeps here) is copied to a machine `auto` picks for the `command` runner, the command runs there
 * inside the sandbox Claude runs use (jobs/command-play.ts), its output streams back as it runs, and its exit code is
 * returned. A private tree never leaves (privateTreeRefusal), and nothing git ignores travels, so a `.env` stays here.
 *
 * Anything that stops the command running there before it starts (no machine, a private tree, no checkout, a staging
 * fault, the box's sandbox not holding, a lost connection) comes back as `{ placed: false, why }`, and the caller runs
 * the command here, in full (ISC-1504, ISC-1505).
 */
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { firstSecretShape } from "../../../hooks/lib/egress-shapes";
import { invariant } from "../../TOOLS/Invariant";
import { releaseLease, reserveHost } from "./leases";
import { FLEET_PATH, keepAwake } from "./probe";
import { lifeosDir, sshTransport } from "./roster";
import { beginUse } from "./use";
import { cleanup, pickWorkerHost, privateRoots, privateTreeRefusal, remoteDir, stageSandboxModules, stayReason, type WorkerHost } from "./worker";
import type { Transport } from "./types";

export const COMMAND_PLAY_FILE = join(import.meta.dir, "..", "jobs", "command-play.ts");
export const SANDBOX_FILE = join(import.meta.dir, "..", "jobs", "claude-play.ts");
/** What one heavy command is counted as taking on its machine until the next check reads it (a test suite, a scan). */
export const COMMAND_SIZE = { cores: 4, ramGb: 8 } as const;
/** The exit command-play.ts uses when the box could not run the command; its line on stderr starts with FAULT_LINE. */
export const FAULT_EXIT = 222;
export const FAULT_LINE = "FLEET-COMMAND-FAULT ";
export const STARTED_LINE = "FLEET-COMMAND-STARTED";

/** The most a command's checkout may weigh to travel; it is read into memory, checked and packed from those bytes. */
export const COMMAND_MAX_BYTES = 512 * 1024 ** 2;

/** One entry that travels, exactly as read and checked here: a regular file's bytes or a link's target text. */
export type ShipEntry = { rel: string; kind: "file"; mode: number; data: Uint8Array } | { rel: string; kind: "link"; target: string };
export type ShipList = { top: string; sub: string; travel: string[]; stay: { path: string; why: string }[]; bytes: number; entries: ShipEntry[]; system?: true };

/** The LifeOS system tree (`~/.claude`), the one private tree a bun test may leave (ISC-1506), or null. */
export function systemTreeRoot(): string | null {
  try { return realpathSync(join(lifeosDir(), "..")); } catch { return null; }
}

/** A `bun test` invocation, bare or as a routed shell line: the one command a system-tree copy may run (ISC-1506). Pure. */
export function isBunTest(argv: string[]): boolean {
  const prog = (argv[0] ?? "").split("/").pop();
  if (prog === "bun") return argv[1] === "test";
  if (/^(sh|bash|zsh)$/.test(prog ?? "") && argv[1] === "-c" && typeof argv[2] === "string") return /^bun\s+test(\s|$)/.test(argv[2].trim());
  return false;
}

/** The count of skipped tests a bun test summary reports in `text`, 0 when it reports none. Pure. */
export function skippedIn(text: string): number {
  return [...text.matchAll(/^\s*(\d+) (?:skip|todo)\s*$/gm)].reduce((s, m) => s + Number(m[1]), 0);
}

/**
 * What travels for a command run in `cwd` (ISC-1501): the checkout's tracked and unignored files, each passing
 * `stayReason`, never a link that is not a plain file or link, a hard-linked file or a special file. Returns why nothing
 * can travel instead when the folder is a private tree, not in a git checkout, or too heavy. Reads only.
 */
export function shipList(cwd: string, git: (args: string[], cwd: string) => { code: number; out: string } = runGit, o: { systemTree?: string | null } = {}): ShipList | { why: string } {
  // The LifeOS system tree may leave for a bun test (ISC-1506); every other private tree, the USER tree above all, never.
  const system = o.systemTree ?? null;
  const inSystem = (p: string) => system !== null && (p === system || p.startsWith(system + "/"));
  const priv = privateTreeRefusal(cwd);
  if (priv && !(inSystem(realpathSync(cwd)) && privateTreeRefusal(cwd, privateRoots().filter((r) => r !== system)) === null)) return { why: priv };
  const top = git(["rev-parse", "--show-toplevel"], cwd);
  if (top.code !== 0 || !top.out.trim()) return { why: `${cwd} is not in a git checkout, so what to send is not defined` };
  const root = realpathSync(top.out.trim());
  const isSystem = root === system;
  const topPriv = privateTreeRefusal(root);
  if (topPriv && !isSystem) return { why: topPriv };
  const ls = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root);
  if (ls.code !== 0) return { why: `git ls-files failed in ${root}` };
  // In the system tree, a file byte-identical to HEAD passed the fail-closed pre-commit gitleaks scan when it was
  // committed, so only untracked and changed files are read for secret shapes there (ISC-1507).
  let scanAll = true, unscanned = new Set<string>();
  if (isSystem) {
    // With no commit yet nothing has passed the scan, so every file is read.
    if (git(["rev-parse", "--verify", "-q", "HEAD"], root).code === 0) {
      const changed = git(["diff", "--name-only", "-z", "HEAD"], root), others = git(["ls-files", "-z", "--others", "--exclude-standard"], root);
      if (changed.code !== 0 || others.code !== 0) return { why: `git could not say which files in ${root} changed since HEAD` };
      const dirty = new Set([...changed.out.split("\0"), ...others.out.split("\0")].filter(Boolean));
      unscanned = new Set(ls.out.split("\0").filter((p) => p && !dirty.has(p)));
      scanAll = false;
    }
  }
  const travel: string[] = [], stay: ShipList["stay"] = [], entries: ShipEntry[] = [];
  let bytes = 0;
  const realDirs = new Map<string, boolean>();
  // Every folder on the way to a file must be the plain folder it names: a folder that is a link (or leads through one)
  // could put a file from outside the checkout under an innocent name (Sol audit 2026-12-12, finding 1).
  const plainDir = (d: string): boolean => {
    if (d === ".") return true;
    let ok = realDirs.get(d);
    if (ok === undefined) { try { ok = realpathSync(join(root, d)) === join(root, d); } catch { ok = false; } realDirs.set(d, ok); }
    return ok;
  };
  for (const rel of [...new Set(ls.out.split("\0").filter(Boolean))].sort()) {
    const why = stayReason(rel) ?? (rel.split("/").some((p) => p === ".." || p === "") ? "an unsafe path" : null);
    if (why) { stay.push({ path: rel, why }); continue; }
    if (!plainDir(dirname(rel))) { stay.push({ path: rel, why: "a folder on its path is a link" }); continue; }
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(join(root, rel)); } catch { continue; } // listed but deleted in the working tree
    if (st.isDirectory()) { stay.push({ path: rel, why: "a nested checkout" }); continue; }
    if (!st.isFile() && !st.isSymbolicLink()) { stay.push({ path: rel, why: "a special file" }); continue; }
    if (st.isFile() && st.nlink > 1) { stay.push({ path: rel, why: "a hard-linked file (it may be another name for a private file)" }); continue; }
    if (st.isSymbolicLink()) { entries.push({ rel, kind: "link", target: readlinkSync(join(root, rel)) }); travel.push(rel); continue; }
    bytes += st.size;
    if (bytes > COMMAND_MAX_BYTES) return { why: `the checkout is over the ${COMMAND_MAX_BYTES / 1024 ** 2} MB a command may carry` };
    // Read once, without following a link at the leaf, and only if it is still the file listed; these exact bytes are
    // checked for secrets and are what travels, so nothing can change between the check and the copy.
    const fd = openSync(join(root, rel), constants.O_RDONLY | constants.O_NOFOLLOW);
    let data: Uint8Array;
    try {
      const fst = fstatSync(fd);
      if (fst.ino !== st.ino || fst.dev !== st.dev || !fst.isFile()) return { why: `${rel} changed while the checkout was read` };
      data = new Uint8Array(fst.size);
      let at = 0;
      while (at < data.length) { const n = readSync(fd, data, at, data.length - at, at); if (n <= 0) break; at += n; }
      data = data.subarray(0, at);
    } finally { closeSync(fd); }
    // A value shaped like a credential, in any file under any name, keeps the whole command here (ISC-1501).
    const shape = scanAll || !unscanned.has(rel) ? firstSecretShape(new TextDecoder("utf-8", { fatal: false }).decode(data)) : null;
    if (shape && isSystem) { stay.push({ path: rel, why: "uncommitted and holds something shaped like a secret" }); bytes -= data.length; continue; }
    if (shape) return { why: `${rel} holds something shaped like a secret (${shape}), so this checkout runs here` };
    entries.push({ rel, kind: "file", mode: st.mode & 0o777, data });
    travel.push(rel);
  }
  return { top: root, sub: relative(root, realpathSync(cwd)), travel, stay, bytes, entries, ...(isSystem ? { system: true } : {}) };
}

function runGit(args: string[], cwd: string): { code: number; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 ** 2 });
  return { code: r.status ?? 1, out: r.stdout ?? "" };
}

/** A short label for the use row and the Pulse page: the program's name, never its arguments (ISC-1503). Pure. */
export function commandLabel(argv: string[]): string {
  // A routed shell line (`/bin/sh -c "bun test"`, FUNCTIONHOOKS ISC-1528) is labelled by the program it runs.
  if (/^(sh|bash|zsh)$/.test((argv[0] ?? "").split("/").pop() ?? "") && argv[1] === "-c" && typeof argv[2] === "string") {
    const words = argv[2].trim().split(/\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w));
    if (words.length && /^[A-Za-z0-9._\/-]+$/.test(words[0]!)) return commandLabel(words);
  }
  const prog = (argv[0] ?? "").split("/").pop() ?? "";
  const verb = /^(bun|npm|pnpm|yarn|cargo|go|make|swift)$/.test(prog) && /^[a-z][a-z0-9:_-]{0,15}$/.test(argv[1] ?? "") ? `-${argv[1]}` : "";
  return (prog.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 16) || "command") + verb;
}

/** The box-side command: the run's supervisor under the box's own bun, kept awake on a Mac for exactly its length. */
export function commandPlay(id: string, spec: { argv: string[]; sub: string }): string {
  const json = JSON.stringify(spec).replace(/'/g, "'\\''");
  return `export PATH=${FLEET_PATH}; d=${remoteDir(id)}; ${keepAwake(`bun "$d/command-play.ts" "$d" '${json}'`)}`;
}

async function pipeTo(t: Transport, host: WorkerHost, command: string, input?: Uint8Array | ReadableStream<Uint8Array>): Promise<{ code: number; err: string }> {
  const { argv, env } = t(host, command);
  const p = Bun.spawn(argv, { stdin: input ?? "ignore", stdout: "ignore", stderr: "pipe", env: { ...process.env, ...env } });
  const timer = setTimeout(() => p.kill(), 600_000);
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, err };
}

/** Puts the checkout and the box-side files in a fresh run folder on the box. Throws with the reason. */
export async function stageCommand(o: { host: WorkerHost; id: string; list: ShipList; transport?: Transport }): Promise<void> {
  const t = o.transport ?? sshTransport, d = remoteDir(o.id);
  const must = (r: { code: number; err: string }, what: string) => { if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${r.err.trim().slice(-300)}`); };
  must(await pipeTo(t, o.host, `set -e; umask 077; d=${d}; chmod -R u+rwX "$d" 2>/dev/null || true; rm -rf "$d"; mkdir -p "$d/work" "$d/home" "$d/tmp"`), "making the run folder");
  // The archive is packed here from the bytes shipList read and checked, never by tar reading the folder again.
  must(await pipeTo(t, o.host, `set -e; d=${d}; tar -xf - -C "$d/work"`, packTar(o.list.entries)), "copying the checkout");
  await stageSandboxModules(o.host, o.id, t);
  must(await pipeTo(t, o.host, `d=${d}; cat > "$d/claude-play.ts"`, readFileSync(SANDBOX_FILE)), "writing the sandbox");
  must(await pipeTo(t, o.host, `d=${d}; cat > "$d/command-play.ts"`, readFileSync(COMMAND_PLAY_FILE)), "writing the supervisor");
}

/**
 * A ustar archive of the given entries (regular files and links only), with a pax header for any name or link target
 * over 100 bytes. Pure.
 */
export function packTar(entries: ShipEntry[], mtime = Math.floor(Date.now() / 1000)): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const pad = (n: number) => new Uint8Array((512 - (n % 512)) % 512);
  const header = (name: string, type: string, size: number, mode: number, link = ""): Uint8Array => {
    const h = new Uint8Array(512);
    const put = (s: string, at: number, len: number) => h.set(enc.encode(s).subarray(0, len), at);
    const oct = (n: number, width: number) => n.toString(8).padStart(width, "0");
    put(name, 0, 100);
    put(oct(mode, 7), 100, 7); put(oct(0, 7), 108, 7); put(oct(0, 7), 116, 7);
    put(oct(size, 11), 124, 11); put(oct(mtime, 11), 136, 11);
    put("        ", 148, 8); put(type, 156, 1); put(link, 157, 100); put("ustar\0", 257, 6); put("00", 263, 2);
    let sum = 0; for (const b of h) sum += b;
    put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    return h;
  };
  const pax = (records: Record<string, string>): void => {
    let body = "";
    for (const [k, v] of Object.entries(records)) {
      const rest = ` ${k}=${v}\n`;
      let len = enc.encode(rest).length + 1;
      while (String(len).length + enc.encode(rest).length !== len) len = String(len).length + enc.encode(rest).length;
      body += `${len}${rest}`;
    }
    const data = enc.encode(body);
    chunks.push(header("././@PaxHeader", "x", data.length, 0o644), data, pad(data.length));
  };
  for (const e of entries) {
    invariant(!e.rel.startsWith("/") && !e.rel.split("/").includes(".."), `an unsafe archive path: ${e.rel}`);
    const name = `./${e.rel}`;
    const long: Record<string, string> = {};
    if (enc.encode(name).length > 100) long.path = name;
    if (e.kind === "link" && enc.encode(e.target).length > 100) long.linkpath = e.target;
    if (Object.keys(long).length) pax(long);
    if (e.kind === "file") chunks.push(header(name, "0", e.data.length, e.mode || 0o644), e.data, pad(e.data.length));
    else chunks.push(header(name, "2", 0, 0o777, e.target));
  }
  chunks.push(new Uint8Array(1024));
  const out = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let at = 0; for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export type Placed = { placed: true; host: string; code: number } | { placed: false; why: string };
export interface PlaceDeps {
  transport?: Transport;
  reserve?: typeof reserveHost;
  release?: typeof releaseLease;
  use?: typeof beginUse;
  out?: (b: Uint8Array) => void;
  err?: (b: Uint8Array) => void;
  say?: (line: string) => void;
  /** Where the run's record row goes (ISC-1554); Replay when not given, nothing in a test run. */
  sink?: import("./sink").Sink;
  ship?: (cwd: string, systemTree: string | null) => ShipList | { why: string };
  /** One cheap look that some machine can take a command at all, before any checkout is read (ISC-1545). */
  look?: () => { ok: true } | { ok: false; reason: string };
  /** The system tree's real path; systemTreeRoot() when not given (tests hand in their own). */
  systemTree?: string | null;
}

/**
 * Runs `argv` from `cwd` on a Fleet machine, or says why it did not (ISC-1500..1505). The command's output streams
 * through `out` and `err` as it runs; the protocol lines never reach them. A lease and a use row are held for exactly
 * the run, and the run folder is removed on every path.
 */
export async function placeCommand(argv: string[], cwd: string, d: PlaceDeps = {}): Promise<Placed> {
  invariant(argv.length > 0, "a command has a program");
  // A note that cannot be written (a closed stderr) must never change the run's result or send it round again.
  const say0 = d.say ?? ((l: string) => { process.stderr.write(l + "\n"); });
  const say = (l: string): void => { try { say0(l); } catch { /* nowhere to say it */ } };
  const argShape = firstSecretShape(argv.join(" "));
  if (argShape) return { placed: false, why: `the command line holds something shaped like a secret (${argShape}), so it runs here` };
  // With every command offered (ISC-1545), a fleet that cannot take one must cost nothing: look before reading files.
  const look = d.look ?? (d.reserve ? null : () => pickWorkerHost("auto", { runner: "command" }));
  const seen0 = look ? look() : null;
  if (seen0 && !seen0.ok) return { placed: false, why: seen0.reason };
  const system = isBunTest(argv) ? (d.systemTree === undefined ? systemTreeRoot() : d.systemTree) : null;
  const list = d.ship ? d.ship(cwd, system) : shipList(cwd, undefined, { systemTree: system });
  if ("why" in list) return { placed: false, why: list.why };
  const id = `heavy-${Date.now().toString(36)}-${process.pid}`;
  const label = commandLabel(argv);
  // shortcut: the lease and use row age out after six hours with no renewal, so a command running longer drops off the FLEET chip; renew both from the run loop when a six-hour command appears.
  const r = await (d.reserve ?? reserveHost)("auto", { item: id, runner: "command", pid: process.pid, size: COMMAND_SIZE, ...(list.system ? { os: "macos" as const } : {}) });
  if (!r.ok || !("lease" in r) || !r.lease) return { placed: false, why: r.ok ? "no lease was taken" : r.reason };
  const host = r.host, t = d.transport ?? sshTransport;
  const endUse = (d.use ?? beginUse)({ root: lifeosDir(), host: host.name, kind: "job", label });
  const t0 = Date.now();
  let result: Placed | null = null;
  try {
    try { await stageCommand({ host, id, list, transport: t }); }
    catch (e) { return (result = { placed: false, why: `staging on ${host.name} failed: ${(e as Error).message}` }); }
    say(`Fleet: running ${label} on ${host.name} (${list.travel.length} files sent${list.stay.length ? `, ${list.stay.length} kept here` : ""}).`);
    const { argv: sshArgv, env } = t(host, commandPlay(id, { argv, sub: list.sub }));
    const p = Bun.spawn(sshArgv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
    const stop = () => { try { p.stdin.end(); } catch { /* closed */ } p.kill("SIGTERM"); };
    process.on("SIGINT", stop); process.on("SIGTERM", stop);
    let started = false, fault: string | null = null, seen = "";
    const keep = (b: Uint8Array) => { if (list.system) seen = (seen + new TextDecoder().decode(b)).slice(-4096); };
    const out0 = d.out ?? ((b: Uint8Array) => { process.stdout.write(b); });
    const err0 = d.err ?? ((b: Uint8Array) => { process.stderr.write(b); });
    const out = (b: Uint8Array) => { keep(b); out0(b); };
    const err = (b: Uint8Array) => { keep(b); err0(b); };
    const pumpOut = (async () => { for await (const b of p.stdout) out(b); })();
    const pumpErr = (async () => {
      let buf = "";
      const dec = new TextDecoder();
      for await (const b of p.stderr) {
        buf += dec.decode(b, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl + 1); buf = buf.slice(nl + 1);
          if (line.startsWith(STARTED_LINE)) { started = true; continue; }
          if (line.startsWith(FAULT_LINE)) { fault = line.slice(FAULT_LINE.length).trim(); continue; }
          err(new TextEncoder().encode(line));
        }
      }
      if (buf) err(new TextEncoder().encode(buf));
    })();
    const code = await p.exited;
    await Promise.all([pumpOut, pumpErr]);
    process.off("SIGINT", stop); process.off("SIGTERM", stop);
    if (!started) return (result = { placed: false, why: fault ? `${host.name} could not run it: ${fault}` : `${host.name} was lost before the command started (exit ${code})` });
    // The system-tree copy has no USER or MEMORY, so a failure or a skip there is checked here in full (ISC-1508).
    const skipped = list.system ? skippedIn(seen) : 0;
    if (list.system && (code !== 0 || skipped > 0)) return (result = { placed: false, why: `the run on ${host.name} ${code !== 0 ? `exited ${code}` : `skipped ${skipped} test${skipped === 1 ? "" : "s"}`}, and its copy has no USER or MEMORY, so it runs here in full to give the real result` });
    return (result = { placed: true, host: host.name, code });
  } finally {
    // None of these may turn a finished run into a second, local one (Sol audit 2026-12-12, finding 7).
    try { endUse(); } catch (e) { say(`Fleet: could not clear the use row: ${(e as Error).message}`); }
    try { (d.release ?? releaseLease)(r.lease.id); } catch (e) { say(`Fleet: could not release the lease: ${(e as Error).message}`); }
    await cleanup({ host, id, transport: t }).catch((e) => say(`Fleet: could not clean the run folder on ${host.name}: ${(e as Error).message}`));
    // The record (ISC-1554): one row for every command that reached a machine, so what went out can be answered later.
    // A test run writes only to the sink it hands in. Nothing here may change the run's result.
    try {
      const sink = d.sink ?? (process.env.NODE_ENV === "test" ? null : new (await import("./sink")).ReplaySink(say));
      const done: Placed = result ?? { placed: false, why: "the run ended without a result" };
      const seconds = Math.round((Date.now() - t0) / 1000);
      const title = done.placed ? `${label} ran on ${host.name} in ${seconds}s (exit ${done.code})` : `${label} on ${host.name} came back to run here`;
      sink?.write({ what: "command-run", severity: "info", title, summary: done.placed ? title : done.why, dedupKey: `fleet:command-run:${id}`,
        meta: { host: host.name, label, seconds, placed: done.placed, exit: done.placed ? done.code : null } });
    } catch (e) { say(`Fleet: could not record the run: ${(e as Error).message}`); }
  }
}

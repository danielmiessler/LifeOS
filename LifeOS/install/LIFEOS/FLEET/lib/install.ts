/**
 * Fleet's installer (Fleet ISA F18, ISC-230, ISC-232): brings one machine to the official install in
 * lib/manifest.ts. It reads what the machine has, installs each piece that is missing or behind in manifest order (a
 * piece waits for the pieces it comes after), reads the machine again, and writes the machine's record
 * (~/.config/fleet/install.json), the only writer of that file. Sign-ins are read and reported, never made; a root step
 * without passwordless sudo is reported blocked, never worked around; nothing restarts the machine (ISC-36).
 *
 * Enroll, fleet install and the daily patch run it alike (ISC-232): every applicable auto piece, and every prereq piece
 * the login can install (a root step without passwordless sudo exits blocked, naming the step). Sign-ins, builtins,
 * manual pieces and role pieces are read and named, never installed. The Rex server (F19) is installed where the
 * coordinator runs Rex, with the coordinator supplying what the machine cannot fetch. The record is written only when the run leaves every
 * applicable auto piece current. The coordinator never installs onto itself: it is the install's source, not a target.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { checkAll } from "./check";
import { coordinator, FLEET_INSTALL_VERSION, INSTALL_PRELUDE, installStatus, piecesFor, RECORD_PATH, REX_ABSENT, REX_BUNDLE, ULVIM_MARK, type Piece, type Tier } from "./manifest";
import { machineManifest } from "./prerequisites";
import { checkMachine } from "./probe";
import { loadRoster, runOn, transportFor } from "./roster";
import { shQuote } from "./skiff";
import type { Sink } from "./sink";
import type { Facts, InstallRecord, Machine, PieceStatus, Transport } from "./types";

/** What happened to one piece: already current, installed now, or why it is not. */
export type PieceOutcome = "current" | "installed" | "blocked" | "failed" | "skipped" | "named";
export interface PieceResult { id: string; name: string; tier: Tier; outcome: PieceOutcome; status: PieceStatus; have: string | null; want: string; detail?: string;
  /** What the step reported changing beyond the piece (FLEET_NOTE lines); for the CLI only, never Replay. */
  notes?: string[] }
export interface InstallOutcome {
  name: string;
  mode: "enroll" | "patch" | "placement";
  reachable: boolean;
  error?: string;
  version: string;
  /** Every auto piece is current. Placement also requires unblocked prerequisites. */
  complete: boolean;
  pieces: PieceResult[];
  record?: InstallRecord;
}

type Fetch = typeof fetch;
interface Opts {
  mode: InstallOutcome["mode"];
  macHeld?: Facts["macHeld"];
  transport?: Transport;
  /** Tests give their own pieces and version; everything else uses the manifest. */
  pieces?: readonly Piece[];
  version?: string;
  roster?: string;
  state?: string;
  sink?: Sink;
  fetcher?: Fetch;
  host?: (a: string) => string | null;
  /** The ULVim clone to ship from; default the coordinator's own, where ~/.config/nvim resolves. */
  ulvimSource?: string | null;
  /** The coordinator's own rex, which the Rex server piece installs from; default the one the manifest finds (null: none). */
  rexBin?: string | null;
  rexRun?: RexRun;
  now?: () => Date;
}

/** The coordinator's own ULVim clone: what ~/.config/nvim resolves to, when it holds ULVim's installer. */
export function coordinatorUlvim(home = homedir()): string | null {
  const link = join(home, ".config", "nvim");
  if (!existsSync(join(link, "scripts", "install.ts"))) return null;
  return realpathSync(link);
}

/** The machine's facts with the readings of these pieces' sh checks (the probe carries the manifest's own already). */
async function readMachine(m: Machine, o: Opts, pieces: readonly Piece[]): Promise<{ facts: Facts | null; error?: string }> {
  const st = await checkMachine(m, { transport: o.transport, deep: false, fetcher: o.fetcher, host: o.host, macHeld: o.macHeld, pieces });
  if (!st.reachable || !st.facts) return { facts: null, error: st.error ?? "unreachable" };
  if (!st.facts.install) return { facts: null, error: "the manifest checks did not run" };
  return { facts: st.facts };
}

/** A step's own report lines (`FLEET_NOTE <text>`): what it changed beyond the piece itself, such as the ~/.zshrc lines
 *  it carried and dropped. They reach the CLI, never Replay. */
const NOTE = "FLEET_NOTE ";
/** The last line a step printed that is not a note, cut to a sentence's length. */
const lastLine = (out: string, err: string) => {
  const lines = out.trim().split("\n").filter((l) => !l.startsWith(NOTE));
  return (lines.at(-1) || err.trim().split("\n").at(-1) || "").slice(0, 240);
};

/** Runs one sh piece on the machine: 0 done, 3 blocked, anything else failed. */
async function runSh(m: Machine, o: Opts, sh: string, timeoutS: number, input?: Blob): Promise<{ code: number; last: string; notes: string[] }> {
  const script = `${INSTALL_PRELUDE}\n${sh}\n`;
  const r = await runOn(o.transport ?? transportFor(m), m, `/bin/sh -c ${shQuote(script)}`, timeoutS * 1000, input).catch((e) => ({ code: 255, out: "", err: String(e) }));
  const notes = r.out.split("\n").filter((l) => l.startsWith(NOTE)).map((l) => l.slice(NOTE.length).trim()).slice(0, 80);
  return { code: r.code, last: lastLine(r.out, r.err), notes };
}

/** Lists ULVim's installer steps that are not ok, with their fix, from its one JSON line. */
const ULVIM_REPORT = `const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").pop()||"";try{const j=JSON.parse(l);const s=(j.steps||[]).filter(x=>!x.ok).map(x=>x.step+": "+(x.next||x.detail)).join("; ");console.log(s||l.slice(0,200))}catch{const t=require("fs").readFileSync(process.argv[1],"utf8").split("\\n");console.log((t.find(x=>/error/i.test(x))||l).trim().slice(0,200))}`;

/**
 * Ships ULVim at the pinned commit from the coordinator's clone to ~/ULVim and runs ULVim's own installer there. A link
 * at ~/.config/nvim or ~/.config/ulvim to another ULVim clone (it has lua/ulvim; older ones lack the installer) is pointed at ~/ULVim, and that clone is left in place
 * untouched (its git tree stays as it was); anything else at those paths (a Neovim config of the person's own) is
 * never touched: the piece is blocked with the step, and nothing is shipped.
 */
async function installUlvim(m: Machine, o: Opts, commit: string): Promise<{ code: number; last: string; notes: string[] }> {
  const src = o.ulvimSource === undefined ? coordinatorUlvim() : o.ulvimSource;
  if (!src) return { code: 1, last: "the coordinator has no ULVim clone at ~/.config/nvim to ship from", notes: [] };
  invariant(/^[0-9a-f]{40}$/.test(commit), `ULVim pin ${commit} is not a full commit hash`);
  const has = Bun.spawnSync(["git", "-C", src, "cat-file", "-e", `${commit}^{commit}`], { stdout: "ignore", stderr: "ignore" });
  if (has.exitCode !== 0) return { code: 1, last: `the coordinator's ULVim clone does not hold commit ${commit.slice(0, 7)}`, notes: [] };
  const tar = Bun.spawnSync(["git", "-C", src, "archive", "--format=tar", commit], { stdout: "pipe", stderr: "pipe" });
  if (tar.exitCode !== 0) return { code: 1, last: `git archive failed: ${tar.stderr.toString().trim().slice(0, 160)}`, notes: [] };
  const sh = [
    `D="$HOME/ULVim"`,
    `if [ -e "$D" ] && [ ! -f "$D/scripts/install.ts" ] && [ -n "$(ls -A "$D" 2>/dev/null)" ]; then echo "blocked: ~/ULVim holds something that is not ULVim; move it aside, then fleet install again"; exit 3; fi`,
    // What sits at the two config paths, decided before anything is written.
    `move=""`,
    `for l in nvim ulvim; do`,
    `  p="$HOME/.config/$l"`,
    `  if [ -L "$p" ]; then t=$(cd "$p" 2>/dev/null && pwd -P); d=$(cd "$D" 2>/dev/null && pwd -P)`,
    `    if [ -n "$t" ] && [ "$t" = "$d" ]; then continue; fi`,
    `    if [ -n "$t" ] && { [ -f "$t/scripts/install.ts" ] || [ -d "$t/lua/ulvim" ]; }; then move="$move $l"; continue; fi`,
    `    echo "blocked: ~/.config/$l links to something that is not ULVim; move it aside, then fleet install again"; exit 3`,
    `  elif [ -e "$p" ]; then echo "blocked: ~/.config/$l is a Neovim config of its own; move it aside, then fleet install again"; exit 3; fi`,
    `done`,
    `mkdir -p "$D" && tar -xf - -C "$D" || { echo "could not unpack ULVim into ~/ULVim"; exit 1; }`,
    `for l in $move; do p="$HOME/.config/$l"; t=$(cd "$p" && pwd -P); ln -sfn "$D" "$p" || { echo "could not point ~/.config/$l at ~/ULVim"; exit 1; }; echo "FLEET_NOTE ulvim ~/.config/$l pointed at ~/ULVim; the clone it pointed at ($t) is left as it was"; done`,
    `mkdir -p "$HOME/.config/fleet" && printf '%s\n' ${commit} > "${ULVIM_MARK}.fleet-tmp" && mv "${ULVIM_MARK}.fleet-tmp" "${ULVIM_MARK}" || { echo "could not write the ULVim mark"; exit 1; }`,
    `cd "$D" && bun scripts/install.ts </dev/null >"$T/u" 2>&1 && exit 0`,
    `bun -e ${shQuote(ULVIM_REPORT)} "$T/u"; exit 1`,
  ].join("\n");
  return runSh(m, o, sh, 900, new Blob([tar.stdout]));
}

/** Runs the coordinator's own rex and collects what it printed. Tests give their own. */
export type RexRun = (args: string[], timeoutMs: number) => Promise<{ code: number; out: string }>;
const rexRunner = (bin: string): RexRun => async (args, timeoutMs) => {
  const p = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, out: code === 0 ? out : out + err };
};

/** The app bundle a rex binary runs from (Rex for Mac keeps its server in one, and macOS runs the binary only inside it). */
export function rexBundle(bin: string): string | null {
  let at: string;
  try { at = realpathSync(bin); } catch { return null; }
  for (let d = dirname(at); d !== dirname(d); d = dirname(d)) if (/\.(app|rex)$/.test(d) && existsSync(`${d}/Contents/MacOS/rex`)) return d;
  return null;
}

/**
 * Adds the machine to the coordinator's `rex hosts` under its fleet name, pointing at Fleet's own SSH alias, so
 * `rex -S <name>` reaches the server Fleet installed. The list is the person's own, so Fleet only ever adds to it: a
 * host already there under that name is left as it is, wherever it points, and nothing is removed. A list that cannot
 * be read or added to is a note, never a failed piece.
 */
async function nameInRexHosts(m: Machine, run: RexRun): Promise<string[]> {
  const want = `ssh://${m.ssh}`;
  if (m.name.startsWith("-")) return [`rex hosts was left alone: the name ${m.name} would read as an option there`];
  const list = await run(["hosts", "--json"], 15_000).catch(() => ({ code: 1, out: "" }));
  let hosts: { label: string; endpoints: string[] }[];
  try { hosts = (JSON.parse(list.out.slice(Math.max(0, list.out.indexOf("{")))).hosts as { host: { label: string; endpoints?: string[] } }[]).map((h) => ({ label: h.host.label, endpoints: h.host.endpoints ?? [] })); }
  catch { return [`rex hosts could not be read; add this machine with: rex hosts add ${m.name} ${want}`]; }
  const named = hosts.find((h) => h.label.toLowerCase() === m.name.toLowerCase());
  if (named) return named.endpoints.includes(want) ? [] : [`rex hosts already has a host named ${named.label} that points elsewhere (${named.endpoints.join(", ") || "no address"}); Fleet left it as it is`];
  const add = await run(["hosts", "add", m.name, want], 15_000).catch(() => ({ code: 1, out: "" }));
  return [add.code === 0 ? `rex hosts now names this machine ${m.name}` : `rex hosts did not take this machine; add it with: rex hosts add ${m.name} ${want}`];
}

/**
 * Installs the Rex server (ISC-268). The piece's sh does the work on the machine; the coordinator supplies what the
 * machine cannot fetch: its own signed server bundle for a Mac, as a tar on the step's standard input with its hash, and Rex's own
 * installer for a Linux machine with no rex, run here against the machine's Fleet SSH alias, after which the sh runs
 * again. Nothing here needs root, and a coordinator with no Rex never reaches this (the piece does not apply, ISC-269).
 */
async function installRex(m: Machine, o: Opts, sh: string, timeoutS: number): Promise<{ code: number; last: string; notes: string[] }> {
  const bin = o.rexBin === undefined ? coordinator.rex() : o.rexBin;
  if (!bin) return { code: 3, last: "the coordinator runs no Rex to install from", notes: [] };
  invariant(/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(m.ssh), `SSH alias ${m.ssh} is not a plain alias`);
  const run = o.rexRun ?? rexRunner(bin);
  let bundle: Blob | undefined;
  if (m.os === "macos") {
    const app = rexBundle(bin);
    if (!app) return { code: 3, last: "install Rex at the machine: the coordinator has no Rex server bundle to ship to a Mac", notes: [] };
    // The bundle's contents travel, so its name here never matters; --no-mac-metadata keeps macOS's ._ files out.
    const tar = Bun.spawnSync(["tar", "--no-mac-metadata", "-cf", "-", "-C", app, "."], { stdout: "pipe", stderr: "pipe" });
    if (tar.exitCode !== 0) return { code: 1, last: `could not pack the Rex server bundle: ${tar.stderr.toString().trim().slice(0, 160)}`, notes: [] };
    const sum = new Bun.CryptoHasher("sha256").update(tar.stdout).digest("hex");
    invariant(/^[0-9a-f]{64}$/.test(sum), "the Rex server bundle has no sha256");
    bundle = new Blob([tar.stdout]);
    sh = `REX_TAR_SHA256=${sum}\n${sh}`;
  }
  let r = await runSh(m, o, sh, timeoutS, bundle);
  if (r.code === REX_ABSENT) {
    const ship = await run(["server", "install", "--yes", `ssh://${m.ssh}`], timeoutS * 1000).catch((e) => ({ code: 255, out: String(e) }));
    if (ship.code !== 0) return { code: 1, last: `Rex's installer did not finish on the machine: ${(ship.out.trim().split("\n").at(-1) ?? "").slice(0, 200)}`, notes: [] };
    r = await runSh(m, o, sh, timeoutS);
    if (r.code === REX_ABSENT) return { code: 1, last: "Rex's installer ran, yet the machine still has no rex on its PATH", notes: [] };
  }
  return r.code === 0 ? { ...r, notes: [...r.notes, ...(await nameInRexHosts(m, run))] } : r;
}

/** Writes the machine's record (ISC-230). Only this file writes it. */
async function writeRecord(m: Machine, o: Opts, rec: InstallRecord): Promise<boolean> {
  invariant(/^\d+\.\d+\.\d+\.\d+$/.test(rec.version), `install version ${rec.version} is not Major.Minor.Feature.Patch`);
  invariant(!Number.isNaN(Date.parse(rec.at)), "install record has no time");
  const sh = `umask 077; mkdir -p "$HOME/.config/fleet" && cat > "${RECORD_PATH}.fleet-tmp" && mv "${RECORD_PATH}.fleet-tmp" "${RECORD_PATH}"`;
  const r = await runOn(o.transport ?? transportFor(m), m, `/bin/sh -c ${shQuote(sh)}`, 30_000, new Blob([`${JSON.stringify(rec)}\n`])).catch(() => ({ code: 255 }));
  return r.code === 0;
}

/** What an install run would do on a machine, without doing it: each piece not current, and whether the run would
 *  install it or only report it (a sign-in, a builtin, a harness patch never installs). Reads the machine; writes nothing. */
export async function installPlan(m: Machine, o: Opts): Promise<{ name: string; reachable: boolean; error?: string; steps: { id: string; name: string; tier: Tier; status: PieceStatus; have: string | null; want: string; action: "install" | "report"; why?: string }[] }> {
  if (m.self) return { name: m.name, reachable: true, error: "this machine is the coordinator: the source of the install, never its target", steps: [] };
  const pieces = o.pieces ?? (await machineManifest(m, o.transport)).pieces;
  const before = await readMachine(m, o, pieces);
  if (!before.facts) return { name: m.name, reachable: false, error: before.error, steps: [] };
  const byId = new Map(piecesFor(before.facts, pieces).map((p) => [p.id, p]));
  const steps = installStatus(before.facts, { pieces, version: o.version })!.pieces.filter((s) => s.status !== "ok").map((s) => {
    const p = byId.get(s.id)!;
    const why = "how" in p.install ? p.install.how : undefined;
    return { id: s.id, name: s.name, tier: s.tier, status: s.status, have: s.have, want: s.want, action: why ? "report" as const : "install" as const, ...(why ? { why } : {}) };
  });
  return { name: m.name, reachable: true, steps };
}

/** Brings one machine to the official install, or says piece by piece why not. */
export async function installMachine(m: Machine, o: Opts): Promise<InstallOutcome> {
  const version = o.version ?? FLEET_INSTALL_VERSION;
  const base = { name: m.name, mode: o.mode, version, complete: false, pieces: [] as PieceResult[] };
  if (m.self) return { ...base, reachable: true, error: "this machine is the coordinator: the source of the install, never its target" };
  // Freeze the resolved pins across the preflight, installation and postflight probes.
  const pieces = o.pieces ?? (await machineManifest(m, o.transport)).pieces;
  const before = await readMachine(m, o, pieces);
  if (!before.facts) return { ...base, reachable: false, error: before.error };
  const status0 = installStatus(before.facts, { pieces, version })!;
  const byId = new Map(piecesFor(before.facts, pieces).map((p) => [p.id, p]));
  const tried = new Map<string, { outcome: PieceOutcome; detail?: string; notes?: string[] }>();
  // A piece's prerequisite holds when it is not on this machine's list, read current before, or installed just now.
  const holds = (id: string) => !byId.has(id) || status0.pieces.find((s) => s.id === id)?.status === "ok" || tried.get(id)?.outcome === "installed";
  for (const s of status0.pieces) {
    if (s.status === "ok") continue;
    const p = byId.get(s.id)!;
    const inst = p.install;
    if ("how" in inst) {
      tried.set(p.id, { outcome: "named", detail: inst.kind === "builtin" ? `${inst.how}, yet the check does not read it` : inst.how });
      continue;
    }
    const waits = (p.after ?? []).filter((d) => !holds(d));
    if (waits.length) { tried.set(p.id, { outcome: "skipped", detail: `waits on ${waits.join(", ")}` }); continue; }
    const r = inst.kind === "ulvim" ? await installUlvim(m, o, (p.pin as { exact: string }).exact)
      : inst.kind === "rex" ? await installRex(m, o, inst.sh, inst.timeoutS ?? 600) : await runSh(m, o, inst.sh, inst.timeoutS ?? 600);
    const notes = r.notes.length ? { notes: r.notes } : {};
    tried.set(p.id, r.code === 0 ? { outcome: "installed", ...notes } : { outcome: r.code === 3 ? "blocked" : "failed", detail: r.last.replace(/^blocked:\s*/, "") || `exit ${r.code}`, ...notes });
  }
  const after = await readMachine(m, o, pieces);
  if (!after.facts) return { ...base, reachable: false, error: `the machine stopped answering during the install: ${after.error}` };
  const status = installStatus(after.facts, { pieces, version })!;
  const results: PieceResult[] = status.pieces.map((s) => {
    const t = tried.get(s.id);
    const done = s.status === "ok";
    const outcome: PieceOutcome = done ? (t ? "installed" : "current") : t?.outcome === "installed" ? "failed" : (t?.outcome ?? "failed");
    const detail = !done && t?.outcome === "installed" ? `installed, yet the check reads ${s.have ?? "nothing"}` : done ? undefined : t?.detail;
    return { id: s.id, name: s.name, tier: s.tier, outcome, status: s.status, have: s.have, want: s.want, ...(detail ? { detail } : {}), ...(t?.notes ? { notes: t.notes } : {}) };
  });
  // A blocked prerequisite must not advance the record and bypass the next placement attempt.
  const complete = !status.behind && (o.mode !== "placement" || !status.blocked);
  // The record notes a full bring-up only: every applicable auto piece current. It never decides what the machine has.
  const record: InstallRecord | undefined = complete ? { version, at: (o.now?.() ?? new Date()).toISOString() } : undefined;
  const wrote = record ? await writeRecord(m, o, record) : true;
  // The state the check keeps reads this run's result, so fleet list and the status line see it at once.
  if (loadRoster(o.roster).machines.some((x) => x.name === m.name)) await checkAll({ deep: false, only: m.name, transport: o.transport, roster: o.roster, state: o.state, fetcher: o.fetcher, host: o.host, sink: o.sink, macHeld: o.macHeld });
  return { ...base, reachable: true, complete, pieces: results, ...(record && wrote ? { record } : {}), ...(wrote ? {} : { error: "the install record could not be written" }) };
}

/** The pieces that are not current, each with its reason, for the CLI and Replay. */
export function shortfalls(out: InstallOutcome): string[] {
  return out.pieces.filter((p) => p.outcome !== "current" && p.outcome !== "installed").map((p) =>
    p.outcome === "named" ? `${p.name}: ${p.status === "signed-out" ? "signed out" : p.status}, ${p.detail}`
      : `${p.name}: ${p.outcome}${p.detail ? ` (${p.detail})` : ""}`);
}

/** One plain sentence for a machine's install run. */
export function describeInstall(out: InstallOutcome): string {
  if (!out.reachable || (out.error && !out.pieces.length)) return `${out.name}: install not run (${out.error})`;
  const installed = out.pieces.filter((p) => p.outcome === "installed").map((p) => p.id);
  const head = out.complete ? `install ${out.version} complete${out.pieces.some((p) => p.status !== "ok" && p.tier === "prereq") ? " on its auto pieces" : ""}` : `install ${out.version} incomplete`;
  const parts = [installed.length ? `installed ${installed.join(", ")}` : "", ...shortfalls(out)].filter(Boolean);
  return `${out.name}: ${head}${parts.length ? `; ${parts.join("; ")}` : ""}${out.error ? `; ${out.error}` : ""}`;
}

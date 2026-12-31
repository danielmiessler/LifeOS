#!/usr/bin/env bun
/** Account switches are journaled moves. Only this module writes the default slot. */
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, statSync, chmodSync, readdirSync, appendFileSync, lstatSync, utimesSync, rmdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { invariant } from "./Invariant.ts";
import { CARD_EMOJI, leadEmoji, textCard } from "./TextFormat.ts";
import { getClaudeDir, expandPath, defaultClaudeDir } from "./Paths.ts";
import { readSessions, isAlive } from "./LiveSessions.ts";
import { authEmail, readAuth, fetchUsage } from "./CodexUsage.ts";
import { DEFAULT_SERVICE, readCreds, writeCreds, runSecurityInput, oauthGet, refreshCreds, readRegistry, readState, activeEmail, serviceForDir, withPoolLock, pidAlive, pollInsideLock, recommend, registryKind, type RegistryAccount, type Registry, type KeychainCreds, type PoolState, type AccountUsage } from "./AccountPool.ts";

const exec = promisify(execFile);
export type Harness = "claude" | "codex";
export interface Journal { harness: Harness; from: string; to: string; step: "c" | "d" | "e" | "f" | "g"; ts: string }
/** F13's two changeovers of the default login (SubRouter ISA ISC-220): `detach` moves the desk account's full login to its
 *  own entry and leaves an access-only copy in the default item; `restore` puts it back and removes the own entry. Public
 *  fields only, like a switch journal: a slug, a step and a time, never a token (ISC-3). */
export interface DeskJournal { harness: "claude"; op: "detach" | "restore"; slug: string; step: "save" | "strip" | "install" | "delete"; ts: string }
type AnyJournal = Journal | DeskJournal;
const isDeskJournal = (j: AnyJournal): j is DeskJournal => "op" in j;
/** `configDir` is the default login's Claude Code config home; absent means `<home>/.claude`. */
export interface Paths { home: string; journal: string; lock: string; log: string; work: string; configDir?: string }
const configDirOf = (p: Paths): string => p.configDir ?? defaultClaudeDir(p.home);
/** This install's LifeOS directory, read from where this file sits rather than from CLAUDE_CONFIG_DIR: a shell inside a
 *  SubRouter slot carries the slot's home there, and every entry point that recovers the default item must share one
 *  journal and one pool lock with the running SubRouter (SubRouter ISA ISC-220). */
const LIFEOS_ROOT = resolve(import.meta.dir, "..");
/** The config home whose login is the default Keychain item. Claude Code names that item `Claude Code-credentials` only
 *  for `~/.claude`, so its refresh lock and its session signal are there whatever CLAUDE_CONFIG_DIR says. */
export function defaultConfigDir(home = homedir()): string { return defaultClaudeDir(home); }
export function paths(): Paths {
  const memory = join(LIFEOS_ROOT, "MEMORY");
  return { home: homedir(), journal: join(memory, "STATE", "account-switch.journal.json"), lock: join(memory, "STATE", "accountpool.lock"), log: join(memory, "OBSERVABILITY", "account-switches.jsonl"), work: join(memory, "WORK"), configDir: defaultConfigDir() };
}
function json(path: string): any { return JSON.parse(readFileSync(path, "utf8")); }
function ensureDir(path: string): void { invariant(path.length > 1, "directory path"); mkdirSync(path, { recursive: true, mode: 0o700 }); }
export function atomic(path: string, data: string, guard?: () => boolean): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.tmp`;
  // The staging name carries our own pid, so any leftover is ours.
  if (existsSync(tmp)) unlinkSync(tmp);
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  try {
    if (guard && !guard()) throw new Error("config mtime changed; run --status when idle");
    invariant(statSync(tmp).mode % 512 === 0o600, "owner-only staging file"); renameSync(tmp, path);
  } finally { if (existsSync(tmp)) { invariant(tmp !== path, "remove staging only"); unlinkSync(tmp); } }
}
function remove(path: string): void { invariant(existsSync(path), "remove an existing move source"); unlinkSync(path); }
function store(reg: Registry, slug: string): string {
  invariant(reg.accounts.some(a => a.slug === slug) && /^[a-zA-Z0-9_-]+$/.test(slug), "registered plain slug");
  return resolve(expandPath(reg.configDirRoot), slug);
}
export function registry(harness: Harness): Registry {
  return readRegistry(join(getClaudeDir(), "LIFEOS", "USER", "CONFIG", harness === "claude" ? "anthropic-accounts.json" : "openai-accounts.json"));
}
export function login(reg: Registry, slug: string, harness: Harness): string {
  const dir = store(reg, slug);
  const quoted = "'" + dir.replace(/'/g, "'\\''") + "'";
  return harness === "codex" ? `CODEX_HOME=${quoted} codex login` : `CLAUDE_CONFIG_DIR=${quoted} claude`;
}

export interface Gate { sessions: string[]; processes: number[]; workers: number[]; unavailable?: boolean }
export async function liveGate(harness: Harness, p = paths(), run: typeof exec = exec, sessionsOf: () => string[] = () => readSessions().filter(s => s.harness === harness && isAlive(s)).map(s => s.sessionId)): Promise<Gate> {
  const sessions = sessionsOf();
  const gate: Gate = { sessions, processes: [], workers: [] };
  const pids = new Set<number>();
  for (const args of [["-u", String(process.getuid!()), "-x", harness], ["-u", String(process.getuid!()), "-f", `(^|/)${harness}( |$)`]]) {
    try {
      const result = await run("pgrep", args, { timeout: 5000 });
      for (const pid of result.stdout.trim().split(/\s+/).map(Number)) if (pid > 1 && pid !== process.pid) pids.add(pid);
    } catch (e) { if ((e as { code?: number }).code !== 1) gate.unavailable = true; }
  }
  gate.processes = [...pids];
  if (harness === "codex") {
    try {
      for (const dir of readdirSync(p.work, { withFileTypes: true })) {
        if (!dir.isDirectory()) continue;
        for (const file of readdirSync(join(p.work, dir.name))) {
          if (!file.endsWith("-codex.pid")) continue;
          const pid = Number(readFileSync(join(p.work, dir.name, file), "utf8").trim());
          if (pid > 1 && pidAlive(pid)) gate.workers.push(pid);
        }
      }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") gate.unavailable = true; }
  }
  return gate;
}
class Stay extends Error {}
export class Refusal extends Error { readonly exitCode = 3; }
export async function checkGate(gate: Gate, force = false, confirm: (count: number) => Promise<string | null> = async n => prompt(`Type ${n} to override registry sessions only:`), output: (s: string) => void = console.error): Promise<void> {
  if (force) output(`--force blast radius: ${gate.sessions.length} live registry sessions. Each runs on its in-memory token until its next refresh, then fails. Process and worker checks cannot be overridden.`);
  const found = [`sessions: ${gate.sessions.join(", ") || "none"}`, `processes: ${gate.processes.join(", ") || "none"}`, `worker pids: ${gate.workers.join(", ") || "none"}`].join("; ");
  if (gate.unavailable) throw new Refusal(`switch refused: process inspection unavailable; ${found}`);
  if (gate.processes.length || gate.workers.length) throw new Refusal(`switch refused: live process; ${found}`);
  if ((force && await confirm(gate.sessions.length) !== String(gate.sessions.length)) || (!force && gate.sessions.length > 0)) throw new Refusal(`switch refused: live sessions; ${found}`);
}

/** Confirm once and reuse exactly those session IDs for each subsequent inspection. */
export async function confirmSwitchGate(inspect: () => Promise<Gate>, force = false, confirm?: Parameters<typeof checkGate>[2], output?: Parameters<typeof checkGate>[3]): Promise<() => Promise<void>> {
  const initial = await inspect();
  const confirmed = new Set(force ? initial.sessions : []);
  await checkGate(initial, force, confirm, output);
  return async () => {
    const gate = await inspect();
    await checkGate({ ...gate, sessions: gate.sessions.filter(id => !confirmed.has(id)) });
  };
}

/** Team seats are shown and ranked, never switched to: that waits on the principal's call (ISA F1). */
export function teamRefusal(reg: Registry, slug: string): string | null {
  const row = reg.accounts.find(a => a.slug === slug);
  return row && registryKind(row) === "team" ? `switch refused: ${slug} is a team seat; switching to team seats is not enabled` : null;
}
/** The outgoing registry row by slug: the live email's only row, else the pool row on the live org uuid, else the
 *  pool's active_slug for that email. Ambiguous → undefined, never a guess (two slugs share one email). */
export function outgoingAccount(reg: Registry, email: string | undefined, orgUuid: string | undefined, pool: PoolState | null): RegistryAccount | undefined {
  const rows = reg.accounts.filter(a => a.email === email);
  if (rows.length <= 1) return rows[0];
  const byOrg = orgUuid ? pool?.accounts.find(r => r.email === email && r.org_uuid === orgUuid)?.slug : undefined;
  const slug = byOrg ?? (pool?.active_email === email ? pool?.active_slug ?? undefined : undefined);
  return rows.find(a => a.slug === slug);
}

export type SwitchRow = Omit<AccountUsage, "source"> & { source: string; stale?: boolean; authEmail?: string | null };
export type SwitchState = Omit<PoolState, "accounts"> & { accounts: SwitchRow[] };
export function pickSwitch(state: SwitchState | null, reg: Registry, harness: Harness = "claude", live: string | null = activeEmail(), output: (s: string) => void = console.log, now = Date.now()): string | null {
  if (!state) { output("no usage state"); return null; }
  const r = state.recommendation;
  if (!r.switch) { output(r.reason); return null; }
  if (state.active_slug === null) { output("active account row unknown; stay"); return null; }
  const team = r.best ? teamRefusal(reg, r.best) : null;
  if (team) { output(team); return null; }
  const row = state.accounts.find(a => a.slug === r.best);
  if (!row || !reg.accounts.some(a => a.slug === row.slug && a.email === row.email)) { output("target not registered"); return null; }
  if (row.status !== "ok") { output(login(reg, row.slug, harness)); return null; }
  const age = now - Date.parse(state.fetched_at);
  if (!live || state.active_email !== live || !(age >= 0 && age <= 20 * 60_000) || row.stale || row.fetched_at !== state.fetched_at || row.headroom == null) { output("stale or carried usage; stay"); return null; }
  if (harness === "codex" && (row.source !== "api" || row.email !== row.authEmail)) { row.stale = true; output("stale Codex identity or non-api usage; stay"); return null; }
  return row.slug;
}

/** Keys of the default credential item that belong to this machine, not to a login (MCP server tokens). They stay in the
 *  default slot through a switch and never travel to an account's own store (SubRouter ISA ISC-167). */
export const DEFAULT_ONLY_KEYS = ["mcpOAuth", "mcpOAuthClientConfig"] as const;
function withoutDefaultOnly(c: KeychainCreds): KeychainCreds { const out = { ...c }; for (const k of DEFAULT_ONLY_KEYS) delete out[k]; return out; }
function keepDefaultOnly(incoming: KeychainCreds, current: KeychainCreds): KeychainCreds {
  const out = withoutDefaultOnly(incoming);
  for (const k of DEFAULT_ONLY_KEYS) if (current[k] !== undefined) out[k] = current[k];
  return out;
}
const CACHE_KEYS = new Set(["hasAvailableSubscription", "overageCreditGrantCache", "fableOverageConsentV2", "s1mAccessCache", "additionalModelOptionsCache", "modelAccessCache", "orgModelDefaultCache", "cachedStatsigGates", "cachedExperimentFeatures", "cachedExperimentData", "claudeAiMcpEverConnected", "mcpNeedsAuthNoticed", "bridgeOauthDeadExpiresAt", "bridgeOauthDeadFailCount"]);
export function swappedConfig(current: any, incoming: any): any {
  invariant(incoming.oauthAccount?.emailAddress && incoming.oauthAccount?.accountUuid, "incoming account identity");
  const result = { ...current, oauthAccount: incoming.oauthAccount };
  delete result.userID;
  if (incoming.userID !== undefined) result.userID = incoming.userID;
  for (const key of Object.keys(result)) if (CACHE_KEYS.has(key) || key.startsWith("cachedGrowthBookFeatures")) delete result[key];
  return result;
}
export interface SwitchIO {
  read: typeof readCreds; write: (service: string, creds: KeychainCreds) => Promise<void>;
  delete: (service: string) => Promise<void>; profile: (creds: KeychainCreds) => Promise<{ email: string; uuid: string }>;
  refresh: typeof refreshCreds; poll: () => Promise<unknown>; checkpoint: (step: Journal["step"] | DeskJournal["step"]) => void;
  /** True while the item exists, false once it is confirmed absent; throws when that cannot be told. `read` says null for
   *  any failure, so only this may count an item as gone. */
  exists: (service: string) => Promise<boolean>;
  /** Called with "before <kind> <what>" and "after <kind> <what>" around each mutation of a detach, a restore and a desk
   *  move; fixtures throw from it to crash the run at that point. */
  fault?: (point: string) => void;
  /** True while SubRouter holds a refreshed login for the account that has not reached its own entry yet: the own entry
   *  then holds a spent refresh token, so a hand-back that copied it would give Claude Code a dead login (ISC-219). */
  unsaved?: (slug: string) => boolean;
}
const realIO: SwitchIO = {
  read: readCreds,
  write: async (service, creds) => {
    if (service !== DEFAULT_SERVICE) return writeCreds(service, creds);
    invariant(creds.claudeAiOauth?.accessToken, "default installation has a token");
    const acct = await defaultAccountName();
    if (acct !== null && acct !== (process.env.USER || "claude")) throw new Error("default keychain account name differs; refusing to create a duplicate item");
    await runSecurityInput(["add-generic-password", "-U", "-a", process.env.USER || "claude", "-s", service, "-w", JSON.stringify(creds)]);
  },
  delete: async service => {
    invariant((service !== DEFAULT_SERVICE && service.startsWith(DEFAULT_SERVICE + "-")) || service.startsWith(HANDBACK_PREFIX), "delete only an incoming store or a hand-back copy");
    try { await exec("security", ["delete-generic-password", "-s", service], { timeout: 20_000 }); } catch { throw new Error("keychain delete failed; run --status"); }
  },
  // Without -w the value is never printed: exit 0 is present, 44 is absent, anything else is doubt.
  exists: async service => {
    try { await exec("security", ["find-generic-password", "-s", service], { timeout: 20_000 }); return true; }
    catch (e) { if ((e as { code?: number }).code === 44) return false; throw new Error("keychain lookup failed; run --status"); }
  },
  profile: async creds => {
    invariant(creds.claudeAiOauth?.accessToken, "profile needs an access credential");
    const p = await oauthGet("/api/oauth/profile", creds.claudeAiOauth.accessToken);
    if (!p.ok) throw new Error(`HTTP ${p.status}`);
    const email = p.body?.account?.email, uuid = p.body?.account?.uuid;
    if (typeof email !== "string" || typeof uuid !== "string") throw new Error("profile identity unavailable");
    return { email, uuid };
  },
  refresh: refreshCreds, poll: () => pollInsideLock({ force: true }), checkpoint: () => {},
};
/**
 * The account attribute of the default credential item. null means the item is confirmed absent (security exit 44).
 * An item that exists but whose account cannot be read (missing, <NULL>, or an unrecognised shape) throws: treating
 * it as absent would let the caller add a second item beside it (losi-p1 tools-1#7).
 */
export async function defaultAccountName(run: typeof exec = exec): Promise<string | null> {
  // The service can also hold a legacy acct="claude-code-user" stub beside the live item; a bare lookup returns whichever
  // is listed first, so the item a switch writes (acct=$USER) is looked for by name before any other.
  const own = process.env.USER || "claude";
  try { await run("security", ["find-generic-password", "-s", DEFAULT_SERVICE, "-a", own], { timeout: 20_000 }); return own; }
  catch { /* no item under that account: read whichever item exists */ }
  let stdout: string;
  try {
    const result = await run("security", ["find-generic-password", "-s", DEFAULT_SERVICE], { timeout: 20_000 });
    stdout = String(result.stdout ?? "");
  } catch (e) { if ((e as { code?: number }).code === 44) return null; throw e; }
  const m = stdout.match(/^\s*"acct"<blob>=(?:"([^"]*)"|0x[0-9A-Fa-f]+\s+"([^"]*)")\s*$/m);
  const name = m?.[1] ?? m?.[2];
  if (!name) throw new Error("default keychain item exists but its account name is unreadable; refusing to treat it as absent");
  return name;
}
async function verifyStored(io: SwitchIO, service: string, expected: KeychainCreds): Promise<void> {
  const actual = await io.read(service);
  if (!actual || JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("credential write verification failed; run --status");
}
function journalWrite(p: Paths, j: Journal, step: Journal["step"], io?: SwitchIO): void {
  j.step = step;
  atomic(p.journal, JSON.stringify(j) + "\n");
  io?.checkpoint(step);
}
/** Where F13's detach and restore keep their journal: beside the switch journal in a file of their own, so a Codex switch
 *  left unfinished never blocks the desk's sync or its hand-back, and a desk journal is never written over a Codex one
 *  (ISC-220). AccountPool's poll refuses while either file is on disk. */
export function deskJournalPath(p: Paths): string { return join(dirname(p.journal), "account-switch-desk.journal.json"); }
function deskJournalWrite(p: Paths, j: DeskJournal, step: DeskJournal["step"], io: SwitchIO): void {
  j.step = step;
  validateJournal(j, null);
  atomic(deskJournalPath(p), JSON.stringify(j) + "\n");
  io.checkpoint(step);
}
function validateJournal(j: AnyJournal, reg: Registry | null): void {
  if (isDeskJournal(j)) {
    invariant(Object.keys(j).sort().join(",") === "harness,op,slug,step,ts", "journal contains public fields only");
    invariant(j.harness === "claude" && (j.op === "detach" ? ["save", "strip"] : j.op === "restore" ? ["install", "delete"] : []).includes(j.step), "known journal operation");
    invariant(/^[a-zA-Z0-9_-]+$/.test(j.slug) && (reg === null || reg.accounts.some(a => a.slug === j.slug)) && Number.isFinite(Date.parse(j.ts)), "registered journal identities");
    return;
  }
  invariant(reg !== null, "a switch journal is checked against its registry");
  invariant(Object.keys(j).sort().join(",") === "from,harness,step,to,ts", "journal contains public fields only");
  invariant(["claude", "codex"].includes(j.harness) && ["c", "d", "e", "f", "g"].includes(j.step), "known journal operation");
  invariant(j.from !== j.to && reg.accounts.some(a => a.slug === j.from) && reg.accounts.some(a => a.slug === j.to) && Number.isFinite(Date.parse(j.ts)), "registered journal identities");
}

/** Called under the pool lock; fixtures provide an in-memory Keychain. */
export async function planSwitch(slug: string, reg: Registry, p = paths(), io: SwitchIO = realIO, recovery?: Journal, recheck: () => Promise<void> = async () => {}, pool: () => PoolState | null = () => readState()): Promise<{ from: string; to: string }> {
  const target = reg.accounts.find(a => a.slug === slug);
  invariant(target, "registered incoming account");
  const team = teamRefusal(reg, slug);
  if (team) throw new Refusal(team);
  const configPath = join(p.home, ".claude.json");
  const stamp = statSync(configPath, { bigint: true }).mtimeNs;
  const current = json(configPath);
  const outgoing = recovery ? reg.accounts.find(a => a.slug === recovery.from) : outgoingAccount(reg, current.oauthAccount?.emailAddress, current.oauthAccount?.organizationUuid, pool());
  if (!outgoing) throw new Error("live outgoing account is not registered, or its row is ambiguous; run AccountPool.ts poll");
  if (outgoing.slug === slug) throw new Error("already on target account");
  const incomingConfigPath = join(store(reg, slug), ".claude.json");
  if (!existsSync(incomingConfigPath)) throw new Error(login(reg, slug, "claude"));
  const incomingConfig = json(incomingConfigPath);
  if (incomingConfig.oauthAccount?.emailAddress !== target.email) throw new Error("incoming store identity mismatch");
  const defaultCreds = await io.read(DEFAULT_SERVICE);
  if (!defaultCreds) throw new Error("default credential unavailable");
  // F13: an access-only default item is a detached desk's copy; saving it as the outgoing account's login would write it
  // over that account's full login in its own entry. A detached desk moves with writeDefaultAccessOnly instead (ISC-220).
  if (!recovery && !defaultCreds.claudeAiOauth?.refreshToken) throw new Error("default login is access-only (a detached desk); a switch would save it over the account's full login");
  const live = await io.profile(defaultCreds);
  const installed = Boolean(recovery && live.email === target.email && live.uuid === incomingConfig.oauthAccount.accountUuid);
  if (!installed && (live.email !== outgoing.email || live.uuid !== current.oauthAccount?.accountUuid)) throw new Error("default slot disagrees with config claim");
  const incomingService = serviceForDir(store(reg, slug));
  let incoming = installed ? defaultCreds : await io.read(incomingService);
  if (!incoming) throw new Error(login(reg, slug, "claude"));
  const j = recovery ?? { harness: "claude", from: outgoing.slug, to: slug, step: "c", ts: new Date().toISOString() };
  validateJournal(j, reg);
  if (!recovery) { invariant(!existsSync(p.journal), "recover prior journal first"); journalWrite(p, j, "c", io); }
  if (!installed) {
    incoming = await io.refresh(incoming);
    // Persist a rotated refresh credential immediately, including when validation rejects it.
    invariant(incomingService !== DEFAULT_SERVICE, "refresh remains in the incoming store");
    // Losing a rotated refresh token costs a 2FA login, so retry the write and verification once.
    let writeError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await io.write(incomingService, incoming); await verifyStored(io, incomingService, incoming); writeError = undefined; break; }
      catch (e) { writeError = e; if (attempt === 0) await Bun.sleep(500); }
    }
    if (writeError) throw writeError;
    const identity = await io.profile(incoming);
    if (identity.email !== target.email || identity.uuid !== incomingConfig.oauthAccount.accountUuid) throw new Error("incoming profile identity mismatch");
    journalWrite(p, j, "d", io);
    invariant(live.email === outgoing.email, "save outgoing before installing incoming");
    const outgoingSaved = withoutDefaultOnly(defaultCreds);
    await io.write(serviceForDir(store(reg, outgoing.slug)), outgoingSaved);
    await verifyStored(io, serviceForDir(store(reg, outgoing.slug)), outgoingSaved);
    const outgoingConfigPath = join(store(reg, outgoing.slug), ".claude.json");
    const outgoingConfig = existsSync(outgoingConfigPath) ? json(outgoingConfigPath) : {};
    delete outgoingConfig.userID;
    atomic(outgoingConfigPath, JSON.stringify({ ...outgoingConfig, oauthAccount: current.oauthAccount, ...(current.userID === undefined ? {} : { userID: current.userID }) }));
    journalWrite(p, j, "e", io);
    await recheck();
    const installing = keepDefaultOnly(incoming, defaultCreds);
    invariant(installing.claudeAiOauth?.accessToken, "validated incoming credential"); await io.write(DEFAULT_SERVICE, installing);
    await verifyStored(io, DEFAULT_SERVICE, installing);
  } else {
    const saved = await io.read(serviceForDir(store(reg, outgoing.slug)));
    if (!saved || (await io.profile(saved)).email !== outgoing.email) throw new Error("outgoing recovery store unavailable");
  }
  // Step f goes to disk before the incoming account's own entry is removed: from f on, the default slot is known to
  // hold the incoming login, so no recovery may put the outgoing one back over what is then its only copy.
  journalWrite(p, j, "f", io);
  if (await io.read(incomingService)) await io.delete(incomingService);
  atomic(configPath, JSON.stringify(swappedConfig(current, incomingConfig)), () => statSync(configPath, { bigint: true }).mtimeNs === stamp);
  journalWrite(p, j, "g", io);
  // Running sessions follow from here: the login and the identity claim are both in place (ISC-178).
  signalSessions(p);
  await io.poll();
  remove(p.journal);
  return { from: outgoing.slug, to: slug };
}

/** Auth files move only between the real Codex home and the account stores. */
export async function planCodexSwitch(slug: string, reg: Registry, p = paths(), recovery?: Journal, validate: (home: string) => Promise<boolean> = async home => {
  const auth = readAuth(home); return !!auth && !!await fetchUsage(auth);
}, checkpoint: (step: Journal["step"]) => void = () => {}, recheck: () => Promise<void> = async () => {}): Promise<{ from: string; to: string }> {
  const home = join(p.home, ".codex"), source = join(store(reg, slug), "auth.json"), dest = join(home, "auth.json");
  const outgoing = recovery ? reg.accounts.find(a => a.slug === recovery.from) : reg.accounts.find(a => a.email === authEmail(home));
  const target = reg.accounts.find(a => a.slug === slug);
  if (!outgoing || !target) throw new Error("live Codex identity is not registered");
  if (outgoing.slug === slug) throw new Error("already on target account");
  const installed = !!recovery && authEmail(home) === target.email;
  const incomingHome = installed ? home : store(reg, slug);
  if (existsSync(source) && !lstatSync(source).isFile()) throw new Error("Codex store auth must be a regular file");
  if (!lstatSync(dest).isFile()) throw new Error("Codex default auth must be a regular file");
  if (authEmail(incomingHome) !== target.email || !await validate(incomingHome)) throw new Error(login(reg, slug, "codex"));
  const saved = join(store(reg, outgoing.slug), "auth.json");
  const j: Journal = recovery ?? { harness: "codex", from: outgoing.slug, to: slug, step: "c", ts: new Date().toISOString() };
  validateJournal(j, reg);
  if (!recovery) invariant(!existsSync(p.journal), "recover prior journal first");
  if (!installed) {
    if (authEmail(home) !== outgoing.email) throw new Error("Codex outgoing identity changed");
    journalWrite(p, j, "d"); checkpoint("d");
    atomic(saved, readFileSync(dest, "utf8"));
    journalWrite(p, j, "e"); checkpoint("e");
    invariant(authEmail(store(reg, slug)) === target.email, "incoming Codex identity"); chmodSync(source, 0o600);
    // Stores and home must share a filesystem; EXDEV leaves the saved outgoing intact.
    invariant(statSync(source).mode % 512 === 0o600, "private Codex source"); await recheck(); renameSync(source, dest);
  } else if (authEmail(store(reg, outgoing.slug)) !== outgoing.email) throw new Error("Codex outgoing recovery store unavailable");
  invariant(authEmail(home) === target.email && existsSync(saved), "Codex move completed"); chmodSync(dest, 0o600);
  journalWrite(p, j, "g"); checkpoint("g");
  remove(p.journal);
  return { from: outgoing.slug, to: slug };
}

/** F13: a detach or a restore is finished from where it stopped; each step is safe to run again (ISC-220). False when there
 *  was none, or when its holder finished it while this waited for the lock: nothing was repaired then. */
async function finishDeskJournal(p: Paths, io: SwitchIO, getReg: (h: Harness) => Registry, pool: () => PoolState | null, inPoolLock: <T>(work: () => Promise<T>) => Promise<T>): Promise<boolean> {
  const file = deskJournalPath(p);
  if (!existsSync(file)) return false;
  const reg = getReg("claude");
  validateJournal(json(file) as DeskJournal, reg);
  return withPoolLock(() => inPoolLock(async () => {
    if (!existsSync(file)) return false;
    const j = json(file) as DeskJournal; validateJournal(j, reg);
    if (j.op === "detach") await detachNow(reg, p, io, pool, j); else await restoreNow(reg, p, io, pool, j);
    return true;
  }), { path: p.lock });
}
/** An interrupted account switch, finished or cancelled from its journal, for the harnesses named. False when there was
 *  none to finish, or its holder finished it while this waited for the lock. */
async function finishSwitchJournal(p: Paths, io: SwitchIO, getReg: (h: Harness) => Registry, gate: typeof liveGate, pool: () => PoolState | null, inPoolLock: <T>(work: () => Promise<T>) => Promise<T>, harnesses: Harness[]): Promise<boolean> {
  if (!existsSync(p.journal)) return false;
  const pending = json(p.journal) as Journal;
  if (!harnesses.includes(pending.harness)) return false;
  const reg = getReg(pending.harness); validateJournal(pending, reg);
  await checkGate(await gate(pending.harness, p));
  return withPoolLock(() => inPoolLock(async () => {
    if (!existsSync(p.journal)) return false;
    await checkGate(await gate(pending.harness, p));
    const j = json(p.journal) as AnyJournal; validateJournal(j, reg);
    invariant(!isDeskJournal(j), "a detach or restore journal lives in its own file");
    if (j.harness === "claude") {
      const outgoing = reg.accounts.find(a => a.slug === j.from)!;
      const outgoingService = serviceForDir(store(reg, outgoing.slug));
      const claim = json(join(p.home, ".claude.json")).oauthAccount;
      const creds = await io.read(DEFAULT_SERVICE);
      let identity: { email: string; uuid: string } | null = null;
      try { identity = creds ? await io.profile(creds) : null; } catch { identity = null; }
      if (identity?.email === outgoing.email && claim?.emailAddress === outgoing.email && identity.uuid === claim?.accountUuid) {
        // The default slot was never changed (any step before the install landed): cancel.
        // Store logins stay as they are, including a refreshed incoming credential.
        remove(p.journal);
      } else if (!creds?.claudeAiOauth?.accessToken && j.step === "e") {
        // Step d verified the outgoing login in its store. Restore into a slot known to have no login,
        // preserving any readable machine-local fields. A read failure alone cannot establish absence.
        const saved = await io.read(outgoingService);
        if (!saved || (await io.profile(saved)).email !== outgoing.email) throw new Error("outgoing recovery store unavailable");
        if (!creds && await io.exists(DEFAULT_SERVICE)) throw new Error("the default item exists but is unreadable; the interrupted switch is retried");
        const restoring = keepDefaultOnly(saved, creds ?? {});
        await io.write(DEFAULT_SERVICE, restoring);
        await verifyStored(io, DEFAULT_SERVICE, restoring);
        signalSessions(p);
        remove(p.journal);
      } else if (!identity) {
        throw new Error("the default login could not be identified; the interrupted switch is retried");
      } else await planSwitch(j.to, reg, p, io, j, async () => checkGate(await gate(j.harness, p)));
    } else await planCodexSwitch(j.to, reg, p, j, undefined, undefined, async () => checkGate(await gate(j.harness, p)));
    return true;
  }), { path: p.lock });
}

export async function status(p = paths(), io = realIO, getReg: (h: Harness) => Registry = registry, gate = liveGate, pool: () => PoolState | null = () => readState(), inPoolLock: <T>(work: () => Promise<T>) => Promise<T> = (work) => withRefreshLock(p, work)): Promise<string> {
  let repaired = "";
  if (await finishDeskJournal(p, io, getReg, pool, inPoolLock)) repaired = "repaired journal; ";
  if (await finishSwitchJournal(p, io, getReg, gate, pool, inPoolLock, ["claude", "codex"])) repaired = "repaired journal; ";
  let slot = "unavailable";
  try { const creds = await io.read(DEFAULT_SERVICE); if (creds) slot = (await io.profile(creds)).email; } catch { /* status still reports the claim */ }
  let claim = "unavailable";
  try { claim = json(join(p.home, ".claude.json"))?.oauthAccount?.emailAddress ?? "unavailable"; } catch { /* missing claim */ }
  const usage = pool();
  const row = usage && usage.active_email === claim ? usage.active_slug ?? "unknown" : "unknown";
  return `${repaired}Claude slot: ${slot}; claim: ${claim}; ${slot === claim && slot !== "unavailable" ? "match" : "unverified or mismatch"}; active row: ${row}\nCodex slot: ${authEmail(join(p.home, ".codex")) ?? "unavailable"}`;
}

function codexState(reg: Registry, p: Paths): SwitchState | null {
  const defaultHome = join(p.home, ".codex"), active = authEmail(defaultHome);
  const cacheDir = join(process.env.XDG_CACHE_HOME || join(p.home, ".cache"), "lifeos-statusline");
  const accounts: SwitchRow[] = reg.accounts.map(a => {
    const home = a.email === active ? defaultHome : store(reg, a.slug);
    const path = (a as { default?: boolean }).default ? join(cacheDir, "codex-usage.json") : join(cacheDir, `codex-usage-${a.slug}.json`);
    const email = authEmail(home);
    try {
      const c = json(path);
      const fetched = new Date(c.fetched_at * 1000).toISOString();
      return { slug: a.slug, email: c.email, authEmail: email, status: email ? "ok" : "needs-login", source: c.source, fetched_at: fetched, stale: c.email !== email || c.attempted_at !== c.fetched_at || existsSync(path + ".failed"), headroom: c.windows.length ? 100 - Math.max(...c.windows.map((w: { pct: number }) => w.pct)) : null };
    } catch { return { slug: a.slug, email: a.email, authEmail: email, status: "needs-login", source: "none", headroom: null }; }
  });
  const current = accounts.find(a => a.email === active);
  const usable = accounts.filter(a => !a.stale && a.source === "api" && a.email === a.authEmail);
  const recommendation = recommend(usable as AccountUsage[], current?.slug ?? null, reg);
  // Polls are sequential; each Codex cache must be from the same timer pass (at most 60s apart).
  const target = accounts.find(a => a.slug === recommendation.best);
  if (!current?.fetched_at || !target?.fetched_at || Math.abs(Date.parse(current.fetched_at) - Date.parse(target.fetched_at)) > 60_000) return null;
  return { fetched_at: target.fetched_at, active_email: active, active_slug: current?.slug ?? null, accounts, recommendation };
}
export interface AutoIO {
  registry: (h: Harness) => Registry; state: (h: Harness, reg: Registry) => SwitchState | null;
  live: (h: Harness) => string | null; gate: (h: Harness) => Promise<Gate>;
  execute: (h: Harness, slug: string, reg: Registry) => Promise<{ from: string; to: string }>;
  send: (text: string) => Promise<void>; log: string;
}
async function relay(text: string): Promise<void> {
  const cfg = json(join(getClaudeDir(), "LIFEOS", "USER", "RELAY", "state", "bridge-config.json"));
  const to = cfg.ownChannels?.numbers?.[0];
  if (typeof to !== "string" || !/^\+\d{8,15}$/.test(to)) throw new Error("Relay recipient unavailable");
  // The switch emoji leads the text here: the public origin table carries no switch origin (release ISA F11).
  const body = leadEmoji(text) ? text : `${CARD_EMOJI.switch} ${text}`;
  try { await exec("bun", [join(getClaudeDir(), "LIFEOS", "RELAY", "bridge", "send.ts"), to, body, "--origin", "account-switch"], { timeout: 30_000 }); } catch { throw new Error("Relay delivery failed"); }
}
/** After a switch the statusline's usage cache still holds the old account's numbers. Zeroing
 *  its stamps makes the next render refetch for the new account instead of trailing it by a TTL.
 *  Claude: fetched_at 0 hides the stale counters until the refetch lands. Codex: attempted_at 0
 *  forces the refetch while fetched_at keeps /acct's own freshness check honest. */
export function markUsageStale(h: Harness, cacheDir = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "lifeos-statusline")): void {
  const path = join(cacheDir, h === "claude" ? "usage.json" : "codex-usage.json");
  let cache: Record<string, unknown>;
  try { cache = json(path); } catch { return; /* no cache yet: the first render fetches anyway */ }
  invariant(cache !== null && typeof cache === "object" && !Array.isArray(cache), "usage cache is a JSON object");
  atomic(path, JSON.stringify(h === "claude" ? { ...cache, fetched_at: 0 } : { ...cache, attempted_at: 0 }));
}
const NO_GATE = async (): Promise<Gate> => ({ sessions: [], processes: [], workers: [] });
/**
 * Tells running sessions the login changed. When a plaintext `.credentials.json` exists in the config home, Claude Code
 * watches that file's modification time and ignores a Keychain change until it moves: measured on 2.1.329, a session
 * stayed on the old account 56 s after a Keychain rewrite and took the new one on the request after the time was
 * bumped (SubRouter ISA ISC-178). With no such file a session re-reads the Keychain itself. Only the time is set; the
 * file's bytes are never read or written, and a link is left alone.
 */
export function signalSessions(p: Paths, now = new Date()): boolean { return bumpSignal(p, now) === "sent"; }
/** "none" when there is no signal file (sessions then re-read the Keychain themselves), "failed" when there is one and its
 *  time could not be set, so the signal is still owed (review 3, item 10). */
function bumpSignal(p: Paths, now = new Date()): "sent" | "none" | "failed" {
  const path = join(configDirOf(p), ".credentials.json");
  let file: ReturnType<typeof lstatSync>;
  try { file = lstatSync(path); } catch (e) { return ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "") ? "none" : "failed"; }
  if (!file.isFile()) return "none";
  try { utimesSync(path, now, now); return "sent"; } catch { return "failed"; }
}
export const REFRESH_LOCK_STALE_MS = 60_000;
/**
 * Holds Claude Code's own login-refresh lock for the length of a move (SubRouter ISA ISC-179). Claude Code refreshes the
 * default login under a lock directory in its config home (`.oauth_refresh.lock`, stale after 60 s, per the 2.1.329
 * binary) and saves only if the stored login is still the one it refreshed. A refresh racing a switch would then be
 * dropped, leaving the outgoing account's saved copy with a spent refresh token. With the lock held, the two never overlap.
 */
export async function withRefreshLock<T>(p: Paths, work: () => Promise<T>, waitMs = 10_000, renewMs = REFRESH_LOCK_STALE_MS / 4): Promise<T> {
  const lock = join(configDirOf(p), ".oauth_refresh.lock");
  const start = Date.now();
  let mine: bigint;
  for (;;) {
    try { mkdirSync(lock); mine = statSync(lock, { bigint: true }).ino; break; } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return work(); // no config home: nothing refreshes there
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      // A holder that died leaves the directory behind; Claude Code takes one over after the same 60 s. Remove only the
      // directory that was seen stale, so one a live holder made in the meantime is left alone.
      try {
        const seen = statSync(lock, { bigint: true });
        if (Date.now() - Number(seen.mtimeMs) > REFRESH_LOCK_STALE_MS) { if (statSync(lock, { bigint: true }).ino === seen.ino) rmdirSync(lock); continue; }
      } catch { continue; }
      if (Date.now() - start >= waitMs) throw new Error("Claude Code is refreshing its login; the switch waits for the next tick");
      await Bun.sleep(Math.min(250, waitMs));
    }
  }
  // Renewed while held, so a move that waits on a slow Keychain call never reads as stale and is never taken over midway.
  const renew = setInterval(() => {
    try { if (statSync(lock, { bigint: true }).ino === mine) { const t = new Date(); utimesSync(lock, t, t); } } catch { /* gone: nothing to renew */ }
  }, renewMs);
  // Release only our own directory: if Claude Code took the lock over anyway, it is theirs.
  try { return await work(); } finally {
    clearInterval(renew);
    try { if (statSync(lock, { bigint: true }).ino === mine) rmdirSync(lock); } catch { /* already gone */ }
  }
}
/**
 * A reason the desk must not switch now, or null (SubRouter ISA ISC-180). Claude Code carries a session-owner check,
 * off by default (`tengu_bubbly_fountain` in the 2.1.329 binary), that makes a session refuse every request once the
 * stored login belongs to another account. While this install's cached flags say it is on, a switch would stop every
 * running session, so the desk stays put.
 */
export function deskHold(p = paths()): string | null {
  try {
    const flags = json(join(p.home, ".claude.json"))?.cachedGrowthBookFeatures;
    if (flags && typeof flags === "object" && flags.tengu_bubbly_fountain === true) return "Claude Code is holding each session to its own account";
  } catch { /* an unreadable config says nothing either way */ }
  return null;
}
/**
 * SubRouter's desk switcher (SubRouter ISA F12): the journaled move with no live-session gate. Claude Code 2.1.329 sends
 * its next request on a replaced login (ISC-162), so running sessions follow the switch and none has to stop first.
 * Refuses while a journal is on disk; `recoverDesk` finishes that one first.
 */
export async function switchDesk(slug: string, reg: Registry = registry("claude"), p = paths(), io: SwitchIO = realIO, lockWaitMs = 10_000): Promise<{ from: string; to: string }> {
  // One lock order everywhere: the pool lock, then Claude Code's refresh lock for the move alone. The poll that ends a
  // hand-run switch is many network calls, so the desk skips it: both locks are held for the move and nothing more, and
  // the caller's own poll catches up.
  const quiet: SwitchIO = { ...io, poll: async () => undefined };
  const result = await withPoolLock(() => withRefreshLock(p, async () => {
    if (existsSync(p.journal) || existsSync(deskJournalPath(p))) throw new Error("unfinished switch; recover first");
    return planSwitch(slug, reg, p, quiet);
  }, lockWaitMs), { path: p.lock });
  // Only the real home has a status-line cache to mark; a fixture home has none.
  if (p.home === homedir()) { try { markUsageStale("claude"); } catch { /* the switch landed; a stale meter must never fail it */ } }
  return result;
}
/** The pooled slugs an unfinished Claude journal names (a switch's two, a detach's or a restore's one), so SubRouter's
 *  refresher leaves them alone until it is finished (ISC-220); "*" when the journal does not read; none without one. */
export function pendingSlugs(p = paths()): string[] {
  const out: string[] = [];
  try {
    if (existsSync(deskJournalPath(p))) out.push((json(deskJournalPath(p)) as DeskJournal).slug);
    if (existsSync(p.journal)) { const j = json(p.journal) as Journal; if (j.harness === "claude") out.push(j.from, j.to); }
  } catch { return ["*"]; }
  return out;
}
/** True when a detach or a restore, or a Claude switch, was left unfinished. A Codex journal is not the desk's to finish. */
export function deskPending(p = paths()): boolean {
  if (existsSync(deskJournalPath(p))) return true;
  if (!existsSync(p.journal)) return false;
  try { return (json(p.journal) as Journal).harness === "claude"; } catch { return true; }
}
/** Finishes or cancels an interrupted detach, restore or Claude switch from its journal, without the live-session gate
 *  (ISC-166). A Codex journal is left for `--status`, which checks Codex's live sessions first. */
export async function recoverDesk(p = paths(), io: SwitchIO = realIO, getReg: (h: Harness) => Registry = registry, pool: () => PoolState | null = () => readState()): Promise<boolean> {
  if (!deskPending(p)) return false;
  const quiet: SwitchIO = { ...io, poll: async () => undefined };
  const inLock = <T,>(work: () => Promise<T>) => withRefreshLock(p, work);
  await finishDeskJournal(p, quiet, getReg, pool, inLock);
  await finishSwitchJournal(p, quiet, getReg, NO_GATE, pool, inLock, ["claude"]);
  return true;
}
// ── F13: the default login is one more slot (SubRouter ISA ISC-216..220) ───────────────────────────────────────────────
// While the desk switcher is on, every pooled account's full login sits in its own entry, where SubRouter is its one
// refresher, and the default item holds an access-only copy of the desk account's login beside this Mac's MCP keys. So the
// desk's account is open to slots like any other, and a desk move writes the default item alone. Every stop (pause,
// uninstall, the switcher off) puts the full login back in the default item and removes the own entry, so Claude Code is
// that login's only refresher again (Fail open to direct).

/** Where a hand-back keeps a copy of the account's full login while its own entry is deleted (review 3, item 1): the
 *  Keychain has no compare-and-swap, so a sign-in can land in the default item between the last check and the delete, and
 *  a crash then would leave the login nowhere. The name is outside the `Claude Code-credentials` prefix, so AccountPool's
 *  poll never reads or refreshes it, and it is removed once the default item is verified to hold the login. */
const HANDBACK_PREFIX = "SubRouter-handback-";
function handbackService(slug: string): string {
  invariant(/^[a-zA-Z0-9_-]+$/.test(slug), "plain slug");
  return HANDBACK_PREFIX + slug;
}
const fullLogin = (c: KeychainCreds | null): c is KeychainCreds => !!(c?.claudeAiOauth?.accessToken && c.claudeAiOauth.refreshToken);
/** A desk journal beside a default item the lookup confirms is gone (a sign-out, a hand delete): nothing is left to detach
 *  or hand back, and the account's full login is its own entry, where a login that is not the default one lives. The
 *  journal goes once that entry reads whole, put back from the hand-back copy if the delete had already landed; a lookup
 *  that fails throws and keeps it (review 3, item 9). */
async function defaultGone(io: SwitchIO, journal: string, ownService: string, slug: string): Promise<boolean> {
  if (await io.exists(DEFAULT_SERVICE)) return false;
  const copy = handbackService(slug);
  let own = await io.read(ownService);
  if (!fullLogin(own)) {
    const read = await io.read(copy);
    if (!fullLogin(read)) return false;
    const kept = withoutDefaultOnly(read);
    invariant(DEFAULT_ONLY_KEYS.every(k => kept[k] === undefined), "an own entry gets the full login and no machine keys");
    await mutate(io, "write own", () => io.write(ownService, kept));
    await verifyStored(io, ownService, kept);
    own = kept;
  }
  if (await io.exists(copy)) await mutate(io, "delete handback", () => io.delete(copy));
  await mutate(io, "journal remove", () => remove(journal));
  return true;
}
/** A login with its refresh token taken out: what the default item holds while the desk is detached. */
function accessOnly(o: NonNullable<KeychainCreds["claudeAiOauth"]>): Record<string, unknown> {
  const entry: Record<string, unknown> = { ...o };
  delete entry.refreshToken;
  return entry;
}
/** True while the default item holds an access-only login, false while it holds a full one, null when it does not read. */
export async function defaultAccessOnly(io: SwitchIO = realIO): Promise<boolean | null> {
  const c = await io.read(DEFAULT_SERVICE);
  if (!c?.claudeAiOauth?.accessToken) return null;
  return !c.claudeAiOauth.refreshToken;
}
/** True only when the default item is confirmed absent (the Keychain lookup says so), false while it exists; throws when
 *  the lookup fails. `read` says null for any failure, so only this lets a stop find no default login to hand back. */
export async function defaultAbsent(io: SwitchIO = realIO): Promise<boolean> {
  return !(await io.exists(DEFAULT_SERVICE));
}
/** The registry row the identity claim in ~/.claude.json names (or `slug`, a journal's), refused when it is a team seat or
 *  out of the pool. A hand-back, and the finish of a detach already under way, resolve it with `refuse` false: those
 *  refusals guard a new detach and a desk move, never the way back to Claude Code as the login's one refresher (ISC-219). */
function deskAccount(reg: Registry, p: Paths, pool: () => PoolState | null, slug?: string, refuse = true): { acct: RegistryAccount; current: any } {
  const current = json(join(p.home, ".claude.json"));
  const acct = slug ? reg.accounts.find(a => a.slug === slug) : outgoingAccount(reg, current.oauthAccount?.emailAddress, current.oauthAccount?.organizationUuid, pool());
  if (!acct) throw new Error("live default account is not registered, or its row is ambiguous; run AccountPool.ts poll");
  if (!refuse) return { acct, current };
  const team = teamRefusal(reg, acct.slug);
  if (team) throw new Refusal(team);
  if (acct.pool === false) throw new Refusal(`${acct.slug} is out of the pool ("pool": false)`);
  return { acct, current };
}
/** One mutation of a detach, a restore or a desk move, bracketed by the fault hook fixtures crash it at. */
async function mutate<T>(io: SwitchIO, point: string, work: () => Promise<T> | T): Promise<T> {
  io.fault?.(`before ${point}`);
  const r = await work();
  io.fault?.(`after ${point}`);
  return r;
}
/** Every write and delete acts on the read it was decided on: the default item is read again just before it, and the
 *  step is refused when anything in it changed, a hand sign-in, a refresh Claude Code made or an MCP sign-in. The
 *  Keychain has no compare-and-swap, so this shrinks the window to one read; the next tick decides again (ISC-220). */
async function unchangedDefault(io: SwitchIO, seen: KeychainCreds): Promise<void> {
  const now = await io.read(DEFAULT_SERVICE);
  if (!now || JSON.stringify(now) !== JSON.stringify(seen)) throw new Error("default item changed since it was read; the next tick retries");
}
/** The login each config home's running sessions were last told about, by a hash: a signal that did not go out (a
 *  check that failed after the write landed, a process that stopped first) is owed even when the Keychain already
 *  matches, and the next sync sends it. Held in memory, so a restart owes one signal, which costs a re-read (ISC-178). */
const signaled = new Map<string, string>();
function loginMark(c: KeychainCreds): string {
  const o = c.claudeAiOauth;
  return new Bun.CryptoHasher("sha256").update(`${o?.accessToken ?? ""}\x00${o?.expiresAt ?? ""}`).digest("hex").slice(0, 16);
}
function signalLogin(p: Paths, c: KeychainCreds): void {
  // Recorded only once it went out (or there is no file to signal): a failed bump leaves it owed to the next sync.
  if (bumpSignal(p) === "failed") signaled.delete(configDirOf(p));
  else signaled.set(configDirOf(p), loginMark(c));
}
/** The account's own config carries the identity a slot's config names (slots.ts identityOf). Written whenever it does not
 *  match the claim, on its own step, so a crash between the login copy and this file is repaired by the next run. Only
 *  while the claim names this account: a claim that moved to another account says nothing about this one. */
async function repairOwnConfig(reg: Registry, io: SwitchIO, acct: RegistryAccount, current: any): Promise<void> {
  if (current.oauthAccount?.emailAddress !== acct.email || !current.oauthAccount?.accountUuid) return;
  const configPath = join(store(reg, acct.slug), ".claude.json");
  const ownConfig = existsSync(configPath) ? json(configPath) : {};
  if (ownConfig.oauthAccount?.emailAddress === acct.email && ownConfig.oauthAccount?.accountUuid === current.oauthAccount.accountUuid) return;
  delete ownConfig.userID;
  await mutate(io, "config own", () => atomic(configPath, JSON.stringify({ ...ownConfig, oauthAccount: current.oauthAccount, ...(current.userID === undefined ? {} : { userID: current.userID }) })));
}

/** Moves the desk account's full login from the default item to its own entry and leaves an access-only copy behind
 *  (ISC-216). Journaled, under the pool lock and then Claude Code's refresh lock (ISC-220). */
export async function detachDefault(reg: Registry = registry("claude"), p = paths(), io: SwitchIO = realIO, lockWaitMs = 10_000, pool: () => PoolState | null = () => readState()): Promise<{ slug: string; changed: boolean }> {
  return withPoolLock(() => withRefreshLock(p, async () => {
    if (deskPending(p)) throw new Error("unfinished switch; recover first");
    return detachNow(reg, p, io, pool);
  }, lockWaitMs), { path: p.lock });
}

/** Called under both locks. Each step reads where the login is now, so a recovery from either journal step runs it again. */
async function detachNow(reg: Registry, p: Paths, io: SwitchIO, pool: () => PoolState | null, recovery?: DeskJournal): Promise<{ slug: string; changed: boolean }> {
  // A detach under way is finished whatever the registry says since; the refusals guard starting one.
  const { acct, current } = deskAccount(reg, p, pool, recovery?.slug, !recovery);
  const ownService = serviceForDir(store(reg, acct.slug));
  const journal = deskJournalPath(p);
  const def = await io.read(DEFAULT_SERVICE);
  if (!def?.claudeAiOauth?.accessToken) {
    if (recovery && await defaultGone(io, journal, ownService, acct.slug)) return { slug: acct.slug, changed: false };
    throw new Error("default credential unavailable; it is never written over");
  }
  let own = await io.read(ownService);
  if (!def.claudeAiOauth.refreshToken) {
    // Already access-only: done once the account's own entry holds the full login, and never written while it does not.
    if (!own?.claudeAiOauth?.refreshToken) throw new Error(`default login holds no refresh token and neither does ${acct.slug}'s own entry; sign it in again`);
    await repairOwnConfig(reg, io, acct, current);
    if (recovery) {
      // A detach that stopped after the strip: its signal may never have gone out.
      await mutate(io, "signal default", () => signalLogin(p, def));
      await mutate(io, "journal remove", () => remove(journal));
    }
    return { slug: acct.slug, changed: false };
  }
  // While the default item holds a refresh token it is the newest copy: Claude Code is its one refresher until the strip
  // below, and SubRouter never refreshes an own entry whose account's full login is in the default item. So a rotation
  // Claude Code made while a crashed detach waited is saved here, never the older token (ISC-220). Whose login it is is
  // settled before any journal is written, as planSwitch does: a sign-in by hand to another account is then a failed
  // detach with nothing on disk, never a journal no recovery can finish (review 2, item 4).
  const differs = own?.claudeAiOauth?.refreshToken !== def.claudeAiOauth.refreshToken;
  // An own entry that already holds a full login with a later expiry is the newer copy (a refresh landed there after a
  // crashed hand-back, say): the default item's login is then not saved over it, only stripped (review 3, item 6).
  const ownNewer = !!own?.claudeAiOauth?.refreshToken && own.claudeAiOauth.expiresAt > def.claudeAiOauth.expiresAt;
  const save = differs && !ownNewer;
  const cancel = async (): Promise<{ slug: string; changed: boolean }> => {
    await mutate(io, "journal remove", () => remove(journal));
    return { slug: acct.slug, changed: false };
  };
  if (differs) {
    // A network wait: a failure throws and the next tick retries; only a profile that names another account cancels.
    let live: { email: string; uuid: string } | null = null;
    try { live = await io.profile(def); }
    catch (e) {
      // A recovery whose default login's access token is refused (expired and never refreshed, since no session ran) would
      // wedge every poll and stop behind its journal (round 1, item 3). The default item is still full here, so the
      // detach is cancelled unless it must strip: its full login stays where it is and the own entry is kept, a mirror
      // while the claim names this account (AccountPool refreshAuthority), its account's login when a sign-in moved the
      // claim, and the next tick starts again. Beside a newer own entry the default item holds the older login this
      // detach identified before its journal: a sign-in by hand since is never refused, and one old enough to have
      // expired has moved the claim. So the strip goes on while the claim still names this account.
      if (!recovery || !/HTTP 401\b/.test(String(e))) throw e;
      if (!ownNewer || current.oauthAccount?.emailAddress !== acct.email) return cancel();
    }
    if (live && live.email !== acct.email) {
      if (!recovery) throw new Error("default slot disagrees with config claim");
      // Another account's full login holds the default item, by hand: the detach is moot. This account's full login is in
      // its own entry if the save step landed, and otherwise it was replaced as plain Claude Code replaces it.
      return cancel();
    }
    if (live && (current.oauthAccount?.emailAddress !== acct.email || live.uuid !== current.oauthAccount?.accountUuid)) throw new Error("default slot disagrees with config claim");
  }
  const j: DeskJournal = recovery ?? { harness: "claude", op: "detach", slug: acct.slug, step: "save", ts: new Date().toISOString() };
  validateJournal(j, reg);
  if (!recovery) { invariant(!existsSync(journal), "recover prior journal first"); await mutate(io, "journal save", () => deskJournalWrite(p, j, "save", io)); }
  if (save) {
    const saved = withoutDefaultOnly(def);
    invariant(saved.claudeAiOauth?.refreshToken && DEFAULT_ONLY_KEYS.every(k => saved[k] === undefined), "an own entry gets the full login and no machine keys");
    // The login identified above is the one saved: the profile call is a network wait, and a sign-in may land in it.
    await unchangedDefault(io, def);
    await mutate(io, "write own", () => io.write(ownService, saved));
    await verifyStored(io, ownService, saved);
    own = saved;
  }
  await repairOwnConfig(reg, io, acct, current);
  if (j.step !== "strip") await mutate(io, "journal strip", () => deskJournalWrite(p, j, "strip", io));
  const cur = await io.read(DEFAULT_SERVICE);
  if (!cur?.claudeAiOauth?.accessToken) throw new Error("default credential unavailable; it is never written over");
  const rt = own!.claudeAiOauth!.refreshToken;
  // The strip acts on the login identified above: the one saved, or, beside a newer own entry, the older one it replaces.
  if (cur.claudeAiOauth.refreshToken && cur.claudeAiOauth.refreshToken !== def.claudeAiOauth.refreshToken) throw new Error("default login changed during the detach; the next tick retries it");
  let landed = cur;
  if (cur.claudeAiOauth.refreshToken) {
    const next: KeychainCreds = { ...cur, claudeAiOauth: accessOnly(cur.claudeAiOauth) as KeychainCreds["claudeAiOauth"] };
    invariant(next.claudeAiOauth?.accessToken && !("refreshToken" in next.claudeAiOauth), "the default item keeps an access-only login");
    invariant(!JSON.stringify(next).includes(rt) && !JSON.stringify(next).includes(cur.claudeAiOauth.refreshToken), "the default item never carries the account's refresh token while detached");
    await unchangedDefault(io, cur);
    await mutate(io, "write default", () => io.write(DEFAULT_SERVICE, next));
    await verifyStored(io, DEFAULT_SERVICE, next);
    landed = next;
  }
  await mutate(io, "signal default", () => signalLogin(p, landed));
  await mutate(io, "journal remove", () => remove(journal));
  return { slug: acct.slug, changed: true };
}

/** Puts the desk account's full login back in the default item, every other key kept, and then removes its own entry so
 *  Claude Code is its only refresher again (ISC-219). Finishes any interrupted desk journal first. Needs no network on its
 *  normal path and no running SubRouter, so `subrouter uninstall` and `--restore-default` work with the daemon dead. */
export async function restoreDefault(reg: Registry = registry("claude"), p = paths(), io: SwitchIO = realIO, lockWaitMs = 10_000, pool: () => PoolState | null = () => readState(), held?: (slug: string) => boolean): Promise<{ slug: string | null; changed: boolean; absent?: true }> {
  // `held` is SubRouter's: an account it holds a refreshed login for that has not reached its own entry (review 2, item 5).
  const hio: SwitchIO = held ? { ...io, unsaved: held } : io;
  // A detach left unfinished is unwound inside this hand-back's own locks, never finished first: finishing it can need the
  // network and strips the default item only for this to put it back (round 1, item 3).
  if (deskPending(p) && !pendingDetach(p, reg)) await recoverDesk(p, hio, () => reg, pool);
  return withPoolLock(() => withRefreshLock(p, async () => {
    const detach = pendingDetach(p, reg);
    if (detach) { const unwound = await unwindDetach(reg, p, hio, pool, detach); if (unwound) return unwound; }
    if (deskPending(p)) throw new Error("unfinished switch; recover first");
    return restoreNow(reg, p, hio, pool);
  }, lockWaitMs), { path: p.lock });
}

/** The unfinished detach journal on disk, or null when there is none (or the desk journal is a restore's). */
function pendingDetach(p: Paths, reg: Registry): DeskJournal | null {
  const file = deskJournalPath(p);
  if (!existsSync(file)) return null;
  const j = json(file) as DeskJournal;
  validateJournal(j, reg);
  return j.op === "detach" ? j : null;
}

/** Called under both locks: a hand-back over an unfinished detach. A default item already stripped (or gone) finishes the
 *  detach, which is local then, and the hand-back follows. A default item still full keeps the login: with no own entry
 *  nothing was saved and the journal is cancelled; with one, the own entry is reconciled with it and removed as a
 *  hand-back's delete step does, the journal saying so first so a crash is finished as a hand-back. No network unless
 *  the own entry holds another refresh token than the default item. Null when the hand-back still has to run. */
async function unwindDetach(reg: Registry, p: Paths, io: SwitchIO, pool: () => PoolState | null, j: DeskJournal): Promise<{ slug: string | null; changed: boolean; absent?: true } | null> {
  const { acct } = deskAccount(reg, p, pool, j.slug, false);
  const def = await io.read(DEFAULT_SERVICE);
  if (!def?.claudeAiOauth?.refreshToken) { await detachNow(reg, p, io, pool, j); return null; }
  if (!(await io.exists(serviceForDir(store(reg, acct.slug))))) { await mutate(io, "journal remove", () => remove(deskJournalPath(p))); return null; }
  const restore: DeskJournal = { harness: "claude", op: "restore", slug: j.slug, step: "delete", ts: j.ts };
  await mutate(io, "journal delete", () => deskJournalWrite(p, restore, "delete", io));
  return restoreNow(reg, p, io, pool, restore);
}

async function restoreNow(reg: Registry, p: Paths, io: SwitchIO, pool: () => PoolState | null, recovery?: DeskJournal): Promise<{ slug: string | null; changed: boolean; absent?: true }> {
  const def = await io.read(DEFAULT_SERVICE);
  // No default login at all, confirmed by the lookup, and no journal: nothing to hand back, and every account's full login
  // is in its own entry, where a login that is not the default one lives. A lookup that fails throws (Gate A, ISC-219).
  if (def === null && !recovery && !(await io.exists(DEFAULT_SERVICE))) return { slug: null, changed: false, absent: true };
  if (!def?.claudeAiOauth?.accessToken) {
    if (recovery) {
      const { acct } = deskAccount(reg, p, pool, recovery.slug, false);
      if (await defaultGone(io, deskJournalPath(p), serviceForDir(store(reg, acct.slug)), acct.slug)) return { slug: acct.slug, changed: false, absent: true };
    }
    throw new Error("default credential unavailable; it is never written over");
  }
  if (!recovery && def.claudeAiOauth.refreshToken) {
    // Already full: nothing to hand back, whatever account it is (a default login outside the pool included).
    let slug: string | null = null;
    try { slug = deskAccount(reg, p, pool, undefined, false).acct.slug; } catch { slug = null; }
    return { slug, changed: false };
  }
  // The claim's row, or the journal's, with no team or pool refusal: an account that left the pool since its detach is
  // exactly one whose login goes back to Claude Code (review 2, item 7).
  const { acct, current } = deskAccount(reg, p, pool, recovery?.slug, false);
  const ownService = serviceForDir(store(reg, acct.slug));
  const copy = handbackService(acct.slug);
  const journal = deskJournalPath(p);
  // Its own entry then holds a spent refresh token, so copying it into the default item would hand Claude Code a dead login.
  if (io.unsaved?.(acct.slug)) throw new Error(`${acct.slug} has a refreshed login not yet saved to its own entry; the hand-back waits for it`);
  const j: DeskJournal = recovery ?? { harness: "claude", op: "restore", slug: acct.slug, step: "install", ts: new Date().toISOString() };
  validateJournal(j, reg);
  if (!recovery) {
    const own = await io.read(ownService);
    if (!own?.claudeAiOauth?.refreshToken) throw new Error(`default login is access-only and ${acct.slug}'s own entry holds no full login; sign it in again`);
    invariant(!existsSync(journal), "recover prior journal first");
    await mutate(io, "journal install", () => deskJournalWrite(p, j, "install", io));
  }
  if (j.step === "install") {
    const cur = await io.read(DEFAULT_SERVICE);
    if (!cur?.claudeAiOauth?.accessToken) {
      if (await defaultGone(io, journal, ownService, acct.slug)) return { slug: acct.slug, changed: false, absent: true };
      throw new Error("default credential unavailable; it is never written over");
    }
    // A default item that already holds a refresh token took the install before a crash, or a sign-in by hand since: it
    // is left as it is, and the delete step below decides whose it is.
    if (!cur.claudeAiOauth.refreshToken) {
      const own = await io.read(ownService);
      if (!own?.claudeAiOauth?.refreshToken) throw new Error(`default login is access-only and ${acct.slug}'s own entry holds no full login; sign it in again`);
      const next: KeychainCreds = { ...cur, claudeAiOauth: own.claudeAiOauth };
      invariant(next.claudeAiOauth?.refreshToken && next.claudeAiOauth.accessToken, "the default item gets the full login back");
      await unchangedDefault(io, cur);
      await mutate(io, "write default", () => io.write(DEFAULT_SERVICE, next));
      await verifyStored(io, DEFAULT_SERVICE, next);
    }
    await mutate(io, "journal delete", () => deskJournalWrite(p, j, "delete", io));
  }
  // The own entry goes only once the default item, read again now, holds this account's full login: before that the own
  // entry may be the only copy.
  let cur = await io.read(DEFAULT_SERVICE);
  if (!cur?.claudeAiOauth?.refreshToken) throw new Error(`default item holds no full login yet; ${acct.slug}'s own entry is kept`);
  // The hand-back copy goes once the default item is known to hold this account's login, with the journal: from then on
  // nothing may put it back.
  const finish = async (): Promise<void> => {
    if (await io.exists(copy)) await mutate(io, "delete handback", () => io.delete(copy));
    await mutate(io, "journal remove", () => remove(journal));
  };
  /** Whose login the default item holds, when its refresh token is not `rt`: the profile says, and offline it is retried.
   *  An access token the profile refuses (HTTP 401: expired, as no default-home session ran since) never answers, so the
   *  claim decides, as AccountPool's refreshAuthority does: a sign-in by hand to another account moves it, and a refresh
   *  by Claude Code does not. */
  const another = async (rt: string | undefined): Promise<boolean> => {
    if (rt === cur!.claudeAiOauth!.refreshToken) return false;
    try { return (await io.profile(cur!)).email !== acct.email; }
    catch (e) {
      if (!/HTTP 401\b/.test(String(e))) throw e;
      return current.oauthAccount?.emailAddress !== acct.email;
    }
  };
  const own = await io.read(ownService);
  if (!own) {
    // The reader says null for any failure: only a confirmed absence means the delete already happened.
    if (await io.exists(ownService)) throw new Error(`${acct.slug}'s own entry did not read; it is kept and the hand-back is retried`);
    // The delete landed and the run stopped before it was checked. Its copy is this account's full login until that check:
    // another account's login in the default item now means a sign-in took it out first, and the copy goes back.
    const kept = await io.read(copy);
    if (!kept && await io.exists(copy)) throw new Error(`${acct.slug}'s hand-back copy did not read; it is kept and the hand-back is retried`);
    if (fullLogin(kept) && await another(kept.claudeAiOauth!.refreshToken)) {
      const back = withoutDefaultOnly(kept);
      invariant(DEFAULT_ONLY_KEYS.every(k => back[k] === undefined), "the own entry goes back whole, with no machine keys");
      await mutate(io, "write own", () => io.write(ownService, back));
      await verifyStored(io, ownService, back);
      await finish();
      return { slug: acct.slug, changed: true };
    }
  } else {
    if (await another(own.claudeAiOauth?.refreshToken)) {
      // Another account holds the default item now, by hand: this account's full login is its own entry again, which
      // is where a login that is not the default one lives. Nothing to hand back, and the entry stays.
      await finish();
      return { slug: acct.slug, changed: true };
    }
    if (own.claudeAiOauth?.refreshToken && own.claudeAiOauth.refreshToken !== cur.claudeAiOauth.refreshToken && own.claudeAiOauth.expiresAt > cur.claudeAiOauth.expiresAt) {
      // The own entry was refreshed after the install, so its refresh token is the live one and the default item's is spent
      // (review 3, item 1): its login goes into the default item before the own entry may go.
      const next: KeychainCreds = { ...cur, claudeAiOauth: own.claudeAiOauth };
      invariant(next.claudeAiOauth?.refreshToken && next.claudeAiOauth.accessToken, "the default item gets the newer full login");
      await unchangedDefault(io, cur);
      await mutate(io, "write default", () => io.write(DEFAULT_SERVICE, next));
      await verifyStored(io, DEFAULT_SERVICE, next);
      cur = next;
    }
    // An own entry saved by an F12 switch before F13 can still carry mcpOAuthClientConfig (and a refresh keeps every key),
    // so the copy that may go back to it is the login alone: machine keys belong to the default item (round 1, item 2).
    const handback = withoutDefaultOnly(own);
    invariant(DEFAULT_ONLY_KEYS.every(k => handback[k] === undefined), "an own entry holds no machine keys");
    if (fullLogin(handback)) {
      await mutate(io, "write handback", () => io.write(copy, handback));
      await verifyStored(io, copy, handback);
    }
    await unchangedDefault(io, cur);
    await mutate(io, "delete own", () => io.delete(ownService));
    // A sign-in that landed in the default item between the check and the delete took this account's login out of it,
    // so the own entry was then its only full copy: it goes back, and the next attempt decides again.
    const after = await io.read(DEFAULT_SERVICE);
    if (!after || JSON.stringify(after) !== JSON.stringify(cur)) {
      invariant(handback.claudeAiOauth?.accessToken && DEFAULT_ONLY_KEYS.every(k => handback[k] === undefined), "the own entry goes back whole, with no machine keys");
      await io.write(ownService, handback);
      await verifyStored(io, ownService, handback);
      throw new Error(`default item changed during the hand-back; ${acct.slug}'s own entry is kept and the next attempt retries`);
    }
    if (await io.exists(ownService)) throw new Error(`${acct.slug}'s own entry is still there after its delete; the hand-back is retried`);
  }
  await mutate(io, "signal default", () => signalLogin(p, cur!));
  await finish();
  return { slug: acct.slug, changed: true };
}

/** The desk's steady state while detached (ISC-216, ISC-218): the default item gets `slug`'s current login without its
 *  refresh token, every other key kept. For the account the identity claim already names this is the sync that carries
 *  each refresh to running sessions; for another it is a desk move, and the claim follows. No account's own entry is
 *  written or deleted, so a crash between the item and the claim leaves every full login where it was, and the next
 *  tick's sync puts the item back in line with the claim. The write is conditional: the default item is read again just
 *  before it and the sync is skipped, for the next tick, when anything in it changed, an MCP sign-in included. */
export async function writeDefaultAccessOnly(slug: string, reg: Registry = registry("claude"), p = paths(), io: SwitchIO = realIO, lockWaitMs = 10_000, pool: () => PoolState | null = () => readState()): Promise<{ from: string; to: string; changed: boolean }> {
  // Most ticks find the item current; that is read with no lock taken, so a steady desk holds neither lock.
  const plan = await accessOnlyPlan(slug, reg, p, io, pool);
  if (!plan.changed) {
    if (signaled.get(configDirOf(p)) !== loginMark(plan.cur)) signalLogin(p, plan.cur);
    return { from: plan.from, to: plan.to, changed: false };
  }
  // Only a Claude journal or a desk journal stops it: a Codex switch never touches the default item (review 2, item 7).
  const result = await withPoolLock(() => withRefreshLock(p, async () => {
    if (deskPending(p)) throw new Error("unfinished switch; recover first");
    return accessOnlyNow(slug, reg, p, io, pool);
  }, lockWaitMs), { path: p.lock });
  if (result.from !== result.to && p.home === homedir()) { try { markUsageStale("claude"); } catch { /* the move landed; a stale meter must never fail it */ } }
  return result;
}

async function accessOnlyPlan(slug: string, reg: Registry, p: Paths, io: SwitchIO, pool: () => PoolState | null): Promise<{ from: string; to: string; changed: boolean; cur: KeychainCreds; entry: Record<string, unknown> }> {
  const target = reg.accounts.find(a => a.slug === slug);
  if (!target) throw new Error(`unknown slug ${slug}`);
  const team = teamRefusal(reg, slug);
  if (team) throw new Refusal(team);
  if (target.pool === false) throw new Refusal(`${slug} is out of the pool ("pool": false)`);
  const { acct: from } = deskAccount(reg, p, pool);
  const cur = await io.read(DEFAULT_SERVICE);
  if (!cur?.claudeAiOauth?.accessToken) throw new Error("default credential unavailable; it is never written over");
  if (cur.claudeAiOauth.refreshToken) throw new Error("default item holds a full login; the desk detaches it before writing there");
  const own = await io.read(serviceForDir(store(reg, slug)));
  if (!own?.claudeAiOauth?.accessToken || !own.claudeAiOauth.refreshToken) throw new Error(login(reg, slug, "claude"));
  const entry = accessOnly(own.claudeAiOauth);
  const same = JSON.stringify(cur.claudeAiOauth) === JSON.stringify(entry);
  return { from: from.slug, to: slug, changed: from.slug !== slug || !same, cur, entry };
}

async function accessOnlyNow(slug: string, reg: Registry, p: Paths, io: SwitchIO, pool: () => PoolState | null): Promise<{ from: string; to: string; changed: boolean }> {
  const plan = await accessOnlyPlan(slug, reg, p, io, pool);
  if (!plan.changed) return { from: plan.from, to: plan.to, changed: false };
  const moving = plan.from !== slug;
  const target = reg.accounts.find(a => a.slug === slug)!;
  let incomingConfig: any = null;
  if (moving) {
    const incomingConfigPath = join(store(reg, slug), ".claude.json");
    if (!existsSync(incomingConfigPath)) throw new Error(login(reg, slug, "claude"));
    incomingConfig = json(incomingConfigPath);
    if (incomingConfig.oauthAccount?.emailAddress !== target.email) throw new Error("incoming store identity mismatch");
  }
  const next: KeychainCreds = { ...plan.cur, claudeAiOauth: plan.entry as KeychainCreds["claudeAiOauth"] };
  const rt = (await io.read(serviceForDir(store(reg, slug))))?.claudeAiOauth?.refreshToken;
  invariant(next.claudeAiOauth?.accessToken && !("refreshToken" in next.claudeAiOauth), "the default item keeps an access-only login");
  invariant(!rt || !JSON.stringify(next).includes(rt), "the default item never carries an account's refresh token while detached");
  if (JSON.stringify(plan.cur.claudeAiOauth) !== JSON.stringify(plan.entry)) {
    await unchangedDefault(io, plan.cur);
    await mutate(io, "write default", () => io.write(DEFAULT_SERVICE, next));
    await verifyStored(io, DEFAULT_SERVICE, next);
  }
  if (moving) {
    const configPath = join(p.home, ".claude.json");
    // Claude Code rewrites its config now and then; one retry on a moved modification time, then the move is refused and
    // the next tick's sync puts the item back on the claimed account.
    for (let attempt = 0; ; attempt++) {
      const stamp = statSync(configPath, { bigint: true }).mtimeNs;
      try { await mutate(io, "claim default", () => atomic(configPath, JSON.stringify(swappedConfig(json(configPath), incomingConfig)), () => statSync(configPath, { bigint: true }).mtimeNs === stamp)); break; }
      catch (e) { if (attempt >= 1 || !/config mtime/.test(String(e))) throw e; await Bun.sleep(100); }
    }
  }
  // Running sessions take the new login on their next request (ISC-178).
  await mutate(io, "signal default", () => signalLogin(p, next));
  return { from: plan.from, to: slug, changed: true };
}

function subrouterInstalled(root = LIFEOS_ROOT): boolean {
  return ["uninstall.ts", "config.ts"].every(file => existsSync(join(root, "SUBROUTER", "src", file)));
}
/** SubRouter picks the Claude account per session on installations that include it. */
export function claudeSwitchRefusal(root = LIFEOS_ROOT): string {
  const guidance = subrouterInstalled(root)
    ? "SubRouter picks the account for every session (`subrouter status`)."
    : "To switch the direct Claude Code login, open `claude`, run `/logout`, then run `/login` and sign in with the desired account.";
  return `Claude account switching is retired. ${guidance} Codex switching still works.`;
}
export const CLAUDE_SWITCH_RETIRED = claudeSwitchRefusal();
async function execute(h: Harness, slug: string, reg: Registry, force = false, best = false): Promise<{ from: string; to: string }> {
  if (h === "claude") throw new Refusal(CLAUDE_SWITCH_RETIRED);
  const result = await executeSwitch(h, slug, reg, force, best);
  try { markUsageStale(h); } catch { /* the switch landed; a stale meter must never fail it */ }
  return result;
}
async function executeSwitch(h: Harness, slug: string, reg: Registry, force = false, best = false): Promise<{ from: string; to: string }> {
  const recheck = await confirmSwitchGate(() => liveGate(h), force);
  return withPoolLock(async () => {
    await recheck();
    if (existsSync(paths().journal)) throw new Error("unfinished switch; run --status");
    if (best && pickSwitch(autoIO.state(h, reg), reg, h, autoIO.live(h), () => {}) !== slug) throw new Stay("live recommendation changed; stay");
    const cached = autoIO.state(h, reg)?.accounts.find(a => a.slug === slug);
    if (cached && cached.status !== "ok") throw new Stay(login(reg, slug, h));
    return h === "claude" ? planSwitch(slug, reg, undefined, undefined, undefined, recheck) : planCodexSwitch(slug, reg, undefined, undefined, undefined, undefined, recheck);
  });
}
const autoIO: AutoIO = {
  registry, state: (h, reg) => h === "claude" ? readState() : codexState(reg, paths()),
  live: h => h === "claude" ? activeEmail() : authEmail(join(homedir(), ".codex")),
  gate: liveGate, execute: (h, slug, reg) => execute(h, slug, reg, false, true), send: relay, log: paths().log,
};
export async function switchAuto(harness: Harness = "claude", io: AutoIO = autoIO): Promise<{ acted: boolean; reason: string }> {
  const reg = io.registry(harness);
  if (reg.autoSwitch !== true) return { acted: false, reason: "autoSwitch off" };
  try { await checkGate(await io.gate(harness)); } catch { return { acted: false, reason: "live session/process or inspection unavailable" }; }
  let reason = "stay";
  const state = io.state(harness, reg);
  const slug = pickSwitch(state, reg, harness, io.live(harness), text => { reason = text; });
  if (!slug) return { acted: false, reason };
  let result: { from: string; to: string };
  try { result = await io.execute(harness, slug, reg); } catch (e) {
    if (e instanceof Stay || e instanceof Refusal) return { acted: false, reason: e.message };
    throw e;
  }
  const row = { ts: new Date().toISOString(), harness, ...result, reason: "fresh usage meets switch threshold and headroom delta" };
  ensureDir(dirname(io.log));
  invariant(Object.keys(row).sort().join(",") === "from,harness,reason,to,ts", "public switch log fields only");
  appendFileSync(io.log, JSON.stringify(row) + "\n", { mode: 0o600 });
  try { await io.send(switchText(harness, result.from, result.to)); }
  catch { return { acted: true, reason: "switched; Relay delivery failed" }; }
  return { acted: true, reason: row.reason };
}
/** The switch notice (F13): a 🔁 card naming the harness, the accounts, and the next action. */
export function switchText(harness: string, from: string, to: string): string {
  return textCard({ kind: "switch", title: `Switched ${harness} account`, body: [`${from} → ${to}`, "Restart fresh: the restart re-sends this context uncached."] });
}
/** What SubRouter's port says, read as `subrouter uninstall` reads it: any HTTP answer is up, only a refused connection is
 *  down, anything else (a timeout, SubRouter's code not loading) cannot be told. */
async function subrouterHealth(): Promise<"up" | "down" | "unknown"> {
  let healthState: (r: unknown) => "up" | "down" | "unknown", base: string;
  // SubRouter is private (classification.txt); a public install has no SUBROUTER folder, so it reads unknown.
  if (!["uninstall.ts", "config.ts"].every((file) => existsSync(join(LIFEOS_ROOT, "SUBROUTER", "src", file)))) return "unknown";
  try {
    healthState = ((await import("../SUBROUTER/src/uninstall.ts")) as { healthState: typeof healthState }).healthState;
    base = ((await import("../SUBROUTER/src/config.ts")) as { BASE_URL: string }).BASE_URL;
  } catch { return "unknown"; }
  try { return healthState(await fetch(`${base}/subrouter/health`, { signal: AbortSignal.timeout(2_000) })); } catch (e) { return healthState(e); }
}
/** main's seams: the restore itself, or the home, registry, Keychain and pool the real one runs on, and SubRouter's port. */
export interface MainDeps {
  restoreDefault: () => Promise<{ slug: string | null; changed: boolean; absent?: true }>;
  health: () => Promise<"up" | "down" | "unknown">;
  p: Paths; reg: Registry; io: SwitchIO; pool: () => PoolState | null;
}
export async function main(args: string[], deps: Partial<MainDeps> = {}): Promise<number> {
  try {
    const h: Harness = args.includes("--codex") ? "codex" : "claude";
    if (args.includes("--status")) { console.log(await status()); return 0; }
    // F13's offline escape hatch (ISC-219): the default item gets its full login back with no SubRouter running. A running
    // SubRouter would detach it again on its next tick and may hold a refreshed login this cannot see, so its own stops
    // (which drain first) are the way then; a port that cannot be told still runs the restore (review 2, item 11).
    if (args.includes("--restore-default")) {
      if ((await (deps.health ?? subrouterHealth)()) === "up") throw new Refusal("SubRouter is running: run subrouter pause (it hands the default login back and keeps running) or subrouter uninstall; --restore-default is for when SubRouter is not running");
      const restore = deps.restoreDefault ?? (() => restoreDefault(deps.reg ?? registry("claude"), deps.p ?? paths(), deps.io ?? realIO, undefined, deps.pool ?? (() => readState())));
      const r = await restore();
      console.log(r.changed ? `restored ${r.slug}'s full login to the default item; Claude Code refreshes it again` : r.absent ? "there is no default login in the Keychain; nothing to hand back" : `the default item already holds a full login${r.slug ? ` (${r.slug})` : ""}`);
      return 0;
    }
    if (h === "claude" && args[0] !== "login" && !args.includes("--auto")) throw new Refusal(CLAUDE_SWITCH_RETIRED);
    const reg = registry(h);
    if (args[0] === "login") {
      const slug = args.find(a => a !== "login" && !a.startsWith("--"));
      for (const row of slug ? reg.accounts.filter(a => a.slug === slug) : reg.accounts) console.log(login(reg, row.slug, h));
      if (slug && !reg.accounts.some(a => a.slug === slug)) throw new Error("unknown slug");
      return 0;
    }
    if (args.includes("--auto")) {
      if (args.includes("--force")) throw new Error("--auto has no force path");
      console.log(JSON.stringify(await switchAuto(h))); return 0;
    }
    if (args[0] !== "switch" && !args.includes("--best") && !args.includes("--codex")) throw new Error("usage: AccountSwitch.ts switch <slug> | --best | --auto | --codex <slug> | --status | --restore-default | login --codex <slug>");
    let slug = args.find(a => a !== "switch" && !a.startsWith("--"));
    if (args.includes("--best")) slug = pickSwitch(autoIO.state(h, reg), reg, h, autoIO.live(h)) ?? undefined;
    if (!slug) throw new Error("usage: AccountSwitch.ts switch <slug> | --best | --auto | --codex <slug> | --status | --restore-default | login --codex <slug>");
    const result = await execute(h, slug, reg, args.includes("--force"), args.includes("--best"));
    console.log(`Switched ${result.from} → ${result.to}; restart fresh (the restart re-sends this context uncached).`);
    return 0;
  } catch (e) {
    // Never print subprocess output, credential material, or an HTTP response body.
    if (e instanceof Stay) { console.log(e.message); return 0; }
    if (e instanceof Refusal) { console.error(e.message); return 3; }
    console.error("AccountSwitch: " + (e instanceof Error && /^(HTTP \d{3}|usage:|unknown slug|unfinished switch|already on|config mtime|account pool lock|incoming |default keychain account|default |live |Codex |Relay |--auto|CODEX_HOME=|CLAUDE_CONFIG_DIR=)/.test(e.message) ? e.message : "operation failed; inspect --status before retrying"));
    return 1;
  }
}
if (import.meta.main) process.exit(await main(process.argv.slice(2)));

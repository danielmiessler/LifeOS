/**
 * Mac-held subscription credentials (decided 2026-12-15, the uzi method: research/uzi-credentials.md). The coordinator
 * holds every subscription login; a box keeps only its join identity.
 *   Claude  one `claude setup-token` token per slug in the LifeOS key store as FLEET_CLAUDE_TOKEN_<SLUG>, written only
 *           through Secrets.ts set (stdin, never argv) and read through EnvKeys, as the key broker reads its keys.
 *   Codex   one DEDICATED login per slug, made by `codex login` in a private CODEX_HOME here: never the principal's own
 *           ~/.codex. Any number of runs share it (decided 2026-12-16): a run gets the login with its refresh token
 *           blanked, and only the Mac ever spends the refresh token, one rotation at a time (lib/codex-refresh.ts).
 * A run's credential rides its spec over SSH stdin (lib/worker.ts writeSpec), the box's play script moves it out of the
 * spec before the agent starts, and the run folder's cleanup takes what is left. Nothing comes back from a run: the copy
 * here is the only one a refresh ever replaces. Nothing in this file prints, logs or records a value: only slugs.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { envFileValues, envKeys } from "../../TOOLS/lib/EnvKeys";
import { MORPH_USAGE_URL, morphKey, parseUsage } from "../../TOOLS/MorphUsage";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { type AccountRow, type AccountsState, type Lane, loadAccounts, MAC, mergeReadings, PROBE_MODEL, type ProbeLine, readAccounts, rowsFromProbe, signInPath, SLUG_RE, updateAccounts } from "./accounts";
import { codexAccountsDir } from "./codex-store";
import { loadRoster, runOn, transportFor } from "./roster";
import { finishScript, signinFinish, signinUrl, startScript } from "./signin";
import type { Sink } from "./sink";
import type { Machine, Transport } from "./types";

export { MAC };
export type Held = "mac" | "box";
export type Credential = { lane: "claude"; slug: string; token: string } | { lane: "codex"; slug: string; auth: string };

const PREFIX = "FLEET_CLAUDE_TOKEN_";
export const SECRETS_TOOL = join(import.meta.dir, "..", "..", "TOOLS", "Secrets.ts");
const secretsArgv = (...a: string[]) => [process.execPath, "--no-env-file", SECRETS_TOOL, ...a];
const q = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
const redact = (s: string) => s.replace(/sk-ant-[A-Za-z0-9_-]+/g, "[REDACTED]").replace(/"(access|refresh|id)_token"\s*:\s*"[^"]*"/g, '"$1_token":"[REDACTED]"');
const slugOk = (slug: string) => { if (!SLUG_RE.test(slug)) throw new Error(`bad account slug ${slug}`); return slug; };

// ── Claude: the key store ────────────────────────────────────────────────────────────────────────────────────────────
/** The key-store name for a Claude account: `work-2` → FLEET_CLAUDE_TOKEN_WORK_2. Slugs hold no `_`, so it maps back. */
export const claudeKey = (slug: string) => PREFIX + slugOk(slug).toUpperCase().replace(/-/g, "_");

/** The Claude slugs the key store holds a value for, read by name only. */
export function macClaudeSlugs(): string[] {
  const names = [...new Set([...Object.keys(envFileValues()), ...Object.keys(process.env)])].filter((k) => k.startsWith(PREFIX));
  const held = Object.keys(envKeys(names));
  return held.map((k) => k.slice(PREFIX.length).toLowerCase().replace(/_/g, "-")).filter((s) => SLUG_RE.test(s) && held.includes(claudeKey(s))).sort();
}

export function macClaudeToken(slug: string): string | null {
  const k = claudeKey(slug);
  return envKeys([k])[k] ?? null;
}

/** Whether the key store's file holds a value for the slug, asked of `Secrets.ts has`: only yes or no comes back. */
export function storedClaude(slug: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return Bun.spawnSync(secretsArgv("has", claudeKey(slug)), { stdin: "ignore", stdout: "ignore", stderr: "ignore", env }).exitCode === 0;
}

// ── Codex: dedicated logins in private homes here ──────────────────────────────────────────────────────────────────
export { codexAccountsDir };
export const codexHomeOf = (slug: string, env: NodeJS.ProcessEnv = process.env) => join(codexAccountsDir(env), slugOk(slug));

export type CodexAuth = { tokens: { access_token: string; refresh_token: string; id_token?: string; account_id?: string }; last_refresh?: string };
/** A Codex auth.json that can sign a run in, or null. Never returns or throws the text. */
export function parseCodexAuth(text: string): CodexAuth | null {
  try {
    const j = JSON.parse(text) as CodexAuth;
    return typeof j?.tokens?.access_token === "string" && typeof j.tokens.refresh_token === "string" ? j : null;
  } catch { return null; }
}

/** What a run is lent: the same login with its refresh token blanked. codex 0.177 runs on it and never refreshes it
 *  itself; it reloads auth.json on a 401 or near expiry and takes the fresh one the box's supervisor wrote. Pure. */
export function accessOnly(text: string): string {
  const j = JSON.parse(text) as CodexAuth;
  return JSON.stringify({ ...j, tokens: { ...j.tokens, refresh_token: "" } });
}

/** Whether `path` is, holds or sits inside the principal's everyday Codex login (~/.codex), by name or through a link. */
export function leadsToEverydayLogin(path: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const own = resolve(env.HOME ?? homedir(), ".codex");
  let ownReal = own;
  try { ownReal = realpathSync(own); } catch { /* no everyday login on this machine */ }
  const inside = (a: string, b: string) => a === b || a.startsWith(b + "/");
  const clash = (p: string) => [own, ownReal].some((o) => inside(p, o) || inside(o, p));
  if (clash(resolve(path))) return true;
  try { return clash(realpathSync(path)); } catch { return false; }
}

/** A slug's login file, or null when its home or the file leads to the everyday login: the same check as `account add`. */
export function codexLoginFile(slug: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const home = codexHomeOf(slug, env), file = join(home, "auth.json");
  return leadsToEverydayLogin(home, env) || leadsToEverydayLogin(file, env) ? null : file;
}

/** The text of a slug's usable login here, or null. */
export function readAuth(slug: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const file = codexLoginFile(slug, env);
  if (!file) return null;
  try { const t = readFileSync(file, "utf8"); return parseCodexAuth(t) ? t : null; }
  catch { return null; }
}

const accountIdFile = (slug: string, env: NodeJS.ProcessEnv) => join(codexAccountsDir(env), `.${slugOk(slug)}.account`);

/**
 * The provider account id a slug's login must keep: the Mac copy's, else the one recorded when the login was added
 * (`recordCodexAccount`), which is what a copy that has gone is checked against. Null when neither holds one.
 */
export function codexAccountId(slug: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const own = parseCodexAuth(readAuth(slug, env) ?? "")?.tokens.account_id;
  if (own) return own;
  try { return readFileSync(accountIdFile(slug, env), "utf8").trim() || null; } catch { return null; }
}

/** Records the account id of the slug's login beside it, or drops a stale record when the login carries none. */
function recordCodexAccount(slug: string, env: NodeJS.ProcessEnv): void {
  const id = parseCodexAuth(readAuth(slug, env) ?? "")?.tokens.account_id, file = accountIdFile(slug, env);
  if (id) writeFileSync(file, id, { mode: 0o600 }); else rmSync(file, { force: true });
}

export function macCodexSlugs(env: NodeJS.ProcessEnv = process.env): string[] {
  let names: string[];
  try { names = readdirSync(codexAccountsDir(env)); } catch { return []; }
  return names.filter((s) => SLUG_RE.test(s) && readAuth(s, env) !== null).sort();
}

export const macHeld = (lane: Lane): string[] => (lane === "claude" ? macClaudeSlugs() : macCodexSlugs());
export const heldOnMac = (lane: Lane, slug: string) => macHeld(lane).includes(slug);
/** Which lanes the Mac holds accounts for, as a check records it on each box (fleet check, worker placement). */
export const macHeldLanes = () => ({ claude: macClaudeSlugs().length > 0, codex: macCodexSlugs().length > 0 });
/** Where the pool reads a lane's accounts for a run on `host`: here when the Mac holds any, else the box's own. */
export const poolHost = (host: string, lane: AccountRow["lane"]) => (lane === "morph" || macHeld(lane).length ? MAC : host);

/**
 * What a run on a Mac-held account carries in its spec, or why it gets nothing. A Codex login goes out fresh and
 * without its refresh token (lib/codex-refresh.ts codexAccess), and only while it is still `expectedAccount`'s.
 */
export async function credentialFor(lane: Lane, slug: string, expectedAccount?: string | null): Promise<{ ok: true; credential: Credential } | { ok: false; why: string }> {
  if (lane === "claude") {
    const token = macClaudeToken(slug);
    return token ? { ok: true, credential: { lane, slug, token } } : { ok: false, why: `the Mac no longer holds the claude account ${slug}` };
  }
  const got = await (await import("./codex-refresh")).codexAccess(slug, { expectedAccount });
  return got.ok ? { ok: true, credential: { lane, slug, auth: got.auth } } : got;
}

// ── many runs per Codex login ──────────────────────────────────────────────────────────────────────────────────────
/** The kernel lock a rotation of the slug's login (lib/codex-refresh.ts) and `fleet account add codex` take in turn. */
export const codexRefreshLock = (slug: string, env: NodeJS.ProcessEnv = process.env) => join(codexAccountsDir(env), `.${slugOk(slug)}.refresh.lock`);
/** The durable record of a rotation in flight: written before the refresh token is spent, removed once it is settled. */
export const codexRefreshIntent = (slug: string, env: NodeJS.ProcessEnv = process.env) => join(codexAccountsDir(env), `.${slugOk(slug)}.refresh`);

const RUN_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,160}$/;
const inFlightDir = (slug: string, env: NodeJS.ProcessEnv) => join(codexAccountsDir(env), `.${slugOk(slug)}.runs`);
const runName = (run: string) => { if (!RUN_NAME.test(run)) throw new Error(`bad run id ${run}`); return run; };

/**
 * Marks `run` as spending the slug's login, from the moment its login can leave for the box until the run is over.
 * The mark outlives its coordinator, as a Linux run lives on in its unit; only the pool's choice reads it.
 */
export function markCodexInFlight(slug: string, run: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = inFlightDir(slug, env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, runName(run)), new Date().toISOString(), { mode: 0o600 });
}

export function clearCodexInFlight(slug: string, run: string, env: NodeJS.ProcessEnv = process.env): void {
  rmSync(join(inFlightDir(slug, env), runName(run)), { force: true });
}

/** How many runs are spending each Mac-held Codex login now, by slug. */
export function codexInFlight(env: NodeJS.ProcessEnv = process.env): Record<string, number> {
  const out: Record<string, number> = {};
  for (const slug of macCodexSlugs(env)) {
    try { out[slug] = readdirSync(inFlightDir(slug, env)).filter((n) => RUN_NAME.test(n)).length; } catch { out[slug] = 0; }
  }
  return out;
}

// ── readings ───────────────────────────────────────────────────────────────────────────────────────────────────────
const shortId = (v: string) => createHash("sha256").update(v).digest("hex").slice(0, 12);

/** Both Ultra models spend the same Mac allowance. Keep only MorphUsage's numeric reading. */
export async function readMorphAccount(key: string, fetcher: typeof fetch = fetch, nowMs = Date.now()): Promise<AccountRow> {
  const row: AccountRow = { host: MAC, lane: "morph", slug: "ultra", readAt: null, fiveHour: null, sevenDay: null };
  try {
    const res = await fetcher(MORPH_USAGE_URL, {
      headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000), redirect: "error",
    });
    const u = res.ok && parseUsage(await res.json(), Math.floor(nowMs / 1000));
    if (u && Number.isFinite(u.limit) && Number.isFinite(u.spent)) {
      const resetsAt = u.resets_at > 0 ? new Date(u.resets_at * 1000).toISOString() : null;
      return { ...row, readAt: new Date(nowMs).toISOString(),
        daily: { limit: u.limit, spent: u.spent, pct: 100 * (u.spent / u.limit), resetsAt } };
    }
  } catch { /* Upstream diagnostics can include the authorization header. */ }
  return { ...row, why: "Morph daily allowance unavailable" };
}

/** Usage for every account held here, each token sent only to its own issuer; rows under the host "mac". */
export async function readMacAccounts(fetcher: typeof fetch = fetch, nowMs = Date.now()): Promise<AccountRow[]> {
  const lines: ProbeLine[] = [];
  const failed = (e: unknown) => String((e as Error)?.name || "error");
  for (const slug of macClaudeSlugs()) {
    const token = macClaudeToken(slug);
    if (!token) continue;
    try {
      const r = await fetcher("https://api.anthropic.com/v1/messages", { method: "POST", signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: PROBE_MODEL, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }) });
      const headers: Record<string, string> = {};
      r.headers.forEach((v, k) => { if (k.startsWith("anthropic-ratelimit-unified-")) headers[k] = v; });
      const org = r.headers.get("anthropic-organization-id");
      lines.push({ lane: "claude", slug, status: r.status, headers, id: org ? shortId(org) : null });
    } catch (e) { lines.push({ lane: "claude", slug, error: failed(e) }); }
  }
  for (const slug of macCodexSlugs()) {
    const auth = parseCodexAuth(readAuth(slug) ?? "");
    if (!auth) continue;
    try {
      const h: Record<string, string> = { Authorization: `Bearer ${auth.tokens.access_token}`, Accept: "application/json", "User-Agent": "lifeos-fleet-usage" };
      if (auth.tokens.account_id) h["ChatGPT-Account-Id"] = auth.tokens.account_id;
      const r = await fetcher("https://chatgpt.com/backend-api/codex/usage", { headers: h, signal: AbortSignal.timeout(20_000) });
      let b: Record<string, unknown> = {};
      try { b = await r.json() as Record<string, unknown>; } catch { /* no body */ }
      lines.push({ lane: "codex", slug, status: r.status, payload: { rate_limit: b.rate_limit, plan_type: b.plan_type }, id: auth.tokens.account_id ? shortId(auth.tokens.account_id) : null, refreshable: auth.tokens.refresh_token.length > 0 });
    } catch (e) { lines.push({ lane: "codex", slug, error: failed(e) }); }
  }
  const rows = rowsFromProbe(MAC, JSON.stringify(lines), nowMs);
  const key = morphKey();
  if (key) rows.push(await readMorphAccount(key, fetcher, nowMs));
  return rows;
}

/** Fresh readings for the pool's host: the Mac's own accounts, or one box's probe. */
export async function readPool(host: string, fetcher: typeof fetch = fetch): Promise<{ ok: true; rows: AccountRow[] } | { ok: false; why: string }> {
  if (host === MAC) return { ok: true, rows: await readMacAccounts(fetcher) };
  const m = loadRoster().machines.find((x) => x.name === host);
  return m ? readAccounts(m) : { ok: false, why: `${host} is not enrolled` };
}

// ── fleet account add | import ─────────────────────────────────────────────────────────────────────────────────────
async function runLocal(script: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const p = Bun.spawn(["/bin/sh", "-c", script], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, out: redact(out + err) };
}

/** Starts `claude setup-token` here in the signin screen, logged only until its link is read; returns the consent link. */
export async function addClaudeStart(env: NodeJS.ProcessEnv = process.env, timeoutMs = 90_000) {
  const r = await runLocal(startScript(), env, timeoutMs);
  return { code: r.code, url: signinUrl(r.out) };
}

/** Finishes the mint here: the token goes off the setup-token screen straight into the key store, then one claude -p
 *  proves it. The key-store write is one of Fleet's, so it waits its turn (withKeyStoreLock). */
export async function addClaudeFinish(slug: string, code: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = 3 * 60_000) {
  const r = await withKeyStoreLock(env, () => runLocal(finishScript(code, slug, { bun: process.execPath, secrets: SECRETS_TOOL, key: claudeKey(slug) }), env, timeoutMs));
  const stored = storedClaude(slug, env);
  return { ok: r.code === 0 && stored && /test=ok/.test(r.out), stored, code: r.code, out: r.out.trim().split("\n").filter((l) => /^(signin|token|test)=/.test(l)).join(" ") };
}

/** The lock every Fleet write into the key store takes, beside the Codex accounts in Fleet's own config folder. */
export const keyStoreLockFile = (env: NodeJS.ProcessEnv = process.env) => join(dirname(codexAccountsDir(env)), ".key-store.lock");

/**
 * Runs one of Fleet's key-store writes while no other Fleet write runs. Secrets.ts set reads the whole store, changes
 * one key and replaces the file, so two at once can each write a copy without the other's key.
 */
export async function withKeyStoreLock<T>(env: NodeJS.ProcessEnv, action: () => Promise<T>, waitMs = 5 * 60_000): Promise<T> {
  const file = keyStoreLockFile(env);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  let l = tryKernelLock(file);
  while (l.status === "busy" && Date.now() < deadline) { await Bun.sleep(100); l = tryKernelLock(file); }
  if (l.status === "busy") throw new Error("another Fleet key-store write did not finish in time");
  if (l.status === "unavailable") throw new Error("this machine has no kernel lock, so Fleet's key-store writes cannot take turns");
  try { return await action(); } finally { l.release(); }
}

/** What runs on the box to hand its token to the import: the bytes on stdout only when they are a setup-token. */
export function boxTokenCommand(slug: string): string {
  return "/bin/sh -c " + q(`f="${signInPath("claude", slug)}"; [ -f "$f" ] || exit 3; t=$(cat "$f") || exit 3; case "$t" in sk-ant-oat01-*) printf %s "$t";; *) exit 4;; esac`);
}

/**
 * Moves a box's Claude token into the key store: the box's stdout is the key store's stdin, so the value passes only
 * through a pipe, never a terminal, a log or a file here. The write takes the key-store lock; with `remove`, the box
 * copy goes only once the key store says the value is present, asked again after the lock is let go. `has` is that
 * question (tests stand in for it).
 */
export async function importClaude(m: Machine, slug: string, o: { remove?: boolean; transport?: Transport; env?: NodeJS.ProcessEnv; has?: (slug: string, env: NodeJS.ProcessEnv) => boolean } = {}): Promise<{ ok: boolean; stored: boolean; removed: boolean; why: string }> {
  const env = o.env ?? process.env, has = o.has ?? storedClaude;
  const t = (o.transport ?? transportFor(m))(m, boxTokenCommand(slug));
  // An OS pipe between the two, as stage-archive.ts keeps the archive: a Bun stream as stdin can end early. Only the
  // two exit codes come back on stdout; the key store's own output goes nowhere.
  const script = 'n=$1; shift; a=("$@"); "${a[@]:0:$n}" | "${a[@]:$n}" >/dev/null; s=("${PIPESTATUS[@]}"); printf "%s %s" "${s[0]}" "${s[1]}"';
  const { boxCode, setCode, why, held } = await withKeyStoreLock(env, async () => {
    const p = Bun.spawn(["/bin/bash", "-c", script, "fleet-import", String(t.argv.length), ...t.argv, ...secretsArgv("set", claudeKey(slug))],
      { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...env, ...t.env } });
    const [codes, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const [boxCode, setCode] = codes.trim().split(" ").map(Number);
    return { boxCode, setCode, why: redact(err).trim().slice(-200), held: boxCode === 0 && setCode === 0 && has(slug, env) };
  });
  if (boxCode === 3) return { ok: false, stored: false, removed: false, why: `${m.name} holds no Claude token for ${slug}` };
  if (boxCode === 4) return { ok: false, stored: false, removed: false, why: `${m.name}'s ${slug} file is not a setup-token` };
  if (boxCode !== 0) return { ok: false, stored: false, removed: false, why: `reading it on ${m.name} failed (exit ${boxCode}): ${why}` };
  if (!held) return { ok: false, stored: false, removed: false, why: `the key store did not take it; ${m.name} keeps its copy: ${why}` };
  if (!o.remove) return { ok: true, stored: true, removed: false, why: `${slug} held on the Mac; ${m.name} keeps its copy until --remove` };
  if (!has(slug, env)) return { ok: false, stored: false, removed: false, why: `the key store no longer holds ${slug} after the write; ${m.name} keeps its copy` };
  const rm = await runOn(o.transport ?? transportFor(m), m, "/bin/sh -c " + q(`rm -f "${signInPath("claude", slug)}"`));
  return rm.code === 0
    ? { ok: true, stored: true, removed: true, why: `${slug} held on the Mac; ${m.name}'s copy removed` }
    : { ok: false, stored: true, removed: false, why: `${slug} held on the Mac, but removing ${m.name}'s copy failed (exit ${rm.code})` };
}

/**
 * `fleet signin <host> --code`: finishes a box's own Claude mint there (lib/signin.ts), refused before the box is
 * reached when the Mac holds that account, unless `box` (--box) asks for a box token anyway.
 */
export async function signinBox(m: Machine, code: string, account: string, box: boolean): Promise<{ refused: string } | Awaited<ReturnType<typeof signinFinish>>> {
  if (!box && heldOnMac("claude", account)) return { refused: `the Mac holds the Claude account ${account}, so a box token for it is not made; pass --box to make one anyway` };
  return signinFinish(m, code, undefined, account);
}

/**
 * Makes a dedicated Codex login for `slug` in its private home here (mode 700): `codex login` with CODEX_HOME set to
 * it, so the principal's own ~/.codex is never read or written. It holds the slug's refresh lock through the login, so
 * no rotation is ever half-done under it, and a fresh login settles any rotation an earlier crash left unresolved
 * (lib/codex-refresh.ts): signing in again is that one's way out. `run` is the login (tests stand in for codex).
 */
export function addCodex(slug: string, env: NodeJS.ProcessEnv = process.env, run = (argv: string[], e: NodeJS.ProcessEnv) => spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit", env: e }).status ?? 1): { ok: boolean; why: string } {
  const home = codexHomeOf(slug, env);
  if (leadsToEverydayLogin(home, env)) return { ok: false, why: `${home} is or holds the everyday Codex login; a Fleet account needs its own home` };
  mkdirSync(dirname(home), { recursive: true, mode: 0o700 });
  chmodSync(dirname(home), 0o700);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (leadsToEverydayLogin(home, env)) return { ok: false, why: `${home} leads to the everyday Codex login; a Fleet account needs its own home` };
  chmodSync(home, 0o700);
  const lock = tryKernelLock(codexRefreshLock(slug, env));
  if (lock.status === "busy") return { ok: false, why: `${slug}'s login is being refreshed for its runs; add it again in a moment` };
  if (lock.status === "unavailable") return { ok: false, why: "this machine has no kernel lock, so a Codex login cannot be replaced safely" };
  try {
    const code = run(["codex", "login"], { ...env, CODEX_HOME: home });
    const auth = join(home, "auth.json");
    if (code !== 0) return { ok: false, why: `codex login exited ${code}` };
    if (!existsSync(auth) || !readAuth(slug, env)) return { ok: false, why: `codex login left no usable login in ${home}` };
    chmodSync(auth, 0o600);
    recordCodexAccount(slug, env);
    rmSync(codexRefreshIntent(slug, env), { force: true });
    return { ok: true, why: `${slug} signed in to its own Codex home on the Mac` };
  } finally { lock.release(); }
}

/** `fleet account add claude|codex <slug> [--code <code>]` and `fleet account import claude <slug> --from <host> [--remove]`. */
export async function accountCli(rest: string[], o: { sink?: Sink; env?: NodeJS.ProcessEnv; print?: (s: string) => void; transport?: Transport } = {}): Promise<number> {
  const env = o.env ?? process.env, print = o.print ?? ((s: string) => console.log(s));
  const opt = (f: string) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
  const [verb, lane, slug] = rest.filter((a, i) => !a.startsWith("--") && !["--code", "--from"].includes(rest[i - 1] ?? ""));
  const usage = () => { console.error("usage: fleet account add claude <slug> [--code <code> | --done] | add codex <slug> | import claude <slug> --from <host> [--remove]"); return 2; };
  if (!slug || (lane !== "claude" && lane !== "codex") || !SLUG_RE.test(slug)) return usage();
  const sink = o.sink ?? new (await import("./sink")).ReplaySink();
  const row = (ok: boolean, summary: string, meta: Record<string, string | boolean | null>) => sink.write({ what: "account", severity: ok ? "info" : "medium",
    title: `Fleet: ${lane} account ${slug} ${ok ? "held on the Mac" : "not stored"}`, summary, dedupKey: `fleet-account-${lane}-${slug}-${Date.now()}`, meta: { lane, slug, held: ok ? "mac" : null, ...meta } });
  if (verb === "add" && lane === "claude") {
    const code = rest.includes("--done") ? "" : opt("--code");
    if (code === undefined) {
      const r = await addClaudeStart(env);
      print(r.url ? `open ${r.url}\nthen: fleet account add claude ${slug} --code <code>, or --done if the page showed no code` : `no sign-in link appeared (exit ${r.code})`);
      return r.url ? 0 : 1;
    }
    const r = await addClaudeFinish(slug, code, env);
    row(r.ok, r.ok ? `minted on the Mac and stored as ${claudeKey(slug)}` : `mint did not finish: ${r.out}`, { verb: "add" });
    print(r.ok ? `${slug}: stored as ${claudeKey(slug)} and tested` : `${slug}: ${r.stored ? "stored, but the test failed" : "not stored"} (${r.out || `exit ${r.code}`})`);
    return r.ok ? 0 : 1;
  }
  if (verb === "add" && lane === "codex") {
    const r = addCodex(slug, env);
    row(r.ok, r.why, { verb: "add" });
    print(`${slug}: ${r.why}`);
    return r.ok ? 0 : 1;
  }
  if (verb === "import" && lane === "claude") {
    const from = opt("--from");
    const m = loadRoster().machines.find((x) => x.name === from);
    if (!from) return usage();
    if (!m) { console.error(`${from} is not enrolled`); return 1; }
    const r = await importClaude(m, slug, { remove: rest.includes("--remove"), transport: o.transport, env });
    row(r.ok, r.why, { verb: "import", from, removed: r.removed });
    print(`${slug}: ${r.why}`);
    return r.ok ? 0 : 1;
  }
  return usage();
}

// ── fleet accounts ─────────────────────────────────────────────────────────────────────────────────────────────────
/** Every account the pool knows, with where it is held; no value. Pure over the store's slugs and the pool file. */
export function heldAccounts(s: AccountsState, mac: { claude: string[]; codex: string[]; morph?: string[] }): { host: string; lane: AccountRow["lane"]; slug: string; held: Held }[] {
  const here = (["claude", "codex", "morph"] as const).flatMap((lane) => (mac[lane] ?? []).map((slug) => ({ host: MAC, lane, slug, held: "mac" as const })));
  const boxes = s.accounts.filter((r) => r.host !== MAC).map((r) => ({ host: r.host, lane: r.lane, slug: r.slug, held: "box" as const }));
  return [...here, ...boxes];
}

const pct = (w: { pct: number } | null) => (w ? `${w.pct}%`.padStart(4) : "   -");
/** One pool row as `fleet accounts` prints it: where the sign-in is held, its usage, never a value. Pure. */
export function accountLine(a: AccountRow): string {
  if (a.lane === "morph") {
    const d = a.daily;
    const usage = d ? `${d.spent}/${d.limit} spent  resets ${d.resetsAt ?? "unknown"}` : "unread";
    return `${a.host.padEnd(12)} morph  ${a.slug.padEnd(10)} held mac  daily ${usage}${a.why ? `  ${a.why}` : ""}`;
  }
  return `${a.host.padEnd(12)} ${a.lane.padEnd(6)} ${a.slug.padEnd(10)} held ${a.host === MAC ? "mac" : "box"}  5h ${pct(a.fiveHour)}  7d ${pct(a.sevenDay)}  ${a.sevenDay?.resetsAt ?? ""}${a.exhaustedUntil ? `  out until ${a.exhaustedUntil}` : ""}${a.why ? `  ${a.why}` : ""}${a.sameAs ? `  same account as ${a.sameAs}; not counted` : ""}`;
}

/** `fleet accounts [<name>] [--json] [--held]`: the Mac's accounts and each box's, read into the pool. --held lists without reading. */
export async function accountsCli(rest: string[], o: { fetcher?: typeof fetch; print?: (s: string) => void } = {}): Promise<number> {
  const print = o.print ?? ((s: string) => console.log(s));
  const [only] = rest.filter((a) => !a.startsWith("--"));
  const mac = { claude: macClaudeSlugs(), codex: macCodexSlugs(), morph: morphKey() ? ["ultra"] : [] };
  if (rest.includes("--held")) {
    const all = heldAccounts(loadAccounts(), mac).filter((a) => !only || a.host === only);
    if (rest.includes("--json")) print(JSON.stringify(all, null, 2));
    else for (const a of all) print(`${a.host.padEnd(12)} ${a.lane.padEnd(6)} ${a.slug.padEnd(10)} held ${a.held}`);
    return 0;
  }
  const roster = loadRoster().machines.filter((m) => !m.self && (!only || m.name === only));
  const withMac = (mac.claude.length || mac.codex.length || mac.morph.length) && (!only || only === MAC);
  if (only && !roster.length && !withMac) { console.error(`no fleet machine named ${only}`); return 2; }
  const read = await Promise.all(roster.map(async (m) => ({ host: m.name, r: await readAccounts(m) })));
  if (withMac) read.unshift({ host: MAC, r: { ok: true, rows: await readMacAccounts(o.fetcher) } });
  const s = updateAccounts((st) => { for (const { host, r } of read) if (r.ok) mergeReadings(st, host, r.rows); });
  const ok = read.every((x) => x.r.ok) ? 0 : 1;
  if (rest.includes("--json")) { print(JSON.stringify(s, null, 2)); return ok; }
  for (const { host, r } of read) {
    if (!r.ok) { print(`${host.padEnd(12)} probe failed: ${r.why}`); continue; }
    for (const a of s.accounts.filter((x) => x.host === host)) print(accountLine(a));
  }
  return ok;
}

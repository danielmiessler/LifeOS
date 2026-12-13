#!/usr/bin/env bun
/**
 * Secrets.ts — the sealed-.env contract.
 *
 * The plaintext `~/.claude/.env` is LOCAL ONLY (gitignored; every consumer keeps reading
 * it unchanged). What git carries is `.env.age`: the same bytes encrypted with age to one
 * post-quantum hybrid recipient whose private identity lives in the macOS login Keychain,
 * never in any repo. `.env.age.meta.json` (committed) records the sha256 of the plaintext
 * that was sealed so `status` can tell SEALED from STALE without decrypting.
 *
 *   init              generate the identity → Keychain (refuses to overwrite without --force)
 *   seal              .env → .env.age (+ meta); verifies the round trip before reporting
 *   unseal            .env.age → .env (refuses to clobber a differing .env without --force)
 *   status            SEALED | STALE | UNSEALED | NOSEAL | CORRUPT   (exit 0 only when SEALED; CORRUPT exits 5)
 *                     SEALED means the .env.age on disk is an age v1 envelope matching the sha256 and size
 *                     seal recorded in meta; a seal made before those were recorded reads STALE until re-sealed.
 *   export-identity   print the private identity for new-machine bootstrap (--yes required)
 *   install-hook      install pre-commit and pre-push into every private tree, commit-msg into ~/.claude
 *   has KEY [KEY...]  presence check — prints `KEY yes|no` per name, exit 0 only when all present.
 *                     A key whose value is empty (`KEY=`, `KEY=""`, `KEY= # note`) is `no`: it cannot authenticate.
 *   set KEY           store one value: read from the terminal with echo off (or from stdin when piped, one
 *                     trailing newline dropped), write .env atomically at mode 0600, then reseal when a seal
 *                     identity exists. The value is never printed, never taken from argv.
 *   keys              list the KEY names in .env, never the values
 *
 * `has` and `keys` exist so no session ever greps/cats .env in Bash: those commands trip the
 * Read ask rules and shell deny rules in settings.json still apply. `bun` is allowlisted, so
 * these run silently and still never expose a value.
 *
 * Env overrides (tests): LIFEOS_SECRETS_ENV, LIFEOS_SECRETS_SEALED, LIFEOS_SECRETS_KEYCHAIN_SERVICE, and
 * LIFEOS_SECRETS_SECURITY_BIN (the `security` binary; tests point it at a stub so no test reaches the real
 * Keychain), and LIFEOS_SECRETS_PLATFORM (stands in for process.platform; it can only turn the Keychain off,
 * never reach a different store). They count only from the environment the process was launched with: see launchEnv.
 *
 * Off macOS there is no identity store yet (public issues #2493 @grp-ops, #2494 @m8ryx; where the identity
 * lives off macOS is open as #2536). There, init/seal/unseal/export-identity stop with one clear message before
 * anything is generated or written, `set` writes .env and says it is unsealed, and a missing binary reads as a
 * failed command instead of a crash.
 * Never prints a key value. Identity reaches `age` via /dev/stdin, never argv or a temp file.
 */
import { existsSync, readFileSync, writeFileSync, chmodSync, renameSync, mkdirSync, realpathSync, statSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

import { invariant } from "./Invariant";
import { claudeDirFor, parseEnvText, systemTreeDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { hasPosixModes } from "../../hooks/lib/portable-path"; // public issue #2774, @AmanzioJW

/** The names each dotenv file in `dir` defines, for every file Bun could auto-load there (`.env`, `.env.local`, `.env.<mode>`...). */
export function dotenvNamesIn(dir: string): Set<string> {
  const names = new Set<string>();
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return names; }
  for (const f of entries) {
    if (!/^\.env($|\.)/.test(f)) continue;
    let text: string;
    try { if (!statSync(join(dir, f)).isFile()) continue; text = readFileSync(join(dir, f), "utf8"); } catch { continue; }
    // Liberal on purpose: `KEY=`, `export KEY=`, `KEY: v`, a key inside a multi-line value all count (\s also
    // covers a byte-order mark), so a parser difference can only refuse more, never trust a name Bun loaded.
    for (const m of text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*[=:]/gm)) names.add(m[1]!);
  }
  return names;
}

/**
 * process.env as it stood at launch, for every name that decides what this tool runs, reads or writes. Bun loads a
 * .env (and .env.local, .env.<mode>) from the working folder into process.env before any code runs, for each name
 * the launch left unset; run inside a stranger's folder, those names could pick the `security` program, the files
 * read and sealed, and the Keychain item. Under --no-env-file nothing was loaded. Otherwise reading a name some
 * dotenv file in the working folder defines refuses outright: the tool cannot tell which source set it, and falling
 * back to a default could send a test at the real Keychain.
 */
function launchEnv(): Record<string, string | undefined> {
  if (process.execArgv.includes("--no-env-file")) return process.env;
  const cwd = process.cwd();
  const loaded = dotenvNamesIn(cwd);
  if (loaded.size === 0) return process.env;
  return new Proxy(process.env, {
    get(env, name) {
      if (typeof name === "string" && loaded.has(name)) {
        const msg = `${name} is defined by a dotenv file in the working folder ${cwd}, which Bun loads into the environment, so it could choose what Secrets.ts runs, reads or writes. Nothing was done. Run Secrets.ts from another folder, or with bun --no-env-file and the variable set in the environment.`;
        if (import.meta.main) die(msg);
        throw new Error(msg);
      }
      return env[name as string];
    },
  });
}

const ENV = launchEnv();
const CLAUDE_DIR = claudeDirFor(ENV, homedir());
const ENV_PATH = ENV.LIFEOS_SECRETS_ENV ?? join(CLAUDE_DIR, ".env");
const SEALED_PATH = ENV.LIFEOS_SECRETS_SEALED ?? join(CLAUDE_DIR, ".env.age");
const META_PATH = `${SEALED_PATH}.meta.json`;
const KEYCHAIN_SERVICE = ENV.LIFEOS_SECRETS_KEYCHAIN_SERVICE ?? "lifeos-age-identity";
const SECURITY_BIN = ENV.LIFEOS_SECRETS_SECURITY_BIN ?? "security";
const PLATFORM = ENV.LIFEOS_SECRETS_PLATFORM || process.platform;
/** The only identity store today is the macOS login Keychain; every other platform has none (#2536 decides one). */
const HAS_IDENTITY_STORE = PLATFORM === "darwin";
const NO_STORE_MSG = `sealing needs the age identity, which lives in the macOS login Keychain; this platform (${PLATFORM}) has no supported identity store yet, so init, seal, unseal and export-identity are unavailable here. Nothing was written.`;
// The physical system tree, never the Claude home: in a SubRouter slot getClaudeDir() names a folder of links with no
// .git, so install-hook must resolve the physical tree to locate the repository.
const REPO_ROOT = systemTreeDir(CLAUDE_DIR);
const HOOK_SRC_PRE_COMMIT = join(REPO_ROOT, "LIFEOS", "TOOLS", "githooks", "pre-commit");
const HOOK_SRC_COMMIT_MSG = join(REPO_ROOT, "LIFEOS", "TOOLS", "githooks", "commit-msg");

/** ciphertextSha256 and ciphertextBytes fingerprint the .env.age that seal wrote; absent only in a seal made before 2026-10-13. */
type Meta = { plaintextSha256: string; recipient: string; sealedAt: string; bytes: number; tool: string; ciphertextSha256?: string; ciphertextBytes?: number };

const AGE_V1_HEADER = "age-encryption.org/v1";

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

/**
 * Status may say SEALED only when the ciphertext on disk is the one seal wrote: an age v1 envelope
 * whose bytes match the fingerprint in meta. A truncated, replaced or non-age file with an intact
 * meta must never read as SEALED.
 * `legacy` means the file is a plausible age envelope but meta carries no fingerprint to check it against.
 */
export function verifyCiphertext(cipher: Uint8Array, meta: Pick<Meta, "ciphertextSha256" | "ciphertextBytes">): { ok: boolean; legacy: boolean; reason: string } {
  if (cipher.length === 0) return { ok: false, legacy: false, reason: ".env.age is empty" };
  if (Buffer.from(cipher.subarray(0, AGE_V1_HEADER.length)).toString("utf8") !== AGE_V1_HEADER) return { ok: false, legacy: false, reason: ".env.age is not an age v1 envelope" };
  if (meta.ciphertextSha256 === undefined && meta.ciphertextBytes === undefined) return { ok: false, legacy: true, reason: "meta carries no ciphertext fingerprint (sealed before fingerprints were recorded)" };
  if (typeof meta.ciphertextBytes !== "number" || cipher.length !== meta.ciphertextBytes) return { ok: false, legacy: false, reason: `.env.age is ${cipher.length} bytes, meta says ${meta.ciphertextBytes}` };
  if (typeof meta.ciphertextSha256 !== "string" || sha256(cipher) !== meta.ciphertextSha256) return { ok: false, legacy: false, reason: ".env.age does not match the sha256 recorded at seal time" };
  return { ok: true, legacy: false, reason: "" };
}

/** Bun.spawnSync throws when the executable is missing; that reads here as a failed command (127), never a crash. */
function run(cmd: string[], stdin?: string | Uint8Array): { code: number; out: string; err: string } {
  try {
    const p = Bun.spawnSync(cmd, { stdin: stdin === undefined ? "ignore" : (typeof stdin === "string" ? Buffer.from(stdin) : stdin), stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() };
  } catch (e) {
    return { code: 127, out: "", err: `${cmd[0]}: ${(e as Error).message}` };
  }
}

function requireAge(): void {
  const r = run(["age", "--version"]);
  if (r.code !== 0) die(HAS_IDENTITY_STORE ? "age is not installed (brew install age)" : "age is not installed (install it with your package manager)");
}

/** Stops before anything is generated or written when this platform has no identity store. */
function requireIdentityStore(): void {
  if (!HAS_IDENTITY_STORE) die(NO_STORE_MSG);
}

function die(msg: string, code = 1): never {
  console.error(`✗ ${msg}`);
  process.exit(code);
}

// ── Keychain ────────────────────────────────────────────────────────────────
let cachedKeychainAccount: string | undefined;
function keychainAccount(): string {
  // The OS answers, never USER: workflow steps can omit USER, and then a working-folder .env could fill it in.
  return cachedKeychainAccount ??= Bun.spawnSync(["id", "-un"], { stdout: "pipe" }).stdout.toString().trim();
}

/** `security -i` splits its line on spaces and quotes, so a name it receives there may hold none of either. */
function keychainLineToken(what: string, value: string): string {
  if (!/^[A-Za-z0-9._@+-]+$/.test(value)) die(`keychain write refused: the ${what} ${JSON.stringify(value)} holds a character other than letters, digits and . _ @ + -, which security -i could read as another argument or command. Nothing was written.`);
  return value;
}

function keychainRead(): string | null {
  if (!HAS_IDENTITY_STORE) return null;
  const r = run([SECURITY_BIN, "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", keychainAccount(), "-w"]);
  if (r.code !== 0) return null;
  const id = r.out.trim();
  return /^AGE-SECRET-KEY-(PQ-)?1/.test(id) ? id : null;
}

function keychainWrite(identity: string, force: boolean): void {
  invariant(/^AGE-SECRET-KEY-(PQ-)?1[0-9A-Z]+$/.test(identity), "identity must be an age secret key in bech32 characters only");
  if (keychainRead() && !force) die(`Keychain item '${KEYCHAIN_SERVICE}' already exists — pass --force to replace (you will lose the ability to unseal anything sealed to the old key)`);
  // `security -i` reads commands from stdin, so the secret never appears on argv / in `ps`.
  const flags = force ? "-U " : "";
  const account = keychainLineToken("account name", keychainAccount());
  const service = keychainLineToken("service name", KEYCHAIN_SERVICE);
  const r = run([SECURITY_BIN, "-i"], `add-generic-password ${flags}-a "${account}" -s "${service}" -l "LifeOS age identity (seals ~/.claude/.env)" -w "${identity}"\n`);
  if (r.code !== 0) die(`keychain write failed: ${r.err.trim()}`);
  invariant(keychainRead() === identity, "keychain read-back must equal what was written");
}

// ── age ─────────────────────────────────────────────────────────────────────
function recipientOf(identity: string): string {
  const r = run(["age-keygen", "-y"], identity + "\n");
  if (r.code !== 0) die(`age-keygen -y failed: ${r.err.trim()}`);
  const pub = r.out.trim();
  invariant(/^age1(pq1)?[a-z0-9]+$/.test(pub), "derived recipient must be an age1 / age1pq1 public key");
  return pub;
}

function encrypt(plaintext: Uint8Array, recipient: string): Uint8Array {
  const p = Bun.spawnSync(["age", "-r", recipient], { stdin: plaintext, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) die(`age encrypt failed: ${p.stderr.toString().trim()}`);
  return new Uint8Array(p.stdout);
}

function decrypt(ciphertextPath: string, identity: string): Uint8Array {
  // identity on stdin via /dev/stdin; ciphertext by path — no temp file ever holds the key.
  const p = Bun.spawnSync(["age", "-d", "-i", "/dev/stdin", ciphertextPath], { stdin: Buffer.from(identity + "\n"), stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) die(`age decrypt failed: ${p.stderr.toString().trim()}`);
  return new Uint8Array(p.stdout);
}

// ── Library use ─────────────────────────────────────────────────────────────
// For callers that seal their own files to this machine's identity (Replay review-diff originals, migration ISA ISC-88).
// They throw instead of exiting, and never write the identity to disk or argv.

/** Seal bytes to the Keychain identity's recipient; the result carries the age v1 header. */
export function sealBytes(plaintext: Uint8Array): Uint8Array {
  if (!HAS_IDENTITY_STORE) throw new Error(NO_STORE_MSG);
  const identity = keychainRead();
  if (!identity) throw new Error(`no age identity in Keychain item '${KEYCHAIN_SERVICE}'`);
  const k = run(["age-keygen", "-y"], identity + "\n");
  if (k.code !== 0) throw new Error(`age-keygen -y failed: ${k.err.trim()}`);
  const p = Bun.spawnSync(["age", "-r", k.out.trim()], { stdin: plaintext, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`age encrypt failed: ${p.stderr.toString().trim()}`);
  const cipher = new Uint8Array(p.stdout);
  invariant(Buffer.from(cipher.subarray(0, AGE_V1_HEADER.length)).toString("utf8") === AGE_V1_HEADER, "sealed output must carry the age v1 header");
  return cipher;
}

/** Decrypt an age file sealed to the Keychain identity and return its exact bytes. */
export function openSealedFile(ciphertextPath: string): Uint8Array {
  if (!HAS_IDENTITY_STORE) throw new Error(NO_STORE_MSG);
  const identity = keychainRead();
  if (!identity) throw new Error(`no age identity in Keychain item '${KEYCHAIN_SERVICE}'`);
  const p = Bun.spawnSync(["age", "-d", "-i", "/dev/stdin", ciphertextPath], { stdin: Buffer.from(identity + "\n"), stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`age decrypt failed: ${p.stderr.toString().trim()}`);
  return new Uint8Array(p.stdout);
}

/**
 * Decrypt an age file sealed to the Keychain identity and stream the plaintext into `sink`'s stdin through a
 * kernel pipe, so the file can be any size (LocalBackup reads back whole-installation archives this way).
 * The identity reaches age on stdin only. `code` is 0 only when age and the sink both exited 0.
 */
export async function openSealedInto(ciphertextPath: string, sink: string[]): Promise<{ code: number; out: string; err: string }> {
  if (!HAS_IDENTITY_STORE) throw new Error(NO_STORE_MSG);
  invariant(sink.length > 0 && sink.every((a) => typeof a === "string"), "sink must be a command as an argument array");
  const identity = keychainRead();
  if (!identity) throw new Error(`no age identity in Keychain item '${KEYCHAIN_SERVICE}'`);
  // Not spawnSync: a long decrypt must leave the caller's signal handlers able to run and stop it.
  const p = Bun.spawn(["/bin/bash", "-c", 'set -o pipefail; age -d -i /dev/stdin -- "$1" | "${@:2}"', "bash", ciphertextPath, ...sink], { stdin: Buffer.from(identity + "\n"), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/** The public recipient the current seal was made to, read from the committed meta: for callers that only encrypt, with no Keychain read. */
export function sealedRecipient(): string {
  const m = readMeta();
  if (!m || typeof m.recipient !== "string" || !/^age1(pq1)?[a-z0-9]+$/.test(m.recipient)) throw new Error(`no seal recipient in ${META_PATH}: run \`Secrets.ts seal\` first`);
  return m.recipient;
}

function readMeta(): Meta | null {
  if (!existsSync(META_PATH)) return null;
  try {
    const m = JSON.parse(readFileSync(META_PATH, "utf8")) as Partial<Meta> | null;
    // A meta that cannot be read as a seal record is no seal record: status then says NOSEAL, never SEALED.
    if (!m || typeof m.plaintextSha256 !== "string" || !/^[0-9a-f]{64}$/.test(m.plaintextSha256)) return null;
    if (typeof m.sealedAt !== "string" || typeof m.bytes !== "number") return null;
    if (m.ciphertextSha256 !== undefined && !(typeof m.ciphertextSha256 === "string" && /^[0-9a-f]{64}$/.test(m.ciphertextSha256))) return null;
    if (m.ciphertextBytes !== undefined && typeof m.ciphertextBytes !== "number") return null;
    return m as Meta;
  } catch { return null; }
}

function writeAtomic(path: string, data: Uint8Array | string, mode: number): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

// ── read-only key inspection (no values ever leave this function) ──────────
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function envKeyNames(): string[] {
  if (!existsSync(ENV_PATH)) die(`${ENV_PATH} not found`);
  const names: string[] = [];
  for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
    const m = ENV_LINE.exec(line);
    if (m) names.push(m[1]!);
  }
  return names;
}

/**
 * True when the right-hand side of `KEY=<rest>` holds a value. Quoted values count their inside;
 * unquoted ones drop a `#` comment (at the start or after whitespace) and surrounding whitespace.
 * Returns only a boolean: no value leaves this function.
 */
export function envValueIsNonEmpty(rest: string): boolean {
  const r = rest.replace(/^\s+/, "");
  const q = r[0];
  if (q === '"' || q === "'") {
    const end = r.indexOf(q, 1);
    return (end === -1 ? r.slice(1).trim() : r.slice(1, end)).length > 0;
  }
  return r.replace(/(^|\s)#.*$/, "").trim().length > 0;
}

/** Names whose last definition in .env carries a non-empty value (later lines win, as the loaders read them). */
function envKeysWithValues(): Set<string> {
  if (!existsSync(ENV_PATH)) die(`${ENV_PATH} not found`);
  const state = new Map<string, boolean>();
  for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
    const m = ENV_LINE.exec(line);
    if (m) state.set(m[1]!, envValueIsNonEmpty(m[2]!));
  }
  return new Set([...state].filter(([, v]) => v).map(([k]) => k));
}

function cmdHas(keys: string[]): number {
  if (keys.length === 0) die("usage: Secrets.ts has KEY [KEY...]");
  const present = envKeysWithValues();
  let missing = 0;
  for (const k of keys) {
    const ok = present.has(k);
    if (!ok) missing++;
    console.log(`${k} ${ok ? "yes" : "no"}`);
  }
  return missing === 0 ? 0 : 1;
}

function cmdKeys(): void {
  for (const k of envKeyNames()) console.log(k);
}

/**
 * `run KEY[,KEY...] -- <command>`: run one command with only the named keys added to its environment, so a shell
 * never has to hold every secret. One command string runs through zsh, so single-quote it to keep `$KEY` for the
 * child: `Secrets.ts run BEEHIIV_API_KEY -- 'curl -H "Authorization: Bearer $BEEHIIV_API_KEY" https://api.beehiiv.com/v2/...'`.
 * Several words run as argv with no shell. Values never print; a missing key stops before the command runs.
 */
function cmdRun(args: string[]): number {
  const dash = args.indexOf("--");
  const names = (dash < 0 ? [] : args.slice(0, dash)).flatMap((a) => a.split(",")).map((a) => a.trim()).filter(Boolean);
  const cmd = dash < 0 ? [] : args.slice(dash + 1);
  if (names.length === 0 || cmd.length === 0) die("usage: Secrets.ts run KEY[,KEY...] -- '<command>'");
  for (const n of names) if (!KEY_NAME.test(n)) die(`not a key name: ${n}`);
  if (!existsSync(ENV_PATH)) die(`${ENV_PATH} not found`);
  const all = parseEnvText(readFileSync(ENV_PATH, "utf8"));
  const missing = names.filter((n) => !all.get(n));
  if (missing.length) die(`no value in .env for: ${missing.join(" ")}`);
  // Bun auto-loads a `.env` in the working folder into this process (all of them, when run from ~/.claude), so every
  // key the file holds is dropped first and only the named ones go back in.
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of all.keys()) delete env[k];
  for (const n of names) env[n] = all.get(n);
  const argv = cmd.length === 1 ? ["/bin/zsh", "-c", cmd[0]!] : cmd;
  const r = spawnSync(argv[0]!, argv.slice(1), { stdio: "inherit", env });
  if (r.error) die(r.error.message);
  return r.status ?? 1;
}

// ── set: one value in, never echoed, never on argv ─────────────────────────
/** The slice of a TTY stream readHidden uses; tests pass a fake to watch raw mode and the bytes shown. */
export interface HiddenInput {
  setRawMode(on: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  on(ev: "data", fn: (chunk: Buffer) => void): unknown;
  off(ev: "data", fn: (chunk: Buffer) => void): unknown;
}

/**
 * Read one line from the terminal with echo off: raw mode is on before the first byte is read, so the
 * terminal never echoes what is typed, and nothing typed is written back. Ctrl-C aborts with nothing written.
 */
export async function readHidden(prompt: string, stdin: HiddenInput = process.stdin, shown: { write(s: string): unknown } = process.stderr): Promise<string> {
  shown.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  try {
    return await new Promise<string>((resolve, reject) => {
      let buf = "";
      const onData = (chunk: Buffer) => {
        for (const ch of chunk.toString("utf8")) {
          if (ch === "\r" || ch === "\n" || (ch === "\u0004" && buf === "")) { stdin.off("data", onData); resolve(buf); return; }
          if (ch === "\u0003") { stdin.off("data", onData); reject(new Error("aborted (Ctrl-C) — nothing written")); return; }
          if (ch === "\u007f" || ch === "\b") { buf = buf.slice(0, -1); continue; }
          buf += ch;
        }
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    shown.write("\n");
  }
}

/**
 * The `KEY=value` line for a value: bare when every character is shell- and dotenv-inert, else single-quoted
 * (literal in both `source` and the dotenv loaders), else double-quoted when that needs no escaping.
 */
export function formatEnvLine(key: string, value: string): string {
  invariant(KEY_NAME.test(key), "key must be a valid env name");
  invariant(value.length > 0, "value must be non-empty");
  invariant(!/[\r\n\0]/.test(value), "value must be one line");
  if (/^[A-Za-z0-9_\-.:\/+=@,~%^]+$/.test(value)) return `${key}=${value}`;
  if (!value.includes("'")) return `${key}='${value}'`;
  if (!/["\\$`]/.test(value)) return `${key}="${value}"`;
  die("the value mixes single quotes with characters that would need escaping; store it by editing .env directly");
}

/** The .env text with KEY set: the first definition replaced in place, later duplicates dropped, else appended. */
export function upsertEnvText(text: string, key: string, line: string): string {
  const out: string[] = [];
  let placed = false;
  for (const l of text.split("\n")) {
    const m = ENV_LINE.exec(l);
    if (m && m[1] === key) { if (!placed) { out.push(line); placed = true; } continue; }
    out.push(l);
  }
  if (!placed) {
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    out.push(line, "");
  }
  return out.join("\n");
}

/** Drops every line that defines `key`, keeping every other line as it was. */
export function removeEnvKey(text: string, key: string): string {
  return text.split("\n").filter((l) => ENV_LINE.exec(l)?.[1] !== key).join("\n");
}

function cmdUnset(key: string | undefined): void {
  if (!key || !KEY_NAME.test(key)) die("usage: Secrets.ts unset KEY   (removes the key from .env and reseals)");
  if (!HAS_IDENTITY_STORE && existsSync(SEALED_PATH)) die(`${SEALED_PATH} exists, and this platform (${PLATFORM}) has no identity store to reseal it, so removing ${key} would leave it STALE — nothing written.`, 6);
  if (!existsSync(ENV_PATH)) die(`${ENV_PATH} not found`);
  const target = realpathSync(ENV_PATH);
  const before = readFileSync(target, "utf8");
  const namesBefore = before.split("\n").map((l) => ENV_LINE.exec(l)?.[1]).filter(Boolean) as string[];
  if (!namesBefore.includes(key)) { console.log(`• ${key} is not in ${ENV_PATH}; nothing to remove`); return; }
  const after = removeEnvKey(before, key);
  const namesAfter = after.split("\n").map((l) => ENV_LINE.exec(l)?.[1]).filter(Boolean) as string[];
  invariant(!namesAfter.includes(key), "the new .env must not define the removed key");
  invariant(namesBefore.filter((n) => n !== key).every((n) => namesAfter.includes(n)), "removing one key must keep every other key");
  writeAtomic(target, after, 0o600);
  if (hasPosixModes()) invariant((statSync(target).mode & 0o777) === 0o600, ".env must be mode 0600 after unset");
  console.log(`✓ removed ${key} from ${ENV_PATH}`);
  if (!HAS_IDENTITY_STORE) return;
  if (keychainRead()) { cmdSeal(); return; }
  if (existsSync(SEALED_PATH)) die(`${key} is removed, but .env.age is now STALE: no seal identity in the Keychain — restore it, then run \`Secrets.ts seal\``, 6);
}

async function cmdSet(key: string | undefined): Promise<void> {
  if (!key || !KEY_NAME.test(key)) die("usage: Secrets.ts set KEY   (the value is read from the terminal with echo off, or from stdin when piped)");
  const raw = process.stdin.isTTY
    ? await readHidden(`Value for ${key} (input hidden): `).catch((e: Error) => die(e.message, 130))
    : await Bun.stdin.text();
  const value = process.stdin.isTTY ? raw : raw.replace(/\r?\n$/, "");
  if (value.length === 0) die(`no value given for ${key} — nothing written`);
  if (/[\r\n\0]/.test(value)) die(`the value for ${key} spans more than one line — nothing written`);
  const line = formatEnvLine(key, value);
  // Off macOS nothing can reseal: an existing .env.age would go STALE, so stop before writing rather than after.
  if (!HAS_IDENTITY_STORE && existsSync(SEALED_PATH)) die(`${SEALED_PATH} exists, and this platform (${PLATFORM}) has no identity store to reseal it, so setting ${key} would leave it STALE — nothing written. Set the key on the macOS machine that seals, or remove .env.age if this machine does not seal.`, 6);

  // Write through a symlinked .env to its target, so the link survives (LIFEOS/.env points here).
  const target = existsSync(ENV_PATH) ? realpathSync(ENV_PATH) : ENV_PATH;
  const before = existsSync(target) ? readFileSync(target, "utf8") : "";
  const after = upsertEnvText(before, key, line);
  const namesBefore = new Set(before.split("\n").map((l) => ENV_LINE.exec(l)?.[1]).filter(Boolean));
  const namesAfter = after.split("\n").map((l) => ENV_LINE.exec(l)?.[1]).filter(Boolean);
  invariant(namesAfter.filter((n) => n === key).length === 1, "the new .env must define the key exactly once");
  invariant([...namesBefore].every((n) => namesAfter.includes(n)), "setting one key must keep every other key");
  mkdirSync(dirname(target), { recursive: true });
  writeAtomic(target, after, 0o600);
  // Windows reports no POSIX mode bits (stat says 0666 whatever chmod did), so the 0600 fence holds only where modes exist (public issue #2774, @AmanzioJW).
  if (hasPosixModes()) invariant((statSync(target).mode & 0o777) === 0o600, ".env must be mode 0600 after set");
  console.log(`✓ set ${key} in ${ENV_PATH} (mode 600; value not shown)`);

  // Reseal whenever this machine seals; a machine that never set up sealing is told how, not failed.
  if (!HAS_IDENTITY_STORE) { console.log(`• not sealed: sealing needs the macOS Keychain, and this platform (${PLATFORM}) has no identity store yet; ${key} is stored in .env only.`); return; }
  if (keychainRead()) { cmdSeal(); return; }
  if (existsSync(SEALED_PATH)) die(`${key} is written, but .env.age is now STALE: no seal identity in the Keychain (service '${KEYCHAIN_SERVICE}') — restore it, then run \`Secrets.ts seal\``, 6);
  console.log("• not sealed: this machine has no seal identity. To keep an encrypted copy, run `Secrets.ts init` then `Secrets.ts seal`.");
}

// ── commands ────────────────────────────────────────────────────────────────
function cmdInit(force: boolean): void {
  requireIdentityStore();
  requireAge();
  const r = run(["age-keygen", "-pq"]);
  if (r.code !== 0) die(`age-keygen failed: ${r.err.trim()}`);
  const identity = r.out.split("\n").find((l) => /^AGE-SECRET-KEY-(PQ-)?1/.test(l))?.trim();
  invariant(identity, "age-keygen output must contain an identity line");
  keychainWrite(identity, force);
  console.log(`✓ identity stored in login Keychain (service '${KEYCHAIN_SERVICE}', account '${keychainAccount()}')`);
  console.log(`  recipient: ${recipientOf(identity)}`);
  console.log(`  back the identity up out-of-band once: bun LIFEOS/TOOLS/Secrets.ts export-identity --yes`);
}

function cmdSeal(): void {
  requireIdentityStore();
  requireAge();
  const identity = keychainRead() ?? die("no identity in Keychain — run `Secrets.ts init` first");
  if (!existsSync(ENV_PATH)) die(`${ENV_PATH} not found`);
  const plain = new Uint8Array(readFileSync(ENV_PATH));
  invariant(plain.length > 0, ".env must be non-empty");
  invariant(/^[A-Z0-9_]+=/m.test(Buffer.from(plain).toString("utf8")), ".env must contain at least one KEY= line");
  const recipient = recipientOf(identity);
  const cipher = encrypt(plain, recipient);
  invariant(cipher.length > plain.length, "ciphertext must be larger than plaintext (age header)");
  invariant(Buffer.from(cipher.subarray(0, 21)).toString("utf8") === "age-encryption.org/v1", "output must carry the age v1 header");
  mkdirSync(dirname(SEALED_PATH), { recursive: true });
  writeAtomic(SEALED_PATH, cipher, 0o644);
  // Round trip before we claim anything.
  const back = decrypt(SEALED_PATH, identity);
  invariant(sha256(back) === sha256(plain), "round-trip decrypt must reproduce the plaintext exactly");
  const onDisk = new Uint8Array(readFileSync(SEALED_PATH));
  invariant(sha256(onDisk) === sha256(cipher), "the .env.age on disk must be the ciphertext just produced");
  const meta: Meta = { plaintextSha256: sha256(plain), recipient, sealedAt: new Date().toISOString(), bytes: plain.length, tool: "LIFEOS/TOOLS/Secrets.ts", ciphertextSha256: sha256(onDisk), ciphertextBytes: onDisk.length };
  writeAtomic(META_PATH, JSON.stringify(meta, null, 2) + "\n", 0o644);
  console.log(`✓ sealed ${plain.length} bytes → ${SEALED_PATH} (round-trip verified, sha256 ${meta.plaintextSha256.slice(0, 12)}…)`);
}

function cmdUnseal(force: boolean): void {
  requireIdentityStore();
  requireAge();
  const identity = keychainRead() ?? die("no identity in Keychain — restore it with `security` or re-run init on a machine that has it");
  if (!existsSync(SEALED_PATH)) die(`${SEALED_PATH} not found`);
  const plain = decrypt(SEALED_PATH, identity);
  invariant(plain.length > 0, "decrypted .env must be non-empty");
  const meta = readMeta();
  if (meta) invariant(sha256(plain) === meta.plaintextSha256, "decrypted bytes must match the sealed sha256 in meta");
  if (existsSync(ENV_PATH)) {
    const cur = new Uint8Array(readFileSync(ENV_PATH));
    if (sha256(cur) === sha256(plain)) { console.log("✓ .env already matches the sealed copy — nothing to do"); return; }
    if (!force) die(`${ENV_PATH} exists and differs from the sealed copy — pass --force to replace it (a .env.bak-<ts> is kept, mode 600)`);
    const bak = `${ENV_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, "").slice(0, 15)}`;
    writeAtomic(bak, cur, 0o600);
    console.log(`  kept previous .env at ${bak}`);
  }
  writeAtomic(ENV_PATH, plain, 0o600);
  console.log(`✓ unsealed ${plain.length} bytes → ${ENV_PATH} (mode 600)`);
}

function cmdStatus(): number {
  const meta = readMeta();
  const hasEnv = existsSync(ENV_PATH);
  const hasSealed = existsSync(SEALED_PATH);
  // Off macOS `seal` cannot run, so the hint names the missing identity store instead (public issue #2536, @toastymcphone-cmd).
  const sealHint = HAS_IDENTITY_STORE ? "run `Secrets.ts seal`" : NO_STORE_MSG;
  if (!hasSealed || !meta) { console.log(hasEnv ? `NOSEAL   .env exists but has never been sealed — ${sealHint}` : "NOSEAL   no .env and no .env.age"); return 3; }
  // The ciphertext is checked before any state that implies it is usable (SEALED, UNSEALED).
  const verdict = verifyCiphertext(new Uint8Array(readFileSync(SEALED_PATH)), meta);
  if (verdict.legacy) { console.log(`STALE    ${verdict.reason} — run \`Secrets.ts seal\` to record one`); return 2; }
  if (!verdict.ok) { console.log(`CORRUPT  ${verdict.reason} — restore .env.age from git, or run \`Secrets.ts seal\` if the plaintext .env is good`); return 5; }
  if (!hasEnv) { console.log(`UNSEALED .env.age present (sealed ${meta.sealedAt}), no plaintext .env — run \`Secrets.ts unseal\``); return 4; }
  const cur = sha256(new Uint8Array(readFileSync(ENV_PATH)));
  if (cur === meta.plaintextSha256) { console.log(`SEALED   .env matches .env.age (sealed ${meta.sealedAt}, ${meta.bytes} bytes)`); return 0; }
  console.log(`STALE    .env changed since last seal (${meta.sealedAt}) — run \`Secrets.ts seal\``);
  return 2;
}

function cmdExportIdentity(yes: boolean): void {
  if (!yes) die("this prints the PRIVATE identity. Re-run with --yes, and store the output in a password manager — never in a repo, a note, or a chat.");
  requireIdentityStore();
  const identity = keychainRead() ?? die("no identity in Keychain");
  process.stdout.write(identity + "\n");
}

/**
 * Where git really reads hooks for `tree`, when that is not `<tree>/.git/hooks` (core.hooksPath set in any scope);
 * null when git reads the tree's own hooks. Both sides are realpath'd, so a local core.hooksPath that points back at
 * the tree's own .git/hooks is not a redirect. `gitArgs` go before the subcommand (tests pass `-c core.hooksPath=...`).
 * An unanswerable git is treated as a redirect: fail closed, nothing is written.
 * public issue #2650, PR #2651, @pareidox
 */
export function hooksRedirect(tree: string, gitArgs: string[] = []): { effective: string; origin: string; fix: string } | null {
  const git = (...a: string[]) => spawnSync("git", [...gitArgs, "-C", tree, ...a], { encoding: "utf8" });
  const fix = `git -C "${tree}" config --local core.hooksPath .git/hooks`;
  const eff = git("rev-parse", "--git-path", "hooks");
  const effPath = eff.status === 0 ? eff.stdout.trim() : "";
  const own = join(tree, ".git", "hooks");
  const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
  if (!effPath) return { effective: "(git could not report it)", origin: "unknown", fix };
  const effective = resolve(tree, effPath);
  if (real(effective) === real(own)) return null;
  const o = git("config", "--show-scope", "--show-origin", "--get", "core.hooksPath");
  const origin = o.status === 0 && o.stdout.trim() ? o.stdout.trim().replace(/\s+/g, " ") : "unknown (command-line or environment)";
  return { effective, origin, fix };
}

async function cmdInstallHook(): Promise<void> {
  invariant(existsSync(HOOK_SRC_PRE_COMMIT), `hook source missing at ${HOOK_SRC_PRE_COMMIT}`);
  invariant(existsSync(HOOK_SRC_COMMIT_MSG), `hook source missing at ${HOOK_SRC_COMMIT_MSG}`);
  const hooksDir = join(REPO_ROOT, ".git", "hooks");
  invariant(existsSync(hooksDir), `${hooksDir} missing — is ~/.claude a git repo?`);

  // Every tree is checked before the first write: a redirected tree would get a "✓ installed" for hooks git never runs.
  const userLink0 = join(REPO_ROOT, "LIFEOS", "USER");
  const checkTrees = [REPO_ROOT];
  if (existsSync(userLink0)) {
    const top = spawnSync("git", ["-C", realpathSync(userLink0), "rev-parse", "--show-toplevel"], { encoding: "utf8" });
    if (top.status === 0 && top.stdout.trim()) checkTrees.push(top.stdout.trim());
  }
  const redirected = checkTrees.map((t) => ({ t, r: hooksRedirect(t) })).filter((x) => x.r);
  if (redirected.length) {
    for (const { t, r } of redirected) {
      console.error(`✗ git reads hooks for ${t} from ${r!.effective} (core.hooksPath: ${r!.origin}), not from ${join(t, ".git", "hooks")}; nothing was installed.`);
      console.error(`  To use the tree's own hooks, run: ${r!.fix}`);
    }
    process.exit(2);
  }

  const preCommitBody = readFileSync(HOOK_SRC_PRE_COMMIT, "utf8");
  invariant(preCommitBody.includes("lifeos-secrets-guard"), "pre-commit hook source must carry the lifeos-secrets-guard marker");

  // Install commit-msg hook (SYSTEM tree only: it guards layer-one rule removals)
  const commitMsgDst = join(hooksDir, "commit-msg");
  const commitMsgBody = readFileSync(HOOK_SRC_COMMIT_MSG, "utf8");
  invariant(commitMsgBody.includes("lifeos-judgment-lane-guard"), "commit-msg hook source must carry the lifeos-judgment-lane-guard marker");
  writeAtomic(commitMsgDst, commitMsgBody, 0o755);
  console.log(`✓ installed ${commitMsgDst}`);

  // Install pre-commit in every private tree: this repo and the USER data repo behind LIFEOS/USER.
  // pre-commit's env and gitleaks checks apply to both; its SYSTEM leak scan runs only where
  // LIFEOS/TOOLS/githooks/StagedLeakScan.ts exists under the tree's top level.
  for (const tree of checkTrees) {
    invariant(existsSync(join(tree, ".git", "hooks")), `${tree}/.git/hooks missing`);
    const dst = join(tree, ".git", "hooks", "pre-commit");
    writeAtomic(dst, preCommitBody, 0o755);
    console.log(`✓ installed ${dst}`);
  }

  // pre-push goes through the installer's own path (public issue #3285): it renders the checker path for a relocated
  // tree, backs up an older LifeOS guard, and leaves a pre-push hook that is not the LifeOS guard untouched.
  // The specifier is computed so the Workflows bundle of this module never pulls in the installer.
  const installAll = join(import.meta.dir, "..", "..", "skills", "LifeOS", "Tools", "InstallAll.ts");
  invariant(existsSync(installAll), `installer missing at ${installAll}`);
  const { installPushGuard } = (await import(installAll)) as typeof import("../../skills/LifeOS/Tools/InstallAll");
  let failed = 0;
  for (const t of installPushGuard(REPO_ROOT, true)) {
    const where = t.hook ?? t.tree;
    if (t.action === "installed" || t.action === "refreshed" || t.action === "current") console.log(`✓ ${t.action} ${where}`);
    else if (t.action === "foreign" || t.action === "skipped") console.error(`! pre-push ${t.action} at ${where}: ${t.detail}`);
    else { failed++; console.error(`✗ pre-push ${t.action} at ${where}: ${t.detail ?? "no detail"}`); }
  }
  if (failed) process.exitCode = 1;
}

// ── main ────────────────────────────────────────────────────────────────────
if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const force = rest.includes("--force");
  const yes = rest.includes("--yes");
  switch (cmd) {
    case "init": cmdInit(force); break;
    case "seal": cmdSeal(); break;
    case "unseal": cmdUnseal(force); break;
    case "status": process.exitCode = cmdStatus(); break;
    case "export-identity": cmdExportIdentity(yes); break;
    case "install-hook": cmdInstallHook().catch((e: Error) => die(e.message)); break;
    case "has": process.exitCode = cmdHas(rest.filter((a) => !a.startsWith("--"))); break;
    case "keys": cmdKeys(); break;
    case "run": process.exitCode = cmdRun(rest); break;
    case "set": {
      const pos = rest.filter((a) => !a.startsWith("--"));
      if (pos.length > 1) die("never pass a value on the command line (it lands in shell history and ps); run `Secrets.ts set KEY` and type it, or pipe it in");
      // No top-level await: Workflows bundles this module for Workers through engine/secrets.ts, and Bun refuses a
      // require of a module with one (the bundled worker loads it synchronously).
      cmdSet(pos[0]).catch((e: Error) => die(e.message));
      break;
    }
    case "unset": cmdUnset(rest.filter((a) => !a.startsWith("--"))[0]); break;
    default:
      console.log("usage: Secrets.ts init [--force] | seal | unseal [--force] | status | export-identity --yes | install-hook | has KEY [KEY...] | set KEY | unset KEY | keys | run KEY[,KEY...] -- '<command>'");
      process.exit(cmd ? 1 : 0);
  }
}

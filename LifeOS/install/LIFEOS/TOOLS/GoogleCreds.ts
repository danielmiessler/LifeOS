#!/usr/bin/env bun
/**
 * @version 1.0.1.2
 * GoogleCreds.ts — the ONE Google OAuth credential resolver.
 *
 * A shared resolver lets interactive tools and background jobs use the same
 * account, environment, TOML and conventional-path lookup order.
 *
 * The resolver follows two rules:
 *   1. One resolver. A consumer that needs Google credentials imports this.
 *   2. Failure names what it found. ENOENT on a synthesized path tells the
 *      reader nothing; the directory listing tells them everything.
 */

import { chmodSync, existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { loadLifeosConfig, lifeosUserDir } from "./LifeosConfig";

export type GoogleCreds = { client_id: string; client_secret: string; refresh_token: string };

const GOOGLE_DIR = () => join(lifeosUserDir(), "CONFIG/CREDENTIALS/google");
const expand = (p: string) => p.replace(/^\$HOME/, homedir()).replace(/^~/, homedir());

/** A mailbox credential's name: letters, digits, dot, underscore, at and dash. Never a path, so no caller can aim the loader at a file of its own. */
export function validAccountName(name: string): boolean {
  return /^[A-Za-z0-9._@-]+$/.test(name) && !name.includes("..") && name !== "." && !name.startsWith("-");
}

/**
 * Make a credential file readable by its owner only. Returns true when it had to change the mode. A refresh token
 * that other accounts on the machine can read is a standing leak, and tightening on read fixes it without an outage.
 */
export function tightenCredentialFile(path: string): boolean {
  const st = statSync(path);
  if ((st.mode & 0o077) === 0) return false;
  chmodSync(path, 0o600);
  return true;
}

/** Files that live in the credentials dir but are not OAuth mailbox creds. */
const NOT_A_MAILBOX = /^(client_secret|.*\.oauth)\.json$/;

function isMailboxCred(v: unknown): v is GoogleCreds {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.client_id === "string" && typeof o.client_secret === "string" && typeof o.refresh_token === "string";
}

/**
 * Scopes that let a token search and read mail. `gmail.metadata` alone is not one: Gmail refuses `q=` on it
 * ("Metadata scope does not support 'q' parameter"), so a token holding only that (a Drive-purpose grant, say)
 * cannot do a mailbox's job.
 */
export const MAIL_READ_SCOPES: ReadonlySet<string> = new Set([
  "https://mail.google.com/",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.modify",
]);

/**
 * The scopes Google granted this credential's refresh token, as GoogleMailboxAuth recorded them from the token
 * response (`scope`, space-separated). Null when the file carries no such record (credentials minted before it did).
 */
export function recordedScopes(v: unknown): string[] | null {
  if (typeof v !== "object" || v === null) return null;
  const s = (v as Record<string, unknown>).scope;
  return typeof s === "string" ? s.split(/\s+/).filter(Boolean) : null;
}

/**
 * False only on positive evidence: the credential records the scopes its token was granted and none of them reads
 * mail. A credential with no record stays a mailbox, so a real mailbox that fails still fails loudly downstream.
 */
export function grantsMailRead(v: unknown): boolean {
  const scopes = recordedScopes(v);
  return scopes === null || scopes.some((s) => MAIL_READ_SCOPES.has(s));
}

/**
 * True unless the file at `path` is a credential whose own recorded scopes cannot read mail. An unreadable or
 * malformed file is kept (true), so the caller that tries it reports the failure instead of skipping it silently.
 */
export function credentialFileReadsMail(path: string): boolean {
  try { return grantsMailRead(JSON.parse(readFileSync(path, "utf8"))); } catch { return true; }
}

/** Every file in the credentials dir that parses as a usable mailbox credential whose token can read mail. */
export function listMailboxCreds(dir: string = GOOGLE_DIR()): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") || NOT_A_MAILBOX.test(name)) continue;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isMailboxCred(parsed) && grantsMailRead(parsed)) out.push(join(dir, name));
    } catch { /* unreadable or not JSON — not a candidate */ }
  }
  return out.sort();
}

/**
 * Resolve the credential FILE PATH.
 *
 * Order, first hit wins:
 *   1. explicit `account` (a bare domain name, `.json` optional)
 *   2. $GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE
 *   3. LIFEOS_CONFIG.toml integrations.google.credentialsFile
 *   4. the conventional credentials.json, IF it exists
 *   5. a directory scan, only when it finds exactly one mailbox credential
 *
 * Step 5 is the launchd safety net, and it is deliberately strict: with two or
 * more mailboxes on disk, picking one is a guess about which identity to act
 * as, and guessing an identity is never better than failing loudly.
 */
export function resolveGoogleCredsPath(opts: { account?: string | null } = {}): string {
  const dir = GOOGLE_DIR();

  if (opts.account) {
    const name = opts.account.replace(/\.json$/, "");
    // The name arrives from a command line a job's model may have written, so it is a name and never a path.
    if (!validAccountName(name)) throw new Error(`invalid account name ${JSON.stringify(opts.account)}: a mailbox name is letters, digits, dot, underscore, at and dash`);
    const p = join(dir, `${name}.json`);
    if (!existsSync(p)) throw new Error(`no credential for account "${opts.account}": ${p}`);
    if (!realpathSync(p).startsWith(realpathSync(dir) + sep)) throw new Error(`credential for account "${opts.account}" resolves outside the credentials directory`);
    return p;
  }

  const env = process.env.GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE;
  if (env) return expand(env);

  try {
    // Optional: absent on a fresh install, and that is not an error.
    const fromConfig = loadLifeosConfig()?.integrations?.google?.credentialsFile;
    if (typeof fromConfig === "string" && fromConfig.length > 0) return expand(fromConfig);
  } catch { /* fall through */ }

  const conventional = join(dir, "credentials.json");
  if (existsSync(conventional)) return conventional;

  const found = listMailboxCreds();
  if (found.length === 1) return found[0]!;

  const listing = found.length
    ? `found ${found.length} mailbox credentials, so the choice is ambiguous: ${found.map((f) => f.split("/").pop()).join(", ")}`
    : `found no mailbox credentials in ${dir}`;
  throw new Error(
    `Google credentials unresolved — ${listing}. ` +
      `Set GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE (scheduled jobs must carry it in their launchd plist; ` +
      `settings.json env does NOT reach launchd), or pass an explicit account.`,
  );
}

/** Resolve and read. */
export function loadGoogleCreds(opts: { account?: string | null } = {}): GoogleCreds {
  const path = resolveGoogleCredsPath(opts);
  tightenCredentialFile(path);
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!isMailboxCred(parsed)) throw new Error(`${path} is not a mailbox credential (needs client_id, client_secret, refresh_token)`);
  return parsed;
}

if (import.meta.main) {
  const account = process.argv.includes("--account") ? process.argv[process.argv.indexOf("--account") + 1] : null;
  try {
    console.log(resolveGoogleCredsPath({ account }));
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e));
    process.exit(1);
  }
}

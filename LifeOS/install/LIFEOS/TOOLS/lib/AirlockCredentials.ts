/**
 * Which .env names Airlock reads the Cloudflare token and account id from (public discussion #3082).
 *
 * By default Airlock reads CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, exactly as before. A project deployed to a
 * second Cloudflare account (a client's) can name its own pair in an `airlock.json` at the project root:
 *
 *   { "credentials": { "token": "CLOUDFLARE_CLIENT_API_TOKEN", "account": "CLOUDFLARE_CLIENT_ACCOUNT_ID" } }
 *
 * Airlock then hands those values to cf under the standard names, so the secrets check, the observability check and
 * the social-card check all use the same resolved pair. Only CLOUDFLARE_* names are accepted, so a project file
 * cannot route any other secret to Cloudflare. A named pair never falls back to the default pair: a missing value
 * stops the run instead of deploying to the wrong account.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "../Invariant";

export const CREDENTIALS_FILE = "airlock.json";
export const DEFAULT_CREDENTIALS = { token: "CLOUDFLARE_API_TOKEN", account: "CLOUDFLARE_ACCOUNT_ID" } as const;
const CF_NAME = /^CLOUDFLARE_[A-Z0-9_]+$/;

export interface CredentialNames { token: string; account: string; custom: boolean }

/** The pair for the project in `dir`: the default, or the one its airlock.json names. An unreadable or wrong file is an error, never the default. */
export function credentialNames(dir: string): CredentialNames | { error: string } {
  const path = join(dir, CREDENTIALS_FILE);
  if (!existsSync(path)) return { ...DEFAULT_CREDENTIALS, custom: false };
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { return { error: `${CREDENTIALS_FILE} is not valid JSON: ${(e as Error).message}` }; }
  const creds = (parsed as { credentials?: unknown } | null)?.credentials;
  if (creds === undefined) return { ...DEFAULT_CREDENTIALS, custom: false };
  if (!creds || typeof creds !== "object") return { error: `${CREDENTIALS_FILE}: "credentials" must be an object with "token" and "account"` };
  const { token, account } = creds as { token?: unknown; account?: unknown };
  for (const [field, value] of [["token", token], ["account", account]] as const) {
    if (typeof value !== "string" || !CF_NAME.test(value)) return { error: `${CREDENTIALS_FILE}: credentials.${field} must be a CLOUDFLARE_* variable name` };
  }
  return { token: token as string, account: account as string, custom: true };
}

/**
 * Put the resolved pair into the child env under the names cf reads. The default pair behaves exactly as Airlock
 * always did (a value in .env replaces the inherited one). A named pair first removes any inherited
 * CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, so only the project's own values can reach cf.
 */
export function applyCredentials(childEnv: Record<string, string>, envFile: Record<string, string>, names: CredentialNames): void {
  invariant(CF_NAME.test(names.token) && CF_NAME.test(names.account), "Airlock credentials must be CLOUDFLARE_* names");
  if (names.custom) {
    delete childEnv[DEFAULT_CREDENTIALS.token];
    delete childEnv[DEFAULT_CREDENTIALS.account];
  }
  if (envFile[names.token]) childEnv[DEFAULT_CREDENTIALS.token] = envFile[names.token]!;
  if (envFile[names.account]) childEnv[DEFAULT_CREDENTIALS.account] = envFile[names.account]!;
}

/**
 * A Mac-held account's credential, taken out of a run's spec on the box (lib/credentials.ts). Staged beside both play
 * scripts. spec.json is saved without it before the agent starts, so no file the agent can read keeps it: a Claude
 * token lives on only in the supervisor's memory and Claude's environment, a Codex login only in the run's scratch home,
 * which the run's permissions deny and the run folder's cleanup removes. No message here carries a value.
 * A Codex login comes without its refresh token: before its access token runs out, the supervisor asks the Mac for the
 * current one over the run's broker (renewCodexLogin) and swaps it in, and codex reloads it from the scratch home.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export type RunCredential = { lane: "claude"; slug: string; token: string } | { lane: "codex"; slug: string; auth: string };

/** Writes a new mode-600 file, never through a link: whatever already has the name is removed first. */
export function writePrivate(path: string, text: string): void {
  try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

/** The spec's credential for `account` on `lane`, after spec.json is saved without it; null when it carries none.
 *  A spec for a Mac-held account (`accountHeld: "mac"`) that carries none is refused: the box's own sign-in never stands in. */
export function takeCredential(dir: string, lane: RunCredential["lane"], account: string): RunCredential | null {
  const file = join(dir, "spec.json");
  const spec = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  if (spec.credential === undefined && spec.accountHeld === "mac") throw new Error(`the Mac holds account ${account}, and the spec carries no ${lane} sign-in for it`);
  if (spec.credential === undefined) return null;
  const c = spec.credential as RunCredential;
  delete spec.credential;
  writePrivate(join(dir, "spec.tmp"), JSON.stringify(spec));
  renameSync(join(dir, "spec.tmp"), file);
  const value = c?.lane === "claude" ? c.token : c?.lane === "codex" ? c.auth : undefined;
  if (c?.lane !== lane || c.slug !== account || typeof value !== "string" || !value) throw new Error(`the spec's credential is not a ${lane} sign-in for account ${account}`);
  return c;
}

/** How long before its access token runs out the supervisor asks for the next: well before codex's own 5-minute
 *  refresh window (measured on codex 0.177.4), and inside the Mac's 30 minutes (lib/codex-refresh.ts), so one ask
 *  always brings a newer token. */
export const ASK_BEFORE_MS = 15 * 60_000;

type Login = { tokens?: { access_token?: unknown; refresh_token?: unknown; account_id?: unknown } };
const readLogin = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Login;
const expiry = (token: unknown): number | null => {
  if (typeof token !== "string") return null;
  try {
    const exp = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))?.exp;
    return typeof exp === "number" && Number.isFinite(exp * 1000) ? exp * 1000 : null;
  } catch { return null; }
};

/** A detached unit needs a known deadline even if its very first broker request hangs. */
export function codexLoginExpiry(dir: string): number | null {
  try {
    const login = readLogin(join(dir, "codexhome", "auth.json"));
    return expiry(login.tokens?.access_token);
  } catch { return null; }
}

/**
 * Keeps a Mac-held Codex login current in the run's scratch home. While its access token has more than `askBeforeMs`
 * left (or does not say when it ends) nothing happens. Otherwise the Mac is asked through the broker forward the
 * grant file names (a unit's follow connection rotates the port), and the answer replaces the file in one rename, only
 * when it is the same account, extends the expiry and carries no refresh token. Returns what happened, never a value.
 */
export async function renewCodexLogin(dir: string, o: { port: number; now?: number; askBeforeMs?: number; send?: typeof fetch }): Promise<string> {
  const file = join(dir, "codexhome", "auth.json");
  const cur = readLogin(file);
  const access = cur.tokens?.access_token;
  if (typeof access !== "string") return "the run's Codex login holds no access token";
  const exp = expiry(access);
  if (exp === null || exp - (o.now ?? Date.now()) > (o.askBeforeMs ?? ASK_BEFORE_MS)) return "fresh";
  const route = /^([0-9a-f]{64})(?:\n([1-9]\d{3,4}))?$/.exec(readFileSync(join(dir, "broker", "grant"), "utf8"));
  if (!route) return "the broker grant is unreadable";
  const port = route[2] ? Number(route[2]) : o.port;
  let reply: Response;
  try {
    reply = await (o.send ?? fetch)(`http://127.0.0.1:${port}/codex-login`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(90_000),
      headers: { "content-type": "application/json", "x-fleet-grant": route[1]! },
      body: JSON.stringify({ observed: createHash("sha256").update(access).digest("hex") }),
    });
  } catch { return "the Mac could not be reached for the Codex login"; }
  const body = await reply.json().catch(() => null) as { auth?: unknown; error?: unknown } | null;
  if (!reply.ok || typeof body?.auth !== "string") return `the Mac did not renew the Codex login (HTTP ${reply.status}${typeof body?.error === "string" ? `: ${body.error}` : ""})`;
  let next: Login;
  try { next = JSON.parse(body.auth) as Login; } catch { return "the Mac's Codex login did not parse"; }
  if (typeof next.tokens?.access_token !== "string" || next.tokens.refresh_token !== "") return "the Mac's answer is not an access-only Codex login; kept the one here";
  if (next.tokens.account_id !== cur.tokens?.account_id) return "the Mac's answer is another account's Codex login; kept the one here";
  if (next.tokens.access_token === access) return "the Mac has no newer Codex login yet";
  const nextExp = expiry(next.tokens.access_token);
  if (nextExp === null || nextExp <= exp || nextExp <= (o.now ?? Date.now())) return "the Mac's answer does not extend the Codex login; kept the one here";
  writePrivate(`${file}.next`, body.auth);
  renameSync(`${file}.next`, file);
  return "renewed";
}

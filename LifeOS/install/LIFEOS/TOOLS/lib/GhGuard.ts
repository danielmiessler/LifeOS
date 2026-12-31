/**
 * GhGuard: one way to run the gh CLI that keeps LifeOS under the GitHub API limit.
 *
 * Every LifeOS gh caller shares one token, so one caller that hits the limit is a limit for all of them. ghRun:
 *  - refuses to start gh while a shared pause is on (a file under the owner-only cache dir), so a rate limit seen by
 *    one caller (velocity) also stops the others (the Pulse work board) until GitHub resets the limit;
 *  - starts that pause when gh says the primary or secondary rate limit is exceeded (until the reset time GitHub
 *    gives, else 15 minutes, never more than one hour);
 *  - retries a 502/503/504 or a gateway stream error twice, after 2 s and 6 s, before it gives up.
 * It drains stdout and stderr together, so a chatty gh error cannot fill the pipe and hang the call.
 * The result never throws for a gh failure: callers read `code` and `err`.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cacheDir } from "./CacheDir.ts";

export interface GhResult { code: number; out: string; err: string; paused?: boolean }
export interface GhOpts { bin?: string; timeoutMs?: number; env?: Record<string, string | undefined>; sleep?: (ms: number) => Promise<void>; now?: () => number; pauseFile?: string }

/** Exit code ghRun returns, without starting gh, while the shared pause is on (EX_TEMPFAIL). */
export const GH_PAUSED = 75;
const DEFAULT_PAUSE_MS = 15 * 60_000;
const MAX_PAUSE_MS = 60 * 60_000;
const RETRY_MS = [2_000, 6_000];

export const isRateLimited = (err: string): boolean => /rate limit (exceeded|reached)|secondary rate limit|API rate limit|abuse detection/i.test(err);
export const isGatewayError = (err: string): boolean => /HTTP 50[234]\b|\b50[234] (Bad Gateway|Service Unavailable|Gateway Time-?out)|stream error: stream ID \d+; INTERNAL_ERROR/i.test(err);

function pausePath(opts: GhOpts): string { return opts.pauseFile ?? process.env.LIFEOS_GH_PAUSE_FILE ?? join(cacheDir("lifeos"), "gh-pause.json"); }

/** The time (ms) the shared pause ends, or 0 when no pause is on. */
export function pausedUntil(opts: GhOpts = {}): number {
  try {
    const p = pausePath(opts);
    if (!existsSync(p)) return 0;
    const until = Number(JSON.parse(readFileSync(p, "utf8")).until);
    return until > (opts.now ?? Date.now)() ? until : 0;
  } catch { return 0; /* no private cache dir or an unreadable pause file: nothing is paused */ }
}

/** GitHub's reset time from gh's error text (an epoch or ISO time), else now + 15 min; capped at one hour ahead. */
export function resetFrom(err: string, now: number): number {
  const epoch = err.match(/reset(?:s)?(?: at)?[^0-9]{0,12}(\d{10})\b/i);
  if (epoch) return Math.min(Number(epoch[1]) * 1000, now + MAX_PAUSE_MS);
  const iso = err.match(/reset(?:s)?(?: at)?[^0-9]{0,12}(\d{4}-\d\d-\d\dT[\d:]+Z)/i);
  if (iso && Date.parse(iso[1]!) > now) return Math.min(Date.parse(iso[1]!), now + MAX_PAUSE_MS);
  return now + DEFAULT_PAUSE_MS;
}

function startPause(opts: GhOpts, err: string): void {
  const now = (opts.now ?? Date.now)(), until = resetFrom(err, now), p = pausePath(opts), tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ until, set: new Date(now).toISOString(), reason: "gh rate limit" }), { mode: 0o600 });
  renameSync(tmp, p);
}

export async function ghRun(args: string[], opts: GhOpts = {}): Promise<GhResult> {
  const until = pausedUntil(opts);
  if (until) return { code: GH_PAUSED, out: "", err: `gh paused until ${new Date(until).toISOString()}: GitHub rate limit`, paused: true };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    const proc = Bun.spawn([opts.bin ?? "gh", ...args], { stdout: "pipe", stderr: "pipe", env: opts.env ? { ...process.env, ...opts.env } : undefined });
    // A timeout kills this attempt only; gh then exits non-zero and the result says so.
    const timer = opts.timeoutMs ? setTimeout(() => { try { proc.kill(); } catch { /* already gone */ } }, opts.timeoutMs) : undefined;
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (timer) clearTimeout(timer);
    if (code === 0) return { code, out, err };
    if (isRateLimited(err)) {
      try { startPause(opts, err); } catch { /* the pause is a courtesy to other callers; this call still fails as gh said */ }
      return { code, out, err };
    }
    if (isGatewayError(err) && attempt < RETRY_MS.length) { await sleep(RETRY_MS[attempt]!); continue; }
    return { code, out, err };
  }
}

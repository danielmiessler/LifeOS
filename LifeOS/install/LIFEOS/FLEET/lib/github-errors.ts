/**
 * GitHub failures that say nothing about the work: a used-up rate limit, a server error or a network fault. A read that
 * fails this way leaves the unit as it was, and the next pass reads it again.
 */
import { GH_PAUSED, isGatewayError, isRateLimited, resetFrom } from "../../TOOLS/lib/GhGuard";
import type { Runner } from "./act";

const text = (error: unknown) => error instanceof Error ? error.message : String(error);
const NETWORK = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b|error connecting to|could not resolve host|no such host|i\/o timeout|TLS handshake timeout|connection (?:reset|refused)|network is unreachable|unexpected EOF/i;

/** GitHub reported the API rate limit used up. Nothing more is asked of it before `until`. */
export class RateLimited extends Error {
  constructor(readonly until: number) {
    super(`GitHub rate limit used up; no GitHub calls until ${new Date(until).toISOString()}`);
  }
}

/** When GitHub's rate limit resets, if this error says it is used up. */
export function rateLimitReset(error: unknown, now: number): number | undefined {
  if (error instanceof RateLimited) return error.until;
  const message = text(error);
  const paused = /gh paused until (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(message);
  if (paused) return Date.parse(paused[1]!);
  const limited = isRateLimited(message) || /\bHTTP 429\b/.test(message) ||
    (/\bHTTP 403\b/.test(message) && /x-ratelimit-remaining:\s*0\b|x-ratelimit-reset|retry-after/i.test(message));
  if (limited || (error as { code?: unknown } | null)?.code === GH_PAUSED) return resetFrom(message, now);
}

export function transientGitHub(error: unknown): boolean {
  if (rateLimitReset(error, Date.now()) !== undefined) return true;
  const message = text(error);
  return isGatewayError(message) || /\bHTTP 5\d\d\b/.test(message) || NETWORK.test(message);
}

/** A runner that stops asking GitHub for the rest of the pass once GitHub reports the rate limit used up. */
export function backoffRunner(runner: Runner, now: () => number = Date.now) {
  let limited: RateLimited | undefined;
  const guarded: Runner = async (file, args, cwd) => {
    if (file !== "gh") return runner(file, args, cwd);
    if (limited) throw limited;
    try {
      return await runner(file, args, cwd);
    } catch (error) {
      const until = rateLimitReset(error, now());
      if (until === undefined) throw error;
      throw (limited = error instanceof RateLimited ? error : new RateLimited(until));
    }
  };
  return { runner: guarded, limited: () => limited };
}

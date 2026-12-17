#!/usr/bin/env bun
/**
 * MorphUsage.ts — the Morph Ultra daily allowance for the statusline (2026-12-05).
 *
 * Reads `ultraDailyAllowance` (limit, spent, resetsAt) from Morph's account usage endpoint with MORPH_API_KEY
 * (the environment, else the install's `.env`) and writes it to the statusline cache as `morph-usage.json`:
 * `{ fetched_at, attempted_at, limit, spent, resets_at, requests_today }`. The key is never written or printed.
 * A failed fetch leaves the cache alone and touches `<cache>.failed`, so the refresher tries once per TTL.
 *
 *   bun MorphUsage.ts [--path <cache file>]   refresh once and print the cached reading
 */
import { chmodSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { invariant } from "./Invariant";
import { parseEnv } from "./Env";
import { getClaudeDir } from "./Paths";

export const MORPH_USAGE_URL = "https://api.morphllm.com/api/v1/account/usage";

export interface MorphUsage {
  fetched_at: number;
  attempted_at: number;
  limit: number;
  spent: number;
  resets_at: number;
  requests_today: number;
}

type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

/** MORPH_API_KEY from the environment, else from the install `.env`; null when neither has it. */
export function morphKey(env: Record<string, string | undefined> = process.env, root: string = getClaudeDir()): string | null {
  if (env.MORPH_API_KEY) return env.MORPH_API_KEY;
  try { return parseEnv(readFileSync(join(root, ".env"), "utf8")).MORPH_API_KEY || null; } catch { return null; }
}

/** The reading from one usage response body, or null when it carries no Ultra allowance. Pure. */
export function parseUsage(body: unknown, now: number): MorphUsage | null {
  const b = (body ?? {}) as { ultraDailyAllowance?: { limit?: unknown; spent?: unknown; resetsAt?: unknown }; days?: Array<{ date?: unknown; requests?: unknown }> };
  const a = b.ultraDailyAllowance;
  if (!a || typeof a.limit !== "number" || typeof a.spent !== "number" || a.limit <= 0) return null;
  const resets = typeof a.resetsAt === "string" ? Math.floor(Date.parse(a.resetsAt) / 1000) : 0;
  const today = Array.isArray(b.days) ? b.days[b.days.length - 1] : undefined;
  return { fetched_at: now, attempted_at: now, limit: a.limit, spent: Math.max(0, a.spent), resets_at: Number.isFinite(resets) ? resets : 0, requests_today: typeof today?.requests === "number" ? today.requests : 0 };
}

export function failureStampPath(path: string): string { return `${path}.failed`; }

/** Atomic 0600 write; refuses a body that carries the key. */
export function writeCache(u: MorphUsage, path: string, key: string | null): void {
  invariant(u.fetched_at > 0 && u.limit > 0, "MorphUsage needs a positive stamp and limit");
  const body = JSON.stringify(u, null, 2) + "\n";
  if (key && key.length >= 16) invariant(!body.includes(key), "MorphUsage cache must not carry the API key");
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, body, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** Fetch once and write the cache. Returns the reading, or null (cache untouched, failure stamp written). */
export async function refresh(opts: { path: string; now?: number; key?: string | null; fetchImpl?: FetchLike; onFail?: (why: string) => void }): Promise<MorphUsage | null> {
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const key = opts.key === undefined ? morphKey() : opts.key;
  let u: MorphUsage | null = null;
  let why = "no MORPH_API_KEY in the environment or the install .env";
  if (key) {
    try {
      const res = await (opts.fetchImpl ?? (fetch as unknown as FetchLike))(MORPH_USAGE_URL, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
      const status = (res as { status?: number }).status;
      if (!res.ok) why = `HTTP ${status ?? "error"}`;
      else { u = parseUsage(await res.json(), now); if (!u) why = "response has no ultraDailyAllowance"; }
    } catch (e) { u = null; why = `fetch failed: ${(e as Error).name}`; }
  }
  if (!u) { writeFileSync(failureStampPath(opts.path), `${now} ${why}\n`, { mode: 0o600 }); opts.onFail?.(why); return null; }
  try { unlinkSync(failureStampPath(opts.path)); } catch { /* no stamp to clear */ }
  writeCache(u, opts.path, key);
  return u;
}

if (import.meta.main) {
  const i = process.argv.indexOf("--path");
  const path = i > 0 ? process.argv[i + 1] : join(process.env.XDG_CACHE_HOME || join(process.env.HOME ?? "", ".cache"), "lifeos-statusline", "morph-usage.json");
  let why = "";
  const u = await refresh({ path, onFail: (w) => { why = w; } });
  console.log(u ? JSON.stringify(u) : `no reading: ${why}`);
}

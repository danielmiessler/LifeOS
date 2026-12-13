/**
 * UpdateCounts.ts - Refresh Anthropic API usage cache
 *
 * PURPOSE:
 * Refreshes the OAuth /api/oauth/usage cache so the statusline doesn't
 * have to make a 700ms API call (and has to dodge aggressive 429 limits).
 * Stored at MEMORY/STATE/usage-cache.json.
 *
 * HISTORY (2026-05-06):
 * Previously this handler ALSO wrote settings.json.counts.{skills,hooks,...}
 * which the statusline + Banner read with mtime caching. That cache was
 * SessionEnd-cadence and stayed stale through every mid-session change.
 * Renderers read the latest stored state on each render. Statusline + Banner
 * now call GetCounts.ts directly. The settings.json.counts field is dead.
 *
 * What this hook still does: Anthropic OAuth usage refresh + workspace cost
 * (when ANTHROPIC_ADMIN_API_KEY is set). That's a real API rate-limit dodge,
 * not a filesystem-walk cache.
 */

import "../../LIFEOS/TOOLS/LoadSecrets.ts"; // keys from .env, not the shell (injection-defense ISC-7)
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { execFileSync } from 'child_process';
import { getLifeosDir, getClaudeDir } from '../lib/paths'; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { readState as readPoolState, type PoolState } from '../../LIFEOS/TOOLS/AccountPool.ts';

const POOL_FRESH_MS = 15 * 60_000;

/**
 * The usage-cache payload from the account pool's own poll, for the account this login is on; null when there is no
 * pool, it is older than 15 minutes, or the live account is not in it. The pool polls every account with that
 * account's credentials. Reusing a fresh reading keeps this hook from competing for the endpoint's rate limit.
 */
export function usageFromPool(state: PoolState | null, now = Date.now()): Record<string, unknown> | null {
  if (!state?.active_slug || !(now - Date.parse(state.fetched_at) <= POOL_FRESH_MS)) return null;
  const row = state.accounts.find((a) => a.slug === state.active_slug);
  if (!row || row.status !== 'ok') return null;
  const win = (w: { pct: number | null; resets_at: string | null } | undefined) =>
    w && w.pct !== null && w.resets_at ? { utilization: w.pct, resets_at: w.resets_at } : null;
  return { five_hour: win(row.five_hour), seven_day: win(row.seven_day), source: 'account-pool', fetched_at: state.fetched_at };
}

/**
 * Refresh usage cache: the account pool's fresh poll when there is one, else the Anthropic OAuth API.
 * Called by stop hook so status line never needs to make this 700ms API call.
 */
async function refreshUsageCache(lifeosDir: string): Promise<void> {
  const usageCachePath = join(lifeosDir, 'MEMORY/STATE/usage-cache.json');
  const pooled = (() => { try { return usageFromPool(readPoolState()); } catch { return null; } })();
  if (pooled && (pooled.five_hour || pooled.seven_day)) {
    mkdirSync(dirname(usageCachePath), { recursive: true });
    writeFileSync(usageCachePath, JSON.stringify(pooled, null, 2) + '\n');
    return;
  }

  try {
    // Extract OAuth token — macOS Keychain or Linux credentials file
    let credJson: string;
    if (process.platform === 'darwin') {
      // Two items can share this service: a legacy acct="claude-code-user" stub with empty tokens and the live
      // acct=$USER item. A bare read returns whichever is listed first, so ask for the live one by account first.
      const read = (extra: string[]): string => {
        try { return execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', ...extra, '-w'], { encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
        catch { return ''; }
      };
      const own = read(['-a', process.env.USER || 'claude']);
      const hasLogin = (j: string): boolean => { try { return !!JSON.parse(j)?.claudeAiOauth?.accessToken; } catch { return false; } };
      credJson = hasLogin(own) ? own : read([]);
    } else {
      const credPath = join(getClaudeDir(), '.credentials.json');
      credJson = readFileSync(credPath, 'utf-8').trim();
    }

    const parsed = JSON.parse(credJson);
    const token = parsed?.claudeAiOauth?.accessToken;
    if (!token) return;

    const resp = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: AbortSignal.timeout(3000),
    });

    if (!resp.ok) return;
    const data = await resp.json() as (Record<string, unknown> & {
      five_hour?: { utilization?: number } | null;
      seven_day?: { utilization?: number } | null;
    }) | null;
    const weeklyUtilization = data?.seven_day?.utilization;
    if (!data || (!data.five_hour && !Number.isFinite(weeklyUtilization))) return;

    // Fetch API workspace cost if admin key is available
    const adminKey = process.env.ANTHROPIC_ADMIN_API_KEY;
    if (adminKey) {
      try {
        const now = new Date();
        const startOfMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01T00:00:00Z`;
        const costResp = await fetch(
          `https://api.anthropic.com/v1/organizations/cost_report?starting_at=${startOfMonth}`,
          {
            headers: {
              'x-api-key': adminKey,
              'anthropic-version': '2023-06-01',
            },
            signal: AbortSignal.timeout(5000),
          }
        );
        if (costResp.ok) {
          const costData = await costResp.json() as any;
          let totalCostCents = 0;
          if (Array.isArray(costData?.data)) {
            for (const day of costData.data) {
              if (Array.isArray(day?.results)) {
                for (const entry of day.results) {
                  totalCostCents += parseFloat(entry.amount || '0');
                }
              }
            }
          }
          data.workspace_cost = {
            month_used_cents: Math.round(totalCostCents),
            updated_at: new Date().toISOString(),
          };
          console.error(`[UpdateCounts] Workspace cost: $${(totalCostCents / 100).toFixed(2)} this month`);
        }
      } catch {
        // Non-fatal — admin API unavailable
      }
    }

    mkdirSync(dirname(usageCachePath), { recursive: true }); // absent on a fresh clone: git cannot track an empty dir (public PR #2030, @abseg)
    writeFileSync(usageCachePath, JSON.stringify(data, null, 2) + '\n');
    const percent = (utilization: number | undefined) => utilization == null ? 'n/a' : `${utilization}%`;
    console.error(`[UpdateCounts] Usage cache refreshed: 5H=${percent(data.five_hour?.utilization)} 7D=${percent(weeklyUtilization)}`);
  } catch {
    // Non-fatal — status line falls back to stale cache
  }
}

/**
 * Handler called by SessionEndMaintenance.hook.ts (SessionEnd step usage-cache).
 * Now does ONLY the OAuth usage cache refresh.
 */
export async function handleUpdateCounts(): Promise<void> {
  const lifeosDir = getLifeosDir();
  await refreshUsageCache(lifeosDir);
}

if (import.meta.main) {
  handleUpdateCounts().then(() => process.exit(0));
}

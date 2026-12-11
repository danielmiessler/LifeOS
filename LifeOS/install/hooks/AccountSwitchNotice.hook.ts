#!/usr/bin/env bun
/**
 * SessionStart hint, registered in settings.system.json; silent on an install with no account pool.
 * Reads the active ROW by state.active_slug; null, or a row on another org than the live login, is silent.
 * Claude switching is retired (2026-10-10): the line reports where SubRouter will route, never a switch to run.
 * Silent in a session SubRouter does not route (parked 2026-11-19, SubRouter ISA Decisions).
 * @version 1.0.3.0
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { readState, type PoolState } from "../LIFEOS/TOOLS/AccountPool.ts";
import { paymentLabel, resolvePoolUrl } from "../LIFEOS/TOOLS/StatusLinePool.ts";

export function notice(state: PoolState | null, email: string | null, now = Date.now(), orgUuid: string | null = null, routed = true): string | null {
  // SubRouter parked (2026-11-19): a session it does not route is never moved, so the line would be false there.
  if (!routed) return null;
  if (!state || !email || state.active_email !== email || !state.recommendation.switch || !state.active_slug) return null;
  const age = now - Date.parse(state.fetched_at);
  if (!(age >= 0 && age <= 60 * 60_000)) return null;
  const cur = state.accounts.find(a => a.slug === state.active_slug && a.email === email);
  if (cur && orgUuid && cur.org_uuid && cur.org_uuid !== orgUuid) return null;
  const best = state.accounts.find(a => a.slug === state.recommendation.best);
  if (!cur || !best || cur.headroom == null || best.headroom == null || best.status !== "ok") return null;
  return `⇄ ${cur.slug} ${cur.binding ?? "usage"} at ${100 - cur.headroom}% · ${best.slug} has ${best.headroom}% free · SubRouter moves new requests there on its own`;
}
if (import.meta.main) {
  try {
    const config = JSON.parse(readFileSync(process.env.LIFEOS_CLAUDE_JSON || join(homedir(), ".claude.json"), "utf8"));
    const line = notice(readState(process.env.LIFEOS_ACCOUNTS_FILE), config.oauthAccount?.emailAddress ?? null, Date.now(), config.oauthAccount?.organizationUuid ?? null, paymentLabel(process.env, resolvePoolUrl(process.env)) === "SUBSCRIPTION POOL");
    if (line) console.log(line);
  } catch { /* missing or inconsistent state is silent */ }
}

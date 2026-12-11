/**
 * router-pick.ts — lane and tier levels from the registry, for the LifeOSHooks plugin's ⑂ ROUTER line meter
 * (the bridge's `codex-lanes` reply carries them).
 *
 * The per-turn router pick this file once persisted (MEMORY/STATE/router-pick/) was retired with the routing
 * machinery on 2026-11-10: nothing had written a pick since the front door left (Router ISA F13), so the writer,
 * the reader and their staleness guard went with it. Only the level table remains.
 */
import { CROSS_VENDOR, CURRENT, EFFORT_MODEL, WORK_LADDER } from "../../LIFEOS/TOOLS/models";
import type { RouterLevels } from "./route-label";

/** Lane → level and lane → model id, from the registry. The plugin gets this through `codex-lanes`. Pure over the registry. */
export function routerLevels(): RouterLevels {
  const lanes: Record<string, string> = {};
  const tiers: Record<string, string> = {};
  const models: Record<string, string> = {};
  // A lane on several rungs reports its highest work rung (Opus: high; Sol sits on medium and high since 2026-10-07, so it stays high).
  for (const [level, agents] of Object.entries(WORK_LADDER)) for (const a of agents) { const k = a.toLowerCase(); if (lanes[k] === "high" && (level === "medium" || level === "low")) continue; lanes[k] = level; }
  // First write wins, and EFFORT_MODEL is declared max→low, so a tier serving several rungs
  // (sonnet holds medium and low since 2026-09-28) reports its HIGHEST.
  for (const [level, tier] of Object.entries(EFFORT_MODEL)) { tiers[tier] ??= level; lanes[tier] ??= level; }
  for (const lane of Object.keys(lanes)) {
    const id = (CROSS_VENDOR as Record<string, string>)[lane] ?? (CURRENT as Record<string, string>)[lane];
    if (id) models[lane] = id;
  }
  return { lanes, tiers, models };
}

import { mtime } from "../Cache";
import type { State } from "../State";
import { USE_LANES, type UseLane } from "../../TOOLS/lib/ModelUse";

const KEYS = ["low", "medium", "high", "max", "astra_used", ...USE_LANES] as const;
export type Mix = Record<"low" | "medium" | "high" | "max" | "astra_used" | UseLane, number>;
const ALLOWED = new RegExp(`^mix_(${KEYS.join("|")})=[0-9]+$`);
const DEFAULT_TTL = 20;

export function emptyMix(): Mix {
  return Object.fromEntries(KEYS.map((k) => [k, 0])) as Mix;
}

/**
 * Per-rung and per-lane shares of the session's output tokens. The resolver is imported, not
 * spawned, and runs only when the per-session cache is older than the TTL (default 20 s). Only the numeric
 * allowlist is ever read back from the cache file.
 */
export function readMix(state: State): Mix {
  const mix = emptyMix();
  const session = state.sessionId === "" ? "" : state.session;
  if (!session) return mix;
  const name = `model-mix-${session}.txt`;
  const ttl = /^\d+$/.test(state.env.MODEL_MIX_TTL ?? "") ? Number(state.env.MODEL_MIX_TTL) : DEFAULT_TTL;
  const at = mtime(state.cache.path(name));
  if (state.now - (at > 0 ? at : state.now - 999999) > ttl) {
    try {
      const { computeMix, mixKvText } = require("../../TOOLS/ModelMix.ts") as typeof import("../../TOOLS/ModelMix");
      const lines = mixKvText(computeMix(session)).split("\n").filter(line => ALLOWED.test(line) || EFFORT_LINE.test(line));
      if (lines.length > 0) state.cache.put(name, lines.join("\n") + "\n");
    } catch { /* a failed refresh keeps the previous cache, as the pipeline did */ }
  }
  for (const line of (state.cache.text(name) ?? "").split("\n")) {
    if (ALLOWED.test(line)) mix[line.slice(4, line.indexOf("=")) as keyof Mix] = Number(line.slice(line.indexOf("=") + 1));
  }
  return mix;
}

/** Reasoning effort per Claude rung and per non-Claude lane, as TOOLS/ModelMix.ts writes them on its eff_ lines (R199, R200). */
export const EFFORT_CODES = { low: "L", medium: "ME", high: "H", xhigh: "X", max: "MA" } as const;
export type EffortCode = keyof typeof EFFORT_CODES;
export type RungEffort = Record<"low" | "medium" | "high" | "max" | UseLane, Partial<Record<EffortCode, number>>>;
const EFFORT_KEYS = ["low", "medium", "high", "max", ...USE_LANES] as const;
const LEVEL = "(?:low|medium|high|xhigh|max):[0-9]+";
const EFFORT_LINE = new RegExp(`^eff_(${EFFORT_KEYS.join("|")})=(${LEVEL}(?:,${LEVEL})*)$`);

/** Read after readMix has refreshed the cache; only lines matching the strict level:tokens allowlist are read. */
export function readEffort(state: State): RungEffort {
  const effort = Object.fromEntries(EFFORT_KEYS.map((k) => [k, {}])) as RungEffort;
  const session = state.sessionId === "" ? "" : state.session;
  if (!session) return effort;
  for (const line of (state.cache.text(`model-mix-${session}.txt`) ?? "").split("\n")) {
    const m = EFFORT_LINE.exec(line);
    if (!m) continue;
    for (const part of m[2]!.split(",")) {
      const [level, n] = part.split(":") as [EffortCode, string];
      effort[m[1] as keyof RungEffort][level] = Number(n);
    }
  }
  return effort;
}

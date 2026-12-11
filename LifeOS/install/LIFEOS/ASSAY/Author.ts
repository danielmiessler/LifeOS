/**
 * Author strength: who BUILDS an eval. Part of Assay (LIFEOS/DOCUMENTATION/Assay/AssaySystem.md § Built slow,
 * run fast; Assay ISA F-author, ISC-424..432).
 *
 * An eval is built once and runs many times. Building one (criteria into checks, a rubric and its anchors, adversarial
 * fixtures) runs on the registry's top rung, however long it takes. Running one stays on the lowest tier that can
 * answer and the cheapest judge its calibration earned (JudgeLevel.ts, the calibrated-cheap default), and this file
 * never touches that.
 *
 * One constant, so a lineup change in models.ts moves every builder at once. A leaf: it calls no model and reads no
 * secret, so Proof, Compile and IntentRubric can import it without side effects.
 */
import { CROSS_VENDOR, CURRENT, EFFORT_MODEL, STRONGEST, thinkingModel, type EffortLevel } from "../TOOLS/models";

/** The rung evals are meant to be built on: the registry's top. Builders never write a level of their own; they call `authorLevel()`. */
export const AUTHOR_LEVEL: EffortLevel = "max";

/**
 * The author gets ten minutes so cold startup and deep reasoning fit within the same call. When that call fails,
 * the next rung gets three minutes, so a hung call cannot hold a build for long. Proof's compile keeps its own shorter
 * limit because it can run at a hand-off.
 */
export const AUTHOR_TIMEOUT_MS = 600_000;
export const AUTHOR_FALLBACK_TIMEOUT_MS = 180_000;

/** Pure: the rung a build call asks for, given whether the top model's budget has room. */
export function authorLevelFor(budgetOpen: boolean): EffortLevel { return budgetOpen ? AUTHOR_LEVEL : "high"; }

/**
 * The rung a build call asks for right now. It is the thinking lane (models.ts `thinkingModel()`, PREFERENCES § Routing):
 * the top rung while the top model's budget has room, the next rung down when it has none, so an unattended build can
 * never push the top model past its budget into paid usage. A build on the lower rung is recorded as below the top and
 * rebuilt when the budget reopens (the cache key carries the rung asked). An unreadable budget counts as closed.
 */
export function authorLevel(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): EffortLevel {
  try { return authorLevelFor(thinkingModel(env, now) === EFFORT_MODEL[AUTHOR_LEVEL]); } catch { return authorLevelFor(false); }
}

/**
 * The vendor whose top model writes evals. Builders name it on every call and never inherit the helper lane's vendor:
 * helper inference can route to a different vendor via LIFEOS/USER/CONFIG/inference-vendor.json. Pin the
 * author model so helper routing cannot change who writes an eval. A different vendor supplies the second look.
 */
export const AUTHOR_VENDOR = "anthropic" as const;

/** Which vendor's strongest model reads an eval. Never a vendor that wrote any of it. null when every vendor did. */
export const SECOND_LOOK_ORDER = ["openai", "google", "anthropic"] as const;
export type SecondLookVendor = (typeof SECOND_LOOK_ORDER)[number];
export function secondLookVendor(authorVendors: readonly string[]): SecondLookVendor | null {
  const wrote = new Set(authorVendors.map((v) => (v.startsWith("anthropic") ? "anthropic" : v)));
  return SECOND_LOOK_ORDER.find((v) => !wrote.has(v)) ?? null;
}

/** True when a model id is some trusted vendor's declared strongest model (models.ts STRONGEST): the top rung, whoever serves it. */
export function isTopModel(model: string): boolean {
  const id = model.toLowerCase();
  if (id.includes(EFFORT_MODEL[AUTHOR_LEVEL])) return true;
  const tops = [CURRENT[EFFORT_MODEL[AUTHOR_LEVEL]], CROSS_VENDOR[STRONGEST.openai], CROSS_VENDOR[STRONGEST.google]].filter(Boolean).map((t) => t!.toLowerCase());
  return tops.some((t) => id === t || id.startsWith(`${t}-`));
}

/** What built an eval: the model that actually answered, and whether it sat below the top rung. */
export interface Authorship {
  /** The rung asked for. */
  level: string;
  /** The model that answered, as the vendor reported it; null when the lane reported none. */
  model: string | null;
  /** True when the answer came from a model below the top rung (the max-to-high fallback, or a silent downgrade). */
  below_top: boolean;
}

/** Reads authorship off an inference result. The executed model is the evidence; the requested rung is never trusted alone. */
export function authorship(r: { level?: string; executedModel?: string; modelDowngraded?: boolean }): Authorship {
  const model = r.executedModel ?? null;
  const below = model ? !isTopModel(model) : r.modelDowngraded === true || (r.level !== undefined && r.level !== AUTHOR_LEVEL);
  return { level: r.level ?? AUTHOR_LEVEL, model, below_top: below };
}

/** One line for a proposal or a report: who built these evals, and a plain warning when any call ran below the top rung. */
export function builtBy(authors: Authorship[]): string {
  if (!authors.length) return "";
  const names = [...new Set(authors.map((a) => a.model ?? "a model the lane did not report"))];
  const below = authors.filter((a) => a.below_top);
  if (below.length) {
    const weaker = [...new Set(below.map((a) => a.model ?? "an unreported model"))].join(", ");
    return `Built below the top rung: ${below.length} of ${authors.length} build call${authors.length === 1 ? "" : "s"} answered on ${weaker}, not the top model. Recompile these evals when the top model answers again; do not merge them as final.`;
  }
  return `Built by: ${names.join(", ")} (top rung, level ${AUTHOR_LEVEL}).`;
}

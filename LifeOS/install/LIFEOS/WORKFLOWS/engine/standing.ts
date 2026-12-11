/**
 * Standing approvals: the principal's yes given once, for one workflow and named side effects, until a date.
 *
 * A gated step (outbound or deploy) normally needs a human approval step upstream in every run. A step may
 * instead name a `standing:<name>` authority; it runs without asking only while a grant of that name in
 * USER/CUSTOMIZATIONS/WORKFLOWS/standing-approvals.json is current, names this workflow, and covers every gated
 * effect the step declares. Money is never covered: a charge always waits for a person (Order skill, Safety.md).
 * The validator checks the grant when a definition loads, and the runner checks it again when the step starts,
 * so an expired or withdrawn grant stops the step even inside a run that was already going. Fails closed: a
 * missing, unreadable or malformed file is no grants, and an invalid entry is ignored.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { DefinitionV2, SideEffect, StepV2 } from "./format";
import { definitionsDir } from "./paths.ts";

const LIFEOS_DIR = resolve(import.meta.dir, "..", "..");
export const STANDING_PREFIX = "standing:";
const NAME = /^standing:[a-z0-9][a-z0-9-]{0,63}$/;
const WORKFLOW = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The only effects a standing grant can cover; money is deliberately absent. */
export const STANDING_EFFECTS: readonly SideEffect[] = ["outbound", "deploy"];
const GATED: readonly SideEffect[] = ["outbound", "money", "deploy"];
const MAX_DAYS = 366;

export interface StandingGrant {
  name: string;
  workflows: string[];
  effects: SideEffect[];
  granted_by: "principal";
  granted: string;
  expires: string;
  /** The principal's own words when he gave it. */
  quote: string;
  note?: string;
}

/** The one grants file. No environment override: a process that could set one could name its own grants. */
export function standingPath(): string {
  return join(LIFEOS_DIR, "USER", "CUSTOMIZATIONS", "WORKFLOWS", "standing-approvals.json");
}

/** A real calendar day written YYYY-MM-DD (rejects 2027-02-30 and 9999-13-01). */
export function isDay(s: unknown): s is string {
  if (typeof s !== "string" || !DAY.test(s)) return false;
  const t = Date.parse(s + "T00:00:00Z");
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

export const isStanding = (name: string): boolean => name.startsWith(STANDING_PREFIX);
const today = (): string => new Date().toISOString().slice(0, 10);
const days = (a: string, b: string): number => (Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86_400_000;

/** The grants in a parsed file that are well formed and current on `day`. Pure. */
export function validStanding(raw: unknown, day: string = today()): StandingGrant[] {
  const list = (raw as { grants?: unknown })?.grants;
  if (!Array.isArray(list)) return [];
  const out: StandingGrant[] = [];
  const seen = new Set<string>();
  // A name written twice is ambiguous, so neither record counts.
  const counts = new Map<string, number>();
  for (const g of list as Record<string, unknown>[]) if (g && typeof g === "object" && typeof g.name === "string") counts.set(g.name, (counts.get(g.name) ?? 0) + 1);
  for (const g of list as Record<string, unknown>[]) {
    if (!g || typeof g !== "object") continue;
    const { name, workflows, effects, granted_by, granted, expires, quote } = g;
    if (typeof name !== "string" || !NAME.test(name) || seen.has(name) || counts.get(name) !== 1) continue;
    if (!Array.isArray(workflows) || !workflows.length || !workflows.every(w => typeof w === "string" && WORKFLOW.test(w))) continue;
    if (!Array.isArray(effects) || !effects.length || !effects.every(e => STANDING_EFFECTS.includes(e as SideEffect))) continue;
    if (granted_by !== "principal" || typeof quote !== "string" || !quote.trim()) continue;
    if (!isDay(granted) || !isDay(expires) || !isDay(day)) continue;
    if (granted > day || expires <= day || days(granted, expires) > MAX_DAYS || days(granted, expires) <= 0) continue;
    seen.add(name);
    out.push({ name, workflows: workflows as string[], effects: effects as SideEffect[], granted_by, granted, expires, quote, ...(typeof g.note === "string" ? { note: g.note } : {}) });
  }
  return out;
}

/** The current grants on this machine; none when the file is missing or unreadable. */
export function loadStanding(path: string = standingPath(), day: string = today()): StandingGrant[] {
  if (!existsSync(path)) return [];
  try { return validStanding(JSON.parse(readFileSync(path, "utf8")), day); } catch { return []; }
}

const real = (p: string): string | null => {
  try { return realpathSync(p); } catch {
    try { return join(realpathSync(dirname(p)), p.slice(dirname(p).length + 1)); } catch { return null; }
  }
};

/** True when a definition file sits in the principal's definitions home (symlinks resolved). */
export function inDefinitionsHome(defPath: string | undefined, home: string = definitionsDir()): boolean {
  if (!defPath) return false;
  const h = real(home);
  const p = real(resolve(defPath));
  return h !== null && p !== null && dirname(p) === h && p.startsWith(h + sep);
}

/** The grants a definition at this path may use: the current grants when it lives in the definitions home, else none. */
export function standingFor(defPath: string | undefined): StandingGrant[] {
  return inDefinitionsHome(defPath) ? loadStanding() : [];
}

/**
 * Why a step's standing authorities do not cover it, or null when they do: every name it carries is a standing
 * name with a current grant for this workflow, the step declares no money effect, and the grants together cover
 * every gated effect it declares. Pure.
 */
export function standingGap(def: Pick<DefinitionV2, "name">, step: Pick<StepV2, "id" | "side_effects" | "authority">, grants: readonly StandingGrant[]): string | null {
  const names = step.authority ?? [];
  if (!names.length || !names.every(isStanding)) return `Step "${step.id}" names no standing authority.`;
  if (step.side_effects.includes("money")) return `Step "${step.id}" declares money; a standing approval never covers a charge.`;
  const covered = new Set<SideEffect>();
  for (const name of names) {
    const g = grants.find(x => x.name === name);
    if (!g) return `Step "${step.id}" names ${name}, which has no current grant on this machine (missing, expired or malformed).`;
    if (!g.workflows.includes(def.name)) return `Grant ${name} does not name workflow ${def.name}.`;
    for (const e of g.effects) covered.add(e);
  }
  const missing = step.side_effects.filter(e => GATED.includes(e) && !covered.has(e));
  return missing.length ? `Step "${step.id}" declares ${missing.join(", ")}, which its standing grants do not cover.` : null;
}

/** One line for the run record naming the grant a step ran on. */
export function standingNote(stepId: string, names: readonly string[], grants: readonly StandingGrant[]): string {
  const parts = names.map(n => { const g = grants.find(x => x.name === n); return g ? `${n} (granted ${g.granted}, expires ${g.expires}: "${g.quote}")` : n; });
  return `Step "${stepId}" ran on standing approval ${parts.join(", ")}, without asking.`;
}

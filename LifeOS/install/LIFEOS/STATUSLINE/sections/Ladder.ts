import { RESET, T } from "../Ansi";
import { icon } from "../Glyphs";
import { readText } from "../Cache";
import { modelLabels, type ModelLabels } from "../producers/ModelLabels";
import { EFFORT_CODES, readEffort, readMix, type EffortCode, type Mix, type RungEffort } from "../producers/ModelMix";
import type { State } from "../State";
import { cellWidth, fit } from "../Width";
import { shrinkToFit } from "../../TOOLS/StatusLineAbbrev";
import { LANE_ROSTER, liveLanes, type UseLane } from "../../TOOLS/lib/ModelUse";
import { CROSS_VENDOR } from "../../TOOLS/models";
import { installedLocal } from "../producers/LocalHosts";

type ClaudeRung = "low" | "medium" | "high" | "max";
type Rung = ClaudeRung | UseLane;

const MODELS_LABEL = T.muted;
const esc = (r: number, g: number, b: number, dim = false): string => `\x1b[${dim ? "2;" : ""}38;2;${r};${g};${b}m`;
/** USED is the plain hue, dim the muted tint. Claude rungs wear Anthropic's palette (Router ISA R450): Haiku manilla, Sonnet kraft, Opus clay, Fable rust. */
const CLAUDE_COLORS: Record<ClaudeRung, [string, string]> = {
  low: [esc(235, 219, 188), esc(165, 155, 135, true)],
  medium: [esc(212, 162, 127), esc(160, 130, 110, true)],
  high: [esc(217, 119, 87), esc(165, 110, 90, true)],
  max: [esc(189, 83, 52), esc(150, 90, 70, true)],
};
const RUNG_COLORS = { ...CLAUDE_COLORS, ...Object.fromEntries(LANE_ROSTER.map((r) => [r.lane, [esc(...r.rgb), esc(...r.dim, true)]])) } as Record<Rung, [string, string]>;
/** Draw slots of the Claude rungs among the roster lanes (lib/ModelUse.ts LANE_ROSTER). */
const CLAUDE_SLOTS: Record<ClaudeRung, number> = { low: 40, medium: 50, high: 80, max: 100 };

/** Rung scores as the daily ladder-rank workflow writes them to MEMORY/STATE/ladder-rank.json. */
type RankScores = Record<string, { index: number }>;

/**
 * Sort key per rung, dumbest to smartest left to right: any rung the daily ladder-rank workflow could not score first,
 * by slot, then by the Artificial Analysis index it wrote (lowest first), then any roster lane marked `drawLast` as the
 * smartest. A lane the principal placed (`rankAfter`) sits just right of its anchor rung. No file, or an unreadable one, leaves
 * the fixed slot order.
 */
const DRAW_LAST: ReadonlySet<string> = new Set(LANE_ROSTER.filter((r) => "drawLast" in r && r.drawLast).map((r) => r.lane));
/** The principal's placements: a lane drawn just right of another rung, whatever either one scores (ModelUse LANE_ROSTER). */
const RANK_AFTER: ReadonlyMap<string, string> = new Map(LANE_ROSTER.flatMap((r) => ("rankAfter" in r && r.rankAfter ? [[r.lane, r.rankAfter] as [string, string]] : [])));
const SLOT_OF: ReadonlyMap<string, number> = new Map<string, number>([...Object.entries(CLAUDE_SLOTS), ...LANE_ROSTER.map((r) => [r.lane, r.slot] as [string, number])]);
export function rankKey(rung: string, slot: number, scores: RankScores, depth = 0): number {
  if (DRAW_LAST.has(rung)) return Number.MAX_SAFE_INTEGER;
  const after = RANK_AFTER.get(rung);
  if (after && depth < 4) return rankKey(after, SLOT_OF.get(after) ?? slot, scores, depth + 1) + 0.01 * (depth + 1);
  const s = scores[rung];
  return s ? s.index : -1000 + slot;
}

function rankScores(root: string): RankScores {
  try { return (JSON.parse(readText(`${root}/MEMORY/STATE/ladder-rank.json`) ?? "{}") as { scores?: RankScores }).scores ?? {}; }
  catch { return {}; }
}

/** Carrier rung from the harness model name; an unknown carrier has no rung. */
export function carrierRung(model: string): "low" | "medium" | "max" | "high" | "" {
  if (/[Hh]aiku/.test(model)) return "low";
  if (/[Ss]onnet/.test(model)) return "medium";
  if (/[Ff]able/.test(model)) return "max";
  if (/[Oo]pus/.test(model)) return "high";
  return "";
}

export interface LadderModel {
  labels: ModelLabels;
  /** Mix after duplicate-rung share folding; the context bar reads the same numbers. */
  mix: Mix;
  draw: { low: boolean; med: boolean };
  used: Record<Rung, boolean>;
  /** Output tokens per effort level for each Claude rung (folded the same way as mix) and each non-Claude lane. */
  effort: RungEffort;
}

const BOLD = "\x1b[1m";
const UNBOLD = "\x1b[22m";

/**
 * The effort tag after a model's share: `(H)` for one level; for several, every level most-used first with the first
 * in bold, `(H/ME)`. Empty when the harness recorded no effort for that model.
 */
export function effortTag(levels: Partial<Record<EffortCode, number>> | undefined): string {
  const order = Object.entries(levels ?? {}).filter(([, n]) => (n ?? 0) > 0).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).map(([l]) => EFFORT_CODES[l as EffortCode]);
  if (!order.length) return "";
  if (order.length === 1) return ` (${order[0]})`;
  return ` (${BOLD}${order[0]}${UNBOLD}/${order.slice(1).join("/")})`;
}

function mergeEffort(into: Partial<Record<EffortCode, number>>, from: Partial<Record<EffortCode, number>>): void {
  for (const [l, n] of Object.entries(from)) into[l as EffortCode] = (into[l as EffortCode] ?? 0) + (n ?? 0);
}

const memo = new WeakMap<State, LadderModel>();

/** Labels, folded mix and used-flags, computed once per render. */
export function ladderModel(state: State): LadderModel {
  const hit = memo.get(state);
  if (hit) return hit;
  const labels = modelLabels(state);
  const mix = readMix(state);
  const effort = readEffort(state);
  const lowLabel = "HAIKU";
  const used = Object.fromEntries(Object.keys(RUNG_COLORS).map((r) => [r, false])) as Record<Rung, boolean>;
  const carrier = carrierRung(state.model);
  if (carrier) used[carrier] = true;
  // One label per model: a level whose label repeats a higher level's is not drawn and its share moves up.
  const draw = { low: true, med: true };
  if (lowLabel === labels.high || lowLabel === labels.med || lowLabel === labels.max) {
    draw.low = false;
    const to = lowLabel === labels.med ? "medium" : lowLabel === labels.high ? "high" : "max";
    mix[to] += mix.low;
    mergeEffort(effort[to], effort.low);
    mix.low = 0;
    effort.low = {};
  }
  if (labels.med === labels.high || labels.med === labels.max) {
    draw.med = false;
    const to = labels.med === labels.high ? "high" : "max";
    mix[to] += mix.medium;
    mergeEffort(effort[to], effort.medium);
    mix.medium = 0;
    effort.medium = {};
  }
  if (mix.low > 0) used.low = true;
  if (mix.medium > 0) used.medium = true;
  if (mix.high > 0) used.high = true;
  if (mix.max > 0) used.max = true;
  if (labels.sol) { if (mix.astra > 0) used.astra = true; }
  else if (mix.astra > 0 || mix.astra_used === 1) used.astra = true;
  for (const { lane } of LANE_ROSTER) if (lane !== "astra" && mix[lane] > 0) used[lane] = true;
  const model = { labels, mix, draw, used, effort };
  memo.set(state, model);
  return model;
}

/**
 * Every model, lit with its share of output tokens once this session uses it (direct calls and agents alike; the
 * model-use log feeds the lanes no transcript records), dim until then. The ladder shows every model, used
 * or not, with each used model's share.
 */
export function renderLadder(state: State): string {
  const { labels, mix, draw, used, effort } = ladderModel(state);
  const token = (rung: Rung, name: string): string => {
    const share = mix[rung];
    const tag = share > 0 ? effortTag(effort[rung]) : "";
    return `${RUNG_COLORS[rung][used[rung] ? 0 : 1]}${name}${RESET}${share > 0 ? `${RUNG_COLORS[rung][0]} ${share}%${tag}${RESET}` : ""}`;
  };
  // One loop over the Claude rungs and the roster lanes, in rank order (rankKey). A lane with no models.ts id left is not drawn unless
  // this session still used it, so a retired model leaves the ladder by itself. A local lane is live while an up host in a fresh
  // local-host reading has its model installed (Router ISA R185), whatever models.ts says.
  const live = liveLanes(Object.values(CROSS_VENDOR));
  const local = liveLanes([...installedLocal(state.cache)]);
  const isLive = (r: (typeof LANE_ROSTER)[number]): boolean => ("local" in r && r.local ? local.has(r.lane) : live.has(r.lane));
  const claude: { rung: Rung; slot: number; label: string }[] = [
    { rung: "low", slot: CLAUDE_SLOTS.low, label: draw.low ? "HAIKU" : "" },
    { rung: "medium", slot: CLAUDE_SLOTS.medium, label: draw.med ? labels.med : "" },
    { rung: "high", slot: CLAUDE_SLOTS.high, label: labels.high },
    { rung: "max", slot: CLAUDE_SLOTS.max, label: labels.max },
  ];
  const lanes = LANE_ROSTER.filter((r) => isLive(r) || used[r.lane]).map((r) => ({
    rung: r.lane as Rung, slot: r.slot, label: r.lane === "astra" ? labels.astra : r.lane === "sol" ? labels.sol || r.label : r.label,
  }));
  const scores = rankScores(state.root);
  const drawn = [...claude, ...lanes].filter((l) => l.label).sort((a, b) => rankKey(a.rung, a.slot, scores) - rankKey(b.rung, b.slot, scores));
  if (!drawn.length) return "";
  // Full names when they fit; then the longest names shorten first, vowels before consonants (StatusLineAbbrev), so short
  // names like SOL stay whole; below three letters a name is unreadable, so a phone-width pane wraps instead.
  const ladder = (names: string[]): string => drawn.map(({ rung }, i) => token(rung, names[i]!)).join(" ");
  const full = drawn.map((d) => d.label);
  const room = state.geometry.content - cellWidth(ladder(full.map(() => "")));
  const tag = `${icon("models")}${MODELS_LABEL}${state.geometry.density === 3 ? "MODELS:" : "MODELS"}${RESET} `;
  // Narrower still, the models this session has not used drop out (they carry no share), then the used ones shorten.
  const lit = drawn.filter(({ rung }) => used[rung]);
  const litLadder = (names: string[]): string => lit.map(({ rung }, i) => token(rung, names[i]!)).join(" ");
  const litFull = lit.map((d) => d.label);
  const litRoom = state.geometry.content - cellWidth(litLadder(litFull.map(() => "")));
  const narrow = lit.length ? [litLadder(litFull), litLadder(shrinkToFit(litFull, litRoom, 3))] : [];
  // Models flow onto rows, breaking only between models.
  const flow = (pool: typeof drawn, names: string[], lead = ""): string[] => {
    const rows: string[] = [];
    let row = lead;
    pool.forEach(({ rung }, i) => {
      const t = token(rung, names[i]!);
      if (row && row !== lead && cellWidth(row + " " + t) > state.geometry.content) { rows.push(row); row = t; } else row = row === lead ? row + t : row + " " + t;
    });
    return [...rows, row];
  };
  const one = [tag + ladder(full), ladder(full)].find((r) => cellWidth(r) <= state.geometry.content);
  if (one) return one + "\n";
  // The effort tags made the row long; a second row of full names beats shortened ones. Past two rows, names shorten as before.
  for (const lead of [tag, ""]) {
    const two = flow(drawn, full, lead);
    if (two.length <= 2 && two.every((r) => cellWidth(r) <= state.geometry.content)) return two.join("\n") + "\n";
  }
  const best = fit(state.geometry.content, ladder(shrinkToFit(full, room, 3)), ...narrow);
  if (cellWidth(best) <= state.geometry.content) return best + "\n";
  // Nothing fits on one row: the shortest names flow onto as many rows as they need.
  const pool = lit.length ? lit : drawn;
  return flow(pool, shrinkToFit(pool.map((d) => d.label), 0, 3)).join("\n") + "\n";
}

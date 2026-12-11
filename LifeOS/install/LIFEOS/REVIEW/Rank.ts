/**
 * Rank — the Review queue ordered by impact, refreshed every hour (Review ISA F16).
 *
 * Every recommended Upgrades record except standing directives goes to one model call, which returns the
 * thirty with the highest impact, each with one plain reason. The result lives in REVIEW/rank.json; the
 * /review queue lists those thirty first, in order. An hour whose set of records is unchanged reuses the
 * stored rank until it is a day old, so a quiet hour costs nothing.
 * Read-only on the Upgrades store: ranking never changes a record (ISC-116).
 *
 * @version 1.0.0.0
 */
import { createHash } from "node:crypto";
import { readJson, reviewPath, writeJson } from "./Store";
import { NOT_A_QUESTION, type UpgradeLike } from "./Weekly";

export const RANK_TOP = 30;
export const RANK_REFRESH_MS = 24 * 3_600_000;
const CLAIM_MAX = 160;
const WHY_MAX = 200;

export interface RankEntry { id: string; why: string }
export interface RankFile { ts: string; fingerprint: string; considered: number; ranked: RankEntry[] }
export interface RankDeps {
  now: () => Date;
  upgrades: () => UpgradeLike[];
  infer: (system: string, user: string) => Promise<{ success: boolean; parsed?: unknown; error?: string }>;
}

export const rankPath = (): string => reviewPath("rank.json");
export const readRank = (): RankFile | null => readJson<RankFile | null>(rankPath(), null);

/** The records a rank considers: every recommended one, standing directives left out (they are orders, not proposals). */
export const rankable = (ups: UpgradeLike[]): UpgradeLike[] => ups.filter((u) => u.status === "recommended" && !NOT_A_QUESTION.has(u.source));

export const fingerprint = (items: Pick<UpgradeLike, "id">[]): string =>
  createHash("sha256").update(items.map((u) => u.id).sort().join("\n")).digest("hex").slice(0, 16);

/** A model call is owed when nothing is stored, the set changed, or the stored rank is a day old (ISC-112). */
export const needsRank = (prev: RankFile | null, fp: string, now: Date): boolean =>
  !prev || prev.fingerprint !== fp || now.getTime() - Date.parse(prev.ts) >= RANK_REFRESH_MS;

export function buildRankPrompt(items: UpgradeLike[], now: Date): { system: string; user: string } {
  const system = [
    "You rank the improvement queue of LifeOS, a personal AI system that runs its owner's work and life.",
    `Pick the ${RANK_TOP} records whose landing would have the highest impact: on how well the system works for its owner, on his goals and his business, and on removing failures that keep recurring. Weigh the size of the effect against the effort; a small fix that removes a daily annoyance can outrank a large idea.`,
    "Skip records that duplicate a higher-ranked one, that are vague, or that are already obsolete.",
    "Each reason is one plain sentence naming the effect, under 30 words.",
    `Return JSON only: {"ranked":[{"n":<record number>,"why":"<reason>"}]}, highest impact first, at most ${RANK_TOP}.`,
  ].join("\n\n");
  const day = 86_400_000;
  const user = [
    `Today: ${now.toISOString().slice(0, 10)}`,
    "Records (number · source · age in days · confidence · evidence count · claim):",
    ...items.map((u, i) => `${i + 1} · ${u.source} · ${Math.max(0, Math.round((now.getTime() - Date.parse(u.created)) / day))}d · ${Math.round((u.confidence ?? 0.5) * 100)}% · ${(u.evidence ?? []).length} · ${u.claim.replace(/\s+/g, " ").slice(0, CLAIM_MAX)}`),
  ].join("\n");
  return { system, user };
}

/** The model's answer, kept only where it names a record of this set once, with a reason (ISC-113). */
export function parseRank(parsed: unknown, items: UpgradeLike[]): RankEntry[] {
  const raw = (parsed as { ranked?: unknown } | undefined)?.ranked;
  if (!Array.isArray(raw)) return [];
  const out: RankEntry[] = [], seen = new Set<string>();
  for (const r of raw as Array<{ n?: unknown; why?: unknown }>) {
    const n = typeof r?.n === "number" ? r.n : typeof r?.n === "string" ? Number(r.n) : NaN;
    const why = typeof r?.why === "string" ? r.why.replace(/\s+/g, " ").trim() : "";
    const item = Number.isInteger(n) && n >= 1 && n <= items.length ? items[n - 1] : undefined;
    if (!item || !why || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ id: item.id, why: why.length > WHY_MAX ? `${why.slice(0, WHY_MAX)}…` : why });
    if (out.length >= RANK_TOP) break;
  }
  return out;
}

export interface RankResult { considered: number; model_calls: number; skipped: boolean; ranked: RankEntry[]; error: string | null }

export async function rankQueue(deps: RankDeps, opts: { dryRun?: boolean; force?: boolean } = {}): Promise<RankResult> {
  const now = deps.now();
  const items = rankable(deps.upgrades()).sort((a, b) => a.created.localeCompare(b.created));
  if (!items.length) return { considered: 0, model_calls: 0, skipped: true, ranked: [], error: null };
  const fp = fingerprint(items);
  const prev = readRank();
  if (!opts.force && !needsRank(prev, fp, now)) return { considered: items.length, model_calls: 0, skipped: true, ranked: prev?.ranked ?? [], error: null };
  if (opts.dryRun) return { considered: items.length, model_calls: 0, skipped: false, ranked: [], error: null };
  const { system, user } = buildRankPrompt(items, now);
  const res = await deps.infer(system, user);
  if (!res.success) return { considered: items.length, model_calls: 1, skipped: false, ranked: [], error: res.error ?? "inference failed" };
  const ranked = parseRank(res.parsed, items);
  // An empty answer keeps the last good rank rather than blanking the queue's order.
  if (!ranked.length) return { considered: items.length, model_calls: 1, skipped: false, ranked: [], error: "the answer named no record of this set" };
  writeJson(rankPath(), { ts: now.toISOString(), fingerprint: fp, considered: items.length, ranked } satisfies RankFile);
  return { considered: items.length, model_calls: 1, skipped: false, ranked, error: null };
}

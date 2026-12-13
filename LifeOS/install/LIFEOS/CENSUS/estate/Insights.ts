/**
 * Atlas insights cache — the deterministic graph metrics plus the model-written narrative over them, kept in one
 * file that the atlas workflow writes and the Pulse /api/atlas/insights GET only reads (Atlas C18, C19; Pulse ISA
 * F9 ISC-56).
 *
 *   bun LIFEOS/CENSUS/estate/Estate.ts insights --refresh [--force]
 *
 * A refresh always rewrites the metrics; it calls the model only when the metrics hash differs from the hash the
 * cached narrative was written for, or on --force. Before 2026-10-28 the Pulse GET spawned `atlas insights` on
 * every 8-second poll and started a high-level model call whenever the hash moved.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteText } from "../../PULSE/lib/atomic-write";
import { invariant } from "../../TOOLS/Invariant";
import type { InferenceResult } from "../../TOOLS/Inference";
import { getLifeosDir } from "../../TOOLS/Paths";

export function insightsCachePath(): string {
  return process.env.ATLAS_INSIGHTS_CACHE || join(getLifeosDir(), "MEMORY", "STATE", "atlas-insights.json");
}

export type Metrics = Record<string, unknown>;

export interface InsightsCache {
  /** Hash of the metrics the narrative was written for; "" when no narrative has been written yet. */
  hash: string;
  narrative: string;
  generated_at: string;
  /** The newest metrics and when they were read; older cache entries can omit it. */
  metrics?: Metrics;
  metrics_hash?: string;
  metrics_at?: string;
}

export function metricHash(m: Metrics): string {
  return createHash("sha256").update(JSON.stringify(m)).digest("hex").slice(0, 16);
}

export function readInsightsCache(path = insightsCachePath()): InsightsCache | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<InsightsCache>;
    if (typeof raw.hash !== "string" || typeof raw.narrative !== "string" || typeof raw.generated_at !== "string") return null;
    return raw as InsightsCache;
  } catch {
    return null;
  }
}

export const SYSTEM_PROMPT = `You are writing the Insights panel for Atlas, the LifeOS asset graph — the graph of everything the principal's system owns (Cloudflare workers, domains, DNS, repos, projects, data stores, security-scanner targets, services, devices). You are given the current deterministic structural metrics as JSON.

Write a sharp, specific analysis in plain Paul-Graham-plain language across EXACTLY these three sections:

## Running the system
Describe operational shape from the metrics. worker_wiring shows how workers are actually invoked — served (custom domain / workers.dev / route), cron, or service-binding target; most workers serve traffic one of these ways. unwired_workers is the count with NO invocation path at all — that is the only "dead deploy" signal, and it is usually small. Report worker_wiring honestly; do NOT call a worker unused just because it lacks a custom domain. Mention data-store counts as capacity, not waste.

## Security
What the graph reveals about coverage: auth_curation_gaps domains are served but have no curated auth-boundary target — distinguish general hygiene scans from curated auth checks and explain which apps need an auth boundary. Give the ratio of curated targets to total domains. Flag concentration risk only if a metric supports it.

## How things interconnect
What the edge structure shows: which zones carry the most blast radius (blast_zones — deleting them orphans the most owned records), and where convergence/single-points-of-failure sit (e.g. RUNS_ON onto one machine, CALLS fan-in). Name the top zones and their owned counts.

Reading the numbers: stale counts assets unseen for two days or more and still worth a look; expired counts assets unseen for two weeks, kept only as history, so they are never work to do and never added to stale. ungoverned counts untrusted surfaces with no control of any kind; persistent_ungoverned lists persistent untrusted surfaces with no BLOCKING control, which may still carry advisory ones (advisory_only counts those), so the two do not contradict each other. An empty blast_zones means no DNS zone on Cloudflare owns records here; say that plainly, never that the metric is not populating.

Rules: 200-320 words. Every sentence tied to a number in the data. CRITICAL: never state a worker/asset is "unused", "dead", "orphaned", or "burning money" unless unwired_workers or a stale count backs it — absence of one edge type is not absence of use. No marketing register, no dramatization, no filler. Output ONLY markdown — no preamble, no closing notes.`;

export type Narrate = (metricsJson: string) => Promise<string | null>;

/**
 * The in-process model call: prompts in the request body, never on an argv (the Pulse ISC-49 contract). Inference
 * is imported here, lazily, so the Pulse module that reads this file for its GET never loads the model client.
 */
export const narrate: Narrate = async (metricsJson) => {
  let result: InferenceResult;
  try {
    const { inference } = await import("../../TOOLS/Inference");
    result = await inference({ level: "high", systemPrompt: SYSTEM_PROMPT, userPrompt: metricsJson, timeout: 120_000 });
  } catch (err) {
    console.error(`[atlas insights] inference threw: ${String((err as Error)?.message ?? err).slice(0, 300)}`);
    return null;
  }
  const out = result.output ?? "";
  if (!result.success || !out.trim()) {
    console.error(`[atlas insights] inference failed: ${(result.error ?? "empty output").slice(0, 300)}`);
    return null;
  }
  // Strip trailing meta-commentary paragraphs the model sometimes appends.
  const paras = out.trim().split(/\n{2,}/);
  while (paras.length > 1 && /^[*_(\s]*Note[:\s]/i.test(paras[paras.length - 1])) paras.pop();
  return paras.join("\n\n").trim();
};

export interface RefreshResult {
  ok: boolean;
  metrics_hash: string;
  /** True when this refresh wrote a new narrative. */
  regenerated: boolean;
  /** True when the narrative on disk describes the current metrics. */
  current: boolean;
  error?: string;
}

/**
 * Writes the newest metrics into the cache, and a new narrative only when the metrics moved (or `force`).
 * A failed model call keeps the previous narrative and reports ok: false, so the workflow run fails loudly
 * instead of the page quietly showing an old narrative as current.
 */
export async function refreshInsights(
  metrics: Metrics,
  opts: { force?: boolean; path?: string; narrate?: Narrate; now?: () => Date } = {},
): Promise<RefreshResult> {
  const path = opts.path ?? insightsCachePath();
  const now = opts.now ?? (() => new Date());
  invariant(metrics !== null && typeof metrics === "object" && !Array.isArray(metrics), "atlas insights metrics are a JSON object");
  const hash = metricHash(metrics);
  const prior = readInsightsCache(path);
  const needsNarrative = opts.force === true || !prior || !prior.narrative || prior.hash !== hash;
  const base: InsightsCache = prior
    ? { hash: prior.hash, narrative: prior.narrative, generated_at: prior.generated_at }
    : { hash: "", narrative: "", generated_at: "" };
  let error: string | undefined;
  if (needsNarrative) {
    const md = await (opts.narrate ?? narrate)(JSON.stringify(metrics));
    if (md) Object.assign(base, { hash, narrative: md, generated_at: now().toISOString() });
    else error = "the narrative model call failed; the previous narrative stays on disk, marked stale";
  }
  const written: InsightsCache = { ...base, metrics, metrics_hash: hash, metrics_at: now().toISOString() };
  invariant(written.metrics_hash === metricHash(written.metrics!), "the cached metrics hash matches the cached metrics");
  invariant(written.narrative === "" || /^[0-9a-f]{16}$/.test(written.hash), "a cached narrative names the metrics hash it describes");
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteText(path, JSON.stringify(written, null, 2));
  return { ok: !error, metrics_hash: hash, regenerated: needsNarrative && !error, current: written.hash === hash, ...(error ? { error } : {}) };
}

/** What the Pulse GET returns: the cache as stored, with ages and staleness computed at read time. No model, no spawn. */
export function insightsPayload(cache: InsightsCache | null, nowMs: number): Record<string, unknown> {
  if (!cache || !cache.metrics) {
    return { available: false, error: "no insights yet — the atlas workflow writes them on its next run (every 15 minutes)" };
  }
  const age = (iso: string | undefined): number | null => {
    const t = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? Math.max(0, nowMs - t) : null;
  };
  return {
    available: true,
    metrics: cache.metrics,
    metrics_at: cache.metrics_at ?? null,
    metrics_age_ms: age(cache.metrics_at),
    narrative: cache.narrative || null,
    narrative_generated_at: cache.generated_at || null,
    narrative_age_ms: age(cache.generated_at || undefined),
    stale: !cache.narrative || cache.hash !== cache.metrics_hash,
  };
}

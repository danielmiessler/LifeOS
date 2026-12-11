/**
 * Registry.ts — the leaf of the Glance system: the caller-registry shapes, where the registry lives, a raw read of it,
 * and the two pure readers of a caller row (thresholdRows, enforcedQuestions).
 *
 * It imports nothing from Assay.ts or the label store, so both can import it. That is what broke the
 * Assay.ts <-> LabelStore.ts cycle (ISA 20261010-evals-in-the-isa ISC-32): the label store reads registry floors here,
 * and Assay.ts loadRegistry() adds the full validateCallers pass (which asks the label store whether enforce is earned)
 * on top of readRegistry(). Runtime code and writers go through Assay.ts loadRegistry(), never readRegistry() alone.
 */

import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invariant } from "../TOOLS/Invariant";
import { CROSS_VENDOR } from "../TOOLS/models";
import { lifeosPath } from "../TOOLS/Paths";

// Narrow re-exports for files outside Assay that need an engine limit or the secret-value check without importing the engine
// file (Glance.test.ts holds that boundary). They are not answer paths. Assay.ts's export list is pinned by RuntimeSplit.test.ts,
// so they live on this leaf instead.
export { DEFAULT_TIMEOUT_MS, carriesSecretValue } from "./Engine";

export type CallerMode = "shadow" | "enforce";
export type GroundTruth = { source: string; join_key: string; ledger?: "jev-signal-comparisons.jsonl" | "jev-stop.jsonl" | "jev-guard.jsonl" | "jev-guard-calibration.jsonl" | "done-check-outcomes.jsonl" };
/**
 * `model` is the engine the cut was measured on, as the ledger's `model_versioned` names it ("clef-omni"); `fingerprint` is the
 * engine canary's fingerprint the cut was measured under (Fingerprint.ts), stamped by the tool that re-cuts the row. Promotion
 * requires both to describe the engine answering now (promotionRefusal), and a change of weights under the same model id
 * reverts an enforce row through checkModelDrift.
 */
export type CallerThreshold = { value: number; calibrated: string | null; model: string | null; samples: number; agreement: number | null; balanced_accuracy?: number | null; mode?: CallerMode; min_positives?: number; min_labels?: number; fingerprint?: string };
/**
 * `basis` says what a product caller's enforce rests on (ISA ISC-407): the principal's labels, his dated waiver, or his standing
 * decision (ISC-407.1). Under a waiver or a standing decision a product row's `agreement` is null, because no measured agreement
 * backs it. Judgment-layer rows carry no basis.
 */
export type EnforceEvidence = { agreement: number | null; date: string; model: string; positives?: number; fingerprint?: string; basis?: EnforceBasis };
export type EnforceBasis = "principal-labels" | "waiver" | "principal-standing";
/**
 * `judgment` (the default when absent): a judgment-layer caller, whose questions Assay asks its engine and decide() acts on.
 * `product`: a product's own in-pipeline classifier (a news feed's admission pass, say). It makes its own model call in the product's
 * lane, often in a cloud Worker that cannot reach Assay, and Assay only evaluates it: a shadow suite, replays, a caller report.
 * Assay never asks the engine for it and decide() never acts for it (AssaySystem.md § One eval system, "Product models are
 * evaluated, not routed").
 */
export type CallerKind = "judgment" | "product";
/**
 * What a product caller runs. `model` is the model it calls, as a models.ts alias or tier name; its labels must name the same
 * engine to count toward earning. `call_sites` are the files that make that call, relative to the LifeOS checkout root: that is
 * how OneEvalSystem.test.ts knows a product's own model call is registered rather than a judge outside Assay. `score_range` is
 * the scale its scores and threshold rows use (Surface merit runs 0 to 4); [0, 1] when absent.
 */
export type ProductModel = { model: string; call_sites: string[]; score_range?: [number, number]; owner?: string };
export type CallerConfig = {
  kind?: CallerKind;
  product?: ProductModel;
  mode: CallerMode;
  ground_truth: Record<string, GroundTruth | null>;
  ground_truth_note?: string;
  corrective: Record<string, boolean>;
  fail: "open" | "closed";
  budget: { calls_per_day: number; tokens_per_day: number };
  /**
   * Shadow callers only: the share of calls (0 < rate <= 1) that reach the engine, picked by a deterministic hash of the
   * caller and the state (sampleUnit), so the day's budget is spread over the whole day rather than spent on its first
   * N calls. Absent means every call is asked, the budget alone caps the day. Ignored while any question enforces.
   */
  sample_rate?: number;
  /**
   * The judgment model this caller asks, when measurement showed another model serves it better than the default
   * engine. A model id from models.ts CROSS_VENDOR; absent means CROSS_VENDOR.assayEngine.
   */
  judge_model?: string;
  thresholds: Record<string, CallerThreshold>;
  enforce_evidence: EnforceEvidence | null;
  enforce_bar?: number;
  error_floor?: number;
  correlation_min_samples?: number;
  reverted?: { reason: string; from: string; to: string; date: string };
  /** The principal's waiver: an enforce row acts before its labels earn it, only until `expires`. */
  waiver?: Waiver;
  /** Product rows only: the principal's standing decision that the product enforces with no end date (ISC-407.1). */
  standing?: Standing;
};
/**
 * A waiver is in force from `date` until `expires`, at most 31 days; outside that window the row acts only if its labels have
 * earned it (decide()).
 */
export type Waiver = { by: "principal"; date: string; expires: string; reason: string };
export const MAX_WAIVER_DAYS = 31;
/**
 * A standing decision is the principal's own word that a product's gate enforces with no end date, before or without labels
 * earning it. It names his words,
 * the date he said them and the criterion that holds the decision in the product's own ISA. It is a basis for a product row
 * only: Assay never acts for a product, so it changes what the registry says, never what Assay does. A judgment caller can
 * never carry one; its enforce is earned by labels or held by a waiver of at most 31 days.
 */
export type Standing = { by: "principal"; date: string; reason: string; source: string };
/** True when a standing decision is the principal's, dated, with his reason and the criterion that holds it. */
export function standingValid(s: Standing | undefined, now = Date.now()): boolean {
  return !!s && s.by === "principal" && typeof s.reason === "string" && s.reason.trim().length > 0 && typeof s.source === "string" && s.source.trim().length > 0 && typeof s.date === "string" && Number.isFinite(Date.parse(s.date)) && Date.parse(s.date) <= now;
}
/** Where a waiver stands at `now`: in force, not yet started, past its expiry, or malformed (not the principal's, no reason, bad dates, over the cap). */
export type WaiverState = "active" | "pending" | "expired" | "invalid";
export function waiverState(w: Waiver | undefined, now = Date.now()): WaiverState {
  if (!w || w.by !== "principal" || typeof w.reason !== "string" || w.reason.length === 0) return "invalid";
  const start = Date.parse(w.date), end = Date.parse(w.expires);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > MAX_WAIVER_DAYS * 86_400_000) return "invalid";
  if (now < start) return "pending";
  return now < end ? "active" : "expired";
}
/** True only while a well-formed principal waiver is in force: on or after its `date`, before its `expires`, within the cap. */
export function waiverActive(w: Waiver | undefined, now = Date.now()): boolean {
  return waiverState(w, now) === "active";
}
export type CallersConfig = Record<string, CallerConfig>;

/** Assay ISA ISC-1123: an enforce caller's waiver that ends within `withinDays`, or has ended or is malformed. */
/** `product` marks a product row: its own pipeline decides, so a lapse leaves its gate running and only the registry basis is gone. */
export type WaiverAlert = { caller: string; state: "ending" | "expired" | "invalid"; expires: string | null; days_left: number | null; product: boolean };
export const WAIVER_WARN_DAYS = 3;
/** Pure: every enforce caller whose waiver is about to lapse or has lapsed. Whether labels earned it is the caller's call. */
export function waiverAlerts(callers: CallersConfig, now = Date.now(), withinDays = WAIVER_WARN_DAYS): WaiverAlert[] {
  const out: WaiverAlert[] = [];
  for (const [caller, cfg] of Object.entries(callers)) {
    // A product on the principal's standing decision no longer rests on any waiver it still carries (ISC-407.1).
    if (!cfg || cfg.mode !== "enforce" || !cfg.waiver || (isProductCaller(cfg) && cfg.enforce_evidence?.basis === "principal-standing" && standingValid(cfg.standing, now))) continue;
    const s = waiverState(cfg.waiver, now);
    const end = Date.parse(cfg.waiver.expires ?? "");
    const days = Number.isFinite(end) ? Math.round(((end - now) / 86_400_000) * 10) / 10 : null;
    const product = isProductCaller(cfg);
    if (s === "expired" || s === "invalid") out.push({ caller, state: s, expires: cfg.waiver.expires ?? null, days_left: days, product });
    else if (s === "active" && days !== null && days <= withinDays) out.push({ caller, state: "ending", expires: cfg.waiver.expires, days_left: days, product });
  }
  return out;
}
export type RegistryDefaults = {
  min_labels?: number;
  provisional_threshold?: number;
  proof_allow_external_checks?: boolean;
  agentic_judge_allow_private_review?: boolean;
};
export type CallerRegistry = { callers: CallersConfig; defaults: RegistryDefaults };

export function defaultCallersPath(): string {
  if (process.env.LIFEOS_GLANCE_CALLERS) return process.env.LIFEOS_GLANCE_CALLERS;
  if (process.env.LIFEOS_JEV_CALLERS) return process.env.LIFEOS_JEV_CALLERS;
  const glance = lifeosPath("USER", "CONFIG", "assay-callers.json");
  return existsSync(glance) ? glance : lifeosPath("USER", "CONFIG", "jev-callers.json");
}

/**
 * Parse the registry file and check only what a floor reader depends on: the defaults block and each row's label and
 * positive floors. Missing file, unparsable JSON, or a root that is not an object (null, an array, a scalar) reads as empty
 * (fail open, as loadRegistry does): none of them can hold caller rows. It does NOT run
 * validateCallers, so a row that breaks a policy rule (unearned enforce, bad ground truth) still reads here; every
 * runtime read and every writer validates through Assay.ts loadRegistry(), which is where that gate lives.
 */
export function readRegistry(path?: string): CallerRegistry {
  const p = path ?? defaultCallersPath();
  if (!existsSync(p)) return { callers: {}, defaults: {} };
  let parsed: Record<string, unknown>;
  try {
    const root: unknown = JSON.parse(readFileSync(p, "utf8"));
    if (!root || typeof root !== "object" || Array.isArray(root)) return { callers: {}, defaults: {} };
    parsed = root as Record<string, unknown>;
  } catch { return { callers: {}, defaults: {} }; }
  const defaults = (parsed.defaults ?? {}) as RegistryDefaults;
  invariant(defaults && typeof defaults === "object" && !Array.isArray(defaults), "assay-callers.json: defaults must be an object");
  if (defaults.min_labels !== undefined) invariant(Number.isInteger(defaults.min_labels) && defaults.min_labels >= 1, "assay-callers.json: defaults.min_labels must be a positive integer");
  if (defaults.provisional_threshold !== undefined) invariant(Number.isFinite(defaults.provisional_threshold) && defaults.provisional_threshold >= 0 && defaults.provisional_threshold <= 1, "assay-callers.json: defaults.provisional_threshold must be finite and between 0 and 1");
  const callers = Object.fromEntries(Object.entries(parsed).filter(([name]) => name !== "defaults")) as CallersConfig;
  for (const [name, cfg] of Object.entries(callers)) {
    for (const [id, threshold] of Object.entries(cfg?.thresholds ?? {})) {
      if (threshold?.min_labels !== undefined) invariant(Number.isInteger(threshold.min_labels) && threshold.min_labels >= 1, `${name}.${id}: invalid label floor`);
      if (threshold?.min_positives !== undefined) invariant(Number.isInteger(threshold.min_positives) && threshold.min_positives >= 1, `${name}.${id}: invalid positive label floor`);
    }
  }
  return { callers, defaults };
}

/** The questions a caller row would enforce: every threshold row not marked shadow on an enforce caller, plus any row marked enforce. */
export function enforcedQuestions(cfg: Pick<CallerConfig, "mode" | "thresholds">): string[] {
  return Object.entries(cfg.thresholds ?? {}).filter(([, t]) => (cfg.mode === "enforce" && t?.mode !== "shadow") || t?.mode === "enforce").map(([id]) => id);
}

/**
 * The one read of a caller's registered threshold rows, keyed by question id, for code that MEASURES or REPORTS on
 * thresholds: calibration, offline scoring, status, hashing. Pass a caller row (or anything shaped like one); a missing row
 * gives {}. The result is a frozen copy, so writing to it changes nothing; calibrated values are written back through
 * writeThresholdRows. Acting on an answer never reads a cut: it goes through decide().
 */
export function thresholdRows<T>(cfg: { thresholds: Record<string, T> } | null | undefined): Readonly<Record<string, T>> {
  return Object.freeze(structuredClone(cfg?.thresholds ?? {}));
}

// ── Product callers (ISA ISC-407) ───────────────────────────────────────────────────────────────────────────────────────

/** True for a product model's caller row: Assay evaluates it and never asks or decides for it. */
export function isProductCaller(cfg: Pick<CallerConfig, "kind"> | null | undefined): boolean {
  return cfg?.kind === "product";
}

/**
 * The product caller whose registered `call_sites` name `path` (relative to the LifeOS checkout root), or null. This is the one
 * read OneEvalSystem.test.ts uses to accept a product's own model call: the file passes only because a row of kind `product`
 * names it, never because a file lists itself. Pure.
 */
export function productCallerFor(path: string, callers: CallersConfig): string | null {
  for (const [name, cfg] of Object.entries(callers).sort(([a], [b]) => a.localeCompare(b))) {
    if (name === "defaults" || !isProductCaller(cfg)) continue;
    if (Array.isArray(cfg.product?.call_sites) && cfg.product!.call_sites.includes(path)) return name;
  }
  return null;
}

/**
 * True when a ground-truth source names another model's or code's verdict rather than a principal-attested label: such a
 * source is a proxy and never backs enforce. Shared by status (Report.ts statusPolicyFindings) and the product-caller rule in
 * Assay.ts validateCallers, so the two cannot disagree.
 */
export function isProxyTruthSource(source: string): boolean {
  return /\bmodel(?:[- ]judge| caller)?\b|\bjudge(?:\.ts| assertion| text| model)\b|\bdeterministic\b|\bkeyword tables?\b|\bguard(?:'s)? own check\b/i.test(source);
}

// ── The engine now answering (ISA LIFEOS/ASSAY M7, ISC-58..ISC-60) ─────────────────────────────────────────────────────

/**
 * The engine id a threshold stamp is compared with: the last path segment of the engine alias, so
 * "@cf/cloudflare/clef-omni" reads "clef-omni", which is what the engine returns as its model and what the ledger's
 * `model_versioned` records. The alias lives only in CROSS_VENDOR.assayEngine.
 */
export function liveEngineId(model: string = CROSS_VENDOR.assayEngine): string {
  const id = model.split("/").at(-1) ?? "";
  invariant(id.length > 0, `engine alias ${JSON.stringify(model)} has no model id`);
  return id;
}

/** One threshold row whose model stamp is not the engine now answering: cut on another engine, or never cut (model null). */
export type StaleStamp = { caller: string; question: string; model: string | null; engine: string; mode: CallerMode };

/**
 * The engine id that answers a caller's questions: its own `judge_model` when that is a CROSS_VENDOR id (the rule `ask` applies,
 * ISC-440), else `fallback`, the engine now answering by default. Pure.
 */
export function callerEngineId(cfg: Pick<CallerConfig, "judge_model"> | null | undefined, fallback: string = liveEngineId()): string {
  const m = cfg?.judge_model;
  return typeof m === "string" && Object.values(CROSS_VENDOR).includes(m) ? liveEngineId(m) : fallback;
}

/**
 * Every threshold row, across callers, whose `model` differs from the engine that caller's questions are answered by: its own
 * `judge_model`, else `engine` (default: the live engine). Each row carries the engine it was compared with. Sorted by caller, then
 * question. Pure.
 */
export function staleStamps(callers: CallersConfig, engine: string = liveEngineId()): StaleStamp[] {
  const out: StaleStamp[] = [];
  for (const [caller, cfg] of Object.entries(callers).sort(([a], [b]) => a.localeCompare(b))) {
    // A product caller's rows are cut on its own model, never on the Assay engine, so they are not stale against it.
    if (caller === "defaults" || !cfg?.thresholds || isProductCaller(cfg)) continue;
    const answering = callerEngineId(cfg, engine);
    for (const [question, t] of Object.entries(cfg.thresholds).sort(([a], [b]) => a.localeCompare(b))) {
      if (t?.model === answering) continue;
      out.push({ caller, question, model: t?.model ?? null, engine: answering, mode: (cfg.mode === "enforce" && t?.mode !== "shadow") || t?.mode === "enforce" ? "enforce" : "shadow" });
    }
  }
  return out;
}

/**
 * The one rule for whether a threshold row's evidence describes the engine answering now (ISC-59, ISC-60): null when it does,
 * else why not. The row must be cut on `engine` (its model stamp) and under `fingerprint` (the canary's current fingerprint for
 * that engine). A row with no recorded fingerprint, or no known current fingerprint, has no evidence tied to these weights, so
 * it is refused: same-model weight changes cannot be erased by promoting the old cut. Re-cut the row under the current
 * fingerprint first. Pure.
 */
export function promotionRefusal(t: Pick<CallerThreshold, "model" | "fingerprint"> | undefined, engine: string, fingerprint: string | null): string | null {
  if (!t || typeof t.model !== "string" || !t.model) return `was never cut (no model stamp); cut it on ${engine} first`;
  if (t.model !== engine) return `was cut on ${t.model}, but the engine now answering is ${engine}; re-cut it on ${engine} first`;
  if (!fingerprint) return `has no canary fingerprint to be checked against: ${engine} has not been fingerprinted; run "bun LIFEOS/ASSAY/Fingerprint.ts run", then re-cut`;
  if (!t.fingerprint) return `records no canary fingerprint, so its cut is not tied to the weights now answering (${fingerprint}); re-cut it under ${fingerprint} first`;
  if (t.fingerprint !== fingerprint) return `was cut under canary fingerprint ${t.fingerprint}, but ${engine} now fingerprints as ${fingerprint}; re-cut it under ${fingerprint} first`;
  return null;
}

// ── Engine fingerprint state (written by Fingerprint.ts, read by ask() and checkModelDrift) ─────────────────────────────

/** The fingerprint format: a version tag and 16 hex characters of sha256 over the canary's rounded answers. */
export const FINGERPRINT_RE = /^fp1:[0-9a-f]{16}$/;
export type EngineFingerprintState = {
  v: 1;
  fingerprint: string;
  /** liveEngineId() when the canary ran; a fingerprint is only ever read back for this engine. */
  engine: string;
  /** The model id the engine answered with. */
  model: string | null;
  at: string;
  cases: number;
  precision: number;
  previous: { fingerprint: string; at: string } | null;
};

/**
 * Where the canary keeps the current fingerprint. LIFEOS_ASSAY_FINGERPRINT overrides; under `bun test` with no override it is a
 * per-process temp file, so a suite never reads or writes the real one.
 */
export function fingerprintStatePath(): string {
  if (process.env.LIFEOS_ASSAY_FINGERPRINT) return process.env.LIFEOS_ASSAY_FINGERPRINT;
  if (process.env.NODE_ENV === "test") return join(tmpdir(), `lifeos-assay-fingerprint-test-${process.pid}`, "assay-engine-fingerprint.json");
  return lifeosPath("MEMORY", "STATE", "assay-engine-fingerprint.json");
}

/** The canary's state, or null when it is missing, unreadable or malformed (fail open: no fingerprint is known). */
export function readFingerprintState(path: string = fingerprintStatePath()): EngineFingerprintState | null {
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as EngineFingerprintState;
    return s && s.v === 1 && typeof s.fingerprint === "string" && FINGERPRINT_RE.test(s.fingerprint) && typeof s.engine === "string" && s.engine.length > 0 ? s : null;
  } catch { return null; }
}

/** The current fingerprint for `engine` (default: the live engine), or null when the canary has not fingerprinted that engine. */
export function currentFingerprint(opts: { path?: string; engine?: string } = {}): string | null {
  const s = readFingerprintState(opts.path);
  return s && s.engine === (opts.engine ?? liveEngineId()) ? s.fingerprint : null;
}

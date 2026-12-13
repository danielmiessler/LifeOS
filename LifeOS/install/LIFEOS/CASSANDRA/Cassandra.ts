#!/usr/bin/env bun
/**
 * Cassandra — the risk register (ISA LIFEOS/CASSANDRA/ISA.md, maintainer tree, not in the public release; doc LIFEOS/DOCUMENTATION/Cassandra/CassandraSystem.md).
 *
 * Reads the life risks (TELOS `## Risks`, through TelosRisks.ts) and the estate risks (the ThreatModel
 * register) as one tree, judges each prevent/detect/respond word against what stands behind it, joins
 * risks to Achilles findings, Atlas assets and Aegis incidents, and records every change it sees.
 *
 * The core is pure: every function takes a `Sources` value, so tests feed fixtures and the CLI feeds
 * `loadSources()`. The written word is the ceiling (ISC-31): a shown state never ranks above it.
 *
 * Usage: bun LIFEOS/CASSANDRA/Cassandra.ts tree|show <id>|coverage|hot|validate|observe [--json] [--observer]
 *
 * @version 1.0.0.0
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getClaudeDir } from "../TOOLS/Paths";
import { invariant } from "../TOOLS/Invariant";
import { readTelosRisks, parseRisksMarkdown, liveResolvers, resolveLinks, type ParseResult, type StateWord, type TelosRisk, type Level } from "../TOOLS/TelosRisks";
import { loadRegistry, isOpenEntry, SECRET_SHAPES, SOURCES as FINDERS, type AchillesEntry } from "../TOOLS/Achilles";
import { estatePath, readEstate } from "./Estate";

const CLAUDE = getClaudeDir();

// ─── Types ────────────────────────────────────────────────────────────────

export type Leg = "prevent" | "detect" | "respond";
export const LEGS: Leg[] = ["prevent", "detect", "respond"];
export type Shown = "earned" | "rehearsed" | "partial" | "unearned" | "stale" | "none" | "unknown" | "outside";

export interface EstateRisk {
  id: string;
  title: string;
  level: Level;
  score: number;
  status: string;
  telos_ref?: string;
  assets: string[];
  mitigations: string[];
  detect_refs?: string[];
  review_by: string;
}

/** A source either loaded, was absent (nothing exists to read yet), or failed (it exists and could not be read). */
export type Src<T> = { state: "ok"; value: T } | { state: "absent" } | { state: "error"; error: string };

export interface PlaybookRun { playbook: string; kind: "real" | "drill"; ts: string }
export interface IncidentRec { id: string; state: string; risk_refs?: string[] }
export interface AtlasAsset { kind: string; status: string }

export interface Sources {
  now: string;
  life: ParseResult;
  estate: Src<EstateRisk[]>;
  achilles: Src<AchillesEntry[]>;
  incidents: Src<IncidentRec[]>;
  /** Narrative incident files (`INC-YYYYMMDD-slug`), ids only. */
  narrativeIncidents: Set<string>;
  socrates: Src<{ ids: Set<string>; active: Set<string> }>;
  posture: Src<Set<string>>;
  atlas: Src<Map<string, AtlasAsset>>;
  playbookRuns: Src<PlaybookRun[]>;
  pathExists: (p: string) => boolean;
  telosIds: Set<string>;
}

export interface LegView { written: StateWord; shown: Shown; reason: string }
export type Coverage = Record<Leg, LegView>;

// ─── Ranks: the ceiling rule ──────────────────────────────────────────────

/** Coverage rank of a written word; `unknown` and `outside` rank below everything (never covered). */
export const WRITTEN_RANK: Record<StateWord, number> = { have: 3, partial: 2, none: 0, unknown: -1, outside: -1 };
export const SHOWN_RANK: Record<Shown, number> = { earned: 3, rehearsed: 2.5, partial: 2, stale: 1, unearned: 1, none: 0, unknown: -1, outside: -1 };
/** Only these count as covered in any total, page or alert (ISC-15); `partial` and `rehearsed` are real but lesser cover. */
export const isCovered = (s: Shown): boolean => s === "earned" || s === "rehearsed" || s === "partial";

/** A non-question detect_ref counts as a running check only when it names a finder Achilles knows. */
export const KNOWN_FINDERS: ReadonlySet<string> = new Set<string>(FINDERS.filter((f) => f !== "manual"));

const DAY = 86_400_000;
const PLAYBOOK_WINDOW_DAYS = 90;

// ─── Coverage ─────────────────────────────────────────────────────────────

function estateChildren(risk: TelosRisk, src: Sources): EstateRisk[] {
  return src.estate.state === "ok" ? src.estate.value.filter((e) => e.telos_ref === risk.id) : [];
}

/**
 * What watches a risk: active Socrates questions it links, and active questions or finders Achilles knows named
 * in an open estate child's detect_refs. The one definition of "watched" (the detect leg and Socrates'
 * `unwatched` question both read it, ISC-11, ISC-20).
 */
export function watchers(risk: TelosRisk, src: Sources): string[] {
  const active = src.socrates.state === "ok" ? src.socrates.value.active : new Set<string>();
  const kids = estateChildren(risk, src).filter((e) => e.status !== "closed");
  const soc = risk.links.filter((l) => l.kind === "socrates" && active.has(l.ref)).map((l) => l.ref);
  const checks = kids.flatMap((e) => (e.detect_refs ?? []).filter((d) => (/^SOC-\d{4}$/.test(d) ? active.has(d) : KNOWN_FINDERS.has(d.trim()))).map((d) => `${e.id}:${d}`));
  return [...soc, ...checks];
}

/** Apply the written word as a ceiling: a backed leg shows `earned` for have, `partial` for partial. */
function backed(written: StateWord): Shown {
  return written === "have" ? "earned" : "partial";
}

function judgeLeg(risk: TelosRisk, leg: Leg, src: Sources): LegView {
  const written = risk[leg].state;
  if (written === "none" || written === "unknown" || written === "outside") return { written, shown: written, reason: `written ${written}` };
  const kids = estateChildren(risk, src).filter((e) => e.status !== "closed");

  if (leg === "prevent") {
    const controls = risk.links.filter((l) => l.kind === "posture");
    const resolved = src.posture.state === "ok" ? controls.filter((l) => (src.posture as { value: Set<string> }).value.has(l.ref)) : [];
    const mitigated = kids.filter((e) => e.mitigations.length > 0);
    if (resolved.length || mitigated.length) {
      const why = [...resolved.map((l) => l.ref), ...mitigated.map((e) => `${e.id} mitigations`)].join(", ");
      return { written, shown: backed(written), reason: `backed by ${why}` };
    }
    if (src.estate.state === "error") return { written, shown: "unknown", reason: `estate register failed: ${src.estate.error}` };
    if (src.posture.state !== "ok" && controls.length) return { written, shown: "unknown", reason: src.posture.state === "error" ? `posture source failed: ${src.posture.error}` : "posture source absent; linked controls cannot be checked" };
    return { written, shown: "unearned", reason: "no resolving control or mitigated estate risk behind it" };
  }

  if (leg === "detect") {
    if (src.socrates.state === "error") return { written, shown: "unknown", reason: `socrates source failed: ${src.socrates.error}` };
    const w = watchers(risk, src);
    if (w.length) return { written, shown: backed(written), reason: `watched by ${w.join(", ")}` };
    if (src.estate.state === "error") return { written, shown: "unknown", reason: `estate register failed: ${src.estate.error}` };
    return { written, shown: "unearned", reason: "no active Socrates question or running check behind it" };
  }

  // respond
  const playbooks = risk.links.filter((l) => l.kind === "runbook").map((l) => l.ref);
  if (!playbooks.length) return { written, shown: "unearned", reason: "no playbook linked" };
  if (src.playbookRuns.state === "error") return { written, shown: "unknown", reason: `playbook run log failed: ${src.playbookRuns.error}` };
  const runs = src.playbookRuns.state === "ok" ? src.playbookRuns.value.filter((r) => playbooks.includes(r.playbook)) : [];
  if (runs.some((r) => Number.isNaN(Date.parse(r.ts)))) return { written, shown: "unknown", reason: "playbook run log has an unreadable timestamp" };
  const nowMs = Date.parse(src.now);
  const cutoff = nowMs - PLAYBOOK_WINDOW_DAYS * DAY;
  const recent = runs.filter((r) => { const ms = Date.parse(r.ts); return ms >= cutoff && ms <= nowMs; });
  if (recent.some((r) => r.kind === "real")) return { written, shown: backed(written), reason: `playbook run for real in the last ${PLAYBOOK_WINDOW_DAYS} days` };
  if (recent.some((r) => r.kind === "drill")) {
    return { written, shown: written === "have" ? "rehearsed" : "partial", reason: `playbook rehearsed with writes blocked, never run for real in the last ${PLAYBOOK_WINDOW_DAYS} days` };
  }
  return { written, shown: "stale", reason: `no recorded real run or rehearsal in the last ${PLAYBOOK_WINDOW_DAYS} days` };
}

export function coverageOf(risk: TelosRisk, src: Sources): Coverage {
  const out = {} as Coverage;
  for (const leg of LEGS) {
    const v = judgeLeg(risk, leg, src);
    invariant(SHOWN_RANK[v.shown] <= WRITTEN_RANK[v.written] || (v.written === v.shown), `${risk.id} ${leg}: shown ${v.shown} ranks above written ${v.written}`);
    out[leg] = v;
  }
  return out;
}

export function coverage(src: Sources): Record<string, Coverage> {
  return Object.fromEntries(src.life.risks.map((r) => [r.id, coverageOf(r, src)]));
}

// ─── Joins: hot and unmapped ──────────────────────────────────────────────

const HOT_SEVERITIES = new Set(["critical", "high"]);

export interface HotView { hot: boolean; achilles: string[]; incidents: string[] }

export function hot(src: Sources): { risks: Record<string, HotView>; estate: Record<string, string[]>; unmapped: string[] } {
  const risks: Record<string, HotView> = Object.fromEntries(src.life.risks.map((r) => [r.id, { hot: false, achilles: [], incidents: [] }]));
  const estate: Record<string, string[]> = {};
  const unmapped: string[] = [];
  const parentOf = new Map(src.estate.state === "ok" ? src.estate.value.map((e) => [e.id, e.telos_ref]) : []);
  if (src.achilles.state === "ok") {
    for (const e of src.achilles.value) {
      if (!isOpenEntry(e) || !HOT_SEVERITIES.has(e.severity)) continue;
      if (!e.risk_ref) { unmapped.push(e.id); continue; }
      (estate[e.risk_ref] ??= []).push(e.id);
      const life = parentOf.get(e.risk_ref);
      if (life && risks[life]) { risks[life].achilles.push(e.id); risks[life].hot = true; }
      else if (src.estate.state === "ok") unmapped.push(e.id); // names no estate row, or one with no life parent
    }
  }
  if (src.incidents.state === "ok") {
    for (const inc of src.incidents.value) {
      if (inc.state === "closed") continue;
      const linked = new Set(inc.risk_refs ?? []);
      for (const r of src.life.risks) if (r.links.some((l) => l.kind === "incident" && l.ref === inc.id)) linked.add(r.id);
      for (const id of linked) if (risks[id]) { risks[id].incidents.push(inc.id); risks[id].hot = true; }
    }
  }
  return { risks, estate, unmapped };
}

// ─── Tree and show ────────────────────────────────────────────────────────

export interface TreeNode {
  id: string; title: string; domain: string; score: number; level: Level; review_by: string;
  coverage: Coverage; hot: HotView; estate: Array<Pick<EstateRisk, "id" | "title" | "level" | "score" | "status">>;
}

export interface Totals { legs: number; covered: number; byShown: Record<Shown, number> }

/** Leg counts over every life risk; only isCovered() states add to `covered` (ISC-15). */
export function totals(src: Sources): Totals {
  const byShown = { earned: 0, rehearsed: 0, partial: 0, unearned: 0, stale: 0, none: 0, unknown: 0, outside: 0 } as Record<Shown, number>;
  let legs = 0, covered = 0;
  for (const c of Object.values(coverage(src))) for (const leg of LEGS) { legs++; byShown[c[leg].shown]++; if (isCovered(c[leg].shown)) covered++; }
  return { legs, covered, byShown };
}

export function tree(src: Sources): { risks: TreeNode[]; unparented: Array<Pick<EstateRisk, "id" | "title" | "level" | "score" | "status">>; unmapped: string[]; totals: Totals } {
  const h = hot(src);
  const lifeIds = new Set(src.life.risks.map((r) => r.id));
  const brief = (e: EstateRisk) => ({ id: e.id, title: e.title, level: e.level, score: e.score, status: e.status });
  const estate = src.estate.state === "ok" ? src.estate.value : [];
  return {
    risks: src.life.risks.map((r) => ({
      id: r.id, title: r.title, domain: r.domain, score: r.score, level: r.level, review_by: r.review_by,
      coverage: coverageOf(r, src), hot: h.risks[r.id], estate: estate.filter((e) => e.telos_ref === r.id).map(brief),
    })),
    unparented: estate.filter((e) => !e.telos_ref || !lifeIds.has(e.telos_ref)).map(brief),
    unmapped: h.unmapped,
    totals: totals(src),
  };
}

export function show(id: string, src: Sources): Record<string, unknown> | null {
  const h = hot(src);
  const life = src.life.risks.find((r) => r.id === id);
  if (life) {
    const socActive = src.socrates.state === "ok" ? src.socrates.value.active : new Set<string>();
    return {
      kind: "life", id: life.id, title: life.title, domain: life.domain, likelihood: life.likelihood, impact: life.impact,
      score: life.score, level: life.level, owner: life.owner, review_by: life.review_by, scenario: life.scenario,
      words: Object.fromEntries(LEGS.map((l) => [l, life[l]])),
      coverage: coverageOf(life, src), hot: h.risks[life.id],
      estate: estateChildren(life, src).map((e) => e.id),
      links: life.links.map((l) => ({ ...l, resolves: linkResolves(l.kind, l.ref, src) })),
      socrates: life.links.filter((l) => l.kind === "socrates").map((l) => ({ id: l.ref, active: socActive.has(l.ref) })),
      playbooks: life.links.filter((l) => l.kind === "runbook").map((l) => l.ref),
    };
  }
  const est = src.estate.state === "ok" ? src.estate.value.find((e) => e.id === id) : undefined;
  if (est) {
    const atlas = src.atlas.state === "ok" ? src.atlas.value : null;
    return {
      kind: "estate", ...est, parent: est.telos_ref ?? null,
      assets: est.assets.map((key) => {
        const a = atlas?.get(key);
        return { key, in_atlas: atlas ? Boolean(a) : null, kind: a?.kind ?? null, status: a?.status ?? null };
      }),
      achilles: h.estate[est.id] ?? [],
      links: [
        ...(est.telos_ref ? [{ raw: est.telos_ref, kind: "life", ref: est.telos_ref, resolves: src.life.risks.some((r) => r.id === est.telos_ref) }] : []),
        ...(est.detect_refs ?? []).map((d) => /^SOC-\d{4}$/.test(d)
          ? { raw: d, kind: "socrates", ref: d, resolves: linkResolves("socrates", d, src) }
          : { raw: d, kind: "finder", ref: d, resolves: KNOWN_FINDERS.has(d) }),
      ],
    };
  }
  return null;
}

// ─── Relations (ISC-41) ───────────────────────────────────────────────────

/** An open work issue as the Pulse work module caches it; passed in, never read here. */
export interface WorkIssue { number: number; title: string; url: string; state?: string; body?: string }
export type RelKind = "life" | "estate" | "finding" | "question" | "playbook" | "incident" | "asset" | "control" | "work";
/** `title` (not `label`) so observerRedact hides a private risk's node by its id (ISC-43). */
export interface RelNode { id: string; kind: RelKind; title: string; tone?: string; url?: string; resolves?: boolean }
export interface RelEdge { from: string; to: string; rel: string }
export interface Relations { center: string; nodes: RelNode[]; edges: RelEdge[] }

const MENTIONABLE = /^(R-\d{3}|ACH-\d+|SOC-\d{4}|INC-[\w-]+)$/;
const mentions = (text: string, id: string) => new RegExp(`(^|[^\\w-])${id.replace(/[-]/g, "\\-")}(?![\\w-])`).test(text);

/**
 * Everything a risk touches, as a graph: its life parent or estate children, every open Achilles finding (any
 * severity) under those estate rows, Socrates questions, playbooks, incidents, posture controls, Atlas assets,
 * and work issues — through an Achilles entry's work_issue, or an open issue naming one of the linked ids.
 */
export function relations(id: string, src: Sources, work: WorkIssue[] = []): Relations | null {
  const life = src.life.risks.find((r) => r.id === id);
  const estateAll = src.estate.state === "ok" ? src.estate.value : [];
  const est = estateAll.find((e) => e.id === id);
  if (!life && !est) return null;
  const nodes = new Map<string, RelNode>();
  const edges: RelEdge[] = [];
  const add = (n: RelNode) => { if (!nodes.has(n.id)) nodes.set(n.id, n); };
  const link = (from: string, to: string, rel: string) => { if (!edges.some((e) => e.from === from && e.to === to)) edges.push({ from, to, rel }); };
  const socIds = src.socrates.state === "ok" ? src.socrates.value : null;
  const atlas = src.atlas.state === "ok" ? src.atlas.value : null;
  const h = hot(src);

  const addLife = (r: TelosRisk) => add({ id: r.id, kind: "life", title: r.title, tone: r.level });
  const addEstate = (e: EstateRisk, parent?: string) => {
    add({ id: e.id, kind: "estate", title: e.title, tone: e.level });
    if (parent) link(parent, e.id, "rolls up");
    for (const key of e.assets) {
      const a = atlas?.get(key);
      add({ id: `asset:${key}`, kind: "asset", title: key, tone: a?.kind ?? undefined, resolves: atlas ? Boolean(a) : undefined });
      link(e.id, `asset:${key}`, "exposes");
    }
    for (const d of e.detect_refs ?? []) {
      if (/^SOC-\d{4}$/.test(d)) { add({ id: d, kind: "question", title: d, tone: socIds?.active.has(d) ? "active" : "inactive", resolves: socIds?.ids.has(d) }); link(e.id, d, "watched by"); }
    }
    if (src.achilles.state === "ok") for (const f of src.achilles.value) {
      if (f.risk_ref !== e.id || !isOpenEntry(f)) continue;
      add({ id: f.id, kind: "finding", title: f.title, tone: f.severity });
      link(e.id, f.id, "finding");
      if (f.work_issue) {
        const w = work.find((i) => i.number === f.work_issue);
        add({ id: `#${f.work_issue}`, kind: "work", title: w?.title ?? `Issue #${f.work_issue}`, url: w?.url, tone: w?.state ?? undefined });
        link(f.id, `#${f.work_issue}`, "tracked in");
      }
    }
  };

  const center = life ?? est!;
  if (life) {
    addLife(life);
    for (const e of estateChildren(life, src)) addEstate(e, life.id);
    for (const l of life.links) {
      if (l.kind === "socrates") { add({ id: l.ref, kind: "question", title: l.ref, tone: socIds?.active.has(l.ref) ? "active" : "inactive", resolves: socIds?.ids.has(l.ref) }); link(life.id, l.ref, "watched by"); }
      else if (l.kind === "runbook") { add({ id: `playbook:${l.ref}`, kind: "playbook", title: l.ref.split("/").pop()?.replace(/\.md$/, "") ?? l.ref, resolves: src.pathExists(l.ref) }); link(life.id, `playbook:${l.ref}`, "answered by"); }
      else if (l.kind === "incident") { add({ id: l.ref, kind: "incident", title: l.ref, resolves: linkResolves("incident", l.ref, src) }); link(life.id, l.ref, "incident"); }
      else if (l.kind === "posture") { add({ id: l.ref, kind: "control", title: l.ref, resolves: linkResolves("posture", l.ref, src) }); link(life.id, l.ref, "prevented by"); }
      else if (l.kind === "achilles") { add({ id: l.ref, kind: "finding", title: l.ref, resolves: linkResolves("achilles", l.ref, src) }); link(life.id, l.ref, "finding"); }
    }
    for (const inc of h.risks[life.id]?.incidents ?? []) { add({ id: inc, kind: "incident", title: inc, tone: "open" }); link(life.id, inc, "incident"); }
  } else {
    const parent = est!.telos_ref ? src.life.risks.find((r) => r.id === est!.telos_ref) : undefined;
    if (parent) { addLife(parent); }
    addEstate(est!, parent?.id);
  }

  // Open work issues that name any linked id. A bare life id (R5) is too short to match safely; it never joins by text.
  const named = [...nodes.keys()].filter((k) => MENTIONABLE.test(k));
  for (const issue of work) {
    if (issue.state && issue.state.toUpperCase() !== "OPEN") continue;
    const text = `${issue.title}\n${issue.body ?? ""}`;
    for (const k of named) {
      if (!mentions(text, k)) continue;
      add({ id: `#${issue.number}`, kind: "work", title: issue.title, url: issue.url, tone: "OPEN" });
      link(k, `#${issue.number}`, "named in");
    }
  }
  return { center: center.id, nodes: [...nodes.values()], edges };
}

function linkResolves(kind: string, ref: string, src: Sources): boolean {
  switch (kind) {
    case "register": return src.estate.state === "ok" && src.estate.value.some((e) => e.id === ref);
    case "socrates": return src.socrates.state === "ok" && src.socrates.value.ids.has(ref);
    case "achilles": return src.achilles.state === "ok" && src.achilles.value.some((e) => e.id === ref);
    case "incident": return src.narrativeIncidents.has(ref) || (src.incidents.state === "ok" && src.incidents.value.some((i) => i.id === ref));
    case "posture": return src.posture.state === "ok" && src.posture.value.has(ref);
    case "telos": return src.telosIds.has(ref);
    case "runbook": case "doc": return src.pathExists(ref);
    default: return false;
  }
}

// ─── TELOS summary rows (ISC-32) ──────────────────────────────────────────

/** Table header for the Top Risks block every session loads; the cells are Cassandra's shown states. */
export const SUMMARY_HEADER = ["| ID | Risk | Score | Prevented | Watched | Answered | Hot |", "|---|---|---|---|---|---|---|"];

/** One row per life risk, highest score first. A shown state that differs from the written word says so, so the summary never claims more cover than /risk shows. */
export function summaryLines(src: Sources): string[] {
  const c = coverage(src);
  const h = hot(src).risks;
  // A backed `have` reads `earned`: that is agreement, so only a lower state names the written word.
  const agrees = (v: LegView) => v.shown === v.written || (v.written === "have" && v.shown === "earned");
  const cell = (v: LegView) => (agrees(v) ? v.shown : `${v.shown} (wrote ${v.written})`);
  return [...src.life.risks]
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id, undefined, { numeric: true }))
    .map((r) => `| **${r.id}** | ${r.title} | ${r.level} ${r.score} | ${cell(c[r.id].prevent)} | ${cell(c[r.id].detect)} | ${cell(c[r.id].respond)} | ${h[r.id]?.hot ? "hot" : ""} |`);
}

// ─── Validate ─────────────────────────────────────────────────────────────

export function validate(src: Sources): string[] {
  const errors = [...src.life.errors];
  for (const [name, s] of Object.entries({ estate: src.estate, achilles: src.achilles, incidents: src.incidents, socrates: src.socrates, posture: src.posture, atlas: src.atlas, playbookRuns: src.playbookRuns })) {
    if (s.state === "error") errors.push(`source ${name} failed: ${s.error}`);
  }
  for (const r of src.life.risks) for (const l of r.links) if (l.kind !== "unknown" && !linkResolves(l.kind, l.ref, src)) errors.push(`${r.id}: link ${l.raw} does not resolve (${l.kind})`);
  const lifeIds = new Set(src.life.risks.map((r) => r.id));
  if (src.estate.state === "ok") {
    for (const e of src.estate.value) {
      if (e.telos_ref && !lifeIds.has(e.telos_ref)) errors.push(`${e.id}: telos_ref ${e.telos_ref} names no life risk`);
      if (!e.telos_ref && e.status !== "closed" && (e.level === "High" || e.level === "Critical")) errors.push(`${e.id}: open ${e.level} estate risk has no telos_ref (unparented)`);
    }
  }
  return errors;
}

// ─── Observe: every change becomes one Replay row (ISC-4) ─────────────────

export type Fingerprint = Record<string, string>;

/** What Cassandra remembers per risk: the written words, score, review date and shown states. Never scenario text. */
export function fingerprint(src: Sources): Record<string, Fingerprint> {
  const out: Record<string, Fingerprint> = {};
  for (const r of src.life.risks) {
    const c = coverageOf(r, src);
    out[r.id] = { score: String(r.score), review_by: r.review_by, ...Object.fromEntries(LEGS.flatMap((l) => [[l, r[l].state], [`${l}_shown`, c[l].shown]])) };
  }
  if (src.estate.state === "ok") for (const e of src.estate.value) out[e.id] = { score: String(e.score), review_by: e.review_by, status: e.status, telos_ref: e.telos_ref ?? "" };
  return out;
}

export interface ChangeRow { id: string; changes: string[] }

export function diff(prev: Record<string, Fingerprint> | null, next: Record<string, Fingerprint>): ChangeRow[] {
  if (!prev) return [];
  const rows: ChangeRow[] = [];
  for (const id of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    const a = prev[id], b = next[id];
    if (!a) { rows.push({ id, changes: ["added"] }); continue; }
    if (!b) { rows.push({ id, changes: ["removed"] }); continue; }
    const changes = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).map((k) => `${k} ${a[k] ?? "∅"}→${b[k] ?? "∅"}`);
    if (changes.length) rows.push({ id, changes });
  }
  return rows.sort((x, y) => x.id.localeCompare(y.id));
}

const statePath = () => process.env.CASSANDRA_STATE_PATH ?? join(homedir(), ".local/state/lifeos/cassandra/last-seen.json");

// ─── Review: change rows, lost-cover alerts, overdue reviews (F5) ─────────

export interface ReviewEvent {
  kind: "change" | "lost-cover" | "source";
  /** Dedup key; alert keys carry the day, so one alert per risk, leg and day (ISC-36). */
  key: string;
  severity: "info" | "medium" | "high";
  title: string;
  summary: string;
  meta: Record<string, string>;
}

export interface ReviewResult { baseline: boolean; changes: ChangeRow[]; events: ReviewEvent[]; overdue: string[]; next: Record<string, Fingerprint> }

const ALERT_LEVELS = new Set<Level>(["High", "Critical"]);

/** Every source Cassandra could not read, by name; parse errors in the TELOS section count as one source. */
export function failedSources(src: Sources): Array<{ name: string; error: string }> {
  const out: Array<{ name: string; error: string }> = [];
  if (src.life.errors.length) out.push({ name: "telos-risks", error: `${src.life.errors.length} parse error(s)` });
  for (const [name, s] of Object.entries({ estate: src.estate, achilles: src.achilles, incidents: src.incidents, socrates: src.socrates, posture: src.posture, atlas: src.atlas, playbookRuns: src.playbookRuns })) {
    if (s.state === "error") out.push({ name, error: s.error });
  }
  return out;
}

/**
 * One pass of the review clock. Pure: the caller writes the events and stores `next`.
 * - every change since the last read is one `change` row (info), hand edits included (ISC-4);
 * - a Critical or High life risk whose leg went from covered to not covered is one `lost-cover` alert (ISC-28);
 *   a leg that went to `unknown` is a reading problem, never lost cover (ISC-37), and Medium or Low risks
 *   raise no alert at all (ISC-29);
 * - each failed source is one `source` event (ISC-37);
 * - alert text carries the risk id, level and leg only, never the title or scenario (ISC-38).
 */
export function review(src: Sources, prev: Record<string, Fingerprint> | null): ReviewResult {
  const day = src.now.slice(0, 10);
  const next = fingerprint(src);
  const changes = diff(prev, next);
  const events: ReviewEvent[] = changes.map((c) => ({
    kind: "change", key: `cassandra:change:${c.id}:${c.changes.join("|")}`.slice(0, 200), severity: "info",
    title: `Risk ${c.id} changed`, summary: `${c.id}: ${c.changes.join("; ")}`.slice(0, 1000), meta: { risk: c.id, changes: c.changes.join("; ").slice(0, 1000) },
  }));
  if (prev) {
    for (const r of src.life.risks) {
      if (!ALERT_LEVELS.has(r.level)) continue;
      const was = prev[r.id];
      if (!was) continue;
      for (const leg of LEGS) {
        const before = was[`${leg}_shown`] as Shown | undefined;
        const after = next[r.id][`${leg}_shown`] as Shown;
        if (!before || !isCovered(before) || isCovered(after) || after === "unknown") continue;
        events.push({
          kind: "lost-cover", key: `cassandra:lost:${r.id}:${leg}:${day}`, severity: "high",
          title: `${r.id} (${r.level}) lost ${leg} cover`, summary: `${r.id} ${r.level}: ${leg} ${before} to ${after}`,
          meta: { risk: r.id, level: r.level, leg, before, after },
        });
      }
    }
  }
  for (const f of failedSources(src)) {
    events.push({ kind: "source", key: `cassandra:source:${f.name}:${day}`, severity: "medium", title: `Cassandra could not read ${f.name}`, summary: `Source ${f.name} failed; its legs read unknown until it is fixed.`, meta: { source: f.name } });
  }
  const overdue = src.life.risks.filter((r) => !r.review_by || r.review_by <= day).map((r) => r.id);
  return { baseline: prev === null, changes, events, overdue, next };
}

// ─── Reader audit (ISC-5) ─────────────────────────────────────────────────

/** The register's own libraries: Cassandra, its Estate reader, the TELOS parser and the ThreatModel writer. */
export const REGISTER_LIBRARIES = ["LIFEOS/CASSANDRA/", "LIFEOS/TOOLS/TelosRisks.ts", "skills/ThreatModel/Tools/RiskRegister.ts"];

/** A direct read: calling the TELOS section parser, or naming the estate file as a quoted filename or path. */
const DIRECT_READ = /\breadTelosRisks\(|\bparseRisksMarkdown\(|["']risk-register\.json["']|\/risk-register\.json["']/;

/**
 * The life risks in a TELOS text as link ends: id, title, heading line, and the TELOS ids their links line names with
 * a link word in front ("hurts:G2"). Pure, and all TelosLinks reads of a risk: it never sees a state word, so nothing
 * outside Cassandra judges cover (ISC-5, ISC-44; LIFEOS/DOCUMENTATION/Telos/TelosLinks.md).
 */
export function riskEnds(md: string): Array<{ id: string; title: string; line: number; links: Array<{ word: string; to: string }> }> {
  return parseRisksMarkdown(md).risks.map((r) => ({
    id: r.id, title: r.title, line: r.line,
    links: r.links.filter((l) => l.kind === "telos" && l.rel).map((l) => ({ word: l.rel as string, to: l.ref })),
  }));
}

/** Every non-library, non-test file that reads the register around Cassandra, with the first offending line. */
export function auditReaders(files: Array<{ path: string; text: string }>): Array<{ path: string; line: number; text: string }> {
  const out: Array<{ path: string; line: number; text: string }> = [];
  for (const f of files) {
    if (REGISTER_LIBRARIES.some((lib) => f.path === lib || (lib.endsWith("/") && f.path.startsWith(lib)))) continue;
    if (/\.test\.tsx?$|(^|\/)tests?\//.test(f.path)) continue;
    const lines = f.text.split("\n");
    const i = lines.findIndex((l) => DIRECT_READ.test(l));
    if (i >= 0) out.push({ path: f.path, line: i + 1, text: lines[i].trim().slice(0, 160) });
  }
  return out;
}

// ─── Output hygiene ───────────────────────────────────────────────────────

/** No secret-shaped value leaves Cassandra (ISC-6). */
export function scrub(text: string): string {
  let out = text;
  for (const re of SECRET_SHAPES) out = out.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"), "[REDACTED]");
  return out;
}

const PRIVATE_DOMAINS = new Set(["health", "finance"]);

/** Observer mode: health and finance scenario and state text stays off the output (ISC-35). */
export function observerRedact<T>(value: T, src: Sources): T {
  const privateIds = new Set(src.life.risks.filter((r) => PRIVATE_DOMAINS.has(r.domain)).map((r) => r.id));
  const walk = (v: unknown, inPrivate: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, inPrivate));
    if (!v || typeof v !== "object") return v;
    const o = v as Record<string, unknown>;
    const priv = inPrivate || (typeof o.id === "string" && privateIds.has(o.id));
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) {
      if (priv && (k === "scenario" || k === "title" || k === "text" || k === "reason")) { out[k] = "[private]"; continue; }
      out[k] = walk(x, priv);
    }
    return out;
  };
  return walk(value, false) as T;
}

// ─── Live sources ─────────────────────────────────────────────────────────

function load<T>(path: string, parse: (raw: string) => T): Src<T> {
  if (!existsSync(path)) return { state: "absent" };
  try { return { state: "ok", value: parse(readFileSync(path, "utf8")) }; } catch (e) { return { state: "error", error: e instanceof Error ? e.message : String(e) }; }
}

const incidentStore = () => process.env.LIFEOS_INCIDENT_STORE ?? join(homedir(), ".local/state/lifeos/incidents/incidents.json");
/** Aegis writes one JSON line per playbook run: {playbook, kind: "real"|"drill", ts}. Absent until Aegis F6 ships. */
const playbookRunsPath = () => process.env.LIFEOS_PLAYBOOK_RUNS ?? join(homedir(), ".local/state/lifeos/incidents/playbook-runs.jsonl");
const atlasSnapshot = () => process.env.LIFEOS_ATLAS_SNAPSHOT ?? join(homedir(), ".local/state/lifeos/atlas/snapshot.json");
const narrativeDir = () => process.env.LIFEOS_INCIDENTS_DIR ?? join(CLAUDE, "LIFEOS/USER/MEMORY/LEARNING/INCIDENTS");

/** Path overrides for callers with their own fixtures (the security audit's tests). Unset means the install's own. */
export interface SourcePaths { telosPath?: string; registerPath?: string; registryPath?: string }

export function loadSources(now = new Date().toISOString(), paths: SourcePaths = {}): Sources {
  const live = liveResolvers();
  const er = readEstate<EstateRisk>(paths.registerPath ?? estatePath());
  const estate: Src<EstateRisk[]> = er.state === "ok"
    ? { state: "ok", value: er.risks.map((r) => ({ ...r, assets: r.assets ?? [], mitigations: r.mitigations ?? [] })) }
    : er;
  let achilles: Src<AchillesEntry[]>;
  try { achilles = { state: "ok", value: loadRegistry(paths.registryPath).entries }; } catch (e) { achilles = { state: "error", error: e instanceof Error ? e.message : String(e) }; }
  const incidents = load(incidentStore(), (raw) => {
    const j = JSON.parse(raw) as { incidents: IncidentRec[] };
    invariant(Array.isArray(j.incidents), "incident store has no incidents array");
    return j.incidents.map((i) => ({ id: i.id, state: i.state, risk_refs: i.risk_refs }));
  });
  const narrative = new Set<string>();
  if (existsSync(narrativeDir())) for (const f of readdirSync(narrativeDir())) if (f.startsWith("INC-")) narrative.add(f.replace(/\.md$/, ""));
  const socrates: Src<{ ids: Set<string>; active: Set<string> }> = live.missing.includes("socrates:questions")
    ? { state: "error", error: "Socrates question packs unreadable" }
    : { state: "ok", value: { ids: live.socratesIds, active: live.socratesActive } };
  const posture: Src<Set<string>> = live.missing.includes("security-posture") ? { state: "absent" } : { state: "ok", value: live.postureIds };
  const atlas = load(atlasSnapshot(), (raw) => {
    const s = JSON.parse(raw) as { assets: Array<{ canonical_key: string; kind: string; status: string }> };
    return new Map(s.assets.map((a) => [a.canonical_key, { kind: a.kind, status: a.status }]));
  });
  const playbookRuns = load(playbookRunsPath(), (raw) => raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as PlaybookRun));
  return {
    now, life: readTelosRisks(paths.telosPath), estate, achilles, incidents, narrativeIncidents: narrative, socrates, posture, atlas, playbookRuns,
    pathExists: (p) => existsSync(resolve(CLAUDE, p)), telosIds: live.telosIds,
  };
}

// ─── CLI ──────────────────────────────────────────────────────────────────

const CHIP: Record<Shown, string> = { earned: "🟢", rehearsed: "🟡", partial: "🟡", stale: "🟠", unearned: "🔴", none: "⚫", unknown: "⚪", outside: "▫️" };

export interface RunResult { code: number; stdout: string; stderr: string }

/** Every read command, pure over its sources. Output is always scrubbed (ISC-6); exit codes are the CLI's (ISC-10). */
export function run(cmd: string | undefined, rest: string[], src: Sources): RunResult {
  const json = rest.includes("--json");
  const observer = rest.includes("--observer") || process.env.LIFEOS_OBSERVER === "1";
  const args = rest.filter((a) => !a.startsWith("--"));
  const out = <T>(v: T): T => (observer ? observerRedact(v, src) : v);
  const ok = (value: unknown, text: () => string, code = 0): RunResult => ({ code, stdout: scrub(json ? JSON.stringify(value, null, 2) : text()), stderr: "" });

  switch (cmd) {
    case "tree": {
      const t = out(tree(src));
      return ok(t, () => [
        ...t.risks.flatMap((r) => [
          `${r.hot.hot ? "🔥" : "  "} ${r.id} ${r.level.padEnd(8)} ${String(r.score).padStart(2)}  P${CHIP[r.coverage.prevent.shown]} D${CHIP[r.coverage.detect.shown]} R${CHIP[r.coverage.respond.shown]}  review ${r.review_by}  ${r.title}`,
          ...r.estate.map((e) => `      └ ${e.id} ${e.level} ${e.status}  ${e.title}`),
        ]),
        `\nCovered legs: ${t.totals.covered} of ${t.totals.legs}`,
        t.unparented.length ? `Unparented: ${t.unparented.map((e) => `${e.id} (${e.level})`).join(", ")}` : "",
        t.unmapped.length ? `Unmapped Achilles crit/high: ${t.unmapped.join(", ")}` : "",
      ].filter(Boolean).join("\n"));
    }
    case "show": {
      const v = args[0] ? show(args[0], src) : null;
      if (!v) return { code: 2, stdout: "", stderr: scrub(`no risk ${args[0] ?? "(none given)"}`) };
      return { code: 0, stdout: scrub(JSON.stringify(out(v), null, 2)), stderr: "" };
    }
    case "relations": {
      const v = args[0] ? relations(args[0], src) : null;
      if (!v) return { code: 2, stdout: "", stderr: scrub(`no risk ${args[0] ?? "(none given)"}`) };
      const r = out(v);
      return ok(r, () => r.edges.map((e) => `${e.from} —${e.rel}→ ${e.to}`).join("\n") || `${r.center}: no relations`);
    }
    case "coverage": {
      const c = out(coverage(src));
      return ok(c, () => Object.entries(c).map(([id, cv]) => `${id}  ${LEGS.map((l) => `${l} ${cv[l].written}→${cv[l].shown}`).join("  ")}`).join("\n"));
    }
    case "hot": {
      const h = hot(src);
      return ok(h, () => [
        ...Object.entries(h.risks).filter(([, v]) => v.hot).map(([id, v]) => `🔥 ${id}  achilles ${v.achilles.join(",") || "-"}  incidents ${v.incidents.join(",") || "-"}`),
        `Unmapped Achilles crit/high: ${h.unmapped.join(", ") || "none"}`,
      ].join("\n"));
    }
    case "validate": {
      const errors = validate(src);
      return ok({ ok: errors.length === 0, errors }, () => (errors.length ? errors.join("\n") : "valid"), errors.length ? 1 : 0);
    }
    default:
      return { code: cmd ? 2 : 0, stdout: "usage: Cassandra.ts tree|show <Rn|R-NNN>|relations <Rn|R-NNN>|coverage|hot|validate|review|audit-readers [--json] [--observer]", stderr: "" };
  }
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const json = rest.includes("--json");
  const src = loadSources();
  if (cmd === "audit-readers") {
    const { execFileSync } = await import("node:child_process");
    const listed = execFileSync("git", ["-C", CLAUDE, "ls-files", "LIFEOS/*.ts", "LIFEOS/*.tsx", "skills/*.ts", "hooks/*.ts"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      .split("\n").filter((p) => p && !p.includes("node_modules/") && !p.includes("/out/"));
    const files = listed.flatMap((p) => { try { return [{ path: p, text: readFileSync(join(CLAUDE, p), "utf8") }]; } catch { return []; } });
    const bad = auditReaders(files);
    console.log(json ? JSON.stringify({ ok: bad.length === 0, scanned: files.length, readers: bad }, null, 2)
      : bad.length ? bad.map((b) => `${b.path}:${b.line}  ${b.text}`).join("\n") : `clean: ${files.length} files, only Cassandra and its libraries read the register`);
    return bad.length ? 1 : 0;
  }
  if (cmd !== "observe" && cmd !== "review") {
    const r = run(cmd, rest, src);
    if (r.stdout) console.log(r.stdout);
    if (r.stderr) console.error(r.stderr);
    return r.code;
  }
  const emit = (value: unknown, text: () => string) => console.log(scrub(json ? JSON.stringify(value, null, 2) : text()));
  switch (cmd) {
    case "observe":
    case "review": {
      const p = statePath();
      const prev = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, Fingerprint>) : null;
      const r = review(src, prev);
      const { writeEvent, writeEventOnce } = await import("../REPLAY/index");
      let refused = 0;
      for (const e of r.events) {
        const input = {
          source: "cassandra", kind: "security" as const, severity: e.severity, privacy_class: "personal" as const,
          ts: src.now, title: scrub(e.title), summary: scrub(e.summary), dedup_key: e.key,
          meta: Object.fromEntries(Object.entries(e.meta).map(([k, v]) => [k, scrub(v)])),
        };
        const res = e.kind === "change" ? writeEvent(input) : writeEventOnce(input, { windowDays: 1 });
        if (!res.ok) { refused++; console.error(`replay refused ${e.key}: ${res.refused}`); }
      }
      if (refused) return 1;
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, JSON.stringify(r.next, null, 2));
      const alerts = r.events.filter((e) => e.kind !== "change");
      emit({ baseline: r.baseline, changes: r.changes, alerts: alerts.map((e) => ({ kind: e.kind, title: e.title })), overdue: r.overdue }, () => [
        r.baseline ? "baseline recorded" : `${r.changes.length} change(s)`,
        ...alerts.map((e) => `ALERT ${e.title}`),
        `Overdue reviews: ${r.overdue.join(", ") || "none"}`,
      ].join("\n"));
      return 0;
    }
    default:
      console.log("usage: Cassandra.ts tree|show <Rn|R-NNN>|relations <Rn|R-NNN>|coverage|hot|validate|review [--json] [--observer]");
      return cmd ? 2 : 0;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

// resolveLinks is re-exported for callers migrating off TelosRisks (ISC-5).
export { resolveLinks };

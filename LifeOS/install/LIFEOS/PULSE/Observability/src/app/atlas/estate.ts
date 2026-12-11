// The estate as a few sections a person would name (Pulse ISA F44, ISC-859): Code, Workers, Domains, Data, Models,
// Machines and Trust, each a set of Census asset kinds with its own accent, and the facts the Overview draws for each.
// Pure: it takes the /api/atlas snapshot and the /api/atlas/insights metrics and returns numbers, never markup.
// Accents are theme variables only (HALO-13): series 2–6 and 8 mark sections, series 7 (the theme's red) marks Trust.
import { SERIES } from "@/lib/halo-series";
import { kindLabel } from "../../components/cloud/cloud-core";
import { ATLAS_PALETTE, type AtlasAsset, type AtlasEdgeRow, type AtlasObservation } from "./atlas-cloud";

export type SectionKey = "code" | "workers" | "web" | "data" | "models" | "machines" | "trust" | "other";

export interface SectionDef {
  key: SectionKey;
  label: string;
  /** One plain line on what the section holds. */
  blurb: string;
  accent: string;
  kinds: readonly string[];
}

export const SECTIONS: readonly SectionDef[] = [
  { key: "code", label: "Code", blurb: "Projects, repos, code files, workflows and tools", accent: SERIES[1], kinds: ["project", "repo", "code", "workflow", "tool"] },
  { key: "workers", label: "Workers", blurb: "Cloudflare Workers and how they are reached", accent: SERIES[2], kinds: ["worker"] },
  { key: "web", label: "Domains", blurb: "Domains, DNS records and scanned targets", accent: SERIES[5], kinds: ["domain", "dns_record", "target"] },
  { key: "data", label: "Data", blurb: "D1 databases, KV namespaces, R2 buckets, vector indexes", accent: SERIES[3], kinds: ["d1_database", "kv_namespace", "r2_bucket", "vectorize_index"] },
  { key: "models", label: "Models", blurb: "Models in use, where they are read from, registry copies", accent: SERIES[4], kinds: ["model", "model-source", "registry-snapshot"] },
  { key: "machines", label: "Machines", blurb: "Machines, systems, background services and gear", accent: SERIES[7], kinds: ["machine", "system", "service", "device"] },
  { key: "trust", label: "Trust", blurb: "Credentials, capabilities, controls and ingest points", accent: SERIES[6], kinds: ["credential", "capability", "control", "ingest"] },
];
const OTHER: SectionDef = { key: "other", label: "Other", blurb: "Kinds no section holds yet", accent: "var(--slate)", kinds: [] };

const SECTION_OF = new Map<string, SectionDef>(SECTIONS.flatMap((s) => s.kinds.map((k) => [k, s] as const)));
export const sectionOf = (kind: string): SectionDef => SECTION_OF.get(kind) ?? OTHER;
export const sectionByKey = (key: SectionKey): SectionDef => SECTIONS.find((s) => s.key === key) ?? OTHER;
export const kindName = (kind: string): string => kindLabel(ATLAS_PALETTE, kind);

/** A tint step for the n-th kind inside a section, so kinds read as shades of their section's accent. */
export const KIND_SHADES = [100, 72, 50, 34, 24] as const;

/** Edge kinds in words a person reads ("SERVES" → "serves", "DEPENDS_ON" → "depends on"). */
export const edgeWords = (kind: string): string => kind.toLowerCase().replace(/_/g, " ");

/** An asset name with markdown emphasis and code ticks taken out, so a name never draws as raw markdown. */
export function plainName(name: string | null | undefined): string {
  return String(name ?? "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1$2").replace(/\x60/g, "").replace(/\s{2,}/g, " ").trim();
}

const FILE_KIND: Record<string, string> = {
  md: "Markdown", mdx: "Markdown", ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", mjs: "JavaScript", jsx: "JavaScript", json: "JSON", jsonl: "JSON",
  py: "Python", sh: "shell script", zsh: "shell script", yaml: "YAML", yml: "YAML", toml: "TOML", html: "HTML", css: "CSS", swift: "Swift", go: "Go", rs: "Rust",
};

/**
 * A code file as a person reads it: its name without the extension, and what kind of file it is in a word
 * ("src/harbour/notes.md" → { name: "notes", type: "Markdown", folder: "src/harbour" }), so a list never shows a raw file path.
 */
export function displayFile(path: string): { name: string; type: string | null; folder: string } {
  const parts = String(path ?? "").split("/").filter(Boolean);
  const file = parts.pop() ?? "";
  const dot = file.lastIndexOf(".");
  const ext = dot > 0 ? file.slice(dot + 1).toLowerCase() : "";
  const type = ext ? FILE_KIND[ext] ?? ext.toUpperCase() + " file" : null;
  return { name: dot > 0 ? file.slice(0, dot) : file, type, folder: parts.join("/") };
}

/** A code file's name and kind of file in one line ("ISA · Markdown"). */
export const fileWords = (path: string): string => { const f = displayFile(path); return f.type ? f.name + " · " + f.type : f.name; };

/** The last part of a path-like name (a code file), so a list shows the file and not its folders. */
export function fileName(name: string): string {
  const parts = name.split("/").filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1]! : name;
}

const parse = (s: unknown): Record<string, unknown> => {
  if (typeof s !== "string" || !s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export interface KindCount { kind: string; label: string; total: number; active: number; shade: number }
export interface SectionSummary { def: SectionDef; total: number; active: number; kinds: KindCount[] }
export interface Tie { from: SectionKey; to: SectionKey; count: number; kinds: Array<{ kind: string; n: number }> }
export interface Hub { id: number; name: string; kind: string; section: SectionKey; links: number }
export interface CollectorRow { collector: string; assets: number; fresh: number; gone: number; lastSeen: string | null }
export interface MachineRow { name: string; status: string; workloads: number }
export type ModelStatus = "tracks" | "pinned" | "auto-moving" | "stale";
export const MODEL_STATUSES: readonly ModelStatus[] = ["tracks", "pinned", "auto-moving", "stale"];

export interface Estate {
  total: number;
  status: { active: number; stale: number; expired: number; other: number };
  sections: SectionSummary[];
  edges: { live: number; stale: number; kinds: Array<{ kind: string; n: number }> };
  ties: Tie[];
  /** Live links that stay inside one section (a domain owning its DNS records). */
  within: Record<string, number>;
  hubs: Hub[];
  collectors: CollectorRow[];
  machines: MachineRow[];
  models: { inUse: number; uses: Record<ModelStatus, number>; sources: Array<{ name: string; coverage: string }>; behindCopies: number };
  trust: { credentials: number; held: number; capabilities: number; irreversible: number; estateWide: number; ingest: number; untrusted: number; persistent: number; controls: number; blocking: number; advisory: number };
  workers: { live: number; cron: number; workersDev: number; serving: number };
  data: Array<{ kind: string; label: string; n: number }>;
  code: { projects: number; repos: number; files: number; workflows: number; tools: number; projectsWithRepo: number };
  web: { domains: number; zones: number; dns: number; targets: number };
}

/** Every number the Overview draws, from one snapshot. */
export function summarizeEstate(assets: readonly AtlasAsset[], edges: readonly AtlasEdgeRow[], observations: readonly AtlasObservation[]): Estate {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const status = { active: 0, stale: 0, expired: 0, other: 0 };
  const kindTotal = new Map<string, number>(), kindActive = new Map<string, number>();
  for (const a of assets) {
    if (a.status === "active" || a.status === "stale" || a.status === "expired") status[a.status]++;
    else status.other++;
    kindTotal.set(a.kind, (kindTotal.get(a.kind) ?? 0) + 1);
    if (a.status === "active") kindActive.set(a.kind, (kindActive.get(a.kind) ?? 0) + 1);
  }
  const extraKinds = [...kindTotal.keys()].filter((k) => !SECTION_OF.has(k));
  const defs = extraKinds.length ? [...SECTIONS, { ...OTHER, kinds: extraKinds }] : [...SECTIONS];
  const sections: SectionSummary[] = defs.map((def) => {
    const kinds = def.kinds
      .map((kind) => ({ kind, label: kindName(kind), total: kindTotal.get(kind) ?? 0, active: kindActive.get(kind) ?? 0, shade: 100 }))
      .filter((k) => k.total > 0)
      .sort((x, y) => y.total - x.total)
      .map((k, i) => ({ ...k, shade: KIND_SHADES[Math.min(i, KIND_SHADES.length - 1)]! }));
    return { def, kinds, total: kinds.reduce((s, k) => s + k.total, 0), active: kinds.reduce((s, k) => s + k.active, 0) };
  }).filter((s) => s.total > 0 || s.def.key !== "other");

  // links: live and stale, by kind, between sections, and per asset
  const edgeKinds = new Map<string, number>();
  const tieMap = new Map<string, Tie>();
  const within: Record<string, number> = {};
  const degree = new Map<number, number>();
  const runsOn = new Map<number, number>();
  const held = new Set<number>();
  const uses: Record<ModelStatus, number> = { tracks: 0, pinned: 0, "auto-moving": 0, stale: 0 };
  const modelsUsed = new Set<number>();
  const projectRepo = new Set<number>();
  let live = 0, staleEdges = 0;
  for (const e of edges) {
    if (e.status !== "active") { staleEdges++; continue; }
    live++;
    edgeKinds.set(e.kind, (edgeKinds.get(e.kind) ?? 0) + 1);
    const s = byId.get(e.src), d = byId.get(e.dst);
    if (!s || !d) continue;
    degree.set(s.id, (degree.get(s.id) ?? 0) + 1);
    degree.set(d.id, (degree.get(d.id) ?? 0) + 1);
    const a = sectionOf(s.kind).key, b = sectionOf(d.kind).key;
    if (a === b) within[a] = (within[a] ?? 0) + 1;
    else {
      const [from, to] = a < b ? [a, b] : [b, a];
      const key = from + ">" + to;
      const t = tieMap.get(key) ?? { from, to, count: 0, kinds: [] };
      t.count++;
      const k = t.kinds.find((x) => x.kind === e.kind);
      if (k) k.n++; else t.kinds.push({ kind: e.kind, n: 1 });
      tieMap.set(key, t);
    }
    if (e.kind === "RUNS_ON" && d.kind === "machine") runsOn.set(d.id, (runsOn.get(d.id) ?? 0) + 1);
    if (e.kind === "HOLDS" && d.kind === "credential") held.add(d.id);
    if (e.kind === "USES" && d.kind === "model") {
      const st = String(parse(e.attrs).status ?? "pinned") as ModelStatus;
      uses[MODEL_STATUSES.includes(st) ? st : "pinned"]++;
      modelsUsed.add(d.id);
    }
    if ((s.kind === "project" && d.kind === "repo") || (s.kind === "repo" && d.kind === "project")) projectRepo.add(s.kind === "project" ? s.id : d.id);
  }
  const ties = [...tieMap.values()].map((t) => ({ ...t, kinds: t.kinds.sort((x, y) => y.n - x.n) })).sort((x, y) => y.count - x.count);

  const hubs: Hub[] = [...degree.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, 10)
    .map(([id, links]) => { const a = byId.get(id)!; return { id, name: plainName(a.display_name || a.canonical_key), kind: a.kind, section: sectionOf(a.kind).key, links }; });

  const col = new Map<string, CollectorRow>();
  for (const o of observations) {
    const r = col.get(o.collector) ?? { collector: o.collector, assets: 0, fresh: 0, gone: 0, lastSeen: null };
    r.assets++;
    if (o.fresh) r.fresh++; else r.gone++;
    if (!r.lastSeen || o.last_seen > r.lastSeen) r.lastSeen = o.last_seen;
    col.set(o.collector, r);
  }
  const collectors = [...col.values()].sort((x, y) => y.assets - x.assets || x.collector.localeCompare(y.collector));

  const of = (kind: string) => assets.filter((a) => a.kind === kind);
  const activeOf = (kind: string) => of(kind).filter((a) => a.status === "active");
  const machines = of("machine")
    .map((m) => ({ name: plainName(m.display_name || m.canonical_key), status: m.status, workloads: runsOn.get(m.id) ?? 0 }))
    .sort((x, y) => y.workloads - x.workloads || x.name.localeCompare(y.name));

  const caps = activeOf("capability").map((a) => parse(a.attrs));
  const ingest = activeOf("ingest").map((a) => parse(a.attrs));
  const controls = activeOf("control").map((a) => parse(a.attrs));
  const workerAttrs = activeOf("worker").map((a) => parse(a.attrs));
  const servedWorkers = new Set<number>();
  for (const e of edges) if (e.status === "active" && e.kind === "SERVES" && byId.get(e.src)?.kind === "worker") servedWorkers.add(e.src);

  return {
    total: assets.length,
    status,
    sections,
    edges: { live, stale: staleEdges, kinds: [...edgeKinds.entries()].map(([kind, n]) => ({ kind, n })).sort((x, y) => y.n - x.n) },
    ties,
    within,
    hubs,
    collectors,
    machines,
    models: {
      inUse: modelsUsed.size,
      uses,
      sources: of("model-source").map((a) => ({ name: a.display_name, coverage: String(parse(a.attrs).coverage ?? "unreadable") })),
      behindCopies: activeOf("registry-snapshot").filter((a) => Array.isArray(parse(a.attrs).behind) && (parse(a.attrs).behind as unknown[]).length > 0).length,
    },
    trust: {
      credentials: activeOf("credential").length,
      held: held.size,
      capabilities: caps.length,
      irreversible: caps.filter((c) => c.reversible === false).length,
      estateWide: caps.filter((c) => c.blast === "estate").length,
      ingest: ingest.length,
      untrusted: ingest.filter((i) => i.trust === "untrusted").length,
      persistent: ingest.filter((i) => i.persists === true).length,
      controls: controls.length,
      blocking: controls.filter((c) => c.mode === "blocking").length,
      advisory: controls.filter((c) => c.mode === "advisory").length,
    },
    workers: {
      live: workerAttrs.length,
      cron: workerAttrs.filter((w) => w.cron === true).length,
      workersDev: workerAttrs.filter((w) => w.workers_dev === true).length,
      serving: servedWorkers.size,
    },
    data: ["d1_database", "kv_namespace", "r2_bucket", "vectorize_index"].map((kind) => ({ kind, label: kindName(kind), n: activeOf(kind).length })),
    code: {
      projects: activeOf("project").length,
      repos: activeOf("repo").length,
      files: activeOf("code").length,
      workflows: activeOf("workflow").length,
      tools: activeOf("tool").length,
      projectsWithRepo: activeOf("project").filter((p) => projectRepo.has(p.id)).length,
    },
    web: {
      domains: activeOf("domain").length,
      zones: activeOf("domain").filter((d) => parse(d.attrs).is_zone === true).length,
      dns: activeOf("dns_record").length,
      targets: activeOf("target").length,
    },
  };
}

/** What a lifecycle event says, in words ("active->stale" → "went stale"). */
export function eventWords(event: string): { words: string; tone: ChangeGroup["tone"] } {
  if (event === "new") return { words: "first seen", tone: "new" };
  const [from, to] = event.split("->");
  if (to === "stale") return { words: "went stale", tone: "stale" };
  if (to === "expired") return { words: "expired", tone: "expired" };
  if (to === "active") return { words: from === "expired" ? "came back after expiring" : "came back", tone: "back" };
  return { words: event.replace(/->/g, " to ").replace(/_/g, " "), tone: "other" };
}

export interface ChangeGroup { day: string; tone: "new" | "stale" | "expired" | "back" | "other"; words: string; kind: string; names: string[]; at: string }

/**
 * Lifecycle events, and assets first seen since `since` (an ISO time, when given), grouped by day, what happened and
 * kind, newest first, so 48 files expiring together read as one line.
 */
export function groupChanges(
  lifecycle: ReadonlyArray<{ asset_id: number; event: string; at: string; detail: string }>,
  assets: readonly AtlasAsset[],
  since?: string,
): ChangeGroup[] {
  const byId = new Map(assets.map((a) => [a.id, a]));
  const groups = new Map<string, ChangeGroup>();
  const arrivals = since ? assets.filter((a) => a.first_observed_at >= since).map((a) => ({ asset_id: a.id, event: "new", at: a.first_observed_at, detail: a.display_name })) : [];
  for (const l of [...lifecycle, ...arrivals].sort((x, y) => y.at.localeCompare(x.at))) {
    const a = byId.get(l.asset_id);
    const kind = a?.kind ?? "asset";
    const { words, tone } = eventWords(l.event);
    const day = l.at.slice(0, 10);
    const key = day + "|" + l.event + "|" + kind;
    const g = groups.get(key) ?? { day, tone, words, kind, names: [], at: l.at };
    g.names.push(plainName(a?.display_name || l.detail || "an asset"));
    groups.set(key, g);
  }
  return [...groups.values()];
}

/**
 * A model source's coverage note in plain words: file lists, paths and timestamps out, "(s)" plurals read properly.
 * "12 repo(s) scanned; 3 catalog file(s) skipped (8+ ids): ~/code/…" → "12 repos scanned · 3 catalog files skipped".
 */
export function plainCoverage(detail: string | null | undefined): string {
  const text = String(detail ?? "");
  return text
    .split(/;\s*/)
    .map((part) => part
      .replace(/\s*\([^)]*\bids?\)\s*:.*$/i, "")
      .replace(/:\s*(?:~\/|\/|[A-Z]+\/)\S.*$/, "")
      .replace(/(\d+)((?:\s+[\w-]+)+?)\(s\)/g, (_m, n: string, w: string) => n + w + (n === "1" ? "" : "s"))
      .replace(/\(s\)/g, "s")
      .replace(/(\d{4}-\d{2}-\d{2})T[\d:.]+Z/g, "$1")
      .trim())
    .filter(Boolean)
    .join(" · ");
}

/** The AI narrative's inline code ticks as separate parts, so the page draws them as quiet chips, never as backticks. */
export function narrativeParts(text: string): Array<{ code: boolean; text: string }> {
  const out: Array<{ code: boolean; text: string }> = [];
  const re = /\x60([^\x60\n]+)\x60/g;
  let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ code: false, text: text.slice(last, m.index) });
    out.push({ code: true, text: m[1]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ code: false, text: text.slice(last) });
  return out.map((p) => (p.code ? p : { code: false, text: p.text.replace(/\*\*([^*]+)\*\*/g, "$1") }));
}

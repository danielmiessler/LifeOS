// Risk relations as a cloud graph (Cassandra ISA ISC-42, Pulse ISA ISC-545). Pure: turns the
// /api/cassandra/relations payload into what the shared GraphCloud renderer draws, coloured by the
// system each node belongs to, and says where each node opens.
import { makePalette, type CloudEdge, type CloudGraph, type CloudLayout, type CloudNode } from "@/components/cloud/cloud-core";
import { SERIES } from "@/lib/halo-series";

export type RelKind = "life" | "estate" | "finding" | "question" | "playbook" | "incident" | "asset" | "control" | "work" | "more";
export interface RelNode { id: string; kind: RelKind; title: string; tone?: string; url?: string; resolves?: boolean }
export interface RelEdge { from: string; to: string; rel: string }
export interface Relations { center: string; nodes: RelNode[]; edges: RelEdge[] }

export interface RiskCloudNode extends CloudNode { kind: RelKind; tone?: string; href?: string; external: boolean; resolves?: boolean; raw: string }

/** One colour per system, so the cloud reads as "which parts of LifeOS touch this risk".
 *  The systems are the cloud's clusters, so they take series colours from lib/halo-series.ts
 *  (WebGL cannot read CSS variables). Achilles findings stay flare: they are live vulnerabilities,
 *  the one alarm in this graph. Pewter for anything else. */
export const RISK_PALETTE = makePalette([
  { key: "life", label: "Scenario", dir: "scenarios/", short: "SCN", color: SERIES[0] },
  { key: "estate", label: "Register", dir: "register/", short: "REG", color: SERIES[3] },
  { key: "finding", label: "Achilles", dir: "achilles/", short: "ACH", color: "var(--flare)" },
  { key: "more", label: "Achilles", dir: "achilles/", short: "ACH", color: "var(--flare)" },
  { key: "question", label: "Socrates", dir: "socrates/", short: "SOC", color: SERIES[4] },
  { key: "asset", label: "Atlas", dir: "atlas/", short: "ATL", color: SERIES[1] },
  { key: "work", label: "Work board", dir: "work/", short: "WRK", color: SERIES[7] },
  { key: "playbook", label: "Aegis playbook", dir: "aegis/", short: "PBK", color: SERIES[2] },
  { key: "incident", label: "Aegis incident", dir: "incidents/", short: "INC", color: SERIES[6] },
  { key: "control", label: "Posture", dir: "posture/", short: "CTL", color: SERIES[5] },
], "var(--pewter)");

export const RISK_LAYOUT: CloudLayout = {
  drawnEdges: (edges) => edges,
  layoutEdges: (edges) => edges,
  distance: { "rolls up": 26, finding: 16, "tracked in": 12, "named in": 18, exposes: 18, "watched by": 20, "answered by": 20, "prevented by": 20, incident: 20 },
  strength: { "rolls up": 0.3, finding: 0.25, "tracked in": 0.35 },
  defaultDistance: 20,
  defaultStrength: 0.2,
  quietKinds: new Set<string>(),
};

const SEVERITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
/** Findings beyond this many per register row fold into one "+N more" node that opens Achilles. */
export const FINDINGS_PER_ROW = 12;

/** Where a node opens: its own Pulse page, or the GitHub issue for work. */
export function hrefFor(n: RelNode): string | undefined {
  switch (n.kind) {
    case "life": return `/risk?tab=scenarios&risk=${encodeURIComponent(n.id)}`;
    case "estate": return `/risk?tab=register&risk=${encodeURIComponent(n.id)}`;
    case "finding": return `/achilles?risk=${encodeURIComponent(n.id)}`;
    case "more": return `/achilles?risk=${encodeURIComponent(n.id.replace(/^more:/, ""))}`;
    case "question": return `/socrates?question=${encodeURIComponent(n.id)}`;
    case "asset": return n.resolves === false ? undefined : `/atlas?asset=${encodeURIComponent(n.id.replace(/^asset:/, ""))}`;
    case "control": return "/security";
    case "work": return n.url;
    default: return undefined;
  }
}

/** The display id a node shows in lists and its focus card. */
export const shortId = (n: { id: string }) => n.id.replace(/^(asset|playbook):/, "");

/** Fold a long tail of findings per register row, keeping the most severe. */
export function foldFindings(r: Relations, per = FINDINGS_PER_ROW): Relations {
  const byId = new Map(r.nodes.map((n) => [n.id, n]));
  const drop = new Set<string>();
  const extra: RelNode[] = [];
  const extraEdges: RelEdge[] = [];
  const parents = new Map<string, string[]>();
  for (const e of r.edges) if (e.rel === "finding" && byId.get(e.to)?.kind === "finding") (parents.get(e.from) ?? parents.set(e.from, []).get(e.from)!).push(e.to);
  // a finding that leads to a work issue always stays, so the work it is tracked in stays joined
  const tracked = new Set(r.edges.filter((e) => e.rel === "tracked in").map((e) => e.from));
  for (const [parent, ids] of parents) {
    if (ids.length <= per) continue;
    const ranked = [...ids].sort((a, b) => (SEVERITY_RANK[byId.get(a)?.tone ?? ""] ?? 9) - (SEVERITY_RANK[byId.get(b)?.tone ?? ""] ?? 9) || a.localeCompare(b));
    const order = [...ranked.filter((id) => tracked.has(id)), ...ranked.filter((id) => !tracked.has(id))];
    const keep = new Set(order.slice(0, Math.max(per, ranked.filter((id) => tracked.has(id)).length)));
    const folded = ranked.filter((id) => !keep.has(id));
    for (const id of folded) drop.add(id);
    const moreId = `more:${parent}`;
    extra.push({ id: moreId, kind: "more", title: `+${folded.length} more findings`, tone: "more" });
    extraEdges.push({ from: parent, to: moreId, rel: "finding" });
  }
  if (!drop.size) return r;
  // a work issue joined only through dropped findings goes with them
  const edges = [...r.edges.filter((e) => !drop.has(e.from) && !drop.has(e.to)), ...extraEdges];
  const linked = new Set(edges.flatMap((e) => [e.from, e.to]));
  const nodes = [...r.nodes.filter((n) => !drop.has(n.id) && (n.id === r.center || linked.has(n.id))), ...extra];
  return { center: r.center, nodes, edges };
}

/** The cloud graph GraphCloud draws, with each node's degree as its weight. */
export function buildRiskGraph(r: Relations): CloudGraph<RiskCloudNode> {
  const folded = foldFindings(r);
  const degree = new Map<string, number>();
  for (const e of folded.edges) for (const id of [e.from, e.to]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const nodes: RiskCloudNode[] = folded.nodes.map((n) => ({
    id: n.id, raw: shortId(n), title: n.kind === "work" ? `${n.id} ${n.title}` : n.kind === "life" || n.kind === "estate" ? `${n.id} ${n.title}` : n.title,
    type: n.kind, kind: n.kind, tags: n.tone ? [n.tone] : [], tone: n.tone, resolves: n.resolves,
    backlinkCount: (degree.get(n.id) ?? 0) + (n.id === folded.center ? 6 : 0),
    href: hrefFor(n), external: n.kind === "work",
  }));
  const edges: CloudEdge[] = folded.edges.map((e) => ({ source: e.from, target: e.to, kind: e.rel }));
  return { nodes, edges };
}

/** Counts per system for the legend under the cloud, in palette order. */
export function systemCounts(nodes: ReadonlyArray<{ kind: RelKind; title: string }>): Array<{ key: RelKind; label: string; color: string; n: number }> {
  const out: Array<{ key: RelKind; label: string; color: string; n: number }> = [];
  for (const k of RISK_PALETTE.kinds) {
    if (k.key === "more") continue;
    let n = nodes.filter((x) => x.kind === k.key).length;
    if (k.key === "finding") for (const m of nodes.filter((x) => x.kind === "more")) n += Number(m.title.match(/\+(\d+)/)?.[1] ?? 0);
    if (n) out.push({ key: k.key as RelKind, label: k.label, color: k.color, n });
  }
  return out;
}

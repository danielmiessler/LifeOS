#!/usr/bin/env bun
/**
 * @version 1.0.3.10
 */
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * KnowledgeGraph — Associative graph navigation over LifeOS's knowledge archive
 *
 * Builds an in-memory graph from KNOWLEDGE/ markdown files using frontmatter tags,
 * wikilinks, and `related:` fields. Enables BFS traversal and related-note queries.
 * NO persistent storage — computed fresh from files at query time.
 *
 * Commands:
 *   traverse <slug>              BFS from slug, show connected notes (default: 2 hops)
 *   traverse <slug> --hops 3     BFS with configurable depth
 *   related <slug>               Show directly connected notes (1 hop)
 *   stats                        Graph summary: nodes, edges, clusters, hubs
 *   hubs                         Top 10 most-connected notes
 *   find <tag>                   Find all notes with a specific tag
 *   ties <slug> [--json]         A note's dated, sourced ties (funded, paid, employs…) in date order, both directions
 *   connect <a> <b> [--hops N]   Shortest chains of typed links between two notes, each step with its date and record
 *   tie <from> <type> <to> --date D --source S [--until D] [--confidence high|medium|low] [--amount "..."]
 *                                Record one tie on the <from> note (both notes must exist)
 *
 * Examples:
 *   bun KnowledgeGraph.ts traverse karpathy
 *   bun KnowledgeGraph.ts traverse mempalace --hops 3
 *   bun KnowledgeGraph.ts related andrej-karpathy
 *   bun KnowledgeGraph.ts stats
 *   bun KnowledgeGraph.ts hubs
 *   bun KnowledgeGraph.ts find architecture
 */

import { parseArgs } from "util";
import * as fs from "fs";
import * as path from "path";
import { atomicWrite, withLock } from "./lib/Boundary";
import { getLifeosDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { ALL_DIRS, TIE_INVERSE, TIE_RELATIONS, addTie, isTie, parseNote, relatedEntries, type RelatedEntry } from "./KnowledgeSchema.ts"; // public PR #2149, @Bowlerjim; PR #2143, @joecoxtech

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


// ============================================================================
// Configuration
// ============================================================================

const LIFEOS_DIR = getLifeosDir();
const KNOWLEDGE_DIR = path.join(LIFEOS_DIR, "MEMORY", "KNOWLEDGE");
// All six note types (kb-v3 CANONICAL_TYPES). Using KnowledgeSchema.ALL_DIRS as the single
// source prevents drift where Books or Blogs notes would be invisible to the graph (public PR #2149, @Bowlerjim).
const DOMAINS = ALL_DIRS;
const SKIP_FILES = new Set(["_index.md", "_schema.md", "_log.md"]);

// ============================================================================
// Types
// ============================================================================

interface GraphNode {
  slug: string;
  domain: string;
  title: string;
  type: string;
  tags: string[];
}

interface GraphEdge {
  from: string;
  to: string;
  weight: number;
  edgeType: "tag" | "wikilink" | "related";
  label?: string;
  /** Set on a tie edge: when it held and the record it rests on. */
  tie?: Pick<RelatedEntry, "date" | "until" | "source" | "confidence" | "amount">;
}

interface KnowledgeGraph {
  nodes: Map<string, GraphNode>;
  keysBySlug: Map<string, string[]>;
  edges: GraphEdge[];
  adjacency: Map<string, GraphEdge[]>;
}

interface TraversalNode {
  node: GraphNode;
  hop: number;
  cumulativeWeight: number;
  viaEdge?: GraphEdge;
}

// ============================================================================
// Frontmatter & Content Parsing
// ============================================================================

function parseFrontmatter(content: string): Record<string, any> {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  const result: Record<string, any> = {};
  const lines = match[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Skip indented lines — they belong to the block-list/nested value of the key
    // that introduced them (consumed via the lookahead below).
    if (line.startsWith("  ") || line.startsWith("\t")) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.substring(0, colonIdx).trim();
    let value: any = line.substring(colonIdx + 1).trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      value = value
        .slice(1, -1)
        .split(",")
        .map((s: string) => s.trim().replace(/['"]/g, ""))
        .filter((s: string) => s.length > 0);
    } else if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    } else if (value.length === 0) {
      // Empty scalar → possible YAML block-list. Collect following indented
      // "- item" scalar entries (e.g. a `related:` or `tags:` block list) that
      // the old parser silently dropped. Skip typed object items like
      // "- slug: x" / "type: y" (they contain ":") — extractRelated owns the
      // kb-v3 typed `related:` shape; leaving value "" preserves that.
      const items: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j];
        if (next.trim().length === 0) continue; // tolerate blank lines in the block
        if (!next.startsWith("  ") && !next.startsWith("\t")) break; // dedent ends it
        const m = next.trim().match(/^-\s+(.*)$/);
        if (!m) continue;
        const item = m[1].trim().replace(/['"]/g, "");
        if (item.length > 0 && !item.includes(":")) items.push(item);
      }
      if (items.length > 0) value = items;
    }
    result[key] = value;
  }
  return result;
}

function extractWikilinks(content: string): string[] {
  // Strip frontmatter before scanning for wikilinks
  const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "");
  const links: string[] = [];
  const regex = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
  let match;
  while ((match = regex.exec(body)) !== null) {
    const raw = match[1].trim();
    if (raw && !raw.startsWith("_")) links.push(raw);
  }
  return links;
}

/** A note's `related:` entries, through the one parser in KnowledgeSchema (ties keep their date and source). */
function extractRelated(content: string): RelatedEntry[] {
  const parsed = parseNote(content);
  return parsed.hadFrontmatter && !parsed.malformed ? relatedEntries(parsed) : [];
}

// ============================================================================
// Graph Construction
// ============================================================================

function realArchiveRoot(): string | undefined {
  try { return fs.realpathSync(KNOWLEDGE_DIR); } catch { return undefined; }
}

function archiveDomain(root: string, domain: string): string | undefined {
  const directory = path.join(root, domain);
  try {
    if (fs.lstatSync(directory).isDirectory() && fs.realpathSync(directory) === directory) return directory;
  } catch { /* Missing or inaccessible domain. */ }
  return undefined;
}

function regularNotePath(directory: string, name: string): string | undefined {
  const file = path.join(directory, name);
  try {
    if (fs.lstatSync(file).isFile() && fs.realpathSync(file) === file) return file;
  } catch { /* Missing or inaccessible note. */ }
  return undefined;
}

function readRegularNote(file: string): { content: string; mode: number } {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || fs.realpathSync(file) !== file) throw new Error("note is outside its archive domain or is not a regular file");
    const current = fs.lstatSync(file);
    if (stat.dev !== current.dev || stat.ino !== current.ino) throw new Error("archive note changed while opening");
    return { content: fs.readFileSync(fd, "utf-8"), mode: stat.mode & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

function splitReference(reference: string): { domain: string | undefined; slug: string } | undefined {
  const slash = reference.indexOf("/");
  if (slash < 0) return { domain: undefined, slug: reference };
  const domain = DOMAINS.find(name => name.toLowerCase() === reference.slice(0, slash).toLowerCase());
  const slug = reference.slice(slash + 1);
  if (domain && slug && !slug.includes("/")) return { domain, slug };
  return undefined;
}

function referenceKeys(graph: KnowledgeGraph, reference: string): string[] {
  const parsed = splitReference(reference);
  if (!parsed) return [];
  if (!parsed.domain) return graph.keysBySlug.get(parsed.slug) ?? [];
  const key = `${parsed.domain}/${parsed.slug}`;
  return graph.nodes.has(key) ? [key] : [];
}

function displaySlug(graph: KnowledgeGraph, key: string): string {
  const slug = graph.nodes.get(key)!.slug;
  return graph.keysBySlug.get(slug)?.length === 1 ? slug : key;
}

function buildGraph(): KnowledgeGraph {
  const nodes = new Map<string, GraphNode>();
  const keysBySlug = new Map<string, string[]>();
  const links = new Map<string, { wikilinks: string[]; related: RelatedEntry[] }>();
  const edges: GraphEdge[] = [];
  const adjacency = new Map<string, GraphEdge[]>();

  const graph = { nodes, keysBySlug, edges, adjacency };
  const root = realArchiveRoot();
  if (!root) return graph;

  // Phase 1: Collect all nodes
  for (const domain of DOMAINS) {
    const domainDir = archiveDomain(root, domain);
    if (!domainDir) continue;

    for (const entry of fs.readdirSync(domainDir)) {
      if (SKIP_FILES.has(entry) || !entry.endsWith(".md")) continue;
      const fullPath = regularNotePath(domainDir, entry);
      if (!fullPath) continue;
      const slug = entry.replace(/\.md$/, "");
      const { content } = readRegularNote(fullPath);
      const fm = parseFrontmatter(content);

      const tags = Array.isArray(fm.tags)
        ? fm.tags.map((t: string) => t.trim().toLowerCase())
        : typeof fm.tags === "string"
          ? fm.tags
              .split(",")
              .map((t: string) => t.trim().replace(/['"]/g, "").toLowerCase())
              .filter((t: string) => t.length > 0)
          : [];

      const key = `${domain}/${slug}`;
      if (!keysBySlug.has(slug)) keysBySlug.set(slug, []);
      keysBySlug.get(slug)!.push(key);
      links.set(key, { wikilinks: extractWikilinks(content), related: extractRelated(content) });
      nodes.set(key, {
        slug,
        domain,
        title: fm.title || slug,
        type: fm.type || "unknown",
        tags,
      });
    }
  }

  // Helper to ensure adjacency list exists
  function ensureAdj(slug: string): void {
    if (!adjacency.has(slug)) adjacency.set(slug, []);
  }

  // Phase 2: Build edges from wikilinks and related fields
  for (const [slug, { wikilinks, related }] of links) {
    // Link unqualified references only when there is exactly one matching note.
    for (const reference of wikilinks) {
      const targets = referenceKeys(graph, reference);
      if (targets.length !== 1 || targets[0] === slug) continue;
      const target = targets[0]!;
      const edge: GraphEdge = {
        from: slug,
        to: target,
        weight: 3,
        edgeType: "wikilink",
      };
      edges.push(edge);
      ensureAdj(slug);
      adjacency.get(slug)!.push(edge);
    }

    // Related field edges
    for (const rel of related) {
      const targets = referenceKeys(graph, rel.slug);
      if (targets.length !== 1 || targets[0] === slug) continue;
      const edge: GraphEdge = {
        from: slug,
        to: targets[0]!,
        weight: 5,
        edgeType: "related",
        label: rel.type,
      };
      if (isTie(rel.type)) edge.tie = { date: rel.date, until: rel.until, source: rel.source, confidence: rel.confidence, amount: rel.amount };
      edges.push(edge);
      ensureAdj(slug);
      adjacency.get(slug)!.push(edge);
    }
  }

  // Phase 3: Tag co-occurrence edges
  // Build tag -> slugs index
  const tagIndex = new Map<string, string[]>();
  for (const [slug, node] of nodes) {
    for (const tag of node.tags) {
      if (!tagIndex.has(tag)) tagIndex.set(tag, []);
      tagIndex.get(tag)!.push(slug);
    }
  }

  // For each pair of notes sharing tags, create one edge per shared tag
  // To avoid O(n^2) explosion on popular tags, cap tag group size
  const TAG_GROUP_CAP = 50;
  const tagEdgeSet = new Set<string>(); // track "from|to|tag" to deduplicate

  for (const [tag, slugs] of tagIndex) {
    if (slugs.length < 2) continue;
    const group = slugs.length > TAG_GROUP_CAP ? slugs.slice(0, TAG_GROUP_CAP) : slugs;
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        // Create bidirectional tag edges, but deduplicate
        const keyAB = `${a}|${b}|${tag}`;
        const keyBA = `${b}|${a}|${tag}`;
        if (tagEdgeSet.has(keyAB)) continue;
        tagEdgeSet.add(keyAB);
        tagEdgeSet.add(keyBA);

        const edgeAB: GraphEdge = {
          from: a,
          to: b,
          weight: 1,
          edgeType: "tag",
          label: tag,
        };
        const edgeBA: GraphEdge = {
          from: b,
          to: a,
          weight: 1,
          edgeType: "tag",
          label: tag,
        };
        edges.push(edgeAB, edgeBA);
        ensureAdj(a);
        ensureAdj(b);
        adjacency.get(a)!.push(edgeAB);
        adjacency.get(b)!.push(edgeBA);
      }
    }
  }

  return graph;
}

// ============================================================================
// Slug Resolution (exact match, then fuzzy)
// ============================================================================

function resolveSlug(graph: KnowledgeGraph, query: string): string | null {
  const q = query.toLowerCase();
  let candidates = referenceKeys(graph, query);
  if (!candidates.length) candidates = referenceKeys(graph, q);
  if (!candidates.length && !query.includes("/")) {
    // Preserve the shortest fuzzy match, but refuse a collision on that slug.
    const best = [...graph.keysBySlug.keys()]
      .filter(slug => slug.includes(q))
      .sort((a, b) => a.length - b.length)[0];
    if (best) candidates = referenceKeys(graph, best);
  }

  if (candidates.length > 1) {
    console.error(`"${query}" is ambiguous. Use a qualified name: ${candidates.join(", ")}`);
    process.exit(1);
  }
  return candidates[0] ?? null;
}

// ============================================================================
// BFS Traversal
// ============================================================================

function traverse(
  graph: KnowledgeGraph,
  startSlug: string,
  maxHops: number
): TraversalNode[] {
  const visited = new Set<string>();
  const result: TraversalNode[] = [];
  const startNode = graph.nodes.get(startSlug);
  if (!startNode) return result;

  // BFS queue: [slug, hop, cumulativeWeight, viaEdge]
  const queue: Array<[string, number, number, GraphEdge | undefined]> = [
    [startSlug, 0, 0, undefined],
  ];
  visited.add(startSlug);

  while (queue.length > 0) {
    const [currentSlug, hop, cumWeight, viaEdge] = queue.shift()!;
    const currentNode = graph.nodes.get(currentSlug);
    if (!currentNode) continue;

    result.push({ node: currentNode, hop, cumulativeWeight: cumWeight, viaEdge });

    if (hop >= maxHops) continue;

    // Get outgoing edges, deduplicate targets, pick highest-weight edge per target
    const outgoing = graph.adjacency.get(currentSlug) || [];
    const bestEdgePerTarget = new Map<string, GraphEdge>();
    for (const edge of outgoing) {
      if (visited.has(edge.to)) continue;
      const existing = bestEdgePerTarget.get(edge.to);
      if (!existing || edge.weight > existing.weight) {
        bestEdgePerTarget.set(edge.to, edge);
      }
    }

    // Sort by weight descending for BFS priority
    const sorted = [...bestEdgePerTarget.entries()].sort(
      (a, b) => b[1].weight - a[1].weight
    );

    for (const [target, edge] of sorted) {
      if (visited.has(target)) continue;
      visited.add(target);
      queue.push([target, hop + 1, cumWeight + edge.weight, edge]);
    }
  }

  return result;
}

// ============================================================================
// Output Helpers
// ============================================================================

function edgeDescription(edge: GraphEdge): string {
  switch (edge.edgeType) {
    case "tag":
      return `tag:${edge.label}`;
    case "wikilink":
      return "wikilink";
    case "related":
      return `related:${edge.label || "related"}`;
  }
}

// ============================================================================
// Commands
// ============================================================================

function cmdTraverse(query: string, maxHops: number): void {
  const graph = buildGraph();
  const slug = resolveSlug(graph, query);

  if (!slug) {
    console.error(`Slug not found: "${query}"`);
    // Suggest close matches
    const suggestions: string[] = [];
    const q = query.toLowerCase();
    for (const s of graph.nodes.keys()) {
      if (s.includes(q.substring(0, Math.min(q.length, 5)))) {
        suggestions.push(s);
      }
    }
    if (suggestions.length > 0) {
      console.error(`\n  Did you mean:`);
      for (const s of suggestions.slice(0, 5)) {
        const node = graph.nodes.get(s)!;
        console.error(`    ${s} -- "${node.title}"`);
      }
    }
    process.exit(1);
  }

  const startNode = graph.nodes.get(slug)!;
  const results = traverse(graph, slug, maxHops);

  console.log(
    `\n\u{1F5FA}\uFE0F  Knowledge Graph Traversal: "${displaySlug(graph, slug)}"`
  );
  console.log("\u2500".repeat(50));
  console.log(
    `\n\u{1F4CD} START: ${displaySlug(graph, slug)} -- "${startNode.title}" (${startNode.type})`
  );

  // Group by hop
  const byHop = new Map<number, TraversalNode[]>();
  for (const r of results) {
    if (r.hop === 0) continue; // Skip start node
    if (!byHop.has(r.hop)) byHop.set(r.hop, []);
    byHop.get(r.hop)!.push(r);
  }

  for (const [hop, nodes] of [...byHop.entries()].sort((a, b) => a[0] - b[0])) {
    const label = hop === 1 ? "Hop 1 (direct connections)" : `Hop ${hop}`;
    console.log(`\n  ${label}:`);

    // Sort by cumulative weight descending
    nodes.sort((a, b) => b.cumulativeWeight - a.cumulativeWeight);

    for (const r of nodes) {
      const via = r.viaEdge ? ` via ${edgeDescription(r.viaEdge)}` : "";
      console.log(
        `    -> ${displaySlug(graph, `${r.node.domain}/${r.node.slug}`)} (${r.node.type})${via} [weight: ${r.viaEdge?.weight || 0}]`
      );
    }
  }

  const totalTraversed = results.length;
  const maxHopReached = byHop.size > 0 ? Math.max(...byHop.keys()) : 0;
  console.log("\n" + "\u2500".repeat(50));
  console.log(
    `Traversed ${totalTraversed} nodes across ${maxHopReached} hops from ${graph.nodes.size} total nodes.`
  );
}

function cmdRelated(query: string): void {
  const graph = buildGraph();
  const slug = resolveSlug(graph, query);

  if (!slug) {
    console.error(`Slug not found: "${query}"`);
    process.exit(1);
  }

  const startNode = graph.nodes.get(slug)!;
  const results = traverse(graph, slug, 1);

  console.log(`\n\u{1F517} Related Notes: "${displaySlug(graph, slug)}"`);
  console.log("\u2500".repeat(50));
  console.log(
    `\n  Source: ${startNode.title} (${startNode.domain}/${startNode.type})`
  );
  console.log(`  Tags: [${startNode.tags.join(", ")}]\n`);

  const directConnections = results.filter((r) => r.hop === 1);

  if (directConnections.length === 0) {
    console.log("  No direct connections found.");
    console.log("\u2500".repeat(50));
    return;
  }

  // Group by edge type
  const byType = new Map<string, TraversalNode[]>();
  for (const r of directConnections) {
    const type = r.viaEdge?.edgeType || "unknown";
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type)!.push(r);
  }

  const typeOrder = ["related", "wikilink", "tag"];
  for (const type of typeOrder) {
    const group = byType.get(type);
    if (!group || group.length === 0) continue;

    const header =
      type === "related"
        ? "Typed relationships"
        : type === "wikilink"
          ? "Wikilink references"
          : "Tag co-occurrence";

    console.log(`  ${header}:`);
    group.sort((a, b) => b.cumulativeWeight - a.cumulativeWeight);
    for (const r of group) {
      const label = r.viaEdge?.label ? ` (${r.viaEdge.label})` : "";
      console.log(
        `    -> ${r.node.domain}/${r.node.slug} -- "${r.node.title}"${label}`
      );
    }
    console.log();
  }

  console.log("\u2500".repeat(50));
  console.log(`${directConnections.length} direct connections.`);
}

function cmdStats(): void {
  const graph = buildGraph();

  // Domain counts
  const domainCounts: Record<string, number> = {};
  for (const node of graph.nodes.values()) {
    domainCounts[node.domain] = (domainCounts[node.domain] || 0) + 1;
  }

  // Edge type counts
  const edgeTypeCounts: Record<string, number> = {};
  for (const edge of graph.edges) {
    edgeTypeCounts[edge.edgeType] = (edgeTypeCounts[edge.edgeType] || 0) + 1;
  }

  // Average connections per node
  const totalConnections = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (!totalConnections.has(edge.from))
      totalConnections.set(edge.from, new Set());
    totalConnections.get(edge.from)!.add(edge.to);
    if (!totalConnections.has(edge.to))
      totalConnections.set(edge.to, new Set());
    totalConnections.get(edge.to)!.add(edge.from);
  }

  const connectedNodes = [...totalConnections.entries()].filter(
    ([, s]) => s.size > 0
  );
  const avgConnections =
    connectedNodes.length > 0
      ? (
          connectedNodes.reduce((acc, [, s]) => acc + s.size, 0) /
          graph.nodes.size
        ).toFixed(1)
      : "0.0";

  // Most connected node
  let mostConnectedSlug = "";
  let mostConnectedCount = 0;
  for (const [slug, conns] of totalConnections) {
    if (conns.size > mostConnectedCount) {
      mostConnectedCount = conns.size;
      mostConnectedSlug = slug;
    }
  }

  // Isolated nodes (no connections at all)
  const isolatedNodes: string[] = [];
  for (const slug of graph.nodes.keys()) {
    if (!totalConnections.has(slug) || totalConnections.get(slug)!.size === 0) {
      isolatedNodes.push(slug);
    }
  }

  // Tag clusters (tags with 2+ notes)
  const tagIndex = new Map<string, number>();
  for (const node of graph.nodes.values()) {
    for (const tag of node.tags) {
      tagIndex.set(tag, (tagIndex.get(tag) || 0) + 1);
    }
  }
  const tagClusters = [...tagIndex.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1]);

  console.log("\n\u{1F4CA} Knowledge Graph Statistics");
  console.log("\u2500".repeat(50));

  const domainStr = DOMAINS.map(
    (d) => `${d}: ${domainCounts[d] || 0}`
  ).join(", ");
  console.log(`  Nodes: ${graph.nodes.size} (${domainStr})`);

  const edgeStr = ["tag", "wikilink", "related"]
    .map((t) => `${t}: ${edgeTypeCounts[t] || 0}`)
    .join(", ");
  console.log(`  Edges: ${graph.edges.length} (${edgeStr})`);

  console.log(`  Avg connections per node: ${avgConnections}`);

  if (mostConnectedSlug) {
    console.log(
      `  Most connected: "${displaySlug(graph, mostConnectedSlug)}" (${mostConnectedCount} edges)`
    );
  }

  console.log(
    `  Isolated nodes: ${isolatedNodes.length} (no connections)`
  );

  if (tagClusters.length > 0) {
    const clusterStr = tagClusters
      .slice(0, 10)
      .map(([tag, count]) => `${tag} (${count} notes)`)
      .join(", ");
    console.log(`  Tag clusters: ${clusterStr}`);
  }

  console.log("\u2500".repeat(50));
}

function cmdHubs(): void {
  const graph = buildGraph();

  // Count unique connections per node (both directions)
  const connectionMap = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (!connectionMap.has(edge.from))
      connectionMap.set(edge.from, new Set());
    connectionMap.get(edge.from)!.add(edge.to);
    if (!connectionMap.has(edge.to))
      connectionMap.set(edge.to, new Set());
    connectionMap.get(edge.to)!.add(edge.from);
  }

  // Sort by connection count
  const ranked = [...connectionMap.entries()]
    .map(([slug, conns]) => ({ slug, count: conns.size }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  console.log("\n\u{1F517} Top Knowledge Hubs");
  console.log("\u2500".repeat(50));

  if (ranked.length === 0) {
    console.log("  No connected nodes found.");
    console.log("\u2500".repeat(50));
    return;
  }

  for (let i = 0; i < ranked.length; i++) {
    const { slug, count } = ranked[i];
    const node = graph.nodes.get(slug);
    const domain = node ? node.domain : "unknown";
    const title = node ? node.title : slug;
    console.log(
      `  ${(i + 1).toString().padStart(2)}. ${displaySlug(graph, slug)} (${count} connections) -- ${domain}`
    );
    console.log(`      "${title}"`);
  }

  console.log("\u2500".repeat(50));
}

function cmdFind(tag: string): void {
  const graph = buildGraph();
  const normalizedTag = tag.toLowerCase().trim();

  const matches: GraphNode[] = [];
  for (const node of graph.nodes.values()) {
    if (node.tags.includes(normalizedTag)) {
      matches.push(node);
    }
  }

  // Sort by domain then slug
  matches.sort((a, b) => {
    if (a.domain !== b.domain) return a.domain.localeCompare(b.domain);
    return a.slug.localeCompare(b.slug);
  });

  console.log(`\n\u{1F3F7}\uFE0F  Notes tagged "${normalizedTag}"`);
  console.log("\u2500".repeat(50));

  if (matches.length === 0) {
    console.log(`  No notes found with tag "${normalizedTag}"`);

    // Suggest similar tags
    const allTags = new Set<string>();
    for (const node of graph.nodes.values()) {
      for (const t of node.tags) allTags.add(t);
    }
    const suggestions = [...allTags]
      .filter((t) => t.includes(normalizedTag) || normalizedTag.includes(t))
      .slice(0, 5);
    if (suggestions.length > 0) {
      console.log(`\n  Similar tags: ${suggestions.join(", ")}`);
    }
    console.log("\u2500".repeat(50));
    return;
  }

  for (const node of matches) {
    console.log(
      `  ${node.domain}/${node.slug} -- "${node.title}"`
    );
  }

  console.log("\u2500".repeat(50));
  console.log(
    `${matches.length} note${matches.length !== 1 ? "s" : ""} found with tag "${normalizedTag}"`
  );
}

// ============================================================================
// Ties and connections
// ============================================================================

/** One step along a chain: the edge, walked forward (from its owner) or backward. */
interface Step {
  from: string;
  to: string;
  edge: GraphEdge;
  forward: boolean;
}

function tieDetail(edge: GraphEdge): string {
  const t = edge.tie;
  if (!t) return "";
  const when = `${t.date ?? "undated"}${t.until ? `–${t.until}` : ""}`;
  const extra = [t.amount, t.confidence ? `${t.confidence} confidence` : undefined].filter(Boolean).join(", ");
  return ` [${when}${extra ? `, ${extra}` : ""}] ${t.source ?? "no source"}`;
}

function stepText(graph: KnowledgeGraph, s: Step): string {
  const label = s.edge.label ?? "related";
  const read = s.forward ? label : isTie(label) ? TIE_INVERSE[label] : `${label} (reverse)`;
  return `${displaySlug(graph, s.from)} —${read}→ ${displaySlug(graph, s.to)}${tieDetail(s.edge)}`;
}

function stepJson(graph: KnowledgeGraph, s: Step) {
  return { from: displaySlug(graph, s.from), to: displaySlug(graph, s.to), type: s.edge.label, direction: s.forward ? "forward" : "reverse", ...(s.edge.tie ?? {}) };
}

/** Typed links only (the `related:` field), walkable in both directions. Tags and wikilinks are left out. */
function linkAdjacency(graph: KnowledgeGraph, tiesOnly = false): Map<string, Step[]> {
  const adj = new Map<string, Step[]>();
  const push = (k: string, s: Step) => { if (!adj.has(k)) adj.set(k, []); adj.get(k)!.push(s); };
  for (const e of graph.edges) {
    if (e.edgeType !== "related" || (tiesOnly && !e.tie)) continue;
    push(e.from, { from: e.from, to: e.to, edge: e, forward: true });
    push(e.to, { from: e.to, to: e.from, edge: e, forward: false });
  }
  return adj;
}

/** Every shortest chain from a to b within maxHops, at most `cap` of them. */
function shortestChains(adj: Map<string, Step[]>, a: string, b: string, maxHops: number, cap = 5): Step[][] {
  const dist = new Map<string, number>([[a, 0]]);
  const parents = new Map<string, Step[]>();
  let frontier = [a];
  for (let d = 1; d <= maxHops && frontier.length && !dist.has(b); d++) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const s of adj.get(node) ?? []) {
        const seen = dist.get(s.to);
        if (seen === undefined) { dist.set(s.to, d); next.push(s.to); }
        if ((seen ?? d) === d) { if (!parents.has(s.to)) parents.set(s.to, []); parents.get(s.to)!.push(s); }
      }
    }
    frontier = next;
  }
  if (!dist.has(b) || a === b) return [];
  const out: Step[][] = [];
  const walk = (node: string, tail: Step[]) => {
    if (out.length >= cap) return;
    if (node === a) { out.push(tail); return; }
    for (const s of parents.get(node) ?? []) walk(s.from, [s, ...tail]);
  };
  walk(b, []);
  return out;
}

function mustResolve(graph: KnowledgeGraph, query: string): string {
  const slug = resolveSlug(graph, query);
  if (!slug) { console.error(`Slug not found: "${query}"`); process.exit(1); }
  return slug;
}

function cmdTies(query: string, json: boolean): void {
  const graph = buildGraph();
  const slug = mustResolve(graph, query);
  const ties = graph.edges
    .filter((e) => e.edgeType === "related" && e.tie && (e.from === slug || e.to === slug))
    .map((e) => ({ from: e.from === slug ? slug : e.to, to: e.from === slug ? e.to : e.from, edge: e, forward: e.from === slug }))
    .sort((x, y) => (x.edge.tie!.date ?? "9999").localeCompare(y.edge.tie!.date ?? "9999"));
  if (json) { console.log(JSON.stringify({ slug: displaySlug(graph, slug), ties: ties.map(s => stepJson(graph, s)) }, null, 2)); return; }
  console.log(`\n${displaySlug(graph, slug)}: ${ties.length} tie${ties.length === 1 ? "" : "s"}, oldest first`);
  for (const t of ties) console.log(`  ${stepText(graph, t)}`);
}

function cmdConnect(qa: string, qb: string, maxHops: number, json: boolean, tiesOnly = false): void {
  const graph = buildGraph();
  const a = mustResolve(graph, qa);
  const b = mustResolve(graph, qb);
  const chains = shortestChains(linkAdjacency(graph, tiesOnly), a, b, maxHops);
  const from = displaySlug(graph, a);
  const to = displaySlug(graph, b);
  if (json) { console.log(JSON.stringify({ from, to, max_hops: maxHops, chains: chains.map(c => c.map(s => stepJson(graph, s))) }, null, 2)); }
  else if (chains.length === 0) console.log(`No chain of typed links joins ${from} and ${to} within ${maxHops} hops.`);
  else {
    console.log(`\n${from} → ${to}: ${chains.length} shortest chain${chains.length === 1 ? "" : "s"}, ${chains[0]!.length} hop${chains[0]!.length === 1 ? "" : "s"}`);
    chains.forEach((c, i) => { console.log(`\n  Chain ${i + 1}`); for (const s of c) console.log(`    ${stepText(graph, s)}`); });
  }
  if (chains.length === 0) process.exitCode = 1;
}

/** Resolve a canonical slug, optionally qualified by one archive domain. */
function notePath(reference: string, root: string): { file: string; slug: string } {
  const parsed = splitReference(reference);
  if (!parsed || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(parsed.slug)) {
    throw new Error(`invalid archive note name "${reference}"`);
  }
  const domains = parsed.domain ? [parsed.domain] : DOMAINS;
  const hits = domains.flatMap(domain => {
    const directory = archiveDomain(root, domain);
    const file = directory && regularNotePath(directory, `${parsed.slug}.md`);
    return file ? [{ file, domain }] : [];
  });
  if (!hits.length) throw new Error(`no Cortex note "${reference}"; create the People or Companies note first`);
  if (hits.length > 1) throw new Error(`"${reference}" is ambiguous. Use a qualified name: ${hits.map(hit => `${hit.domain}/${parsed.slug}`).join(", ")}`);
  return { file: hits[0]!.file, slug: parsed.domain ? `${parsed.domain}/${parsed.slug}` : parsed.slug };
}

function cmdTie(from: string, type: string, to: string, v: Record<string, unknown>): void {
  const str = (k: string) => (typeof v[k] === "string" ? (v[k] as string) : undefined);
  try {
    const root = realArchiveRoot();
    if (!root) throw new Error("knowledge archive is unavailable");
    const { file: fromPath } = notePath(from, root);
    const { slug: toSlug } = notePath(to, root);
    const entry: RelatedEntry = { slug: toSlug, type, date: str("date"), until: str("until"), source: str("source"), confidence: str("confidence"), amount: str("amount") };
    withLock(`${fromPath}.lock`, () => {
      const { content, mode } = readRegularNote(fromPath);
      const today = new Date().toLocaleDateString("en-CA");
      const after = addTie(content, entry, today);
      const check = parseNote(after);
      if (check.malformed || !relatedEntries(check).some((e) => e.slug === toSlug && e.type === type && e.date === entry.date))
        throw new Error("the edited note did not read back with the new tie; nothing written");
      if (fs.realpathSync(fromPath) !== fromPath) throw new Error("archive note moved outside its domain");
      atomicWrite(fromPath, after, { mode });
    });
    console.log(`tie recorded: ${from} —${type}→ ${to} [${entry.date}${entry.until ? `–${entry.until}` : ""}] in ${path.relative(root, fromPath)}`);
  } catch (err) {
    console.error(`tie refused: ${(err as Error).message}`);
    process.exit(2);
  }
}

function showHelp(): void {
  console.log(`
KnowledgeGraph -- Associative graph navigation over LifeOS's knowledge archive

Commands:
  traverse <slug>              BFS from slug, show connected notes (default: 2 hops)
  traverse <slug> --hops 3     BFS with configurable depth
  related <slug>               Show directly connected notes (1 hop)
  stats                        Graph summary: nodes, edges, clusters, hubs
  hubs                         Top 10 most-connected notes
  find <tag>                   Find all notes with a specific tag
  ties <slug> [--json]         Dated, sourced ties of a note, oldest first, both directions
  connect <a> <b> [--hops N]   Shortest chains of typed links between two notes (default 4 hops) [--ties] [--json]
                               --ties walks only dated, sourced ties, leaving out knowledge links like "related"
  tie <from> <type> <to> --date D --source S [--until D] [--confidence high|medium|low] [--amount "..."]
                               Record a tie on the <from> note. Types: ${TIE_RELATIONS.join(", ")}

Use Domain/slug when the same slug appears in multiple domains.

Examples:
  bun KnowledgeGraph.ts traverse karpathy
  bun KnowledgeGraph.ts traverse mempalace --hops 3
  bun KnowledgeGraph.ts related andrej-karpathy
  bun KnowledgeGraph.ts stats
  bun KnowledgeGraph.ts hubs
  bun KnowledgeGraph.ts find architecture
`);
}

// ============================================================================
// CLI Entry Point
// ============================================================================

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    hops: { type: "string" },
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    ties: { type: "boolean" },
    date: { type: "string" },
    until: { type: "string" },
    source: { type: "string" },
    confidence: { type: "string" },
    amount: { type: "string" },
  },
  allowPositionals: true,
  strict: false,
});

if (values.help) {
  showHelp();
  process.exit(0);
}

const command = positionals[0];

if (!command) {
  showHelp();
  process.exit(0);
}

switch (command) {
  case "traverse": {
    const slug = positionals[1];
    if (!slug) {
      console.error("Usage: bun KnowledgeGraph.ts traverse <slug> [--hops N]");
      process.exit(1);
    }
    const hops = values.hops ? parseInt(values.hops as string) : 2;
    if (isNaN(hops) || hops < 1) {
      console.error("--hops must be a positive integer");
      process.exit(1);
    }
    cmdTraverse(slug, hops);
    break;
  }
  case "related": {
    const slug = positionals[1];
    if (!slug) {
      console.error("Usage: bun KnowledgeGraph.ts related <slug>");
      process.exit(1);
    }
    cmdRelated(slug);
    break;
  }
  case "stats":
    cmdStats();
    break;
  case "hubs":
    cmdHubs();
    break;
  case "find": {
    const tag = positionals[1];
    if (!tag) {
      console.error("Usage: bun KnowledgeGraph.ts find <tag>");
      process.exit(1);
    }
    cmdFind(tag);
    break;
  }
  case "ties": {
    if (!positionals[1]) { console.error("Usage: bun KnowledgeGraph.ts ties <slug> [--json]"); process.exit(1); }
    cmdTies(positionals[1], values.json === true);
    break;
  }
  case "connect": {
    const [a, b] = [positionals[1], positionals[2]];
    if (!a || !b) { console.error("Usage: bun KnowledgeGraph.ts connect <a> <b> [--hops N] [--json]"); process.exit(1); }
    const hops = values.hops ? parseInt(values.hops as string) : 4;
    if (isNaN(hops) || hops < 1) { console.error("--hops must be a positive integer"); process.exit(1); }
    cmdConnect(a, b, hops, values.json === true, values.ties === true);
    break;
  }
  case "tie": {
    const [from, type, to] = [positionals[1], positionals[2], positionals[3]];
    if (!from || !type || !to) { console.error("Usage: bun KnowledgeGraph.ts tie <from> <type> <to> --date D --source S"); process.exit(1); }
    cmdTie(from, type, to, values as Record<string, unknown>);
    break;
  }
  default:
    console.error(`Unknown command: ${command}. Use --help for usage.`);
    process.exit(1);
}

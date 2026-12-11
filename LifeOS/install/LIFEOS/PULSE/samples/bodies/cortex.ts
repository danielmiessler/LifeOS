/**
 * The cortex source's sample (Pulse ISA F67): an /api/memory/graph answer for an install whose memory graph was never
 * built. About 150 invented notes across every kind (people, companies, ideas, books, research, work, lessons and
 * wisdom), tagged with a dozen themes and linked by declared, wikilink and shared-tag edges, so the cloud, the hubs, the
 * themes and the type-by-theme matrix all draw. Every name and title is invented and names no real person or company.
 *
 * The graph is the same on every draw; only its build time follows the day it is drawn for.
 */

const DAY = 86_400_000;

const THEMES = ["craft", "health", "money", "family", "learning", "writing", "tools", "habits", "community", "travel", "design", "focus"];

/** [type, silo, titles] */
const KINDS: Array<[string, string, string[]]> = [
  ["person", "knowledge", ["Ada Fenwick", "Bram Okonkwo-Hale", "Celia Marsh", "Dov Petrakis", "Esme Lindqvist", "Farid Ansel", "Greta Holloway", "Hugo Brandt-Vey", "Ines Calder", "Jonas Wilde", "Kira Solano", "Lev Marchand", "Mina Achterberg", "Niko Varga", "Odile Fontaine", "Priya Halden", "Quin Rasmus", "Rosa Delacourt", "Sami Treadwell", "Tove Brandal", "Uma Kestrel", "Viktor Lune"]],
  ["company", "knowledge", ["Lanternwright Works", "Bluefinch Atelier", "Northgale Cooperative", "Pebblewick & Pine", "Quietfield Labs", "Harbourlight Pressworks", "Copperwhistle Studio", "Windmere Supply Co.", "Larkwell Clinic Collective", "Tidewell Garden Club", "Fernhollow Bakery", "Mossvane Makers"]],
  ["idea", "knowledge", ["Small tools compound", "Write before you build", "Default to the boring stack", "Energy is the real budget", "One page plans", "Teach to learn twice", "Friction as a feature", "Rest is part of the work", "Make the next step obvious", "Leave notes for future you", "Constraints breed taste", "Ship on Thursdays", "The ten minute rule", "Compound curiosity", "Fewer, better meetings", "Weekly review as a ritual", "Plain words win", "Measure what you can change"]],
  ["blog", "knowledge", ["Notes on a year of mornings", "What the garden taught me about patience", "Why I keep a paper notebook", "Building a reading habit", "A tour of my workshop", "The case for long walks", "Lessons from a failed launch", "How I plan a week"]],
  ["book", "knowledge", ["The Patient Lantern", "Maps of Small Rivers", "Workshop Hours at Fenwick Lane", "A Grammar of Quiet Decisions", "Harbour of Paper Kites", "Sleep Like a Field", "Build the Small Thing First", "The Glass Orchard at Linden Fold", "Kitchen Table Strength", "Eleven Bells at Vantry"]],
  ["research", "knowledge", ["Sleep and deep work", "Home server options", "Cold-weather gardening", "Note-taking systems compared", "Standing desks: what holds up", "Habit formation studies", "Small-batch pricing", "Long-term food storage", "Low-cost backup plans", "Walking meetings", "Reading speed myths", "Bike commuting in winter"]],
  ["isa", "work", ["Launch the onboarding page", "Move notes into one archive", "Rebuild the weekly review", "Set up the home server", "Plan the spring garden", "Write the reading guide", "Automate the monthly budget", "Redesign the personal site", "Record the tutorial series", "Clean up the photo library", "Organise the workshop", "Prepare the community meetup", "Draft the first newsletter", "Fix the backup routine"]],
  ["lesson", "lesson", ["Ask before assuming the format", "Test on a phone first", "Small commits are easier to undo", "Write the summary first", "Check the date before scheduling", "Keep secrets out of notes", "Back up before migrating", "Name files by date", "Say no in the first hour", "Batch the small errands", "Read the error twice", "Leave buffer before travel", "Draft, rest, then edit", "Price the time, not the task"]],
  ["wisdom", "wisdom", ["Slow is smooth, smooth is fast", "The map is not the territory", "Done beats perfect", "Attention is the scarce thing", "Kindness compounds", "Small steps, every day", "Rest before you are tired", "Make it work, then make it nice", "Write it down or it did not happen", "Leave the campsite better"]],
];

function slug(s: string): string {
  return s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

interface Node { id: string; title: string; category: string; backlinkCount: number; silo: string; type: string; tags: string[]; pagerank: number }
interface Edge { source: string; target: string; kind: string }

/** A small fixed generator, so every draw lays the same graph out. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function build(): { nodes: Node[]; edges: Edge[] } {
  const r = rng(67);
  const nodes: Node[] = [];
  KINDS.forEach(([type, silo, titles], ki) => {
    titles.forEach((title, i) => {
      const first = THEMES[(i + ki * 3) % THEMES.length]!;
      const second = THEMES[(i * 5 + ki) % THEMES.length]!;
      const tags = first === second ? [first] : r() < 0.55 ? [first, second] : [first];
      nodes.push({ id: (silo === "work" ? "work:" : "") + slug(title), title, category: type, backlinkCount: 0, silo, type, tags, pagerank: 0 });
    });
  });
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const link = (a: Node, b: Node, kind: string) => {
    if (a.id === b.id) return;
    const key = a.id < b.id ? a.id + "|" + b.id : b.id + "|" + a.id;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ source: a.id, target: b.id, kind });
  };
  // Declared links: every note names two or three others, people and ideas most often.
  for (const n of nodes) {
    const k = n.type === "person" || n.type === "idea" ? 3 : 2;
    for (let j = 0; j < k; j++) link(n, nodes[Math.floor(r() * nodes.length)]!, r() < 0.6 ? "related" : "wikilink");
  }
  // Shared tags: a few links inside each theme, which is what gathers the clusters.
  for (const theme of THEMES) {
    const members = nodes.filter((n) => n.tags.includes(theme));
    for (let j = 0; j < members.length; j++) if (r() < 0.45) link(members[j]!, members[Math.floor(r() * members.length)]!, "tag");
  }
  // A handful of hubs: the notes the rest keep pointing at.
  for (const hub of [nodes[0]!, nodes[22]!, nodes[34]!, nodes[60]!, nodes[100]!]) {
    for (let j = 0; j < 9; j++) link(nodes[Math.floor(r() * nodes.length)]!, hub, "inferred");
  }
  const degree = new Map<string, number>();
  for (const e of edges) for (const id of [e.source, e.target]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const total = [...degree.values()].reduce((s, d) => s + d, 0) || 1;
  for (const n of nodes) {
    n.backlinkCount = degree.get(n.id) ?? 0;
    n.pagerank = Math.round(((n.backlinkCount + 1) / total) * 1e6) / 1e6;
  }
  return { nodes, edges };
}

const GRAPH = build();

function graph(now: Date): Record<string, unknown> {
  const counts = new Map<string, number>();
  for (const n of GRAPH.nodes) for (const t of n.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  const themes = [...counts.entries()].filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag, count]) => ({ tag, count }));
  const built = new Date(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - DAY + 6 * 3_600_000).toISOString();
  return {
    nodes: GRAPH.nodes.map((n) => ({ ...n, tags: [...n.tags] })),
    edges: GRAPH.edges.map((e) => ({ ...e })),
    communities: [],
    themes,
    built,
    nodeCount: GRAPH.nodes.length,
    edgeCount: GRAPH.edges.length,
  };
}

export const routes = {
  "/api/memory/graph": graph,
};

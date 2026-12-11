/**
 * The vera source's sample (Pulse ISA F67): a whole /api/vera answer for an install that never exported a profile. Ten
 * invented public figures on the shipped axes, three of them with no signal yet so the grey "no signal" state shows. Every
 * name, role, claim and source is invented and belongs to no one.
 */

/** A small seeded generator, so the sample is the same on every poll and on every machine. */
function seeded(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The fixed point every sample time is drawn back from: the start of the reader's current hour, so polls within the hour give identical rows. */
function anchorOf(now: Date): number {
  const d = new Date(now.getTime());
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

const DAY = 86_400_000;

/** The shipped axes (LIFEOS/VERA/Store.ts DEFAULT_AXES): product configuration, not anyone's data. */
const AXES = {
  branches: [
    { name: "judgment", leaves: [{ name: "predictions" }, { name: "calibration" }, { name: "reasoning" }, { name: "domain-accuracy" }] },
    { name: "craft", leaves: [{ name: "technical-depth" }, { name: "originality" }, { name: "clarity" }, { name: "rigor" }] },
    { name: "conduct", leaves: [{ name: "integrity" }, { name: "consistency" }, { name: "updates-when-wrong" }, { name: "stays-in-lane" }] },
    { name: "position", leaves: [{ name: "connectedness" }, { name: "cited-by" }, { name: "access" }, { name: "track-record" }] },
  ],
};

/** [slug, title, base quality 0-1 (null: no signal yet), share of leaves with signal, claim rows]. */
const PEOPLE: Array<[string, string, number | null, number, number]> = [
  ["ilse-varnholt", "Ilse Varnholt — climate economist", 0.86, 0.94, 64],
  ["teodor-quell", "Teodor Quell — systems researcher", 0.78, 0.81, 48],
  ["maren-oduya", "Maren Oduya — science journalist", 0.71, 0.75, 41],
  ["casimir-brandt", "Casimir Brandt — open-source maintainer", 0.66, 0.62, 33],
  ["noor-esterhaze", "Noor Esterhaze — product essayist", 0.58, 0.56, 27],
  ["pell-arunde", "Pell Arunde — market forecaster", 0.2, 0.69, 38],
  ["sabine-kollward", "Sabine Kollward — security writer", 0.81, 0.5, 22],
  ["ferro-lindqvist", "Ferro Lindqvist — startup investor", null, 0, 4],
  ["aya-temberley", "Aya Temberley — public-health analyst", null, 0, 2],
  ["oskar-ventimiglia", "Oskar Ventimiglia — podcast host", null, 0, 3],
];

/** [statement, kind, resolution] templates; each person gets a few, dated back from the anchor. */
const CLAIMS: Array<[string, string, string | null]> = [
  ["Predicted a slowdown in the regional housing market within two years", "verifiable", "resolved_true"],
  ["Published a long essay walking through the method behind a forecast", "judged", null],
  ["Revised an earlier estimate publicly after new data arrived", "judged", null],
  ["Forecast that a new battery chemistry would reach mass production by year end", "verifiable", "resolved_false"],
  ["Gave a keynote on measurement errors in survey data", "biographical", null],
  ["Expects open models to match closed ones on coding tasks within eighteen months", "verifiable", "pending"],
  ["Co-authored a paper later cited in a standards draft", "biographical", null],
  ["Called a supply shortage two quarters before it was reported", "verifiable", "resolved_true"],
];

const round = (n: number, p = 2) => Math.round(n * 10 ** p) / 10 ** p;

function person(i: number, anchor: number): Record<string, unknown> {
  const [slug, title, base, coverage, claims] = PEOPLE[i]!;
  const r = seeded(1301 + i * 17);
  const leaves = AXES.branches.flatMap((b) => b.leaves.map((l) => {
    const has = base !== null && r() < coverage;
    const estimate = has ? round(Math.min(0.97, Math.max(0.08, base! + (r() - 0.5) * 0.3))) : null;
    const n = has ? round(1 + r() * 6, 1) : 0;
    return {
      leaf: l.name, branch: b.name, estimate, interval: has ? round(0.06 + r() * 0.14) : 0.5, n, rows: has ? Math.max(1, Math.round(n * 1.6)) : 0,
      trajectory: has ? round((r() - 0.45) * 0.04, 3) : null, insufficient: !has,
    };
  }));
  const withSignal = leaves.filter((l) => !l.insufficient);
  const score = (ls: typeof leaves) => {
    const xs = ls.filter((l) => !l.insufficient);
    return xs.length ? Math.round(40 + (xs.reduce((s, l) => s + l.estimate!, 0) / xs.length) * 58) : 50;
  };
  const evidence = round(withSignal.reduce((s, l) => s + l.n, 0), 3);
  const recent = Array.from({ length: base === null ? 1 + (i % 2) : 3 + (i % 3) }, (_, k) => {
    const [statement, kind, resolution] = CLAIMS[(i * 3 + k) % CLAIMS.length]!;
    const day = new Date(anchor - (6 + k * 23 + i * 5) * DAY).toISOString().slice(0, 10);
    return { id: slug + "-" + (k + 1), statement, happened: day, kind, resolution, axes: [leaves[(k * 5 + i) % 16]!.leaf], source: "https://example.org/" + slug + "/" + (k + 1), confidence: round(0.6 + r() * 0.35) };
  });
  return {
    slug, title, claims, leaves, recent,
    vera: { score: score(leaves), n: evidence, coverage: round(withSignal.length / leaves.length) },
    branches: AXES.branches.map((b) => {
      const ls = leaves.filter((l) => l.branch === b.name);
      const got = ls.filter((l) => !l.insufficient);
      return { branch: b.name, composite: { score: score(ls), n: round(got.reduce((s, l) => s + l.n, 0), 3), coverage: round(got.length / ls.length) } };
    }),
    analysis: base === null ? null : {
      analysis: title.split(" — ")[0] + " publishes often and shows the working behind most claims. The forecasts that resolved came true more often than not, and public revisions follow new data within weeks.",
      bullets: ["Strongest on " + (withSignal[0]?.leaf ?? "reasoning").replace(/-/g, " "), "Few claims outside their own field", "Most predictions carry a stated confidence"],
    },
  };
}

function snapshot(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  return {
    generated: new Date(anchor - 3 * 3600_000).toISOString(),
    stale: false,
    age_minutes: 180,
    axes: AXES,
    people: PEOPLE.map((_, i) => person(i, anchor)),
  };
}

export const routes = { "/api/vera": snapshot };

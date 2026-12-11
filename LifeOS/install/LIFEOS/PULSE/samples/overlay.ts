/**
 * The one place a sample meets an answer (Pulse ISA F67). The dashboard's `apiFetch` calls `sampleNeed` on every JSON GET
 * it has parsed; only when a source was never set up does it load that source's body and call `sampleFor`. The daemon never
 * does this, so no server reader (Ask, Today's sibling probes, Vigil, the menubar, LIFEOS_STATE writers) can see a sample.
 *
 * A sampled answer keeps `configured: false` and the module's `reason`, and carries `sample` (a whole answer) or
 * `samples[part]` (a composite): a reader that checks either keeps reading "not set up", so the scheme fails safe.
 *
 * Observer mode has its own path beside it (Pulse ISA F73): while observer mode is on the daemon projects every answer and
 * names what it withheld in `observer.withheld`; `observerFor` fills each withheld answer, part or field from the same
 * shipped bodies. A stand-in is tagged `observer` and never says `configured: false` (ISC-1445), so it never reads as a
 * source the reader has yet to set up and offers no setup step.
 */
import { SOURCES, type SampleSource, type SampleStep, type SampleTag } from "./registry";

/**
 * A body module: builders that take the anchor to draw against. The dashboard fixes one anchor per page load
 * (`sampleAnchor()` in `Observability/src/lib/api.ts`), so a sample day is today and repeated polls of a sampled route
 * answer identical rows; a builder never reads the clock itself.
 */
export interface SampleBody {
  /** Route → the whole sample answer. */
  routes?: Readonly<Record<string, (now: Date) => Record<string, unknown>>>;
  /** Composite route → part key → the fields that part fills. */
  parts?: Readonly<Record<string, Readonly<Record<string, (now: Date) => Record<string, unknown>>>>>;
}

/** Each source's body, loaded by `import()` so it is its own chunk and an install with its own data never fetches it. */
export const SAMPLE_LOADERS: Readonly<Record<string, () => Promise<SampleBody>>> = {
  telos: () => import("./bodies/telos"),
  today: () => import("./bodies/today"),
  agents: () => import("./bodies/agents"),
  achilles: () => import("./bodies/achilles"),
  threatmodel: () => import("./bodies/threatmodel"),
  cassandra: () => import("./bodies/cassandra"),
  vigil: () => import("./bodies/vigil"),
  "attack-surface": () => import("./bodies/attack-surface"),
  work: () => import("./bodies/work"),
  "work-projects": () => import("./bodies/work-projects"),
  apps: () => import("./bodies/apps"),
  prioritize: () => import("./bodies/prioritize"),
  review: () => import("./bodies/review"),
  errata: () => import("./bodies/errata"),
  assay: () => import("./bodies/assay"),
  lanes: () => import("./bodies/lanes"),
  velocity: () => import("./bodies/velocity"),
  "velocity-deeds": () => import("./bodies/velocity-deeds"),
  "velocity-workshop": () => import("./bodies/velocity-workshop"),
  router: () => import("./bodies/router"),
  books: () => import("./bodies/books"),
  share: () => import("./bodies/share"),
  content: () => import("./bodies/content"),
  corpus: () => import("./bodies/corpus"),
  cortex: () => import("./bodies/cortex"),
  memory: () => import("./bodies/memory"),
  wiki: () => import("./bodies/wiki"),
  fleet: () => import("./bodies/fleet"),
  relay: () => import("./bodies/relay"),
  conduit: () => import("./bodies/conduit"),
  performance: () => import("./bodies/performance"),
  "anthropic-cost": () => import("./bodies/anthropic-cost"),
  hillclimb: () => import("./bodies/hillclimb"),
  evals: () => import("./bodies/evals"),
  "algorithm-summary": () => import("./bodies/algorithm-summary"),
  workflows: () => import("./bodies/workflows"),
  vera: () => import("./bodies/vera"),
  synapse: () => import("./bodies/synapse"),
  socrates: () => import("./bodies/socrates"),
  local: () => import("./bodies/local"),
  gear: () => import("./bodies/gear"),
  atlas: () => import("./bodies/atlas"),
  ledger: () => import("./bodies/ledger"),
  air: () => import("./bodies/air"),
  business: () => import("./bodies/business"),
  growth: () => import("./bodies/growth"),
  health: () => import("./bodies/health"),
  finances: () => import("./bodies/finances"),
  house: () => import("./bodies/house"),
  usage: () => import("./bodies/usage"),
  accounts: () => import("./bodies/accounts"),
  life: () => import("./bodies/life"),
  projects: () => import("./bodies/projects"),
  affirmation: () => import("./bodies/affirmation"),
  "user-index": () => import("./bodies/user-index"),
  capabilities: () => import("./bodies/capabilities"),
  voice: () => import("./bodies/voice"),
  "tool-failures": () => import("./bodies/tool-failures"),
  replay: () => import("./bodies/replay"),
  "achilles-banner": () => import("./bodies/achilles-banner"),
  "wiki-graph": () => import("./bodies/wiki-graph"),
  "corpus-mentions": () => import("./bodies/corpus-mentions"),
  "work-sessions": () => import("./bodies/work-sessions"),
  dev: () => import("./bodies/dev"),
  teams: () => import("./bodies/teams"),
  bunker: () => import("./bodies/bunker"),
  "telos-risks": () => import("./bodies/telos-risks"),
  "wiki-workers": () => import("./bodies/wiki-workers"),
  "memory-proposals": () => import("./bodies/memory-proposals"),
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** A path as the registry names it: no query, no hash, no trailing slash. */
export function routeOf(path: string): string {
  return path.split(/[?#]/)[0]!.replace(/\/+$/, "") || "/";
}

const sourceFor = (route: string): SampleSource | undefined => SOURCES.find((s) => s.routes.includes(route));

/**
 * The source whose sample this GET answer needs, or null when it needs none. Pure. A whole answer needs one when it says
 * `configured: false` and is not a switched-off module; a composite needs one when it files a sampled part under
 * `unavailable`.
 */
export function sampleNeed(path: string, body: unknown): string | null {
  const route = routeOf(path);
  const src = sourceFor(route);
  if (!src || !isRecord(body)) return null;
  const parts = src.parts?.[route];
  if (parts) {
    const gone = body.unavailable;
    return isRecord(gone) && Object.keys(parts).some((k) => k in gone) ? src.source : null;
  }
  if (body.configured !== false || body.module_off === true) return null;
  return src.source;
}

/**
 * The answer the dashboard hands its page. Pure: `body` is never changed, and with no need it comes back as it was.
 * Whole: `{ ...sample, configured: false, reason, sample: tag }`, in that order, so a sample can never override the three.
 * Composite: each unset part's fields are replaced, the part leaves `unavailable`, and `samples[part]` names it; the
 * composite's own counted fields are never touched.
 */
export function sampleFor(path: string, body: unknown, bodies: SampleBody, now: Date): unknown {
  const need = sampleNeed(path, body);
  if (!need || !isRecord(body)) return body;
  const route = routeOf(path);
  const src = sourceFor(route)!;
  const parts = src.parts?.[route];
  if (parts) {
    const gone: Record<string, unknown> = { ...(body.unavailable as Record<string, unknown>) };
    const out: Record<string, unknown> = { ...body };
    const samples: Record<string, SampleTag> = {};
    for (const [key, part] of Object.entries(parts)) {
      const build = bodies.parts?.[route]?.[key];
      if (!(key in gone) || !build) continue;
      const fill = build(now);
      for (const f of part.fields) out[f] = fill[f];
      delete gone[key];
      samples[key] = { source: src.source, part: key, step: part.step, label: part.label, prompt: part.prompt };
    }
    // An observer stand-in already tagged in `samples` keeps its tag beside the never-set-up ones.
    return Object.keys(samples).length ? { ...out, unavailable: gone, samples: { ...(isRecord(body.samples) ? body.samples : {}), ...samples } } : body;
  }
  const build = bodies.routes?.[route];
  if (!build || !src.make) return body;
  return { ...build(now), configured: false, reason: body.reason, sample: { source: src.source, ...src.make } satisfies SampleTag };
}

/** Load one source's body. A source with no loader is a registry fault and fails loudly. */
export function loadSampleBody(source: string): Promise<SampleBody> {
  const load = SAMPLE_LOADERS[source];
  if (!load) throw new Error(`samples: no body loader for source "${source}"`);
  return load();
}

/** What a projected answer says about itself (Pulse ISA F73): the daemon's `observer` block, and what the fill added. */
export interface ObserverEnvelope {
  projected: true;
  /** "all" for a whole answer withheld, else `part:<key>` and `field:<path>` entries. */
  withheld: "all" | string[];
  /** What a shipped sample stood in for; set by `observerFor`. */
  filled?: "all" | string[];
  /** What was withheld with no sample to stand in for it. Set by `observerFor`. */
  unfilled?: "all" | string[];
  /** The unfilled field paths that draw OBSERVER_MASK where their parent still stands. Set by `observerFor`. */
  masked?: string[];
}

/** The mark an observer stand-in carries in `sample` or `samples[part]` (ISC-1445, ISC-1447): no setup step, no prompt. */
export interface ObserverTag extends SampleTag {
  observer: true;
}

/** The label every observer stand-in shows (ISC-1446). */
export const OBSERVER_LABEL = "Example data";

/** The projection block of an answer, or null when the daemon did not project it. Pure. */
export function observerOf(body: unknown): ObserverEnvelope | null {
  if (!isRecord(body) || !isRecord(body.observer) || body.observer.projected !== true) return null;
  const w = body.observer.withheld;
  if (w !== "all" && !(Array.isArray(w) && w.every((x) => typeof x === "string"))) return null;
  return body.observer as unknown as ObserverEnvelope;
}

/** True for a tag `observerFor` put on a stand-in. Pure. */
export function isObserverTag(tag: unknown): tag is ObserverTag {
  return isRecord(tag) && tag.observer === true;
}

/** A stand-in's tag: the source and part it stands in for, the "Example data" label, and no prompt to copy. */
function observerTag(src: SampleSource, part?: { key: string; step: SampleStep }): ObserverTag {
  const step = part?.step ?? src.make?.step ?? "set up";
  return { source: src.source, ...(part ? { part: part.key } : {}), step, label: OBSERVER_LABEL, prompt: "", observer: true };
}

/** The source whose body the observer fill needs for this answer, or null when it needs none. Pure. */
export function observerNeed(path: string, body: unknown): string | null {
  const env = observerOf(body);
  if (!env || (env.withheld !== "all" && env.withheld.length === 0)) return null;
  return sourceFor(routeOf(path))?.source ?? null;
}

/** One step of a withheld field path: `items[]` walks every element of `items` (an array, or the values of a record); `*` is every key the daemon would not name (a map keyed by an email or a name). */
interface Seg { key: string; each: boolean }

/** `"items[].title"` → items (each), title. Pure. */
export function fieldPath(path: string): Seg[] {
  return path.split(".").filter(Boolean).map((s) => (s.endsWith("[]") ? { key: s.slice(0, -2), each: true } : { key: s, each: false }));
}

/**
 * What a page draws where observer mode withheld a text value that no sample fills (ISC-1448): a run of bullets, the
 * same everywhere, never derived from the value. `observerFor` puts it back only at a named key inside structure the
 * answer still holds (`items[].title` inside served items), so a string draws as a mask in its own place. The bullet is a
 * glyph both page faces (Jura and Geist Mono) and every system fallback carry, so the mask draws alike in every font
 * context; shade blocks drew as missing-glyph boxes in Jura, which has none and stops the fallback.
 */
/** The withheld-entry prefix for rows the public-release filter removed: "rows:<collection>" or "rows:<collection>:<count>". */
export const OBSERVER_ROWS = "rows:";

/**
 * Rows observer mode's public-release filter took out of `collection` ("skills", "records", "pages", …), read from the
 * answer's envelope: null when it took none, else how many (null count when the entry gives none). Names never travel.
 * Pure.
 */
export function rowsWithheld(body: unknown, collection: string): { count: number | null } | null {
  const env = observerOf(body);
  if (!env || env.withheld === "all") return null;
  for (const e of env.withheld) {
    if (!e.startsWith(OBSERVER_ROWS)) continue;
    const [name, n] = e.slice(OBSERVER_ROWS.length).split(":");
    if (name !== collection) continue;
    const count = n !== undefined && /^\d+$/.test(n) ? Number(n) : null;
    return { count };
  }
  return null;
}

/** Every collection an answer's envelope says lost rows to the public-release filter, in envelope order. Pure. */
export function rowsCollections(body: unknown): string[] {
  const env = observerOf(body);
  if (!env || env.withheld === "all") return [];
  return [...new Set(env.withheld.filter((e) => e.startsWith(OBSERVER_ROWS)).map((e) => e.slice(OBSERVER_ROWS.length).split(":")[0]!))];
}

export const OBSERVER_MASK = "••••••";

const copy = <T,>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/** The children a `[]` step walks: an array's elements or a record's values, with their keys. */
const children = (node: unknown): Array<[string | number, unknown]> =>
  Array.isArray(node) ? node.map((v, i) => [i, v] as [number, unknown]) : isRecord(node) ? Object.entries(node) : [];

/** A key that names its row: a name, title, label, id or the like. Only these are numbered when a sample wraps round. */
const NAMING_KEY = /(name|title|label|slug|id|key|task|host|description)$/i;

/**
 * The lists a chart must draw row by row, so every real row stays and a wrapped row is numbered to be told apart (the
 * /fleet chart drew three machines' labels on top of each other). Keyed by route, each a list path ("machines",
 * "runs[].members"). Every other list a sample wraps round is cut to the sample's rows instead (`trimLists`).
 */
const CHART_ROWS: Readonly<Record<string, readonly string[]>> = {
  "/api/fleet": ["machines"],
};

/**
 * The sample's i-th child for a walked step, wrapping round a shorter sample. With `numbered` (a CHART_ROWS list), a
 * wrapped child is a copy whose naming fields (NAMING_KEY, text, distinct across the sample's rows) carry its round,
 * "harbor-mini 2", so no two rows of the chart share a name. A field the sample repeats, a status say, is left as it is.
 */
const sampleChild = (src: unknown, i: number, numbered = false): unknown => {
  const vals = Array.isArray(src) ? src : isRecord(src) ? Object.values(src) : [];
  if (!vals.length) return undefined;
  const child = vals[i % vals.length];
  const round = Math.floor(i / vals.length);
  if (!numbered || round === 0 || !isRecord(child)) return child;
  const out: Record<string, unknown> = { ...child };
  for (const [k, v] of Object.entries(child)) {
    if (typeof v !== "string" || !NAMING_KEY.test(k)) continue;
    const column = vals.map((row) => (isRecord(row) ? row[k] : undefined));
    if (column.every((x) => typeof x === "string") && new Set(column).size === vals.length) out[k] = v + " " + (round + 1);
  }
  return out;
};

/** A walked list's path as CHART_ROWS names it: the keys down to it, "[]" after each walked one. */
const listPathOf = (segs: readonly Seg[], upTo: number): string =>
  segs.slice(0, upTo + 1).map((s, i) => s.key + (s.each && i < upTo ? "[]" : "")).join(".");

/**
 * Fill one withheld path in `into` from the same path in `from`; child i of a walked step takes the sample's child i.
 * `*` copies the sample's keys the answer does not hold. False when the sample has nothing to give somewhere. `chart`
 * names the list paths whose wrapped rows are numbered (CHART_ROWS for the route).
 */
function fillPath(into: unknown, from: unknown, segs: readonly Seg[], chart: readonly string[] = [], at = 0, all: readonly Seg[] = segs): boolean {
  if (!isRecord(into) || !segs.length) return false;
  const [head, ...rest] = segs as [Seg, ...Seg[]];
  if (head.key === "*") {
    if (!isRecord(from)) return false;
    let any = false;
    for (const [k, v] of Object.entries(from)) if (!(k in into)) { into[k] = copy(v); any = true; }
    return any;
  }
  const src = isRecord(from) ? from[head.key] : undefined;
  if (!rest.length) {
    if (src === undefined) return false;
    into[head.key] = copy(src);
    return true;
  }
  if (!head.each) return fillPath(into[head.key], src, rest, chart, at + 1, all);
  const node = into[head.key];
  if (!Array.isArray(node) && !isRecord(node)) return false;
  const numbered = chart.includes(listPathOf(all, at));
  let ok = true;
  children(node).forEach(([, row], i) => { if (!fillPath(row, sampleChild(src, i, numbered), rest, chart, at + 1, all)) ok = false; });
  return ok;
}

/**
 * A collection the public-release filter emptied (a "rows:" entry, every row private) inside an answer a sample's fields
 * fill leaves nothing real to draw: the list takes the sample's rows, and the answer's top-level numbers and flags that
 * describe it (total, truncated) take the sample's too, so every count the page shows agrees with the rows it draws.
 * Without this the field fill kept the empty list beside example counts, and Workflows read "0 ran" and "no runs" under
 * the example mark (Pulse ISA F73). A list with real rows left is never touched. Changes `into` in place.
 */
function takeEmptied(into: Record<string, unknown>, sample: Record<string, unknown>, entries: readonly string[]): void {
  let emptied = false;
  for (const e of entries) {
    if (!e.startsWith(OBSERVER_ROWS)) continue;
    const key = e.slice(OBSERVER_ROWS.length).split(":")[0]!;
    const mine = into[key], theirs = sample[key];
    if (Array.isArray(mine) && mine.length === 0 && Array.isArray(theirs) && theirs.length > 0) {
      into[key] = copy(theirs);
      emptied = true;
    }
  }
  if (!emptied) return;
  for (const [k, v] of Object.entries(sample)) {
    if ((typeof v === "number" || typeof v === "boolean") && k in into) into[k] = v;
  }
}

/** True when a sample list's rows are told apart by a name (a NAMING_KEY text column distinct across the rows). Pure. */
function namesRows(rows: readonly unknown[]): boolean {
  const first = rows.find(isRecord);
  if (!first) return false;
  return Object.keys(first).some((k) => {
    if (!NAMING_KEY.test(k)) return false;
    const column = rows.map((row) => (isRecord(row) ? row[k] : undefined));
    return column.every((x) => typeof x === "string") && new Set(column).size === rows.length;
  });
}

/**
 * After the fill, every walked list a sample wrapped round (more real rows than the sample has) and whose rows are told
 * apart by a name keeps only as many rows as the sample has, so a list draws each example row once instead of the same
 * title again and again ("Add offline mode to the notes app" three times); a list of unnamed rows (a day series) keeps
 * every row, since a repeated value there reads as data, not as a copy. Nothing records how many were dropped: the size
 * of a private collection is private too, and the observer bar already says example data stands in. A CHART_ROWS list
 * keeps every row. Lists inside a record of rows are left as they are. Changes `into` in place.
 */
function trimLists(into: Record<string, unknown>, sample: unknown, entries: readonly string[], chart: readonly string[]): void {
  const paths = new Map<string, Seg[]>();
  for (const e of entries) {
    if (!e.startsWith("field:")) continue;
    const segs = fieldPath(e.slice(6));
    segs.forEach((s, i) => { if (s.each) paths.set(listPathOf(segs, i), segs.slice(0, i + 1)); });
  }
  // Outer lists first, so an inner list is cut only in the rows that stay.
  for (const [path, segs] of [...paths].sort((a, b) => a[1].length - b[1].length)) {
    if (chart.includes(path)) continue;
    const walk = (node: unknown, from: unknown, i: number): void => {
      if (!isRecord(node)) return;
      const s = segs[i]!;
      const val = node[s.key], src = isRecord(from) ? from[s.key] : undefined;
      if (i === segs.length - 1) {
        if (Array.isArray(val) && Array.isArray(src) && src.length > 0 && val.length > src.length && namesRows(src)) node[s.key] = val.slice(0, src.length);
        return;
      }
      if (s.each) { if (Array.isArray(val)) val.forEach((row, j) => walk(row, sampleChild(src, j), i + 1)); return; }
      walk(val, src, i + 1);
    };
    walk(into, sample, 0);
  }
}

/** The first value the sample holds at a path, to learn a withheld value's kind; undefined when it holds none. */
function firstAt(from: unknown, segs: readonly Seg[]): unknown {
  let node: unknown = from;
  for (const s of segs) {
    if (!isRecord(node) || s.key === "*") return undefined;
    node = node[s.key];
    if (s.each) node = children(node)[0]?.[1];
  }
  return node;
}

/**
 * Put OBSERVER_MASK at a withheld named key wherever its parent still stands and the key is still absent. Only a path
 * of two or more steps ending in a named key: a top-level field, a walked list and `*` keys are left absent, since a
 * string there would break a page that reads a list or an object. Returns how many places it filled.
 */
function maskPath(into: unknown, segs: readonly Seg[]): number {
  if (!isRecord(into) || !segs.length) return 0;
  const [head, ...rest] = segs as [Seg, ...Seg[]];
  if (head.key === "*") return 0;
  if (!rest.length) {
    if (head.each || head.key in into) return 0;
    into[head.key] = OBSERVER_MASK;
    return 1;
  }
  if (!head.each) return maskPath(into[head.key], rest);
  return children(into[head.key]).reduce((n, [, row]) => n + maskPath(row, rest), 0);
}

/**
 * True when a withheld path may take OBSERVER_MASK: two or more steps, a named last key, and the route's sample showing
 * text there. With no sample, or a sample showing a number, list or object, the value stays absent: a string where a page
 * expects a number or a list breaks the page (the live probe found /system, /usage and /hooks crashing on exactly that).
 */
function maskable(segs: readonly Seg[], sample: unknown): boolean {
  const last = segs[segs.length - 1];
  if (segs.length < 2 || !last || last.each || last.key === "*") return false;
  return sample !== null && sample !== undefined && typeof firstAt(sample, segs) === "string";
}

/**
 * The answer the dashboard hands its page for a projected GET (Pulse ISA F73, ISC-1444). Pure: `body` is never changed.
 *
 *   whole   `{ ...sample, sample: tag, observer }` for a route sampled whole; a composite route gets every part's fields
 *           and `samples[part]`. With no sample, `{ observer: { ..., unfilled: "all" } }`: nothing to draw.
 *   parts   each withheld part's fields from that part's sample, `samples[part]` tagged, the part dropped from `unavailable`
 *           so the never-set-up path cannot lay a setup step over it
 *   fields  each withheld path from the route's whole sample, element by element (records too); `*` keys from the sample's
 *           leftover keys; the answer keeps its real served values. Parts answers may list `field:` entries too (ISC-1467).
 *
 * A fields fill tags the answer `observerSample` (the mark, without `sample`, so its real counts stay its own).
 * Whatever has no sample is listed in `observer.unfilled` and never comes back real or blurred. A withheld text value
 * inside structure the answer still holds draws OBSERVER_MASK in its place (ISC-1448), listed in `observer.masked`;
 * everything else stays absent. A stand-in never carries `configured: false` (ISC-1445). `bodies` is null when the source
 * has no body or it failed to load.
 */
export function observerFor(path: string, body: unknown, bodies: SampleBody | null, now: Date): unknown {
  const env = observerOf(body);
  if (!env || !isRecord(body)) return body;
  // A "rows:" entry says the public-release filter took private rows out of a collection; the rows left are real and
  // public, so there is nothing to fill and it is never unfilled (pages say "some private items hidden" from it).
  if (env.withheld !== "all" && env.withheld.every((e) => e.startsWith(OBSERVER_ROWS))) return body;
  const route = routeOf(path);
  const src = sourceFor(route);
  const partsOf = src?.parts?.[route];
  const stamp = (filled: "all" | string[], unfilled: "all" | string[]): ObserverEnvelope => ({ ...env, filled, unfilled });

  if (env.withheld === "all") {
    const whole = bodies?.routes?.[route];
    if (src && whole && !partsOf) {
      const out: Record<string, unknown> = { ...whole(now) };
      if (out.configured === false) delete out.configured;
      delete out.reason;
      return { ...out, sample: observerTag(src), observer: stamp("all", []) };
    }
    if (src && partsOf) {
      const out: Record<string, unknown> = {};
      const samples: Record<string, ObserverTag> = {};
      const unfilled: string[] = [];
      for (const [key, part] of Object.entries(partsOf)) {
        const build = bodies?.parts?.[route]?.[key];
        if (!build) { unfilled.push(`part:${key}`); continue; }
        const fill = build(now);
        for (const f of part.fields) out[f] = copy(fill[f]);
        samples[key] = observerTag(src, { key, step: part.step });
      }
      if (Object.keys(samples).length) return { ...out, samples, observer: stamp(Object.keys(samples).map((k) => `part:${k}`), unfilled) };
    }
    return { observer: stamp([], "all") };
  }

  const out = copy(body) as Record<string, unknown>;
  const filled: string[] = [];
  const unfilled: string[] = [];
  const masked: string[] = [];
  const samples: Record<string, ObserverTag> = isRecord(out.samples) ? { ...(out.samples as Record<string, ObserverTag>) } : {};
  const gone = isRecord(out.unavailable) ? { ...out.unavailable } : null;
  let wholeSample: Record<string, unknown> | null | undefined;
  for (const entry of env.withheld) {
    if (entry.startsWith("part:")) {
      const key = entry.slice(5);
      const part = partsOf?.[key];
      const build = bodies?.parts?.[route]?.[key];
      if (!src || !part || !build) { unfilled.push(entry); continue; }
      const fill = build(now);
      for (const f of part.fields) out[f] = copy(fill[f]);
      samples[key] = observerTag(src, { key, step: part.step });
      if (gone) delete gone[key];
      filled.push(entry);
    } else if (entry.startsWith(OBSERVER_ROWS)) {
      continue;
    } else if (entry.startsWith("field:")) {
      if (wholeSample === undefined) { const b = bodies?.routes?.[route]; wholeSample = b ? b(now) : null; }
      const segs = fieldPath(entry.slice(6));
      if (wholeSample && fillPath(out, wholeSample, segs, CHART_ROWS[route] ?? [])) { filled.push(entry); continue; }
      unfilled.push(entry);
      if (maskable(segs, wholeSample) && maskPath(out, segs) > 0) masked.push(entry);
    } else {
      unfilled.push(entry);
    }
  }
  // A composite's sampled part that the projected answer does not carry at all (every field of it withheld or never sent)
  // stands in whole, so a page that switches to the part's sample view (Memory's archive on /api/wiki) draws the example
  // instead of reading counts that are not there. A part with any field present keeps the real served values.
  // Only a fields projection: a parts projection names every part it withheld, and a part it did not name is the module's.
  const fieldsProjection = !env.withheld.some((e) => e.startsWith("part:"));
  for (const [key, part] of Object.entries(fieldsProjection ? partsOf ?? {} : {})) {
    const build = bodies?.parts?.[route]?.[key];
    if (!src || !build || samples[key] || part.fields.some((f) => f in out)) continue;
    const fill = build(now);
    for (const f of part.fields) out[f] = copy(fill[f]);
    samples[key] = observerTag(src, { key, step: part.step });
    if (gone) delete gone[key];
    filled.push(`part:${key}`);
  }
  if (wholeSample && filled.some((e) => e.startsWith("field:"))) takeEmptied(out, wholeSample, env.withheld);
  if (wholeSample) trimLists(out, wholeSample, env.withheld, CHART_ROWS[route] ?? []);
  if (Object.keys(samples).length) out.samples = samples;
  if (gone) out.unavailable = gone;
  if (out.configured === false && filled.length) delete out.configured;
  // Values a sample filled in place inside a real answer carry the answer-level mark too (ISC-1446): `sampleOf()` reads it,
  // so every surface that marks a sample marks these, while `own()` still counts the answer's real served values.
  if (src && filled.some((e) => e.startsWith("field:")) && !isRecord(out.sample)) out.observerSample = observerTag(src);
  out.observer = masked.length ? { ...stamp(filled, unfilled), masked } : stamp(filled, unfilled);
  return out;
}

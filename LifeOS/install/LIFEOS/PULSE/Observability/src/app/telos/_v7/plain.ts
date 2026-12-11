// Plain words for /telos (Pulse ISA ISC-825, ISC-830): the TELOS overview and the risk register carry file paths,
// ".md" names, backticked commands and file stems written as words, because they are written for the agent. The page
// shows them as plain words; the path stays in a title so nothing is lost. Pure: no React.

const SKIP_KEYS = new Set(["id", "file", "files", "filename", "path", "href", "url", "slug", "key", "ref", "raw", "kind", "status", "state"]);

const NAME_WORDS: Record<string, string> = { THREATMODEL: "Threat model", WORLDMODELS: "World models", TELOS: "Telos" };

/** A file or folder name as words, such as "sample-project" → "Sample project" or "InjectionSurfaceMap" → "Injection surface map". */
export function humanize(name: string): string {
  const bare = name.replace(/\.[A-Za-z]{1,5}$/, "").replace(/^_+/, "").replace(/^\d{8}-/, "");
  if (NAME_WORDS[bare.toUpperCase()]) return NAME_WORDS[bare.toUpperCase()]!;
  const spaced = bare
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  const words = spaced.split(/\s+/).map((w, i) => (/^[A-Z]{2,4}$/.test(w) && !/^[A-Z]{2,4}$/.test(spaced) ? w : i === 0 ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()));
  return words.join(" ");
}

/**
 * A sentence written for the agent, in plain words: backticks dropped (and a markdown heading marker inside them),
 * a file name or path ending in .md read as its name ("PLAN.md" → "Plan"), a folder written with its slash
 * ("USER/ tree") read as a word. TELOS in a sentence stays in capitals: it is the goals system's own name.
 */
export function plainWords(s: string): string {
  if (!s || !/[\x60/]|\.md\b/.test(s)) return s;
  return s
    .replace(/\x60(?:#+\s*)?([^\x60]*)\x60/g, "$1")
    .replace(/\x60/g, "")
    .replace(/(?:[\w.~-]+\/)*([\w-]+)\.md\b/g, (_m, stem: string) => humanize(stem))
    .replace(/(?<![\w:/.~-])([A-Z][\w-]*)\/(?=$|[\s.,;:)\]])/g, (_m, dir: string) => humanize(dir));
}

/** Every display string in a payload through plainWords; ids, file names, paths and other keys code reads are left as they are. */
export function plainDeep<T>(value: T, key?: string): T {
  if (key && SKIP_KEYS.has(key)) return value;
  if (typeof value === "string") return (/\s/.test(value) ? plainWords(value) : value) as T;
  if (Array.isArray(value)) return value.map((v) => plainDeep(v)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = plainDeep(v, k);
    return out as T;
  }
  return value;
}

/** What each TELOS id prefix names, for a first-time reader who has never seen "P0" or "K2". */
const ID_KIND: Record<string, string> = {
  P: "Problem", M: "Mission", G: "Goal", K: "Metric", C: "Challenge", S: "Strategy", J: "Project", W: "Work item", T: "Team member", B: "Budget line", R: "Recommendation",
};

/** A TELOS id's place in its list, counted from one: "P0" → 1, "K2" → 3. Null for anything that is not a TELOS id. */
export function telosIdNumber(id: string): number | null {
  const m = /^([A-Z])(\d{1,3})$/.exec(id);
  return m && ID_KIND[m[1]!] ? Number(m[2]) + 1 : null;
}

/** A TELOS id in words: "P0" → "Problem 1", "K2" → "Metric 3", "W5" → "Work item 6". Anything else is returned as written. */
export function telosIdWords(id: string): string {
  const n = telosIdNumber(id);
  return n === null ? id : ID_KIND[id[0]!]! + " " + n;
}

/** Where a reference's file sits, as words: the folder that names its kind ("Threat model", "Finances", "Current state"). */
const QUIET_DIRS = /^(LIFEOS|USER|MEMORY|RESEARCH|Scenarios|References|Intents|skills|SKILLS|docs?)$/i;
const BARE_STEMS = /^(ISA|SKILL|README|INDEX)$/i;

/**
 * An evidence reference (a "doc:" path ending in "Scenarios/kite-string-snap.md", a "runbook:" path ending in
 * "Intents/FrostDrill.md") as a plain-words source: "Threat model · Kite string snap", "Runbook · Frost drill".
 * A reference that is not a path is returned as written.
 */
export function sourceLabel(kind: string, ref: string): string {
  if (!ref.includes("/") && !/\.[A-Za-z]{1,5}$/.test(ref)) return ref;
  const parts = ref.split("/").filter(Boolean);
  let file = parts.pop() ?? ref;
  if (BARE_STEMS.test(file.replace(/\.[A-Za-z]{1,5}$/, "")) && parts.length) file = parts.pop()!;
  const name = humanize(file);
  if (/runbook/i.test(kind)) return "Runbook · " + name;
  const dir = [...parts].reverse().find((p) => !QUIET_DIRS.test(p));
  const where = dir ? humanize(dir) : /skill/i.test(ref) ? "Skill" : "";
  return where && where.toLowerCase() !== name.toLowerCase() ? where + " · " + name : name;
}

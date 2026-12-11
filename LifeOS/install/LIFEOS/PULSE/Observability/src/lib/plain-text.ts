// Registry and register text as a reader should see it on a Pulse page (Pulse ISA ISC-825, ISC-830): what a finder or a
// register wrote is shown, but without the developer marks around it: backticks and markdown stars are dropped, a home
// folder or an absolute path is reduced to the part after it, and a markdown file is named without its extension.

/** Text with backticks, markdown emphasis, home and absolute path prefixes and ".md" extensions removed. Pure. */
export function plainRegistryText(s: string): string {
  return s
    .replace(/\x60([^\x60]*)\x60/g, "$1")
    .replace(/(?<![\w*])\*{1,2}(?=[^\s*])([^*\n]{1,60}?)(?<=[^\s*])\*{1,2}(?![\w*])/g, "$1")
    .replace(/(?<![\w.:/~-])\/(?:Users|home)\/[^\s/]+\//g, "")
    .replace(/(?<![\w.:/~-])\/(?:opt|private|var)\/(?:[^\s/]+\/)*/g, "")
    .replace(/(?<![\w.:/~-])~\//g, "")
    .replace(/\b([\w-]+)\.md\b/g, "$1");
}

const REF_KIND: Record<string, string> = { doc: "Document", runbook: "Runbook", isa: "ISA", skill: "Skill", tool: "Tool", file: "File" };

/**
 * A reference such as "runbook:skills/Example/Intents/Triage.md" as words: its kind and the name at the end of its
 * path ("Runbook: Triage"). A reference with no kind prefix is its last path part. Pure.
 */
export function refLabel(raw: string): string {
  const m = /^([a-z]+):(.+)$/.exec(raw.trim());
  const kind = m ? REF_KIND[m[1]!] ?? m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1) : null;
  const path = (m ? m[2]! : raw).trim();
  const parts = path.split("/").filter(Boolean);
  let name = (parts.pop() ?? path).replace(/\.[A-Za-z0-9]{1,5}$/, "");
  if (/^ISA$/i.test(name) && parts.length) name = parts.pop()! + " ISA";
  // A file named in capitals (MONITORING, IDEAL_STATE) reads as its words, not as a file name.
  if (/^[A-Z0-9_-]{4,}$/.test(name) && /[A-Z]{4}/.test(name)) name = name.split(/[_-]+/).filter(Boolean).map((w) => w.charAt(0) + w.slice(1).toLowerCase()).join(" ");
  name = plainRegistryText(name);
  return kind ? kind + ": " + name : name;
}

/** Words the registers write in capitals as file names; read as words on the page ("Preferences", not "PREFERENCES"). */
const FILE_WORDS = new Set(["PREFERENCES", "CHANGELOG", "README", "SHORTCUTS", "CONTACTS", "PROJECTS", "DEFINITIONS", "FINDINGS", "WRITINGSTYLE", "OPERATIONAL", "STANDING", "IDENTITY", "PRINCIPAL", "GOALS", "MISSION", "BELIEFS", "STRATEGIES", "CHALLENGES", "PREDICTIONS", "NARRATIVES", "PROBLEMS", "WISDOM", "MODELS", "FRAMES", "LEARNED", "IDEAS", "BOOKS", "MOVIES", "TRAUMAS", "WRONG", "STATUS", "RULES", "INVESTMENTS", "TAXES", "FINANCES", "HEALTH", "MONITORING", "MEMORY"]);
const titleWord = (w: string) => w.charAt(0) + w.slice(1).toLowerCase();

/**
 * Register text as a reader should see it: plainRegistryText, a capitals file name read as its words
 * ("PRINCIPAL_IDENTITY.md" as "Principal Identity"), and a capitals file word used as a word ("PREFERENCES § Routing",
 * "SHORTCUTS: t") in title case; other capitals are left as written. Pure.
 */
export function readerText(s: string): string {
  const named = s.replace(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)\.md\b/g, (_m, n: string) => n.split("_").map(titleWord).join(" "));
  // A folder written with its closing slash ("LIFEOS/TOOLS/githooks/;") reads without it.
  const plain = plainRegistryText(named).replace(/([\w-])\/(?=$|[\s.,;:)\]])/g, "$1");
  if (!/[a-z]/.test(plain)) return plain;
  return plain.replace(/(?<![\w/:.-])([A-Z]{5,})(?![\w/-])/g, (w: string) => (FILE_WORDS.has(w) ? titleWord(w) : w));
}

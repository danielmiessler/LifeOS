/**
 * What observer mode lets a module answer at all (Pulse ISA F73, ISC-1466): the public items of a route that mixes the
 * reader's own items with what ships. The policy table (`lib/observer-policy.ts`) decides which fields of an answer
 * leave the daemon; it works per route, so it cannot tell a shipped doc from a knowledge note on the same route. These
 * predicates do that, and the wiki and workflows modules apply them while `isObservedRequest(req)` says the daemon is
 * projecting the request.
 *
 * "Public" means "ships in the public release". Where the release classification is on disk (the private tree carries
 * it and its reader, loaded through the private companion `observer-release.ts`; a release payload carries none), an item
 * is public only when the release classifies its file public, so a private item is private wherever it lives. Without
 * the classification the path rules below stand alone:
 *
 *   docs       only system docs (category "system-doc"): no knowledge or memory note in the tree, recent changes,
 *              graph, search, backlinks or a doc
 *   skills     only skills whose folder does not start with "_", each description cut before "NOT FOR" (its NOT FOR
 *              clause names private skills)
 *   hooks      only hooks whose command names nothing under the reader's own tree (LIFEOS/USER, LIFEOS/MEMORY,
 *              ~/.config/LIFEOS, a private skill)
 *   workflows  only records defined in the tree that ships (the public skills, LIFEOS/PULSE, LIFEOS/VIGIL,
 *              LIFEOS/WORKFLOWS, LIFEOS/TOOLS, hooks); a definition under LIFEOS/USER/WORKFLOWS is the reader's own
 *
 * Reads only the classification file, parsed once per change of its mtime (about 2 ms); writes nothing.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

// ── What a filter removed, named in the answer (ISC-1466) ──

/**
 * The note a filtered answer carries so the client can tell "nothing private here" from "private rows withheld":
 * `observer.withheld` entries of the form `rows:<collection>`, never a name and never a count. The size of a private
 * collection is itself private (lead's ruling, 2026-12-09), so no entry says how many rows went. The daemon's projector
 * merges these entries into the stamp it writes (lib/observer-project.ts). A detail route answers 404 for a private item
 * and carries no note, so the note never confirms that a private item of that name exists.
 */
export interface ObserverRows {
  observer?: { withheld: string[] };
}

export const ROWS_ENTRY = /^rows:[A-Za-z][A-Za-z0-9-]*$/;

/** One entry naming a collection that lost rows; null when nothing was removed. */
export function rowsEntry(collection: string, removed: number): string | null {
  return removed > 0 ? `rows:${collection}` : null;
}

/** The body with its rows entries in `observer.withheld` (merged with any already there); unchanged when there are none. */
export function withRowsWithheld<T extends object>(body: T, entries: ReadonlyArray<string | null>): T & ObserverRows {
  const prior = (body as ObserverRows).observer?.withheld ?? [];
  const all = [...new Set([...prior, ...entries.filter((e): e is string => e !== null)])].sort();
  if (!all.length) return body as T & ObserverRows;
  return { ...body, observer: { withheld: all } };
}

// ── The release classification, when this tree carries it ──

type Verdict = "public" | "private" | "unclassified";
interface ClassifyCode {
  loadRules(file: string): { rules: unknown[]; errors: unknown[] };
  classify(paths: readonly string[], rules: readonly unknown[]): Array<{ verdict: Verdict }>;
}

const COMPANION_TS = join(import.meta.dir, "observer-release.ts");
/** The release's own reader, loaded only where the private tree carries its companion (an optional import: a payload has none). */
const companion = existsSync(COMPANION_TS)
  ? ((await import(COMPANION_TS)) as { release: { code: unknown; rulesFile: string } | null }).release
  : null;
const releaseCode: ClassifyCode | null = companion ? (companion.code as ClassifyCode) : null;

let rulesFile: string | null = companion ? companion.rulesFile : null;
let loaded: { file: string; mtimeMs: number; rules: readonly unknown[] } | null = null;

/** Points the check at a classification file, or at none (null): the path rules then stand alone. For tests. */
export function useReleaseClassification(file: string | null): void {
  rulesFile = file;
  loaded = null;
}

/**
 * How the release classifies one path relative to ~/.claude ("skills/Art/SKILL.md"), or null when no classification is
 * on disk. A classification that fails to parse classifies everything private, so a broken file can only narrow.
 */
export function releaseVerdict(rel: string): Verdict | null {
  if (!releaseCode || !rulesFile || !existsSync(rulesFile)) return null;
  const mtimeMs = statSync(rulesFile).mtimeMs;
  if (!loaded || loaded.file !== rulesFile || loaded.mtimeMs !== mtimeMs) {
    const { rules, errors } = releaseCode.loadRules(rulesFile);
    loaded = { file: rulesFile, mtimeMs, rules: errors.length ? [] : rules };
  }
  if (!loaded.rules.length) return "private";
  return releaseCode.classify([rel], loaded.rules)[0]?.verdict ?? "private";
}

/** True unless the release classification is on disk and does not call this path public. */
function releasePublic(rel: string | null): boolean {
  if (rel === null) return releaseVerdict("") === null;
  const v = releaseVerdict(rel);
  return v === null || v === "public";
}

/** A path as the release names it: relative to ~/.claude, from an absolute, ~ or $HOME form; null when outside it. */
export function claudeRelative(path: string): string | null {
  const m = path.match(/(?:^|[\s'"=])(?:~|\$HOME|\$\{HOME\}|\/(?:Users|home)\/[^/\s]+|[^\s'"=]*?)\/\.claude\/([^\s'"`;|&)]+)/);
  if (!m) return null;
  const rel = m[1]!.replace(/\/+$/, "");
  return rel.split("/").includes("..") ? null : rel;
}

/** The one wiki category that ships with LifeOS; every other category is the reader's own memory. */
export const PUBLIC_DOC_CATEGORY = "system-doc";

export function isPublicDoc(page: { category: string; filePath?: string }): boolean {
  if (page.category !== PUBLIC_DOC_CATEGORY) return false;
  return page.filePath === undefined || releasePublic(claudeRelative(page.filePath));
}

/** A skill folder that ships: private skills are the ones whose folder starts with "_". */
export function isPublicSkillDir(dir: string): boolean {
  if (dir.length === 0 || dir.startsWith("_") || dir.includes("/") || dir.includes("\\")) return false;
  return releasePublic(`skills/${dir}/SKILL.md`);
}

/** A skill description as observer mode shows it: everything before its NOT FOR clause, trimmed. */
export function publicSkillDescription(description: string): string {
  const at = description.search(/\bNOT FOR\b/);
  return (at < 0 ? description : description.slice(0, at)).trim().replace(/[\s.;,]+$/, "");
}

/** Path fragments that put a command or definition inside the reader's own tree. */
const PRIVATE_FRAGMENTS: readonly RegExp[] = [
  /LIFEOS\/USER(?:\/|\b)/,
  /LIFEOS\/MEMORY(?:\/|\b)/,
  /\.config\/LIFEOS(?:\/|\b)/,
  /\.claude\/skills\/_/,
];

/** True when a hook's command (or URL) names nothing under the reader's own tree. */
export function isPublicHookCommand(command: string): boolean {
  if (PRIVATE_FRAGMENTS.some((re) => re.test(command))) return false;
  const rel = claudeRelative(command);
  return rel === null || releasePublic(rel);
}

/** True when a hook file (its path under ~/.claude/hooks, "lib/x.ts") ships. */
export function isPublicHookFile(relUnderHooks: string): boolean {
  if (relUnderHooks.split("/").includes("..")) return false;
  return releasePublic(`hooks/${relUnderHooks}`);
}

/** The shipped roots under ~/.claude a workflow record may be defined in, home shown as "~". */
const SHIPPED_ROOTS: readonly RegExp[] = [
  /^~\/\.claude\/skills\/(?!_)[^/]+(?:\/|$)/,
  /^~\/\.claude\/LIFEOS\/(?:PULSE|VIGIL|WORKFLOWS|TOOLS)(?:\/|$)/,
  /^~\/\.claude\/hooks(?:\/|$)/,
];

/** True when a definition path (home shown as "~", as the inventory writes it) lies in the tree that ships. */
export function isShippedDefinition(definedIn: string): boolean {
  const p = definedIn.trim();
  if (!p || p.includes("..") || PRIVATE_FRAGMENTS.some((re) => re.test(p))) return false;
  if (!SHIPPED_ROOTS.some((re) => re.test(p))) return false;
  return releasePublic(p.replace(/^~\/\.claude\//, ""));
}

interface InventoryLike {
  records: Array<{ id: string; definedIn: string }>;
  findings?: Array<{ ids: string[] }>;
  sops?: Array<{ path: string }>;
}

/** The inventory with only shipped records, the findings about them alone, and the shipped SOPs; names what it removed. */
export function shippedInventory<T extends InventoryLike>(inv: T): T & ObserverRows {
  const records = inv.records.filter((r) => isShippedDefinition(r.definedIn));
  const ids = new Set(records.map((r) => r.id));
  const findings = inv.findings?.filter((f) => f.ids.length > 0 && f.ids.every((id) => ids.has(id)));
  const sops = inv.sops?.filter((s) => isShippedDefinition(s.path));
  return withRowsWithheld({ ...inv, records, ...(findings ? { findings } : {}), ...(sops ? { sops } : {}) }, [
    rowsEntry("records", inv.records.length - records.length),
    rowsEntry("findings", (inv.findings?.length ?? 0) - (findings?.length ?? 0)),
    rowsEntry("sops", (inv.sops?.length ?? 0) - (sops?.length ?? 0)),
  ]);
}

/** Activity rows of shipped records only; names what it removed. */
export function shippedActivity<T extends { rows: Array<{ recordId: string }> }>(activity: T, inv: InventoryLike): T & ObserverRows {
  const ids = new Set(inv.records.filter((r) => isShippedDefinition(r.definedIn)).map((r) => r.id));
  const rows = activity.rows.filter((r) => ids.has(r.recordId));
  return withRowsWithheld({ ...activity, rows, ...("total" in activity ? { total: rows.length } : {}) }, [
    rowsEntry("rows", activity.rows.length - rows.length),
  ]);
}

/** The definitions graph with only shipped definitions; names what it removed. */
export function shippedGraphs<T extends { definitions?: Array<{ path?: unknown }> }>(graphs: T): T & ObserverRows {
  if (!Array.isArray(graphs.definitions)) return graphs;
  const definitions = graphs.definitions.filter((d) => typeof d.path === "string" && isShippedDefinition(d.path));
  return withRowsWithheld({ ...graphs, definitions }, [rowsEntry("definitions", graphs.definitions.length - definitions.length)]);
}

/**
 * An answer built from the shipped inventory (live state, activity counts): when the inventory lost records, the
 * answer's own collections lost theirs too, so it names them.
 */
export function carryRows<T extends object>(body: T, inv: object, collections: readonly string[]): T & ObserverRows {
  const lost = (inv as ObserverRows).observer?.withheld.some((e) => e.startsWith("rows:records")) ?? false;
  return withRowsWithheld(body, lost ? collections.map((c) => rowsEntry(c, 1)) : []);
}

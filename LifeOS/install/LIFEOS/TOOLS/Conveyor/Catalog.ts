/**
 * Video type catalog: the closed list of video types a channel releases.
 *
 * The catalog is a markdown file (USER/BUSINESS/YouTubeVideoTypes.md) a person
 * reads and edits. This module parses it into rows and checks the rows, so the
 * file stays a contract that code can hold the rest of the system to.
 *
 * Shape the parser reads (anything else in the file is prose and is ignored):
 *
 *   ## Scope
 *   ...prose naming the channel and the UNCLASSIFIED rule...
 *
 *   ## TYPE: SOME_ID — Label
 *   - Status: released | review-only | retired
 *   - Includes: how to tell a video belongs to this type
 *   - Route: `skills/<Skill>/Intents/<Intent>.md`, `commands/<name>.md`
 *   - Thumbnail: pointer to the thumbnail style, never a copy of its values
 *   - Must-have:
 *     - outcome (his dated words, or "(derived)") — Proof: the check or human gate
 *   - Evidence:
 *     - sample counts, examples, provenance
 *
 * Checks (checkCatalog):
 *   - the Scope section states the closed list and the UNCLASSIFIED rule
 *   - every row has a stable id, a status, an inclusion rule, a thumbnail field
 *     and (unless retired) a route and must-haves
 *   - every must-have is sourced (a dated quote, or "(derived)") and names its proof
 *   - no must-have or thumbnail field copies a colour, a pixel size or a loudness
 *     value: those live in the style and eval files, in one place each
 *   - every route file exists, and a thumbnail pointer's file and section exist
 *   - every value of conveyor.json's catalog map except UNCLASSIFIED is a live row id
 *   - every must-have carries at least one binding tag: [check: <video-eval id>, …] (measured on the bytes and part
 *     of the type's suite), [gate: <test file> — <what it refuses>] (a code gate off the bytes, cited by the test
 *     that shows it refusing), [human: <gate>] or [unchecked: <why>]; a check id VideoEval does not define and a
 *     gate whose test file is missing are refused
 *
 * The type's suite (typeSuite) is every [check:] id its must-haves bind. VideoEval runs it on a typed render and
 * stamps the type on the receipt; ProofReceipt.releaseAdmission recomputes it from this file and refuses a video
 * whose receipt names no type, an unknown or retired type, or a bound check that did not run and pass. coverage()
 * prints each must-have of each row against what covers it.
 *
 * Read-only: nothing here writes a file, so there is nothing to assert before a write.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getClaudeDir, lifeosPath } from "../Paths";

export const STATUSES = ["released", "review-only", "retired"] as const;
export type Status = typeof STATUSES[number];

/** The id conveyor.json uses for a recording that matches no row. It is not a row. */
export const UNCLASSIFIED = "UNCLASSIFIED";

const FIELDS = ["status", "includes", "route", "thumbnail", "must-have", "evidence"] as const;
type Field = typeof FIELDS[number];
type FieldText = Partial<Record<Field, string[]>>;

export interface CatalogRow {
  id: string;
  label: string;
  /** Raw status text; checkCatalog flags a value outside STATUSES. */
  status: string;
  includes: string;
  /** Backticked paths from the Route field, relative to the config root. */
  routes: string[];
  thumbnail: string;
  mustHaves: string[];
  evidence: string[];
  /** 1-based line of the row's heading, for problem reports. */
  line: number;
}

export interface Catalog {
  /** Text of the `## Scope` section, or null when the file has none. */
  scope: string | null;
  rows: CatalogRow[];
}

export interface Problem {
  /** Row id, or null for a problem with the file as a whole. */
  row: string | null;
  line: number;
  message: string;
}

const HEADING = /^## TYPE: (\S+) +[—–-] +(\S.*)$/;
const ID = /^[A-Z][A-Z0-9_]*$/;
const FIELD_LINE = /^- ([A-Za-z-]+):\s*(.*)$/;
const ITEM_LINE = /^\s{2,}- (.*)$/;
const CONTINUATION = /^\s{2,}(\S.*)$/;

function finishRow(head: CatalogRow, text: FieldText): CatalogRow {
  return {
    ...head,
    status: (text.status ?? []).join(" ").trim(),
    includes: (text.includes ?? []).join(" ").trim(),
    thumbnail: (text.thumbnail ?? []).join(" ").trim(),
    routes: [...(text.route ?? []).join(" ").matchAll(/`([^`]+)`/g)].map((m) => m[1]),
    mustHaves: text["must-have"] ?? [],
    evidence: text.evidence ?? [],
  };
}

/** Parse the catalog markdown. Malformed headings and unknown fields come back as problems. */
export function parseCatalog(markdown: string): { catalog: Catalog; problems: Problem[] } {
  const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(markdown);
  const body = frontmatter ? "\n".repeat(frontmatter[0].split("\n").length - 1) + markdown.slice(frontmatter[0].length) : markdown;
  const problems: Problem[] = [];
  const rows: CatalogRow[] = [];
  let scope: string | null = null;
  let scopeLines: string[] | null = null;
  let head: CatalogRow | null = null;
  let field: Field | null = null;
  let text: FieldText = {};

  for (const [i, raw] of body.split("\n").entries()) {
    const n = i + 1;
    if (raw.startsWith("## ")) {
      if (head) rows.push(finishRow(head, text));
      if (scopeLines) scope = scopeLines.join("\n").trim();
      head = null;
      field = null;
      text = {};
      scopeLines = null;
      if (raw.startsWith("## TYPE:")) {
        const m = HEADING.exec(raw);
        if (m) head = { id: m[1], label: m[2].trim(), status: "", includes: "", routes: [], thumbnail: "", mustHaves: [], evidence: [], line: n };
        else problems.push({ row: null, line: n, message: `malformed row heading "${raw}" (expected "## TYPE: ID — Label")` });
      } else if (/^## Scope\s*$/.test(raw)) {
        scopeLines = [];
      }
      continue;
    }
    if (scopeLines) {
      scopeLines.push(raw);
      continue;
    }
    if (!head) continue;

    const f = FIELD_LINE.exec(raw);
    if (f) {
      const name = f[1].toLowerCase();
      if (!(FIELDS as readonly string[]).includes(name)) {
        problems.push({ row: head.id, line: n, message: `unknown field "${f[1]}"` });
        field = null;
        continue;
      }
      field = name as Field;
      if (text[field]) problems.push({ row: head.id, line: n, message: `field "${f[1]}" appears twice` });
      const value = f[2].trim();
      text[field] = value ? [value] : [];
      continue;
    }
    if (!field) continue;
    const list = (text[field] ??= []);
    const item = ITEM_LINE.exec(raw);
    if (item) {
      list.push(item[1].trim());
      continue;
    }
    const cont = CONTINUATION.exec(raw);
    if (cont) {
      if (list.length === 0) list.push(cont[1].trim());
      else list[list.length - 1] += ` ${cont[1].trim()}`;
    }
  }
  if (head) rows.push(finishRow(head, text));
  if (scopeLines) scope = (scopeLines as string[]).join("\n").trim();

  return { catalog: { scope, rows }, problems };
}

// A literal that belongs in the style or eval file, never copied into a row.
const LITERALS: { name: string; pattern: RegExp }[] = [
  { name: "hex colour", pattern: /(^|[^\w&])#[0-9a-fA-F]{3,8}\b/ },
  { name: "pixel measure", pattern: /\b\d+(\.\d+)?\s?px\b/i },
  { name: "pixel size", pattern: /\b\d{3,4}\s?[x×]\s?\d{3,4}\b/ },
  { name: "loudness value", pattern: /\d+(\.\d+)?\s?(LUFS|LU|dBTP|dBFS)\b/i },
];

/** Literal values found in a string (backticked path tokens are not scanned). */
export function findLiterals(s: string): string[] {
  const bare = s.replace(/`[^`]*`/g, "");
  return LITERALS.filter((l) => l.pattern.test(bare)).map((l) => l.name);
}

export interface CheckOptions {
  /** Root the Route paths are relative to (the Claude config root). */
  configRoot: string;
  /** conveyor.json's `catalog` map (content type key to catalog id), when one is configured. */
  conveyorCatalog?: Record<string, unknown> | null;
  /** Skip the file-existence checks (a catalog checked away from the install that holds the files). */
  skipFiles?: boolean;
  /** The video eval set's check ids; when given, a [check:] tag naming another id is refused. */
  checkIds?: ReadonlySet<string> | null;
}

const DATED = /\b\d{4}-\d{2}-\d{2}\b/;
const PROOF = /Proof:\s*\S/;

/** Check a parsed catalog; returns every problem found, none when it holds. */
export function checkCatalog(catalog: Catalog, opts: CheckOptions): Problem[] {
  const out: Problem[] = [];
  const add = (row: string | null, line: number, message: string) => out.push({ row, line, message });

  if (catalog.scope === null) {
    add(null, 1, "no `## Scope` section");
  } else {
    if (!/UNCLASSIFIED/.test(catalog.scope)) add(null, 1, "Scope does not state the UNCLASSIFIED rule");
    if (!/not released/i.test(catalog.scope)) add(null, 1, "Scope does not say an unlisted type is not released");
    if (!/YouTube/i.test(catalog.scope)) add(null, 1, "Scope does not name the YouTube channel as its scope");
  }
  if (catalog.rows.length === 0) add(null, 1, "no `## TYPE:` rows");

  const seen = new Set<string>();
  for (const r of catalog.rows) {
    if (!ID.test(r.id)) add(r.id, r.line, `id "${r.id}" is not UPPER_SNAKE`);
    if (r.id === UNCLASSIFIED) add(r.id, r.line, `${UNCLASSIFIED} is the no-match value, not a row`);
    if (seen.has(r.id)) add(r.id, r.line, "duplicate id");
    seen.add(r.id);

    const status = (STATUSES as readonly string[]).includes(r.status) ? (r.status as Status) : null;
    if (!status) add(r.id, r.line, `status "${r.status}" is not one of ${STATUSES.join(", ")}`);
    if (!r.includes) add(r.id, r.line, "no inclusion rule (Includes)");
    if (!r.thumbnail) add(r.id, r.line, "no Thumbnail field");

    const live = status !== "retired";
    if (live && r.routes.length === 0) add(r.id, r.line, "no route (Route needs at least one backticked path)");
    if (live && r.mustHaves.length === 0) add(r.id, r.line, "no must-haves");

    if (!opts.skipFiles) {
      if (live) {
        for (const route of r.routes) {
          if (!existsSync(join(opts.configRoot, route))) add(r.id, r.line, `route file missing: ${route}`);
        }
      }
      checkThumbnailPointers(r, opts.configRoot, add);
    }

    for (const [i, m] of r.mustHaves.entries()) {
      const tag = `must-have ${i + 1}`;
      if (!PROOF.test(m)) add(r.id, r.line, `${tag} names no proof ("Proof: <check or human gate>")`);
      if (!DATED.test(m) && !/\(derived\)/.test(m)) add(r.id, r.line, `${tag} is neither dated nor marked (derived)`);
      for (const lit of findLiterals(m)) add(r.id, r.line, `${tag} copies a ${lit}; point at the file that owns it`);
      for (const p of bindingProblems(m, { checkIds: opts.checkIds, configRoot: opts.configRoot, skipFiles: opts.skipFiles })) add(r.id, r.line, `${tag} ${p}`);
    }
    for (const lit of findLiterals(r.thumbnail)) add(r.id, r.line, `Thumbnail copies a ${lit}; point at the style file instead`);
  }

  if (opts.conveyorCatalog) {
    const byId = new Map(catalog.rows.map((r) => [r.id, r]));
    for (const [key, value] of Object.entries(opts.conveyorCatalog)) {
      if (value === UNCLASSIFIED) continue;
      const target = typeof value === "string" ? byId.get(value) : undefined;
      if (!target) add(null, 1, `conveyor.json catalog "${key}" names ${JSON.stringify(value)}, which is not a catalog id`);
      else if (target.status === "retired") add(target.id, target.line, `conveyor.json catalog "${key}" names a retired row`);
    }
  }
  return out;
}

/** A Thumbnail field may point at `file.md` § Section; the file and the section heading must exist. */
function checkThumbnailPointers(r: CatalogRow, root: string, add: (row: string | null, line: number, message: string) => void): void {
  for (const m of r.thumbnail.matchAll(/`([^`]+\.md)`(?:\s*§\s*([^.,;`(—]+))?/g)) {
    const path = join(root, m[1]);
    if (!existsSync(path)) {
      add(r.id, r.line, `Thumbnail points at a missing file: ${m[1]}`);
      continue;
    }
    const section = m[2]?.trim();
    if (!section) continue;
    const headings = readFileSync(path, "utf8").split("\n").filter((l) => l.startsWith("#"));
    if (!headings.some((h) => h.includes(section))) add(r.id, r.line, `Thumbnail points at "${section}", which is not a heading in ${m[1]}`);
  }
}

/** conveyor.json's catalog map, null when no file or no catalog is configured; a malformed file throws. */
export function readConveyorCatalog(path: string = lifeosPath("USER", "CONFIG", "conveyor.json")): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  const catalog = (JSON.parse(readFileSync(path, "utf8")) as { catalog?: unknown }).catalog;
  if (catalog === undefined) return null;
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) throw new Error(`${path}: "catalog" must be an object`);
  return catalog as Record<string, unknown>;
}

export const userCatalogPath = (): string => lifeosPath("USER", "BUSINESS", "YouTubeVideoTypes.md");
/**
 * The release template the maintainer's tree seeds a blank install's USER catalog from. It is maintainer-side and not in
 * the public release (a public install gets the template as its USER file), so every reader checks existsSync first.
 */
export const templateCatalogPath = (): string =>
  join(getClaudeDir(), "skills", "_LIFEOS", "RELEASE_TEMPLATES", "USER", "BUSINESS", "YouTubeVideoTypes.md");

// ---------- bindings: what proves each must-have ----------

export const BINDING_KINDS = ["check", "gate", "human", "unchecked"] as const;
export type BindingKind = typeof BINDING_KINDS[number];
export interface Binding { kind: BindingKind; value: string }
const BINDING = /\[(check|gate|human|unchecked):\s*([^\]]*)\]/g;

/** The binding tags at the end of a must-have, in order. Pure. */
export function bindings(mustHave: string): Binding[] {
  return [...mustHave.matchAll(BINDING)].map((m) => ({ kind: m[1] as BindingKind, value: m[2].trim() }));
}

/** The check ids one must-have binds. Pure. */
export function boundChecks(mustHave: string): string[] {
  return bindings(mustHave).filter((b) => b.kind === "check").flatMap((b) => b.value.split(/[,\s]+/).map((s) => s.replace(/`/g, "")).filter(Boolean));
}

/** A row's suite: every VideoEval check id its must-haves bind, once each, in catalog order. Pure. */
export function typeSuite(row: CatalogRow): string[] {
  return [...new Set(row.mustHaves.flatMap(boundChecks))];
}

/** The test file a gate tag cites (its first token, backticks dropped), or null. Pure. */
export function gateTest(value: string): string | null {
  const head = value.split(/\s[—–]\s/)[0].replace(/`/g, "").trim();
  return head ? head : null;
}

/** Problems with one must-have's tags (no tag, an unknown check, a gate without its test or reason). */
export function bindingProblems(mustHave: string, o: { checkIds?: ReadonlySet<string> | null; configRoot: string; skipFiles?: boolean }): string[] {
  const out: string[] = [];
  const bs = bindings(mustHave);
  if (bs.length === 0) out.push("carries no binding tag ([check: …], [gate: <test> — …], [human: …] or [unchecked: …])");
  for (const b of bs) {
    if (!b.value) { out.push(`has an empty [${b.kind}:] tag`); continue; }
    if (b.kind === "check") {
      const ids = b.value.split(/[,\s]+/).map((s) => s.replace(/`/g, "")).filter(Boolean);
      for (const id of ids) if (o.checkIds && !o.checkIds.has(id)) out.push(`binds check "${id}", which the video eval set does not define (bun skills/Assay/Tools/VideoEval.ts list)`);
    }
    if (b.kind === "gate") {
      const test = gateTest(b.value);
      if (!test || !/\.test\.ts$/.test(test) || !/\s[—–]\s\S/.test(b.value)) out.push(`gate tag "${b.value}" must cite the test that shows the refusal and say what it refuses ("<path>.test.ts — <what>")`);
      else if (!o.skipFiles && !existsSync(join(o.configRoot, test))) out.push(`gate tag cites a missing test: ${test}`);
    }
  }
  return out;
}

// ---------- the type a render is: known at the start of a run, never guessed after ----------

/** The pipeline an intent path belongs to: its skill folder, lowercased (relative to the config root). Pure. */
export function routePipeline(rel: string): string | null {
  const m = rel.match(/^skills\/([^/]+)\/Intents\/[^/]+\.md$/);
  if (!m) return rel.startsWith("commands/") ? "command" : null;
  return m[1].toLowerCase();
}

/** Every row whose Route names the intent (a path relative to the config root). Pure. */
export function rowsForIntent(catalog: Catalog, rel: string): CatalogRow[] {
  return catalog.rows.filter((r) => r.routes.includes(rel));
}

export type TypeResolution = { row: CatalogRow; how: "declared" | "route" } | { row: null; why: string; refuse: boolean };

/**
 * The type a render is evaluated as. A declared type (`--type`) must be a live row, and when an intent is named, one of
 * the row's routes must be in the intent's pipeline. With none declared, the type is the one row whose Route is the
 * intent; an intent several rows share (a camera route such as RegularRun) or none names is untyped, never guessed.
 * `refuse` marks a declaration that is wrong (exit 2) rather than one that is missing. Pure.
 */
export function resolveType(catalog: Catalog, o: { type?: string | null; intentRel?: string | null }): TypeResolution {
  if (o.type) {
    const row = catalog.rows.find((r) => r.id === o.type);
    if (!row) return { row: null, refuse: true, why: `${o.type} is not a type in the catalog (${catalog.rows.map((r) => r.id).join(", ")}); a video that matches no row is ${UNCLASSIFIED} and is not released` };
    if (row.status === "retired") return { row: null, refuse: true, why: `${o.type} is a retired type; nothing is made as it` };
    if (o.intentRel) {
      // An intent some row names as its Route makes only those rows' types; a stage intent no row names (ExportReliably)
      // takes any type of its own pipeline.
      const owners = rowsForIntent(catalog, o.intentRel).filter((r) => r.status !== "retired");
      if (owners.length && !owners.includes(row)) return { row: null, refuse: true, why: `${o.intentRel} makes ${owners.map((r) => r.id).join(", ")}, not ${o.type}` };
      const p = routePipeline(o.intentRel);
      const ok = row.routes.some((r) => routePipeline(r) === p);
      if (!ok) return { row: null, refuse: true, why: `${o.type} is made by ${row.routes.join(", ")}, not by the ${p ?? "unknown"} pipeline ${o.intentRel} belongs to` };
    }
    return { row, how: "declared" };
  }
  if (!o.intentRel) return { row: null, refuse: false, why: "no type declared (--type) and no intent to read it from" };
  const rows = rowsForIntent(catalog, o.intentRel).filter((r) => r.status !== "retired");
  if (rows.length === 1) return { row: rows[0], how: "route" };
  if (rows.length > 1) return { row: null, refuse: false, why: `${o.intentRel} makes ${rows.map((r) => r.id).join(", ")}; name the one this video is with --type` };
  return { row: null, refuse: false, why: `no catalog row routes to ${o.intentRel}; name the type with --type` };
}

/** The profile line a typed VideoEval receipt carries. */
export const TYPE_PROFILE_PREFIX = "video-type:";

/** Where the gates and the eval read the catalog: `LIFEOS_VIDEO_TYPES` (tests), none under NODE_ENV=test, else USER's file. */
export function videoTypesPath(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.LIFEOS_VIDEO_TYPES) return env.LIFEOS_VIDEO_TYPES;
  if (env.NODE_ENV === "test") return null;
  return userCatalogPath();
}

/**
 * The checked catalog the gates hold videos to. Null only under NODE_ENV=test with no LIFEOS_VIDEO_TYPES. Anywhere else
 * it fails closed: a missing file, one that does not parse, or one that breaks a rule the gate relies on (a status
 * outside the three, a duplicate id, an untagged must-have) throws, and the gate refuses rather than skip the type rule.
 */
export function loadTypeCatalog(env: NodeJS.ProcessEnv = process.env): Catalog | null {
  const path = videoTypesPath(env);
  if (!path) return null;
  if (!existsSync(path)) {
    const template = templateCatalogPath();
    throw new Error(`no video type catalog at ${path}: every video is held to its type, so nothing is admitted without it${existsSync(template) ? ` (the release template is ${template})` : ""}`);
  }
  const { catalog, problems } = parseCatalog(readFileSync(path, "utf8"));
  const rules = checkCatalog(catalog, { configRoot: getClaudeDir(), conveyorCatalog: null, skipFiles: true });
  const all = [...problems, ...rules];
  if (all.length) throw new Error(`${path} does not parse as a video type catalog: ${all.map((p) => `${p.row ?? "-"}:${p.line} ${p.message}`).join("; ")}`);
  return catalog;
}

/** One row per must-have of every row: what covers it, as markdown, with a count per kind per row. Pure. */
export function coverage(catalog: Catalog): string {
  const cell = (bs: Binding[], k: BindingKind) => bs.filter((b) => b.kind === k).map((b) => b.value.replace(/\|/g, "/")).join("; ");
  const out: string[] = [];
  for (const r of catalog.rows) {
    const counts: Record<BindingKind, number> = { check: 0, gate: 0, human: 0, unchecked: 0 };
    const lines = r.mustHaves.map((m, i) => {
      const bs = bindings(m);
      for (const k of BINDING_KINDS) if (bs.some((b) => b.kind === k)) counts[k]++;
      const outcome = m.split(/\s—\s+Proof:|\. ({{PRINCIPAL_NAME}}|\(derived\))/)[0].replace(/\|/g, "/").slice(0, 90);
      return `| ${i + 1} | ${outcome} | ${cell(bs, "check")} | ${cell(bs, "gate")} | ${cell(bs, "human")} | ${cell(bs, "unchecked")} |`;
    });
    out.push(`### ${r.id} (${r.status}) · suite: ${typeSuite(r).join(", ") || "none"}`, "", `must-haves ${r.mustHaves.length} · code-checked ${counts.check} · gated ${counts.gate} · human ${counts.human} · with an unchecked part ${counts.unchecked}`, "", "| # | must-have | check | gate | human | unchecked |", "|---|---|---|---|---|---|", ...lines, "");
  }
  return out.join("\n");
}

/** Parse and check one catalog file against the installation's conveyor.json and route files. */
export function checkCatalogFile(path: string, opts: Partial<CheckOptions> = {}): { catalog: Catalog; problems: Problem[] } {
  const { catalog, problems } = parseCatalog(readFileSync(path, "utf8"));
  const checked = checkCatalog(catalog, {
    configRoot: opts.configRoot ?? getClaudeDir(),
    conveyorCatalog: opts.conveyorCatalog === undefined ? readConveyorCatalog() : opts.conveyorCatalog,
    skipFiles: opts.skipFiles,
    checkIds: opts.checkIds,
  });
  return { catalog, problems: [...problems, ...checked] };
}

/** The video eval set's check ids, loaded on demand (VideoEval imports this file, so never a static import here). */
export async function videoEvalCheckIds(): Promise<Set<string>> {
  const VE = await import("../../../skills/Assay/Tools/VideoEval.ts");
  return new Set((VE.CHECKS as { id: string }[]).map((x) => x.id));
}

// The CLI runs inside an async function, never at top level: a top-level await makes this module (and everything that
// reaches it through ProofReceipt, Calibration and Assay's Proof.ts) impossible to require or bundle, which broke the
// Workflows embedded runner build (Vector WFE-A2, 2026-12-12).
if (import.meta.main) void (async () => {
  const args = process.argv.slice(2);
  const cmd = args[0] === "coverage" ? args.shift() : null;
  const path = args[0] ?? [userCatalogPath(), templateCatalogPath()].find((p) => existsSync(p));
  if (!path) {
    console.error(`no video type catalog at ${userCatalogPath()}; pass a catalog path`);
    process.exit(2);
  }
  if (cmd === "coverage") {
    console.log(coverage(parseCatalog(readFileSync(path, "utf8")).catalog));
    process.exit(0);
  }
  const { catalog, problems } = checkCatalogFile(path, { checkIds: await videoEvalCheckIds() });
  for (const p of problems) console.error(`${p.row ?? "-"}:${p.line} ${p.message}`);
  console.log(`${path}: ${catalog.rows.length} rows, ${problems.length} problems`);
  process.exit(problems.length === 0 ? 0 : 1);
})();

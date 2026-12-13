/**
 * The USER-tree migration ledger, run by `Tools/Migrate.ts`.
 *
 * Each entry is one change an older install's USER tree needs to reach the shape the current release reads. An entry
 * runs when its `introducedIn` is newer than the install's from-version and its id is not yet recorded as applied.
 * Entries run in ledger order, and the order never changes: append new entries at the end.
 *
 * A migration never writes a file directly. It asks the effects object to write or retire a path, and the effects
 * object backs up any existing file first (Migrate.ts). In a dry run the same calls only record what would happen, so
 * the plan a dry run prints is exactly what an apply does.
 *
 * Imports stay inside the skill: this runs from the download directory before ../../../LIFEOS exists.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** What a migration may do to the USER tree. Paths are relative to the USER root. */
export interface Effects {
  /** Create or replace a file; an existing file is backed up first. */
  write(rel: string, content: string): void;
  /** Move a file out of the USER tree into the backup. */
  retire(rel: string): void;
}

export interface MigrationContext {
  /** The real (symlink-resolved) USER root. */
  userDir: string;
  /** The shipped USER template tree, when this install has one. */
  templateDir: string | null;
  /** ISO timestamp of this run. */
  now: string;
  effects: Effects;
}

export interface MigrationOutcome {
  /** False when the tree already had the target shape: nothing was (or would be) written. */
  changed: boolean;
  /** One plain line per thing done, for the report. */
  notes: string[];
}

export interface Migration {
  id: string;
  /** The release that introduced this migration; installs at or past it never need it. New entries are four-level (Major.Minor.Feature.Patch); older entries may stay legacy three-level, and Migrate orders both with compareVersions (M.F.P reads as M.0.F.P). */
  introducedIn: string;
  title: string;
  run(ctx: MigrationContext): MigrationOutcome;
}

// ── shared text helpers ──────────────────────────────────────────────

export function splitFrontmatter(text: string): { fm: Record<string, string>; body: string } {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { fm: {}, body: text };
  const fm: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (kv) fm[kv[1]] = kv[2].trim();
  }
  return { fm, body: text.slice(m[0].length) };
}

/** The section key GenerateTelosSummary derives from an H2 title: dash suffix and trailing parentheticals dropped, lowercased. */
export function sectionKey(title: string): string {
  return title.replace(/\s*[—–-].*$/, "").replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase();
}

/** True when two section keys name the same section (GenerateTelosSummary's plural fallback). */
export function sameSection(a: string, b: string): boolean {
  return a === b || a + "s" === b || a === b + "s";
}

export interface Section { title: string; key: string; body: string }

/** Split markdown into its preamble (before the first H2) and H2 sections. */
export function h2Sections(text: string): { preamble: string; sections: Section[] } {
  const lines = text.split("\n");
  const pre: string[] = [];
  const sections: Section[] = [];
  let cur: { title: string; body: string[] } | null = null;
  let fence = false;
  const flush = () => { if (cur) sections.push({ title: cur.title, key: sectionKey(cur.title), body: cur.body.join("\n").replace(/\s+$/, "") }); };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : line.match(/^##\s+(.+?)\s*$/);
    if (m) { flush(); cur = { title: m[1], body: [] }; continue; }
    (cur ? cur.body : pre).push(line);
  }
  flush();
  return { preamble: pre.join("\n"), sections };
}

/**
 * The lines of a TELOS text the principal wrote: comments, scaffolding (rules, ID-less headings, emphasis-wrapped
 * footnotes), `(sample` placeholders, the SAMPLE TEMPLATE banner, and every line the shipped template itself carries
 * are dropped. What is left is the user's own content.
 */
export function ownLines(text: string, templateText?: string | null): string[] {
  const tpl = new Set((templateText ? splitFrontmatter(templateText).body : "").split("\n").map((l) => l.trim()).filter(Boolean));
  return splitFrontmatter(text).body
    .replace(/<!--[\s\S]*?-->/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .filter((l) => !tpl.has(l))
    .filter((l) => !/\(sample\b/i.test(l) && !/SAMPLE TEMPLATE/.test(l))
    .filter((l) => !/^-{3,}$/.test(l))
    .filter((l) => !(/^#{1,6}\s/.test(l) && !/^#{1,6}\s+[A-Z]+\d+\w?:/.test(l)))
    // Only a whole-line italic footnote (`*…*`, `_…_`), the shape every shipped hint takes. A bold line (`**…**`) or a
    // `* ` bullet that ends in emphasis is the principal's own writing and must count, or their TELOS reads as a sample.
    .filter((l) => !/^(?:\*(?![*\s]).*[^*\s]\*|_(?![_\s]).*[^_\s]_)$/.test(l));
}

/**
 * Did the principal write this file? A file still stamped `provenance: template` counts only when its own lines go
 * beyond the shipped template; with no template to compare against such a file is left alone, since leaving a file in
 * place loses nothing.
 */
export function isUserWritten(text: string, templateText?: string | null): boolean {
  const own = ownLines(text, templateText);
  if (own.length === 0) return false;
  const prov = splitFrontmatter(text).fm.provenance;
  if (prov === "template" && !templateText) return false;
  return true;
}

// ── 8.28.0: consolidate split TELOS files into one TELOS.md ──────────

/** The v7-era split TELOS files and the TELOS.md section each one became (GenerateTelosSummary's legacy map). */
export const SPLIT_TELOS_FILES: ReadonlyArray<readonly [file: string, key: string]> = [
  ["MISSION.md", "mission"], ["PROBLEMS.md", "problems"], ["GOALS.md", "goals"], ["CHALLENGES.md", "challenges"],
  ["RISKS.md", "risks"], ["STRATEGIES.md", "strategies"], ["PROJECTS.md", "projects"], ["NARRATIVES.md", "narratives"],
  ["WISDOM.md", "wisdom"], ["BELIEFS.md", "beliefs"], ["MODELS.md", "models"], ["FRAMES.md", "frames"],
  ["PREDICTIONS.md", "predictions"], ["WRONG.md", "wrong"], ["TRAUMAS.md", "traumas"],
];

/** The unified TELOS.md H2 headings, in order, used when this install has no shipped template to read them from. */
export const FALLBACK_TELOS_HEADINGS: readonly string[] = [
  "Current State (where you are now)",
  "Ideal State (where you want to be)",
  "Mission",
  "Problems (the problems in the world you're trying to solve)",
  "GOALS (measurable milestones toward the problems)",
  "Challenges (things stopping you from hitting your goals)",
  "Risks (RN) (the top scenarios that could take you off the path to your ideal state, each with the current state of prevent, detect, and respond)",
  "Strategies (how you'll overcome the challenges)",
  "Projects (what you're working on to pursue the strategies)",
  "Narratives (talking points for talks, panels, posts)",
  "Wisdom (favorite lessons and aphorisms)",
];

const readIf = (p: string | null): string | null => (p && existsSync(p) ? readFileSync(p, "utf8") : null);

/**
 * A split file's body as a TELOS.md section body: frontmatter, its own H1 and the template's lines dropped, its H2
 * subheadings demoted to H3 so they stay inside the section, and runs of blank lines collapsed.
 * Pass a set to record the resulting line indexes of the demoted headings.
 */
export function splitBodyAsSection(text: string, templateText: string | null, demotedHeadings?: Set<number>): string {
  const tpl = new Set((templateText ? splitFrontmatter(templateText).body : "").split("\n").map((l) => l.trim()).filter(Boolean));
  const out: string[] = [];
  let sawH1 = false;
  for (const raw of splitFrontmatter(text).body.split("\n")) {
    const t = raw.trim();
    if (!sawH1 && /^#\s/.test(t)) { sawH1 = true; continue; }
    if (t && tpl.has(t)) continue;
    if (/\(sample\b/i.test(t) || /SAMPLE TEMPLATE/.test(t)) continue;
    if ((!t && out.length === 0) || (raw === "" && out.at(-1) === "")) continue;
    if (/^##\s/.test(raw)) {
      demotedHeadings?.add(out.length);
      out.push("#" + raw);
    } else {
      out.push(raw);
    }
  }
  return out.join("\n").trim();
}

const titleFor = (key: string, headings: readonly string[]): string =>
  headings.find((h) => sameSection(sectionKey(h), key)) ?? key.charAt(0).toUpperCase() + key.slice(1);

const normalize = (s: string) => s.replace(/\s+/g, " ").trim();

const TELOS_ENTRY = /^(###|[-+*])[ \t]+\*{0,2}[A-Z]+\d+\w?(?:\*{0,2}:|[ \t]+[—–-][ \t]+[^:]+:)/;
const SECTION_BREAK = /^(?:#{1,3}[ \t]|(?:-{3,}|\*{3,}|_{3,})[ \t\r]*$)/;
const LIST_BREAK = /^(?:#{1,6}[ \t]|>|[-+*][ \t]|\d+[.)][ \t]|`{3,}|~{3,})/;
const MERGE_COMMENT = /^<!-- merged from TELOS\/\S+ by migration \S+ -->[ \t\r]*$/;

/** Find entry ranges without treating nested bullets, code, or comments as top-level entries. */
function entryBlocks(lines: string[]): Array<{ start: number; end: number; text: string }> {
  const blocks: Array<{ start: number; end: number; text: string }> = [];
  let start = -1;
  let heading = false;
  let fence = "";
  let inComment = false;
  let trailingComment = -1;
  const finish = (end: number) => {
    if (trailingComment >= 0) end = trailingComment;
    while (end > start + 1 && !lines[end - 1].trim()) end--;
    blocks.push({ start, end, text: lines.slice(start, end).join("\n") });
    start = -1;
    trailingComment = -1;
  };
  for (const [i, line] of lines.entries()) {
    if (inComment) {
      inComment = !line.includes("-->");
      continue;
    }
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
      continue;
    }
    if (MERGE_COMMENT.test(line)) {
      if (start >= 0) finish(i);
      continue;
    }
    if (/^ {0,3}<!--/.test(line)) {
      const close = line.indexOf("-->");
      if (close < 0 || !line.slice(close + 3).trim()) {
        // A detached comment stays outside the entry if no entry content follows it.
        if (start >= 0 && trailingComment < 0 && line.startsWith("<!--") && !lines[i - 1]?.trim()) trailingComment = i;
        inComment = close < 0;
        continue;
      }
    }
    const entry = line.match(TELOS_ENTRY);
    // List items can carry indented continuations and lazy paragraph lines.
    // A heading entry owns the body up to the next entry or section boundary.
    const endsList = !heading && (LIST_BREAK.test(line) || (/^\S/.test(line) && (!lines[i - 1]?.trim() || trailingComment >= 0)));
    if (start >= 0 && (entry || SECTION_BREAK.test(line) || endsList)) finish(i);
    if (line.trim()) trailingComment = -1;
    if (entry) {
      start = i;
      heading = entry[1] === "###";
    }
    if (marker) fence = marker[1];
  }
  if (start >= 0) finish(lines.length);
  return blocks;
}

function missingSplitContent(section: string, split: string, demotedHeadings: ReadonlySet<number>): string {
  const lines = split.split("\n");
  const blocks = entryBlocks(lines);
  const present = new Set(entryBlocks(section.split("\n")).map((block) => normalize(block.text)));
  const duplicates = blocks.filter((block) => present.has(normalize(block.text)));
  // Preserve the existing whole-body shortcut when all entry blocks match.
  if (duplicates.length === blocks.length && normalize(section).includes(normalize(split))) return "";
  for (const { start, end } of duplicates.reverse()) {
    lines.splice(start, end - start);
    // Right-to-left removal keeps the original indexes of preceding headings.
    let heading = start - 1;
    while (heading >= 0 && !lines[heading].trim()) heading--;
    if (!demotedHeadings.has(heading) || TELOS_ENTRY.test(lines[heading])) continue;
    let next = start;
    while (next < lines.length && !lines[next].trim()) next++;
    if (next === lines.length || /^#{1,6}(?:[ \t\r]|$)/.test(lines[next])) lines.splice(heading, 1);
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^(?:[ \t\r]*\n)+|(?:\n[ \t\r]*)+$/g, "");
}

export const telosConsolidate: Migration = {
  id: "8.28.0-telos-consolidate",
  introducedIn: "8.28.0",
  title: "Consolidate split TELOS files (MISSION.md, GOALS.md, …) into one TELOS.md",
  run(ctx) {
    const telosDir = join(ctx.userDir, "TELOS");
    const notes: string[] = [];
    if (!existsSync(telosDir)) return { changed: false, notes: ["no TELOS directory"] };
    const tplDir = ctx.templateDir ? join(ctx.templateDir, "TELOS") : null;
    const tplTelos = readIf(tplDir && join(tplDir, "TELOS.md"));
    const headings = tplTelos ? h2Sections(splitFrontmatter(tplTelos).body).sections.map((s) => s.title) : [...FALLBACK_TELOS_HEADINGS];

    const splits = SPLIT_TELOS_FILES
      .map(([file, key]) => ({ file, key, text: readIf(join(telosDir, file)), tpl: readIf(tplDir && join(tplDir, file)) }))
      .filter((s): s is { file: string; key: string; text: string; tpl: string | null } => s.text !== null && isUserWritten(s.text, s.tpl))
      .map((s) => {
        const demotedHeadings = new Set<number>();
        const body = splitBodyAsSection(s.text, s.tpl, demotedHeadings);
        return { ...s, body, demotedHeadings };
      })
      .filter((s) => s.body.length > 0);
    if (splits.length === 0) return { changed: false, notes: ["no split TELOS file carries the principal's own content"] };

    const telosPath = join(telosDir, "TELOS.md");
    const existing = readIf(telosPath);
    const keepExisting = existing !== null && isUserWritten(existing, tplTelos);

    let result: string;
    if (keepExisting) {
      // Merge into the principal's TELOS.md: fill a section that holds only samples, append to one that has content
      // (unless the split text is already there), and add a section the file lacks at the end.
      const { body } = splitFrontmatter(existing!);
      const fmBlock = existing!.match(/^---\n[\s\S]*?\n---\n?/)?.[0] ?? "";
      const parsed = h2Sections(body);
      for (const s of splits) {
        const sec = parsed.sections.find((x) => sameSection(x.key, s.key));
        if (!sec) {
          parsed.sections.push({ title: titleFor(s.key, headings), key: s.key, body: s.body });
          notes.push(`added section "${titleFor(s.key, headings)}" from TELOS/${s.file}`);
        } else if (ownLines(sec.body, tplTelos).length === 0) {
          sec.body = s.body;
          notes.push(`filled sample-only section "${sec.title}" from TELOS/${s.file}`);
        } else {
          const append = missingSplitContent(sec.body, s.body, s.demotedHeadings);
          if (!append.trim()) {
            notes.push(`TELOS/${s.file} was already in section "${sec.title}"`);
            continue;
          }
          sec.body = `${sec.body}\n\n<!-- merged from TELOS/${s.file} by migration ${telosConsolidate.id} -->\n${append}`;
          notes.push(`appended TELOS/${s.file} to section "${sec.title}"`);
        }
      }
      result = `${fmBlock}${parsed.preamble.replace(/\s+$/, "")}\n\n${parsed.sections.map((x) => `## ${x.title}\n\n${x.body}`.trimEnd()).join("\n\n")}\n`;
    } else {
      // Build TELOS.md from the split files: every shipped heading in order, the principal's content under each one
      // that has it, an empty body for the rest. No sample line survives.
      const byKey = new Map(splits.map((s) => [s.key, s] as const));
      const used = new Set<string>();
      const parts: string[] = [];
      for (const h of headings) {
        const s = [...byKey.values()].find((x) => !used.has(x.key) && sameSection(x.key, sectionKey(h)));
        if (s) { used.add(s.key); notes.push(`section "${h}" from TELOS/${s.file}`); }
        parts.push(s ? `## ${h}\n\n${s.body}` : `## ${h}`);
      }
      for (const s of splits) {
        if (used.has(s.key)) continue;
        parts.push(`## ${titleFor(s.key, headings)}\n\n${s.body}`);
        notes.push(`section "${titleFor(s.key, headings)}" from TELOS/${s.file}`);
      }
      const front = `---\nprovenance: customized\nlast_updated: ${ctx.now}\nlast_updated_by: ${telosConsolidate.id}\nconvention: lifeos-freshness-v1\n---\n`;
      result = `${front}\n# TELOS\n\n${parts.join("\n\n")}\n`;
      notes.push(existing === null ? "created TELOS.md" : "replaced the sample TELOS.md (kept in the backup)");
    }

    ctx.effects.write("TELOS/TELOS.md", result);
    for (const s of splits) {
      ctx.effects.retire(`TELOS/${s.file}`);
      notes.push(`moved TELOS/${s.file} into the backup`);
    }
    return { changed: true, notes };
  },
};

// ── 9.2.58.0: skill preference starters stop being read as the principal's preferences ──

/** The banner line the shipped `.example.md` starters carry and a live copy never needs. */
export const STARTER_BANNER = /^> Example only: no skill reads this file\./;

/**
 * True when every line of `live` is a line of the shipped starter: the same line, or the starter's line with each
 * `{{TOKEN}}` standing for whatever the identity render put there. A line the principal added makes it false.
 */
export function onlyStarterLines(live: string, starter: string): boolean {
  const lines = (t: string) => splitFrontmatter(t).body.split("\n").map((l) => l.trim()).filter(Boolean);
  const exact = new Set<string>();
  const patterns: RegExp[] = [];
  for (const l of lines(starter)) {
    if (STARTER_BANNER.test(l)) continue;
    if (/\{\{[A-Z_]+\}\}/.test(l)) {
      const parts = l.split(/\{\{[A-Z_]+\}\}/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      patterns.push(new RegExp(`^${parts.join(".+?")}$`));
    } else exact.add(l);
  }
  return lines(live).every((l) => exact.has(l) || patterns.some((p) => p.test(l)));
}

/**
 * Before 9.2.58.0 every install copied a `PREFERENCES.md` starter (made-up values for "Alex Example", a fake callback
 * number, example.com sources) into `USER/CUSTOMIZATIONS/SKILLS/<Skill>/`, and the skills read it as the principal's
 * real preferences (public issue #2609, @gjaworski86). The starters now ship as `PREFERENCES.example.md`, which no skill
 * reads. This retires a live preference file only when it is still stamped `provenance: template` and holds nothing
 * beyond its shipped starter; anything the principal changed or stamped stays. Retired files go to the backup.
 */
export const preferenceStarters: Migration = {
  id: "9.2.58.0-preference-starters",
  introducedIn: "9.2.58.0",
  title: "Retire untouched skill PREFERENCES.md starters (they now ship as PREFERENCES.example.md)",
  run(ctx) {
    const skillsDir = join(ctx.userDir, "CUSTOMIZATIONS", "SKILLS");
    const tplSkills = ctx.templateDir ? join(ctx.templateDir, "CUSTOMIZATIONS", "SKILLS") : null;
    if (!existsSync(skillsDir) || !tplSkills || !existsSync(tplSkills)) return { changed: false, notes: ["no skill customizations or no shipped starters to compare against"] };
    const notes: string[] = [];
    let changed = false;
    for (const skill of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!skill.isDirectory()) continue;
      for (const name of readdirSync(join(skillsDir, skill.name))) {
        if (name.toLowerCase() !== "preferences.md") continue;
        const rel = `CUSTOMIZATIONS/SKILLS/${skill.name}/${name}`;
        const starter = readIf(join(tplSkills, skill.name, name.replace(/\.md$/, ".example.md")));
        const live = readIf(join(skillsDir, skill.name, name));
        if (starter === null || live === null) continue;
        if (splitFrontmatter(live).fm.provenance !== "template" || !onlyStarterLines(live, starter)) {
          notes.push(`kept ${rel}: it carries the principal's own content`);
          continue;
        }
        ctx.effects.retire(rel);
        notes.push(`moved the unedited starter ${rel} into the backup; ${name.replace(/\.md$/, ".example.md")} beside it shows the format`);
        changed = true;
      }
    }
    return { changed, notes: notes.length ? notes : ["no skill preference starter in place"] };
  },
};

// ── 9.2.58.0: the principal's rules file follows its renames into CONFIG/PREFERENCES.md ──

/** Earlier names of `CONFIG/PREFERENCES.md`, newest first: 8.x OPERATIONAL_PREFERENCES.md, 7.x OPERATIONAL_RULES.md. */
export const LEGACY_PREFERENCES = ["CONFIG/OPERATIONAL_PREFERENCES.md", "CONFIG/OPERATIONAL_RULES.md"] as const;

/**
 * Did the principal write this legacy rules file? Yes when it is not stamped as the template, or when, read under the
 * current names, it has lines the current template does not. A file still carrying the shipped stamp pair
 * (`last_updated_by: template` at the 1970 epoch) is the untouched stub of its release and is never carried.
 */
export function legacyIsOwn(text: string, template: string | null): boolean {
  const { fm } = splitFrontmatter(text);
  if (fm.provenance !== "template") return ownLines(text).length > 0;
  if (fm.last_updated_by === "template" && /^1970-01-01/.test(fm.last_updated ?? "")) return false;
  const renamed = text.replaceAll("OPERATIONAL_PREFERENCES.md", "PREFERENCES.md").replaceAll("OPERATIONAL_RULES.md", "PREFERENCES.md").replaceAll("LIFEOS/LIFEOS_SYSTEM_PROMPT.md", "LIFEOS/CONSTITUTION.md");
  return template !== null && ownLines(renamed, template).length > 0;
}

/**
 * The rules file was renamed twice, and the update only ever laid the new blank template beside the old file, so the
 * next session loaded no rules and nothing said so (public issue #2439, @hjbrandt). This carries the newest legacy file
 * the principal wrote into `CONFIG/PREFERENCES.md` when that file is still the shipped template (which goes to the
 * backup), and moves the legacy file into the backup. When both hold the principal's own rules, neither is touched.
 */
export const preferencesRename: Migration = {
  id: "9.2.58.0-preferences-rename",
  introducedIn: "9.2.58.0",
  title: "Carry OPERATIONAL_PREFERENCES.md (8.x) or OPERATIONAL_RULES.md (7.x) into CONFIG/PREFERENCES.md",
  run(ctx) {
    const target = "CONFIG/PREFERENCES.md";
    const current = readIf(join(ctx.userDir, target));
    const template = readIf(ctx.templateDir && join(ctx.templateDir, target));
    const legacy = LEGACY_PREFERENCES
      .map((rel) => ({ rel, text: readIf(join(ctx.userDir, rel)) }))
      .filter((l): l is { rel: (typeof LEGACY_PREFERENCES)[number]; text: string } => l.text !== null && legacyIsOwn(l.text, template));
    if (legacy.length === 0) return { changed: false, notes: ["no earlier rules file carries the principal's own rules"] };
    if (current !== null && isUserWritten(current, template)) {
      return { changed: false, notes: [`kept ${target} and ${legacy.map((l) => l.rel).join(", ")}: each holds the principal's own rules; merge them by hand`] };
    }
    const [from] = legacy;
    ctx.effects.write(target, from!.text);
    const notes = [`carried ${from!.rel} into ${target}${current !== null ? " (the blank template it replaced is in the backup)" : ""}`];
    for (const l of legacy) {
      ctx.effects.retire(l.rel);
      notes.push(`moved ${l.rel} into the backup`);
    }
    return { changed: true, notes };
  },
};

// ── 9.3.209.4: an 8.761.0 config gets the ElevenLabs main voice a fresh install ships ──

/** The USER-relative path of the principal's config. */
export const LIFEOS_CONFIG_REL = "CONFIG/LIFEOS_CONFIG.toml";

/**
 * The public default main voice, used when the shipped template cannot be read. Equal to the template's (a test holds them together).
 * A premade voice, which every ElevenLabs plan can use through the API; the earlier default, the library voice Rachel,
 * returns 402 on a free key (public issue #3288).
 */
export const PUBLIC_DEFAULT_MAIN_VOICE = { voiceId: "EXAVITQu4vr4xnSDxMaL", voiceName: "Sarah" } as const;

/** The `[da.voices.main]` header line, alone on its line with an optional trailing comment. */
const MAIN_VOICE_HEADER = /^[ \t]*\[[ \t]*da[ \t]*\.[ \t]*voices[ \t]*\.[ \t]*main[ \t]*\][ \t]*(?:#.*)?$/m;

type Toml = Record<string, unknown>;
const isTable = (v: unknown): v is Toml => v !== null && typeof v === "object" && !Array.isArray(v);
const tableAt = (root: unknown, keys: readonly string[]): Toml | undefined => {
  let cur: unknown = root;
  for (const k of keys) { if (!isTable(cur)) return undefined; cur = cur[k]; }
  return isTable(cur) ? cur : undefined;
};
const parseToml = (text: string): Toml | null => { try { const v: unknown = Bun.TOML.parse(text); return isTable(v) ? v : null; } catch { return null; } };

/** The template's main voice id and name, or the public default when the template is absent or names none. */
export function templateMainVoice(templateText: string | null): { voiceId: string; voiceName: string } {
  const main = templateText === null ? undefined : tableAt(parseToml(templateText), ["da", "voices", "main"]);
  const id = main?.voice_id;
  if (typeof id !== "string" || id.trim() === "") return { ...PUBLIC_DEFAULT_MAIN_VOICE };
  return { voiceId: id.trim(), voiceName: typeof main?.voice_name === "string" ? main.voice_name : "" };
}

/**
 * The config text with `voice_id` (and `voice_name`, when the section has none) added under `[da.voices.main]`, or
 * null when the edit cannot be made safely: no header line to insert under while the table exists in another form
 * (inline or dotted keys), or a result that does not parse to exactly the old values plus the added keys. Every other
 * line, comment and value is kept; a legacy Fish `fish_reference_id` stays as the principal wrote it.
 */
export function withMainVoiceId(text: string, voice: { voiceId: string; voiceName: string }, migrationId: string): string | null {
  const before = parseToml(text);
  if (before === null) return null;
  const main = tableAt(before, ["da", "voices", "main"]);
  const addName = voice.voiceName !== "" && main?.voice_name === undefined && main?.voiceName === undefined;
  const lines = [
    `# voice_id added by migration ${migrationId}: the public default ElevenLabs voice (Fish Audio was retired). The LifeOS Interview sets your own; voice stays off until ELEVENLABS_API_KEY is set.`,
    `voice_id = ${JSON.stringify(voice.voiceId)}`,
    ...(addName ? [`voice_name = ${JSON.stringify(voice.voiceName)}`] : []),
  ];
  const header = text.match(MAIN_VOICE_HEADER);
  let next: string;
  if (header?.index !== undefined) {
    const at = header.index + header[0].length;
    next = `${text.slice(0, at)}\n${lines.join("\n")}${text.slice(at)}`;
  } else if (main === undefined) {
    next = `${text.replace(/\s*$/, "")}\n\n[da.voices.main]\n${lines.join("\n")}\n`;
  } else {
    return null;
  }
  const after = parseToml(next);
  if (after === null) return null;
  const expected = structuredClone(before);
  const da = isTable(expected.da) ? expected.da : (expected.da = {});
  const voices = isTable(da.voices) ? da.voices : (da.voices = {});
  const target = isTable(voices.main) ? voices.main : (voices.main = {});
  delete target.voiceId; // a camelCase voiceId never satisfied the ElevenLabs reader's snake_case key first; voice_id now wins
  target.voice_id = voice.voiceId;
  if (addName) target.voice_name = voice.voiceName;
  const got = structuredClone(after);
  const gotMain = tableAt(got, ["da", "voices", "main"]);
  if (gotMain !== undefined) delete gotMain.voiceId;
  return Bun.deepEquals(got, expected, true) ? next : null;
}

/**
 * An 8.761.0 config's `[da.voices.main]` may name only a legacy Fish voice clone (`fish_reference_id`). ElevenLabs reads
 * `voice_id`, and LifeosConfig.ts loads a main voice without one with voice off (Release losi-67c32ea, defect A). This
 * adds the voice a fresh install ships, the template's `voice_id`, to a config whose main voice names none, so an
 * upgraded install ends where a fresh one starts. A config that already names a voice_id is
 * left alone, as is one whose main voice cannot be edited safely (the note says to set it by hand).
 */
export const mainVoiceId: Migration = {
  id: "9.3.209.4-main-voice-id",
  introducedIn: "9.3.209.4",
  title: "Give an 8.761.0 config's [da.voices.main] the ElevenLabs voice_id a fresh install ships (Fish Audio was retired)",
  run(ctx) {
    const abs = join(ctx.userDir, LIFEOS_CONFIG_REL);
    if (!existsSync(abs)) return { changed: false, notes: [`no ${LIFEOS_CONFIG_REL}`] };
    if (lstatSync(abs).isSymbolicLink()) return { changed: false, notes: [`kept ${LIFEOS_CONFIG_REL}: it is a symlink, so its owner sets voice_id under [da.voices.main] by hand`] };
    const text = readFileSync(abs, "utf8");
    const parsed = parseToml(text);
    if (parsed === null) return { changed: false, notes: [`kept ${LIFEOS_CONFIG_REL}: it does not parse as TOML, so nothing was edited`] };
    const main = tableAt(parsed, ["da", "voices", "main"]);
    const id = main?.voice_id ?? main?.voiceId;
    if (typeof id === "string" && id.trim() !== "") return { changed: false, notes: ["[da.voices.main] already names a voice_id"] };
    if (id !== undefined && typeof id !== "string") return { changed: false, notes: [`kept ${LIFEOS_CONFIG_REL}: [da.voices.main] voice_id is not a string; fix it by hand`] };
    const voice = templateMainVoice(readIf(ctx.templateDir && join(ctx.templateDir, LIFEOS_CONFIG_REL)));
    const next = withMainVoiceId(text, voice, mainVoiceId.id);
    if (next === null) return { changed: false, notes: [`kept ${LIFEOS_CONFIG_REL}: [da.voices.main] could not be edited safely; set voice_id there by hand (the LifeOS Interview sets it)`] };
    ctx.effects.write(LIFEOS_CONFIG_REL, next);
    const fish = main !== undefined && main.fish_reference_id !== undefined; // a legacy Fish key: never read for voice, only reported
    return { changed: true, notes: [`set [da.voices.main] voice_id to the public default ElevenLabs voice${voice.voiceName ? ` (${voice.voiceName})` : ""}${fish ? "; the legacy Fish fish_reference_id is no longer read and stays as written" : ""}; the LifeOS Interview sets your own`] };
  },
};

/** The ledger. Append only; never reorder or renumber an id that has shipped. */
export const MIGRATIONS: readonly Migration[] = [telosConsolidate, preferenceStarters, preferencesRename, mainVoiceId];

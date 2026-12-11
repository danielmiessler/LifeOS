#!/usr/bin/env bun
/**
 * @version 1.0.0.4
 * KnowledgeWriteGuard.hook.ts — schema feedback at the moment a note is written.
 *
 * PURPOSE:
 * `MemorySystem.renderInitialNote` is the sanctioned way a Knowledge note is
 * born on the schema, but nothing prevents a writer from bypassing it. A bulk
 * import that does so writes every note off-schema, and every writer afterwards
 * reads a neighbouring note, copies its frontmatter, and spreads the legacy
 * dialect further — copying a sibling is the intuitive move and is precisely the
 * wrong one. The convention was documented and unenforced.
 *
 * `handlers/KnowledgeConformance.ts` reports the damage on the SessionEnd pass.
 * This reports it at the write, while the author is still in the loop and the
 * fix is one edit rather than a migration.
 *
 * TRIGGER: PostToolUse (Write | Edit | MultiEdit)
 *
 * CONTRACT:
 *   Advisory only. Emits `additionalContext` naming the violations and the
 *   canonical writer. NEVER blocks — the note is already on disk by PostToolUse,
 *   and a hard gate on note-writing would be worse than the drift it prevents.
 *   Silent for every path outside MEMORY/KNOWLEDGE/<Type>/<slug>.md, including
 *   `_index.md` and `_schema.md`.
 *
 * FAIL POLICY: fail-SILENT everywhere. Unparseable input, absent file, any
 * internal throw → exit 0 with no output.
 *
 * Ported from public PR #1687, @elhoim.
 */

import { readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { getLifeosDir } from "./lib/paths";
import { emitContext, readStdinJson } from "./lib/hook-stdin";
import {
  parseNote,
  validate,
  slugFromPath,
  DIR_TO_TYPE,
  ENVELOPE,
  PER_TYPE_REQUIRED,
  RELATION_VOCAB,
  SCHEMA_VERSION,
  type CanonicalType,
  type Violation,
} from "../LIFEOS/TOOLS/KnowledgeSchema";

/** Resolved per call, so the guard follows the install it runs in even when another module loaded it first. */
const knowledgeRoot = (): string => join(getLifeosDir(), "MEMORY", "KNOWLEDGE");
const MAX_LISTED = 6;

/** The note's directory decides its type; anything outside a typed dir is not a note. */
function knowledgeNoteOf(path: string): { real: string; dir: string; name: string } | null {
  if (!path.endsWith(".md")) return null;
  // public issue #2721, @drpaulobernardy: LIFEOS/MEMORY is a symlink into the USER repo, so a write through
  // the real path never matched the lexical Knowledge folder. Dereference both sides before the boundary check.
  // Fail open: any realpath error means the guard stays silent, as before.
  let real: string;
  let base: string;
  try {
    real = realpathSync(path);
    base = realpathSync(knowledgeRoot());
  } catch {
    return null;
  }
  if (!real.startsWith(base + sep)) return null;
  const rest = real.slice(base.length + 1).split(sep);
  if (rest.length !== 2) return null; // must be KNOWLEDGE/<Dir>/<file>.md
  const [dir, name] = rest as [string, string];
  if (!name.endsWith(".md") || name.startsWith("_")) return null;
  return Object.hasOwn(DIR_TO_TYPE, dir) ? { real, dir, name } : null;
}

type GuardInput = { hook_event_name?: string; tool_input?: { file_path?: string } };

function diagnose(path: string, type: CanonicalType): Violation[] {
  try {
    return validate(parseNote(readFileSync(path, "utf-8")), slugFromPath(path), type);
  } catch {
    return [{ key: "frontmatter", problem: "could not be parsed" }];
  }
}

/** Render only schema-owned strings. Validator problems can contain untrusted note values. */
function guidance({ key, problem }: Violation, type: CanonicalType): string {
  if (key === "frontmatter") return "invalid-frontmatter";
  if (key === "convention") return `invalid-convention — use ${SCHEMA_VERSION}`;
  if (key === "type") return `invalid-type — use ${type}`;
  if (key === "related") return `invalid-relation — check dates, sources and relation types (${RELATION_VOCAB.join(", ")})`;
  const field = ENVELOPE.find((entry) => entry.key === key);
  const fieldName = field?.key ?? Object.values(PER_TYPE_REQUIRED).flat().find((name) => name === key);
  if (!fieldName) return "invalid-field";
  if (problem.startsWith("required")) return `required-field — ${fieldName}`;
  if (field?.values) return `invalid-select — ${fieldName} must be one of ${field.values.join(" | ")}`;
  return `invalid-field — ${fieldName}`;
}

/** Advisory additionalContext for an off-schema Knowledge note write, else null. */
export function run(input: GuardInput): string | null {
  const note = knowledgeNoteOf(input.tool_input?.file_path ?? "");
  if (!note) return null;
  const type = DIR_TO_TYPE[note.dir]!;
  const violations = diagnose(note.real, type);
  if (violations.length === 0) return null;

  const listed = violations.slice(0, MAX_LISTED).map((v) => `  - ${guidance(v, type)}`);
  const more = violations.length > MAX_LISTED ? `\n  …and ${violations.length - MAX_LISTED} more` : "";
  const reference = /^[A-Za-z0-9][A-Za-z0-9._-]{0,59}\.md$/.test(note.name) ? `${note.dir}/${note.name}` : `${note.dir}/ (edited note)`;

  return (
    `⚠ Knowledge note written off-schema — \`${reference}\`\n` +
    listed.join("\n") +
    more +
    `\n\nNotes are born on the schema via \`MemorySystem.renderInitialNote\`. ` +
    `Do not hand-write frontmatter by copying a sibling — that is how a legacy dialect spreads. ` +
    `Inspect the edited note locally with \`bun hooks/KnowledgeWriteGuard.hook.ts --inspect <note-path>\`. ` +
    `Run \`bun LIFEOS/TOOLS/MigrateKnowledge.ts\` (dry-run by default) for a bulk repair.`
  );
}

if (import.meta.main) {
  if (process.argv[2] === "--inspect") {
    const note = knowledgeNoteOf(process.argv[3] ?? "");
    if (!note) {
      console.error("Pass a note in a typed Knowledge directory to --inspect.");
      process.exit(1);
    }
    console.log(JSON.stringify(diagnose(note.real, DIR_TO_TYPE[note.dir]!), null, 2));
    process.exit(0);
  }
  const input = await readStdinJson();
  if (input) emitContext((input.hook_event_name as string) || "PostToolUse", run(input as GuardInput));
  process.exit(0);
}

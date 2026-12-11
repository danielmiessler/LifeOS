#!/usr/bin/env bun
/**
 * @version 1.0.1.3
 * GenerateKnowledgeSchemaDoc — regenerate `MEMORY/KNOWLEDGE/_schema.md` FROM
 * `KnowledgeSchema.ts`, so the human-readable schema doc is derived from the code
 * and can never drift from it (the two-homes drift that produced three dialects
 * is what this kills). Same pattern as ArchitectureSummaryGenerator.
 *
 * The code is the single source of truth; this doc is generated. Run after any
 * change to the ENVELOPE / types / relation vocab in KnowledgeSchema.ts.
 *
 * CLI:
 *   bun GenerateKnowledgeSchemaDoc.ts            # write the doc
 *   bun GenerateKnowledgeSchemaDoc.ts --stdout   # print, don't write
 */

import { writeFileSync, mkdirSync } from "node:fs";
import { resolve as pathResolve, dirname } from "node:path";
import { homedir } from "node:os";
import { getLifeosDir } from "./Paths";
import {
  ENVELOPE, CANONICAL_TYPES, TYPE_TO_DIR, PER_TYPE_REQUIRED,
  RELATION_VOCAB, SOURCE_KINDS, STATUS_VALUES, SCHEMA_VERSION,
} from "./KnowledgeSchema";

// Resolve through the shared resolver, not homedir(): hardcoding the home
// profile here meant a sandbox/scratch-configRoot install silently wrote its
// schema doc into the REAL ~/.claude profile on any machine that had one, and
// ENOENT'd on any machine that didn't
// (discussion #1900 finding 2, @Patrickraveaux).
const OUT = pathResolve(getLifeosDir(), "MEMORY/KNOWLEDGE/_schema.md");

/** Absolute path of the generated doc — importers compare against it. */
export const SCHEMA_DOC_PATH = OUT;

export function render(): string {
  const L: string[] = [];
  L.push("---");
  L.push('title: "Knowledge Archive Schema"');
  L.push("type: moc");
  L.push("generated: true");
  L.push("---");
  L.push("");
  L.push(`# Knowledge Archive Schema — ${SCHEMA_VERSION}`);
  L.push("");
  L.push("> **Generated from `LIFEOS/TOOLS/KnowledgeSchema.ts` — do not edit by hand.**");
  L.push("> Regenerate: `bun ~/.claude/LIFEOS/TOOLS/GenerateKnowledgeSchemaDoc.ts`.");
  L.push("> The code is the single source of truth; `KnowledgeLint.ts` enforces this contract, `MigrateKnowledge.ts` brings old notes onto it, and new notes are born on it via `MemorySystem.renderInitialNote`.");
  L.push("");
  L.push("The archive stores **entities** — things you'd look up later. Every note is one of the object types below, carries the **Core Envelope** of flat typed frontmatter, and links to others via typed `related:` edges. Topic is a **tag**, entity is a **type**.");
  L.push("");

  L.push("## Object Types");
  L.push("");
  L.push("| Type | Directory |");
  L.push("|---|---|");
  for (const t of CANONICAL_TYPES) L.push(`| \`${t}\` | \`${TYPE_TO_DIR[t]}/\` |`);
  L.push("");

  L.push("## Core Envelope (every note, every type)");
  L.push("");
  L.push("Flat and typed on purpose: flat scalar/list fields query natively in a `kb query` CLI, Obsidian Bases, and Pulse alike (Obsidian Properties have no nested-object type). `related` is the one nested field — a typed-edge list, queryable via `kb`/Dataview.");
  L.push("");
  L.push("| Field | Format | Required | Query it unlocks |");
  L.push("|---|---|---|---|");
  for (const f of ENVELOPE) {
    const req = f.required ? "**yes**" : "no";
    const fmt = f.values ? `${f.format} (${f.values.join(" \\| ")})` : f.format;
    L.push(`| \`${f.key}\` | ${fmt} | ${req} | ${f.query} |`);
  }
  L.push("");

  L.push("## Per-Type Required Fields (beyond the envelope)");
  L.push("");
  L.push("| Type | Additional required |");
  L.push("|---|---|");
  for (const t of CANONICAL_TYPES) {
    const extra = PER_TYPE_REQUIRED[t];
    L.push(`| \`${t}\` | ${extra.length ? extra.map((k) => `\`${k}\``).join(", ") : "— (envelope only)"} |`);
  }
  L.push("");
  // The waiver lives in validate(), not in the PER_TYPE_REQUIRED table this
  // generator reads, so it has to be stated here or the doc would declare a
  // requirement the linter does not enforce. (public PR #1684, @elhoim)
  L.push("**Waived for internal notes.** A note with `source_kind: internal` has no external origin — it *is* the primary artifact (an own-prose capture, a design decision, a corpus this system built). Demanding a `source_url` of it asks for a URL that cannot exist, so the `source_*` requirements above are skipped when `source_kind` is `internal`. Externally-sourced notes still must carry their provenance.");
  L.push("");
  L.push("A note missing an optional per-type source field (e.g. a research note with no `source_url`) is **envelope-conformant but incomplete** — Lint reports it as an enrichment gap, not a schema failure.");
  L.push("");

  L.push("## Controlled Vocabularies");
  L.push("");
  L.push(`- **\`source_kind\`**: ${SOURCE_KINDS.map((s) => `\`${s}\``).join(" · ")}`);
  L.push(`- **\`status\`**: ${STATUS_VALUES.map((s) => `\`${s}\``).join(" · ")}`);
  L.push(`- **\`related.type\`** (closed-but-curated): ${RELATION_VOCAB.map((s) => `\`${s}\``).join(" · ")}`);
  L.push("");
  L.push("Bookmarks are NOT a type: an unprocessed saved URL is `status: inbox` + `source_kind: bookmark` on the type it will become; `ingest` promotes it.");
  L.push("");
  // public PR #2042, @hjbrandt — the two types the old four-type lists never explained.
  L.push("A `book` note is about a book. The book is the thing you would look up later. One insight you took from a book is its own note, usually `type: idea`, with the book credited in `source_author` and `source_name`.");
  L.push("");
  L.push("A `blog` note is the post itself: the article's own text, archived whole. A note about what a post taught you is its own type, usually `idea`, with `source_kind: blog` carrying the provenance.");
  L.push("");

  L.push("## Querying");
  L.push("");
  L.push("```bash");
  L.push("bun ~/.claude/LIFEOS/TOOLS/KnowledgeQuery.ts --source-author \"<name>\"");
  L.push("bun ~/.claude/LIFEOS/TOOLS/KnowledgeQuery.ts --type idea --tag security --created-after 2026-05");
  L.push("bun ~/.claude/LIFEOS/TOOLS/KnowledgeQuery.ts --related-type contradicts --slugs");
  L.push("bun ~/.claude/LIFEOS/TOOLS/KnowledgeQuery.ts --quality-max 2 --count   # stubs to enrich");
  L.push("bun ~/.claude/LIFEOS/TOOLS/KnowledgeLint.ts                            # conformance");
  L.push("```");
  L.push("");
  L.push("The archive is markdown+YAML, so once fields are consistent, Obsidian Bases queries `KNOWLEDGE/` as a database with zero extra code.");
  L.push("");
  L.push("## Rationale & History");
  L.push("");
  L.push("This contract is the product of a three-dialect migration design pass.");
  L.push("");
  return L.join("\n");
}

function main() {
  const doc = render();
  if (process.argv.includes("--stdout")) { console.log(doc); return; }
  // Fresh installs have no KNOWLEDGE dir yet — without this the generator
  // exits 1 mid-deploy (discussion #1900 finding 2, @Patrickraveaux).
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, doc, "utf8");
  console.log(`✓ wrote ${OUT.replace(homedir(), "~")} (${doc.split("\n").length} lines, generated from KnowledgeSchema.ts)`);
}

// Guarded so the doc-integrity handler can import `render()` without the
// generator writing as a side effect of the import (public PR #1685, @elhoim —
// which spawned a subprocess to dodge exactly this). CLI behaviour is unchanged.
if (import.meta.main) main();

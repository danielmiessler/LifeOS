#!/usr/bin/env bun
/**
 * KnowledgeConformance.ts — Knowledge Archive note conformance reporter
 *
 * PURPOSE:
 * RebuildKnowledgeSchema keeps `_schema.md` honest against `KnowledgeSchema.ts`,
 * so the DOC can no longer drift from the CODE. Nothing checked whether the
 * NOTES conform to either: `KnowledgeLint.ts` exists and works, but every
 * reference to it in the tree is prose telling a human to run it, so note-level
 * conformance was only ever measured when someone remembered to type the
 * command. That is how a bulk import can write thousands of off-schema notes,
 * have later writers copy the legacy frontmatter from a neighbour, and spread a
 * dead dialect through the archive without a single warning.
 *
 * TRIGGER: SessionEnd (step knowledge-conformance of SessionEndMaintenance.hook.ts)
 *
 * READS:
 *   MEMORY/KNOWLEDGE/<Type>/*.md (the canonical dirs, from KnowledgeSchema)
 *
 * WRITES:
 *   stderr (audit log with [KnowledgeConformance] tag)
 *   STATE/events.jsonl (typed event: doc.integrity.knowledge_conformance,
 *     via hooks/lib/events.ts — full finding set on every completed check,
 *     empty set included, so a repaired archive clears the SessionStart digest.
 *     The no-KNOWLEDGE-dir early return emits NOTHING: it is a skip, not a
 *     clean bill of health.)
 *
 * SIDE EFFECTS:
 *   None — read-only. Non-conformance is a soft warning and never blocks,
 *   matching MemoryDirIntegrity's contract.
 *
 * Ported from public PR #1686, @elhoim; routed through the shared event
 * emitter per public PR #1758, @anikinsasha.
 */

import { readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { getLifeosDir } from '../lib/paths';
import { emitFindingSet } from '../lib/events';
import {
  parseNote,
  validate,
  slugFromPath,
  ALL_DIRS,
  DIR_TO_TYPE,
  buildSlugIndex,
  resolveRelatedTargets,
  DEAD_RELATED_LINK,
  AMBIGUOUS_RELATED_LINK,
  type CanonicalType,
} from '../../LIFEOS/TOOLS/KnowledgeSchema';

const TAG = '[KnowledgeConformance]';
const LIFEOS_DIR = getLifeosDir();
const MEMORY_DIR = join(LIFEOS_DIR, 'MEMORY');
const KNOWLEDGE_DIR = join(MEMORY_DIR, 'KNOWLEDGE');

export async function handleKnowledgeConformance(): Promise<void> {
  const startTime = Date.now();
  if (!existsSync(KNOWLEDGE_DIR)) return;

  console.error(`${TAG} === Starting knowledge conformance check ===`);

  let total = 0;
  let conformant = 0;
  const byDir: Record<string, { n: number; ok: number }> = {};
  const violationCounts: Record<string, number> = {};

  // Dir list comes from the schema's own TYPE_TO_DIR, so a new canonical type
  // is covered without editing this handler.
  const notesByDir = new Map<string, string[]>();
  for (const dir of ALL_DIRS) {
    const dirPath = join(KNOWLEDGE_DIR, dir);
    if (!existsSync(dirPath)) continue;
    try {
      // `_`-prefixed files are generated surfaces (_index.md, _schema.md), not notes.
      notesByDir.set(dir, readdirSync(dirPath).filter((f) => f.endsWith('.md') && !f.startsWith('_')).map((f) => join(dirPath, f)));
    } catch {
      continue;
    }
  }
  // related: targets resolve against every note in every dir: a slug no note has is a dead link, a slug two
  // dirs both hold is an ambiguous one. One class each, no counts in the text, so the finding key is stable.
  // public issue #2828, @Luo0oo
  const slugIndex = buildSlugIndex([...notesByDir.values()].flat());

  for (const [dir, paths] of notesByDir) {
    const dirType = DIR_TO_TYPE[dir] as CanonicalType;
    byDir[dir] = { n: 0, ok: 0 };

    for (const path of paths) {
      total++;
      byDir[dir].n++;
      try {
        const parsed = parseNote(readFileSync(path, 'utf-8'));
        const violations = validate(parsed, slugFromPath(path), dirType);
        const { dead, ambiguous } = resolveRelatedTargets(parsed, slugIndex);
        if (dead.length > 0) violations.push({ key: 'related', problem: `${DEAD_RELATED_LINK} (a slug no note has)` });
        if (ambiguous.length > 0) violations.push({ key: 'related', problem: `${AMBIGUOUS_RELATED_LINK} (a slug 2+ dirs hold)` });
        if (violations.length === 0) {
          conformant++;
          byDir[dir].ok++;
        } else {
          for (const v of violations) {
            const key = `${v.key} — ${v.problem}`;
            violationCounts[key] = (violationCounts[key] || 0) + 1;
          }
        }
      } catch {
        violationCounts['unparseable frontmatter'] = (violationCounts['unparseable frontmatter'] || 0) + 1;
      }
    }
  }

  const nonConformant = total - conformant;
  const pct = total > 0 ? ((conformant / total) * 100).toFixed(1) : '0.0';
  const ranked = Object.entries(violationCounts).sort((a, b) => b[1] - a[1]);

  // One finding per violation CLASS, not per note. The key is the violation
  // text alone — the note tally lives in `detail`, because a key carrying a
  // count re-fires the SessionStart digest on every run that fixes one note.
  emitFindingSet({
    type: 'doc.integrity.knowledge_conformance',
    source: 'KnowledgeConformance',
    findings: ranked.map(([problem, count]) => ({
      kind: 'off_schema',
      key: `off_schema:${problem}`,
      // The migrator cannot repair a link target; the lint lists the notes to fix by hand (#2828).
      detail: `${count} note${count === 1 ? '' : 's'} off-schema: ${problem}. Repair: ${
        problem.includes(DEAD_RELATED_LINK) || problem.includes(AMBIGUOUS_RELATED_LINK)
          ? 'fix the link by hand (bun LIFEOS/TOOLS/KnowledgeLint.ts --list 40)'
          : 'bun LIFEOS/TOOLS/MigrateKnowledge.ts'
      }`,
    })),
    extra: {
      total,
      conformant,
      non_conformant: nonConformant,
      conformance_pct: Number(pct),
      per_dir: byDir,
    },
  });

  if (nonConformant > 0) {
    console.error(
      `${TAG} [WARN] ${nonConformant}/${total} notes off-schema (${pct}% conformant). Repair: bun LIFEOS/TOOLS/MigrateKnowledge.ts`,
    );
    for (const [problem, count] of ranked.slice(0, 3)) {
      console.error(`${TAG}   ${count}× ${problem}`);
    }
  }

  const elapsed = Date.now() - startTime;
  console.error(`${TAG} === Check complete (${elapsed}ms, ${pct}% conformant, ${total} notes) ===`);
}

// Allow running standalone for verification.
if (import.meta.main) {
  handleKnowledgeConformance().catch((err) => {
    console.error(`${TAG} Fatal:`, err);
    process.exit(1);
  });
}

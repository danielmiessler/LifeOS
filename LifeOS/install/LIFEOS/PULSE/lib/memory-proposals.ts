/**
 * memory-proposals — pure helpers for the Tier-C proposal queue.
 *
 * Queue I/O, lifecycle marking, observability logging, and edit application
 * for memory-system proposals. The MemoryReviewer writes and auto-applies
 * high-confidence rows; pending rows surface via the Pulse dashboard and the
 * inline 🧠 MEMORY line. (Formerly telegram-proposals — the Telegram
 * surfacing channel was removed 2026-07-15.)
 *
 * Decision path: the four `*Proposal` writers below are the shipped exit for a
 * human-gated row — accept, reject, edit, or applied-elsewhere. `TERMINAL_STATUSES`
 * is the single authority on which statuses are resolved; every consumer that
 * counts or filters the queue imports it instead of hand-rolling a list (a
 * hand-rolled list is how rejected/accepted rows stayed "pending" forever —
 * public issue #1610, @xmasyx). The deterministic CLI over these writers is
 * `LIFEOS/TOOLS/ProposalDecide.ts`; Pulse and channel surfaces are free to wrap
 * the same functions rather than reimplementing the transitions.
 * (public issues #1804, #1805, @catchingknives)
 */

import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  PENDING_PROPOSALS_PATH,
  inferProposalKind,
  pinProposalTargetFile,
  type ProposalTargetKind,
} from "../../TOOLS/MemoryTypes";
import { assertInsideUserData } from "../../TOOLS/lib/ForeignDataCheck";
import { withProposalQueueLock } from "../../TOOLS/lib/ProposalLock";
import { claudeDirFor } from "../../TOOLS/Paths";

const HOME = process.env.HOME ?? homedir();
const OBS_DIR = join(claudeDirFor(process.env, HOME), "LIFEOS", "MEMORY", "OBSERVABILITY");
const PROPOSAL_REPLIES_LOG_PATH = join(OBS_DIR, "proposal-replies.jsonl");
const IDENTITY_PROPOSALS_LOG_PATH = join(OBS_DIR, "identity-proposals.jsonl");

/**
 * Lifecycle states:
 *   pending           — fresh from MemorySystem.add, awaiting surface or auto-apply
 *   sent              — surfaced to the principal; awaiting reply
 *   accepted          — principal replied `yes`, edit applied
 *   rejected          — principal replied `no`
 *   edited            — principal replied `edit <text>`, alternate text applied
 *   auto-applied      — confidence ≥ threshold; reviewer applied without surfacing
 *   applied-elsewhere — the capture was correct but the content landed somewhere
 *                       other than target_file (a skill, an ISA, a hook). The row
 *                       is resolved; nothing is owed to target_file. Without this
 *                       state the only honest options were a false `accepted` or
 *                       a `rejected` that lies about a good capture
 *                       (public issue #1804, @catchingknives).
 */
export type ProposalStatus =
  | "pending"
  | "sent"
  | "accepted"
  | "rejected"
  | "edited"
  | "auto-applied"
  | "applied-elsewhere";

/**
 * The one authority on "this row is resolved". Consumers that count or filter
 * the queue import this instead of writing their own list — the hand-rolled
 * variants drifted apart and left resolved rows counted as pending
 * (public issue #1805, @catchingknives).
 *
 * `pending` and `sent` are deliberately absent: `sent` means surfaced and still
 * awaiting a decision. Any status not listed here (including a runtime value
 * this union hasn't caught up with) counts as open, which is the safe default —
 * an unknown row shows up for a human rather than disappearing.
 */
export const TERMINAL_STATUSES: readonly ProposalStatus[] = Object.freeze([
  "accepted",
  "rejected",
  "edited",
  "auto-applied",
  "applied-elsewhere",
]);

export function isTerminalStatus(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export interface ProposalRow {
  id: string;
  ts: string;
  status: ProposalStatus;
  target_file: string;
  /**
   * Proposal subtype discriminator. Tells the surfacer which
   * label to render and the auditor which curated-context file class this
   * proposal touches. Backwards-compatible — absent rows infer kind from
   * target_file via inferProposalKind().
   */
  target_kind?: ProposalTargetKind;
  edit: string;
  confidence: number;
  rationale: string;
  observed_across_sessions?: number;
  source_session?: string | null;
  surfaced_at?: string;
  resolved_at?: string;
  applied_edit?: string;
  /** Where the content actually landed, for `applied-elsewhere` rows. */
  resolution_note?: string;
}

export type ProposalReply =
  | { kind: "yes"; id: string }
  | { kind: "no"; id: string }
  | { kind: "edit"; id: string; editText: string }
  | { kind: "list" }
  | { kind: null };

export function loadProposalQueue(path: string = PENDING_PROPOSALS_PATH): ProposalRow[] {
  if (!existsSync(path)) return [];
  try {
    const raw = readFileSync(path, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    const rows: ProposalRow[] = [];
    for (const line of lines) {
      try {
        const row = JSON.parse(line) as Partial<ProposalRow>;
        if (row.id && row.target_file && row.edit && row.status) {
          rows.push(row as ProposalRow);
        }
      } catch {
        // skip malformed row
      }
    }
    return rows;
  } catch {
    return [];
  }
}

export function writeProposalQueue(rows: ProposalRow[], path: string = PENDING_PROPOSALS_PATH): void {
  const tmp = `${path}.tmp`;
  const body = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : "");
  writeFileSync(tmp, body, "utf8");
  renameSync(tmp, path);
}

export function markProposal(id: string, patch: Partial<ProposalRow>, path: string = PENDING_PROPOSALS_PATH): ProposalRow | null {
  // Read-modify-write under the queue lock, so a row enqueued or a decision landing meanwhile is not
  // rewritten away (public issue #2501, @drpaulobernardy).
  return withProposalQueueLock(path, () => {
    // The enqueue path appends to this file without the lock (MemorySystem.enqueueProposal), so the
    // snapshot is checked again just before the rename and the merge redone if a row arrived meanwhile.
    for (let attempt = 0; attempt < 5; attempt++) {
      const snapshot = existsSync(path) ? readFileSync(path, "utf8") : "";
      const rows = loadProposalQueue(path);
      let matched: ProposalRow | null = null;
      for (const r of rows) {
        if (r.id === id) {
          Object.assign(r, patch);
          matched = r;
          break;
        }
      }
      if (!matched) return null;
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : ""), "utf8");
      const now = existsSync(path) ? readFileSync(path, "utf8") : "";
      if (now !== snapshot) continue; // a row was appended meanwhile: merge again
      renameSync(tmp, path);
      return matched;
    }
    throw new Error(`proposal queue kept changing under the rewrite: ${path}`);
  });
}

export function logProposalEvent(event: Record<string, unknown>, path: string = IDENTITY_PROPOSALS_LOG_PATH): void {
  try {
    appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n", "utf8");
  } catch {
    // best-effort observability
  }
}

export function logProposalReply(event: Record<string, unknown>, path: string = PROPOSAL_REPLIES_LOG_PATH): void {
  try {
    appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n", "utf8");
  } catch {
    // best-effort observability
  }
}

export function formatProposalMessage(p: ProposalRow, claudeDir: string = claudeDirFor(process.env, HOME)): string {
  const fileLabel = p.target_file.replace(`${claudeDir}/`, "");
  const conf = p.confidence.toFixed(2);
  const obs = p.observed_across_sessions ?? 1;
  // Show the subtype badge so the user can see which curated-context class the proposal affects.
  // Infer the subtype for older rows that lack target_kind.
  const kind: ProposalTargetKind = p.target_kind ?? inferProposalKind(p.target_file);
  return [
    `🆔 [${kind}] Propose adding to ${fileLabel}:`,
    `"${p.edit}"`,
    `— confidence ${conf}, observed across ${obs} session${obs === 1 ? "" : "s"}.`,
    `Reply: yes #${p.id} / no #${p.id} / edit #${p.id} <text>`,
  ].join("\n");
}

export function parseProposalReply(text: string): ProposalReply {
  const trimmed = text.trim();
  if (/^proposals?$/i.test(trimmed)) return { kind: "list" };
  // Separator is REQUIRED between keyword and id — a zero-length separator
  // made "no idea what happened" parse as {kind:"no", id:"idea"} and swallowed
  // ordinary messages ("Non ..." in Italian). (public issue #1844, @xmasyx)
  const m = trimmed.match(/^(yes|no|edit)(?:\s+#?|#)([\w-]+)(?:\s+(.+))?$/i);
  if (!m) {
    const m2 = trimmed.match(/^#([\w-]+)\s+(yes|no|edit)(?:\s+(.+))?$/i);
    if (!m2) return { kind: null };
    const kind = m2[2]!.toLowerCase() as "yes" | "no" | "edit";
    const id = m2[1]!;
    if (kind === "edit") return { kind, id, editText: (m2[3] ?? "").trim() };
    return { kind, id };
  }
  const kind = m[1]!.toLowerCase() as "yes" | "no" | "edit";
  const id = m[2]!;
  if (kind === "edit") return { kind, id, editText: (m[3] ?? "").trim() };
  return { kind, id };
}

/**
 * Stamp the target's frontmatter after a proposal lands in its body.
 *
 * Without this the header keeps claiming `provenance: template` and whatever
 * `last_updated` it shipped with, while the body carries principal-authored rules —
 * so freshness reads a mutated file as untouched, and ReleaseAudit's "only template
 * may ship" gate reads principal content as shippable.
 *
 * Lazy-required and swallowed on purpose: the rule reaching the file is the outcome
 * that matters, and a stamping failure must never cost the caller that write.
 * (public PR #1667, @elhoim)
 */
function stampTarget(absPath: string): string | null {
  try {
    const mod = require("../../TOOLS/TelosFreshness") as typeof import("../../TOOLS/TelosFreshness");
    const r = mod.stampContextWrite(absPath, "memory-reviewer");
    // A skipped stamp is reported, never swallowed: the header may still claim the file is an untouched
    // template (public issue #2501, @drpaulobernardy).
    return r.error ? `header stamp skipped for ${absPath}: ${r.error}` : null;
  } catch (e) {
    return `header stamp failed for ${absPath}: ${(e as Error)?.message ?? String(e)}`;
  }
}

/** Cells in a `|a|b|c|` row; an escaped pipe does not split. */
function tableCellCount(line: string): number {
  const inner = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).length;
}

/**
 * Splice one markdown table row into the first table of the same width.
 *
 * A projects-kind proposal is a whole `| **Name** | path | url | deploy | stack |` row.
 * Written as a `- <row>` bullet under "## Memory-System Proposals" it sits outside the
 * table, and parseProjects stops at the table's last row, so an approved project never
 * reached routing or Pulse. Returns the new file text, or null when `row` is not a
 * single table row or no table with a header, a separator line and the same cell count
 * exists, in which case the caller keeps the bullet path. The row goes in without the
 * inline applied comment because parseProjects folds extra cells into the stack column;
 * the proposal/apply ledger event already records the timestamp.
 * (public issue #2313, public PR #2315, @maikschneider)
 */
export function insertTableRow(current: string, row: string): string | null {
  const edit = row.trim();
  if (!edit || edit.includes("\n") || !edit.startsWith("|") || !edit.endsWith("|") || edit.length < 3) return null;
  const width = tableCellCount(edit);
  if (width < 2) return null;
  const sep = (l: string) => /^\|[\s:|-]+\|?\s*$/.test(l.trim()) && l.includes("-");
  const lines = current.split("\n");
  let fence = false;
  for (let i = 0; i + 1 < lines.length; i++) {
    const head = lines[i]!.replace(/\r$/, "");
    if (/^\s*(```|~~~)/.test(head)) { fence = !fence; continue; }
    if (fence || !head.trim().startsWith("|") || sep(head)) continue;
    if (!sep(lines[i + 1]!.replace(/\r$/, ""))) continue;
    if (tableCellCount(head) !== width) continue;
    let last = i + 1;
    while (last + 1 < lines.length && lines[last + 1]!.trim().startsWith("|")) last++;
    const eol = lines[last]!.endsWith("\r") ? "\r" : "";
    lines.splice(last + 1, 0, edit + eol);
    return lines.join("\n");
  }
  return null;
}

/**
 * The file text after applying one proposal edit. A whole table row lands in its table
 * (public issue #2313, public PR #2315, @maikschneider) only when `allowTableRow` is set,
 * which only a principal's decision on /review does. An unattended auto-apply always takes
 * the bullet path: table rows are routing config (PROJECTS.md's Deploy cell is what `/si`
 * runs), so a model-authored row must never land in one without a human yes (Pulse ISA
 * ISC-66; found 2026-11-02 while verifying GHSA-hm8c, @elhoim).
 */
export function composeProposalApply(current: string, editText: string, ts: string, allowTableRow: boolean, proposalId?: string): string {
  const sectionHeader = "## Memory-System Proposals";
  const entry = `- ${editText} <!-- applied: ${ts}${proposalId ? ` proposal: ${proposalId}` : ""} -->`;
  const tableNext = allowTableRow ? insertTableRow(current, editText) : null;
  if (tableNext !== null) return tableNext;
  if (current.includes(sectionHeader)) return current.replace(sectionHeader, () => `${sectionHeader}\n${entry}`);
  return current.trimEnd() + `\n\n${sectionHeader}\n\n${entry}\n`;
}

/**
 * True when this proposal's text is already in the file: its id is stamped on an applied line, or (for a
 * table row, which carries no comment) an identical row is present. A retry after a half-applied accept
 * then lands nothing twice (public issue #2501, @drpaulobernardy).
 */
export function alreadyApplied(current: string, editText: string, proposalId?: string, tableRow?: boolean): boolean {
  if (proposalId && current.includes(`proposal: ${proposalId} -->`)) return true;
  const edit = editText.trim();
  if (tableRow && edit.startsWith("|") && current.split("\n").some((l) => l.trim() === edit)) return true;
  return false;
}

export function applyProposalEdit(
  targetFile: string,
  editText: string,
  meta: { proposalId?: string; confidence?: number; source?: string; tableRow?: boolean; queuePath?: string } = {},
): { ok: true; warning?: string } | { ok: false; reason: string } {
  // One lock for the whole read-modify-write, shared with decisions, markProposal and ProposalGC.
  try {
    return withProposalQueueLock(meta.queuePath ?? PENDING_PROPOSALS_PATH, () => applyProposalEditLocked(targetFile, editText, meta));
  } catch (e) {
    return { ok: false, reason: (e as Error)?.message ?? String(e) };
  }
}

function applyProposalEditLocked(
  targetFile: string,
  editText: string,
  meta: { proposalId?: string; confidence?: number; source?: string; tableRow?: boolean } = {},
): { ok: true; warning?: string } | { ok: false; reason: string } {
  // A proposal's targetFile is root-relative (e.g. "LIFEOS/USER/CONFIG/PREFERENCES.md").
  // Resolve it against ~/.claude so it works regardless of the process CWD: the Pulse server runs
  // from LIFEOS/PULSE, so a bare relative path resolved to a nonexistent nested path and every
  // apply failed with "target file missing" even though the file was present (public PR #1507,
  // credit @anikinsasha).
  const resolved = isAbsolute(targetFile) ? targetFile : join(claudeDirFor(process.env, HOME), targetFile);
  if (!existsSync(resolved)) return { ok: false, reason: `target file missing: ${targetFile}` };
  // A proposal edits personal content, so its target must resolve physically inside the USER_DATA repo. pinProposalTargetFile
  // already constrains the path lexically; this realpath check additionally
  // refuses when the LIFEOS/USER symlink is broken or replaced by a real dir,
  // which would land the edit inside the system tree.
  const boundary = assertInsideUserData(resolved);
  if (!boundary.ok) return { ok: false, reason: `proposal apply refused at the system/user boundary: ${boundary.reason}` };
  try {
    const current = readFileSync(resolved, "utf8");
    const ts = new Date().toISOString();
    if (alreadyApplied(current, editText, meta.proposalId, meta.tableRow === true)) return { ok: true };
    const next = composeProposalApply(current, editText, ts, meta.tableRow === true, meta.proposalId);
    // Content-carrying audit event BEFORE the write, fail-closed (Phase 1.5,
    // 20260816-cortex-ledger-build): auto-applied proposals are robot writes to
    // identity-class files — the highest blast radius in the memory system — so
    // an apply we cannot audit does not happen. The queue row stays pending on
    // failure and the apply is retryable.
    const { appendEvent } = require("../../TOOLS/lib/CortexLedgerCore") as typeof import("../../TOOLS/lib/CortexLedgerCore");
    const ev = appendEvent({
      kind: "proposal/apply",
      ts,
      file: targetFile,
      updated_by: meta.source ?? "applyProposalEdit",
      ...(meta.proposalId ? { proposal_id: meta.proposalId } : {}),
      ...(meta.confidence !== undefined ? { confidence: meta.confidence } : {}),
      applied_text: editText,
      prior_file_sha256: createHash("sha256").update(current, "utf8").digest("hex"),
      new_file_sha256: createHash("sha256").update(next, "utf8").digest("hex"),
    });
    if (!ev.ok) return { ok: false, reason: `audit event append failed (apply aborted, fail-closed): ${ev.message}` };
    const tmp = `${resolved}.tmp`;
    writeFileSync(tmp, next, "utf8");
    renameSync(tmp, resolved);
    const warning = stampTarget(resolved);
    return warning ? { ok: true, warning } : { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as Error)?.message ?? String(e) };
  }
}

// ── Decisions ──
//
// The exit path for a human-gated row. Before these, a proposal below the
// auto-apply threshold had no shipped way to be resolved at all: the queue only
// grew, and every surface that read it re-showed the same rows (public issues
// #1804, #1805, @catchingknives). Each writer is one transition — apply-or-not,
// then mark, then log — so a CLI, Pulse, or a channel can offer the decision
// without owning the state machine.

export interface DecisionResult {
  ok: boolean;
  row?: ProposalRow;
  reason?: string;
  /** The decision landed, but something around it needs a look (a skipped header stamp). */
  warning?: string;
}

/** Fetch a row by id, refusing ids that are missing or already resolved. */
function openRow(id: string, path: string): { ok: true; row: ProposalRow } | { ok: false; reason: string } {
  const row = loadProposalQueue(path).find((r) => r.id === id);
  if (!row) return { ok: false, reason: `no proposal with id ${id}` };
  if (isTerminalStatus(row.status)) return { ok: false, reason: `proposal ${id} is already ${row.status}` };
  return { ok: true, row };
}

/**
 * Resolve the file a decision may write to. Pinned by kind the same way the
 * reviewer's auto-apply path pins it, so a decision can never land an edit on a
 * path the queue row didn't sanction (public PR #1563, @anikinsasha).
 */
function pinnedTargetFor(row: ProposalRow): string | null {
  return pinProposalTargetFile(row.target_kind ?? inferProposalKind(row.target_file), row.target_file);
}

function resolve(
  id: string,
  status: ProposalStatus,
  opts: { editText?: string; note?: string; path?: string },
): DecisionResult {
  const path = opts.path ?? PENDING_PROPOSALS_PATH;
  try {
    return withProposalQueueLock(path, () => resolveLocked(id, status, opts, path));
  } catch (e) {
    return { ok: false, reason: `proposal queue busy or unwritable: ${(e as Error)?.message ?? String(e)}` };
  }
}

function resolveLocked(
  id: string,
  status: ProposalStatus,
  opts: { editText?: string; note?: string; path?: string },
  path: string,
): DecisionResult {
  const found = openRow(id, path);
  if (!found.ok) return { ok: false, reason: found.reason };
  const row = found.row;

  const writes = status === "accepted" || status === "edited";
  const editText = opts.editText ?? row.edit;
  let stampWarning: string | undefined;
  if (writes) {
    const target = pinnedTargetFor(row);
    if (target === null) {
      return { ok: false, reason: `target_file '${row.target_file}' is not an allowed target for its kind` };
    }
    const applied = applyProposalEdit(target, editText, {
      proposalId: id,
      ...(row.confidence !== undefined ? { confidence: row.confidence } : {}),
      source: "ProposalDecide",
      tableRow: true, // the principal decided this one on /review (ISC-66)
      queuePath: path,
    });
    if (!applied.ok) return { ok: false, reason: applied.reason };
    stampWarning = applied.warning;
  }

  const patch: Partial<ProposalRow> = { status, resolved_at: new Date().toISOString() };
  if (writes) patch.applied_edit = editText;
  if (opts.note) patch.resolution_note = opts.note;
  let marked: ProposalRow | null;
  try {
    marked = markProposal(id, patch, path);
  } catch (e) {
    // The text is in the target but the row is still open. Say so; a retry is safe because the apply is idempotent.
    return { ok: false, reason: writes ? `applied to ${row.target_file}, queue row not updated: ${(e as Error)?.message ?? String(e)}` : `queue row not updated: ${(e as Error)?.message ?? String(e)}` };
  }
  if (!marked) return { ok: false, reason: writes ? `applied to ${row.target_file}, but proposal ${id} vanished from the queue mid-write` : `proposal ${id} vanished from the queue mid-write` };

  logProposalEvent({
    id,
    file: row.target_file,
    edit: editText,
    confidence: row.confidence,
    status,
    source: "decision",
    ...(opts.note ? { note: opts.note } : {}),
  });
  return { ok: true, row: marked, ...(stampWarning ? { warning: stampWarning } : {}) };
}

/** Apply the proposal's own text to its target file and close the row. */
export function acceptProposal(id: string, path?: string): DecisionResult {
  return resolve(id, "accepted", { path });
}

/** Close the row without writing anything. */
export function rejectProposal(id: string, path?: string): DecisionResult {
  return resolve(id, "rejected", { path });
}

/** Apply alternate text instead of the proposal's own, then close the row. */
/** One entry is one line: a newline in an edit would add headings or extra lines to the target file. */
export function oneLineEdit(editText: string): string {
  return editText.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

export function editProposal(id: string, editText: string, path?: string): DecisionResult {
  const text = oneLineEdit(editText);
  if (!text) return { ok: false, reason: "edit text is empty" };
  return resolve(id, "edited", { editText: text, path });
}

/**
 * Close a row whose content already landed somewhere other than target_file.
 * The note records where — it is the whole value of the state.
 */
export function markProposalAppliedElsewhere(id: string, note: string, path?: string): DecisionResult {
  const where = note.trim();
  if (!where) return { ok: false, reason: "applied-elsewhere needs a note saying where it landed" };
  return resolve(id, "applied-elsewhere", { note: where, path });
}

/** Rows still awaiting a human decision, oldest first. */
export function pendingProposals(path: string = PENDING_PROPOSALS_PATH): ProposalRow[] {
  return loadProposalQueue(path).filter((r) => !isTerminalStatus(r.status));
}

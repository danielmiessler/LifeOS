/**
 * @version 1.2.0.0
 * IsaChangeRecord — does an ISA's change carry the change record (ISASystem.md § The change record)?
 *
 * Every change to a project that has an ISA leaves the same record in that ISA, in the same pass as the code
 * (2026-12-04). This module is the part of that record code can read without judgment, from two versions of the
 * ISA text:
 *
 *   - the change is on record at all: a criterion line changed, or a Decisions row was added;
 *   - a criterion added, reopened or dropped comes with a Decisions row added in the same change;
 *   - that row names what prompted the change: the Errata id of the complaint or ask (ERR-…), or the words
 *     "self-initiated" when nobody asked, and a cited id is one the ledger holds;
 *   - a criterion added or reopened has a Test Strategy row, in an ISA that keeps that table.
 *
 * One reader for every caller, so they cannot disagree: hooks/IsaCodeSyncGate.hook.ts (the turn's change),
 * skills/Development/Tools/IsaCheck.ts `change` (any commit range, for replays) and LIFEOS/TOOLS/ReleaseRecord.ts
 * (the code a release ships). Whether the row tells the truth
 * about the cause and the decision, whether an older criterion went stale, and whether a row's command really
 * runs are not read here: the first two are judgment, and the third is proven only by running the row.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CRITERION_ID } from "../IsaGoverning";
import { getClaudeDir } from "../Paths";
import { claimText } from "./IsaClaims";
import { parseTestStrategyText } from "./IsaTestStrategy";

const CHECKBOX = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[([ xX~-]|DEFERRED-VERIFY)\][ \t]*([^\r\n]+)/;
const FENCE = /^\s*(`{3,}|~{3,})/;
export const ERRATA_ID = /\bERR-\d{8}-\d{6}-[a-z0-9]{4}\b/g;
const SELF_INITIATED = /\bself-initiated\b/i;

export interface IsaShape {
  /** Each criterion's line as written, whether it is ticked, and whether it is a [DROPPED] tombstone. */
  criteria: Map<string, { ticked: boolean; line: string; dropped: boolean }>;
  /** The non-blank lines under `## Decisions`. */
  decisions: string[];
  /** The table lines under `## Test Strategy`; null when the ISA has no such section. */
  strategy: string[] | null;
}

/** The parts of an ISA the change record is read from. Lines inside a code fence are examples and never count. */
export function shapeOf(text: string): IsaShape {
  const criteria: IsaShape["criteria"] = new Map();
  const decisions: string[] = [];
  let strategy: string[] | null = null;
  let section = "";
  let fence: string | null = null;
  for (const raw of text.split("\n")) {
    const f = FENCE.exec(raw);
    if (f) {
      const mark = f[1]!;
      if (fence === null) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && raw.trim() === mark) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const h = /^##\s+(.+?)\s*$/.exec(raw);
    if (h) {
      section = /^Decisions\b/i.test(h[1]!) ? "decisions" : /^Test Strategy\b/i.test(h[1]!) ? "strategy" : "";
      if (section === "strategy" && strategy === null) strategy = [];
      continue;
    }
    const line = raw.trim();
    if (!line) continue;
    if (section === "decisions") decisions.push(line);
    if (section === "strategy" && line.startsWith("|")) strategy!.push(line);
    const c = CHECKBOX.exec(raw);
    if (!c) continue;
    const id = claimText(c[2]!)?.id.toUpperCase();
    if (!id || !CRITERION_ID.test(id) || criteria.has(id)) continue;
    // `[-]` is the other tombstone shape (IsaCheck.ts reads it as dropped too).
    criteria.set(id, { ticked: /[xX]/.test(c[1]!), line, dropped: c[1] === "-" || /\[DROPPED\b/.test(c[2]!) });
  }
  return { criteria, decisions, strategy };
}

export interface ChangeRecord {
  /** A criterion line was added, removed or changed in any way (a tick counts). */
  criteriaChanged: boolean;
  /** Criteria that changed what done means: new, reopened (ticked before, open now) or dropped. */
  added: string[];
  reopened: string[];
  dropped: string[];
  /** Rows under `## Decisions` that the earlier version did not have. */
  decisionsAdded: string[];
  /** Errata ids those added rows cite. */
  cited: string[];
  /** An added row says the change was self-initiated. */
  selfInitiated: boolean;
  /** Added or reopened criteria with no Test Strategy row, in an ISA that has the table. */
  unrowed: string[];
}

const token = (id: string) => new RegExp(`(^|[^\\w.-])${id.replace(/[.]/g, "\\.")}(?![\\w.-]*\\w)`);

/** True when a Test Strategy table line names the criterion, alone, in a list, or inside a range like ISC-12..15. */
function rowNames(row: string, id: string): boolean {
  if (token(id).test(row.toUpperCase())) return true;
  const m = /^(.*?)(\d+)$/.exec(id);
  if (!m) return false;
  const n = Number(m[2]);
  for (const r of row.toUpperCase().matchAll(/([A-Z][A-Z-]*?)(\d+)\.\.(?:[A-Z][A-Z-]*?)?(\d+)/g)) {
    if (r[1] === m[1] && n >= Number(r[2]) && n <= Number(r[3])) return true;
  }
  return false;
}

/** Share of words two lines have in common (Jaccard): a reworded row keeps most of its words. */
function overlap(a: string, b: string): number {
  const x = new Set(a.toLowerCase().split(/\s+/)), y = new Set(b.toLowerCase().split(/\s+/));
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both || 1);
}

/**
 * The cells that say which criteria a Test Strategy row covers (its isc and anchors_to), read by the table's owner,
 * LIFEOS/TOOLS/lib/IsaTestStrategy.ts. A table that parser reads no row from falls back to the whole lines.
 */
function strategyCells(text: string, lines: string[]): string[] {
  try {
    const probes = parseTestStrategyText(text, "ISA.md").probes as { isc?: string; anchors_to?: string }[];
    if (probes.length) return probes.flatMap((p) => [p.isc ?? "", p.anchors_to ?? ""]);
  } catch { /* fall back */ }
  return lines;
}

/** What changed between two versions of one ISA, as far as the change record goes. */
export function changeRecord(before: string, now: string): ChangeRecord {
  const a = shapeOf(before);
  const b = shapeOf(now);
  const added: string[] = [];
  const reopened: string[] = [];
  const dropped: string[] = [];
  let criteriaChanged = false;
  for (const [id, c] of b.criteria) {
    const was = a.criteria.get(id);
    if (!was) { criteriaChanged = true; if (!c.dropped) added.push(id); continue; }
    if (was.line !== c.line) criteriaChanged = true;
    if (c.dropped && !was.dropped) dropped.push(id);
    else if (was.ticked && !c.ticked && !c.dropped) reopened.push(id);
  }
  // A [DROPPED] tombstone that is tidied away was dropped in an earlier change, with its own row then.
  for (const [id, was] of a.criteria) if (!b.criteria.has(id)) { criteriaChanged = true; if (!was.dropped) dropped.push(id); }
  // A new line that mostly repeats a line that left is an old row reworded, never a row added.
  const had = new Set(a.decisions);
  const kept = new Set(b.decisions);
  const left = a.decisions.filter((l) => !kept.has(l));
  const decisionsAdded = b.decisions.filter((l) => !had.has(l) && !left.some((o) => overlap(o, l) >= 0.6));
  const cited = [...new Set(decisionsAdded.flatMap((l) => l.match(ERRATA_ID) ?? []))];
  // A table the change removed is an empty table, never an ISA that keeps none: deleting it does not excuse a row.
  const table = b.strategy ?? (a.strategy !== null ? [] : null);
  const cells = table === null || b.strategy === null ? [] : strategyCells(now, b.strategy);
  const unrowed = table === null ? [] : [...added, ...reopened].filter((id) => !cells.some((cell) => rowNames(cell, id)));
  return { criteriaChanged, added, reopened, dropped, decisionsAdded, cited, selfInitiated: decisionsAdded.some((l) => SELF_INITIATED.test(l)), unrowed };
}

/**
 * What several readings of one change agree on: each record compares the same `now` with a different earlier
 * version, and only what is new against every one of them is new. A release's range can hold more than one line of
 * older history (a branch merged late), and a criterion one of them already had was not added by this change.
 */
export function commonRecord(records: ChangeRecord[]): ChangeRecord {
  const [first, ...rest] = records;
  if (!first) return { criteriaChanged: false, added: [], reopened: [], dropped: [], decisionsAdded: [], cited: [], selfInitiated: false, unrowed: [] };
  const all = (pick: (r: ChangeRecord) => string[]) => pick(first).filter((x) => rest.every((r) => pick(r).includes(x)));
  const decisionsAdded = all((r) => r.decisionsAdded);
  return {
    criteriaChanged: records.every((r) => r.criteriaChanged),
    added: all((r) => r.added), reopened: all((r) => r.reopened), dropped: all((r) => r.dropped),
    decisionsAdded,
    cited: [...new Set(decisionsAdded.flatMap((l) => l.match(ERRATA_ID) ?? []))],
    selfInitiated: decisionsAdded.some((l) => SELF_INITIATED.test(l)),
    unrowed: all((r) => r.unrowed),
  };
}

/** How the gap about a cited id this machine's ledger lacks begins; the finish gate names it and never blocks on it. */
export const UNKNOWN_ID_GAP = "The Decisions row cites an Errata id the ledger does not hold:";

/**
 * What the record still owes, one sentence each; empty when it is whole. `errataHolds` answers whether the ledger
 * holds a cited id (null: cannot say, which never counts against the record).
 */
export function recordGaps(rec: ChangeRecord, opts: { errataHolds?: (id: string) => boolean | null } = {}): string[] {
  const gaps: string[] = [];
  const opened = [...rec.added, ...rec.reopened, ...rec.dropped];
  if (!rec.criteriaChanged && rec.decisionsAdded.length === 0) {
    gaps.push("The ISA changed but records nothing about this change: no criterion was added, ticked, reworded, reopened or dropped, and no Decisions row was added.");
    return gaps;
  }
  if (opened.length && rec.decisionsAdded.length === 0) {
    gaps.push(`Criteria were added, reopened or dropped with no Decisions row added: ${opened.join(", ")}. Add a dated row under ## Decisions saying what was asked, the cause and what was decided.`);
  } else if (opened.length && rec.cited.length === 0 && !rec.selfInitiated) {
    gaps.push(`The Decisions row added for ${opened.join(", ")} does not name what prompted the change. Cite the Errata id of the complaint or ask (ERR-…; file it with \`bun skills/Errata/Tools/Er.ts\` when the capture hook did not), or say "self-initiated" when nobody asked.`);
  }
  const unknown = rec.cited.filter((id) => opts.errataHolds?.(id) === false);
  if (unknown.length) gaps.push(`${UNKNOWN_ID_GAP} ${unknown.join(", ")}.`);
  if (rec.unrowed.length) gaps.push(`Criteria added or reopened have no Test Strategy row: ${rec.unrowed.join(", ")}. Add one row each (\`manual\` when nothing executable exists yet).`);
  return gaps;
}

/** Where the Errata ledger lives (LIFEOS/ERRATA/Store.ts's ERRATA_DIR, read here without loading that module). */
export function errataDir(): string {
  return process.env.ERRATA_DIR ?? join(getClaudeDir(), "LIFEOS/USER/ERRATA");
}

/** Where rows from an app's customers and users live, outside git (LIFEOS/ERRATA/Store.ts's ERRATA_TENANT_DIR). */
export function errataTenantDir(): string {
  return process.env.ERRATA_TENANT_DIR ?? join(process.env.ERRATA_STATE_DIR ?? join(homedir(), ".local/state/lifeos/errata"), "tenants");
}

/**
 * True: a ledger holds the id. False: every ledger that could hold it was read and none does. Null: cannot say
 * (an archived or missing month). Both ledgers are read, since a customer's or user's row lives in the tenant one.
 */
export function errataHolds(id: string, dir: string = errataDir(), tenantDir: string = errataTenantDir()): boolean | null {
  const m = /^ERR-(\d{4})(\d{2})\d{2}-\d{6}-[a-z0-9]{4}$/.exec(id);
  if (!m) return false;
  let read = 0;
  for (const d of [dir, tenantDir]) {
    let text: string;
    try { text = readFileSync(join(d, `errata-${m[1]}-${m[2]}.jsonl`), "utf8"); } catch { continue; }
    read++;
    if (text.includes(`"id":"${id}"`)) return true;
  }
  return read === 0 || !existsSync(join(dir, `errata-${m[1]}-${m[2]}.jsonl`)) ? null : false;
}

const ASK_KINDS = new Set(["complaint", "bug", "correction", "feature-request"]);
/** A customer's or user's row comes from an app, lives in the tenant ledger and carries no session of ours. */
const PEOPLE = new Set(["principal", "team"]);
/** The capture hook files at prompt time, a moment before or after the transcript stamps the prompt. Kept short so a turn is never charged for the entry of the turn before it. */
const PROMPT_SLACK_MS = 5_000;

/** The complaints and asks Errata recorded from people in one session since a moment, oldest first. Unreadable ledgers give none. */
export function sessionComplaints(session: string, sinceMs: number, dir: string = errataDir(), now: number = Date.now()): { id: string; words: string }[] {
  if (!session) return [];
  const months = new Set([new Date(sinceMs).toISOString().slice(0, 7), new Date(now).toISOString().slice(0, 7)]);
  const out: { id: string; words: string }[] = [];
  for (const month of months) {
    let text: string;
    try { text = readFileSync(join(dir, `errata-${month}.jsonl`), "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.includes(session) || !line.includes('"complaint"')) continue;
      try {
        const e = JSON.parse(line);
        if (typeof e?.id !== "string" || typeof e.complaint !== "string" || e.context?.session_id !== session) continue;
        if (!ASK_KINDS.has(e.kind) || !PEOPLE.has(e.source)) continue;
        const ts = Date.parse(e.ts);
        if (!Number.isFinite(ts) || ts < sinceMs - PROMPT_SLACK_MS) continue;
        out.push({ id: e.id, words: e.complaint.replace(/\s+/g, " ").trim().slice(0, 80) });
      } catch { /* not a ledger line */ }
    }
  }
  return out;
}

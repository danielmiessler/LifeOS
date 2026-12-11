#!/usr/bin/env bun
/**
 * @version 1.0.0.8
 * SystemChangeSurface.hook.ts — makes self-modification VISIBLE in the response.
 *
 * TRIGGER: PostToolUse (Write, Edit, MultiEdit) — composed inside
 * PostToolObserver, so this adds no extra process per tool call.
 *
 * WHY PostToolUse and not UserPromptSubmit: the line has to describe THIS turn's
 * writes, and it has to be in context before the model composes its final
 * message. UserPromptSubmit — where MemoryDeltaSurface lives — fires before the
 * turn's work happens, so a line built there cannot show this turn's ISA changes.
 * Stop fires after the message is on screen, when a correction would print
 * the entire response again (see FormatGate's header).
 *
 * MECHANISM: every matching write appends to a per-SESSION ledger; each fire
 * re-emits the ACCUMULATED line, so whatever landed last before the model
 * composes is complete. `clearLedger()` is called at turn start from
 * MemoryTurnStart (the one UserPromptSubmit composer), which needs no new
 * settings.json registration. A concurrent whole-file write can lose a
 * registration, and a surface that reports only changes can fail silently.
 *
 * REJECTED, and why it matters: v0 used the mtime of the memory system's global
 * `delta-surface-heartbeat` as the turn boundary. That file is shared — so a
 * CONCURRENT session's prompt (or, as caught in testing, simply running the
 * hook test suite) advanced it and silently wiped this session's ledger
 * mid-turn. A turn boundary must be per-session or it is not a turn boundary.
 *
 * CONTRACT: the string is computed HERE and echoed verbatim, identical to the
 * 🧠 MEMORY line. The hook produces the exact wording so the model can echo it
 * consistently.
 *
 * Failure mode: any error → return null. A maintenance readout must never be
 * why a tool call breaks. Subagents are skipped — the line is for the
 * principal's primary session, and a fleet of delegates would spam it.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve as pathResolve, dirname } from "node:path";
import { getClaudeDir } from "./lib/paths"; // public issue #1665 @rogdex24 — aliased resolve sites missed by the 09-03 sweep
/** The line is for the principal's primary session. Subagents write plenty of
 *  system files (a delegate editing a skill, a fork editing an ISA) and would
 *  each emit their own line into their own context, which helps nobody. */
import { isSubagentContext as isSubagent } from './lib/subagent';
import {
  classifySurface,
  renderSystemLine,
  type ChangeEntry,
} from "./lib/system-surfaces";
import { doctrineDir, doctrineLabel, recordWrite } from "../LIFEOS/TOOLS/DoctrineMark";
import { claimsProgress, parseIsaClaimsText } from "../LIFEOS/TOOLS/lib/IsaClaims";

const CLAUDE_ROOT = getClaudeDir();
const LEDGER_DIR = pathResolve(CLAUDE_ROOT, "LIFEOS/MEMORY/STATE");
const MAX_LABEL_CHARS = 80;

interface LedgerEntry extends ChangeEntry {
  at: number;
  /** ISA only: criterion counts the first time we saw this file this turn. */
  firstClosed?: number;
}

interface Ledger {
  entries: LedgerEntry[];
}

export interface HookInput {
  session_id?: string;
  tool_name?: string;
  tool_input?: { file_path?: string };
  /** Subagent stamp on hook input — a forked subagent carries "fork". (public PR #1958, @theNetworkChuck) */
  agent_id?: string;
  agent_type?: string;
}

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

const ledgerPath = (sessionId: string): string =>
  pathResolve(LEDGER_DIR, `system-delta-${sessionId.replace(/[^\w-]/g, "")}.json`);

function readLedger(path: string): Ledger {
  try {
    if (!existsSync(path)) return { entries: [] };
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Ledger;
    return { entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
  } catch {
    return { entries: [] };
  }
}

/**
 * Drop this session's ledger. Called at turn start (MemoryTurnStart) so the
 * line describes THIS turn and nothing before it. Per-session by construction:
 * a concurrent session clearing its own ledger must never touch this one.
 */
export function clearLedger(sessionId: string): void {
  try {
    const path = ledgerPath(sessionId || "default");
    if (existsSync(path)) writeFileSync(path, JSON.stringify({ entries: [] }));
  } catch {
    /* non-fatal */
  }
}

function writeLedger(path: string, ledger: Ledger): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(ledger));
  } catch {
    /* non-fatal: the line degrades, the tool call does not */
  }
}

/** Render filenames as single-line data inside PostToolObserver's context block. */
function displayLabel(label: string): string {
  const plain = label.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim();
  const characters = Array.from(plain);
  const bounded = characters.length > MAX_LABEL_CHARS
    ? characters.slice(0, MAX_LABEL_CHARS - 1).join("") + "…"
    : plain;
  return bounded.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("·", "&#183;");
}

/**
 * The statusline's doctrine mark (ISA 20261025-doctrine-mark): note a write to the system prompt, the Algorithm or
 * the operating rules. Separate from run() because the plugin draws the ⚙️ line itself and run() is then skipped,
 * while the mark must be fed on every write; PostToolObserver calls this ahead of that check. Fail-open.
 */
export function recordDoctrine(input: HookInput): void {
  try {
    if (isSubagent(input) || !WRITE_TOOLS.has(input.tool_name ?? "")) return;
    const label = doctrineLabel(input.tool_input?.file_path ?? "");
    if (label) recordWrite(doctrineDir(pathResolve(CLAUDE_ROOT, "LIFEOS")), input.session_id ?? "", label);
  } catch { /* the mark degrades, the tool call does not */ }
}

export function run(input: HookInput): string | null {
  try {
    if (isSubagent(input)) return null; // public PR #1958, @theNetworkChuck
    const tool = input.tool_name ?? "";
    if (!WRITE_TOOLS.has(tool)) return null;
    const filePath = input.tool_input?.file_path;
    if (!filePath) return null;

    const surface = classifySurface(filePath, CLAUDE_ROOT);
    if (!surface) return null;

    const sessionId = input.session_id ?? "default";
    const path = ledgerPath(sessionId);
    const ledger = readLedger(path);

    const entry: LedgerEntry = { tier: surface.tier, label: surface.label, at: Date.now() };

    // Show the change in completed ISA criteria across the turn.
    if (surface.tier === "isa") {
      let closed: number | undefined;
      try {
        // The shared count (one criteria count, 2026-11-17): nested leaves count, a tombstone or a ladder box does not.
        closed = claimsProgress(parseIsaClaimsText(readFileSync(filePath, "utf8")).claims).done;
      } catch {
        closed = undefined;
      }
      const prior = ledger.entries.find((e) => e.tier === "isa" && e.label === surface.label);
      const first = prior?.firstClosed ?? closed;
      entry.firstClosed = first;
      if (typeof closed === "number") {
        entry.detail = typeof first === "number" && first !== closed ? `${first}→${closed}` : `${closed} closed`;
      }
    }

    ledger.entries.push(entry);
    writeLedger(path, ledger);

    return renderSystemLine(ledger.entries.map((item) => ({ ...item, label: displayLabel(item.label) })));
  } catch {
    return null;
  }
}

// Standalone execution (manual probe): read stdin, print the line.
if (import.meta.main) {
  const chunks: Buffer[] = [];
  process.stdin.on("data", (c) => chunks.push(Buffer.from(c)));
  process.stdin.on("end", () => {
    try {
      const line = run(JSON.parse(Buffer.concat(chunks).toString() || "{}") as HookInput);
      if (line) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: line } }));
    } catch {
      /* silent */
    }
    process.exit(0);
  });
}

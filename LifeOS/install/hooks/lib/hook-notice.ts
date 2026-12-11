/**
 * @version 1.0.0.0
 * hook-notice.ts — the one shape for anything a command hook shows the principal (FUNCTIONHOOKS ISA F13).
 *
 * Plain hook text prints under `Stop says:`, where no mod can redraw it, so every display-only note becomes a
 * HookNotice: who raised it, how serious, the one-line point, the file it
 * is about, the findings, the fix and the command that shows the full report. When the LifeOSHooks module claimed
 * the `notices` cap at session start, StopGates writes them here and the module draws them as one card in the band
 * above the prompt; otherwise the old systemMessage text runs unchanged.
 *
 * A gate opts into a rich card by returning `notice` (one) or `notices` (several) beside its reason. A gate that
 * returns only text still gets a card: `noticeFromText` reads the tag, the first line, the marked findings and the
 * first path out of it. No gate needs code here.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getLifeosDir } from "./paths";
import { invariant } from "../../LIFEOS/TOOLS/Invariant";

export type NoticeLevel = "advisory" | "deferred" | "error";

export interface HookNotice {
  /** Who raised it: the gate or hook name (`ISAGate`). */
  source: string;
  level: NoticeLevel;
  /** The point, one line. */
  title: string;
  /** The file or thing it is about, home-relative. */
  subject?: string;
  /** The findings, one line each. */
  items?: string[];
  /** What to do, one line. */
  fix?: string;
  /** The command that prints the full report. */
  command?: string;
}

const LEVELS: readonly NoticeLevel[] = ["advisory", "deferred", "error"];
const MAX_TITLE = 120;
const MAX_ITEMS = 6;
const MAX_LINE = 200;

const one = (v: string, max = MAX_LINE): string => {
  const t = v.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** A notice from untrusted JSON (a gate's own `notice` field, or the file), or null when it is not one. */
export function asNotice(v: unknown, fallbackSource = "", fallbackLevel: NoticeLevel = "advisory"): HookNotice | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const source = typeof o.source === "string" && o.source.trim() ? o.source : fallbackSource;
  const title = typeof o.title === "string" ? one(o.title, MAX_TITLE) : "";
  if (!source || !title) return null;
  const level = LEVELS.includes(o.level as NoticeLevel) ? (o.level as NoticeLevel) : fallbackLevel;
  const n: HookNotice = { source: one(source, 60), level, title };
  if (typeof o.subject === "string" && o.subject.trim()) n.subject = one(o.subject);
  if (Array.isArray(o.items)) {
    const items = o.items.filter((i): i is string => typeof i === "string" && i.trim().length > 0).map((i) => one(i));
    if (items.length) n.items = items.slice(0, MAX_ITEMS);
  }
  if (typeof o.fix === "string" && o.fix.trim()) n.fix = one(o.fix);
  if (typeof o.command === "string" && o.command.trim()) n.command = one(o.command);
  return n;
}

const TAG = /^\[([A-Za-z0-9_:.-]+)(?:,\s*(advisory|deferred|error))?\]\s*/;
const ITEM = /^\s*(?:❌|✗|✘|⚠️?|•|-|\*)\s+(.+)$/u;
const PATH = /^\s*((?:~\/|\/|[\w.-]+\/)[^\s]+\.[A-Za-z0-9]+)\s*$/;

/**
 * A notice read out of a gate's prose: `[Gate, level]` tag, first line as the title (cut at its first colon or
 * opening parenthesis when long), lines marked ❌ ✗ ⚠ • - as findings, the first bare path as the subject.
 */
export function noticeFromText(text: string, source = "", level: NoticeLevel = "advisory"): HookNotice | null {
  let body = text.trim();
  if (!body) return null;
  const tag = TAG.exec(body);
  if (tag) {
    source = tag[1]!;
    if (tag[2]) level = tag[2] as NoticeLevel;
    body = body.slice(tag[0].length);
  }
  const lines = body.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  if (!lines.length || !source) return null;
  let title = lines[0]!.trim();
  if (title.length > MAX_TITLE) {
    const cut = title.search(/:\s|\s\(/);
    if (cut > 20) title = title.slice(0, cut);
  }
  const items: string[] = [];
  let subject: string | undefined;
  for (const l of lines.slice(1)) {
    const m = ITEM.exec(l);
    if (m) { items.push(m[1]!); continue; }
    const p = PATH.exec(l);
    if (p && !subject) subject = p[1];
  }
  return asNotice({ source, level, title, subject, items }, source, level);
}

/** The notices one gate result carries: its own structured ones first, else one read from its text. */
export function noticesOf(name: string, level: NoticeLevel, result: Record<string, unknown>, text: string): HookNotice[] {
  const raw = Array.isArray(result.notices) ? result.notices : result.notice ? [result.notice] : [];
  const own = raw.map((n) => asNotice(n, name, level)).filter((n): n is HookNotice => n !== null);
  if (own.length) return own;
  const read = noticeFromText(text, name, level);
  return read ? [read] : [];
}

function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) || "unknown";
}

export function noticePath(sessionId: string): string {
  return join(getLifeosDir(), "MEMORY", "STATE", "hook-notices", `${safeId(sessionId)}.json`);
}

/** Hand this turn's notices to the module. Replaces what an earlier stop left unread: only the latest stop is current. */
export function writeNotices(sessionId: string, notices: readonly HookNotice[], path = noticePath(sessionId)): void {
  invariant(sessionId.length > 0, "writeNotices needs a session id");
  invariant(notices.every((n) => asNotice(n) !== null), "writeNotices got a notice without a source or title");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ts: new Date().toISOString(), notices }) + "\n", "utf8");
  renameSync(tmp, path);
}

/** Read and remove the waiting notices; empty when there are none or the file is unreadable. */
export function takeNotices(sessionId: string, path = noticePath(sessionId)): HookNotice[] {
  try {
    if (!existsSync(path)) return [];
    const j = JSON.parse(readFileSync(path, "utf8")) as { notices?: unknown };
    try { unlinkSync(path); } catch { /* a second reader took it */ }
    return Array.isArray(j.notices) ? j.notices.map((n) => asNotice(n)).filter((n): n is HookNotice => n !== null) : [];
  } catch {
    return [];
  }
}

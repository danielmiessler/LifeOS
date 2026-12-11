/**
 * notice-view.ts — the band's hook-notice card (FUNCTIONHOOKS ISA F13), pure.
 *
 * One layout for every display-only hook note, whichever gate raised it: a rounded card per notice, its border
 * coloured by level, a head row (mark, source, subject, point), up to three findings, then the fix and the command
 * that prints the full report. The shape arrives from `HookBridge notices` (hooks/lib/hook-notice.ts writes it);
 * this file reads it as untrusted data and never assumes a field.
 */

import { C } from "./board-view";

export type NoticeLevel = "advisory" | "deferred" | "error";
export interface Notice { source: string; level: NoticeLevel; title: string; subject?: string; items?: string[]; fix?: string; command?: string }
export interface Seg { text: string; color?: string; bold?: boolean; dim?: boolean }
export interface NoticeCard { key: string; border: string; rows: Seg[][] }

/** Findings shown per card; the rest are counted. */
export const NOTICE_ITEMS = 3;
/** Cards drawn at once; the rest are counted on the last. */
export const NOTICE_CARDS = 3;

const LEVELS: readonly NoticeLevel[] = ["advisory", "deferred", "error"];
const MARK: Record<NoticeLevel, { glyph: string; color: string }> = {
  advisory: { glyph: "⚠", color: C.warn },
  deferred: { glyph: "⏳", color: C.warn },
  error: { glyph: "✗", color: C.bad },
};

const str = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/** The notices in a bridge reply, each checked; anything without a source and a title is dropped. */
export function readNotices(reply: unknown): Notice[] {
  const list = reply && typeof reply === "object" ? (reply as { notices?: unknown }).notices : null;
  if (!Array.isArray(list)) return [];
  const out: Notice[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    const source = str(o.source), title = str(o.title);
    if (!source || !title) continue;
    const n: Notice = { source, title, level: LEVELS.includes(o.level as NoticeLevel) ? (o.level as NoticeLevel) : "advisory" };
    const subject = str(o.subject), fix = str(o.fix), command = str(o.command);
    if (subject) n.subject = subject;
    if (Array.isArray(o.items)) { const items = o.items.map(str).filter(Boolean); if (items.length) n.items = items; }
    if (fix) n.fix = fix;
    if (command) n.command = command;
    out.push(n);
  }
  return out;
}

/** A home path shortened to what the principal reads: `~/.claude/LIFEOS/TOOLS/Paths.ts` → `LIFEOS/TOOLS/Paths.ts`. */
export function shortSubject(p: string): string {
  return p.replace(/^~\/\.claude\//, "").replace(/^\/Users\/[^/]+\/\.claude\//, "");
}

/** Rows the cards take drawn whole: each card's rows plus its top and bottom border. */
export function cardsHeight(cards: readonly NoticeCard[]): number {
  return cards.reduce((n, c) => n + c.rows.length + 2, 0);
}

/** The cards for the band, in the order the gates raised them. */
export function noticeCards(notices: readonly Notice[]): NoticeCard[] {
  const shown = notices.slice(0, NOTICE_CARDS);
  const hidden = notices.length - shown.length;
  return shown.map((n, i) => {
    const mark = MARK[n.level];
    const head: Seg[] = [{ text: `${mark.glyph} ${n.source}`, color: mark.color, bold: true }];
    if (n.subject) head.push({ text: "  " }, { text: shortSubject(n.subject), color: C.label });
    head.push({ text: "  " }, { text: n.title, color: C.text });
    const rows: Seg[][] = [head];
    const items = n.items ?? [];
    for (const it of items.slice(0, NOTICE_ITEMS)) rows.push([{ text: "  ✗ ", color: mark.color }, { text: it, color: C.muted }]);
    if (items.length > NOTICE_ITEMS) rows.push([{ text: `    +${items.length - NOTICE_ITEMS} more`, dim: true }]);
    const tail: Seg[] = [];
    if (n.fix) tail.push({ text: "  → ", color: C.accent }, { text: n.fix, color: C.text });
    if (n.command) tail.push({ text: tail.length ? "   " : "  ", }, { text: n.command, color: C.faint });
    if (tail.length) rows.push(tail);
    if (i === shown.length - 1 && hidden > 0) rows.push([{ text: `  +${hidden} more notice${hidden === 1 ? "" : "s"}`, dim: true }]);
    return { key: `notice-${i}-${n.source}`, border: mark.color, rows };
  });
}

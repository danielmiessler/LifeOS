// The colours /work draws with (Pulse ISA F42, ISC-799). Every value is a theme variable: data series take the
// series palette (src/lib/halo-series.ts), state and alarms take the role tokens, so each of the twenty themes
// redraws the page in its own colours (ThemeISA HALO-5, HALO-13).
//
// One status has one colour everywhere on the page: the State of work bar, the Dispatch column and its cards, and the
// Backlog's status chip all read STATUS_ACCENT. Series 1 is the theme's body-text tone and series 7 its red, which
// reads as an alarm, so neither marks a status; Blocked, the one alarm, is flare.
import { SERIES } from "@/lib/halo-series";

/** A tint of a theme colour for fills and hairlines; the colour itself stays a theme variable. */
export const tint = (color: string, pct: number) => `color-mix(in srgb, ${color} ${pct}%, transparent)`;

export type StatusKey = "triage" | "queued" | "ready" | "running" | "review" | "blocked" | "done";

export const STATUS_ACCENT: Record<StatusKey, string> = {
  triage: SERIES[7],
  queued: SERIES[1],
  ready: SERIES[5],
  running: SERIES[3],
  review: SERIES[4],
  blocked: "var(--flare)",
  done: SERIES[2],
};

/** The status words the work feed and the State of work numbers use, mapped to their board column. */
const STATUS_BY_NAME: Record<string, StatusKey> = {
  inbox: "triage",
  triage: "triage",
  "needs-triage": "triage",
  queued: "queued",
  ready: "ready",
  "in-progress": "running",
  running: "running",
  blocked: "blocked",
  "in-review": "review",
  review: "review",
  complete: "done",
  done: "done",
};

/** A status as the feed spells it ("In-Progress", "needs-triage", a board column key) → its accent. */
export function statusAccent(name: string | null | undefined): string {
  const k = STATUS_BY_NAME[(name ?? "").toLowerCase()];
  return k ? STATUS_ACCENT[k] : "var(--pewter)";
}

/**
 * Priority is urgency, so it reads as heat in the alarm family: P0 is flare, P1 its lighter sibling warn, P2 and P3
 * fainter warn, and an issue with no priority sits on the neutral lead track.
 */
export const PRIORITY_ACCENT: Record<string, string> = {
  p0: "var(--flare)",
  p1: "var(--warn)",
  p2: tint("var(--warn)", 62),
  p3: tint("var(--warn)", 36),
  unprioritized: "var(--slate)",
  stale: "var(--pewter)",
};

/** Prioritize's urgency words: now is the current move (hand), soon reads plain halo, later steps back. */
export const URGENCY_TONE: Record<string, string> = { now: "var(--hand)", soon: "var(--halo)", later: "var(--pewter)" };
export const urgencyTone = (p: string) => URGENCY_TONE[p.toLowerCase()] ?? "var(--ash)";

/** Prioritize's kinds of recommendation, each a series colour; a kind not listed takes one by its name. */
const KIND_ORDER = ["work", "telos", "lifeos", "project", "research", "content"];
const KIND_SERIES = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]];
export function kindAccent(kind: string): string {
  const k = kind.toLowerCase();
  const i = KIND_ORDER.indexOf(k);
  if (i >= 0) return KIND_SERIES[i]!;
  let h = 0;
  for (const ch of k) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return KIND_SERIES[h % KIND_SERIES.length]!;
}

/** A session's own mark in In motion, by its place in the list (series 1 and 7 skipped, as above). */
const SESSION_SERIES = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]];
export const sessionAccent = (i: number) => SESSION_SERIES[((i % SESSION_SERIES.length) + SESSION_SERIES.length) % SESSION_SERIES.length]!;

/** The week ring's two runs: opened in the queued blue, closed in the done green. */
export const OPENED_ACCENT = STATUS_ACCENT.queued;
export const CLOSED_ACCENT = STATUS_ACCENT.done;

/**
 * Morning — one text a day saying what moved (Loop ISA ISC-95..97). It reads what the Loop re-measured in the last 24 hours
 * (the rechecks the daily reconcile writes) and the four lanes (Lanes.ts), and writes one Replay event for Vigil, in plain
 * words: which goals moved, how many did not, and whether any lane has a job that failed or never ran. Vigil decides
 * delivery like any text; in shadow the row is info and never reaches the phone. One row a day, keyed by the date.
 *
 * @version 0.1.0.0
 */
import { existsSync, readFileSync } from "node:fs";
import type { EventInput } from "../REPLAY/lib/event";
import { invariant } from "../TOOLS/Invariant";
import { lanesReport, liveSources, type LanesReport } from "./Lanes";
import { guarded, loadConfig, realWriter, type Mode, type Writer } from "./Tick";

export type MorningInput = { now: Date; mode: Mode; rechecks: Array<{ row: string; verdict: string; checked_at: string }>; names: Map<string, string>; lanes: LanesReport };
export type MorningResult = { now: string; mode: Mode; moved: number; unchanged: number; broken: number; text: string; written: boolean; skipped: boolean; problems: string[] };

const LANE_WORDS: Record<string, string> = { current: "current-state", ideal: "ideal-state", closing: "gap-closing", phone: "phone" };
const list = (xs: string[]): string => xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** The words of the text. Pure. Goals are named by their section in the ideal state, never by an id; jobs are counted, never named. */
export function morningText(i: MorningInput): { text: string; moved: number; unchanged: number; broken: number } {
  const day = i.now.getTime() - 86_400_000;
  const recent = i.rechecks.filter((r) => Date.parse(r.checked_at) >= day);
  const moved = [...new Set(recent.filter((r) => r.verdict === "moved" || r.verdict === "closed").map((r) => i.names.get(r.row) ?? "a goal"))];
  const unchanged = recent.filter((r) => r.verdict === "unchanged").length;
  const parts: string[] = [];
  if (moved.length) parts.push(`Moved since yesterday: ${list(moved.slice(0, 3))}${moved.length > 3 ? ` and ${moved.length - 3} more` : ""}.`);
  if (unchanged) parts.push(`${unchanged} move${unchanged === 1 ? "" : "s"} I checked did not move ${unchanged === 1 ? "its" : "their"} goal${unchanged === 1 ? "" : "s"}.`);
  if (!moved.length && !unchanged) parts.push("Nothing was due to be re-measured since yesterday.");
  const broken: string[] = []; let brokenCount = 0, seen = 0;
  for (const lane of i.lanes.lanes) {
    const failed = lane.workflows.filter((w) => w.status === "failed").length, never = lane.workflows.filter((w) => !w.status).length;
    if (failed) broken.push(`${failed} ${LANE_WORDS[lane.id]} job${failed === 1 ? "" : "s"} failed`);
    if (never) broken.push(`${never} ${LANE_WORDS[lane.id]} job${never === 1 ? " has" : "s have"} never run`);
    brokenCount += failed + never; seen += lane.workflows.length;
  }
  // A report with no lane jobs in it proves nothing ran, so it never reads as "Every lane ran" (public issue #3297).
  parts.push(broken.length ? `${list(broken).replace(/^./, (c) => c.toUpperCase())}.` : seen ? "Every lane ran." : "No lane job could be read, so I cannot say the lanes ran.");
  return { text: parts.join(" "), moved: moved.length, unchanged, broken: brokenCount };
}

/** The event for one morning. Pure. Info in shadow (recorded, never sent); high in enforce, for Vigil's floor. */
export function morningEvent(i: MorningInput, text: string): EventInput {
  const date = i.now.toISOString().slice(0, 10);
  return {
    source: "loop", ts: i.now.toISOString(), kind: "life", severity: i.mode === "enforce" ? "high" : "info",
    title: "What moved", summary: text, privacy_class: "personal", dedup_key: `loop:morning:${i.mode}:${date}`,
    meta: { speed: "morning", mode: i.mode, key: `loop:morning:${i.mode}:${date}`, valid_until: new Date(i.now.getTime() + 6 * 3_600_000).toISOString(), ...(i.mode === "shadow" ? { would_send: true } : {}) },
  };
}

/** One morning run: read, word, write once for the day. Problems are returned, never thrown, so the workflow never streaks. */
export async function morning(opts: { now?: Date; writer?: Writer; input?: Omit<MorningInput, "now" | "mode"> & { mode?: Mode } } = {}): Promise<MorningResult> {
  const now = opts.now ?? new Date(), problems: string[] = [];
  const mode = opts.input?.mode ?? loadConfig().mode;
  let input: MorningInput;
  if (opts.input) input = { now, mode, ...opts.input };
  else {
    const { statePath } = await import("../IDEALSTATE/Store");
    const ver = statePath("verifications.jsonl"), rec = statePath("reconcile.json");
    const rechecks = (existsSync(ver) ? readFileSync(ver, "utf8").split("\n").filter(Boolean) : []).flatMap((l) => { try { const r = JSON.parse(l); return typeof r.method === "number" ? [r] : []; } catch { return []; } });
    const names = new Map<string, string>();
    try { for (const r of (JSON.parse(readFileSync(rec, "utf8")) as { rows?: Array<{ key: string; section?: string }> }).rows ?? []) if (r.section) names.set(r.key, r.section); } catch (e) { problems.push(`reconcile report unreadable: ${e instanceof Error ? e.message : String(e)}`); }
    input = { now, mode, rechecks, names, lanes: lanesReport(await liveSources(now)) };
  }
  const w = morningText(input);
  invariant(w.text.length > 0 && w.text.length < 400, "the morning text is one short message");
  const writer = opts.writer ?? guarded(() => realWriter(2));
  const r = writer.once(morningEvent(input, w.text));
  if (!r.ok) problems.push(`row refused: ${r.error ?? "unknown"}`);
  return { now: now.toISOString(), mode, moved: w.moved, unchanged: w.unchanged, broken: w.broken, text: w.text, written: r.ok && !r.skipped, skipped: r.skipped === true, problems };
}

#!/usr/bin/env bun
// FollowUpRetire — closes every follow-up whose job is over, so a finished one never sits on a list or keeps polling.
//
// A `followup-<name>` workflow retires automatically when its reminder or wait is over.
// Check the workflow's state so a finished follow-up stops polling and clears the list:
//   a one-time reminder      `REMINDED_DAYS` after it fired: the reminder was the whole job
//   a wait that was answered `ANSWERED_DAYS` after the newest reply its checker reported: the recipient was notified, and a later reply restarts the count
//   a wait nobody answered   `OVERDUE_DAYS` past its date: the recipient was notified that it was overdue
// A watch with no date never ends here. The rule is `followupEnded`, the one place it is written; Pulse's To do list reads
// the same function, so the list and the retirement cannot disagree.
//
// usage: bun FollowUpRetire.ts [--dry-run]     stdout: { ok, retired: [{ name, why }], kept, failed: [{ name, error }] }
// Removal goes through the Workflows CLI (`workflow remove`), which clears the schedule and refuses a definition another
// one depends on. Each run that retires anything writes one Replay event naming what went and why.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { definitionsDir } from "../WORKFLOWS/engine/paths";
import { invariant } from "./Invariant";
import { lifeosPath } from "./Paths";
import { principalTimezone } from "./lib/Timezone";

export const REMINDED_DAYS = 7;
export const ANSWERED_DAYS = 7;
export const OVERDUE_DAYS = 30;
const DAY = 86_400_000;
const NAME = /^followup-[a-z0-9][a-z0-9-]{0,54}$/;
const THREAD_STEM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** What the ending rule reads from a definition. */
export interface FollowupFacts {
  /** A one-time trigger's instant: the follow-up is a reminder. */
  at: string | null;
  /** The day a reply-wait is due (YYYY-MM-DD), and the thread its checker keeps state under. */
  checkOn: string | null;
  thread: string | null;
}

/** The three facts from a definition's YAML; null when it does not parse as one. */
export function followupFacts(yaml: string): FollowupFacts | null {
  let doc: unknown;
  try { doc = (Bun as unknown as { YAML: { parse: (s: string) => unknown } }).YAML.parse(yaml); } catch { return null; }
  const d = doc as { triggers?: unknown; steps?: unknown } | null;
  if (!d || typeof d !== "object") return null;
  const triggers = Array.isArray(d.triggers) ? (d.triggers as Array<Record<string, unknown>>) : [];
  const steps = d.steps && typeof d.steps === "object" ? (Object.values(d.steps as Record<string, unknown>) as Array<Record<string, unknown>>) : [];
  const withs = steps.map((s) => (s?.with && typeof s.with === "object" ? (s.with as Record<string, unknown>) : {}));
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    at: triggers.map((t) => (t?.type === "once" ? str(t.at) : null)).find(Boolean) ?? null,
    checkOn: withs.map((w) => str(w.checkOn)).find((v) => v !== null && /^\d{4}-\d{2}-\d{2}$/.test(v)) ?? null,
    thread: withs.map((w) => str(w.thread)).find(Boolean) ?? null,
  };
}

const dateKey = (d: Date, timeZone?: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

/**
 * Why this follow-up's job is over, in plain words, or null while it is still open. `lastReplyTs` is the newest reply its
 * checker reported, when there is one. Pure.
 */
export function followupEnded(f: FollowupFacts, lastReplyTs: string | null, now: Date, timeZone?: string): string | null {
  const atMs = f.at ? Date.parse(f.at) : NaN;
  if (Number.isFinite(atMs)) return now.getTime() - atMs > REMINDED_DAYS * DAY ? "its reminder fired more than " + REMINDED_DAYS + " days ago" : null;
  if (!f.checkOn) return null;
  const replyMs = lastReplyTs ? Date.parse(lastReplyTs) : NaN;
  if (Number.isFinite(replyMs) && now.getTime() - replyMs > ANSWERED_DAYS * DAY) return "the reply came in more than " + ANSWERED_DAYS + " days ago";
  const daysPast = Math.round((Date.parse(dateKey(now, timeZone) + "T00:00:00Z") - Date.parse(f.checkOn + "T00:00:00Z")) / DAY);
  return daysPast > OVERDUE_DAYS ? "its date passed more than " + OVERDUE_DAYS + " days ago" : null;
}

/** The newest reply a thread's checker recorded, or null. The stem is one plain path segment, so a definition cannot point the read elsewhere. */
export function lastReply(stateDir: string, thread: string | null): string | null {
  if (!thread || !THREAD_STEM.test(thread) || thread.includes("..")) return null;
  try {
    const st = JSON.parse(readFileSync(join(stateDir, thread + ".json"), "utf8")) as { lastReplyTs?: unknown };
    return typeof st.lastReplyTs === "string" ? st.lastReplyTs : null;
  } catch { return null; }
}

export const followupStateDir = (): string => process.env.FOLLOWUP_STATE_DIR || lifeosPath("USER", "MEMORY", "STATE", "followups");

export interface Ended { name: string; why: string }

/** Every follow-up in `dir` whose job is over, and how many are still open. Reads only. */
export function endedFollowups(dir: string, stateDir: string, now: Date, timeZone?: string): { ended: Ended[]; kept: number } {
  const ended: Ended[] = [];
  let kept = 0;
  if (!existsSync(dir)) return { ended, kept };
  const home = realpathSync(dir) + sep;
  for (const file of readdirSync(dir).sort()) {
    const m = /^(followup-.+)\.workflow\.yaml$/.exec(file);
    if (!m || !NAME.test(m[1]!)) continue;
    const path = join(dir, file);
    let text: string;
    // Regular files that really live in the definitions home; a link is never read through.
    try { if (!lstatSync(path).isFile() || !realpathSync(path).startsWith(home)) continue; text = readFileSync(path, "utf8"); } catch { continue; }
    const facts = followupFacts(text);
    const why = facts ? followupEnded(facts, lastReply(stateDir, facts.thread), now, timeZone) : null;
    if (why) ended.push({ name: m[1]!, why }); else kept++;
  }
  return { ended, kept };
}

function record(retired: Ended[]): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { writeEvent } = require("../REPLAY/index") as typeof import("../REPLAY/index");
    const id = crypto.randomUUID();
    // Names and reasons only: a follow-up's own words can hold money, health or another person's business.
    writeEvent({ id, source: "followups", ts: new Date().toISOString(), kind: "life", severity: "info",
      title: retired.length + " finished follow-up" + (retired.length === 1 ? " was" : "s were") + " retired",
      summary: retired.map((r) => r.name + " (" + r.why + ")").join("; ").slice(0, 1800),
      ref: null, url: null, privacy_class: "personal", dedup_key: "followup-retire-" + id.slice(0, 8), meta: { count: retired.length } } as never);
  } catch (err) { console.error("followup-retire: Replay event not written: " + (err instanceof Error ? err.message : String(err))); }
}

if (import.meta.main) {
  const dryRun = process.argv.includes("--dry-run");
  const dir = definitionsDir();
  const { ended, kept } = endedFollowups(dir, followupStateDir(), new Date(), principalTimezone());
  const retired: Ended[] = [], failed: Array<{ name: string; error: string }> = [];
  if (!dryRun) {
    const cli = join(import.meta.dir, "..", "WORKFLOWS", "workflow.ts");
    for (const e of ended) {
      invariant(NAME.test(e.name), "only a follow-up definition is ever retired");
      try { execFileSync(process.execPath, [cli, "remove", e.name, "--json"], { stdio: ["ignore", "ignore", "pipe"], timeout: 30_000 }); retired.push(e); }
      catch (err) { failed.push({ name: e.name, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) }); }
    }
    if (retired.length) record(retired);
  }
  console.log(JSON.stringify({ ok: failed.length === 0, dryRun, retired: dryRun ? ended : retired, kept, failed }));
  process.exit(failed.length ? 1 : 0);
}

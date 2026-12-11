#!/usr/bin/env bun
/**
 * @version 1.0.1.3
 * VigilTaskSummary.hook.ts — logs one Vigil event per finished task that changed something.
 *
 * TRIGGER: Stop (async, so it never holds the turn).
 * "Finished task" = the final answer carries a `🔧 CHANGE:` section, which the output
 * contract reserves for turns that mutated something. Conversational turns log nothing.
 * The event is `info`, so policy.json routes it to the dashboard only, never a text.
 *
 * Written through Replay writeEvent (hooks/lib/handoff-state writeReplayEvent; Replay migration Lane E2): in p1 that is
 * Vigil's local outbox, which the five-minute tick ships to the store, plus the record under dual-write. A refusal or a
 * missing Replay prints one stderr line and nothing else.
 * Public: ships with the Vigil engine it imports (classification.txt: public LIFEOS/VIGIL/, publish ISA F5).
 * Fail-soft by contract: always exits 0.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { readJson, statePath, writeJson } from "../LIFEOS/VIGIL/State";
import { stripPrivateContent } from "../LIFEOS/TOOLS/CaptureEnvelope";
import { replayIndexPath, writeReplayEvent } from "./lib/handoff-state";

/** The event this hook writes: Vigil's event shape, as Replay writeEvent takes it. */
export type TaskEvent = {
  id: string; source: string; ts: string; kind: string; severity: string; title: string; summary: string;
  ref: string | null; url: string | null; privacy_class: string; dedup_key: string; meta?: Record<string, unknown>;
};

/**
 * The refusal rules Replay's event writer applies (Replay `validateEvent`), loaded by the same computed, optional path
 * as the writer. LIFEOS/REPLAY ships in every payload; the optional load only covers an install whose Replay was
 * removed. With no Replay there is no rule to check and no writer either, so the event is kept as built and
 * writeReplayEvent reports it unwritten.
 */
function validator(): ((event: unknown) => void) | null {
  const path = replayIndexPath();
  if (!existsSync(path)) return null;
  return (require(path) as { validateEvent: (event: unknown) => void }).validateEvent;
}
import { readHookInput, parseTranscriptFromInput } from "./lib/hook-io";
import { findActiveSessionByUUID } from "./lib/isa-utils";

export const SOURCE = "tasks";
const SECTION_END = /^(?:🔧|✅|❓|🗣️|⚙️|🧠|🩺|🔀|════)/u;

/** Bullets under a `<marker> LABEL:` field, up to the next field. */
export function sectionBullets(answer: string, marker: RegExp): string[] {
  const lines = answer.split("\n"), start = lines.findIndex((l) => marker.test(l.trim()));
  if (start < 0) return [];
  const out: string[] = [];
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim();
    if (SECTION_END.test(line)) break;
    const bullet = line.match(/^(?:[-*•]|\d+\.)\s+(.*)$/)?.[1];
    if (bullet) out.push(bullet.replace(/\*\*|`/g, "").trim().replace(/[.;]+$/, ""));
  }
  return out;
}

/** The answer's lead: first prose line after the banner. */
export function leadLine(answer: string): string {
  for (const raw of answer.split("\n")) {
    const line = raw.trim().replace(/^#+\s*/, "").replace(/\*\*|`/g, "");
    if (!line || /^═/.test(line) || SECTION_END.test(line)) continue;
    return line;
  }
  return "Task finished";
}

function validateWithIsaPointers(event: TaskEvent, check: (event: unknown) => void): TaskEvent | null {
  try { check(event); return event; } catch { /* retry without the ISA path */ }
  let candidate = event;
  if (candidate.ref !== null) {
    candidate = { ...candidate, ref: null };
    try { check(candidate); return candidate; } catch { /* the slug itself may be refused */ }
  }
  if (candidate.meta?.isa != null) {
    candidate = { ...candidate, meta: { ...candidate.meta, isa: null } };
    try { check(candidate); return candidate; } catch { /* no ISA fields remain */ }
  }
  return null;
}

export function buildEvent(answer: string, session: string, cwd: string, isa: string | null, now = new Date(), validate?: ((event: unknown) => void) | null): TaskEvent | null {
  const publicAnswer = stripPrivateContent(answer);
  if (!/^🔧\s*CHANGE:/mu.test(answer.split("\n").map((l) => l.trim()).join("\n"))) return null;
  const changeSection = /^🔧\s*CHANGE:/u;
  const verifySection = /^✅\s*VERIFY:/u;
  const changes = sectionBullets(publicAnswer, changeSection);
  const verify = sectionBullets(publicAnswer, verifySection);
  const stripped = publicAnswer !== answer;
  const changeCount = stripped ? sectionBullets(answer, changeSection).length : changes.length;
  const verifyCount = stripped ? sectionBullets(answer, verifySection).length : verify.length;
  const counts = `Changed ${changeCount}, verified ${verifyCount}.`;
  const project = cwd ? basename(cwd) : "unknown";
  const key = createHash("sha256").update(`${session}\n${changes.join("\n")}\n${verify.join("\n")}${stripped ? `\n${counts}` : ""}`).digest("hex").slice(0, 12);
  const summary = [
    changes.length ? `Changed: ${changes.join("; ")}.` : "",
    verify.length ? `Verified: ${verify.join("; ")}.` : "",
  ].filter(Boolean).join(" ");
  const privateOnly = stripped && !summary;
  const base: TaskEvent = {
    id: randomUUID(), source: SOURCE, ts: now.toISOString(), kind: "life", severity: "info",
    title: `${project}: ${privateOnly ? "task finished" : leadLine(publicAnswer)}`.slice(0, 140),
    summary: (privateOnly ? counts : summary || "Work changed something; no bullets given.").slice(0, 1000),
    ref: isa ? `MEMORY/WORK/${isa}/ISA.md` : null, url: null, privacy_class: "personal",
    dedup_key: `${SOURCE}:${session || "nosession"}:${key}`,
    meta: { session: session || null, project, isa, changes: changeCount, verified: verifyCount },
  };
  // Loaded only once there is an event to check, so a turn that changed nothing never loads Replay.
  const check = validate === undefined ? validator() : validate;
  if (!check) return base;
  return validateWithIsaPointers(base, check) ?? validateWithIsaPointers({
    ...base,
    title: `${project}: task finished`,
    summary: `${counts} Text withheld: it failed Vigil's content check.`,
  }, check);
}

/** One event per turn: a gate-held turn fires Stop again with the same answer. */
function alreadyLogged(session: string, key: string): boolean {
  const path = statePath("task-summary-last.json"), seen = readJson<Record<string, string>>(path, {});
  if (seen[session] === key) return true;
  const next = Object.fromEntries(Object.entries({ ...seen, [session]: key }).slice(-200));
  writeJson(path, next);
  return false;
}

async function main() {
  try {
    const input = await readHookInput(); if (!input) return;
    const session = String(input.session_id ?? "");
    let answer: string = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
    if (!answer) answer = (await parseTranscriptFromInput(input)).lastMessage ?? "";
    if (!answer) return;
    let isa: string | null = null;
    try { isa = findActiveSessionByUUID(session)?.slug ?? null; } catch {}
    const event = buildEvent(answer, session, String((input as { cwd?: unknown }).cwd ?? ""), isa);
    if (!event || alreadyLogged(session || "nosession", event.dedup_key)) return;
    const written = writeReplayEvent(event);
    if (!written.ok) console.error("[VigilTaskSummary] event not written:", written.reason);
  } catch (err) { console.error("[VigilTaskSummary]", err instanceof Error ? err.message : err); }
}

if (import.meta.main) main().then(() => process.exit(0)).catch(() => process.exit(0));

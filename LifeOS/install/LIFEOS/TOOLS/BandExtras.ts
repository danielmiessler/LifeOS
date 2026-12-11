/**
 * BandExtras.ts — the three facts the LifeOSHooks band and footer add in F12 (FUNCTIONHOOKS ISC-173):
 * voice mode, fast mode and this session's deadline. The next scheduled workflow is never shown.
 *
 * Read-only. `HookBridge band-state` merges `bandExtras(sid)` into its reply; each field degrades to its
 * empty value on its own, so one unreadable source never blanks the others.
 */
import { existsSync, readFileSync } from "node:fs";
import { isOn as voiceOn } from "./VoiceMode";
import { deadlinesPath } from "../ROUTER/Shape";

export interface BandExtras {
  voice: boolean;
  fast: boolean;
  /** ISO due time of this session's latest deadline row, or null. */
  deadline: string | null;
}

/** The due time of the last deadline row this session wrote; rows are append-only, so the tail is newest. */
export function sessionDeadline(sid: string, path = deadlinesPath()): string | null {
  if (!sid || !existsSync(path)) return null;
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 400; i--) {
    try {
      const row = JSON.parse(lines[i]!) as { session?: string; due?: string | null };
      if (row.session === sid) return typeof row.due === "string" ? row.due : null;
    } catch { /* a torn line */ }
  }
  return null;
}

export function bandExtras(sid: string): BandExtras {
  let voice = false, deadline: string | null = null;
  try { voice = voiceOn(sid); } catch { /* off */ }
  try { deadline = sessionDeadline(sid); } catch { /* none */ }
  // The harness renders fast mode from its live session label.
  return { voice, fast: false, deadline };
}

if (import.meta.main) console.log(JSON.stringify(bandExtras(process.argv[2] ?? "")));

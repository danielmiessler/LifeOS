#!/usr/bin/env bun
/**
 * @version 1.0.1.2
 * AtlasEventCapture.hook.ts — mutation hints for the Atlas asset graph.
 *
 * TRIGGER: PostToolUse (Bash, Write, Edit, MultiEdit)
 *
 * When a tool call mutates something Atlas tracks (a deploy, a DNS change, an edit
 * to a registry file), append a HINT to the Atlas events file. Hints never write
 * graph facts — `atlas tick` (launchd, WatchPaths on the events file) runs a
 * targeted re-collect of the hinted source, and the collector re-pulls truth from
 * the source of authority. A missed or malformed hint costs nothing: hourly full
 * reconciliation heals everything. (Atlas doctrine: hint, never fact.)
 *
 * The matcher (which sources a call hints) lives in hooks/lib/post-tool-relevance.ts
 * (2026-11-09, FUNCTIONHOOKS ISC-238): PostToolObserver asks it before importing this
 * file, and this file asks the same function, so the two cannot disagree.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { readStdinJson } from "./lib/hook-stdin";
import { join } from "node:path";
import { homedir } from "node:os";
import { atlasSources } from "./lib/post-tool-relevance";

export { CLOUDFLARE_MUTATION_RE } from "./lib/post-tool-relevance";

const ATLAS_DIR = join(homedir(), ".local/state/lifeos/atlas");
const EVENTS_PATH = join(ATLAS_DIR, "events.jsonl");

type AtlasInput = { tool_name?: string; tool_input?: { command?: string; file_path?: string } };

/** Append Atlas hints for a mutating tool call. Never emits model context. */
export function run(input: AtlasInput): null {
  const tool = input.tool_name ?? "";
  const sources = atlasSources(input);
  if (sources.size > 0) {
    try {
      mkdirSync(ATLAS_DIR, { recursive: true });
      const ts = new Date().toISOString();
      for (const source of sources) {
        appendFileSync(EVENTS_PATH, `${JSON.stringify({ ts, source, tool })}\n`);
      }
    } catch {
      // Never block the tool call over a hint. Reconciliation heals.
    }
  }
  return null;
}

if (import.meta.main) {
  const input = await readStdinJson();
  if (input) run(input as AtlasInput);
  process.exit(0);
}

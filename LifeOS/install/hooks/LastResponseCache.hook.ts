#!/usr/bin/env bun
// Normalize env path vars Claude Code may inject unexpanded — literal $HOME/${HOME}
// in LIFEOS_DIR/LIFEOS_CONFIG_DIR/PROJECTS_DIR resolves to a shadow dir (#1404 / PR #1451, author jbmml).
for (const __k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const __v = process.env[__k];
  if (__v && /^\$\{?HOME\}?(\/|$)/.test(__v)) process.env[__k] = __v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}

/**
 * @version 1.0.2.8
 * LastResponseCache.hook.ts — Cache last response for RatingCapture bridge
 *
 * PURPOSE:
 * Caches the last assistant response text to disk so RatingCapture
 * (which fires on UserPromptSubmit) can access the previous response.
 *
 * TRIGGER: Stop
 *
 * NEEDS TRANSCRIPT: No (uses last_assistant_message from stdin, transcript fallback)
 */

import { readHookInput, parseTranscriptFromInput } from './lib/hook-io';
import { hookCovers } from './lib/function-hooks';
import { cacheResponse } from './lib/response-cache';

// Normalize env path vars that Claude Code injects without shell expansion (LifeOS#1404)
for (const k of ["LIFEOS_DIR", "LIFEOS_CONFIG_DIR", "PROJECTS_DIR"]) {
  const v = process.env[k];
  if (v && /^\$\{?HOME\}?(\/|$)/.test(v)) process.env[k] = v.replace(/^\$\{?HOME\}?/, process.env.HOME ?? "~");
}


async function main() {
  const input = await readHookInput();
  if (!input) { process.exit(0); }
  // Armed LifeOSHooks session that has proven it runs turn-complete: the bridge writes the cache.
  if (hookCovers(String(input.session_id ?? ''), 'turn-complete')) process.exit(0);

  // Prefer last_assistant_message from stdin (v2.1.47+), fall back to transcript parse
  let lastResponse = input.last_assistant_message;
  if (!lastResponse) {
    const parsed = await parseTranscriptFromInput(input);
    lastResponse = parsed.lastMessage;
  }

  if (lastResponse) {
    try {
      cacheResponse(String(input.session_id ?? ''), lastResponse);
    } catch (err) {
      console.error('[LastResponseCache] Failed to write:', err);
    }
  }

  process.exit(0);
}

main().catch((err) => {
  console.error('[LastResponseCache] Fatal:', err);
  process.exit(0);
});

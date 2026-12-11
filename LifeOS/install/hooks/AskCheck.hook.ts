#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * AskCheck.hook.ts — Stop (async), silent. After a turn that changed something, checks each thing the principal asked
 * for against the world as it is now and logs what it found. It blocks nothing, shows nothing and changes no reply.
 * The check and its measurement are LIFEOS/ASSAY/AskCheck.ts (Assay ISA ISC-516). ASK_CHECK_OFF=1 turns it off.
 * It sends the turn to OpenAI through Codex, so it runs only with [integrations.assay] ask_check_consent = true in
 * LIFEOS_CONFIG.toml (Assay ISA ISC-1475); an install without that line never runs it.
 */
import { runForStop } from "../LIFEOS/ASSAY/AskCheck";
import { loadLifeosConfig } from "../LIFEOS/TOOLS/LifeosConfig";

function consented(): boolean {
  try { return (loadLifeosConfig().integrations?.assay as { ask_check_consent?: unknown } | undefined)?.ask_check_consent === true; } catch { return false; }
}

if (process.env.ASK_CHECK_OFF !== "1" && consented()) {
  try {
    const input = JSON.parse((await Bun.stdin.text()) || "{}");
    if (input && typeof input === "object" && input.stop_hook_active !== true) await runForStop(input);
  } catch (e) { console.error("[AskCheck] failed open:", e instanceof Error ? e.message : String(e)); }
}
process.exit(0);

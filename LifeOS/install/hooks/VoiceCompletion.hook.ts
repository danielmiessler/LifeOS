#!/usr/bin/env bun
/**
 * @version 1.0.6.0
 * VoiceCompletion.hook.ts — speak a finished turn's line, when it matters
 *
 * PURPOSE:
 * Decides whether a finished turn is spoken and, when it is, sends its 🗣️ closer (or the
 * 🎙️ SPOKEN field in voice mode) to the voice server.
 *
 * WHEN A LINE IS SPOKEN (interaction-upgrade ISA ISC-9, hooks/lib/voice-policy.ts):
 * only for a blocker, a failure, a run over a minute, or a finished turn in a tab the
 * principal is not looking at. A line from a tab that is not in front says the tab's name
 * first. A run a peer's message opened (a teammate, another agent or session) speaks only a
 * blocker or failure he has not already heard, or a report that the work is done. Voice mode always speaks. A line that is not spoken leaves a `skipped` row in
 * MEMORY/VOICE/voice-events.jsonl with its reason.
 *
 * TRIGGER: Stop (native), or HookBridge turn-complete in an armed LifeOSHooks session. Both
 * carriers run speakAnswer, so there is one path.
 *
 * VOICE GATE: Only fires for main terminal sessions (not subagents): a session
 * with CLAUDE_CODE_AGENT_TASK_ID set is a subagent and stays silent (isMainSession).
 *
 * HANDLER: handlers/VoiceNotification.ts
 */

import { readHookInput, parseTranscriptFromInput } from './lib/hook-io';
import { handleVoice } from './handlers/VoiceNotification';
import { extractVoiceCompletion } from '../LIFEOS/TOOLS/TranscriptParser';
import { isDesktopChannel, logSkippedVoice, getNotificationChannel } from './lib/notification-channel';
import { hookCovers } from './lib/function-hooks';
import type { ParsedTranscript } from '../LIFEOS/TOOLS/TranscriptParser';
import { spokenLine } from '../LIFEOS/TOOLS/VoiceMode';
import { attentionKey, decideSpeech } from './lib/voice-policy';
import { rexSpoke, rexTabWatched } from './lib/rex-status';
import { readSessionIdentity } from './lib/session-identity';
import { runWokenByPeer, turnStartMs } from './lib/transcript-evidence';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { invariant } from '../LIFEOS/TOOLS/Invariant';

// Only the 🗣️ closer is ever spoken (or 🎙️ SPOKEN in voice mode). A reply without one —
// an agent's hand-back, an interim stop, a gate-blocked turn — stays silent. The old
// first-sentence fallback spoke those aloud mid-turn.

/**
 * Voice gate: only main terminal sessions get voice.
 * Subagents spawned via Task tool have CLAUDE_CODE_AGENT_TASK_ID set.
 * The old kitty-sessions file check was unreliable — new sessions
 * had no file and were incorrectly blocked.
 */
function isMainSession(): boolean {
  // Subagents set this env var; main sessions don't
  return !process.env.CLAUDE_CODE_AGENT_TASK_ID;
}

/** The facts the policy needs and the two effects, injectable so a test never reaches the speaker. */
export interface SpeakDeps {
  /** Whether this session's tab is in front of the principal; null when it cannot be told. */
  watched: () => boolean | null;
  /** The session's name, as its tab shows it. */
  tabName: (sessionId: string) => string;
  /** How long the turn ran, from the transcript's opening prompt; null when it cannot be told. */
  tookMs: (transcriptPath: string | undefined) => number | null;
  /** Sends the line; resolves whether the voice server took it. */
  send: typeof handleVoice;
  skip: typeof logSkippedVoice;
  /** Marks this session's Rex row as the one the latest spoken line came from (rex-sidebar ISC-158). */
  spoke?: (line: string) => void;
  /** Whether a peer's message opened the run this turn ends; null when it cannot be told. */
  peerWoken?: (transcriptPath: string | undefined, sessionId: string) => boolean | null;
  /** The blocker or failure last spoken for this session since the principal wrote, as its attentionKey; null when none. */
  heardKey?: (sessionId: string) => string | null;
  /** Records the key just spoken, or clears it with null. */
  rememberKey?: (sessionId: string, key: string | null) => void;
}

/** Where each session's last spoken blocker or failure is kept, one small JSON file per session. */
export function attentionDir(): string {
  return process.env.LIFEOS_VOICE_ATTENTION_DIR ?? join(resolve(import.meta.dir, '..'), 'LIFEOS', 'MEMORY', 'STATE', 'voice-attention');
}
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function heardKey(sessionId: string): string | null {
  if (!SAFE_ID.test(sessionId)) return null;
  try { const v = JSON.parse(readFileSync(join(attentionDir(), `${sessionId}.json`), 'utf8')); return typeof v?.key === 'string' && v.key ? v.key : null; } catch { return null; }
}

export function rememberKey(sessionId: string, key: string | null): void {
  invariant(SAFE_ID.test(sessionId), `voice attention: unsafe session id ${JSON.stringify(sessionId)}`);
  const path = join(attentionDir(), `${sessionId}.json`);
  if (key === null || key === '') { rmSync(path, { force: true }); invariant(heardKey(sessionId) === null, `voice attention: key for ${sessionId} still present after removal`); return; }
  mkdirSync(attentionDir(), { recursive: true });
  writeFileSync(path, JSON.stringify({ session_id: sessionId, key, at: new Date().toISOString() }) + '\n');
  invariant(heardKey(sessionId) === key, `voice attention: key for ${sessionId} not readable after write`);
}

/** The session's transcript: the path the carrier gave when it exists, else the same session's file under a sibling project folder (a session whose working directory moved). */
function transcriptOf(transcriptPath: string | undefined, sessionId: string): string | null {
  if (!transcriptPath) return null;
  if (existsSync(transcriptPath)) return transcriptPath;
  if (!SAFE_ID.test(sessionId)) return null;
  const root = dirname(dirname(transcriptPath));
  for (const dir of readdirSync(root)) { const p = join(root, dir, `${sessionId}.jsonl`); if (existsSync(p)) return p; }
  return null;
}

const liveDeps: SpeakDeps = {
  watched: rexTabWatched,
  tabName: (sessionId) => readSessionIdentity(sessionId).name ?? '',
  tookMs: (transcriptPath) => {
    const start = transcriptPath ? turnStartMs(transcriptPath, 'run') : null; // run: how long this run took (Upgrades c62f69)
    return start === null ? null : Math.max(0, Date.now() - start);
  },
  send: handleVoice,
  skip: logSkippedVoice,
  spoke: (line) => { rexSpoke(line); },
  peerWoken: (transcriptPath, sessionId) => { const p = transcriptOf(transcriptPath, sessionId); return p ? runWokenByPeer(p) : null; },
  heardKey,
  rememberKey,
};

/** What the carrier knows about the turn: its length when it timed it, and where its transcript is. */
export interface TurnFacts { tookMs?: number | null; transcriptPath?: string }

/** A fact that cannot be read is unknown, never a reason to stop the turn or to speak. */
function fact<T>(read: () => T): T | null {
  try { return read(); } catch { return null; }
}

/**
 * Decide and speak one finished answer. Returns whether a line was sent. A line the policy keeps
 * silent is logged as skipped with its reason, so a quiet voice is always explainable.
 */
export async function speakTurn(sessionId: string, answer: string, turn: TurnFacts = {}, deps: SpeakDeps = liveDeps): Promise<boolean> {
  // Voice mode is read once, by spokenLine: off, it returns exactly the closer (VoiceMode.ts,
  // ISC-23); on, the SPOKEN field, interruptible.
  const pick = spokenLine(sessionId, answer, extractVoiceCompletion);
  if (!pick.text) return false;
  const voiceMode = pick.interruptible;
  const peerWoken = voiceMode ? null : fact(() => deps.peerWoken?.(turn.transcriptPath, sessionId) ?? null);
  const key = attentionKey(answer);
  // He wrote since the last line: whatever still stands is his to hear once more.
  if (peerWoken !== true) fact(() => deps.rememberKey?.(sessionId, null));
  const repeat = peerWoken === true && key !== '' && fact(() => deps.heardKey?.(sessionId) ?? null) === key;
  const decision = decideSpeech({
    answer,
    // The carrier's own clock when it has one (the plugin times the turn itself); else the transcript.
    tookMs: voiceMode ? null : typeof turn.tookMs === 'number' && Number.isFinite(turn.tookMs) ? turn.tookMs : fact(() => deps.tookMs(turn.transcriptPath)),
    watched: voiceMode ? null : fact(() => deps.watched()),
    voiceMode,
    peerWoken,
    repeat,
  });
  if (!decision.speak) {
    deps.skip({ hookLabel: 'VoiceCompletion', message: pick.text, sessionId, reason: `policy:${decision.reason}` });
    return false;
  }
  const tab = decision.nameTab ? (fact(() => deps.tabName(sessionId)) ?? '').trim() : '';
  // The handler says whether the line went out: a stock-phrase closer it refuses is logged there.
  const sent = (await deps.send({ voiceCompletion: pick.text } as ParsedTranscript, sessionId, {
    ...(pick.interruptible ? { interruptible: true } : {}),
    ...(pick.source === 'spoken' ? { spoken: true } : {}),
    ...(tab ? { tab } : {}),
    reason: decision.reason,
    // The row that spoke wears the speaker until another session speaks, so a note heard from another
    // room is matched to its session at a glance. Only a line actually played marks it: muted, the
    // server takes the line and plays nothing. A mark that cannot be painted never stops the turn.
    onHeard: () => { fact(() => deps.spoke?.(pick.text)); },
  })) !== false;
  if (sent && key && (decision.reason === 'blocker' || decision.reason === 'failure')) fact(() => deps.rememberKey?.(sessionId, key));
  return sent;
}

/** Unit E (2026-09-05): speak an answer's line. Called by HookBridge turn-complete in an armed
 *  LifeOSHooks session with the answer the engine handed the plugin, and by main() below. */
export async function speakAnswer(sessionId: string, answer: string, turn: TurnFacts = {}): Promise<boolean> {
  if (!isMainSession()) return false;
  if (!isDesktopChannel()) { logSkippedVoice({ hookLabel: 'VoiceCompletion', message: '', sessionId }); return false; }
  return speakTurn(sessionId, answer, turn);
}

async function main() {
  const input = await readHookInput();
  if (!input) { process.exit(0); }
  // Armed LifeOSHooks session: turn.complete speaks through HookBridge turn-complete.
  if (hookCovers(String(input.session_id ?? ''), 'voice')) process.exit(0);

  // Voice gate: skip subagent sessions
  if (!isMainSession()) {
    console.error('[VoiceCompletion] Voice OFF (not main session)');
    process.exit(0);
  }

  // Channel gate: desktop /notify must not fire when the session is running
  // on behalf of a remote channel (iMessage, Siri). Those channels deliver
  // replies via their own APIs. See hooks/lib/notification-channel.ts.
  if (!isDesktopChannel()) {
    console.error(`[VoiceCompletion] Voice OFF (remote channel: ${getNotificationChannel()})`);
    logSkippedVoice({ hookLabel: 'VoiceCompletion', message: '', sessionId: input.session_id });
    process.exit(0);
  }

  // The final message is the one the harness hands over (interaction-upgrade ISA ISC-1): the
  // transcript file can still end on an older line at Stop, and its closer is not this turn's.
  // A harness that hands over none (an older build) falls back to this turn's own text in the
  // transcript, never the file's last message, which can be an earlier turn's answer.
  const handed = typeof input.last_assistant_message === 'string' ? input.last_assistant_message.trim() : '';
  const answer = handed || (await parseTranscriptFromInput(input)).currentResponseText || '';
  if (!answer) {
    console.error('[VoiceCompletion] no final message — staying silent');
    process.exit(0);
  }

  try {
    const spoke = await speakAnswer(input.session_id, answer, { transcriptPath: input.transcript_path });
    if (!spoke) console.error('[VoiceCompletion] not spoken (no 🗣️ line, or the voice policy kept it quiet)');
  } catch (err) {
    console.error('[VoiceCompletion] Handler failed:', err);
  }

  process.exit(0);
}

// Guarded: HookBridge imports speakAnswer from this file, and an unguarded
// main() ran at import time inside the bridge child, consumed its stdin, and
// process.exit(0)'d it before prompt-context could store the session name
// (2026-09-07: unnamed sessions whenever the child outlived the 2 s stdin race).
if (import.meta.main) {
  main().catch((err) => {
    console.error('[VoiceCompletion] Fatal:', err);
    process.exit(0);
  });
}

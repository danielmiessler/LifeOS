/**
 * VoiceNotification.ts - Voice Notification Handler
 *
 * PURPOSE:
 * Sends completion messages to the voice server for TTS playback.
 * Extracts the 🗣️ voice line from responses and sends to ElevenLabs via voice server.
 *
 * Pure handler: receives pre-parsed transcript data, sends to voice server.
 * No I/O for transcript reading - that's done by VoiceCompletion.hook.ts.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { lifeosPath } from '../lib/paths';
import { getIdentity, type VoicePersonality } from '../lib/identity';
import { getISOTimestamp } from '../lib/time';
import { isValidVoiceCompletion, getVoiceFallback } from '../lib/output-validators';
import { findActiveSessionByUUID } from '../lib/isa-utils';
import { withTabName } from '../lib/voice-policy';
import { currentTerminal, type TerminalTarget } from '../lib/terminal-target';
import { appendPrivateRecord } from '../lib/event-capture';
import { redactThenCut } from '../lib/label-redact';
import { stripPrivateContent } from '../../LIFEOS/TOOLS/CaptureEnvelope';

import type { ParsedTranscript } from '../../LIFEOS/TOOLS/TranscriptParser';
import { PULSE_BASE } from '../../LIFEOS/PULSE/endpoint';

const DA_IDENTITY = getIdentity();

// Voice notification payload; the voice server speaks it on ElevenLabs in the voice behind voice_id
interface NotificationPayload {
  message: string;
  title?: string;
  voice_enabled?: boolean;
  voice_id?: string;
  volume?: number;
  /** Voice mode: the server stops this clip when a talk mic opens, and answers once it is queued. */
  interruptible?: boolean;
  /** This session's terminal: Pulse raises the banner there, so a click brings back this tab. */
  terminal?: TerminalTarget;
}

interface VoiceEvent {
  timestamp: string;
  session_id: string;
  event_type: 'sent' | 'failed' | 'skipped';
  /** Retained for the invalid-closer diagnostic. */
  message?: string;
  character_count: number;
  voice_engine: 'elevenlabs';
  voice_id: string;
  status_code?: number;
  /** Why the line was spoken (voice policy), and the tab it named when it came from one not in front. */
  reason?: string;
  tab?: string;
}

const VOICE_LOG_PATH = lifeosPath('MEMORY', 'VOICE', 'voice-events.jsonl');

/**
 * Resolve the active session's work dir for echoing voice events into a
 * per-session `voice.jsonl`. Source of truth is MEMORY/STATE/work.json,
 * matched by sessionUUID. Returns null when no active row exists — the
 * voice event still lands in the global voice-events.jsonl above.
 */
function getActiveWorkDir(sessionId: string): string | null {
  try {
    const active = findActiveSessionByUUID(sessionId);
    if (!active) return null;
    const workPath = lifeosPath('MEMORY', 'WORK', active.slug);
    return existsSync(workPath) ? workPath : null;
  } catch {
    return null;
  }
}

function logVoiceEvent(event: VoiceEvent): void {
  try {
    appendPrivateRecord(VOICE_LOG_PATH, event);
  } catch {
    // Silent fail
  }

  try {
    const workDir = event.session_id ? getActiveWorkDir(event.session_id) : null;
    if (workDir) {
      appendPrivateRecord(join(workDir, 'voice.jsonl'), event);
    }
  } catch {
    // Silent fail
  }
}

/**
 * Pulse answers 404 on /notify when its voice module is off ([voice] enabled = false), so there is nothing to
 * speak with and nothing failed: the event is `skipped`, not `failed` (public issue #2519, @drpaulobernardy).
 * Every other non-2xx status stays `failed`.
 */
export function voiceEventTypeForStatus(status: number): VoiceEvent['event_type'] {
  return status === 404 ? 'skipped' : 'failed';
}

async function sendNotification(payload: NotificationPayload, sessionId: string, why: { reason?: string; tab?: string; onHeard?: () => void } = {}): Promise<boolean> {
  const voiceId = payload.voice_id || DA_IDENTITY.mainDAVoiceID;

  const baseEvent: Omit<VoiceEvent, 'event_type' | 'status_code'> = {
    timestamp: getISOTimestamp(),
    session_id: sessionId,
    character_count: payload.message.length,
    voice_engine: 'elevenlabs',
    voice_id: voiceId,
    ...(why.reason ? { reason: why.reason } : {}),
    ...(why.tab ? { tab: why.tab } : {}),
  };

  try {
    // Use the voice server /notify endpoint
    const response = await fetch(`${PULSE_BASE}/notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      // 40s for a non-interruptible line: the server answers only after it has generated and played the clip, so a long closer
      // outlasts 10s. An interruptible clip is answered once queued, but a 480-char spoken field takes longer to generate
      // than a closer, so it gets 20s. public issue #2985, @jppattn-lgtm
      signal: AbortSignal.timeout(payload.interruptible ? 20000 : 40000),
    });

    if (!response.ok) {
      console.error('[Voice] Server error:', response.status);
      logVoiceEvent({
        ...baseEvent,
        event_type: voiceEventTypeForStatus(response.status),
        status_code: response.status,
      });
    } else {
      logVoiceEvent({
        ...baseEvent,
        event_type: 'sent',
        status_code: response.status,
      });
      // The server says whether the line was actually played: muted, on a call or voice off, it was
      // taken and not heard (Pulse ISA ISC-6.7). An older server that does not say counts as heard.
      let heard = true;
      try { heard = ((await response.json()) as { voice_played?: boolean })?.voice_played !== false; } catch { /* no body */ }
      if (heard) try { why.onHeard?.(); } catch { /* a display mark never fails the send */ }
      return true;
    }
  } catch {
    console.error('[Voice] Voice request failed');
    logVoiceEvent({
      ...baseEvent,
      event_type: 'failed',
    });
  }
  return false;
}

/**
 * Handle voice notification with pre-parsed transcript data.
 * Uses ElevenLabs TTS via the voice server.
 */
export async function handleVoice(parsed: ParsedTranscript, sessionId: string, opts?: { interruptible?: boolean; spoken?: boolean; tab?: string; reason?: string; onHeard?: () => void }): Promise<boolean> {
  let voiceCompletion = parsed.voiceCompletion;
  const written = voiceCompletion ?? '';

  // Voice mode with nothing to say stays silent rather than speaking a stock fallback.
  if (opts?.interruptible && !voiceCompletion?.trim()) return false;

  // Validate voice completion. A voice-mode SPOKEN field is prose written for the ear and is
  // spoken as written; the closer validator's conversational-starter bans would replace it.
  if (!opts?.spoken && !isValidVoiceCompletion(voiceCompletion)) {
    console.error('[Voice] Invalid completion');
    voiceCompletion = getVoiceFallback();
  }

  // Skip empty or too-short messages. A line that was written and not said always leaves a row
  // (interaction-upgrade ISA ISC-A2): until 2026-12-01 a stock-phrase closer vanished here with none.
  if (!voiceCompletion || voiceCompletion.length < 5) {
    console.error('[Voice] Skipping - message too short or empty');
    logVoiceEvent({
      timestamp: getISOTimestamp(),
      session_id: sessionId,
      event_type: 'skipped',
      ...(written.trim() ? { message: redactThenCut(stripPrivateContent(written), 200) } : {}),
      character_count: written.length,
      voice_engine: 'elevenlabs',
      voice_id: DA_IDENTITY.mainDAVoiceID,
      reason: written.trim() ? 'invalid-closer' : 'empty',
    });
    return false;
  }

  // The voice id is the DA's ElevenLabs voice; the voice server resolves its settings
  // A line from a tab that is not in front says which tab it is, in the speech and on the banner
  // (interaction-upgrade ISA ISC-9): several sessions share one voice and one queue.
  const payload: NotificationPayload = {
    message: opts?.tab ? withTabName(voiceCompletion, opts.tab) : voiceCompletion,
    title: opts?.tab ? `${DA_IDENTITY.name} · ${opts.tab}` : `${DA_IDENTITY.name} says`,
    voice_enabled: true,
    voice_id: DA_IDENTITY.mainDAVoiceID,
    ...(opts?.interruptible ? { interruptible: true } : {}),
  };
  const terminal = currentTerminal();
  if (terminal) payload.terminal = terminal;

  return sendNotification(payload, sessionId, { reason: opts?.reason, tab: opts?.tab, onHeard: opts?.onHeard });
}

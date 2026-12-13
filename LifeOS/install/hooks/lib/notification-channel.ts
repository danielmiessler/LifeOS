/**
 * @version 1.0.3.10
 * notification-channel.ts — Channel isolation for desktop VoiceServer.
 *
 * The Pulse VoiceServer at localhost:31337/notify is the DESKTOP voice channel.
 * It plays audio out of the laptop speaker. Stop / StopFailure / UserPromptSubmit
 * hooks that fire /notify must NOT fire when the Claude session is running on
 * behalf of a remote channel (Relay texting, Siri) — those channels deliver
 * replies via their own APIs, and a desktop /notify call from a
 * remote-channel turn is a leak.
 *
 * Contract:
 *   A remote-channel spawner sets LIFEOS_NOTIFICATION_CHANNEL in the child env
 *   (Relay uses "headless").
 *   Any future remote channel (email, slack, ...) follows the same pattern.
 *
 * Every voice-firing hook checks isDesktopChannel() before calling /notify,
 * and writes a skipped event to voice-events.jsonl with reason
 * 'remote_channel:<channel>' so the leak is observable in either direction.
 */

import { lifeosPath } from './paths';
import { getISOTimestamp } from './time';
import { appendPrivateRecord } from './event-capture';

export type NotificationChannel = 'desktop' | 'imessage' | string;

const VOICE_LOG_PATH = lifeosPath('MEMORY', 'VOICE', 'voice-events.jsonl');

/**
 * Read the current notification channel from the env.
 *
 * Resolution (2026-08-14, scheduled-task voice leak):
 *   1. Explicit LIFEOS_NOTIFICATION_CHANNEL always wins (imessage, headless, ...).
 *   2. Unset + no terminal identity in the env → 'headless'. launchd/cron spawns
 *      carry only HOME+PATH; an interactive session always inherits TERM (kitty,
 *      Terminal.app, ssh). A session that was not spawned from a real terminal
 *      must never reach the speaker, no matter what the model inside it does.
 *   3. Otherwise 'desktop' — terminal/main-session behavior is preserved.
 *
 * Spawner contract: every LifeOS tool that spawns `claude --print` also sets
 * LIFEOS_NOTIFICATION_CHANNEL=headless explicitly (Inference.ts, PULSE lib,
 * CarrierProbe), because a headless child spawned FROM a terminal session
 * inherits TERM and would otherwise pass the sniff.
 */
/** Desktop apps that host an interactive Claude session without a TTY. */
const INTERACTIVE_FRONT_DOOR_BUNDLES = new Set([
  'com.t3tools.t3code',
]);

export function getNotificationChannel(env: Record<string, string | undefined> = process.env): NotificationChannel {
  const raw = env.LIFEOS_NOTIFICATION_CHANNEL;
  if (raw && raw.length > 0) return raw as NotificationChannel;
  if (env.TERM || env.TERM_PROGRAM || env.KITTY_WINDOW_ID || env.SSH_TTY) return 'desktop';
  // public PR #2105, @pai-scaffolde: the Claude desktop app sets no TERM-family var, only this
  if (env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop') return 'desktop';
  // GUI front doors launch Claude through the SDK with no TERM at all, but they
  // are a human sitting at a screen, not a cron job. macOS stamps the parent
  // app's bundle id into __CFBundleIdentifier; a known interactive front door
  // counts as terminal identity, so bridge-launched sessions can still use voice hooks.
  const bundle = env.__CFBundleIdentifier ?? '';
  if (INTERACTIVE_FRONT_DOOR_BUNDLES.has(bundle)) return 'desktop';
  // public issue #2459, @jdrolls: on Linux T3 Code sets no bundle id. Its server exports T3CODE_HOME into the
  // provider env and launches the SDK entrypoint; require both so a headless SDK job carrying neither stays
  // headless (headless spawners also set LIFEOS_NOTIFICATION_CHANNEL explicitly, which wins above).
  if (env.CLAUDE_CODE_ENTRYPOINT === 'sdk-ts' && (env.T3CODE_HOME ?? '').length > 0) return 'desktop';
  return 'headless';
}

/**
 * True when the channel is 'desktop' or unset. Voice-firing hooks gate on this:
 * if false, skip the /notify call and log a skipped event.
 */
export function isDesktopChannel(): boolean {
  return getNotificationChannel() === 'desktop';
}

/**
 * Append delivery metadata for a skipped voice line. The message is used
 * to count characters.
 * Best-effort — silent failure on FS error so a logging glitch never blocks
 * the host hook from completing.
 */
export function logSkippedVoice(opts: {
  hookLabel: string;
  message: string;
  sessionId?: string;
  /** Why the line was not spoken, when the channel is not the reason (voice policy: `policy:quiet`). */
  reason?: string;
}): void {
  try {
    const channel = getNotificationChannel();
    const event = {
      timestamp: getISOTimestamp(),
      session_id: opts.sessionId ?? 'unknown',
      event_type: 'skipped' as const,
      hook: opts.hookLabel,
      reason: opts.reason ?? `remote_channel:${channel}`,
      character_count: opts.message.length,
      voice_engine: 'elevenlabs' as const,
    };
    appendPrivateRecord(VOICE_LOG_PATH, event);
  } catch {
    // Silent — observability must not break host hooks.
  }
}

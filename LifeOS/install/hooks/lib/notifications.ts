/**
 * @version 1.0.5.8
 * notifications.ts — Session timing + ntfy push notifications
 *
 * Session timing is used by LoadContext.hook.ts to record session start.
 * ntfy push is available for hooks that need mobile/desktop notifications.
 */

import { closeSync, constants, existsSync, openSync, readFileSync, readSync } from 'fs';
import { lifeosPath } from "./paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { atomicWrite } from '../../LIFEOS/TOOLS/lib/Boundary';

const PULSE_TOML_PATH = lifeosPath('PULSE', 'PULSE.toml');

// ============================================================================
// Session Timing
// ============================================================================

const sessionStartPath = () => lifeosPath('MEMORY', 'STATE', 'session-start.txt');

export function recordSessionStart(): void {
  try { atomicWrite(sessionStartPath(), Date.now().toString()); } catch {}
}

export function getSessionDurationMinutes(): number {
  try {
    const fd = openSync(sessionStartPath(), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(32);
      const text = buffer.toString('utf-8', 0, readSync(fd, buffer));
      if (/^\d{1,16}$/.test(text)) return Math.max(0, Date.now() - Number(text)) / 60_000;
    } finally {
      closeSync(fd);
    }
  } catch {}
  return 0;
}

// ============================================================================
// ntfy Push (fire-and-forget)
// ============================================================================

export type NotificationPriority = 'min' | 'low' | 'default' | 'high' | 'urgent';

export interface NotificationOptions {
  title?: string;
  priority?: NotificationPriority;
  tags?: string[];
}

function loadNtfyConfig(): { enabled: boolean; topic: string; server: string } {
  try {
    if (!existsSync(PULSE_TOML_PATH)) return { enabled: false, topic: '', server: 'ntfy.sh' };

    const raw = readFileSync(PULSE_TOML_PATH, 'utf-8')
      .replace(/\$\{(\w+)\}/g, (_, key) => process.env[key] || '');
    const data = (globalThis as any).Bun.TOML.parse(raw);
    const ntfy = data.notifications?.ntfy;
    return {
      enabled: ntfy?.enabled ?? false,
      topic: ntfy?.topic ?? '',
      server: ntfy?.server ?? 'ntfy.sh',
    };
  } catch {
    return { enabled: false, topic: '', server: 'ntfy.sh' };
  }
}

export async function sendPush(
  message: string,
  options: NotificationOptions = {}
): Promise<boolean> {
  const config = loadNtfyConfig();
  if (!config.enabled || !config.topic) return false;

  try {
    const headers: Record<string, string> = { 'Content-Type': 'text/plain' };
    if (options.title) headers['Title'] = options.title;
    if (options.priority) {
      const map: Record<NotificationPriority, string> = {
        min: '1', low: '2', default: '3', high: '4', urgent: '5',
      };
      headers['Priority'] = map[options.priority] || '3';
    }
    if (options.tags?.length) headers['Tags'] = options.tags.join(',');

    const response = await fetch(`https://${config.server}/${config.topic}`, {
      method: 'POST',
      headers,
      body: message,
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

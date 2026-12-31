/**
 * terminal-target.ts — the terminal this Claude session runs in, for the desktop banner.
 *
 * The closer hook sends it to Pulse's /notify as `terminal: { tty, program }`, so Pulse can raise
 * the banner through that terminal (LIFEOS/PULSE/VoiceServer/terminal-banner.ts): the terminal's
 * own icon, and a click that brings back this tab. A hook has no tty of its own, so the device is
 * the first one found walking up from this process to the Claude process that owns the pane.
 */
import { execFileSync } from 'child_process';

export interface TerminalTarget {
  tty: string;
  program: string;
}

/** One `ps` row: the process's tty and its parent, or null when ps cannot say. */
type PsRow = { tty: string; ppid: number } | null;

function psRow(pid: number): PsRow {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'tty=,ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }).trim();
    const [tty, ppid] = out.split(/\s+/);
    const parent = Number(ppid);
    return tty && Number.isFinite(parent) ? { tty, ppid: parent } : null;
  } catch {
    return null;
  }
}

/** The tty name ps prints ("ttys003", "pts/3") as a device path, or null for none ("??", "-"). */
export function ttyPath(name: string): string | null {
  if (/^ttys\d{1,4}$/.test(name) || /^pts\/\d{1,4}$/.test(name)) return `/dev/${name}`;
  return null;
}

/**
 * This session's terminal, or undefined when it has none (headless, a GUI front door) or names no
 * TERM_PROGRAM. Walks at most eight processes up; injectable for tests.
 */
export function currentTerminal(
  env: Record<string, string | undefined> = process.env,
  startPid: number = process.pid,
  row: (pid: number) => PsRow = psRow,
): TerminalTarget | undefined {
  const program = env.TERM_PROGRAM?.trim();
  if (!program) return undefined;
  let pid = startPid;
  for (let hop = 0; hop < 8 && pid > 1; hop++) {
    const r = row(pid);
    if (!r) return undefined;
    const tty = ttyPath(r.tty);
    if (tty) return { tty, program };
    pid = r.ppid;
  }
  return undefined;
}

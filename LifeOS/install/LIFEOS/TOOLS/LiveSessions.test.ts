import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type LiveSession, registerSession, endSession, forgetOnEnd, isAlive, kittyLaunchArgs, readSessions,
} from './LiveSessions';

const entry = (over: Partial<LiveSession> = {}): LiveSession => ({
  sessionId: 'abcd1234-test', harness: 'claude', cwd: '/tmp', pid: 4242,
  startedAt: '2026-12-08T13:00:00.000Z', kitty: null, ...over,
});
const tmp = () => mkdtempSync(join(tmpdir(), 'live-sessions-'));
const claudePs = () => ({ ppid: 1, args: 'claude --resume x' });

describe('SessionEnd keeps what a reboot or closed terminal ended', () => {
  test('only a deliberate end forgets the session', () => {
    expect(forgetOnEnd('prompt_input_exit')).toBe(true);
    expect(forgetOnEnd('logout')).toBe(true);
    expect(forgetOnEnd('clear')).toBe(true);
    expect(forgetOnEnd('other')).toBe(false);
    expect(forgetOnEnd(undefined)).toBe(false);
  });

  test('reason "other" leaves the entry on disk, stamped', () => {
    const dir = tmp();
    registerSession(entry(), dir);
    expect(endSession('abcd1234-test', 'other', dir)).toBe('kept');
    const [e] = readSessions(dir);
    expect(e.sessionId).toBe('abcd1234-test');
    expect(e.endReason).toBe('other');
    expect(Number.isNaN(Date.parse(e.endedAt!))).toBe(false);
  });

  test('a typed exit removes the entry', () => {
    const dir = tmp();
    const path = registerSession(entry(), dir);
    expect(endSession('abcd1234-test', 'prompt_input_exit', dir)).toBe('forgotten');
    expect(existsSync(path)).toBe(false);
  });

  test('ending an unregistered session is a no-op', () => {
    expect(endSession('abcd1234-test', 'other', tmp())).toBe('absent');
  });
});

describe('isAlive across a reboot', () => {
  const boot = Date.parse('2026-12-08T13:19:00.000Z');
  test('a session started before boot is dead even when its pid now runs claude', () => {
    expect(isAlive(entry({ startedAt: '2026-12-08T13:00:00.000Z' }), () => true, claudePs, boot)).toBe(false);
  });
  test('a session started after boot with a live claude pid is alive', () => {
    expect(isAlive(entry({ startedAt: '2026-12-08T13:30:00.000Z' }), () => true, claudePs, boot)).toBe(true);
  });
});

describe('kittyLaunchArgs', () => {
  test('runs the resume through a login interactive shell so PATH is the user\'s', () => {
    const a = kittyLaunchArgs('unix:/tmp/k', entry({ cwd: '/Users/x/My Site' }), ['bun', '/a b/lifeos.ts', '-r', 'id1'], 'T', '/bin/zsh');
    expect(a.slice(0, 8)).toEqual(['kitten', '@', '--to', 'unix:/tmp/k', 'launch', '--type=tab', '--cwd=/Users/x/My Site', '--tab-title=T']);
    expect(a.slice(8)).toEqual(['/bin/zsh', '-lic', "exec bun '/a b/lifeos.ts' -r id1"]);
  });
});

import { describe, expect, test } from 'bun:test';
import { currentTerminal, ttyPath } from './terminal-target';

describe('ttyPath', () => {
  test('macOS and Linux tty names become device paths', () => {
    expect(ttyPath('ttys003')).toBe('/dev/ttys003');
    expect(ttyPath('pts/3')).toBe('/dev/pts/3');
  });
  test('no tty is null', () => {
    for (const n of ['??', '-', '', 'ttys003/../x', 'console']) expect(ttyPath(n)).toBeNull();
  });
});

describe('currentTerminal', () => {
  // A hook (pid 30) under a shell (20) under the Claude process (10), which owns the pane's tty.
  const tree: Record<number, { tty: string; ppid: number }> = {
    30: { tty: '??', ppid: 20 },
    20: { tty: '??', ppid: 10 },
    10: { tty: 'ttys003', ppid: 5 },
  };
  const row = (pid: number) => tree[pid] ?? null;

  test('walks up to the first process with a tty', () => {
    expect(currentTerminal({ TERM_PROGRAM: 'rex' }, 30, row)).toEqual({ tty: '/dev/ttys003', program: 'rex' });
  });
  test('no TERM_PROGRAM, no target', () => {
    expect(currentTerminal({}, 30, row)).toBeUndefined();
  });
  test('a process tree with no tty, no target', () => {
    expect(currentTerminal({ TERM_PROGRAM: 'iTerm.app' }, 30, (pid) => (pid === 30 ? { tty: '??', ppid: 1 } : null))).toBeUndefined();
  });
  test('the walk is bounded', () => {
    let calls = 0;
    currentTerminal({ TERM_PROGRAM: 'rex' }, 100, (pid) => { calls++; return { tty: '??', ppid: pid + 1 }; });
    expect(calls).toBeLessThanOrEqual(8);
  });
});

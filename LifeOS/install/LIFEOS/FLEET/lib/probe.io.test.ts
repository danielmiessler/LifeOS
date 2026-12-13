import { expect, test } from "bun:test";
import { deriveTrouble } from "./probe.ts";

const f = (pressure: Record<string, number>) => ({ pressure } as never);

// An idle io_uring wait (Ghostty's render thread) reads as IO pressure with no stuck thread and an idle disk.
test("IO pressure with no stuck thread and an idle disk is not trouble", () => {
  expect(deriveTrouble(f({ ioSome60: 88, ioStuck: 0, diskBusyPct: 0 }))).toBeNull();
});

test("IO pressure with a stuck thread is trouble (a hung disk moves little data)", () => {
  expect(deriveTrouble(f({ ioSome60: 88, ioStuck: 2, diskBusyPct: 0 }))?.kind).toBe("overloaded");
});

test("IO pressure with a busy disk is trouble", () => {
  expect(deriveTrouble(f({ ioSome60: 60, ioStuck: 0, diskBusyPct: 95 }))?.kind).toBe("overloaded");
});

test("a probe without the second signal keeps the pressure-only rule", () => {
  expect(deriveTrouble(f({ ioSome60: 60 }))?.kind).toBe("overloaded");
});

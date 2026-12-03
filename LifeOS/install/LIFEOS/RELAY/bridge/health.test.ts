import { expect, test } from "bun:test";
import { lastWasFailing, startHealthCheck, transition, type HealthEvent } from "./health.ts";

const ev = (hhmm: string, severity: string, source = "relay-health") => ({ ts: `2026-11-26T${hhmm}:00.000Z`, severity, source });

test("lastWasFailing reads only the newest relay-health event", () => {
  expect(lastWasFailing([])).toBe(false);
  expect(lastWasFailing([ev("13:15", "high")])).toBe(true);
  expect(lastWasFailing([ev("13:15", "high"), ev("14:49", "info")])).toBe(false);
  expect(lastWasFailing([ev("14:49", "high"), ev("13:15", "info")])).toBe(true);
  expect(lastWasFailing([ev("13:15", "info"), ev("14:49", "high", "relay")])).toBe(false);
});

test("the recovery event names the break it ends", () => {
  const broken = transition(false, ["the test text failed (timeout)"])!;
  const fixed = transition(true, [])!;
  expect(fixed.resolves).toBe(broken.title);
  expect(broken.resolves).toBeUndefined();
});

function harness(wasFailing?: () => Promise<boolean>) {
  const events: HealthEvent[] = [];
  const check = startHealthCheck({
    ask: async () => ({ text: "OK" }), bridges: () => 1,
    emit: async (e) => { events.push(e); }, log: () => {}, wasFailing,
  }, 1e9, 1e9);
  return { events, check };
}

test("a restart after a break sends the recovery event", async () => {
  const { events, check } = harness(async () => true);
  expect(await check.runOnce()).toEqual([]);
  expect(events.map((e) => e.title)).toEqual(["Texting is working again"]);
  expect(events[0]!.resolves).toBe("Texting is broken");
});

test("a restart with no open break sends nothing", async () => {
  const { events, check } = harness(async () => false);
  await check.runOnce();
  expect(events).toEqual([]);
});

test("an unreadable last state starts as not failing", async () => {
  const { events, check } = harness(async () => { throw new Error("no record"); });
  await check.runOnce();
  expect(events).toEqual([]);
});

test("readWasFailing finds an open break in the Vigil outbox", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { readWasFailing } = await import("./health.ts");
  const dir = mkdtempSync(join(tmpdir(), "relay-health-"));
  const prev = process.env.VIGIL_STATE_DIR;
  process.env.VIGIL_STATE_DIR = dir;
  try {
    const now = Date.now();
    const line = (msAgo: number, severity: string) => JSON.stringify({ source: "relay-health", severity, ts: new Date(now - msAgo).toISOString() });
    writeFileSync(join(dir, "outbox.jsonl"), [line(7_200_000, "info"), line(3_600_000, "high")].join("\n") + "\n");
    expect(await readWasFailing()).toBe(true);
    writeFileSync(join(dir, "outbox.jsonl"), [line(7_200_000, "high"), line(3_600_000, "info")].join("\n") + "\n");
    expect(await readWasFailing()).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.VIGIL_STATE_DIR; else process.env.VIGIL_STATE_DIR = prev;
  }
});

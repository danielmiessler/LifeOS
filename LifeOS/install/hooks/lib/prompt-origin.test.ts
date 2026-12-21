import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isPrincipalPrompt, nonPrincipalOrigin, originPath, principalRecord, promptSha, recordOrigin, UNKNOWN_ORIGIN } from "./prompt-origin";

let root: string;
const NOW = 1_800_000_000_000;
const SID = "sess-origin-0001";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "prompt-origin-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const rec = (kind: string, prompt: string, at = NOW) => recordOrigin({ session_id: SID, kind, prompt }, { root, now: at });
const input = (prompt: string, extra: Record<string, unknown> = {}) => ({ session_id: SID, prompt, ...extra });
const opts = (now = NOW + 1000) => ({ root, now });

// Every case: principalRecord is non-null exactly when nonPrincipalOrigin is null through the record path.
type Case = { name: string; setup: () => void; input: Record<string, unknown>; now?: number; record: boolean; principal: boolean };
const cases: Case[] = [
  { name: "fresh composer record", setup: () => rec("composer", "y"), input: input("y"), record: true, principal: true },
  { name: "fresh bridge record", setup: () => rec("bridge", "yes"), input: input("yes"), record: true, principal: true },
  { name: "record text is trimmed to match", setup: () => rec("composer", "y"), input: input("  y \n"), record: true, principal: true },
  { name: "schedule_wakeup record", setup: () => rec("schedule_wakeup", "y"), input: input("y"), record: false, principal: false },
  { name: "peer record", setup: () => rec("peer", "y"), input: input("y"), record: false, principal: false },
  { name: "task-notification record", setup: () => rec("task-notification", "y"), input: input("y"), record: false, principal: false },
  { name: "no origin file", setup: () => {}, input: input("y"), record: false, principal: false },
  { name: "record for other text", setup: () => rec("composer", "something else"), input: input("y"), record: false, principal: false },
  { name: "principal record older than 60 s", setup: () => rec("composer", "y"), input: input("y"), now: NOW + 61_000, record: false, principal: false },
  { name: "record expired (2 min)", setup: () => rec("composer", "y"), input: input("y"), now: NOW + 121_000, record: false, principal: false },
  { name: "record from the future", setup: () => rec("composer", "y"), input: input("y"), now: NOW - 5000, record: false, principal: false },
  { name: "newest record for the text decides (delivery after typing)", setup: () => { rec("composer", "y", NOW); rec("peer", "y", NOW + 500); }, input: input("y"), record: false, principal: false },
  { name: "corrupt record file", setup: () => { const p = originPath(SID, root); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, "{not json"); }, input: input("y"), record: false, principal: false },
  { name: "empty prompt", setup: () => rec("composer", "y"), input: input("   "), record: false, principal: false },
  { name: "no session id", setup: () => rec("composer", "y"), input: { prompt: "y" }, record: false, principal: false },
  { name: "machine envelope text", setup: () => rec("composer", "<task-notification>x"), input: input("<task-notification>x"), record: false, principal: false },
  { name: "cross-session-message text", setup: () => rec("composer", "<cross-session-message from=a>y"), input: input("<cross-session-message from=a>y"), record: false, principal: false },
  { name: "machine source wins over a principal record", setup: () => rec("composer", "y"), input: input("y", { source: "schedule_wakeup" }), record: false, principal: false },
  // A principal `source` makes it the principal but is not record evidence.
  { name: "principal source, no record", setup: () => {}, input: input("y", { source: "user" }), record: false, principal: true },
];

test.each(cases)("$name", (c) => {
  c.setup();
  const o = { root, now: c.now ?? NOW + 1000 };
  expect(isPrincipalPrompt(c.input, o)).toBe(c.principal);
  const r = principalRecord(c.input, o);
  expect(r !== null).toBe(c.record);
  if (r) {
    expect(r.sha).toBe(promptSha(String(c.input.prompt)));
    expect(["composer", "bridge"]).toContain(r.kind);
    // the invariant the mint hook relies on: a record is returned only when the origin check passes
    expect(nonPrincipalOrigin(c.input, o)).toBeNull();
  }
  if (!c.principal) expect(r).toBeNull();
  if (c.record) expect(c.principal).toBe(true);
});

test("the record returned carries the timestamp the mint hook compares", () => {
  rec("composer", "y", NOW);
  expect(principalRecord(input("y"), opts())?.ts).toBe(NOW);
});

test("an unknown origin is never a record", () => {
  expect(nonPrincipalOrigin(input("y"), opts())).toBe(UNKNOWN_ORIGIN);
  expect(principalRecord(input("y"), opts())).toBeNull();
});

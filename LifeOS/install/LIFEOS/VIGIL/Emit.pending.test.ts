import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPendingWith } from "./Emit";

// `vigil status` counted an event as unsent unless sent.json held its id, while forward() also skips an event whose
// dedup_key was already sent. Both now use one rule.
const events = [
  { id: "a", dedup_key: "k1" }, // sent by id
  { id: "b", dedup_key: "k1" }, // a repeat of a sent key: never posted again
  { id: "c", dedup_key: "k2" }, // still pending
];

test("an event is pending unless its id or its dedup_key was sent", () => {
  const pending = isPendingWith([{ id: "a", dedup_key: "k1" }]);
  expect(events.filter(pending).map((e) => e.id)).toEqual(["c"]);
});

test("legacy string entries in sent.json still mark an id as sent", () => {
  const pending = isPendingWith(["a"]);
  expect(events.filter(pending).map((e) => e.id)).toEqual(["b", "c"]);
});

test("vigil status reports the same unsent count forward() would send", () => {
  const dir = mkdtempSync(join(tmpdir(), "vigil-status-"));
  writeFileSync(join(dir, "outbox.jsonl"), events.map((e) => JSON.stringify({ ...e, source: "services", ts: "2026-12-01T00:00:00.000Z", severity: "high" })).join("\n") + "\n");
  writeFileSync(join(dir, "sent.json"), JSON.stringify([{ id: "a", dedup_key: "k1" }]));
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "Vigil.ts"), "status"], { env: { ...process.env, VIGIL_STATE_DIR: dir } });
  expect(r.exitCode).toBe(0);
  const out = JSON.parse(r.stdout.toString());
  expect(out.outbox).toBe(3);
  expect(out.unsent).toBe(1);
});

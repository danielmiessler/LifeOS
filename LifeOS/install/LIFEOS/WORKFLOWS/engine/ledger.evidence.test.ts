import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceIndexPath, ledgerEvidence } from "./ledger.ts";

const row = (workflow: string, finished: string, status = "succeeded") =>
  JSON.stringify({ workflow, finished_at: finished, status, steps: [] }) + "\n";

test("an appended ledger is read incrementally", () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "wf-ledger-")), "ledger.jsonl");
  writeFileSync(ledger, row("alpha", "2026-11-01T00:00:00Z") + row("alpha", "2026-11-02T00:00:00Z"));
  expect(ledgerEvidence(ledger).by.get("alpha")?.runs).toBe(2);
  expect(existsSync(evidenceIndexPath(ledger))).toBe(true);
  writeFileSync(ledger, row("alpha", "2026-11-03T00:00:00Z", "failed"), { flag: "a" });
  const after = ledgerEvidence(ledger).by.get("alpha");
  expect(after?.runs).toBe(3);
  expect(after?.last_status).toBe("failed");
});

test("a ledger rewritten under the index (same size or larger) is rescanned whole", () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "wf-ledger-")), "ledger.jsonl");
  const original = row("alpha", "2026-11-01T00:00:00Z") + row("alpha", "2026-11-02T00:00:00Z") + row("alpha", "2026-11-03T00:00:00Z");
  writeFileSync(ledger, original);
  expect(ledgerEvidence(ledger).by.get("alpha")?.runs).toBe(3);
  // A repair drops a damaged middle line, then new runs are appended: the file ends up larger than the old offset,
  // but the bytes the index ended on are gone.
  const repaired = row("alpha", "2026-11-01T00:00:00Z") + row("alpha", "2026-11-03T00:00:00Z")
    + row("beta", "2026-11-04T00:00:00Z") + row("beta", "2026-11-05T00:00:00Z");
  expect(repaired.length).toBeGreaterThan(original.length);
  writeFileSync(ledger, repaired);
  const { by, malformed } = ledgerEvidence(ledger);
  expect(by.get("alpha")?.runs).toBe(2);
  expect(by.get("beta")?.runs).toBe(2);
  expect(malformed).toBe(0);
});

test("an index written before the fingerprint existed is rebuilt once", () => {
  const ledger = join(mkdtempSync(join(tmpdir(), "wf-ledger-")), "ledger.jsonl");
  const body = row("alpha", "2026-11-01T00:00:00Z");
  writeFileSync(ledger, body);
  writeFileSync(evidenceIndexPath(ledger), JSON.stringify({ version: 1, bytes: body.length, malformed: 0, by: { alpha: { runs: 99, last_finished_at: "x", last_status: "failed" } } }));
  expect(ledgerEvidence(ledger).by.get("alpha")?.runs).toBe(1);
});

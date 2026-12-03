import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionReviewState } from "../MemoryReviewFire.hook";

// A config root with a stub reviewer that exits at once, so a real start can be told from a failed one.
const root = mkdtempSync(join(tmpdir(), "memory-review-fire-"));
mkdirSync(join(root, "LIFEOS", "TOOLS"), { recursive: true });
writeFileSync(join(root, "LIFEOS", "TOOLS", "MemoryReviewer.ts"), "process.exit(0);\n");
const priorRoot = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = root;
const { planReviewWindow, reviewerRuntime, spawnReviewer, undoWindow } = await import("../MemoryReviewFire.hook");
afterAll(() => {
  if (priorRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = priorRoot;
  rmSync(root, { recursive: true, force: true });
});

test("the reviewer starts on the bun running the hook, not a PATH lookup", () => {
  expect(reviewerRuntime()).toBe(process.execPath);
  const r = spawnReviewer(3, null);
  expect(r.spawned).toBe(true);
  expect(r.reason).toMatch(/^pid=\d+$/);
});

test("a start that fails is reported as not spawned and does not crash the hook", async () => {
  const r = spawnReviewer(3, null, join(root, "no-such-runtime"));
  expect(r).toEqual({ spawned: false, reason: "spawn-failed: no pid" });
  await Bun.sleep(50); // the async "error" event has fired by now; an unhandled one would fail this test
});

test("a failed start gives the window back for the next fire", () => {
  const session: SessionReviewState = { turn_count_since_last_review: 7, last_review_at: null, last_message_at: null, last_turns_sent: 0, compensated_run_id: null, schema_version: 1 };
  const { turns } = planReviewWindow(session, null, 5);
  expect(turns).toBe(7);
  expect(session.turn_count_since_last_review).toBe(0);
  undoWindow(session, turns);
  expect(session.turn_count_since_last_review).toBe(7);
  expect(session.last_turns_sent).toBe(0);
});

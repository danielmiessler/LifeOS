import { expect, test } from "bun:test";
import { validateEvent } from "../../REPLAY/lib/refuse";
import { sweepEvent, type SweepReport } from "./Worktrees";

const report = (heldPath: string): SweepReport => ({
  removed: [],
  forgotten: [],
  kept: [],
  held: [{ path: heldPath, run: "run-1", repo: "/tmp/benign-repo", changes: ["M file"] }],
  failed: [],
  unleased: [],
  pruned: 0,
  repos: 1,
  dryRun: true,
});

test("a benign long worktree name falls back to a counts-only summary", () => {
  const event = sweepEvent(report(`/tmp/benign-repo-${"a".repeat(48)}`));
  expect(() => validateEvent(event)).not.toThrow();
  expect(event.summary).not.toContain("Held:");
  expect(event.summary).toContain("across 1 repos.");
});

test("ordinary names keep the details", () => {
  const event = sweepEvent(report("/tmp/benign-repo/worktree-one"));
  expect(() => validateEvent(event)).not.toThrow();
  expect(event.summary).toContain("Held: benign-repo/worktree-one (1).");
});

test("credential-shaped text is still refused", () => {
  const event = sweepEvent(report("/tmp/benign-repo/worktree-one"));
  const token = ["sk", "1234567890abcdef1234567890"].join("-");
  expect(() => validateEvent({ ...event, summary: `token ${token}` })).toThrow(
    "Credential-shaped string refused"
  );
});

test("a credential-shaped worktree name is not copied into the event", () => {
  const token = ["sk", "1234567890abcdef1234567890"].join("-");
  const event = sweepEvent(report(`/tmp/benign-repo/${token}`));
  expect(() => validateEvent(event)).not.toThrow();
  expect(JSON.stringify(event)).not.toContain(token);
});
/**
 * Unit test for issue 3582: a per-workflow pause must stop jobs already
 * waiting in the dispatcher queue, like the global pause does.
 * Run: bun test LifeOS/install/LIFEOS/WORKFLOWS/engine/dispatcher.test.ts
 */
import { test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drain } from "./dispatcher.ts";
import { readQueue, writeQueue, type Job } from "./queue.ts";
import type { DispatchDeps, Loaded } from "./dispatcher.ts";

function makeDeps(dir: string, spawned: string[]): DispatchDeps {
  const stateDir = join(dir, "state");
  return {
    ledger: join(dir, "ledger"),
    defsDir: join(dir, "defs"),
    stateDir,
    now: () => new Date("2026-12-21T16:00:00Z"),
    cli: "lifeos",
    bun: "bun",
    env: {},
    spawn: async (argv) => {
      spawned.push(argv.join(" "));
      return { code: 0, stdout: "", stderr: "" };
    },
    inflight: new Set(),
  };
}

function pausedDef(enabled: boolean) {
  return {
    version: 2 as const,
    name: "paused-flow",
    runs_on: "local" as const,
    domains: ["ops"],
    data_class: "internal" as const,
    triggers: [],
    max_concurrent_runs: 1,
    queue_size: 10,
    ...(enabled ? {} : { enabled: false }),
    alert: "normal" as const,
  };
}

function queuedJob(): Job {
  return {
    id: "job-1",
    workflow: "paused-flow",
    occurrence_key: "2026-12-21T15:50Z",
    trigger: { type: "schedule", schedule: "*/15 * * * *" },
    enqueued_at: "2026-12-21T15:50:00Z",
    state: "waiting",
  };
}

test("drain leaves the queued job of a paused workflow queued", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lo-3582-"));
  const spawned: string[] = [];
  const deps = makeDeps(dir, spawned);
  const defs = new Map<string, Loaded>([
    ["paused-flow", { def: pausedDef(false), path: join(dir, "paused-flow.workflow.yaml"), hash: "abc" }],
  ]);
  writeQueue(deps.stateDir, [queuedJob()]);

  const started = await drain(deps, defs);
  const queue = readQueue(deps.stateDir);

  expect(started).toBe(0);
  expect(spawned).toHaveLength(0);
  expect(queue).toHaveLength(1);
  expect(queue[0].state).toBe("waiting");
});

test("drain starts the queued job once the workflow is re-enabled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lo-3582-"));
  const spawned: string[] = [];
  const deps = makeDeps(dir, spawned);
  const defs = new Map<string, Loaded>([
    ["paused-flow", { def: pausedDef(true), path: join(dir, "paused-flow.workflow.yaml"), hash: "abc" }],
  ]);
  writeQueue(deps.stateDir, [queuedJob()]);

  const started = await drain(deps, defs);
  const queue = readQueue(deps.stateDir);

  expect(started).toBe(1);
  expect(queue).toHaveLength(0);
});

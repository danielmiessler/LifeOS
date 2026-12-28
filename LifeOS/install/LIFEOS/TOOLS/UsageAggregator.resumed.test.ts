import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "usage-resumed-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const claude = join(dir, ".claude");
const project = join(claude, "projects", "p");
const daily = join(claude, "LIFEOS", "MEMORY", "OBSERVABILITY", "usage-daily.jsonl");
mkdirSync(project, { recursive: true });

const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const row = (sessionId: string, requestId: string, out: number, day = "02") => JSON.stringify({
  type: "assistant", sessionId, requestId, timestamp: `2026-01-${day}T12:00:00Z`,
  message: { model: "claude-opus-5-6", content: [], usage: Object.fromEntries([["output_tokens", out]]) },
}) + "\n";
const run = async (script: string) => {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, script)], {
    env: { PATH: process.env.PATH!, HOME: dir, CLAUDE_CONFIG_DIR: claude, LIFEOS_TIMEZONE: "UTC" }, stdout: "pipe", stderr: "pipe",
  });
  const err = await new Response(proc.stderr).text();
  expect([await proc.exited, err]).toEqual([0, ""]);
};
const total = async () => {
  await run("../PULSE/Performance/cost-aggregator.ts");
  await run("UsageAggregator.ts");
  const days = readFileSync(daily, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return days.map((d) => [d.date, d.messages, d.outputTokens]);
};

test("a subagent of a resumed session counts once, and an unrelated session keeps its recorded cost", async () => {
  const C = "44444444-4444-4444-8444-444444444444";
  mkdirSync(join(project, A, "subagents"), { recursive: true });
  writeFileSync(join(project, A, "subagents", "agent-1.jsonl"), row(A, "s", 30));
  writeFileSync(join(project, `${A}.jsonl`), row(A, "a", 100));
  writeFileSync(join(project, `${B}.jsonl`), row(B, "a", 100));
  writeFileSync(join(project, `${C}.jsonl`), row(C, "e", 5, "05"));
  expect(await total()).toEqual([["2026-01-02", 2, 130], ["2026-01-05", 1, 5]]);
  const ledger = join(claude, "LIFEOS", "MEMORY", "OBSERVABILITY", "session-costs.jsonl");
  writeFileSync(ledger, readFileSync(ledger, "utf8").split("\n").map((l) => l.includes(C) ? JSON.stringify({ ...JSON.parse(l), costTotal: 9 }) : l).join("\n"));
  await run("UsageAggregator.ts");
  expect(JSON.parse(readFileSync(daily, "utf8").trim().split("\n").at(-1)!).costUsd).toBe(9);
  rmSync(project, { recursive: true });
  rmSync(ledger);
  mkdirSync(project, { recursive: true });
});

test("a resumed session's copied replies count once, and a pruned session keeps its row", async () => {
  writeFileSync(join(project, `${A}.jsonl`), row(A, "a", 100) + row(A, "b", 900));
  writeFileSync(join(project, `${B}.jsonl`), row(B, "a", 100) + row(B, "b", 900) + row(B, "c", 7, "03"));
  expect(await total()).toEqual([["2026-01-02", 2, 1000], ["2026-01-03", 1, 7]]);
  writeFileSync(join(project, "33333333-3333-4333-8333-333333333333.jsonl"), row("33333333-3333-4333-8333-333333333333", "d", 40, "04"));
  expect((await total()).at(-1)).toEqual(["2026-01-04", 1, 40]);
  rmSync(join(project, "33333333-3333-4333-8333-333333333333.jsonl"));
  expect((await total()).at(-1)).toEqual(["2026-01-04", 1, 40]);
});

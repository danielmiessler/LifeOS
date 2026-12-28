import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eachLine } from "./UsageAggregator";

const dir = mkdtempSync(join(tmpdir(), "usage-aggregator-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const M = 1 << 20; // eachLine's chunk size
const cases: Record<string, string> = {
  empty: "", onlyNewline: "\n", noTrailingNewline: "a\nb", trailingNewline: "a\nb\n", blankRuns: "\n\na\n\n", crlf: "a\r\nb\r\n",
  newlineEndsChunk: "x".repeat(M - 1) + "\nyz", newlineStartsChunk: "x".repeat(M) + "\nyz\n",
  longMultibyte: "é€😀".repeat(400_000) + '"usage"\nshort\n',
  needleAcrossChunks: "x".repeat(M - 3) + '"usage"' + "y".repeat(2 * M) + "\nno\n",
};

test.each(Object.entries(cases))("eachLine matches split: %s", (name, body) => {
  const f = join(dir, `${name}.jsonl`);
  writeFileSync(f, body);
  const want = body.split("\n");
  if (want.at(-1) === "") want.pop();
  for (const needle of [undefined, '"usage"']) {
    const got: string[] = [];
    eachLine(f, (l) => got.push(l), needle);
    expect(got).toEqual(needle ? want.filter((l) => l.includes(needle)) : want);
  }
});

test("a run counts each request once, across files, at its largest output", async () => {
  const claude = join(dir, "home", ".claude");
  const session = "11111111-1111-4111-8111-111111111111";
  const project = join(claude, "projects", "p");
  mkdirSync(join(project, session, "subagents"), { recursive: true });
  const row = (requestId: string | undefined, out: number, sessionId = session) => JSON.stringify({
    type: "assistant", sessionId, requestId, timestamp: "2026-01-02T12:00:00Z",
    message: { model: "claude-test", content: [{ type: "text", text: "x".repeat(1000) }], usage: Object.fromEntries([["output_tokens", out]]) },
  });
  writeFileSync(join(project, `${session}.jsonl`), [row("a", 5), row("a", 50), "{torn \"usage\"", row(undefined, 3)].join("\n"));
  writeFileSync(join(project, "22222222-2222-4222-8222-222222222222.jsonl"), row("a", 50, "22222222-2222-4222-8222-222222222222") + "\n" + row("b", 7) + "\n");
  writeFileSync(join(project, session, "subagents", "agent-1.jsonl"), row("c", 11) + "\n");
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "UsageAggregator.ts")], {
    env: { PATH: process.env.PATH!, HOME: join(dir, "home"), CLAUDE_CONFIG_DIR: claude, TZ: "UTC", LIFEOS_TIMEZONE: "UTC" }, stdout: "pipe", stderr: "pipe",
  });
  const err = await new Response(proc.stderr).text();
  expect([await proc.exited, err]).toEqual([0, ""]);
  const days = readFileSync(join(claude, "LIFEOS", "MEMORY", "OBSERVABILITY", "usage-daily.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(days.map((d) => [d.date, d.messages, d.outputTokens])).toEqual([["2026-01-02", 4, 71]]);
});

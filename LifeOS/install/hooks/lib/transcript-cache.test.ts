// The shared transcript reads change speed only, never what a reader sees.
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcriptBytes, transcriptLines, wholeText } from "./transcript-cache";
import { transcriptSettled, type HookInput } from "./hook-io";
import { openingLine, parseTurnEvents, transcriptToolCalls } from "./transcript-evidence";
import { parseTranscript } from "../../LIFEOS/TOOLS/TranscriptParser";

const dir = mkdtempSync(join(tmpdir(), "transcript-cache-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const file = (lines: (object | string)[]) => {
  const path = join(dir, `${n++}.jsonl`);
  writeFileSync(path, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  return path;
};
const user = (text: string, turn: number) => ({ type: "user", turnOrigin: "human", turnPosition: { promptIndex: turn, turnIndex: turn }, message: { role: "user", content: text } });
const said = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const call = (id: string, name = "Bash") => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name, input: { command: "ls" } }] } });
const result = (id: string) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

describe("transcript-cache", () => {
  test("an unchanged file is read once, a file that grew is read again", () => {
    const path = file([user("a", 1)]);
    const first = transcriptBytes(path);
    expect(transcriptBytes(path)).toBe(first);
    appendFileSync(path, JSON.stringify(said("b")) + "\n");
    expect(wholeText(transcriptBytes(path))).toContain('"b"');
  });
  test("a file rewritten at the same size is read again", () => {
    const path = file([said("one")]);
    transcriptBytes(path);
    rmSync(path);
    writeFileSync(path, JSON.stringify(said("two")) + "\n");
    expect(wholeText(transcriptBytes(path))).toContain('"two"');
  });
  test("a damaged line is null, a blank line undefined, and line indexes hold", () => {
    const lines = transcriptLines('{"a":1}\n\n{broken\n[1]\nnull\n{"b":2}\n');
    expect(lines).toEqual([{ a: 1 }, undefined, null, null, null, { b: 2 }]);
  });
  test("the same text is parsed once, with or without its final newline", () => {
    expect(transcriptLines('{"a":1}\n')).toBe(transcriptLines('{"a":1}'));
  });
});

describe("readers of one transcript", () => {
  test("a default read before a strict one does not hide a damaged line", () => {
    const path = file([user("go", 1), call("toolu_1"), "{torn"]);
    expect(parseTurnEvents(path).length).toBe(1);
    expect(() => parseTurnEvents(path, { strict: true })).toThrow();
    expect(transcriptToolCalls(path, "run").ok).toBe(false);
    expect(transcriptToolCalls(path, "run", { lenient: true })).toMatchObject({ ok: true, malformed: 1 });
  });
  test("a transcript longer than the 8 MiB tail finds its opener, its calls and its last message", () => {
    const pad = Array.from({ length: 9 }, (_, i) => said(`${i}`.repeat(1 << 20)));
    const path = file([user("old", 1), call("toolu_old"), result("toolu_old"), user("new", 2), call("toolu_a"), result("toolu_a"), ...pad, call("toolu_b"), result("toolu_b"), said("last")]);
    const run = transcriptToolCalls(path, "run");
    expect(run.ok && run.calls.map((c) => c.id)).toEqual(["toolu_a", "toolu_b"]);
    expect(parseTurnEvents(path, { strict: true }).length).toBe(2);
    expect(parseTranscript(path).lastMessage).toBe("last");
  });
  test("the last message skips entries without text; the state comes from the last entry with content", () => {
    const ask = file([user("one", 1), said("Which one?"), call("toolu_q", "AskUserQuestion")]);
    expect(parseTranscript(ask)).toMatchObject({ lastMessage: "Which one?", responseState: "awaitingInput" });
    const answered = file([user("one", 1), call("toolu_q", "AskUserQuestion"), result("toolu_q"), said("Done."), "{torn"]);
    expect(parseTranscript(answered)).toMatchObject({ lastMessage: "Done.", responseState: "completed" });
  });
  test("openingLine answers for the lines it is given", () => {
    const lines = [user("one", 1), said("x"), user("two", 2), said("y")].map((l) => JSON.stringify(l));
    expect(openingLine(lines, "run")).toBe(2);
    expect(openingLine(lines.slice(0, 2), "run")).toBe(0);
  });
});

test("one Stop input waits once, however many readers ask", () => {
  const input = { session_id: "s", transcript_path: "", hook_event_name: "Stop" } as HookInput;
  expect(transcriptSettled(input)).toBe(transcriptSettled(input));
  expect(transcriptSettled({ ...input })).not.toBe(transcriptSettled(input));
});

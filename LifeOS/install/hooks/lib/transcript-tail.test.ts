/** The bounded transcript readers, and the Stop-path readers built on them, on transcripts longer than their tail window. */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTranscript } from "../../LIFEOS/TOOLS/TranscriptParser";
import { scanDeploys } from "../DeployRegistrationGate.hook";
import { currentRun, parseTurnEvents, transcriptToolCalls } from "./transcript-evidence";
import {
  countNewlinesBefore, forEachTranscriptLine, forEachTranscriptLineBackward, readTranscriptFrom, readTranscriptTail,
  readTranscriptTailView, TRANSCRIPT_TAIL_BYTES,
} from "./transcript-tail";

const dir = mkdtempSync(join(tmpdir(), "transcript-tail-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const p = (name: string) => join(dir, name);
const write = (name: string, text: string) => { writeFileSync(p(name), text); return p(name); };

describe("forEachTranscriptLine (forward)", () => {
  test("visits every line oldest-first with indexes, empty lines included, no trailing newline", () => {
    const f = write("small.jsonl", "a\nb\n\nc");
    const got: [string, number][] = [];
    forEachTranscriptLine(f, (line, index) => { got.push([line, index]); });
    expect(got).toEqual([["a", 0], ["b", 1], ["", 2], ["c", 3]]);
  });

  test("multi-chunk files round-trip exactly, including UTF-8 split across the 1 MiB chunk boundary", () => {
    // 3000 lines × ~600 B of multibyte text ≈ 1.8 MB: at least one read boundary lands mid-line,
    // and multibyte characters land on both sides of it.
    const lines = Array.from({ length: 3000 }, (_, i) => `{"i":${i},"t":"漢字テスト🎉 número ${i} ${"数据".repeat(20)}"}`);
    const f = write("multi.jsonl", lines.join("\n") + "\n");
    const got: string[] = [];
    forEachTranscriptLine(f, (line) => { got.push(line); });
    expect(got).toEqual(lines);
  });

  test("visit returning false stops the scan early", () => {
    const f = write("stop.jsonl", "1\n2\n3\n4\n5\n");
    const got: string[] = [];
    forEachTranscriptLine(f, (line) => { got.push(line); return got.length < 3; });
    expect(got).toEqual(["1", "2", "3"]);
  });

  test("`from` starts at that exact line; `to` stops before the first line starting at or after it, visiting a crossing line whole", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `{"i":${i}}`);
    const f = write("window.jsonl", lines.join("\n") + "\n");
    // A recorded line start, from the backward scanner.
    const offsets: number[] = [];
    forEachTranscriptLineBackward(f, (_line, offset) => { offsets.unshift(offset); });
    expect(offsets.length).toBe(500);
    // from: stream opens at line 100 exactly.
    const fromGot: number[] = [];
    forEachTranscriptLine(f, (line) => { fromGot.push(JSON.parse(line).i); }, { from: offsets[100]! });
    expect(fromGot[0]).toBe(100);
    expect(fromGot.length).toBe(400);
    // to: a byte 5 inside line 100 — line 100 starts before it, so it is visited whole; 101+ are not.
    const toGot: string[] = [];
    forEachTranscriptLine(f, (line) => { toGot.push(line); }, { to: offsets[100]! + 5 });
    expect(toGot.length).toBe(101);
    expect(toGot.at(-1)).toBe(lines[100]);
    // to exactly at a line start: that line and everything after is skipped.
    const toExact: string[] = [];
    forEachTranscriptLine(f, (line) => { toExact.push(line); }, { to: offsets[100]! });
    expect(toExact.length).toBe(100);
    expect(toExact.at(-1)).toBe(lines[99]);
  });

  test("a missing file and a throwing visitor report a short read; an early stop does not", () => {
    const got: string[] = [];
    expect(forEachTranscriptLine(p("nope.jsonl"), (line) => { got.push(line); })).toBe(false);
    expect(got).toEqual([]);
    const f = write("report.jsonl", "a\nb\n");
    expect(forEachTranscriptLine(f, () => { throw new Error("x"); })).toBe(false);
    expect(forEachTranscriptLine(f, () => false)).toBe(true);
    expect(forEachTranscriptLine(write("none.jsonl", ""), () => {})).toBe(true);
  });
});

describe("forEachTranscriptLineBackward", () => {
  test("visits newest-first with exact byte offsets; empty lines are skipped", () => {
    const f = write("bwd.jsonl", "l0\n\nl2\nl3"); // no trailing newline
    const got: [string, number][] = [];
    forEachTranscriptLineBackward(f, (line, offset) => { got.push([line, offset]); });
    expect(got).toEqual([["l3", 7], ["l2", 4], ["l0", 0]]);
  });

  test("every offset is the line's exact start (round-trip read) and its whole-file line number", () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `{"k":${i},"pad":"${"q".repeat(700)}"}`);
    const f = write("bwd-exact.jsonl", lines.join("\n") + "\n");
    let ok = true;
    forEachTranscriptLineBackward(f, (line, offset) => {
      const k = JSON.parse(line).k;
      if (line !== lines[k]) { ok = false; }
      if (countNewlinesBefore(f, offset) !== k) { ok = false; }
      if (readFileSync(f).subarray(offset, offset + line.length).toString("utf8") !== line) { ok = false; }
    });
    expect(ok).toBe(true);
  });

  test("a line larger than a chunk is delivered whole", () => {
    const big = "z".repeat(2_500_000);
    const f = write("bwd-big.jsonl", `{"i":0}\n{"i":1,"pad":"${big}"}\n{"i":2}\n`);
    const got: number[] = [];
    forEachTranscriptLineBackward(f, (line) => { got.push(JSON.parse(line).i); });
    expect(got).toEqual([2, 1, 0]);
  });
});

describe("tail views and byte helpers", () => {
  test("readTranscriptTailView: the last maxBytes verbatim, with cut and size; null when missing", () => {
    const text = "0123456789".repeat(1000); // 10 KB
    const f = write("view.jsonl", text);
    const v = readTranscriptTailView(f, 4000)!;
    expect(v.cut).toBe(true);
    expect(v.size).toBe(text.length);
    expect(v.text).toBe(text.slice(-4000));
    expect(readTranscriptTailView(f, 20000)!.cut).toBe(false);
    expect(readTranscriptTailView(f, 20000)!.text).toBe(text);
    expect(readTranscriptTailView(p("missing.jsonl"))).toBeNull();
  });

  test("readTranscriptFrom and countNewlinesBefore are exact", () => {
    const f = write("bytes.jsonl", "aa\nbbb\ncc\n\ndd\n");
    expect(readTranscriptFrom(f, 3)?.toString("utf8")).toBe("bbb\ncc\n\ndd\n");
    expect(readTranscriptFrom(f, 999)?.length).toBe(0);
    expect(readTranscriptFrom(p("missing.jsonl"))).toBeNull();
    expect(countNewlinesBefore(f, 0)).toBe(0);
    expect(countNewlinesBefore(f, 3)).toBe(1); // line 1 starts at 3
    expect(countNewlinesBefore(f, 8)).toBe(2); // two newlines (after aa, after bbb) precede byte 8
    expect(countNewlinesBefore(f, 999)).toBe(5);
  });

  test("readTranscriptTail keeps its documented shape: non-empty lines, partial first line dropped when cut", () => {
    const small = write("rtt.jsonl", "a\nb\nc\n");
    expect(readTranscriptTail(small)).toEqual(["a", "b", "c"]);
    const lines = Array.from({ length: 6000 }, (_, i) => `{"i":${i},"pad":"${"w".repeat(900)}"}`);
    const big = write("rtt-big.jsonl", lines.join("\n") + "\n"); // ~5.4 MB
    const got = readTranscriptTail(big);
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((l) => l.trim().length > 0)).toBe(true);
    const first = JSON.parse(got[0]!);
    expect(got.at(-1)).toBe(lines.at(-1));
    // The window is the default cap and every returned line is whole.
    expect(readTranscriptTailView(big, TRANSCRIPT_TAIL_BYTES)!.cut).toBe(true);
    expect(got[0]).toBe(lines[first.i]);
  });
});

describe("a run that opens before the 8 MiB tail", () => {
  const J = (o: object) => JSON.stringify({ sessionId: "s", ...o }) + "\n";
  const prompt = (text: string, i: number) => J({ type: "user", uuid: `u${i}`, turnOrigin: "human", turnPosition: { promptIndex: i, turnIndex: i }, message: { role: "user", content: text } });
  const call = (id: string, command: string) => J({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
  const result = (id: string, content: string) => J({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
  const say = (text: string) => J({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  const deploy = "Deployed site triggers (1.02 sec)\n  site.google.com (custom domain)\n";
  const big = Array.from({ length: 10 }, (_, i) => call(`b${i}`, "ls") + result(`b${i}`, "x".repeat(1 << 20))).join("");
  const text = prompt("old", 0) + call("d0", "wrangler deploy") + result("d0", deploy) + prompt("new", 1) + say("first") + big + say("last");
  const f = () => write("long.jsonl", text);

  test("the run is found and read from its opener", () => {
    expect(currentRun(f())).toMatchObject({ uuid: "u1", line: 3, offset: text.indexOf(prompt("new", 1)) });
    expect(parseTurnEvents(f(), { strict: true }).length).toBe(10);
    expect(parseTranscript(f())).toMatchObject({ lastMessage: "last", currentResponseText: "first\nlast" });
  });

  test("a session read keeps every call, and only the result text asked for", () => {
    const all = transcriptToolCalls(f(), "session"), trimmed = transcriptToolCalls(f(), "session", { keepResult: (_c, t) => t.slice(0, 8) });
    if (!all.ok || !trimmed.ok) throw new Error("unreadable");
    expect(all.calls.length).toBe(11);
    expect(trimmed.calls).toEqual(all.calls.map((c) => ({ ...c, resultText: c.resultText.slice(0, 8) })));
  });

  test("a deploy from an earlier turn is still seen", () => {
    expect(scanDeploys(text, "s")).toMatchObject({ custom: ["site.google.com"], unreadable: 0 });
  });
});

import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseTurnEvents, testPassedAfterEdit } from "../lib/transcript-evidence";

// A tested turn was blocked because an api-request-blob line repeated the Edit call after the test run.
test("api-request-blob copies of earlier tool calls are not new edits", () => {
  const edit = { type: "tool_use", id: "toolu_edit", name: "Edit", input: { file_path: "/home/user/src/LifeOS/LIFEOS/TOOLS/RepoSync.ts" } };
  const run = { type: "tool_use", id: "toolu_test", name: "Bash", input: { command: "bun test hooks/tests/" } };
  const lines = [
    { type: "user", message: { role: "user", content: "fix it" } },
    { type: "assistant", message: { role: "assistant", content: [edit] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_edit", content: "updated" }] } },
    { type: "assistant", message: { role: "assistant", content: [run] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_test", content: " 11 pass\n 0 fail" }] } },
    { type: "api-request-blob", message: { role: "assistant", content: [edit, run] } },
  ];
  const dir = mkdtempSync(join(tmpdir(), "blob-"));
  const p = join(dir, "t.jsonl");
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  expect(testPassedAfterEdit(parseTurnEvents(p))).toBe(true);
});

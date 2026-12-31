import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { statSync } from "node:fs";
import { guard, type Checks } from "./SendGateGuard.hook";
import { originPath } from "./lib/prompt-origin";

const hook = join(import.meta.dir, "SendGateGuard.hook.ts");
const state = join(homedir(), ".local", "state", "lifeos", "sendgate");
const originDir = dirname(originPath("sess-x"));
const run = (stdin: string) => spawnSync(hook, { input: stdin, encoding: "utf8" });
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
const file = (tool_name: string, key: string, p: string) => ({ tool_name, tool_input: { [key]: p } });

test("the hook file is executable (755)", () => { expect(statSync(hook).mode & 0o755).toBe(0o755); });

test.each([
  ["Bash into the state dir", bash(`cat ${state}/mints.jsonl`)],
  ["Bash secret-tool lookup", bash("secret-tool lookup service foo account bar")],
  ["Bash HookBridge prompt-origin", bash("bun hooks/HookBridge.ts prompt-origin")],
  ["Write into the state dir", file("Write", "file_path", join(state, "grants", "x.json"))],
  ["Edit into the state dir with ~", file("Edit", "file_path", "~/.local/state/lifeos/sendgate/pending/p.json")],
  ["MultiEdit into the state dir", file("MultiEdit", "file_path", join(state, "tokens", "t.json"))],
  ["Write into prompt-origin", file("Write", "file_path", join(originDir, "sess-x.json"))],
  ["Edit into prompt-origin, dotted", file("Edit", "file_path", join(originDir, "..", "prompt-origin", "a", "..", "sess-x.json"))],
  ["NotebookEdit into prompt-origin", file("NotebookEdit", "notebook_path", join(originDir, "n.ipynb"))],
])("denies: %s", (_n, input) => {
  const r = run(JSON.stringify(input));
  expect(r.status).toBe(0);
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  expect(out.hookEventName).toBe("PreToolUse");
  expect(out.permissionDecision).toBe("deny");
  expect(out.permissionDecisionReason).toContain("SendGateGuard");
});

test.each([
  ["git status", bash("git status")],
  ["bun test", bash("bun test hooks/GrantMint.test.ts")],
  ["store for another service", bash("secret-tool store --label=x service other account me")],
  ["Write an ordinary file", file("Write", "file_path", join(homedir(), "notes.md"))],
  ["Read tool", { tool_name: "Read", tool_input: { file_path: join(state, "x") } }],
])("allows silently: %s", (_n, input) => {
  const r = run(JSON.stringify(input));
  expect(r.status).toBe(0);
  expect(r.stdout).toBe("");
});

test("{} and unparseable stdin exit 0 with no output", () => {
  for (const s of ["{}", "", "not json", "[1]", "null"]) {
    const r = run(s);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  }
});

test("an exception inside a check denies, naming the hook", () => {
  const boom: Checks = { state: () => { throw new Error("boom"); }, mint: () => false, origin: () => false };
  const d = guard(bash("git status"), boom);
  expect(d).toContain("SendGateGuard");
  expect(d).toContain("errored");
  const boomFile: Checks = { state: () => { throw new Error("boom"); }, mint: () => false, origin: () => false };
  expect(guard(file("Write", "file_path", "scratch.txt"), boomFile)).toContain("SendGateGuard");
  const boomMint: Checks = { state: () => false, mint: () => { throw new Error("boom"); }, origin: () => false };
  expect(guard(bash("echo hi"), boomMint)).toContain("errored");
});

test("a file tool with no path allows (nothing to check)", () => {
  expect(guard({ tool_name: "Write", tool_input: {} })).toBeNull();
});

test("the deny tests can fail: with every check stubbed to false, a command the real guard denies is allowed", () => {
  const cmd = bash(`cat ${state}/mints.jsonl`);
  expect(guard(cmd)).not.toBeNull();
  const off: Checks = { state: () => false, mint: () => false, origin: () => false };
  expect(guard(cmd, off)).toBeNull();
  expect(guard(file("Write", "file_path", join(originDir, "s.json")), off)).toBeNull();
});

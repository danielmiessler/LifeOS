import { expect, test } from "bun:test";
import { hookScriptPath } from "./observability";

const home = "/home/u";
const cfg = "/home/u/.claude";

test("a bare $HOME hook path expands to the script", () => {
  expect(hookScriptPath("$HOME/.claude/hooks/TabState.hook.ts", home, cfg)).toBe("/home/u/.claude/hooks/TabState.hook.ts");
  expect(hookScriptPath("${HOME}/.claude/hooks/TabState.hook.ts", home, cfg)).toBe("/home/u/.claude/hooks/TabState.hook.ts");
  expect(hookScriptPath("~/.claude/hooks/TabState.hook.ts", home, cfg)).toBe("/home/u/.claude/hooks/TabState.hook.ts");
});

test("a bun-prefixed or quoted command still resolves to its script", () => {
  expect(hookScriptPath("bun $HOME/.claude/hooks/StopGates.hook.ts", home, cfg)).toBe("/home/u/.claude/hooks/StopGates.hook.ts");
  expect(hookScriptPath('bun --silent "$CLAUDE_CONFIG_DIR/hooks/Stop Gates.hook.ts" --flag', home, cfg)).toBe("/home/u/.claude/hooks/Stop Gates.hook.ts");
  expect(hookScriptPath("${CLAUDE_CONFIG_DIR}/hooks/X.hook.ts", home, "/opt/claude")).toBe("/opt/claude/hooks/X.hook.ts");
});

test("a command with no script file falls back to its first token", () => {
  expect(hookScriptPath("/usr/local/bin/notify --quiet", home, cfg)).toBe("/usr/local/bin/notify");
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dir, "..");
let root: string;
let hook: string;
let rulesFile: string;

const RULES = {
  home: "/Users/a",
  records_roots: ["/Users/a/Records"],
  secret_basenames: [".env", "id_rsa"],
  secret_suffixes: [".pem", "_key"],
  allow_basenames: [".env.example"],
  case_insensitive: true,
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "zoneguard-"));
  // Installed layout: <configRoot>/hooks/life2/ZoneGuard.hook.ts with lib/ beside it.
  const dir = join(root, "hooks", "life2");
  mkdirSync(join(dir, "lib"), { recursive: true });
  copyFileSync(join(SRC, "hooks", "ZoneGuard.hook.ts"), join(dir, "ZoneGuard.hook.ts"));
  copyFileSync(join(SRC, "lib", "zones.ts"), join(dir, "lib", "zones.ts"));
  copyFileSync(join(SRC, "lib", "profile.ts"), join(dir, "lib", "profile.ts"));
  hook = join(dir, "ZoneGuard.hook.ts");
  rulesFile = join(root, "zones.json");
  writeFileSync(rulesFile, JSON.stringify(RULES));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function run(stdin: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", hook], {
    stdin: new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: root, LIFE2_ZONES: rulesFile, ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}
const call = (tool_name: string, tool_input: Record<string, unknown>, cwd = "/Users/a/code") =>
  JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input, cwd });

describe("ZoneGuard hook", () => {
  test("deny prints the hook JSON and exits 0", async () => {
    const r = await run(call("Read", { file_path: "/Users/a/Records/tax.pdf" }));
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toContain("ZoneGuard: zone3 path blocked");
    expect(Object.keys(out)).toEqual(["hookSpecificOutput"]);
  });

  test("denies a sideways Bash search from home", async () => {
    const r = await run(call("Bash", { command: "rg foo ~" }));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("allow prints nothing and exits 0", async () => {
    const r = await run(call("Read", { file_path: "/Users/a/code/x.ts" }));
    expect(r).toEqual({ stdout: "", stderr: "", code: 0 });
  });

  test("reads rules from the config dir when LIFE2_ZONES is unset", async () => {
    const cfg = join(root, "cfg");
    const dir = join(cfg, "LIFEOS", "USER", "CUSTOMIZATIONS", "LIFE2");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "zones.json"), JSON.stringify(RULES));
    const r = await run(call("Read", { file_path: "/Users/a/Records/x" }), { LIFE2_ZONES: "", CLAUDE_CONFIG_DIR: cfg });
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  describe("fail closed when rules are missing or malformed", () => {
    const bad: Array<[string, () => string]> = [
      ["missing file", () => join(root, "nope.json")],
      [
        "invalid JSON",
        () => {
          const f = join(root, "bad.json");
          writeFileSync(f, "{not json");
          return f;
        },
      ],
      [
        "wrong shape",
        () => {
          const f = join(root, "shape.json");
          writeFileSync(f, JSON.stringify({ home: "/Users/a" }));
          return f;
        },
      ],
    ];
    for (const [label, make] of bad) {
      test(`${label}: path tools deny, others allow`, async () => {
        const env = { LIFE2_ZONES: make() };
        for (const [tool, input] of [
          ["Read", { file_path: "/tmp/x" }],
          ["Write", { file_path: "/tmp/x" }],
          ["Edit", { file_path: "/tmp/x" }],
          ["MultiEdit", { file_path: "/tmp/x" }],
          ["NotebookEdit", { notebook_path: "/tmp/x.ipynb" }],
          ["Grep", { pattern: "x" }],
          ["Bash", { command: "echo hi" }],
        ] as const) {
          const r = await run(call(tool, input), env);
          expect(r.code).toBe(0);
          const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason as string;
          expect(reason).toContain("ZoneGuard rules missing");
          expect(reason).toContain("life2 apply");
        }
        for (const tool of ["WebFetch", "Glob"]) {
          const r = await run(call(tool, { url: "https://example.com", pattern: "*" }), env);
          expect(r).toEqual({ stdout: "", stderr: "", code: 0 });
        }
      });
    }
  });

  test("malformed stdin denies", async () => {
    for (const input of ["not json", "", "[1,2]", "null"]) {
      const r = await run(input);
      expect(r.code).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(out.hookSpecificOutput.permissionDecisionReason).toContain("unreadable hook input");
    }
  });

  test("a guard library that fails to load denies path tools instead of failing open", async () => {
    const broken = mkdtempSync(join(tmpdir(), "zoneguard-broken-"));
    try {
      mkdirSync(join(broken, "lib"), { recursive: true });
      copyFileSync(hook, join(broken, "ZoneGuard.hook.ts"));
      copyFileSync(join(SRC, "lib", "zones.ts"), join(broken, "lib", "zones.ts")); // profile.ts omitted
      const spawn = async (stdin: string) => {
        const proc = Bun.spawn(["bun", join(broken, "ZoneGuard.hook.ts")], {
          stdin: new Blob([stdin]),
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: process.env.PATH ?? "", HOME: root, LIFE2_ZONES: rulesFile },
        });
        const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        return { stdout, code };
      };
      for (const tool of ["Read", "Bash", "Grep", "mcp__fs__read_file"]) {
        const r = await spawn(call(tool, { file_path: "/tmp/x", command: "echo", pattern: "x" }));
        expect(r.code).toBe(0);
        const reason = JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason as string;
        expect(reason).toContain("ZoneGuard rules missing");
        expect(reason).toContain("guard library failed to load");
        expect(reason).toContain("life2 apply");
      }
      expect((await spawn(call("WebFetch", { url: "https://example.com" }))).stdout).toBe("");
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });

  test("mcp path tools are guarded", async () => {
    const d = await run(call("mcp__fs__read_file", { path: "/Users/a/Records/x" }));
    expect(JSON.parse(d.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    const a = await run(call("mcp__fs__read_file", { path: "/Users/a/code/x" }));
    expect(a.stdout).toBe("");
  });
});

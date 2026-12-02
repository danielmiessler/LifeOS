import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandsIn } from "./launchd-path";

const dir = mkdtempSync(join(tmpdir(), "launchd-path-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("an import that names a folder beside its .ts file is scanned, not read as a file", () => {
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib.ts"), 'Bun.spawnSync(["plutil", "-p"]);\n');
  writeFileSync(join(dir, "job.ts"), 'import { x } from "./lib";\nBun.spawn(["git", "status"]);\n');
  expect(commandsIn(join(dir, "job.ts"))).toEqual(["git", "plutil"]);
});

test("a folder handed in as the entry script yields no commands instead of throwing", () => {
  expect(commandsIn(join(dir, "lib"))).toEqual([]);
});

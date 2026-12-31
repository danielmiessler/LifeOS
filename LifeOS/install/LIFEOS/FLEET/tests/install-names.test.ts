import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FLEET = join(import.meta.dir, "..");
const TOOL = /interceptor/i;
const PROOF_IMPORT = /(?:from |import\()["'](?:\.\.?\/)+(?:lib\/)?(?:close-proof|walk)["']/;

/** Close proof code and docs under `root` that name one install's browser tool. */
function installNames(root: string): string[] {
  const files = [...new Bun.Glob("{lib,jobs}/**/*.ts").scanSync(root), "Fleet.ts", "ORCHESTRATOR.md"]
    .filter(file => existsSync(join(root, file))).sort();
  return files.filter(file => {
    const text = readFileSync(join(root, file), "utf8");
    const proof = file.endsWith(".md") || /^lib\/(?:close-proof|walk)\.ts$/.test(file) || PROOF_IMPORT.test(text);
    return proof && TOOL.test(text);
  });
}

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(import.meta.dir, ".install-names-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a planted install name in close proof code or docs is caught, and browser setup code is not proof", () => {
  mkdirSync(join(dir, "lib"));
  mkdirSync(join(dir, "jobs"));
  writeFileSync(join(dir, "lib/walk.ts"), "export const label = 'browser';\n");
  writeFileSync(join(dir, "lib/report.ts"), 'import { walkQueue } from "./walk";\nexport const line = "Interceptor walk passed";\n');
  writeFileSync(join(dir, "jobs/close.ts"), 'const { claimWalk } = await import("../lib/walk");\n// interceptor slot\n');
  writeFileSync(join(dir, "lib/browser.ts"), "export const install = 'Interceptor CLI';\n");
  writeFileSync(join(dir, "Fleet.ts"), 'import { proofClass } from "./lib/close-proof";\n');
  writeFileSync(join(dir, "ORCHESTRATOR.md"), "Use Interceptor in the test profile.\n");
  expect(installNames(dir)).toEqual(["ORCHESTRATOR.md", "jobs/close.ts", "lib/report.ts"]);
});

test("Fleet's close proof code and docs name no install's browser tool", () => {
  expect(installNames(FLEET)).toEqual([]);
});

/**
 * Which registry projects Doctor's shadow-home scan leaves out, run end to end against a scratch home.
 *
 * macOS asks the user for consent when a program reads ~/Documents and its siblings, so Doctor skips them there.
 * No other platform has that prompt. A preload sets process.platform, so both cases run on any machine.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DOCTOR = join(import.meta.dir, "Doctor.ts");

let scratch: string;
let home: string;
let shadow: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "doctor-protected-roots-"));
  home = join(scratch, "home");
  shadow = join(home, "Documents", "proj", "$HOME");
  const user = join(home, ".claude", "LIFEOS", "USER");
  mkdirSync(user, { recursive: true });
  writeFileSync(join(user, "PROJECTS.md"), "| proj | `~/Documents/proj` |\n");
  const work = join(shadow, ".claude", "LIFEOS", "MEMORY", "WORK");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "note.md"), "orphaned\n");
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

function reclaim(platform: string): { stdout: string; stderr: string } {
  const preload = join(scratch, "platform.ts");
  writeFileSync(preload, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\n`);
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
  for (const k of ["LIFEOS_DIR", "LIFEOS_SKILLS_DIR", "CLAUDE_PLUGIN_ROOT"]) delete env[k];
  const run = Bun.spawnSync([process.execPath, "--preload", preload, DOCTOR, "--reclaim"], { cwd: home, env });
  if (run.exitCode !== 0) throw new Error(`Doctor exited ${run.exitCode}: ${run.stderr.toString()}`);
  return { stdout: run.stdout.toString(), stderr: run.stderr.toString() };
}

test("on Linux a project under ~/Documents is searched like any other", () => {
  const { stdout, stderr } = reclaim("linux");
  expect(stderr).not.toContain("macOS");
  expect(stdout).toContain(`reclaimed: ${shadow}`);
  expect(existsSync(shadow)).toBe(false);
}, 60_000);

test("on macOS the same project is left alone and named in a notice", () => {
  const { stdout, stderr } = reclaim("darwin");
  expect(stderr).toContain("macOS-protected folders");
  expect(stderr).toContain(join(home, "Documents", "proj"));
  expect(stdout).not.toContain("reclaimed:");
  expect(existsSync(shadow)).toBe(true);
}, 60_000);

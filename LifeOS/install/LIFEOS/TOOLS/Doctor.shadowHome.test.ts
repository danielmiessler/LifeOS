/**
 * Doctor's shadow-home check on folders the scan cannot read, run end to end against a scratch home.
 *
 * A test cannot create a folder owned by someone else without root, so it locks one of its own and a preload makes
 * Doctor believe it runs as a different uid. Everything else (walk, EACCES, manifest) is real.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DOCTOR = join(import.meta.dir, "Doctor.ts");
const UID = process.getuid?.();

let scratch: string;
let locked: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "doctor-shadow-home-"));
  locked = join(scratch, "home", "code", "app", "postgres");
  mkdirSync(join(scratch, "home", ".claude"), { recursive: true });
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o000);
});

afterEach(() => {
  chmodSync(locked, 0o700);
  rmSync(scratch, { recursive: true, force: true });
});

function doctor(runAsUid: number, flag: string): string {
  const preload = join(scratch, "uid.ts");
  writeFileSync(preload, `process.getuid = () => ${runAsUid};\n`);
  const home = join(scratch, "home");
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
  for (const k of ["LIFEOS_DIR", "LIFEOS_SKILLS_DIR", "CLAUDE_PLUGIN_ROOT"]) delete env[k];
  const run = Bun.spawnSync([process.execPath, "--preload", preload, DOCTOR, flag], { cwd: home, env });
  const out = run.stdout.toString();
  if (run.exitCode !== 0 || !out.trim()) throw new Error(`Doctor exited ${run.exitCode}: ${run.stderr.toString()}`);
  return out;
}

function shadowHome(runAsUid: number): { state: string; detail: string } {
  return JSON.parse(doctor(runAsUid, "--json")).capabilities["shadow-home"];
}

// Root reads a mode-000 folder, so the scan would have nothing to trip on.
test.skipIf(UID === undefined || UID === 0)("an unreadable folder owned by another user is skipped by name, not reported broken", () => {
  const result = shadowHome(UID! + 1);
  expect(result.detail).toContain(locked);
  expect(result.state).toBe("live");
}, 60_000);

test.skipIf(UID === undefined || UID === 0)("--reclaim names the folders it skipped instead of a plain none found", () => {
  const out = doctor(UID! + 1, "--reclaim");
  expect(out).toContain(locked);
  expect(out).not.toContain("scan did not finish");
}, 60_000);

test.skipIf(UID === undefined || UID === 0)("an unreadable folder the user owns still leaves the result unknown", () => {
  const result = shadowHome(UID!);
  expect(result.state).toBe("broken");
  expect(result.detail).toContain("status unknown");
  expect(doctor(UID!, "--reclaim")).toContain("scan did not finish");
}, 60_000);

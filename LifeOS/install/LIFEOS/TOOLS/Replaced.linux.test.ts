/** Launchd plists are checked only where launchd exists. */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRunners } from "./Replaced";

const home = mkdtempSync(join(tmpdir(), "replaced-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const root = join(home, ".claude");
mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
mkdirSync(root, { recursive: true });
writeFileSync(join(home, "Library/LaunchAgents/com.example.leftover.plist"), "not a plist");
writeFileSync(join(root, "settings.json"), "{}");

const run = (launchctl: () => string | null) => checkRunners([], {
  root, home, env: {}, systemLaunchDirs: [], services: [], processes: () => "", tracked: () => new Set<string>(),
  census: () => ({ res: [], errors: {} }), launchctl,
} as any).errors.filter((e) => e.includes("leftover.plist"));

test("a leftover plist is not an error without launchd", () => expect(run(() => null)).toEqual([]));
test("with launchd an unreadable plist is still an error", () => expect(run(() => "")).toHaveLength(1));
test("a failing launchctl does not hide plists", () => expect(run(() => { throw new Error("down"); })).toHaveLength(1));

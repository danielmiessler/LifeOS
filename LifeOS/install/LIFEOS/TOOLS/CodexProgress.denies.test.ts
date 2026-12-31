import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDenies } from "./CodexProgress.ts";

// bwrap (the Linux codex sandbox) cannot mount over a symlink whose target folder it already masked,
// so every denied path must be a real path, never a link.
test("runDenies lists resolved paths, never the worker home's symlinked sign-in", () => {
  const home = mkdtempSync(join(tmpdir(), "denies-"));
  const accounts = join(home, ".codex", "accounts", "a");
  mkdirSync(accounts, { recursive: true });
  writeFileSync(join(accounts, "auth.json"), "{}");
  symlinkSync(join(accounts, "auth.json"), join(home, ".codex", "auth.json"));
  // A worker runs with its own codex home whose auth.json links to the real sign-in.
  const iso = join(home, "worker-codex-home");
  mkdirSync(iso);
  symlinkSync(join(home, ".codex", "auth.json"), join(iso, "auth.json"));
  const links = runDenies(home, iso).filter((p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } });
  expect(links).toEqual([]);
});

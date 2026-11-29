import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #2997: on a machine without the macOS `security` binary, `set` wrote the value and then exited 1.
test("set succeeds when the keychain binary is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "secrets-test-"));
  const store = join(dir, "plain");
  const p = Bun.spawnSync(["bun", join(import.meta.dir, "Secrets.ts"), "set", "DEMO_KEY"], {
    stdin: Buffer.from("v\n"),
    env: { ...process.env, LIFEOS_SECRETS_ENV: store, LIFEOS_SECRETS_SEALED: join(dir, "sealed"), LIFEOS_SECRETS_SECURITY_BIN: join(dir, "no-such-security") },
  });
  expect(p.exitCode).toBe(0);
  expect(readFileSync(store, "utf8")).toContain("DEMO_KEY=");
});

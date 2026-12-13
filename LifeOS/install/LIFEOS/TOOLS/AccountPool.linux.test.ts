import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SERVICE, linuxStores, serviceForDir } from "./AccountPool.ts";

// Linux keeps each Claude Code login in <config dir>/.credentials.json; the pool maps them to Keychain service names.
test("linuxStores lists the default login and registry accounts whose credential file exists", () => {
  const home = mkdtempSync(join(tmpdir(), "acctpool-"));
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
  mkdirSync(join(home, ".claude-accounts", "work"), { recursive: true });
  writeFileSync(join(home, ".claude-accounts", "work", ".credentials.json"), "{}");
  mkdirSync(join(home, ".claude-accounts", "nologin"), { recursive: true });

  const reg = { accounts: [{ slug: "work" }, { slug: "nologin" }] as never, configDirRoot: "~/.claude-accounts" };
  const stores = linuxStores(reg, home);

  expect(stores.get(DEFAULT_SERVICE)).toBe(join(home, ".claude", ".credentials.json"));
  expect(stores.get(serviceForDir(join(home, ".claude-accounts", "work")))).toBe(join(home, ".claude-accounts", "work", ".credentials.json"));
  expect(stores.has(serviceForDir(join(home, ".claude-accounts", "nologin")))).toBe(false);
  expect(stores.size).toBe(2);
});

test("linuxStores is empty when no credential file exists", () => {
  const home = mkdtempSync(join(tmpdir(), "acctpool-"));
  expect(linuxStores(null, home).size).toBe(0);
});

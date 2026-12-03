import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An empty config dir (no ledger, no arm state) and a config file this test controls.
const dir = mkdtempSync(join(tmpdir(), "usage-overage-"));
const config = join(dir, "overage.json");
const prior = { root: process.env.CLAUDE_CONFIG_DIR, config: process.env.LIFEOS_OVERAGE_CONFIG };
process.env.CLAUDE_CONFIG_DIR = dir;
process.env.LIFEOS_OVERAGE_CONFIG = config;
const { buildOverage } = await import("./usage");
const { ceilingChecked } = await import("../../TOOLS/Overage");
afterAll(() => {
  if (prior.root === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prior.root;
  if (prior.config === undefined) delete process.env.LIFEOS_OVERAGE_CONFIG; else process.env.LIFEOS_OVERAGE_CONFIG = prior.config;
  rmSync(dir, { recursive: true, force: true });
});

test("ceilingUsd 0 shows the zero ceiling Overage.ts enforces, with the reason", () => {
  writeFileSync(config, JSON.stringify({ ceilingUsd: 0 }));
  const o = buildOverage();
  expect(o.ceilingUsd).toBe(0);
  expect(o.ceilingUsd).toBe(ceilingChecked().ceilingUsd);
  expect(o.remainingUsd).toBe(0);
  expect(o.configError).toContain("not a positive number");
});

test("unparseable config shows zero, not the $1,000 default", () => {
  writeFileSync(config, "{ not json");
  const o = buildOverage();
  expect(o.ceilingUsd).toBe(0);
  expect(o.configError).toBeDefined();
});

test("a valid ceiling is shown as set, with no error", () => {
  writeFileSync(config, JSON.stringify({ ceilingUsd: 250 }));
  const o = buildOverage();
  expect(o.ceilingUsd).toBe(250);
  expect(o.remainingUsd).toBe(250);
  expect(o.configError).toBeUndefined();
});

test("no config file at all means the default ceiling", () => {
  rmSync(config, { force: true });
  const o = buildOverage();
  expect(o.ceilingUsd).toBe(ceilingChecked().ceilingUsd);
  expect(o.ceilingUsd).toBeGreaterThan(0);
  expect(o.configError).toBeUndefined();
});

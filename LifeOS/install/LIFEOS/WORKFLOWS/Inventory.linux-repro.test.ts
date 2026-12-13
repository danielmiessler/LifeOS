import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInventory, type Sources } from "./Inventory.ts";

test("Linux inventory with a leftover launchd plist reports no launchd error", () => {
  const home = mkdtempSync(join(tmpdir(), "inv-repro-"));
  const missing = join(home, "missing");
  const launchAgents = join(home, "LaunchAgents");
  mkdirSync(launchAgents);
  writeFileSync(join(launchAgents, "com.lifeos.repro.plist"), "fixture");
  const src = {
    home, platform: "linux", launchAgents, launchctlList: "", registry: [],
    servicesConfig: missing, agentJobs: missing, agentRuns: missing,
    pulseSystem: missing, pulseUser: missing, pulseState: missing, cloudFleet: missing,
    projectRoots: [], skills: missing, sops: [], overlay: missing, baseline: missing,
    now: new Date("2026-01-01T00:00:00Z"), workflowDefs: missing, workflowLedger: missing,
  } as unknown as Sources;
  expect(buildInventory(src).errors).toEqual([]);
});

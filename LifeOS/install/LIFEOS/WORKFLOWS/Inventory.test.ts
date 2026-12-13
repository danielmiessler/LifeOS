import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLiveState } from "../PULSE/modules/workflowsV2.ts";
import { launchctlListText, type LabelView } from "../TOOLS/lib/SystemdUnits.ts";
import { buildInventory, type Sources } from "./Inventory.ts";

const label = "com.lifeos.inventory-test";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sources(platform: NodeJS.Platform): Sources {
  const home = mkdtempSync(join(tmpdir(), "workflows-inventory-"));
  roots.push(home);
  const missing = join(home, "missing");
  const launchAgents = join(home, "LaunchAgents");
  mkdirSync(launchAgents);
  writeFileSync(join(launchAgents, `${label}.plist`), "fixture");
  return {
    home, platform, launchAgents, launchctlList: "", registry: [],
    servicesConfig: missing, agentJobs: missing, agentRuns: missing,
    pulseSystem: missing, pulseUser: missing, pulseState: missing, cloudFleet: missing,
    projectRoots: [], skills: missing, sops: [], overlay: missing, baseline: missing,
    now: new Date("2026-01-01T00:00:00Z"), workflowDefs: missing, workflowLedger: missing,
  };
}

test("Linux inventory reads systemd user units and skips stale launchd plists", () => {
  const fixture = sources("linux");
  const systemdUnits = join(fixture.home, "systemd-user");
  mkdirSync(systemdUnits);
  writeFileSync(join(systemdUnits, `${label}.service`), "[Service]\nRestart=always\n");
  const systemdView: LabelView[] = [
    { label, kind: "daemon", display: "always on", expr: null, periodMinutes: null, pid: 4242, healthy: true, exit: 0 },
    { label: "com.lifeos.inventory-timer", kind: "schedule", display: "every 15m", expr: "900s", periodMinutes: 15, pid: null, healthy: false, exit: 1 },
  ];
  const inventory = buildInventory({
    ...fixture, systemdUnits, systemdView,
    systemctlShow: `Id=${label}.service\nActiveState=active\nResult=success\n`,
  });

  expect(inventory.errors).toEqual([]);
  expect(inventory.records).toMatchObject([
    { id: `systemd:${label}`, installed: "loaded", trigger: { kind: "daemon" }, evidence: { lastStatus: "ok" } },
    { id: "systemd:com.lifeos.inventory-timer", installed: "loaded", trigger: { kind: "schedule", periodMinutes: 15 }, evidence: { lastStatus: "error" } },
  ]);
  const live = buildLiveState(inventory, launchctlListText(systemdView), fixture.now);
  expect(live.running).toEqual([{ id: `systemd:${label}`, label, pid: 4242 }]);
  expect(live.runnable[`systemd:${label}`]?.allowed).toBe(false);
});

test("darwin inventory still reads launchd plists and live state", () => {
  const fixture = sources("darwin");
  const result = Bun.spawnSync(["true"]);
  const plutil = spyOn(Bun, "spawnSync").mockReturnValue({
    ...result, stdout: Buffer.from(JSON.stringify({ Label: label, StartInterval: 900 })),
  });
  try {
    const inventory = buildInventory({
      ...fixture, launchctlList: `PID\tStatus\tLabel\n-\t1\t${label}\n`,
    });
    expect(plutil).toHaveBeenCalledTimes(1);
    expect(inventory.errors).toEqual([]);
    expect(inventory.records).toMatchObject([
      { id: `launchd:${label}`, installed: "loaded", trigger: { kind: "schedule", periodMinutes: 15 }, evidence: { lastStatus: "error" } },
    ]);
  } finally {
    plutil.mockRestore();
  }
});

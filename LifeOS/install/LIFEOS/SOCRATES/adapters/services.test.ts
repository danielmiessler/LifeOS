import { describe, expect, test } from "bun:test";
import { parseLaunchctlList, parseSystemdUnits } from "./services";

describe("parseSystemdUnits", () => {
  const out = [
    "com.lifeos.conveyor-runner.service   loaded active   running LifeOS Conveyor stage engine",
    "com.lifeos.modelsync.service         loaded inactive dead    LifeOS model sync",
    "com.lifeos.codexupdate.service       loaded failed   failed  LifeOS codex update",
    "com.lifeos.derivedsync.path          loaded failed   failed  LifeOS derived-file sync",
    "com.lifeos.modelsync.timer           loaded active   waiting LifeOS model sync",
    "docker.service                       loaded active   running Docker",
    "",
  ].join("\n");
  const rows = parseSystemdUnits(out);

  test("keeps only com.lifeos.* units", () => {
    expect(rows.map((r) => r.label)).toEqual([
      "com.lifeos.conveyor-runner", "com.lifeos.modelsync", "com.lifeos.codexupdate", "com.lifeos.derivedsync.path", "com.lifeos.modelsync.timer",
    ]);
  });
  test("a service sitting inactive between timer runs is healthy", () => {
    expect(rows.find((r) => r.label === "com.lifeos.modelsync")).toEqual({ label: "com.lifeos.modelsync", healthy: true, value: "ok", evidence: "inactive/dead" });
  });
  test("a failed service or path unit is unhealthy", () => {
    expect(rows.filter((r) => !r.healthy).map((r) => r.label)).toEqual(["com.lifeos.codexupdate", "com.lifeos.derivedsync.path"]);
  });
  test("empty output yields no rows", () => {
    expect(parseSystemdUnits("")).toEqual([]);
  });
});

describe("parseLaunchctlList (macOS path unchanged)", () => {
  test("running, clean exit and failed exit", () => {
    const rows = parseLaunchctlList("PID\tStatus\tLabel\n123\t0\tcom.lifeos.pulse\n-\t0\tcom.lifeos.modelsync\n-\t1\tcom.lifeos.codexupdate\n-\t0\tcom.apple.x\n");
    expect(rows).toEqual([
      { label: "com.lifeos.pulse", healthy: true, value: "ok", evidence: "running (pid 123)" },
      { label: "com.lifeos.modelsync", healthy: true, value: "ok", evidence: "not running, last exit 0" },
      { label: "com.lifeos.codexupdate", healthy: false, value: "exit 1", evidence: "not running, last exit 1" },
    ]);
  });
});

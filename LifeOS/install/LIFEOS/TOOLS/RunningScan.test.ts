import { describe, expect, test } from "bun:test";
import { cgroupOwner, hasTty, ownerText, scan, systemdTimeMs, timerIntervalS } from "./RunningScan";
import type { Proc } from "./SessionTree";

describe("cgroupOwner", () => {
  test("a user service unit", () => {
    expect(cgroupOwner("0::/user.slice/user-1000.slice/user@1000.service/app.slice/com.lifeos.conveyor-runner.service\n"))
      .toEqual({ service: "com.lifeos.conveyor-runner", user: true });
  });
  test("a system service unit", () => {
    expect(cgroupOwner("0::/system.slice/cron.service\n")).toEqual({ service: "cron", user: false });
  });
  test("the user manager itself is not a service owner", () => {
    expect(cgroupOwner("0::/user.slice/user-1000.slice/user@1000.service/init.scope\n")).toEqual({});
    expect(cgroupOwner("0::/user.slice/user-1000.slice/user@1000.service\n")).toEqual({});
  });
  test("a login session scope", () => {
    expect(cgroupOwner("0::/user.slice/user-1000.slice/session-12.scope\n")).toEqual({ scope: "login session 12" });
  });
  test("cgroup v1 falls back to the first hierarchy", () => {
    expect(cgroupOwner("12:pids:/user.slice/user-1000.slice/session-3.scope\n")).toEqual({ scope: "login session 3" });
  });
});

describe("systemd timestamps", () => {
  test("zone abbreviations Date.parse rejects still give an interval", () => {
    expect(timerIntervalS("Thu 2026-12-03 05:10:00 UTC", "Fri 2026-12-04 05:10:00 UTC")).toBe(86400);
    expect(timerIntervalS("Thu 2026-12-03 05:00:00 PST", "Thu 2026-12-03 05:15:00 PST")).toBe(900);
  });
  test("unix form", () => {
    expect(systemdTimeMs("@1796271000")).toBe(1796271000000);
    expect(timerIntervalS("@1796271000", "@1796274600")).toBe(3600);
  });
  test("missing or unparseable timestamps fall back to a day", () => {
    expect(timerIntervalS("", "n/a")).toBe(86400);
    expect(timerIntervalS(undefined, undefined)).toBe(86400);
  });
});

describe("terminal ownership on Linux", () => {
  test("ps prints ? for no terminal on Linux and ?? on macOS", () => {
    expect(hasTty("?")).toBe(false);
    expect(hasTty("??")).toBe(false);
    expect(hasTty("pts/3")).toBe(true);
    expect(hasTty("ttys001")).toBe(true);
  });

  const proc = (pid: number, ppid: number, command: string, tty: string, ageS = 7200): Proc =>
    ({ pid, ppid, tty, ageS, command, detachOk: false }) as unknown as Proc;
  const empty = { stragglers: [], blindReaders: [], overdueRuns: [] };

  test("a tree with tty ? is not owned by a terminal", () => {
    const s = scan({ procs: [proc(1, 0, "/sbin/init", "?"), proc(500, 1, "bun run build.ts", "?")], cpu: new Map([[500, 50]]), services: new Map(), verdicts: empty });
    expect(s.trees[0]?.owner).toEqual({ kind: "none" });
  });
  test("a login session scope owns the tree", () => {
    const s = scan({ procs: [proc(1, 0, "/sbin/init", "?"), proc(500, 1, "bun run build.ts", "?")], cpu: new Map([[500, 50]]), services: new Map(), verdicts: empty, scopes: new Map([[500, "login session 4"]]) });
    expect(s.trees[0]?.owner).toEqual({ kind: "terminal", tty: "login session 4" });
    expect(ownerText(s.trees[0]!.owner)).toBe("login session 4");
  });
  test("a systemd service owns its tree", () => {
    const s = scan({ procs: [proc(1, 0, "/sbin/init", "?"), proc(500, 1, "bun run build.ts", "?")], cpu: new Map([[500, 50]]), services: new Map([[500, { label: "com.lifeos.conveyor-runner", intervalS: null }]]), verdicts: empty });
    expect(ownerText(s.trees[0]!.owner)).toBe("service com.lifeos.conveyor-runner");
  });
});

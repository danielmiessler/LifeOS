import { expect, test } from "bun:test";
import { LOAD_PROBE, parseLoad, parseProbe, PROBE } from "../lib/probe";

// Exercise the actual shell field selection, with different 1, 5 and 15 minute values.
for (const os of ["Linux", "Darwin"]) test(`${os} reports both averages in light and full checks`, () => {
  const source = os === "Linux" ? "/proc/loadavg" : "vm.loadavg";
  const line = LOAD_PROBE.split("\n").find(l => l.includes(source))!;
  expect(PROBE).toContain(line);
  const command = os === "Linux"
    ? `echo '15.00 9.25 4.12 1/32 102' | ${line.replace("/proc/loadavg", "")}`
    : `sysctl() { [ "$1 $2" = "-n vm.loadavg" ] && echo '{ 15.00 9.25 4.12 }'; }\n${line}`;
  const result = Bun.spawnSync(["/bin/sh", "-c", command]);
  expect(result.exitCode).toBe(0);
  const total = os === "Linux" ? "memkb=16777216" : "membytes=17179869184";
  const output = `os=${os}\ncores=16\n${total}\nmemused=4294967296\n${result.stdout}`;
  const load = { load1: 15, load5: 9.25, cpuPct: 94, memPct: 25, memUsedGb: 4 };
  expect(parseLoad(output)).toEqual(load);
  expect(parseProbe(output).load).toEqual(load);
});

test("zero load is valid and memory just over 75% stays over", () => {
  expect(parseLoad("cores=4\nload=0\nload5=0\nmembytes=10000\nmemused=7501")).toMatchObject({ load5: 0, memPct: 75.01 });
});

test("a missing or invalid five-minute reading never falls back to load1", () => {
  for (const reading of ["", "load5=", "load5=-1", "load5=unknown"]) {
    expect(parseLoad("cores=8\nload=1\nmemkb=1024\nmemused=1024\n" + reading)).toBeUndefined();
  }
});

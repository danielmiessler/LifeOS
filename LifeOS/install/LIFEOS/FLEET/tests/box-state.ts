import { afterAll, beforeAll } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const idleLoad = { load1: 0, load5: 0, cpuPct: 0, memPct: 10, memUsedGb: 1.6 };

export function useBoxState(dir: string, name: string) {
  const previous = process.env.FLEET_STATE;
  beforeAll(() => {
    const at = new Date().toISOString();
    process.env.FLEET_STATE = join(dir, "check.json");
    writeFileSync(process.env.FLEET_STATE, JSON.stringify({ at, machines: [{ name, at, reachable: true, capabilities: { jobs: true, slots: 2 }, facts: { cores: 8, ramGb: 16, load: idleLoad } }] }));
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.FLEET_STATE;
    else process.env.FLEET_STATE = previous;
  });
}

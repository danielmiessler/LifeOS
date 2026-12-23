import { mock } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

if (!existsSync(join(import.meta.dir, "../../../hooks/lib/egress-shapes.ts"))) {
  const shapes = [/sk-ant-[A-Za-z0-9_-]{20,}/g];
  mock.module("../../../hooks/lib/egress-shapes", () => ({
    SECRET_VALUE_SHAPES: shapes, firstSecretShape: (s: string) => shapes.find(re => new RegExp(re.source).test(s)) ?? null,
    redactSecretValues: (s: string) => shapes.reduce((out, re) => out.replace(re, "[redacted]"), s),
  }));
}
export const { checksStatus, fleetChecks } = await import("../../TOOLS/lib/WorkerRun");

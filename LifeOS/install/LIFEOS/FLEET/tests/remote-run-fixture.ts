// Runs a real CodexProgress placement with the remote Mac mocked, so the lock update is tested without SSH.
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { mock, spyOn } from "bun:test";

const task = process.argv[2];
if (!task || !isAbsolute(task)) throw new Error("remote-run-fixture needs an absolute task directory");

process.env.NODE_ENV = "test";
process.env.FLEET_TEST_OFFLINE = "1";
await import("./offline");
mock.module("../../TOOLS/lib/EnvKeys", () => ({ envKeys: () => ({}), envFileValues: () => ({}) }));

const root = process.env.FLEET_REMOTE_ROOT!;
const install = process.env.LIFEOS_DIR!;
const host = { name: "remote-mac", ssh: "remote-mac" };
const lock = join(install, "MEMORY", "WORK", "remote", "fleet-run-sol.json.lock");

const leases = await import("../lib/leases");
spyOn(leases, "reserveHost").mockImplementation(async () => ({ ok: true, host, why: "test" }) as never);
spyOn(leases, "releaseLease").mockImplementation(() => {});

const fleet = await import("../lib/worker");
spyOn(fleet, "stage").mockImplementation(async (o: { host: { name: string } }) => {
  writeFileSync(join(root, "before-lock.json"), readFileSync(lock));
  return { host: o.host, id: "remote-mac-run", shipped: [], stayed: [], bytes: 0, runner: "codex" } as never;
});
spyOn(fleet, "spawnRemote").mockImplementation(async () => {
  writeFileSync(join(root, "ready"), String(process.pid));
  return new Promise<never>(() => {}) as never;
});
spyOn(fleet, "cleanup").mockImplementation(async () => {});

const worker = await import("../../TOOLS/Worker");
const { default: main } = await import("../../TOOLS/CodexProgress");
const code = await main(worker.helperArgs(worker.parseWorkerArgs(["sol", "--slug", "remote", "--cwd", task, "--host", host.name]), "do the task"));
process.exit(code);

import { PRIVATE_SKILL_NAMES } from "../../TOOLS/CodeDataBoundary.ts";
import { claudeDirFor } from "../../TOOLS/Paths";
// The UniFi client is a private skill (network skill). Only its TYPE is imported statically (erased at
// runtime); the implementation loads dynamically behind an existsSync guard so a public install,
// which has no such file, gets an empty camera inventory instead of a dead module.
/** The subset of the UniFi client record this module reads, declared here so the shipped file
 *  carries no import specifier into the private skill (a type import is erased at runtime, but the
 *  emit gate reads every specifier). Structurally compatible with UnifiClient's NormalizedClient. */
export type NormalizedClient = { mac: string; hostname?: string; type: "WIRED" | "WIRELESS" | "UNKNOWN" };
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface CameraState { id: string; name: string; connection: string; present: boolean }

// Network presence is distinct from video health.
export function cameraInventory(clients: NormalizedClient[], previous: CameraState[] = []): CameraState[] {
  const cameras = new Map(previous.map(c => [c.id, { ...c, present: false }]));
  for (const c of clients) {
    if (!cameras.has(c.mac) && !/camera|doorbell/i.test(c.hostname ?? "")) continue;
    cameras.set(c.mac, { id: c.mac, name: c.hostname || cameras.get(c.mac)!.name, connection: c.type.toLowerCase(), present: true });
  }
  return [...cameras.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function parseThermostats(raw: string) {
  const data = JSON.parse(raw);
  if (!Array.isArray(data.thermostats) || data.thermostats.length === 0) throw new Error("No thermostat readings returned");
  const ids = new Set<string>();
  return data.thermostats.map((t: any) => {
    if (typeof t.id !== "string" || !t.id || ids.has(t.id) || typeof t.name !== "string") throw new Error("Invalid thermostat identity");
    ids.add(t.id);
    const temperature = (v: unknown) => {
      if (v === null || v === undefined) return null;
      if (typeof v !== "number" || !Number.isFinite(v) || v < -40 || v > 60) throw new Error("Invalid Celsius reading");
      return v;
    };
    const word = (v: unknown, allowed: string[]) => (typeof v === "string" && allowed.includes(v) ? v : null);
    return {
      id: t.id, name: t.name, online: t.online !== false,
      currentC: temperature(t.currentC), targetC: temperature(t.targetC), heatC: temperature(t.heatC), coolC: temperature(t.coolC),
      mode: word(t.mode, ["off", "heat", "cool", "auto"]), running: word(t.running, ["heating", "cooling", "fan", "idle"]),
      humidity: typeof t.humidity === "number" && t.humidity >= 0 && t.humidity <= 100 ? t.humidity : null,
      minC: typeof t.minC === "number" ? t.minC : 10, maxC: typeof t.maxC === "number" ? t.maxC : 32,
    };
  });
}

async function readThermostats() {
  // The thermostats are read through the home skill's thermostat tool, which talks Matter to each device
  // (no Shortcut, works with the screen locked). A machine without the tool never set thermostats up; a failed read is "not connected".
  const tool = join(claudeDirFor(process.env, process.env.HOME ?? ""), "skills", PRIVATE_SKILL_NAMES.home, "thermostat.ts");
  if (!existsSync(tool)) return { ok: false, configured: false, reason: "No thermostats are set up on this machine.", thermostats: [] };
  const proc = Bun.spawn(["bun", tool, "status", "--json"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, LIFEOS_HOUSE_NOKICK: "1" } });
  const timer = setTimeout(() => proc.kill(), 45000);
  try {
    const [out, , status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (status !== 0) return { ok: false, error: "The thermostats did not answer.", thermostats: [] };
    return { ok: true, thermostats: parseThermostats(out) };
  } catch {
    return { ok: false, error: "The thermostats did not return valid readings.", thermostats: [] };
  } finally {
    clearTimeout(timer);
  }
}

/** Where the network skill's client lives, or null on a machine without it (no camera network presence was ever set up). */
export function unifiClientPath(): string | null {
  const unifi = join(import.meta.dir, "..", "..", "..", "skills", PRIVATE_SKILL_NAMES.network, "Tools", "UnifiClient.ts");
  return existsSync(unifi) ? unifi : null;
}

export async function readHouseDevices(previous: CameraState[] = [], unifi: string | null = unifiClientPath()) {
  const [climate, cameras] = await Promise.all([
    readThermostats(),
    unifi === null
      ? Promise.resolve({ ok: false, configured: false, devices: previous, reason: "Camera network presence is not set up on this machine." })
      : readCameraClients().then(clients => ({ ok: true, devices: cameraInventory(clients, previous), source: "Network presence" }))
          .catch(() => ({ ok: false, devices: previous, error: "Camera network status unavailable" })),
  ]);
  return { climate, cameras };
}

// Isolate the existing client's retry loop so a router failure cannot stall the poller.
async function readCameraClients(): Promise<NormalizedClient[]> {
  const proc = Bun.spawn([process.execPath, import.meta.path, "--camera-clients"], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), 10000);
  try {
    const [out, , status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (status !== 0) throw new Error("Camera inventory unavailable");
    const clients = JSON.parse(out);
    if (!Array.isArray(clients)) throw new Error("Invalid camera inventory");
    return clients;
  } finally { clearTimeout(timer); }
}

if (import.meta.main && process.argv.includes("--camera-clients")) {
  const unifi = unifiClientPath();
  if (!unifi) { console.log("[]"); process.exit(0); }
  const { listClients } = await import(unifi);
  console.log(JSON.stringify(await listClients()));
}

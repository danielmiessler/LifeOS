/**
 * The house source's sample (Pulse ISA F67): whole /api/house, /api/house/efficiency and /api/homesecurity answers for
 * an install with no home devices read. An invented flat with generic rooms: lights by room, two robot vacuums, two
 * thermostats, a two-sided bed, cameras on the network, the house's power draw and a lighting test, and a camera wall
 * with a day of detections. Every reading is drawn against the reader's clock and is the same on every poll. No room,
 * device, address or camera belongs to anyone.
 */

const ago = (now: Date, seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString();

/** [room, type, [light name, on, brightness 0–254]]. */
const ROOMS: Array<[string, string, Array<[string, boolean, number | null]>]> = [
  ["Living room", "Living room", [["Ceiling", true, 203], ["Floor lamp", true, 160], ["Reading lamp", false, null], ["Shelf strip", true, 120]]],
  ["Kitchen", "Kitchen", [["Pendants", true, 254], ["Under cabinet", true, 180], ["Ceiling", false, null]]],
  ["Studio", "Office", [["Desk lamp", true, 230], ["Ceiling", false, null], ["Key light", false, null]]],
  ["Bedroom", "Bedroom", [["Bedside left", false, null], ["Bedside right", false, null], ["Ceiling", false, null]]],
  ["Hallway", "Hallway", [["Spots", true, 90], ["Night light", false, null]]],
  ["Bathroom", "Bathroom", [["Mirror", false, null], ["Ceiling", false, null]]],
];

function house(now: Date): Record<string, unknown> {
  const rooms = ROOMS.map(([name, type, lights], r) => {
    const ls = lights.map(([lname, on, bri], i) => ({ id: `sample-light-${r}-${i}`, name: `${name} ${lname}`, on, bri: on ? bri : null, reachable: true }));
    const on = ls.filter((l) => l.on);
    return { id: `sample-room-${r}`, name, type, anyOn: on.length > 0, allOn: on.length === ls.length, bri: on.length ? Math.round(on.reduce((s, l) => s + (l.bri ?? 0), 0) / on.length) : null, lights: ls };
  });
  const lightCount = rooms.reduce((n, r) => n + r.lights.length, 0);
  return {
    fetchedAt: ago(now, 40),
    lights: { ok: true, roomCount: rooms.length, lightCount, anyOn: rooms.some((r) => r.anyOn), rooms },
    vacuums: {
      ok: true,
      count: 2,
      robots: [
        { slug: "downstairs", name: "Downstairs robot", floor: "Ground floor", reachable: true, phase: "run", battery: 64, binFull: false, binPresent: true, minutes: 18, phaseSince: ago(now, 18 * 60), lastSeen: ago(now, 45), cleaning: true, stale: false, last: { phase: "charge", label: "Docked", battery: 100 } },
        { slug: "upstairs", name: "Upstairs robot", floor: "First floor", reachable: true, phase: "charge", battery: 100, binFull: false, binPresent: true, minutes: null, phaseSince: ago(now, 5 * 3600), lastSeen: ago(now, 50), cleaning: false, stale: false, last: { phase: "run", label: "Cleaned the bedrooms", battery: 41 } },
      ],
    },
    climate: {
      ok: true,
      readAt: ago(now, 40),
      thermostats: [
        { id: "sample-thermostat-1", name: "Downstairs", online: true, currentC: 21.5, targetC: 21, heatC: 20, coolC: 24, mode: "auto", running: "idle", humidity: 44, minC: 10, maxC: 32 },
        { id: "sample-thermostat-2", name: "Upstairs", online: true, currentC: 22.5, targetC: 21.5, heatC: 20, coolC: 23, mode: "cool", running: "cooling", humidity: 41, minC: 10, maxC: 32 },
      ],
    },
    bed: {
      ok: true,
      configured: true,
      model: "Sample cooling cover",
      online: true,
      hasWater: true,
      needsPriming: false,
      priming: false,
      lastHeard: ago(now, 60),
      sides: [
        { side: "left", solo: false, mine: true, on: true, state: "on", targetC: 19, currentC: 20.5, targetLevel: -20, currentLevel: -8, nextStartAt: null },
        { side: "right", solo: false, mine: false, on: false, state: "off", targetC: 24, currentC: null, targetLevel: 10, currentLevel: null, nextStartAt: new Date(now.getTime() + 5 * 3600_000).toISOString() },
      ],
    },
    cameras: {
      ok: true,
      devices: [
        { id: "sample-cam-1", name: "Front door camera", connection: "wifi", present: true },
        { id: "sample-cam-2", name: "Garden camera", connection: "wifi", present: true },
        { id: "sample-cam-3", name: "Driveway camera", connection: "wired", present: true },
        { id: "sample-cam-4", name: "Hallway camera", connection: "wifi", present: false },
      ],
    },
  };
}

function efficiency(now: Date): Record<string, unknown> {
  const month = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return {
    ok: true,
    live: { at: ago(now, 20), loadW: 1_840, solarW: 2_650, gridW: -420, batteryW: -390, chargePct: 72 },
    liveError: null,
    floorKw: 0.34,
    floorMonth: `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`,
    lights: {
      at: ago(now, 9 * 86_400),
      method: "Each scene held for ten minutes with the rest of the house steady; the house draw read every minute.",
      lightsMeasured: 17,
      lightsTotal: 17,
      houseWithLightsOffW: 410,
      offRangeW: 35,
      states: [
        { state: "full-white", label: "Every light at full white", watts: 486, runs: [480, 492], spread: 12 },
        { state: "evening", label: "Evening scene", watts: 212, runs: [208, 216], spread: 8 },
        { state: "half", label: "Every light at half", watts: 238, runs: [231, 245], spread: 14 },
        { state: "reading", label: "Reading lamps only", watts: 64, runs: [61, 67], spread: 6 },
        { state: "night", label: "Night lights", watts: 9, runs: [7, 11], spread: 4 },
      ],
    },
  };
}

/** [camera, model, placement, state, fps]. */
const CAMERAS: Array<[string, string, string, "live" | "login" | "offline" | "cloud", number | null]> = [
  ["Front door", "Doorbell camera", "door", "live", 5],
  ["Garden", "Outdoor camera", "outdoor", "live", 5],
  ["Driveway", "Outdoor camera", "outdoor", "live", 5],
  ["Hallway", "Indoor camera", "indoor", "offline", null],
  ["Garage", "Indoor camera", "indoor", "cloud", null],
];

/** [minutes ago, camera, label, score, door or prowler]. */
const DETECTIONS: Array<[number, string, string, number, "door" | "prowler" | null]> = [
  [6, "Front door", "person", 0.91, "door"],
  [24, "Driveway", "car", 0.88, null],
  [51, "Garden", "cat", 0.84, null],
  [95, "Front door", "person", 0.86, null],
  [130, "Garden", "bird", 0.72, null],
  [182, "Driveway", "person", 0.79, null],
  [240, "Garden", "dog", 0.81, null],
  [318, "Driveway", "car", 0.9, null],
  [402, "Front door", "person", 0.93, "door"],
  [515, "Garden", "cat", 0.77, null],
];

function homesecurity(now: Date): Record<string, unknown> {
  const cameras = CAMERAS.map(([name, model, placement, state, fps], i) => ({
    id: `sample${i + 1}`,
    name, model, state, placement,
    stream: state === "live" ? { width: 1920, height: 1080, codec: "H.264" } : null,
    lastFrameAt: state === "live" ? ago(now, 12) : null,
    recording: fps ? { fps, detectFps: fps } : null,
  }));
  const count = (s: string) => cameras.filter((c) => c.state === s).length;
  const byName = new Map(cameras.map((c) => [c.name, c.id]));
  const events = DETECTIONS.map(([minutes, camera, label, score, suspicious], i) => ({
    id: `${Math.floor(now.getTime() / 1000) - minutes * 60}.0-sample${i}`,
    cameraId: byName.get(camera) ?? null,
    camera,
    label,
    name: null,
    score,
    start: ago(now, minutes * 60),
    end: ago(now, minutes * 60 - 20),
    hasSnapshot: false,
    hasClip: false,
    suspicious,
  }));
  return {
    generatedAt: ago(now, 15),
    cameras,
    counts: { total: cameras.length, live: count("live"), login: count("login"), rtspOff: 0, offline: count("offline"), cloud: count("cloud") },
    recorder: {
      running: true,
      name: "Home recorder",
      note: "Recording 3 of 3 local cameras and looking for people, cars, cats and dogs on each.",
      statsAt: ago(now, 15),
      inferenceMs: 11,
      cameras: Object.fromEntries(cameras.filter((c) => c.recording).map((c) => [c.id, c.recording!])),
    },
    events,
    known: { people: [], cats: [], kinds: ["person", "car", "cat", "dog", "bird"] },
    errors: {},
  };
}

export const routes = {
  "/api/house": house,
  "/api/house/efficiency": efficiency,
  "/api/homesecurity": homesecurity,
};

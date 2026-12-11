/**
 * The air source's sample (Pulse ISA F67): a whole /api/life/air answer for an install with no air monitor connected.
 * Five invented monitors in generic rooms report within the last quarter hour of the reader's clock, every reading in
 * its healthy band, so the dial, the healthy bands, the reporting list and every monitor card draw calmly: a sample never
 * shows a fault or an alarm. The readings are invented and belong to no place or device.
 */

/** [id, room, type, minutes ago, pm2.5, CO₂, °C, %RH, VOC index, NOx index, AQI, AQI label]. */
const LIVE: Array<[number, string, "indoor" | "outdoor", number, number, number | null, number, number, number, number, number, string]> = [
  [101, "Living room", "indoor", 3, 6.2, 640, 21.4, 44, 96, 1, 34, "Good"],
  [102, "Bedroom", "indoor", 5, 3.1, 720, 19.8, 51, 92, 1, 17, "Good"],
  [103, "Studio", "indoor", 2, 4.4, 690, 22.6, 39, 104, 1, 24, "Good"],
  [104, "Guest room", "indoor", 6, 2.8, 610, 20.1, 47, 88, 1, 12, "Good"],
  [105, "Garden", "outdoor", 4, 7.4, 420, 14.2, 68, 84, 3, 31, "Good"],
];

function air(now: Date): Record<string, unknown> {
  const at = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
  const monitors = LIVE.map(([id, name, type, ago, pm25, co2, temp, rh, tvoc, nox, aqi, aqiLabel]) =>
    ({ id, name, pm25, co2, temp, rh, tvoc, nox, aqi, aqiLabel, timestamp: at(ago), type }));
  return {
    fetched_at: at(1),
    count: monitors.length,
    worst_aqi: 34,
    worst_label: "Good",
    monitors,
    offline: [],
  };
}

export const routes = {
  "/api/life/air": air,
};

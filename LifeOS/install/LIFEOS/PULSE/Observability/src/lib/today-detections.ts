/**
 * Which detections Today's House card draws as pictures (Pulse ISA F69, ISC-1360). One rule, pure: detections and cameras
 * in, at most four picks out.
 *
 * Routine indoor activity can crowd a latest-only strip. Prioritize detections that warrant a closer look:
 *   1. suspicious detections, on any camera;
 *   2. animals, except on an indoor camera;
 *   3. people the recorder did not name, on door and outdoor cameras.
 * Within a tier the newest comes first; a camera shows once, by its best detection; the last 24 hours only.
 * A person the recorder named, a car, and anything on an indoor camera that is not suspicious never appear.
 */
import { categoryOf } from "@/lib/detection-groups";

export const PICK_MAX = 4;
const DAY_MS = 86_400_000;

export interface PickCamera { id: string; name: string; placement: string }
export interface PickDetection {
  id: string; cameraId: string | null; camera: string; label: string; name: string | null; start: string;
  suspicious?: "door" | "prowler" | null;
}
export type PickReason = "suspicious" | "animal" | "person";
export interface Pick<T extends PickDetection> { d: T; reason: PickReason }

const TIER: Record<PickReason, number> = { suspicious: 0, animal: 1, person: 2 };

/** Why a detection earns a picture, or null when it never does. `placement` is the camera's mounting, "" when unknown. */
export function reasonFor(d: PickDetection, placement: string): PickReason | null {
  if (d.suspicious) return "suspicious";
  const where = placement.toLowerCase();
  if (where === "indoor") return null;
  if (categoryOf(d.label) === "animals") return "animal";
  if (d.label.toLowerCase() === "person" && !d.name && (where === "door" || where === "outdoor")) return "person";
  return null;
}

/** The camera a detection came from: by id, else by name. */
export function cameraOf<C extends PickCamera>(d: PickDetection, cameras: C[]): C | null {
  return cameras.find((c) => d.cameraId !== null && c.id === d.cameraId) ?? cameras.find((c) => c.name === d.camera) ?? null;
}

export function pickDetections<T extends PickDetection>(events: T[], cameras: PickCamera[], now: number, max = PICK_MAX): Array<Pick<T>> {
  const since = now - DAY_MS;
  const ranked: Array<Pick<T> & { at: number; cam: string }> = [];
  for (const d of events) {
    const at = Date.parse(d.start);
    if (!Number.isFinite(at) || at < since || at > now + 60_000) continue;
    const cam = cameraOf(d, cameras);
    const reason = reasonFor(d, cam?.placement ?? "");
    if (reason) ranked.push({ d, reason, at, cam: cam?.id ?? d.cameraId ?? d.camera });
  }
  ranked.sort((a, b) => TIER[a.reason] - TIER[b.reason] || b.at - a.at);
  const seen = new Set<string>();
  const out: Array<Pick<T>> = [];
  for (const r of ranked) {
    if (seen.has(r.cam)) continue;
    seen.add(r.cam);
    out.push({ d: r.d, reason: r.reason });
    if (out.length >= max) break;
  }
  return out;
}

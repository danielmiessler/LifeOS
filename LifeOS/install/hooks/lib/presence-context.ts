/**
 * presence-context.ts — the per-turn description of the principal's location and reachable channels.
 *
 * Use the current Location record so hand-offs reach the device the principal is using.
 * A local presence line overrides earlier away notices. For remote devices, include the
 * current place and the channels reported by reachFor(). If Location fails, omit the block.
 */
import { nowRecord } from "../../LIFEOS/LOCATION/Location";

type Reach = { channel: string; for: string; how: string; url?: string };
type Rec = {
  name?: string | null; at_home?: boolean | null; stale?: boolean; fallback?: boolean;
  distance_home_km?: number | null; device?: { name: string; kind: string; signal: string }; reach?: Reach[];
};

/**
 * The block for a nowRecord() result: one line when the principal is at this Mac, null only when nothing was measured. Pure, for tests.
 *
 * Off macOS the wording names the host as "this machine" and drops the macOS nouns (such as the `open` command and ~/Downloads), and with no device seen at all the block is not drawn: there is no
 * local idle reading off macOS (Location localIdleMinutes), so "unknown" there means nothing was measured, not
 * that the principal is away. A Seat or phone report still draws it.
 * public issue #2693, @signifyingmonkeythehacker
 */
export function presenceBlock(r: Rec, platform: string = process.platform): string | null {
  const d = r.device;
  if (!d) return null;
  if (d.kind === "this-mac") return "<principal-reach>📍 The principal is at this Mac now. This replaces any earlier reach block.</principal-reach>\n";
  const mac = platform === "darwin";
  if (!mac && d.kind === "unknown") return null;
  const host = mac ? "this Mac" : "this machine";
  const where = r.fallback ? "location unknown"
    : `${r.name ?? "unknown place"}${r.stale ? " (last known)" : ""}, ${r.at_home ? "at home" : `away from home${r.distance_home_km != null ? ` (${Math.round(r.distance_home_km)} km)` : ""}`}`;
  const device = d.kind === "unknown" ? "no device in use that I can see" : `${d.name} (${d.signal})`;
  const local = (r.reach ?? []).some((x) => x.url?.startsWith("http://localhost"));
  const reach = (r.reach ?? []).map((x) => `- ${x.channel} for ${x.for}: ${x.url ? `${x.url} — ` : ""}${x.how}`).join("\n");
  return [
    "<principal-reach>",
    `📍 The principal is NOT at ${host}. This replaces any earlier reach block. On: ${device}. Where: ${where}.`,
    `The principal cannot see the screen, browser windows, or local files on ${host}.`,
    "Send anything the principal must look at, click, approve or sign in to through a channel they can reach:",
    reach || "- share for files: upload through the share service and put the link in the answer",
    "- the real public URL of the page itself (a dashboard, a consent page), so the principal can act in their own browser",
    !mac
      ? `Never ask the principal to act on this machine: no 'approve it in the window here', ${local ? "" : "no localhost link, "}no local file path, no command that opens something here.${local ? " Include a localhost link when the reach instructions above say it can be forwarded." : ""}`
      : local
      ? "Never ask the principal to act on this Mac: no 'approve it in the window here', no ~/Downloads path, no `open` command. Include a localhost link when the reach instructions above say it can be forwarded."
      : "Never ask the principal to act on this Mac: no 'approve it in the window here', no localhost link, no ~/Downloads path, no `open` command.",
    "</principal-reach>",
  ].join("\n") + "\n";
}

/** The live block, or null (at this Mac, or any failure). */
export function presenceContext(): string | null {
  try { return presenceBlock(nowRecord() as Rec); } catch { return null; }
}

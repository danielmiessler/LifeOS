/**
 * ThreatModel Pulse module — read-only surface over the private risk register.
 *
 * Routes:
 *   GET /api/threatmodel        → register posture: counts by level/status,
 *                                 overdue-review count, and per-risk summaries
 *                                 (id, title, level, score, status, assets,
 *                                 data_classes, owner, review_by) — NO history,
 *                                 NO notes, NO free-text beyond title/threat.
 *                                 Before a register exists: 200 { available: false, configured: false, reason }.
 *                                 A register that exists and cannot be read keeps `error`.
 *
 * Holds ZERO truth: reads the register JSON written by
 * skills/ThreatModel/Tools/RiskRegister.ts. The register itself stores no secret
 * values (credential references by name only); this module additionally strips
 * history and notes so the browser payload stays a posture summary, not the raw
 * record. Data dir is the private USER tree, never bundled into the client.
 */
import { estatePath, readEstate, type EstateRead } from "../../CASSANDRA/Estate";
import { dayKey } from "../../TOOLS/lib/Timezone";
import { scaffoldOnly } from "../lib/scaffold";

const MODULE_NAME = "threatmodel";
// The estate file is read only through Cassandra's Estate.ts (Pulse ISA ISC-80).

const LEVELS = ["Critical", "High", "Medium", "Low"] as const;
const STATUSES = ["open", "mitigating", "accepted", "closed"] as const;

/** The `updated` stamp the release's template register ships with. RiskRegister.ts stamps every write with the time, so a
 *  register still carrying this stamp was never written by its owner. */
export const TEMPLATE_UPDATED = "1970-01-01T00:00:00.000Z";

/** What /api/threatmodel says on an install whose register was never set up (Pulse ISA F67). */
export const NO_REGISTER_REASON = "No risk register yet. Create one with bun ~/.claude/skills/ThreatModel/Tools/RiskRegister.ts init and your standing risks appear here.";

/**
 * True when the estate register was never set up (Pulse ISA F67, ISC-1327): the file is absent, or it is the release's
 * template (no rows and the template's epoch stamp), or every row it holds is a shipped "(sample)" placeholder. A register
 * its owner emptied carries the time of that write, so it is set up and empty, never "not set up". An unreadable register
 * is an error, never "not set up".
 */
export function registerNeverWritten(read: EstateRead<{ title?: unknown }>): boolean {
  if (read.state === "absent") return true;
  if (read.state === "error") return false;
  if (read.risks.length === 0) return read.updated === TEMPLATE_UPDATED;
  return scaffoldOnly(read.risks.map((r) => String(r.title ?? "")));
}

const CACHE_MS = 15_000;
const state: { running: boolean; cached: string | null; cachedAt: number } = {
  running: false,
  cached: null,
  cachedAt: 0,
};

export function start() {
  state.running = true;
}

export function health() {
  return {
    module: MODULE_NAME,
    running: state.running,
    register_present: readEstate(estatePath()).state === "ok",
  };
}

// The principal's local day, not the UTC one: a review due today is not overdue in the evening west of UTC.
// public issue #2851, @MatiasBarboza
function today() {
  return dayKey(new Date())!;
}

/** Strip each risk down to a posture summary — no history, no notes. */
export function summarize(r: any) {
  return {
    id: r.id,
    telos_ref: r.telos_ref ?? null,
    scope: r.scope ?? "personal",
    title: r.title,
    threat: r.threat,
    level: r.level,
    score: r.score,
    likelihood: r.likelihood,
    impact: r.impact,
    status: r.status,
    assets: r.assets ?? [],
    data_classes: r.data_classes ?? [],
    owner: r.owner ?? "",
    response: r.response ?? "",
    review_by: r.review_by ?? "",
    overdue: r.status !== "closed" && (!r.review_by || r.review_by <= today()),
  };
}

export async function handleRequest(_req: Request, pathname: string): Promise<Response | null> {
  if (pathname !== "/api/threatmodel") return null;

  const now = Date.now();
  if (state.cached && now - state.cachedAt < CACHE_MS) {
    return new Response(state.cached, { headers: { "Content-Type": "application/json" } });
  }

  const read = readEstate<any>(estatePath());
  if (registerNeverWritten(read)) {
    return Response.json({ available: false, configured: false, reason: NO_REGISTER_REASON });
  }

  try {
    // registerNeverWritten() answered "absent" above, so anything but a read register here is the unreadable one.
    if (read.state !== "ok") throw new Error(read.state === "error" ? read.error : "risk register vanished between reads");
    const store = { updated: read.updated };
    const risks: any[] = read.risks;
    const open = risks.filter((r) => r.status !== "closed");
    const byLevel = Object.fromEntries(
      LEVELS.map((l) => [l, open.filter((r) => r.level === l).length]),
    );
    const byStatus = Object.fromEntries(
      STATUSES.map((s) => [s, risks.filter((r) => r.status === s).length]),
    );
    const summaries = risks.map(summarize).sort((a, b) => b.score - a.score);
    const overdue = summaries.filter((r) => r.status !== "closed" && r.overdue).length;

    // Traffic-light grade for the card face: red if any open Critical, orange
    // if any open High or anything overdue, green otherwise.
    const grade =
      byLevel.Critical > 0 ? "red" : byLevel.High > 0 || overdue > 0 ? "orange" : "green";

    const body = JSON.stringify({
      available: true,
      register_age_ms: now - read.mtimeMs,
      updated: store.updated ?? null,
      grade,
      total: risks.length,
      open: open.length,
      overdue_review: overdue,
      byLevel,
      byStatus,
      risks: summaries,
    });
    state.cached = body;
    state.cachedAt = now;
    return new Response(body, { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    return Response.json({ available: false, error: String(err) });
  }
}

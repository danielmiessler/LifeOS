/**
 * Lanes.ts — the state system made visible (Loop ISA F-lanes). Four lanes move the principal from current state to ideal
 * state: current state is kept fresh, ideal state is kept written down, each gap gets its next move, and Vigil decides what
 * reaches the phone. Each lane names the workflows that do its job, when each last ran and how, and one number that says
 * whether the lane is working. Read-only: it reads the workflow run ledger, the Loop's own state, Vigil's queue and the
 * text ledger, and changes nothing.
 *
 * Which workflows sit in which lane is install data: `LIFEOS/USER/LOOP/lanes.json`,
 * `{ "lanes": { "current": ["<workflow>", ...], "ideal": [...], "closing": [...], "phone": [...] } }`. No file means the
 * lanes are not set up, and the report says so instead of guessing.
 *
 * @version 0.1.0.0
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { invariant } from "../TOOLS/Invariant";
import { lifeosPath } from "../TOOLS/Paths";

export const LANE_IDS = ["current", "ideal", "closing", "phone"] as const;
export type LaneId = typeof LANE_IDS[number];
export type Tone = "ok" | "warn" | "err" | "neutral";
export type WorkflowRun = { name: string; last: string | null; status: string | null };
export type Lane = { id: LaneId; title: string; job: string; measure: { value: string; detail: string; tone: Tone } | null; workflows: WorkflowRun[] };
export type LanesReport = { configured: boolean; generated: string; lanes: Lane[]; unavailable: string[]; reason?: string };

/** What each lane is for, in the principal's words for it. Generic: the workflows in each lane come from the install's config. */
export const LANE_TEXT: Record<LaneId, { title: string; job: string }> = {
  current: { title: "Current state", job: "Keeps what is true now fresh: health, money, work, home." },
  ideal: { title: "Ideal state", job: "Keeps what you want written down, and proposes changes for your yes." },
  closing: { title: "Closing gaps", job: "Picks the next move for each gap and checks later whether it worked." },
  phone: { title: "Your phone", job: "Decides what reaches you and when, inside one daily budget." },
};

/** The lanes config, or null when the install has none. A malformed file is an error, never an empty set of lanes. */
export function readLanesConfig(path: string = lifeosPath("USER", "LOOP", "lanes.json")): Record<LaneId, string[]> | null {
  if (!existsSync(path)) return null;
  const raw = JSON.parse(readFileSync(path, "utf8")) as { lanes?: Record<string, unknown> };
  const lanes = raw?.lanes;
  if (!lanes || typeof lanes !== "object") throw new Error(`${path}: expected { "lanes": { "current": [...], ... } }`);
  const out = {} as Record<LaneId, string[]>;
  for (const id of LANE_IDS) {
    const v = lanes[id] ?? [];
    if (!Array.isArray(v) || !v.every((s) => typeof s === "string" && s.length > 0)) throw new Error(`${path}: lane "${id}" must be a list of workflow names`);
    out[id] = v as string[];
  }
  for (const k of Object.keys(lanes)) if (!(LANE_IDS as readonly string[]).includes(k)) throw new Error(`${path}: "${k}" is not a lane; use ${LANE_IDS.join(", ")}`);
  return out;
}

/**
 * The latest run of each named workflow, read backward from the end of the run ledger in chunks, so a ledger of hundreds of
 * megabytes costs only as much as it takes to find them. A workflow not found within `maxBytes` has no recorded run.
 */
export function lastRuns(names: readonly string[], ledger: string, maxBytes = 256 * 1024 * 1024, chunk = 8 * 1024 * 1024): Map<string, WorkflowRun> {
  const want = new Set(names), found = new Map<string, WorkflowRun>();
  if (!want.size || !existsSync(ledger)) return found;
  const size = statSync(ledger).size, fd = openSync(ledger, "r");
  try {
    let end = size, carry = "", read = 0;
    while (end > 0 && read < maxBytes && found.size < want.size) {
      const start = Math.max(0, end - chunk), buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start); read += buf.length;
      const text = buf.toString("utf8") + carry, lines = text.split("\n");
      // The first piece may be the tail of a line that started in the chunk before; it is carried, never parsed here.
      carry = start > 0 ? lines.shift() ?? "" : "";
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        const m = line.match(/"workflow":"([^"]+)"/);
        if (!m || !want.has(m[1]!) || found.has(m[1]!)) continue;
        try {
          const row = JSON.parse(line) as { workflow: string; status?: string; finished_at?: string; started_at?: string };
          found.set(row.workflow, { name: row.workflow, last: row.finished_at ?? row.started_at ?? null, status: row.status ?? null });
        } catch { /* a torn line is skipped; an older complete row of the same workflow still counts */ }
      }
      end = start;
    }
  } finally { closeSync(fd); }
  return found;
}

const lines = (path: string): string[] => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
const ago = (ms: number): string => { const h = ms / 3_600_000; return h < 1 ? `${Math.max(1, Math.round(ms / 60_000))} min ago` : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} days ago`; };

export type LaneSources = {
  now: Date; ledger: string; stateFile: string; recommendations: string; verifications: string; textLedger: string; textCap: number; releaseQueue: string; loopConfig: string;
};

/** One number per lane. Each is read on its own; one that cannot be read is named in `unavailable` and drawn as unknown. */
export function measures(s: LaneSources, unavailable: string[]): Record<LaneId, Lane["measure"]> {
  const now = s.now.getTime(), out = {} as Record<LaneId, Lane["measure"]>;
  const each = (id: LaneId, f: () => Lane["measure"]) => { try { out[id] = f(); } catch (e) { out[id] = null; unavailable.push(`${id}: ${e instanceof Error ? e.message : String(e)}`); } };
  each("current", () => {
    if (!existsSync(s.stateFile)) return { value: "No reading yet", detail: "The current-state snapshot has never been written.", tone: "warn" };
    const age = now - statSync(s.stateFile).mtimeMs;
    return { value: `Refreshed ${ago(age)}`, detail: "The snapshot every page and the statusline read.", tone: age < 26 * 3_600_000 ? "ok" : "warn" };
  });
  each("ideal", () => {
    const store = existsSync(s.recommendations) ? JSON.parse(readFileSync(s.recommendations, "utf8")) as { recs?: Array<{ status?: string }> } : { recs: [] };
    const open = (store.recs ?? []).filter((r) => r.status === "open").length;
    return { value: open ? `${open} waiting for your yes` : "Nothing waiting", detail: "Proposed changes to your ideal state.", tone: open > 10 ? "warn" : "neutral" };
  });
  each("closing", () => {
    const since = now - 14 * 86_400_000;
    const rows = lines(s.verifications).flatMap((l) => { try { return [JSON.parse(l) as { method?: number; verdict?: string; checked_at?: string }]; } catch { return []; } })
      .filter((r) => typeof r.method === "number" && Date.parse(r.checked_at ?? "") >= since);
    const moved = rows.filter((r) => r.verdict === "moved" || r.verdict === "closed").length, still = rows.filter((r) => r.verdict === "unchanged").length;
    let mode = "shadow"; try { mode = (JSON.parse(readFileSync(s.loopConfig, "utf8")) as { mode?: string }).mode === "enforce" ? "on" : "shadow"; } catch {}
    const detail = `Moves re-measured after their window, last 14 days. Nudges are ${mode === "on" ? "on" : "in shadow (recorded, not sent)"}.`;
    return rows.length ? { value: `${moved} moved, ${still} unchanged`, detail, tone: moved > 0 ? "ok" : "warn" } : { value: "Nothing re-measured yet", detail, tone: "neutral" };
  });
  each("phone", () => {
    const day = now - 86_400_000;
    const sent = lines(s.textLedger).flatMap((l) => { try { return [JSON.parse(l) as { ts?: string; kind?: string; source?: string }]; } catch { return []; } })
      .filter((r) => r.kind === "text" && r.source !== "relay/requested" && Date.parse(r.ts ?? "") >= day).length;
    const waiting = lines(s.releaseQueue).length;
    // The text ledger cannot tell a routine text from one on its own lane (sales, cameras), so the count is every unrequested text and the budget is named beside it, never compared.
    return { value: `${sent} texts in the last 24 h`, detail: `Routine texts share a daily budget of ${s.textCap}; sources on their own lane sit outside it. ${waiting ? `${waiting} held text${waiting === 1 ? "" : "s"} waiting for a slot.` : "Nothing held waiting."}`, tone: "neutral" };
  });
  return out;
}

/** The whole report. `sources` defaults to this install's real paths; tests pass their own. */
export function lanesReport(sources: LaneSources, configPath?: string): LanesReport {
  invariant(Number.isFinite(sources.now.getTime()), "the report has a real time");
  const generated = sources.now.toISOString(), unavailable: string[] = [];
  let config: Record<LaneId, string[]> | null;
  try { config = readLanesConfig(configPath); } catch (e) { return { configured: false, generated, lanes: [], unavailable: [], reason: e instanceof Error ? e.message : String(e) }; }
  if (!config) return { configured: false, generated, lanes: [], unavailable: [], reason: "No lanes are set up on this install: LIFEOS/USER/LOOP/lanes.json names the workflows in each lane." };
  const runs = lastRuns(LANE_IDS.flatMap((id) => config![id]), sources.ledger);
  const m = measures(sources, unavailable);
  const lanes = LANE_IDS.map((id): Lane => ({ id, ...LANE_TEXT[id], measure: m[id], workflows: config![id].map((name) => runs.get(name) ?? { name, last: null, status: null }) }));
  return { configured: true, generated, lanes, unavailable };
}

/** This install's sources. Imported lazily by the Pulse module so the Loop's tools never load Pulse or Vigil code. */
export async function liveSources(now = new Date()): Promise<LaneSources> {
  const [{ ledgerPath }, { statePath: isState }, { ceiling }, { statePath: vigilState }] = await Promise.all([
    import("../WORKFLOWS/engine/paths"), import("../IDEALSTATE/Store"), import("../TOOLS/Interruptions"), import("../VIGIL/State"),
  ]);
  return {
    now, ledger: ledgerPath(), stateFile: lifeosPath("USER", "TELOS", "LIFEOS_STATE.json"), recommendations: isState("recommendations.json"), verifications: isState("verifications.jsonl"),
    textLedger: lifeosPath("MEMORY", "OBSERVABILITY", "interruptions.jsonl"), textCap: ceiling(), releaseQueue: vigilState("quiet-held.jsonl"), loopConfig: lifeosPath("USER", "LOOP", "config.json"),
  };
}

if (import.meta.main) {
  const report = lanesReport(await liveSources());
  console.log(JSON.stringify(report, null, 2));
}

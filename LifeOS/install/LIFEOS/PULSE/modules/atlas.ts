/**
 * Atlas Pulse module — read-only surface over the estate graph Census keeps (Atlas is the map; Census ISA F15).
 *
 * Routes:
 *   GET  /api/atlas                     → redacted snapshot (assets, edges, observations, gaps)
 *   GET  /api/atlas/insights            → the cached metrics + AI narrative, their ages, and a stale flag
 *   POST /api/atlas/insights/regenerate → start the atlas workflow with force (202 + generating)
 *
 * Before the first sweep both GETs answer 200 { available: false, configured: false, reason }: a set-up state, never an error.
 * An unreadable snapshot keeps `error`, since that source was set up and then failed.
 *
 * Holds ZERO truth and starts no model call on a GET (Pulse ISA F9, ISC-56). The snapshot is produced by
 * `atlas export`. The metrics and the narrative are written to MEMORY/STATE/atlas-insights.json by the atlas
 * workflow's insights step (`atlas insights --refresh`), which asks the model only when the metrics hash moved;
 * this module only reads that file. Until 2026-10-28 the insights GET spawned `atlas insights` on every 8-second
 * poll and started a high-level model call whenever the hash changed. No secrets in this module or its payloads.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { insightsCachePath, insightsPayload, readInsightsCache } from "../../CENSUS/estate/Insights";
import { getClaudeDir } from "../../TOOLS/Paths";

const MODULE_NAME = "atlas";
const CLAUDE_DIR = getClaudeDir();
const WORKFLOW_CLI = join(CLAUDE_DIR, "LIFEOS", "WORKFLOWS", "workflow.ts");
/** Resolved at use, so a test or an install that moves its state directory points the module elsewhere by environment. */
const snapshotPath = (): string => process.env.ATLAS_SNAPSHOT_PATH || join(homedir(), ".local/state/lifeos/atlas/snapshot.json");

const CACHE_MS = 30_000;
const state: {
  running: boolean;
  cached: string | null;
  cachedAt: number;
  /** The forced workflow run the Regenerate button started, while it is alive. */
  regen: ReturnType<typeof Bun.spawn> | null;
} = { running: false, cached: null, cachedAt: 0, regen: null };

export function start() {
  state.running = true;
}

export function health() {
  return { module: MODULE_NAME, running: state.running, snapshot_present: existsSync(snapshotPath()), insights_cache: insightsCachePath() };
}

/** Workflow definitions are the reader's own files; an install that never wrote this one has nothing for the button to run. */
const atlasWorkflowDefinition = (): string => join(CLAUDE_DIR, "LIFEOS", "USER", "WORKFLOWS", "atlas.workflow.yaml");
const REGENERATE_UNAVAILABLE = "The atlas workflow is not set up on this install, so nothing writes the reading.";
const regenerationAvailable = (): boolean => existsSync(WORKFLOW_CLI) && existsSync(atlasWorkflowDefinition());

/** The argv the Regenerate button runs: the atlas workflow, forced, so the narrative is written inside a Workflow. */
export function regenerateArgv(): string[] {
  return [process.execPath, WORKFLOW_CLI, "run", "atlas", "--input", JSON.stringify({ force: true }), "--json"];
}

function startRegeneration(): boolean {
  if (state.regen && state.regen.exitCode === null) return false;
  const proc = Bun.spawn(regenerateArgv(), { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  state.regen = proc;
  proc.exited.then((code) => {
    // The workflow ledger records the run; a non-zero exit is logged here so a failed button press is never silent.
    if (code !== 0) console.log(`[${MODULE_NAME}] forced atlas workflow run exited ${code}; see workflow runs atlas`);
    if (state.regen === proc) state.regen = null;
  });
  return true;
}

/** What the page says on an install whose first Census sweep has not run: a set-up state, not a failure. */
export const NO_SNAPSHOT_REASON = "Atlas has no map of your estate yet. Run the first Census sweep (bun ~/.claude/LIFEOS/CENSUS/estate/Estate.ts sync) and this page fills in.";
const NO_INSIGHTS_REASON = "There is no reading of the map yet. It is written after the first Census sweep.";

/** An insights answer that says nothing has been written yet becomes the set-up state; any other answer passes through. */
export function notYetWritten(body: Record<string, unknown>): Record<string, unknown> {
  if (body.available !== false) return body;
  const { error: _unwritten, ...rest } = body;
  return { ...rest, configured: false, reason: NO_INSIGHTS_REASON };
}

// ── Request handling ──────────────────────────────────────────────────

export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  if (pathname === "/api/atlas/insights/regenerate" && req.method === "POST") {
    if (!regenerationAvailable()) return Response.json({ ok: false, configured: false, reason: REGENERATE_UNAVAILABLE });
    const started = startRegeneration();
    return Response.json({ generating: true, started }, { status: 202 });
  }

  if (pathname === "/api/atlas/insights") {
    const body = insightsPayload(readInsightsCache(), Date.now());
    return Response.json({ ...notYetWritten(body), generating: state.regen !== null && state.regen.exitCode === null });
  }

  if (pathname !== "/api/atlas") return null;

  const now = Date.now();
  if (state.cached && now - state.cachedAt < CACHE_MS) {
    return new Response(state.cached, { headers: { "Content-Type": "application/json" } });
  }
  try {
    if (!existsSync(snapshotPath())) {
      return Response.json({ available: false, configured: false, reason: NO_SNAPSHOT_REASON });
    }
    const snapshot = JSON.parse(readFileSync(snapshotPath(), "utf8")) as Record<string, unknown>;
    const body = JSON.stringify({ available: true, snapshot_age_ms: now - statSync(snapshotPath()).mtimeMs, ...snapshot });
    state.cached = body;
    state.cachedAt = now;
    return new Response(body, { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    return Response.json({ available: false, error: String(err) });
  }
}

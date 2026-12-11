/**
 * health.ts — can the record be trusted right now (Replay ISA F24; drawn by Pulse ISA F60, ISC-1165).
 *
 * Each check reads a proof the record already writes and says its age; a check with no proof reads "unknown" and
 * the verdict is the worst check, never an average, so nothing reads healthy on a number nobody measured. Reads only
 * small files: the ship log's tail, the drill, restore and seal rows, today's workflow-run rows for the replay jobs,
 * the minute catalog and file times. Nothing here writes.
 *
 * @version 1.0.0.0
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { counters, listSegments, replayDir, replayStateDir, utcDate } from "./record";
import { catalog } from "./moment";

export type CheckState = "ok" | "watch" | "bad" | "unknown";
export interface Check { key: string; name: string; state: CheckState; reading: string; detail: string; at: string | null; fix?: string }
export interface DrillPoint { date: string; loss: number; unclaimed: number; viewsEqual: number; viewsTotal: number }
export interface Health {
  state: CheckState; line: string; checks: Check[];
  drill: { at: string | null; historyAtRisk: number | null; loss: number | null; viewsTotal: number; viewsEqual: number; unequal: string[]; unmaterialized: string[]; unclaimedTop: { dir: string; files: number }[]; trend: DrillPoint[]; refusedSinceLast: number | null } | null;
  restore: { at: string; restored: number; exact: number; prefix: number; notBackedUp: number; verifyOk: boolean; offsite: boolean } | null;
  proofs: { reviewSuite: { at: string; verdict: string | null; reason: string | null } | null; turnReplays30d: number; lastTurnReplay: string | null };
  jobs: { name: string; at: string | null; state: string | null }[];
  counters: { refused: number; spooled: number; quarantined: number; drained: number };
}

const H = 3_600_000, D = 24 * H;
const RANK: Record<CheckState, number> = { ok: 0, unknown: 1, watch: 2, bad: 3 };
export const worst = (s: CheckState[]): CheckState => s.reduce<CheckState>((a, b) => (RANK[b] > RANK[a] ? b : a), "ok");

/** The last `bytes` of a file as text (whole lines only). */
function tail(path: string, bytes: number): string {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return ""; }
  try {
    const size = statSync(path).size;
    const n = Math.min(bytes, size);
    const buf = Buffer.alloc(n);
    readSync(fd, buf, 0, n, size - n);
    const text = buf.toString("utf8");
    return n < size ? text.slice(text.indexOf("\n") + 1) : text;
  } finally { closeSync(fd); }
}
/** The last line of a file that holds `needle`, found by a byte search from the end, so a 20 MB segment costs one read. */
function lastLineWith(path: string, needle: string): string | null {
  let buf: Buffer;
  try { buf = readFileSync(path); } catch { return null; }
  const at = buf.lastIndexOf(Buffer.from(needle));
  if (at < 0) return null;
  const start = buf.lastIndexOf(0x0a, at) + 1;
  let end = buf.indexOf(0x0a, at);
  if (end < 0) end = buf.length;
  return buf.toString("utf8", start, end);
}
function rows(text: string): any[] {
  const out: any[] = [];
  for (const l of text.split("\n")) { if (!l) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out;
}
const ago = (ms: number) => (ms = Math.max(0, ms)) < 90_000 ? Math.round(ms / 1000) + " s ago" : ms < 2 * H ? Math.round(ms / 60_000) + " min ago" : ms < 2 * D ? Math.round(ms / H) + " h ago" : Math.round(ms / D) + " days ago";
const ageState = (ms: number | null, okMs: number, watchMs: number): CheckState => ms === null ? "unknown" : ms <= okMs ? "ok" : ms <= watchMs ? "watch" : "bad";

/** The last row of a kind in a system statvs writer's segments, newest day first, looking back `days`. */
function lastOf(dir: string, writerFile: string, kind: string, days: number, now: number): any | null {
  for (let k = 0; k < days; k++) {
    const p = join(dir, "system", utcDate(now - k * D), writerFile);
    if (!existsSync(p)) continue;
    const r = rows(tail(p, 256 << 10)).filter((x) => x.kind === kind).pop();
    if (r) return r;
  }
  return null;
}

export function health(opts: { dir?: string; stateDir?: string; now?: number } = {}): Health {
  const dir = opts.dir ?? replayDir();
  const st = opts.stateDir ?? replayStateDir();
  const now = opts.now ?? Date.now();
  const today = utcDate(now), yesterday = utcDate(now - D);
  const checks: Check[] = [];

  // Writing: the newest change to any of today's or yesterday's segments.
  let newest = 0;
  for (const s of listSegments(dir)) {
    if (s.date !== today && s.date !== yesterday) continue;
    try { newest = Math.max(newest, statSync(s.abs).mtimeMs); } catch {}
  }
  const wAge = newest ? now - newest : null;
  checks.push({ key: "writing", name: "Writing", state: ageState(wAge, 10 * 60_000, H), reading: wAge === null ? "No rows" : ago(wAge), detail: "When any writer last added a row to the record on this Mac.", at: newest ? new Date(newest).toISOString() : null });

  // Shipping: the shipper's own last summary line, and how many segments it is waiting on.
  const log = tail(join(st, "ship.log"), 512 << 10).split("\n");
  let shipLine: string | null = null, shipIdx = -1;
  for (let i = log.length - 1; i >= 0; i--) if (log[i]!.startsWith("Shipped:")) { shipLine = log[i]!; shipIdx = i; break; }
  let prevIdx = -1;
  for (let i = shipIdx - 1; i >= 0; i--) if (log[i]!.startsWith("Shipped:")) { prevIdx = i; break; }
  const waiting = shipIdx > 0 ? log.slice(prevIdx + 1, shipIdx).filter((l) => l.startsWith("waiting ")) : [];
  const oldestWait = waiting.map((l) => l.match(/\/(\d{4}-\d{2}-\d{2})\//)?.[1]).filter(Boolean).sort()[0] ?? null;
  const pending = shipLine ? Number(shipLine.match(/Shipped: (\d+) pending/)?.[1] ?? NaN) : NaN;
  let shipAt: number | null = null;
  try { shipAt = statSync(join(st, "ship.log")).mtimeMs; } catch {}
  const shipState: CheckState = !shipLine || !Number.isFinite(pending) ? "unknown" : (shipAt !== null && now - shipAt > 3 * H) ? "bad" : pending > 10_000 ? "bad" : pending > 1_000 || waiting.length > 0 ? "watch" : "ok";
  checks.push({
    key: "shipping", name: "Shipped to the cloud", state: shipState,
    reading: Number.isFinite(pending) ? pending.toLocaleString("en-US") + " rows waiting" : "No ship run seen",
    detail: waiting.length ? waiting.length + " segments stopped on a session whose origin is not settled" + (oldestWait ? ", the oldest from " + oldestWait : "") + "." : "Rows on this Mac that have not reached the cloud record yet.",
    at: shipAt ? new Date(shipAt).toISOString() : null, fix: "bun LIFEOS/REPLAY/core/tools/ship.ts --dry-run",
  });

  // Sealing: the last day that should be sealed by now (each day seals the next day around noon UTC).
  const due = utcDate(now - D - 14 * H);
  const cat = Object.values(catalog());
  const dueSegs = cat.filter((e) => e.date === due);
  const unsealed = dueSegs.filter((e) => !e.sealed).length;
  checks.push({
    key: "sealing", name: "Sealed", state: dueSegs.length === 0 ? "unknown" : unsealed === 0 ? "ok" : "bad",
    reading: dueSegs.length === 0 ? "Not indexed yet" : unsealed === 0 ? due + " sealed" : unsealed + " of " + dueSegs.length + " segments of " + due + " open",
    detail: "A sealed day cannot be edited without verify failing.", at: null, fix: "bun LIFEOS/REPLAY/Replay.ts seal",
  });

  // Drill: delete STATE, rebuild it, count what is lost.
  const dr = lastOf(dir, "statvs-drill.jsonl", "drill", 3, now);
  const trend: DrillPoint[] = [];
  for (let k = 29; k >= 0; k--) {
    const date = utcDate(now - k * D);
    const p = join(dir, "system", date, "statvs-drill.jsonl");
    if (!existsSync(p)) continue;
    const r = rows(tail(p, 64 << 10)).filter((x) => x.kind === "drill").pop();
    if (r?.data) trend.push({ date, loss: r.data.loss ?? 0, unclaimed: r.data.unclaimed ?? 0, viewsEqual: r.data.views_equal ?? 0, viewsTotal: r.data.views_total ?? 0 });
  }
  const hRisk = typeof dr?.data?.history_at_risk === "number" ? dr.data.history_at_risk : null;
  const drAge = dr ? now - Date.parse(dr.ts) : null;
  checks.push({
    // A registered view that rebuilds differently is a regression and reads bad on its own; the unclaimed files in STATE
    // are migration debt, a raw count, and never stand in for history at risk.
    key: "drill", name: "Rebuild drill",
    state: dr === null ? "unknown" : drAge! > 2 * D ? "bad" : (dr.data?.views_unequal?.length ?? 0) > 0 ? "bad" : hRisk === null ? "watch" : hRisk === 0 ? "ok" : "bad",
    reading: dr === null ? "No drill" : (dr.data?.views_unequal?.length ?? 0) > 0 ? dr.data.views_unequal.length + " views rebuild differently" : hRisk === null ? "History at risk: not measured" : hRisk + " things at risk",
    detail: dr ? dr.data.views_equal + " of " + dr.data.views_total + " views rebuild equal; " + Number(dr.data.unclaimed ?? 0).toLocaleString("en-US") + " files in STATE no view claims (raw count, not the score)." : "The drill deletes STATE in a copy and counts what could not be rebuilt.",
    at: dr?.ts ?? null, fix: "bun LIFEOS/REPLAY/Replay.ts drill",
  });

  // Restore drill: the encrypted backup restores byte for byte.
  const rs = lastOf(dir, "statvs-restore.jsonl", "restore-drill", 14, now);
  const rsAge = rs ? now - Date.parse(rs.ts) : null;
  const rsState: CheckState = !rs ? "unknown" : rs.data?.verify_ok !== true ? "bad" : ageState(rsAge, 2 * D, 7 * D);
  checks.push({
    key: "restore", name: "Restore drill", state: rsState,
    reading: rs ? (rs.data?.verify_ok ? "Restored, verified" : "Verify failed") + ", " + ago(rsAge!) : "None in 14 days",
    detail: rs ? Number(rs.data.restored).toLocaleString("en-US") + " segments restored, " + rs.data.not_backed_up + " not backed up yet" + (rs.data.offsite ? ", from the offsite copy" : ", from the local copy") + "." : "Restores the encrypted backup into a clean folder and verifies it.",
    at: rs?.ts ?? null, fix: "bun LIFEOS/REPLAY/Replay.ts restore-drill",
  });

  // Witness gaps: what the hourly reconcile last recorded against outside witnesses.
  const gaps: string[] = [];
  for (const day of [today, yesterday]) {
    const p = join(dir, "personal", day, "statvs.jsonl");
    for (const r of rows(tail(p, 1 << 20))) {
      const s = JSON.stringify(r);
      const m = s.match(/statvs-reconcile:([a-z-]+):/);
      if (m && !gaps.includes(m[1]!)) gaps.push(m[1]!);
    }
  }
  const jobs: Health["jobs"] = [];
  for (const name of ["replay-ship", "replay-reconcile", "replay-drill", "replay-witness", "replay-collect"]) {
    let found: { at: string | null; state: string | null } = { at: null, state: null };
    for (const day of [today, yesterday]) {
      const p = join(dir, "personal", day, "tool_workflows.jsonl");
      const hit = lastLineWith(p, '"parent":"workflow:' + name + '"');
      if (hit) { try { const r = JSON.parse(hit); found = { at: r.data?.data?.finished_at ?? r.ts, state: r.data?.state ?? null }; } catch {} break; }
    }
    jobs.push({ name, ...found });
  }
  const rec = jobs.find((j) => j.name === "replay-reconcile")!;
  const recAge = rec.at ? now - Date.parse(rec.at) : null;
  checks.push({
    key: "witness", name: "Witness check", state: recAge === null ? "unknown" : recAge > 3 * H ? "bad" : gaps.length ? "watch" : "ok",
    reading: recAge === null ? "No run seen" : gaps.length ? "Gaps: " + gaps.join(", ") : "No gaps",
    detail: "Every hour the record is compared with transcripts, gate refusals, the shipper and the schedules" + (rec.at ? "; last run " + ago(recAge!) + "." : "."),
    at: rec.at, fix: "bun LIFEOS/REPLAY/Replay.ts reconcile",
  });

  // The record's own jobs: a failed last run is a failed proof, whatever the rows say.
  const failed = jobs.filter((j) => j.state && j.state !== "succeeded");
  const seen = jobs.filter((j) => j.at);
  checks.push({
    key: "jobs", name: "Record jobs", state: seen.length === 0 ? "unknown" : failed.length ? "bad" : "ok",
    reading: failed.length ? failed.map((j) => j.name + " " + j.state).join(", ") : seen.length + " of " + jobs.length + " ran clean",
    detail: "The last run of each scheduled Replay workflow (ship, witness check, drill, witness, collect) in the last two days.",
    at: null, fix: failed.length ? "bun LIFEOS/WORKFLOWS/workflow.ts runs " + failed[0]!.name : undefined,
  });

  // Proofs: replays that test a fix against the miss it was made for.
  let review: Health["proofs"]["reviewSuite"] = null, turnN = 0, lastTurn: string | null = null;
  for (let k = 0; k < 30; k++) {
    const date = utcDate(now - k * D);
    if (!review) {
      const r = rows(tail(join(dir, "personal", date, "tool_ReviewSuite.jsonl"), 256 << 10)).filter((x) => x.stream === "review-replay").pop();
      if (r) review = { at: r.ts, verdict: typeof r.data?.verdict === "string" ? r.data.verdict : null, reason: typeof r.data?.reason === "string" ? r.data.reason.slice(0, 200) : null };
    }
    const t = rows(tail(join(dir, "personal", date, "tool_TurnReplay.jsonl"), 256 << 10)).filter((x) => x.stream === "turn-replay");
    turnN += t.length;
    if (t.length && !lastTurn) lastTurn = t[t.length - 1].ts;
  }

  const c = counters();
  const order = checks.filter((x) => x.state === worst(checks.map((y) => y.state)));
  const state = worst(checks.map((x) => x.state));
  const writing = checks.find((x) => x.key === "writing")!;
  const rest = order.filter((x) => x.key !== "writing");
  const said = rest.map((x) => x.name.toLowerCase() + " reads " + x.reading.toLowerCase()).join("; ");
  const line = state === "ok" ? "The record is writing, shipped, sealed, rebuildable and restorable."
    : writing.state === "ok" ? "The record is writing, but " + said + "."
    : "Nothing has written to the record " + (writing.at ? "since " + writing.reading : "today or yesterday") + (said ? "; " + said : "") + ".";
  return {
    state, line, checks,
    drill: dr ? {
      at: dr.ts, historyAtRisk: hRisk, loss: dr.data.loss ?? null, viewsTotal: dr.data.views_total ?? 0, viewsEqual: dr.data.views_equal ?? 0,
      unequal: dr.data.views_unequal ?? [], unmaterialized: dr.data.views_unmaterialized ?? [],
      unclaimedTop: Object.entries((dr.data.unclaimed_by_dir ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([d, n]) => ({ dir: d, files: n })),
      trend, refusedSinceLast: typeof dr.data.refused === "number" ? dr.data.refused : null,
    } : null,
    restore: rs ? { at: rs.ts, restored: rs.data.restored, exact: rs.data.exact, prefix: rs.data.prefix, notBackedUp: rs.data.not_backed_up, verifyOk: rs.data.verify_ok === true, offsite: rs.data.offsite === true } : null,
    proofs: { reviewSuite: review, turnReplays30d: turnN, lastTurnReplay: lastTurn },
    jobs, counters: c,
  };
}

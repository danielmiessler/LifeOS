#!/usr/bin/env bun
/**
 * @version 1.0.2.4
 * UsageAggregator.ts — roll Claude Code usage into a DURABLE per-day store.
 *
 *   bun ~/.claude/LIFEOS/TOOLS/UsageAggregator.ts            # aggregate → usage-daily.jsonl
 *   bun ~/.claude/LIFEOS/TOOLS/UsageAggregator.ts --dry-run  # print totals, write nothing
 *
 * Session transcripts can expire under the harness retention policy. The rollup preserves per-model usage.
 * This tool reads
 * every source of truth and folds it into a permanent per-day rollup that the Pulse
 * Usage tab reads. Run nightly by launchd (com.lifeos.usage-aggregator) on macOS, or by the systemd --user timer
 * InstallUsageAggregator.ts writes on Linux (public issue #2725, @drpaulobernardy).
 *
 * Idempotent BY RECOMPUTATION: it rebuilds the whole store from source each run, so
 * re-running never double-counts. Cross-source de-dup: any sessionId already counted
 * from session-costs.jsonl is skipped when scanning raw transcripts.
 *
 * SOURCES:
 *   1. MEMORY/OBSERVABILITY/session-costs.jsonl  — historical per-session rollup with recorded costs
 *   2. ~/.claude/projects/<proj>/*.jsonl (+ subagents/) — raw transcripts still retained by the harness, priced via the rate table
 *
 * OUTPUT: MEMORY/OBSERVABILITY/usage-daily.jsonl — one line per day, sorted:
 *   { date, messages, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens,
 *     totalTokens, costUsd, models: { <model>: { messages, totalTokens, costUsd } },
 *     automatic: { sessions, messages, totalTokens, costUsd } }
 *
 * 1.1.0 (2026-09-07, scheduled-tasks offload): prices come from models.ts pricingFor()
 * (the synced public table; the old inline table was 3× stale on Fable), cache writes are
 * priced by TTL from usage.cache_creation, duplicate stream lines are de-duped by requestId,
 * and each day carries an `automatic` sub-rollup: sessions whose id appears in
 * MEMORY/OBSERVABILITY/session-channels.jsonl with a non-desktop channel (written by
 * LoadContext.hook.ts at every headless/remote session start). Socrates SOC-0054 reads it.
 *
 * 1.2.1 (public PR #2294, @jacobo-ortiz): the day is cut in the principal's timezone (lib/Timezone dayKey), not UTC.
 *
 * 1.2.0 (public issue #2284, @jacobo-ortiz): a request written as several transcript lines is
 * counted once at the line with the largest output_tokens (subagent lines grow between blocks),
 * and agent transcripts are found at any depth under <session>/subagents/, so
 * subagents/workflows/<wf>/agent-*.jsonl is counted and journal.jsonl is not.
 */
import { existsSync, openSync, readSync, closeSync, readdirSync, writeFileSync, statSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getClaudeDir } from "./Paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord
import { CURRENT, pricingFor } from "./models";
import { dayKey, principalTimezone } from "./lib/Timezone"; // public PR #2294, @jacobo-ortiz

const CLAUDE_DIR = getClaudeDir();
const OBS_DIR = join(CLAUDE_DIR, "LIFEOS", "MEMORY", "OBSERVABILITY");
const SESSION_COSTS = join(OBS_DIR, "session-costs.jsonl");
const PROJECTS_DIR = join(CLAUDE_DIR, "projects");
const OUT_PATH = join(OBS_DIR, "usage-daily.jsonl");
const CHANNELS_PATH = join(OBS_DIR, "session-channels.jsonl");
// Days are cut in the principal's zone (Timezone.ts: LIFEOS_TIMEZONE, location fix, config, machine), resolved once per run.
const TZ = principalTimezone();

const CHUNK_BYTES = 1 << 20;
const chunk = Buffer.allocUnsafe(CHUNK_BYTES); // shared by every call, so eachLine is not reentrant

/**
 * Call onLine for each "\n"-separated line of a file, reading a chunk at a time (a very long line is held whole).
 * With `needle`, lines that don't contain it are skipped before they are decoded into a string.
 * Throws if the file can't be opened or read.
 */
export function eachLine(path: string, onLine: (line: string) => void, needle?: string): void {
  const fd = openSync(path, "r");
  try {
    let held: Buffer[] = []; // pieces of a line that runs past the end of a chunk
    const emit = (tail: Buffer) => {
      const line = held.length ? Buffer.concat([...held, tail]) : tail;
      held = [];
      if (needle === undefined || line.includes(needle)) onLine(line.toString("utf8"));
    };
    let n: number;
    while ((n = readSync(fd, chunk, 0, CHUNK_BYTES, null)) > 0) {
      const data = chunk.subarray(0, n);
      let start = 0;
      for (let nl = data.indexOf(10); nl !== -1; nl = data.indexOf(10, start)) {
        emit(data.subarray(start, nl));
        start = nl + 1;
      }
      if (start < n) held.push(Buffer.from(data.subarray(start))); // copy: the chunk is reused
    }
    if (held.length) emit(chunk.subarray(0, 0));
  } finally {
    closeSync(fd);
  }
}

/** $/MTok from the synced pricing table; an unknown id prices at the current Opus row (conservative). */
export function priceFor(model: string) {
  const m = pricingFor(model) ?? pricingFor(CURRENT.opus);
  if (!m) return { in: 15, out: 75, cw5m: 18.75, cw1h: 30, cr: 1.5 }; // pricing table missing entirely
  const p = m.pricing;
  return { in: p.input, out: p.output, cw5m: p.cacheWrite5m, cw1h: p.cacheWrite1h, cr: p.cacheRead };
}

/** Cost of one assistant message. Cache writes price by TTL when the breakdown is present; Claude Code sessions default to the 1h TTL. */
export function messageCost(model: string, u: any): number {
  const p = priceFor(model);
  const inp = u.input_tokens || 0, out = u.output_tokens || 0, cr = u.cache_read_input_tokens || 0, cw = u.cache_creation_input_tokens || 0;
  const cw5 = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  const cw1 = u.cache_creation?.ephemeral_1h_input_tokens ?? (cw - cw5);
  return (inp * p.in + out * p.out + cr * p.cr + cw5 * p.cw5m + cw1 * p.cw1h) / 1_000_000;
}

/** Session ids recorded with a non-desktop channel (headless jobs, iMessage, ...). */
export function automaticSessions(path = CHANNELS_PATH): Set<string> {
  const out = new Set<string>();
  if (!existsSync(path)) return out;
  eachLine(path, (line) => {
    if (!line.trim()) return;
    try { const r = JSON.parse(line); if (r.sessionId && r.channel && r.channel !== "desktop") out.add(String(r.sessionId)); } catch { /* skip */ }
  });
  return out;
}

interface ModelAgg { messages: number; totalTokens: number; costUsd: number }
interface AutoAgg { sessions: number; messages: number; totalTokens: number; costUsd: number }
interface DayAgg {
  date: string;
  messages: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  costUsd: number;
  models: Record<string, ModelAgg>;
  automatic: AutoAgg;
}

const byDay = new Map<string, DayAgg>();
const countedSessions = new Set<string>();
const AUTO = automaticSessions();
const autoSeenByDay = new Map<string, Set<string>>(); // date → automatic session ids already counted

function dayOf(ts: string): string | null {
  return dayKey(ts, TZ);
}
function ensureDay(date: string): DayAgg {
  let d = byDay.get(date);
  if (!d) {
    d = { date, messages: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, costUsd: 0, models: {}, automatic: { sessions: 0, messages: 0, totalTokens: 0, costUsd: 0 } };
    byDay.set(date, d);
  }
  return d;
}
function ensureModel(d: DayAgg, model: string): ModelAgg {
  let m = d.models[model];
  if (!m) { m = { messages: 0, totalTokens: 0, costUsd: 0 }; d.models[model] = m; }
  return m;
}

/** Fold the historical per-session rollup (real cost) into byDay. */
function ingestSessionCosts(): number {
  if (!existsSync(SESSION_COSTS)) return 0;
  let sessions = 0;
  eachLine(SESSION_COSTS, (line) => {
    if (!line.trim()) return;
    let r: any;
    try { r = JSON.parse(line); } catch { return; }
    const date = dayOf(r.firstTimestamp);
    if (!date) return;
    if (r.sessionId) countedSessions.add(r.sessionId);
    sessions++;
    const d = ensureDay(date);
    // Automatic split: a subagent row carries the parent session in filePath; a main row in sessionId.
    const sid: string | undefined = /\/([0-9a-f-]{36})\/subagents\//.exec(String(r.filePath ?? ""))?.[1] ?? r.sessionId;
    if (sid && AUTO.has(sid)) {
      const s = autoSeenByDay.get(date) ?? new Set<string>();
      if (!s.has(sid)) { s.add(sid); autoSeenByDay.set(date, s); d.automatic.sessions++; }
      d.automatic.messages += r.messageCount || 0;
      d.automatic.totalTokens += r.totalTokens || 0;
      d.automatic.costUsd += r.costTotal || 0;
    }
    d.messages += r.messageCount || 0;
    d.inputTokens += r.inputTokens || 0;
    d.outputTokens += r.outputTokens || 0;
    d.cacheReadTokens += r.cacheReadTokens || 0;
    d.cacheCreationTokens += r.cacheWriteTokens || 0;
    d.totalTokens += r.totalTokens || 0;
    d.costUsd += r.costTotal || 0;
    const models: Record<string, number> = r.models || {};
    for (const [model, cnt] of Object.entries(models)) {
      const m = ensureModel(d, model);
      m.messages += cnt as number;
    }
    // Distribute session cost/tokens onto its primary model when we can't split per-model.
    if (r.primaryModel) {
      const m = ensureModel(d, r.primaryModel);
      m.totalTokens += r.totalTokens || 0;
      m.costUsd += r.costTotal || 0;
    }
  });
  return sessions;
}

/** All transcript files under projects/, including subagent transcripts. */
function transcriptFiles(): string[] {
  const files: string[] = [];
  let projDirs: string[] = [];
  try { projDirs = readdirSync(PROJECTS_DIR); } catch { return files; }
  for (const proj of projDirs) {
    const base = join(PROJECTS_DIR, proj);
    let st: ReturnType<typeof statSync>;
    try { st = statSync(base); } catch { continue; }
    if (!st.isDirectory()) continue;
    let entries: string[] = [];
    try { entries = readdirSync(base); } catch { continue; }
    for (const e of entries) {
      if (e.endsWith(".jsonl")) files.push(join(base, e));
    }
    // agent transcripts at any depth: <session>/subagents/agent-*.jsonl and <session>/subagents/workflows/<wf>/agent-*.jsonl
    for (const e of entries) files.push(...agentFiles(join(base, e, "subagents")));
  }
  return files;
}

/** Every agent-*.jsonl below dir, recursively; journal.jsonl and other non-agent files are not transcripts. */
function agentFiles(dir: string): string[] {
  const out: string[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const full = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) out.push(...agentFiles(full));
    else if (/^agent-.*\.jsonl$/.test(name)) out.push(full);
  }
  return out;
}

/** The fields of one transcript line this rollup counts. The line's message text is not kept: the map below spans every file. */
interface UsageLine { sessionId: string | undefined; parentSession: string | undefined; timestamp: string; model: string; usage: any }

/** Fold live raw transcripts into byDay (skipping sessions already counted). */
function ingestTranscripts(): { files: number; messages: number; automaticSessions: number } {
  let msgs = 0;
  const files = transcriptFiles();
  const auto = AUTO;
  const autoSeen = autoSeenByDay;
  // Streamed chunks repeat the usage block: keep one line per request, the one with the largest output_tokens.
  // The map spans every file, so a reply copied into a resumed session's transcript counts once (public issue #2594, @xmasyx).
  const byRequest = new Map<string, UsageLine>();
  const unkeyed: UsageLine[] = [];
  for (const f of files) {
    // A subagent transcript belongs to its parent session: <project>/<session>/subagents/agent-*.jsonl
    const parentSession = /\/([0-9a-f-]{36})\/subagents\//.exec(f)?.[1];
    const onLine = (line: string) => {
      let r: any;
      try { r = JSON.parse(line); } catch { return; }
      if (r.type !== "assistant" || !r.message?.usage) return;
      if (r.message.model === "<synthetic>") return;
      const kept: UsageLine = { sessionId: r.sessionId, parentSession, timestamp: r.timestamp, model: r.message.model || "unknown", usage: r.message.usage };
      const rid: string | undefined = r.requestId ?? r.message.id;
      if (!rid) { unkeyed.push(kept); return; }
      const prev = byRequest.get(rid);
      if (!prev || (kept.usage.output_tokens || 0) >= (prev.usage.output_tokens || 0)) byRequest.set(rid, kept);
    };
    try {
      eachLine(f, onLine, '"usage"');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (!code) throw e; // a bug in onLine, not a file error: fail the run and keep the old output
      console.error(`[UsageAggregator] transcript unread or partly read (${code}): ${f}`);
    }
  }
  for (const r of [...byRequest.values(), ...unkeyed]) {
    const { parentSession, model, usage: u } = r;
    if (r.sessionId && countedSessions.has(r.sessionId)) continue; // de-dup vs session-costs
    const date = dayOf(r.timestamp);
    if (!date) continue;
    const inp = u.input_tokens || 0;
    const out = u.output_tokens || 0;
    const cr = u.cache_read_input_tokens || 0;
    const cw = u.cache_creation_input_tokens || 0;
    const total = inp + out + cr + cw;
    const cost = messageCost(model, u);
    const d = ensureDay(date);
    const sid: string | undefined = parentSession ?? r.sessionId;
    if (sid && auto.has(sid)) {
      const s = autoSeen.get(date) ?? new Set<string>();
      if (!s.has(sid)) { s.add(sid); autoSeen.set(date, s); d.automatic.sessions++; }
      d.automatic.messages++; d.automatic.totalTokens += total; d.automatic.costUsd += cost;
    }
    d.messages += 1;
    d.inputTokens += inp;
    d.outputTokens += out;
    d.cacheReadTokens += cr;
    d.cacheCreationTokens += cw;
    d.totalTokens += total;
    d.costUsd += cost;
    const m = ensureModel(d, model);
    m.messages += 1;
    m.totalTokens += total;
    m.costUsd += cost;
    msgs++;
  }
  return { files: files.length, messages: msgs, automaticSessions: auto.size };
}

function round(d: DayAgg): DayAgg {
  d.costUsd = Math.round(d.costUsd * 1e6) / 1e6;
  d.automatic.costUsd = Math.round(d.automatic.costUsd * 1e6) / 1e6;
  for (const m of Object.values(d.models)) m.costUsd = Math.round(m.costUsd * 1e6) / 1e6;
  return d;
}

function main() {
  const dryRun = process.argv.includes("--dry-run");
  const sc = ingestSessionCosts();
  const tr = ingestTranscripts();
  const days = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)).map(round);
  const totalCost = days.reduce((s, d) => s + d.costUsd, 0);
  const totalTokens = days.reduce((s, d) => s + d.totalTokens, 0);
  console.log(`[UsageAggregator] session-costs sessions=${sc}, transcript files=${tr.files}, live messages=${tr.messages}, automatic sessions known=${tr.automaticSessions}`);
  console.log(`[UsageAggregator] ${days.length} days, ${(totalTokens / 1e9).toFixed(2)}B tokens, $${totalCost.toFixed(2)} total`);
  if (dryRun) {
    console.log(`[UsageAggregator] --dry-run: not writing ${OUT_PATH}`);
    return;
  }
  mkdirSync(OBS_DIR, { recursive: true }); // absent on a fresh clone: git cannot track an empty dir (public PR #2030, @abseg)
  writeFileSync(OUT_PATH, days.map((d) => JSON.stringify(d)).join("\n") + "\n");
  console.log(`[UsageAggregator] wrote ${days.length} day-rows → ${OUT_PATH}`);
}

if (import.meta.main) main();

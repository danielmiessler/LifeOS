/**
 * Session source: reads every AI tool's sessions from agentsview.
 *
 * Two inputs, both local:
 *   1. the content-free export (`agentsview export sessions --format ndjson --all`,
 *      plus one-shot and automated sessions; see EXPORT_ARGS):
 *      identity, times, tokens, cost;
 *   2. the daemon's loopback API: per session the working directory, tool-call file
 *      paths and message text; across sessions the recent-edits feed, which still
 *      names edited files when agentsview stores no tool inputs
 *      (`archive_content = "transcripts"`).
 *
 * Message text is scanned in memory for milestone IDs and RECEIPT blocks and then
 * dropped. Only file paths, the working directory, the milestone IDs and the content-free
 * part of each valid receipt (project, milestone, status, date, agent; never the `did:`
 * line) survive into a row. Nothing in this module writes to disk.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HEADER_RE, checkReceipt, parseFields } from "./receipts.ts";

/** Export schema versions this reader understands. v7 (agentsview 0.48) only allows `model_usage: null`, which the parser already treats as absent. */
const SUPPORTED_SCHEMAS = [6, 7];

/**
 * Export arguments. agentsview's default export drops one-shot and automated sessions
 * (for example `codex exec` or `claude -p` runs), which are still work on a project.
 * Child sessions stay out so a parent and its sub-agents count as one session.
 */
export const EXPORT_ARGS = ["export", "sessions", "--format", "ndjson", "--all", "--include-one-shot", "--include-automated"] as const;

/** Concurrent requests against the loopback API. */
const CONCURRENCY = 4;
const MESSAGE_PAGE = 1000;
/** Largest page the recent-edits feed accepts. */
const EDITS_PAGE = 200;
const MAX_TITLE = 120;
/** Same ID shape as the PROJECT.md parser (projects.ts ID_RE) and the reference ledger: 2-4 letters, 2+ digits. */
const MILESTONE_RE = /\bM-[A-Z]{2,4}-\d{2,}\b/g;
/** Keys under which tool calls carry a file path in their input JSON. */
const PATH_KEYS = ["file_path", "path", "notebook_path", "filePath", "target_file", "TargetFile"];

export interface SessionRow {
  id: string;
  agent: string;
  project: string;
  machine: string;
  git_branch: string | null;
  started_at: string | null;
  ended_at: string | null;
  last_activity_at: string | null;
  parent_session_id: string | null;
  is_automated: boolean;
  message_count: number;
  cost_microdollars: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  title: string | null;
  cwd: string | null;
  touched_paths: string[];
  written_paths: string[];
  milestone_ids_seen: string[];
  /** Valid RECEIPT blocks an assistant wrote in this session, without their `did:` line. */
  receipts_seen: ReceiptSeen[];
}

/** The content-free part of a RECEIPT block: enough to find it again, never its text. */
export interface ReceiptSeen {
  project: string;
  /** A milestone ID, or "none". */
  milestone: string;
  /** A status value, or "" when the receipt leaves the milestone status alone. */
  status: string;
  date: string;
  agent: string;
}

/**
 * Fixed categories for a source that is not ok. Only the category (and, for a mismatch, the two version strings)
 * may leave this machine; `reason` is free text (stderr, exception messages) for the local log only.
 */
export type SourceCode =
  | "binary-missing"
  | "export-failed"
  | "bad-export"
  | "no-rows"
  | "version-not-pinned"
  | "version-unknown"
  | "version-mismatch"
  | "egress-enabled"
  | "api-request-failed"
  | "api-unreachable";

export type SourceResult =
  | { status: "ok"; rows: SessionRow[]; schema_version: number; fetched_at: string }
  | { status: "not tracked"; code: SourceCode; reason: string; since: string }
  | { status: "error"; code: SourceCode; reason: string; versions?: { pinned: string; running: string } };

export interface Api {
  get(path: string): Promise<unknown>;
}

type ExportRow = Omit<SessionRow, "cwd" | "touched_paths" | "written_paths" | "milestone_ids_seen" | "receipts_seen">;

/** Non-2xx response from the loopback API. */
export class ApiHttpError extends Error {
  constructor(public path: string, public status: number) {
    super(`${path} returned ${status}`);
    this.name = "ApiHttpError";
  }
}

export class ExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExportError";
  }
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Parse the NDJSON export. Whitelist only: any field not named here is dropped. */
export function parseExport(ndjson: string): ExportRow[] {
  return parseExportFull(ndjson).rows;
}

function parseExportFull(ndjson: string): { schema_version: number; rows: ExportRow[] } {
  let schema = 0;
  const lines = ndjson.split(/\r?\n/);
  let meta = false;
  const rows: ExportRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    if (text.trim() === "") continue;
    const n = i + 1;
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      throw new ExportError(`export line ${n} is not valid JSON`);
    }
    if (!isObj(v)) throw new ExportError(`export line ${n} is not a JSON object`);
    if (!meta) {
      if (v.type !== "meta") throw new ExportError(`export line ${n}: expected the meta line first`);
      if (!SUPPORTED_SCHEMAS.includes(v.schema_version as number))
        throw new ExportError(
          `unsupported export schema_version ${String(v.schema_version)} (supported: ${SUPPORTED_SCHEMAS.join(", ")})`,
        );
      meta = true;
      schema = v.schema_version as number;
      continue;
    }
    if (v.type === "meta") continue;
    const id = str(v.id);
    if (!id) throw new ExportError(`export line ${n}: session row has no id`);
    const project = isObj(v.project) ? v.project : {};
    const checkout = isObj(project.checkout) ? project.checkout : {};
    const usage = isObj(v.model_usage) ? v.model_usage : null;
    const cost = usage && usage.has_cost === true && isObj(usage.cost) ? num(usage.cost.microdollars) : null;
    rows.push({
      id,
      agent: str(v.agent) ?? "",
      project: str(project.display_label) ?? "",
      machine: "", // not in the export; enrich fills it from the session detail
      git_branch: checkout.state === "branch" ? str(checkout.branch) : null,
      started_at: str(v.started_at),
      ended_at: str(v.ended_at),
      last_activity_at: str(v.last_activity_at),
      parent_session_id: str(v.parent_session_id),
      is_automated: v.is_automated === true,
      message_count: num(v.message_count) ?? 0,
      cost_microdollars: cost,
      input_tokens: usage ? num(usage.input_tokens) : null,
      output_tokens: usage ? num(usage.output_tokens) : null,
      title: null, // not in the export; enrich fills it from the session detail
    });
  }
  if (!meta) throw new ExportError("export is empty: no meta line");
  return { schema_version: schema, rows };
}

export function scanMilestoneIds(text: string): string[] {
  return [...new Set(text.match(MILESTONE_RE) ?? [])].sort();
}

/** A whole milestone ID, the same shape as MILESTONE_RE. */
const MILESTONE_ONLY_RE = /^M-[A-Z]{2,4}-\d{2,}$/;
/** A template placeholder such as `<one line>`: a value that is still a fill-in, not a real receipt. */
const PLACEHOLDER_RE = /^<.*>$/s;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A RECEIPT block with a date it keeps. A block that leaves `date:` out or blank would get "today" from the receipt
 * checker, which moves each day; it takes the day its message was written instead, so harvest and review agree.
 * Without a message day such a block cannot be dated stably and is skipped (null).
 */
export function datedBlock(block: string, day: string | null): string | null {
  const given = parseFields(block).fields.date;
  if (given !== undefined && given.trim() !== "") return block;
  if (day === null || !DAY_RE.test(day)) return null;
  const lines = block.split("\n");
  const at = lines.findIndex((ln, i) => i > 0 && /^\s*date\s*:/i.test(ln));
  if (at > 0) lines[at] = `date: ${day}`;
  else lines.splice(1, 0, `date: ${day}`);
  return lines.join("\n");
}

/** Each RECEIPT block in one message, dated as datedBlock says. Read for checking and review; never stored. */
export function receiptBlocks(text: string, day: string | null = null): string[] {
  const lines = String(text ?? "").split(/\r\n|\r|\n/);
  const heads = lines.flatMap((ln, i) => (HEADER_RE.test(ln) ? [i] : []));
  return heads.flatMap((start, k) => {
    const block = datedBlock(lines.slice(start, heads[k + 1] ?? lines.length).join("\n"), day);
    return block === null ? [] : [block];
  });
}

/**
 * Every RECEIPT block in one message, each checked on its own. A block counts only when the text alone is valid
 * (receipts.ts checkReceipt with no user root), its milestone is an ID or `none`, and neither the milestone nor the
 * `did:` line is a `<...>` placeholder, so a pasted template or brief never counts. Project and ladder checks happen
 * later, against the projects. The `did:` line is read here and dropped. `day` is the message's own date, used only
 * for a block with no date of its own.
 */
export function scanReceipts(text: string, day: string | null = null): ReceiptSeen[] {
  const out: ReceiptSeen[] = [];
  for (const block of receiptBlocks(text, day)) {
    const c = checkReceipt(null, block);
    const r = c.receipt;
    if (!r || c.errors.length) continue;
    if (r.milestone !== "none" && !MILESTONE_ONLY_RE.test(r.milestone)) continue;
    if (PLACEHOLDER_RE.test(r.did.trim()) || PLACEHOLDER_RE.test(r.project)) continue;
    if (!out.some((x) => x.project === r.project && x.milestone === r.milestone && x.status === r.status && x.date === r.date && x.agent === r.agent))
      out.push({ project: r.project, milestone: r.milestone, status: r.status, date: r.date, agent: r.agent });
  }
  return out;
}

/**
 * Walk one session's messages page by page, passing each message's text, its role (absent on older daemons) and the
 * day it was written (null without a usable timestamp).
 */
export async function eachMessage(
  api: Api,
  sessionId: string,
  fn: (content: string, role: string | null, day: string | null) => void,
  pageSize = MESSAGE_PAGE,
): Promise<void> {
  const sid = encodeURIComponent(sessionId);
  let from = 0;
  for (let page = 0; page < 10_000; page++) {
    const res = await api.get(`/api/v1/sessions/${sid}/messages?limit=${pageSize}&from=${from}`);
    const msgs = isObj(res) && Array.isArray(res.messages) ? res.messages : [];
    let last = from - 1;
    for (const m of msgs) {
      if (!isObj(m)) continue;
      const stamp = str(m.timestamp)?.slice(0, 10) ?? "";
      if (typeof m.content === "string") fn(m.content, str(m.role), DAY_RE.test(stamp) ? stamp : null);
      if (typeof m.ordinal === "number") last = Math.max(last, m.ordinal);
    }
    if (msgs.length < pageSize || last < from) break;
    from = last + 1;
  }
}

/**
 * Receipts count only from the agent's own replies: a receipt the user pasted (a template, a brief) is not the
 * agent's report. A daemon that sends no role is trusted, since the placeholder checks still apply.
 */
export const fromAgent = (role: string | null): boolean => role === null || role === "assistant";

function inputPaths(inputJson: unknown): string[] {
  if (typeof inputJson !== "string") return [];
  let v: unknown;
  try {
    v = JSON.parse(inputJson);
  } catch {
    return [];
  }
  if (!isObj(v)) return [];
  const out: string[] = [];
  for (const k of PATH_KEYS) if (typeof v[k] === "string" && v[k] !== "") out.push(v[k] as string);
  return out;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * File paths each session edited, from the recent-edits feed. Only the path and the session ids are read. When a file's
 * edit list is truncated, its last editing session is still counted. An agentsview without the feed (404) gives an
 * empty map; any other API failure rejects.
 */
export async function editedPaths(api: Api): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const add = (id: unknown, path: string) => {
    if (typeof id !== "string" || id === "") return;
    if (!out.has(id)) out.set(id, new Set());
    out.get(id)!.add(path);
  };
  for (let page = 0; page < 1_000; page++) {
    let res: unknown;
    try {
      res = await api.get(`/api/v1/recent-edits?limit=${EDITS_PAGE}&offset=${page * EDITS_PAGE}`);
    } catch (e) {
      if (e instanceof ApiHttpError && e.status === 404) return out;
      throw e;
    }
    const files = isObj(res) && Array.isArray(res.files) ? res.files : [];
    for (const f of files) {
      if (!isObj(f) || typeof f.file_path !== "string" || f.file_path === "") continue;
      for (const edit of Array.isArray(f.edits) ? f.edits : []) if (isObj(edit)) add(edit.session_id, f.file_path);
      if (f.edits_truncated === true) add(f.last_session_id, f.file_path);
    }
    if (!isObj(res) || res.has_more !== true || files.length === 0) break;
  }
  return out;
}

/**
 * Fill cwd, machine, title, touched/written paths, milestone IDs and receipts. Message
 * text is read, scanned and discarded inside this function; tool-call input other than
 * file paths is never kept, and of a receipt only its content-free fields are. Any API
 * failure rejects.
 */
export async function enrich(
  rows: ExportRow[],
  api: Api,
  opts: { pageSize?: number } = {},
): Promise<SessionRow[]> {
  const pageSize = opts.pageSize ?? MESSAGE_PAGE;
  const edited = rows.length ? await editedPaths(api) : new Map<string, Set<string>>();
  return mapLimit(rows, CONCURRENCY, async (row) => {
    const sid = encodeURIComponent(row.id);
    const detail = await api.get(`/api/v1/sessions/${sid}`);
    const d = isObj(detail) ? detail : {};
    const tcs = await api.get(`/api/v1/sessions/${sid}/tool-calls`);
    const touched = new Set<string>();
    const written = new Set<string>();
    const calls = isObj(tcs) && Array.isArray(tcs.tool_calls) ? tcs.tool_calls : [];
    for (const c of calls) {
      if (!isObj(c)) continue;
      const paths = inputPaths(c.input_json);
      for (const p of paths) touched.add(p);
      if (c.category === "Edit" || c.category === "Write") for (const p of paths) written.add(p);
    }
    for (const p of edited.get(row.id) ?? []) {
      touched.add(p);
      written.add(p);
    }
    const milestones = new Set<string>();
    const receipts: ReceiptSeen[] = [];
    await eachMessage(
      api,
      row.id,
      (content, role, day) => {
        for (const id of scanMilestoneIds(content)) milestones.add(id);
        if (fromAgent(role))
          for (const r of scanReceipts(content, day)) if (!receipts.some((x) => JSON.stringify(x) === JSON.stringify(r))) receipts.push(r);
      },
      pageSize,
    );
    const title = str(d.display_name);
    return {
      ...row,
      machine: str(d.machine) ?? row.machine,
      git_branch: row.git_branch ?? (str(d.git_branch) || null),
      title: title ? title.slice(0, MAX_TITLE) : null,
      cwd: str(d.cwd) || null,
      touched_paths: [...touched].sort(),
      written_paths: [...written].sort(),
      milestone_ids_seen: [...milestones].sort(),
      receipts_seen: receipts,
    };
  });
}

const EGRESS_SECTIONS: { re: RegExp; keys: string[]; label: string; remoteOnly?: boolean }[] = [
  // [vector.embeddings.servers.<name>] endpoint (internal/config/config.go VectorEmbeddingsServerConfig): a loopback
  // server keeps content on this machine, so only a non-loopback endpoint counts.
  { re: /^vector\.embeddings\.servers\./, keys: ["endpoint"], label: "remote embeddings server", remoteOnly: true },
  { re: /^pg(\.|$)/, keys: ["url"], label: "PostgreSQL mirror" },
  { re: /^clickhouse(\.|$)/, keys: ["url"], label: "ClickHouse mirror" },
  { re: /^duckdb(\.|$)/, keys: ["url", "path"], label: "DuckDB mirror" },
  { re: /^insights(\.|$)/, keys: ["endpoint"], label: "insights endpoint" },
];

/**
 * Reasons agentsview could send session content off this machine, or null when none
 * is configured. Mirror and insights targets are not exposed by the API; they live
 * in the daemon's config file, so that text (`config.toml`, read from the data
 * directory by default) is scanned.
 *
 * Known limits of the scan: it is a line scanner, not a TOML parser. It misses dotted
 * keys (`pg.url = "..."` at top level), inline tables (`pg = { url = "..." }`),
 * named target tables whose section name does not start with pg, clickhouse, duckdb
 * or insights, and targets set only through environment variables. agentsview has no
 * config-visible upload setting, so none is checked; a publish credential is not egress.
 */
const isLoopback = (endpoint: string): boolean => {
  try {
    const h = new URL(endpoint).hostname.replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "::1" || /^127\./.test(h);
  } catch {
    return false;
  }
};

export function checkEgress(configText: string): string | null {
  // A publish or GitHub credential is not egress: publishing is a separate user action.
  const reasons: string[] = [];
  let section = "";
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const h = line.match(/^\[\[?\s*([^\]]+?)\s*\]\]?$/);
    if (h) {
      section = h[1]!.replace(/\s/g, "").replace(/"/g, "");
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.*)$/);
    if (!kv) continue;
    const value = kv[2]!.replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
    if (value === "") continue;
    for (const s of EGRESS_SECTIONS)
      if (s.re.test(section) && s.keys.includes(kv[1]!) && !(s.remoteOnly && isLoopback(value)) && !reasons.includes(s.label))
        reasons.push(s.label);
  }
  return reasons.length ? `agentsview egress is enabled: ${reasons.join("; ")}` : null;
}

export interface ReadOptions {
  bin: string;
  url: string;
  /** Export text to use instead of running the binary. */
  input?: string;
  /** Test seams: same effect as `input`, an injected API, and injected config text. */
  exportText?: string;
  api?: Api;
  configText?: string;
  /**
   * Version pin. `configured` is the profile's `sessions.agentsview_version`: a version string, or "detect" to read
   * the version ApplyProfile's doctor step recorded in `pinFile`. Left out, nothing is read: `not tracked`.
   */
  pin?: { configured: string; pinFile: string };
}

/** agentsview version endpoint; the JSON field is `version`. */
export const VERSION_PATH = "/api/v1/version";
export const NOT_PINNED = "agentsview version not pinned; run ApplyProfile doctor";

const cleanVersion = (v: string): string => v.trim().replace(/^v(?=\d)/, "");

/** Where ApplyProfile's doctor step records the detected version, relative to the USER tree root. */
export const pinFileFor = (userRoot: string): string => join(userRoot, "CUSTOMIZATIONS", "LIFE2", "agentsview.pin.json");

/** The pinned version, or null when the profile says "detect" and no usable pin file exists. */
export function resolvePin(configured: string, pinFile: string): string | null {
  if (configured.trim() !== "detect") return cleanVersion(configured) || null;
  try {
    const v = (JSON.parse(readFileSync(pinFile, "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && cleanVersion(v) !== "" ? cleanVersion(v) : null;
  } catch {
    return null;
  }
}

/** The daemon's loopback API at `url` (the profile's sessions.agentsview_url). */
export function defaultApi(url: string): Api {
  const base = url.replace(/\/+$/, "");
  return {
    async get(path: string): Promise<unknown> {
      const res = await fetch(base + path, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new ApiHttpError(path.split("?")[0]!, res.status);
      return res.json();
    },
  };
}

function defaultConfigText(): string {
  const dir = process.env.AGENTSVIEW_DATA_DIR || join(homedir(), ".agentsview");
  const file = join(dir, "config.toml");
  try {
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
}

export async function readSessions(opts: ReadOptions): Promise<SourceResult> {
  const notTracked = (code: SourceCode, reason: string): SourceResult => ({ status: "not tracked", code, reason, since: new Date().toISOString() });
  let text = opts.input ?? opts.exportText;
  if (text === undefined) {
    try {
      const p = Bun.spawnSync([opts.bin, ...EXPORT_ARGS], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (p.exitCode !== 0)
        return notTracked("export-failed", `agentsview export failed (exit ${p.exitCode}): ${p.stderr.toString().trim().split("\n")[0]!.slice(0, 200)}`);
      text = p.stdout.toString();
    } catch {
      return notTracked("binary-missing", "agentsview binary not found or not runnable");
    }
  }
  let base: ExportRow[];
  let schema: number;
  try {
    ({ rows: base, schema_version: schema } = parseExportFull(text));
  } catch (e) {
    return { status: "error", code: "bad-export", reason: e instanceof Error ? e.message : String(e) };
  }
  if (base.length === 0) return notTracked("no-rows", "agentsview export returned no sessions");
  const api = opts.api ?? defaultApi(opts.url);
  // The API reader runs only against a pinned version (the export alone is the versioned contract).
  const pinned = opts.pin ? resolvePin(opts.pin.configured, opts.pin.pinFile) : null;
  if (pinned === null) return notTracked("version-not-pinned", NOT_PINNED);
  try {
    {
      const res = await api.get(VERSION_PATH);
      const running = isObj(res) && typeof res.version === "string" ? cleanVersion(res.version) : "";
      if (running === "") return notTracked("version-unknown", `agentsview did not report a version at ${VERSION_PATH}`);
      if (running !== pinned)
        return {
          status: "error",
          code: "version-mismatch",
          versions: { pinned, running },
          reason: `agentsview version mismatch: pinned ${pinned}, running ${running}`,
        };
    }
    const egress = checkEgress(opts.configText ?? defaultConfigText());
    if (egress) return { status: "error", code: "egress-enabled", reason: egress };
    const rows = await enrich(base, api);
    return { status: "ok", rows, schema_version: schema, fetched_at: new Date().toISOString() };
  } catch (e) {
    if (e instanceof ApiHttpError) return notTracked("api-request-failed", `agentsview API request failed: ${e.message}`);
    return notTracked("api-unreachable", `agentsview API unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
}

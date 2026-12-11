#!/usr/bin/env bun
/**
 * OsintLookup.ts — deterministic, keyless public-records lookups for OSINT work.
 *
 * Eight subcommands, one public source each, no API key anywhere:
 *   sanctions <name>             OFAC SDN list (Treasury Sanctions List Service CSV exports)
 *   sec <company|ticker|CIK>     SEC EDGAR company_tickers.json + submissions JSON
 *   lei <name|LEI>               GLEIF API: entity record + direct/ultimate parent
 *   courts <query>               CourtListener v4 search API (anonymous, RECAP dockets)
 *   nonprofit <name|EIN>         ProPublica Nonprofit Explorer API v2
 *   contracts <recipient>        USAspending API v2 recipient list + award search (contracts)
 *   history <url|domain>         Wayback Machine CDX API
 *   fara <name>                  DOJ FARA eFile API: registrants + their foreign principals
 *
 * Every record carries a `source_url`. A source that fails (network error, timeout,
 * 429, 5xx, unexpected shape, missing SEC contact User-Agent) is reported as
 * "<source>: NOT CHECKED (<reason>)", never as an empty clean result.
 *
 * Exit codes: 0 results · 1 no results (every source checked) · 2 usage error ·
 * 3 source unavailable (nothing found and at least one source NOT CHECKED) ·
 * 70 internal error (a bug; stack on stderr).
 *
 * Politeness: requests run strictly one at a time, each with a timeout; a 429 or 5xx
 * gets exactly one retry after a short backoff (Retry-After honoured up to 10s).
 *
 * Help: OsintLookup.help.md beside this file, or `help --json` for the catalog.
 *
 * @version 1.0.0.0
 */

import { parseArgs as nodeParseArgs } from "node:util";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { claudeDirFor } from "../../../LIFEOS/TOOLS/Paths.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";
import { foldAccents } from "../../../LIFEOS/TOOLS/lib/FoldText.ts"; // public issue #2505, @drpaulobernardy

// ============================================================================
// Types
// ============================================================================

export type SourceId =
  | "ofac_sdn"
  | "sec_edgar"
  | "gleif"
  | "courtlistener"
  | "propublica_nonprofits"
  | "usaspending"
  | "wayback_cdx"
  | "fara_efile";

export const SOURCE_LABEL: Record<SourceId, string> = {
  ofac_sdn: "OFAC SDN",
  sec_edgar: "SEC EDGAR",
  gleif: "GLEIF",
  courtlistener: "CourtListener",
  propublica_nonprofits: "ProPublica Nonprofit Explorer",
  usaspending: "USAspending",
  wayback_cdx: "Wayback CDX",
  fara_efile: "DOJ FARA eFile",
};

export const COMMANDS = ["sanctions", "sec", "lei", "courts", "nonprofit", "contracts", "history", "fara"] as const;
export type CommandName = (typeof COMMANDS)[number];

export const COMMAND_SOURCE: Record<CommandName, SourceId> = {
  sanctions: "ofac_sdn",
  sec: "sec_edgar",
  lei: "gleif",
  courts: "courtlistener",
  nonprofit: "propublica_nonprofits",
  contracts: "usaspending",
  history: "wayback_cdx",
  fara: "fara_efile",
};

export const DEFAULT_LIMIT: Record<CommandName, number> = {
  sanctions: 10,
  sec: 10,
  lei: 5,
  courts: 10,
  nonprofit: 5,
  contracts: 5,
  history: 20,
  fara: 5,
};

/** One output row. Every record names its source and the URL it came from. */
export interface LookupRecord {
  kind: string;
  source: SourceId;
  source_url: string;
  [field: string]: unknown;
}

export interface NotChecked {
  source: SourceId;
  /** Which part of the source failed when the primary lookup succeeded (e.g. "parent chain"). */
  scope: string | null;
  reason: string;
  /** "<source>: NOT CHECKED (<reason>)" */
  message: string;
}

export type ResultStatus = "results" | "no_results" | "not_checked";

export interface CommandResult {
  command: CommandName;
  query: string;
  status: ResultStatus;
  checked: SourceId[];
  not_checked: NotChecked[];
  records: LookupRecord[];
  notes: string[];
  generated_at: string;
}

/** A response did not have the shape the mapper expects. Reported as NOT CHECKED. */
export class ShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShapeError";
  }
}

// ============================================================================
// Status, exit codes, NOT CHECKED formatting (pure)
// ============================================================================

export const EXIT = { results: 0, no_results: 1, usage: 2, unavailable: 3, internal_error: 70 } as const;

/** Records win; with none, any NOT CHECKED part means the answer is unknown, not empty. */
export function resolveStatus(records: readonly LookupRecord[], notChecked: readonly NotChecked[]): ResultStatus {
  if (records.length > 0) return "results";
  if (notChecked.length > 0) return "not_checked";
  return "no_results";
}

export function exitCodeFor(status: ResultStatus): 0 | 1 | 3 {
  if (status === "results") return EXIT.results;
  if (status === "no_results") return EXIT.no_results;
  return EXIT.unavailable;
}

export function formatNotChecked(source: SourceId, reason: string, scope: string | null = null): string {
  const name = scope ? `${SOURCE_LABEL[source]} ${scope}` : SOURCE_LABEL[source];
  return `${name}: NOT CHECKED (${reason})`;
}

export function notChecked(source: SourceId, reason: string, scope: string | null = null): NotChecked {
  return { source, scope, reason, message: formatNotChecked(source, reason, scope) };
}

function buildResult(
  command: CommandName,
  query: string,
  parts: { checked: SourceId[]; notChecked: NotChecked[]; records: LookupRecord[]; notes: string[] },
  now: Date,
): CommandResult {
  return {
    command,
    query,
    status: resolveStatus(parts.records, parts.notChecked),
    checked: parts.checked,
    not_checked: parts.notChecked,
    records: parts.records,
    notes: parts.notes,
    generated_at: now.toISOString(),
  };
}

// ============================================================================
// HTTP: one request at a time, timeout, one retry on 429/5xx
// ============================================================================

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpDeps {
  fetchImpl: FetchLike;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
  userAgent: string;
}

export type HttpResult =
  | { kind: "ok"; status: number; text: string }
  | { kind: "not_found"; status: 404; text: string }
  | { kind: "failed"; reason: string };

export type StatusClass = "ok" | "not_found" | "retryable" | "failed";

export function classifyHttpStatus(status: number): StatusClass {
  if (status >= 200 && status < 300) return "ok";
  if (status === 404) return "not_found";
  if (status === 429 || (status >= 500 && status < 600)) return "retryable";
  return "failed";
}

export const DEFAULT_BACKOFF_MS = 2000;
export const MAX_BACKOFF_MS = 10_000;

/** Retry-After in whole seconds is honoured within [1s, 10s]; anything else uses the 2s default. */
export function backoffMs(retryAfter: string | null): number {
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) {
    const ms = Number(retryAfter.trim()) * 1000;
    return Math.min(MAX_BACKOFF_MS, Math.max(1000, ms));
  }
  return DEFAULT_BACKOFF_MS;
}

export function describeFetchError(error: unknown, timeoutMs: number): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return `timeout after ${Math.round(timeoutMs / 1000)}s`;
  const message = error instanceof Error ? error.message : String(error);
  return `network error: ${message.replace(/\s+/g, " ").slice(0, 120)}`;
}

export interface RequestOptions {
  method?: "GET" | "POST";
  jsonBody?: unknown;
}

export async function politeRequest(url: string, deps: HttpDeps, options: RequestOptions = {}): Promise<HttpResult> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { "User-Agent": deps.userAgent, Accept: "application/json, text/csv, */*" };
  let body: string | undefined;
  if (options.jsonBody !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.jsonBody);
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    let response: Response;
    let text: string;
    try {
      response = await deps.fetchImpl(url, {
        method,
        headers,
        body,
        redirect: "follow",
        signal: AbortSignal.timeout(deps.timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      return { kind: "failed", reason: describeFetchError(error, deps.timeoutMs) };
    }
    const cls = classifyHttpStatus(response.status);
    if (cls === "ok") return { kind: "ok", status: response.status, text };
    if (cls === "not_found") return { kind: "not_found", status: 404, text };
    if (cls === "retryable" && attempt === 1) {
      await deps.sleep(backoffMs(response.headers.get("retry-after")));
      continue;
    }
    return { kind: "failed", reason: attempt === 2 ? `HTTP ${response.status} after one retry` : `HTTP ${response.status}` };
  }
  // The loop returns on every path of attempt 2; reaching here is a programming error.
  throw new Error("politeRequest: retry loop exited without a result");
}

// ============================================================================
// Shape helpers
// ============================================================================

export function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ShapeError(`${what} is not JSON`);
  }
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ShapeError(`${what} is not an object`);
  return value as Record<string, unknown>;
}

function asArray(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new ShapeError(`${what} is not an array`);
  return value;
}

function str(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function truncate(value: string | null, max: number): string | null {
  if (value === null) return null;
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

// ============================================================================
// Name normalisation and fuzzy scoring (pure)
// ============================================================================

/** Legal-form and filler tokens ignored when scoring, unless they are all a name has. */
const NOISE_TOKENS = new Set([
  "THE", "OF", "AND", "LLC", "LTD", "LIMITED", "INC", "INCORPORATED", "CORP", "CORPORATION", "CO",
  "COMPANY", "SA", "AG", "GMBH", "PLC", "JSC", "OJSC", "PJSC", "CJSC", "OOO", "LLP", "LP", "SAS",
  "SRL", "BV", "NV",
]);

/** Strip diacritics, uppercase, turn every non-alphanumeric run into one space. */
export function normalizeName(input: string): string {
  return foldAccents(input)
    .toUpperCase()
    .replace(/&/g, " AND ")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

export function nameTokens(input: string): string[] {
  const all = normalizeName(input).split(" ").filter((t) => t.length > 0);
  const core = all.filter((t) => !NOISE_TOKENS.has(t));
  return core.length > 0 ? core : all;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

export function similarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  if (longest === 0) return 1;
  return 1 - levenshtein(a, b) / longest;
}

/** A query token counts as matched at this similarity or above... */
export const TOKEN_MATCH_MIN = 0.8;

/**
 * ...or, for tokens of three or more characters, at one edit away, so a typo in a
 * short surname ("DOEE" for "DOE") is not missed. Returns 0 for a non-match.
 */
export function tokenSimilarity(a: string, b: string): number {
  const distance = levenshtein(a, b);
  const longest = Math.max(a.length, b.length);
  const s = longest === 0 ? 1 : 1 - distance / longest;
  if (s >= TOKEN_MATCH_MIN) return s;
  if (distance <= 1 && Math.min(a.length, b.length) >= 3) return s;
  return 0;
}

/**
 * 0–100 similarity between a query and a candidate name, order-insensitive.
 * The larger of (a) whole-name similarity of the sorted token strings and
 * (b) token coverage: each query token's best unused candidate token that
 * tokenSimilarity accepts, discounted by the share of candidate tokens left unmatched.
 */
export function nameScore(queryTokens: readonly string[], candidateTokens: readonly string[]): number {
  if (queryTokens.length === 0 || candidateTokens.length === 0) return 0;
  const whole = similarity([...queryTokens].sort().join(" "), [...candidateTokens].sort().join(" "));
  const used = new Set<number>();
  let sum = 0;
  let matched = 0;
  for (const queryToken of queryTokens) {
    let best = 0;
    let bestIndex = -1;
    candidateTokens.forEach((candidateToken, index) => {
      if (used.has(index)) return;
      const s = tokenSimilarity(queryToken, candidateToken);
      if (s > best) {
        best = s;
        bestIndex = index;
      }
    });
    if (best > 0) {
      sum += best;
      matched += 1;
      used.add(bestIndex);
    }
  }
  const coverage = sum / queryTokens.length;
  const tokenScore = coverage * (0.75 + 0.25 * (matched / candidateTokens.length));
  return Math.round(100 * Math.max(whole, tokenScore));
}

// ============================================================================
// CSV (OFAC exports: quoted fields, CRLF, trailing 0x1A)
// ============================================================================

export function parseCsv(text: string): string[][] {
  const input = text.replace(/\u001a/g, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const endRow = () => {
    row.push(field);
    field = "";
    if (row.some((f) => f.trim() !== "")) rows.push(row);
    row = [];
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i++;
      endRow();
    } else field += ch;
  }
  if (field !== "" || row.length > 0) endRow();
  return rows;
}

/** OFAC writes "-0-" (often with a trailing space) for an empty field. */
function ofacField(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed === "-0-" ? null : trimmed;
}

// ============================================================================
// sanctions — OFAC SDN
// ============================================================================

export const SDN_CSV_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV";
export const SDN_ALT_CSV_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ALT.CSV";
export const SDN_DETAILS_URL = "https://sanctionssearch.ofac.treas.gov/Details.aspx?id=";

export interface SdnEntry {
  entNum: string;
  name: string;
  type: string;
  programs: string[];
  title: string | null;
  remarks: string | null;
}

export interface SdnAlias {
  entNum: string;
  altType: string;
  altName: string;
}

export function parseSdnCsv(text: string): SdnEntry[] {
  const entries: SdnEntry[] = [];
  for (const row of parseCsv(text)) {
    const entNum = ofacField(row[0]);
    const name = ofacField(row[1]);
    if (!entNum || !/^\d+$/.test(entNum) || !name) continue;
    entries.push({
      entNum,
      name,
      type: ofacField(row[2]) ?? "entity",
      programs: (ofacField(row[3]) ?? "").split(/\]\s*\[/).map((p) => p.replace(/[[\]]/g, "").trim()).filter(Boolean),
      title: ofacField(row[4]),
      remarks: ofacField(row[11]),
    });
  }
  if (entries.length === 0) throw new ShapeError("SDN list has no parseable entries");
  return entries;
}

export function parseAltCsv(text: string): SdnAlias[] {
  const aliases: SdnAlias[] = [];
  let rows = 0;
  for (const row of parseCsv(text)) {
    rows += 1;
    const entNum = ofacField(row[0]);
    const altName = ofacField(row[3]);
    if (!entNum || !/^\d+$/.test(entNum) || !altName) continue;
    aliases.push({ entNum, altType: ofacField(row[2]) ?? "aka", altName });
  }
  if (rows > 0 && aliases.length === 0) throw new ShapeError("SDN alias list has no parseable entries");
  return aliases;
}

export function matchSanctions(
  query: string,
  entries: readonly SdnEntry[],
  aliases: readonly SdnAlias[],
  threshold: number,
  limit: number,
): LookupRecord[] {
  const queryTokens = nameTokens(query);
  const byId = new Map(entries.map((e) => [e.entNum, e]));
  const best = new Map<string, { score: number; matchedOn: string; matchedName: string }>();
  const consider = (entNum: string, candidate: string, matchedOn: string) => {
    const score = nameScore(queryTokens, nameTokens(candidate));
    if (score < threshold) return;
    const current = best.get(entNum);
    if (!current || score > current.score) best.set(entNum, { score, matchedOn, matchedName: candidate });
  };
  for (const entry of entries) consider(entry.entNum, entry.name, "primary name");
  for (const alias of aliases) {
    if (byId.has(alias.entNum)) consider(alias.entNum, alias.altName, `alias (${alias.altType})`);
  }
  return [...best.entries()]
    .map(([entNum, match]) => ({ entry: byId.get(entNum), match }))
    .filter((x): x is { entry: SdnEntry; match: { score: number; matchedOn: string; matchedName: string } } => x.entry !== undefined)
    .sort((a, b) => b.match.score - a.match.score || a.entry.name.localeCompare(b.entry.name))
    .slice(0, limit)
    .map(({ entry, match }) => ({
      kind: "sdn_candidate",
      source: "ofac_sdn",
      source_url: `${SDN_DETAILS_URL}${entry.entNum}`,
      score: match.score,
      ent_num: entry.entNum,
      name: entry.name,
      type: entry.type,
      programs: entry.programs,
      matched_on: match.matchedOn,
      matched_name: match.matchedName,
      title: entry.title,
      remarks: truncate(entry.remarks, 300),
      list_url: SDN_CSV_URL,
    }));
}

// ============================================================================
// sec — SEC EDGAR
// ============================================================================

export const SEC_TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
export const secSubmissionsUrl = (cik: number) => `https://data.sec.gov/submissions/CIK${String(cik).padStart(10, "0")}.json`;
export const secCompanyPageUrl = (cik: number) =>
  `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${String(cik).padStart(10, "0")}`;

export interface SecTicker {
  cik: number;
  ticker: string;
  title: string;
}

export function mapSecTickers(json: unknown): SecTicker[] {
  const object = asObject(json, "company_tickers.json");
  const tickers: SecTicker[] = [];
  for (const value of Object.values(object)) {
    const row = asObject(value, "company_tickers row");
    const cik = num(row.cik_str);
    const ticker = str(row.ticker);
    const title = str(row.title);
    if (cik === null || !ticker || !title) throw new ShapeError("company_tickers row lacks cik_str/ticker/title");
    tickers.push({ cik, ticker, title });
  }
  if (tickers.length === 0) throw new ShapeError("company_tickers.json is empty");
  return tickers;
}

export type SecResolution =
  | { kind: "cik"; cik: number }
  | { kind: "ticker"; cik: number; ticker: string; title: string }
  | { kind: "name"; candidates: Array<SecTicker & { score: number }> };

export function isCik(query: string): boolean {
  return /^\d{1,10}$/.test(query.trim());
}

export function resolveSecQuery(query: string, tickers: readonly SecTicker[], limit = 5, threshold = 80): SecResolution {
  const trimmed = query.trim();
  if (isCik(trimmed)) return { kind: "cik", cik: Number(trimmed) };
  if (/^[A-Za-z][A-Za-z.\-]{0,9}$/.test(trimmed)) {
    const wanted = trimmed.toUpperCase().replace(/\./g, "-");
    const hit = tickers.find((t) => t.ticker.toUpperCase() === wanted);
    if (hit) return { kind: "ticker", cik: hit.cik, ticker: hit.ticker, title: hit.title };
  }
  const queryTokens = nameTokens(trimmed);
  const bestByCik = new Map<number, SecTicker & { score: number }>();
  for (const t of tickers) {
    const score = nameScore(queryTokens, nameTokens(t.title));
    if (score < threshold) continue;
    const current = bestByCik.get(t.cik);
    if (!current || score > current.score) bestByCik.set(t.cik, { ...t, score });
  }
  const candidates = [...bestByCik.values()].sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, limit);
  return { kind: "name", candidates };
}

export function secFilingUrl(cik: number, accession: string, primaryDocument: string | null): string {
  const folder = accession.replace(/-/g, "");
  const base = `https://www.sec.gov/Archives/edgar/data/${cik}/${folder}`;
  return primaryDocument ? `${base}/${primaryDocument}` : `${base}/${accession}-index.htm`;
}

export function mapSecSubmissions(json: unknown, limit: number, form: string | null): LookupRecord[] {
  const object = asObject(json, "submissions JSON");
  const cik = num(object.cik);
  const name = str(object.name);
  if (cik === null || !name) throw new ShapeError("submissions JSON lacks cik/name");
  const filings = asObject(object.filings, "submissions filings");
  const recent = asObject(filings.recent, "submissions filings.recent");
  const forms = asArray(recent.form, "filings.recent.form");
  const dates = asArray(recent.filingDate, "filings.recent.filingDate");
  const accessions = asArray(recent.accessionNumber, "filings.recent.accessionNumber");
  const documents = asArray(recent.primaryDocument, "filings.recent.primaryDocument");
  const reportDates = Array.isArray(recent.reportDate) ? recent.reportDate : [];
  const descriptions = Array.isArray(recent.primaryDocDescription) ? recent.primaryDocDescription : [];
  if (forms.length !== dates.length || forms.length !== accessions.length) throw new ShapeError("filings.recent arrays differ in length");
  const companyUrl = secSubmissionsUrl(cik);
  const formerNames = Array.isArray(object.formerNames)
    ? object.formerNames.map((f) => str(asObject(f, "formerNames entry").name)).filter((n): n is string => n !== null)
    : [];
  const records: LookupRecord[] = [
    {
      kind: "company",
      source: "sec_edgar",
      source_url: companyUrl,
      page_url: secCompanyPageUrl(cik),
      cik: String(cik).padStart(10, "0"),
      name,
      tickers: Array.isArray(object.tickers) ? object.tickers.map(str).filter((t): t is string => t !== null) : [],
      exchanges: Array.isArray(object.exchanges) ? object.exchanges.map(str).filter((t): t is string => t !== null) : [],
      entity_type: str(object.entityType),
      sic: str(object.sic),
      sic_description: str(object.sicDescription),
      state_of_incorporation: str(object.stateOfIncorporation),
      former_names: formerNames,
    },
  ];
  const wantedForm = form ? form.toUpperCase() : null;
  for (let i = 0; i < forms.length && records.length - 1 < limit; i++) {
    const formType = str(forms[i]);
    const accession = str(accessions[i]);
    if (!formType || !accession) continue;
    if (wantedForm && formType.toUpperCase() !== wantedForm) continue;
    records.push({
      kind: "filing",
      source: "sec_edgar",
      source_url: secFilingUrl(cik, accession, str(documents[i])),
      cik: String(cik).padStart(10, "0"),
      form: formType,
      filing_date: str(dates[i]),
      report_date: str(reportDates[i]),
      accession,
      description: str(descriptions[i]),
    });
  }
  return records;
}

/** SEC fair access: a declared contact User-Agent from env, then the user Config.md. */
export type SecUserAgent = { ok: true; userAgent: string; from: "env" | "config" } | { ok: false; reason: string };

export function secConfigPath(env: Record<string, string | undefined>): string {
  const configRoot = claudeDirFor({ ...env, CLAUDE_CONFIG_DIR: env.CLAUDE_CONFIG_DIR?.trim() ? env.CLAUDE_CONFIG_DIR : undefined }, homedir());
  return join(configRoot, "LIFEOS", "USER", "CUSTOMIZATIONS", "SKILLS", "Research", "Config.md");
}

export function parseConfigUserAgent(configText: string): string | null {
  const match = configText.match(/^\s*(?:[-*]\s*)?`?SEC_USER_AGENT`?\s*[:=]\s*(.+?)\s*$/m);
  if (!match) return null;
  const value = match[1].replace(/^[`"']+|[`"']+$/g, "").trim();
  return value === "" ? null : value;
}

export function resolveSecUserAgent(env: Record<string, string | undefined>, configText: string | null): SecUserAgent {
  const fromEnv = env.OSINT_SEC_USER_AGENT?.trim();
  const candidate = fromEnv ? { value: fromEnv, from: "env" as const } : null;
  const fromConfig = !candidate && configText !== null ? parseConfigUserAgent(configText) : null;
  const chosen = candidate ?? (fromConfig ? { value: fromConfig, from: "config" as const } : null);
  if (!chosen) return { ok: false, reason: "no declared contact User-Agent" };
  if (!chosen.value.includes("@")) return { ok: false, reason: "declared User-Agent has no contact email" };
  return { ok: true, userAgent: chosen.value, from: chosen.from };
}

export function secUserAgentHelp(env: Record<string, string | undefined>): string {
  return (
    'SEC requires a declared contact User-Agent. Set OSINT_SEC_USER_AGENT="<name or org> <contact email>", ' +
    `or add a line "SEC_USER_AGENT: <name or org> <contact email>" to ${secConfigPath(env)}.`
  );
}

// ============================================================================
// lei — GLEIF
// ============================================================================

export const GLEIF_API = "https://api.gleif.org/api/v1";
export const gleifRecordUrl = (lei: string) => `${GLEIF_API}/lei-records/${lei}`;
export const gleifPageUrl = (lei: string) => `https://search.gleif.org/#/record/${lei}`;
export const gleifSearchUrl = (name: string, size: number) =>
  `${GLEIF_API}/lei-records?filter%5Bentity.legalName%5D=${encodeURIComponent(name)}&page%5Bsize%5D=${size}`;

export function isLei(query: string): boolean {
  return /^[A-Z0-9]{18}[0-9]{2}$/.test(query.trim().toUpperCase());
}

function formatAddress(value: unknown): string | null {
  if (value === null || typeof value !== "object") return null;
  const a = value as Record<string, unknown>;
  const lines = Array.isArray(a.addressLines) ? a.addressLines.map(str).filter((l): l is string => l !== null) : [];
  const parts = [...lines, str(a.city), str(a.region), str(a.postalCode), str(a.country)].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(", ") : null;
}

export interface GleifEntity {
  lei: string;
  legalName: string;
  jurisdiction: string | null;
  entityStatus: string | null;
  registrationStatus: string | null;
  legalAddress: string | null;
  headquartersAddress: string | null;
  initialRegistrationDate: string | null;
  nextRenewalDate: string | null;
}

export function mapGleifEntity(value: unknown): GleifEntity {
  const record = asObject(value, "GLEIF lei-record");
  const lei = str(record.id);
  const attributes = asObject(record.attributes, "GLEIF attributes");
  const entity = asObject(attributes.entity, "GLEIF attributes.entity");
  const legalName = str(asObject(entity.legalName, "GLEIF entity.legalName").name);
  if (!lei || !legalName) throw new ShapeError("GLEIF lei-record lacks id or legal name");
  const registration = attributes.registration && typeof attributes.registration === "object"
    ? (attributes.registration as Record<string, unknown>)
    : {};
  return {
    lei,
    legalName,
    jurisdiction: str(entity.jurisdiction),
    entityStatus: str(entity.status),
    registrationStatus: str(registration.status),
    legalAddress: formatAddress(entity.legalAddress),
    headquartersAddress: formatAddress(entity.headquartersAddress),
    initialRegistrationDate: str(registration.initialRegistrationDate),
    nextRenewalDate: str(registration.nextRenewalDate),
  };
}

export function mapGleifRecord(json: unknown): GleifEntity {
  return mapGleifEntity(asObject(json, "GLEIF response").data);
}

export function mapGleifSearch(json: unknown): GleifEntity[] {
  return asArray(asObject(json, "GLEIF response").data, "GLEIF data").map(mapGleifEntity);
}

export function gleifEntityRecord(entity: GleifEntity, extra: Record<string, unknown> = {}): LookupRecord {
  return {
    kind: "lei_entity",
    source: "gleif",
    source_url: gleifRecordUrl(entity.lei),
    page_url: gleifPageUrl(entity.lei),
    lei: entity.lei,
    legal_name: entity.legalName,
    jurisdiction: entity.jurisdiction,
    entity_status: entity.entityStatus,
    registration_status: entity.registrationStatus,
    legal_address: entity.legalAddress,
    headquarters_address: entity.headquartersAddress,
    initial_registration_date: entity.initialRegistrationDate,
    next_renewal_date: entity.nextRenewalDate,
    ...extra,
  };
}

export type ParentRelation = "direct" | "ultimate";

export function gleifParentRecord(relation: ParentRelation, childLei: string, parent: GleifEntity, url: string): LookupRecord {
  return {
    kind: "lei_parent",
    source: "gleif",
    source_url: url,
    page_url: gleifPageUrl(parent.lei),
    relation,
    child_lei: childLei,
    lei: parent.lei,
    legal_name: parent.legalName,
    jurisdiction: parent.jurisdiction,
    entity_status: parent.entityStatus,
  };
}

export function mapGleifException(json: unknown, relation: ParentRelation, childLei: string, url: string): LookupRecord {
  const data = asObject(asObject(json, "GLEIF response").data, "GLEIF reporting exception");
  const attributes = asObject(data.attributes, "GLEIF reporting exception attributes");
  return {
    kind: "lei_parent_exception",
    source: "gleif",
    source_url: url,
    relation,
    child_lei: childLei,
    category: str(attributes.category),
    reason: str(attributes.reason),
  };
}

// ============================================================================
// courts — CourtListener
// ============================================================================

export const COURTLISTENER_BASE = "https://www.courtlistener.com";
export const courtListenerSearchUrl = (query: string) =>
  `${COURTLISTENER_BASE}/api/rest/v4/search/?q=${encodeURIComponent(query)}&type=r`;

export function mapCourtListener(json: unknown, limit: number): { total: number | null; records: LookupRecord[] } {
  const object = asObject(json, "CourtListener response");
  const results = asArray(object.results, "CourtListener results");
  const records: LookupRecord[] = [];
  for (const value of results.slice(0, limit)) {
    const row = asObject(value, "CourtListener result");
    const path = str(row.docket_absolute_url);
    const caseName = str(row.caseName);
    if (!path || !caseName) throw new ShapeError("CourtListener result lacks caseName/docket_absolute_url");
    records.push({
      kind: "docket",
      source: "courtlistener",
      source_url: path.startsWith("http") ? path : `${COURTLISTENER_BASE}${path}`,
      case_name: caseName,
      court: str(row.court),
      court_id: str(row.court_id),
      date_filed: str(row.dateFiled),
      date_terminated: str(row.dateTerminated),
      docket_number: str(row.docketNumber),
      nature_of_suit: str(row.suitNature),
    });
  }
  return { total: num(object.count), records };
}

// ============================================================================
// nonprofit — ProPublica Nonprofit Explorer
// ============================================================================

export const PROPUBLICA_API = "https://projects.propublica.org/nonprofits/api/v2";
export const nonprofitSearchUrl = (query: string) => `${PROPUBLICA_API}/search.json?q=${encodeURIComponent(query)}`;
export const nonprofitOrgUrl = (ein: string) => `${PROPUBLICA_API}/organizations/${ein}.json`;
export const nonprofitPageUrl = (ein: string) => `https://projects.propublica.org/nonprofits/organizations/${ein}`;

export function isEin(query: string): boolean {
  return /^\d{2}-?\d{7}$/.test(query.trim());
}

export function formatEin(ein: string | number): string {
  const digits = String(ein).replace(/\D/g, "").padStart(9, "0");
  return `${digits.slice(0, 2)}-${digits.slice(2)}`;
}

const FORM_TYPES: Record<number, string> = { 0: "990", 1: "990EZ", 2: "990PF" };

export function mapNonprofitSearch(json: unknown, limit: number): Array<{ ein: string; name: string; city: string | null; state: string | null; ntee: string | null }> {
  const object = asObject(json, "ProPublica search response");
  return asArray(object.organizations, "ProPublica organizations").slice(0, limit).map((value) => {
    const row = asObject(value, "ProPublica organization");
    const ein = num(row.ein);
    const name = str(row.name);
    if (ein === null || !name) throw new ShapeError("ProPublica organization lacks ein/name");
    return { ein: String(ein).padStart(9, "0"), name, city: str(row.city), state: str(row.state), ntee: str(row.ntee_code) };
  });
}

export function mapNonprofitOrg(json: unknown, limit: number): LookupRecord[] {
  const object = asObject(json, "ProPublica organization response");
  const org = asObject(object.organization, "ProPublica organization");
  const einNumber = num(org.ein);
  const name = str(org.name);
  if (einNumber === null || !name) throw new ShapeError("ProPublica organization lacks ein/name");
  const ein = String(einNumber).padStart(9, "0");
  const pageUrl = nonprofitPageUrl(ein);
  const records: LookupRecord[] = [
    {
      kind: "nonprofit",
      source: "propublica_nonprofits",
      source_url: nonprofitOrgUrl(ein),
      page_url: pageUrl,
      ein: formatEin(ein),
      name,
      city: str(org.city),
      state: str(org.state),
      ntee_code: str(org.ntee_code),
      subsection_code: str(org.subsection_code),
      ruling_date: str(org.ruling_date),
      revenue_amount: num(org.revenue_amount),
      asset_amount: num(org.asset_amount),
    },
  ];
  const withData = Array.isArray(object.filings_with_data) ? object.filings_with_data : [];
  const withoutData = Array.isArray(object.filings_without_data) ? object.filings_without_data : [];
  const filings = [...withData.map((f) => ({ f, data: true })), ...withoutData.map((f) => ({ f, data: false }))]
    .map(({ f, data }) => {
      const row = asObject(f, "ProPublica filing");
      const formCode = num(row.formtype);
      return {
        taxPeriod: num(row.tax_prd) ?? 0,
        record: {
          kind: "nonprofit_filing",
          source: "propublica_nonprofits" as const,
          source_url: str(row.pdf_url) ?? pageUrl,
          ein: formatEin(ein),
          tax_year: num(row.tax_prd_yr),
          tax_period: str(row.tax_prd),
          form: str(row.formtype_str) ?? (formCode !== null ? FORM_TYPES[formCode] ?? String(formCode) : null),
          total_revenue: data ? num(row.totrevenue) : null,
          total_expenses: data ? num(row.totfuncexpns) : null,
          total_assets_end: data ? num(row.totassetsend) : null,
          total_liabilities_end: data ? num(row.totliabend) : null,
          financials_extracted: data,
        },
      };
    })
    .sort((a, b) => b.taxPeriod - a.taxPeriod)
    .slice(0, limit)
    .map((x) => x.record);
  return [...records, ...filings];
}

// ============================================================================
// contracts — USAspending
// ============================================================================

export const USASPENDING_RECIPIENT_URL = "https://api.usaspending.gov/api/v2/recipient/";
export const USASPENDING_AWARDS_URL = "https://api.usaspending.gov/api/v2/search/spending_by_award/";
const CONTRACT_AWARD_TYPES = ["A", "B", "C", "D"];
const RECIPIENT_LEVEL: Record<string, string> = { P: "parent", C: "child", R: "recipient" };

export function recipientRequestBody(recipient: string, limit: number): Record<string, unknown> {
  return { keyword: recipient, award_type: "contracts", limit, page: 1, order: "desc", sort: "amount" };
}

export function awardsRequestBody(recipient: string, limit: number): Record<string, unknown> {
  return {
    filters: { recipient_search_text: [recipient], award_type_codes: CONTRACT_AWARD_TYPES },
    fields: ["Award ID", "Recipient Name", "Award Amount", "Awarding Agency", "Start Date", "End Date", "Description"],
    sort: "Award Amount",
    order: "desc",
    limit,
    page: 1,
  };
}

export function mapRecipients(json: unknown, limit: number): LookupRecord[] {
  const object = asObject(json, "USAspending recipient response");
  return asArray(object.results, "USAspending recipient results").slice(0, limit).map((value) => {
    const row = asObject(value, "USAspending recipient");
    const id = str(row.id);
    const name = str(row.name);
    if (!id || !name) throw new ShapeError("USAspending recipient lacks id/name");
    const level = str(row.recipient_level);
    return {
      kind: "recipient",
      source: "usaspending",
      source_url: `https://www.usaspending.gov/recipient/${encodeURIComponent(id)}/latest`,
      name,
      uei: str(row.uei),
      duns: str(row.duns),
      level: level ? RECIPIENT_LEVEL[level] ?? level : null,
      amount: num(row.amount),
    };
  });
}

export function mapAwards(json: unknown, limit: number): LookupRecord[] {
  const object = asObject(json, "USAspending award response");
  return asArray(object.results, "USAspending award results").slice(0, limit).map((value) => {
    const row = asObject(value, "USAspending award");
    const internalId = str(row.generated_internal_id);
    const awardId = str(row["Award ID"]);
    if (!internalId || !awardId) throw new ShapeError("USAspending award lacks Award ID/generated_internal_id");
    return {
      kind: "award",
      source: "usaspending",
      source_url: `https://www.usaspending.gov/award/${encodeURIComponent(internalId)}`,
      award_id: awardId,
      recipient_name: str(row["Recipient Name"]),
      award_amount: num(row["Award Amount"]),
      awarding_agency: str(row["Awarding Agency"]),
      start_date: str(row["Start Date"]),
      end_date: str(row["End Date"]),
      description: truncate(str(row.Description), 160),
    };
  });
}

// ============================================================================
// history — Wayback CDX
// ============================================================================

export const CDX_API = "https://web.archive.org/cdx/search/cdx";
export const CAPTURE_COUNT_CAP = 2000;

export interface HistoryTarget {
  /** What CDX is asked for: host[/path] with any scheme removed. */
  cdxUrl: string;
  /** Bare domain (no path) → sample with matchType=domain; URL with a path → matchType=prefix. */
  isDomain: boolean;
}

export function parseHistoryTarget(input: string): HistoryTarget | null {
  const trimmed = input.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return null;
  const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const slash = withoutScheme.indexOf("/");
  const host = (slash === -1 ? withoutScheme : withoutScheme.slice(0, slash)).replace(/:\d+$/, "").toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return null;
  const path = slash === -1 ? "" : withoutScheme.slice(slash);
  const isDomain = path === "" || path === "/";
  return { cdxUrl: isDomain ? host : `${host}${path}`, isDomain };
}

export function cdxUrl(params: Record<string, string>): string {
  return `${CDX_API}?${new URLSearchParams(params).toString()}`;
}

export function captureCountQuery(target: HistoryTarget): string {
  return cdxUrl({ url: target.cdxUrl, output: "json", fl: "timestamp,original,statuscode", limit: String(CAPTURE_COUNT_CAP) });
}

export function lastCaptureQuery(target: HistoryTarget): string {
  return cdxUrl({ url: target.cdxUrl, output: "json", fl: "timestamp,original,statuscode", limit: "-1", fastLatest: "true" });
}

export function sampleQuery(target: HistoryTarget, limit: number): string {
  return cdxUrl({
    url: target.cdxUrl,
    matchType: target.isDomain ? "domain" : "prefix",
    collapse: "urlkey",
    output: "json",
    fl: "timestamp,original,statuscode",
    limit: String(limit),
  });
}

/** CDX JSON: header row of field names, then one array per capture; `[]` when empty. */
export function mapCdxRows(json: unknown): Array<Record<string, string>> {
  const rows = asArray(json, "CDX response");
  if (rows.length === 0) return [];
  const header = asArray(rows[0], "CDX header").map((h) => {
    if (typeof h !== "string") throw new ShapeError("CDX header is not strings");
    return h;
  });
  return rows.slice(1).map((value) => {
    const row = asArray(value, "CDX row");
    const out: Record<string, string> = {};
    header.forEach((field, i) => {
      out[field] = typeof row[i] === "string" ? (row[i] as string) : String(row[i] ?? "");
    });
    return out;
  });
}

export function waybackTimestampToIso(timestamp: string): string | null {
  const m = timestamp.match(/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?$/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? "00"}:${m[5] ?? "00"}:${m[6] ?? "00"}Z`;
}

export const waybackSnapshotUrl = (timestamp: string, original: string) => `https://web.archive.org/web/${timestamp}/${original}`;

export function summarizeCaptures(
  target: HistoryTarget,
  countRows: Array<Record<string, string>>,
  lastRow: Record<string, string> | null,
  queryUrl: string,
): LookupRecord | null {
  if (countRows.length === 0) return null;
  const first = countRows[0];
  const capped = countRows.length >= CAPTURE_COUNT_CAP;
  const last = capped ? lastRow : countRows[countRows.length - 1];
  return {
    kind: "capture_summary",
    source: "wayback_cdx",
    source_url: queryUrl,
    target: target.cdxUrl,
    count_scope: "captures of this exact URL",
    capture_count: countRows.length,
    capture_count_capped: capped,
    first_capture: waybackTimestampToIso(first.timestamp ?? ""),
    first_capture_url: waybackSnapshotUrl(first.timestamp ?? "", first.original ?? target.cdxUrl),
    last_capture: last ? waybackTimestampToIso(last.timestamp ?? "") : null,
    last_capture_url: last ? waybackSnapshotUrl(last.timestamp ?? "", last.original ?? target.cdxUrl) : null,
  };
}

export function mapArchivedUrls(rows: Array<Record<string, string>>): LookupRecord[] {
  return rows
    .filter((r) => r.timestamp && r.original)
    .map((r) => ({
      kind: "archived_url",
      source: "wayback_cdx",
      source_url: waybackSnapshotUrl(r.timestamp, r.original),
      original: r.original,
      first_seen: waybackTimestampToIso(r.timestamp),
      statuscode: r.statuscode && r.statuscode !== "-" ? r.statuscode : null,
    }));
}

// ============================================================================
// fara — DOJ FARA eFile API (registrants, then each match's foreign principals)
// ============================================================================

export const FARA_API = "https://efile.fara.gov/api/v1";
export type FaraStatus = "Active" | "Terminated";
export const faraRegistrantsUrl = (status: FaraStatus) => `${FARA_API}/Registrants/json/${status}`;
export const faraPrincipalsUrl = (status: FaraStatus, regNumber: number) => `${FARA_API}/ForeignPrincipals/json/${status}/${regNumber}`;
/** FARA asks API users to stay at or under five requests per ten seconds. */
export const FARA_PACE_MS = 2100;

export interface FaraRegistrant {
  reg_number: number;
  name: string;
  status: FaraStatus;
  registration_date: string | null;
  termination_date: string | null;
  city: string | null;
  state: string | null;
}

/** FARA returns ROW as an array, a single object when there is one row, or "" when there are none. */
function faraRows(value: unknown, what: string): unknown[] {
  if (value === "" || value === undefined || value === null) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "object") return [value];
  throw new ShapeError(`${what}: ROW is neither a list nor a record`);
}

/** FARA registrant dates are MM/DD/YYYY; foreign-principal dates are ISO timestamps. */
export function faraDate(value: unknown): string | null {
  const text = str(value);
  if (!text) return null;
  const us = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
  if (us) return `${us[3]}-${us[1]}-${us[2]}`;
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return iso ? iso[1] : text;
}

export function mapFaraRegistrants(json: unknown, status: FaraStatus): FaraRegistrant[] {
  const root = asObject(json, "FARA registrants");
  const key = status === "Active" ? "REGISTRANTS_ACTIVE" : "REGISTRANTS_TERMINATED";
  if (!(key in root)) throw new ShapeError(`FARA registrants: missing ${key}`);
  const wrapper = root[key];
  const rows = wrapper === "" ? [] : faraRows(asObject(wrapper, key).ROW, key);
  return rows.map((row) => {
    const r = asObject(row, "FARA registrant row");
    const reg = num(r.Registration_Number);
    const name = str(r.Name);
    if (reg === null || !name) throw new ShapeError("FARA registrant row without Registration_Number or Name");
    return {
      reg_number: reg,
      name,
      status,
      registration_date: faraDate(r.Registration_Date),
      termination_date: faraDate(r.Termination_Date),
      city: str(r.City),
      state: str(r.State),
    };
  });
}

export function mapFaraPrincipals(json: unknown, status: FaraStatus, regNumber: number): LookupRecord[] {
  const root = asObject(json, "FARA foreign principals");
  if (!("ROWSET" in root)) throw new ShapeError("FARA foreign principals: missing ROWSET");
  const rowset = root.ROWSET;
  const rows = rowset === "" ? [] : faraRows(asObject(rowset, "ROWSET").ROW, "ROWSET");
  return rows.map((row) => {
    const r = asObject(row, "FARA foreign principal row");
    return {
      kind: "fara_principal",
      source: "fara_efile" as const,
      source_url: faraPrincipalsUrl(status, regNumber),
      reg_number: regNumber,
      registrant: str(r.REGISTRANT_NAME),
      foreign_principal: str(r.FP_NAME),
      country: str(r.COUNTRY_NAME),
      principal_registered: faraDate(r.FP_REG_DATE),
      principal_terminated: faraDate(r.TERMINATION_DATE),
      status,
    };
  });
}

/** Registrants scored against the query; an active registration wins over a terminated one with the same number. */
export function matchFaraRegistrants(query: string, registrants: readonly FaraRegistrant[], threshold: number, limit: number): Array<FaraRegistrant & { score: number }> {
  const queryTokens = nameTokens(query);
  const best = new Map<number, FaraRegistrant & { score: number }>();
  for (const r of registrants) {
    const score = nameScore(queryTokens, nameTokens(r.name));
    if (score < threshold) continue;
    const prior = best.get(r.reg_number);
    if (!prior || score > prior.score || (score === prior.score && r.status === "Active")) best.set(r.reg_number, { ...r, score });
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

const faraRegistrantsValidator = (status: FaraStatus) => (text: string) => void mapFaraRegistrants(parseJson(text, "FARA registrants"), status);

// ============================================================================
// Day cache under the OS temp dir (SDN list, SEC tickers)
// ============================================================================

export const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface CacheDeps {
  dir: string;
  now: () => number;
  maxAgeMs: number;
}

const CACHE_NAME = /^[a-z0-9][a-z0-9_.-]*$/;

export function readCache(name: string, deps: CacheDeps): { text: string; fetchedAt: Date } | null {
  if (!CACHE_NAME.test(name)) return null;
  const file = join(deps.dir, name);
  if (!existsSync(file)) return null;
  const mtime = statSync(file).mtimeMs;
  if (deps.now() - mtime > deps.maxAgeMs) return null;
  return { text: readFileSync(file, "utf8"), fetchedAt: new Date(mtime) };
}

/** Atomic write (temp file + rename) confined to the cache dir. */
export function writeCache(name: string, text: string, deps: CacheDeps): void {
  invariant(CACHE_NAME.test(name), `cache name must be a bare file name, got ${JSON.stringify(name)}`);
  invariant(text.length > 0, `refusing to cache an empty body for ${name}`);
  mkdirSync(deps.dir, { recursive: true });
  const realDir = realpathSync(deps.dir);
  const file = join(realDir, name);
  invariant(dirname(file) === realDir, `cache file ${file} escapes cache dir ${realDir}`);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, file);
}

// ============================================================================
// Runtime context and per-source requesters
// ============================================================================

export const GENERIC_USER_AGENT = "OsintLookup/1.0 (keyless public-records lookup CLI; one request at a time)";

export const SOURCE_TIMEOUT_MS: Record<SourceId, number> = {
  ofac_sdn: 60_000,
  sec_edgar: 20_000,
  gleif: 20_000,
  courtlistener: 20_000,
  propublica_nonprofits: 20_000,
  usaspending: 30_000,
  wayback_cdx: 60_000,
  fara_efile: 40_000,
};

export interface LookupContext {
  fetchImpl: FetchLike;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  env: Record<string, string | undefined>;
  cache: CacheDeps;
  readConfig: (path: string) => string | null;
  timeoutOverrideMs: number | null;
}

export function defaultContext(timeoutOverrideMs: number | null): LookupContext {
  return {
    fetchImpl: (input, init) => fetch(input, init),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
    env: process.env,
    cache: { dir: join(tmpdir(), "osint-lookup-cache"), now: () => Date.now(), maxAgeMs: CACHE_MAX_AGE_MS },
    readConfig: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
    timeoutOverrideMs,
  };
}

function httpDeps(source: SourceId, ctx: LookupContext, userAgent: string = GENERIC_USER_AGENT): HttpDeps {
  return {
    fetchImpl: ctx.fetchImpl,
    sleep: ctx.sleep,
    timeoutMs: ctx.timeoutOverrideMs ?? SOURCE_TIMEOUT_MS[source],
    userAgent,
  };
}

/** Fetch through the day cache; the body is validated before it is cached. */
async function fetchCached(
  url: string,
  cacheName: string,
  deps: HttpDeps,
  ctx: LookupContext,
  refresh: boolean,
  validate: (text: string) => void,
): Promise<{ ok: true; text: string; fetchedAt: Date; fromCache: boolean } | { ok: false; reason: string }> {
  if (!refresh) {
    const cached = readCache(cacheName, ctx.cache);
    if (cached) {
      try {
        validate(cached.text);
        return { ok: true, text: cached.text, fetchedAt: cached.fetchedAt, fromCache: true };
      } catch (error) {
        if (!(error instanceof ShapeError)) throw error;
        // A corrupt cached copy falls through to a fresh download.
      }
    }
  }
  const response = await politeRequest(url, deps);
  if (response.kind === "failed") return { ok: false, reason: response.reason };
  if (response.kind === "not_found") return { ok: false, reason: "HTTP 404" };
  try {
    validate(response.text);
  } catch (error) {
    if (error instanceof ShapeError) return { ok: false, reason: `unexpected response shape: ${error.message}` };
    throw error;
  }
  writeCache(cacheName, response.text, ctx.cache);
  return { ok: true, text: response.text, fetchedAt: ctx.now(), fromCache: false };
}

/** Run a mapper; a ShapeError becomes a NOT CHECKED reason, anything else propagates. */
function mapOrReason<T>(fn: () => T): { ok: true; value: T } | { ok: false; reason: string } {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    if (error instanceof ShapeError) return { ok: false, reason: `unexpected response shape: ${error.message}` };
    throw error;
  }
}

// ============================================================================
// Command runners
// ============================================================================

export interface RunOptions {
  limit: number;
  threshold: number;
  form: string | null;
  refresh: boolean;
}

const SANCTIONS_CAVEAT =
  "Candidates only: a name match is not an identity match. Confirm date of birth, nationality and identifiers in the SDN entry before treating any candidate as the person or entity.";

export async function runSanctions(query: string, options: RunOptions, ctx: LookupContext): Promise<CommandResult> {
  const deps = httpDeps("ofac_sdn", ctx);
  const notes: string[] = [SANCTIONS_CAVEAT, "Covers the SDN list only, not OFAC's consolidated non-SDN lists."];
  const sdn = await fetchCached(SDN_CSV_URL, "sdn.csv", deps, ctx, options.refresh, (t) => void parseSdnCsv(t));
  if (!sdn.ok) {
    return buildResult("sanctions", query, { checked: [], notChecked: [notChecked("ofac_sdn", sdn.reason)], records: [], notes }, ctx.now());
  }
  const entries = parseSdnCsv(sdn.text);
  const missing: NotChecked[] = [];
  let aliases: SdnAlias[] = [];
  const alt = await fetchCached(SDN_ALT_CSV_URL, "sdn-alt.csv", deps, ctx, options.refresh, (t) => void parseAltCsv(t));
  if (alt.ok) aliases = parseAltCsv(alt.text);
  else missing.push(notChecked("ofac_sdn", alt.reason, "aliases"));
  notes.push(`SDN list copy fetched ${sdn.fetchedAt.toISOString()} (${entries.length} entries, ${aliases.length} aliases); match threshold ${options.threshold}.`);
  const records = matchSanctions(query, entries, aliases, options.threshold, options.limit);
  return buildResult("sanctions", query, { checked: ["ofac_sdn"], notChecked: missing, records, notes }, ctx.now());
}

export async function runSec(query: string, options: RunOptions, ctx: LookupContext): Promise<CommandResult> {
  const ua = resolveSecUserAgent(ctx.env, ctx.readConfig(secConfigPath(ctx.env)));
  if (!ua.ok) {
    return buildResult(
      "sec",
      query,
      { checked: [], notChecked: [notChecked("sec_edgar", ua.reason)], records: [], notes: [secUserAgentHelp(ctx.env)] },
      ctx.now(),
    );
  }
  const deps = httpDeps("sec_edgar", ctx, ua.userAgent);
  const notes: string[] = [];
  const records: LookupRecord[] = [];
  let cik: number;
  if (isCik(query)) {
    cik = Number(query.trim());
  } else {
    const tickers = await fetchCached(SEC_TICKERS_URL, "sec-company-tickers.json", deps, ctx, options.refresh, (t) =>
      void mapSecTickers(parseJson(t, "company_tickers.json")),
    );
    if (!tickers.ok) {
      return buildResult("sec", query, { checked: [], notChecked: [notChecked("sec_edgar", tickers.reason)], records: [], notes }, ctx.now());
    }
    const resolution = resolveSecQuery(query, mapSecTickers(parseJson(tickers.text, "company_tickers.json")));
    if (resolution.kind === "name") {
      if (resolution.candidates.length === 0) {
        notes.push("No ticker or company-name match in company_tickers.json (it lists companies with a ticker; pass a CIK for other filers).");
        return buildResult("sec", query, { checked: ["sec_edgar"], notChecked: [], records: [], notes }, ctx.now());
      }
      cik = resolution.candidates[0].cik;
      notes.push(`Resolved by fuzzy name match to "${resolution.candidates[0].title}" (score ${resolution.candidates[0].score}); other candidates listed as company_candidate.`);
      for (const c of resolution.candidates.slice(1)) {
        records.push({
          kind: "company_candidate",
          source: "sec_edgar",
          source_url: SEC_TICKERS_URL,
          page_url: secCompanyPageUrl(c.cik),
          score: c.score,
          cik: String(c.cik).padStart(10, "0"),
          ticker: c.ticker,
          title: c.title,
        });
      }
    } else {
      cik = resolution.cik;
    }
  }
  const url = secSubmissionsUrl(cik);
  const response = await politeRequest(url, deps);
  if (response.kind === "failed") {
    return buildResult("sec", query, { checked: [], notChecked: [notChecked("sec_edgar", response.reason)], records: [], notes }, ctx.now());
  }
  if (response.kind === "not_found") {
    notes.push(`No EDGAR filer with CIK ${cik}.`);
    return buildResult("sec", query, { checked: ["sec_edgar"], notChecked: [], records: [], notes }, ctx.now());
  }
  const mapped = mapOrReason(() => mapSecSubmissions(parseJson(response.text, "submissions JSON"), options.limit, options.form));
  if (!mapped.ok) {
    return buildResult("sec", query, { checked: [], notChecked: [notChecked("sec_edgar", mapped.reason)], records: [], notes }, ctx.now());
  }
  return buildResult("sec", query, { checked: ["sec_edgar"], notChecked: [], records: [...mapped.value, ...records], notes }, ctx.now());
}

async function fetchParent(
  relation: ParentRelation,
  childLei: string,
  deps: HttpDeps,
): Promise<{ ok: true; record: LookupRecord } | { ok: false; reason: string }> {
  const parentUrl = `${gleifRecordUrl(childLei)}/${relation}-parent`;
  const parent = await politeRequest(parentUrl, deps);
  if (parent.kind === "failed") return { ok: false, reason: parent.reason };
  if (parent.kind === "ok") {
    const mapped = mapOrReason(() => mapGleifRecord(parseJson(parent.text, "GLEIF parent")));
    return mapped.ok ? { ok: true, record: gleifParentRecord(relation, childLei, mapped.value, parentUrl) } : mapped;
  }
  const exceptionUrl = `${gleifRecordUrl(childLei)}/${relation}-parent-reporting-exception`;
  const exception = await politeRequest(exceptionUrl, deps);
  if (exception.kind === "failed") return { ok: false, reason: exception.reason };
  if (exception.kind === "ok") {
    const mapped = mapOrReason(() => mapGleifException(parseJson(exception.text, "GLEIF exception"), relation, childLei, exceptionUrl));
    return mapped.ok ? { ok: true, record: mapped.value } : mapped;
  }
  return {
    ok: true,
    record: {
      kind: "lei_parent_none",
      source: "gleif",
      source_url: parentUrl,
      relation,
      child_lei: childLei,
      note: "no parent and no reporting exception on file",
    },
  };
}

export async function runLei(query: string, options: RunOptions, ctx: LookupContext): Promise<CommandResult> {
  const deps = httpDeps("gleif", ctx);
  const notes: string[] = [];
  let entities: Array<{ entity: GleifEntity; score: number | null }>;
  if (isLei(query)) {
    const lei = query.trim().toUpperCase();
    const response = await politeRequest(gleifRecordUrl(lei), deps);
    if (response.kind === "failed") {
      return buildResult("lei", query, { checked: [], notChecked: [notChecked("gleif", response.reason)], records: [], notes }, ctx.now());
    }
    if (response.kind === "not_found") {
      notes.push(`No LEI record ${lei}.`);
      return buildResult("lei", query, { checked: ["gleif"], notChecked: [], records: [], notes }, ctx.now());
    }
    const mapped = mapOrReason(() => mapGleifRecord(parseJson(response.text, "GLEIF record")));
    if (!mapped.ok) {
      return buildResult("lei", query, { checked: [], notChecked: [notChecked("gleif", mapped.reason)], records: [], notes }, ctx.now());
    }
    entities = [{ entity: mapped.value, score: null }];
  } else {
    const response = await politeRequest(gleifSearchUrl(query.trim(), options.limit), deps);
    if (response.kind !== "ok") {
      const reason = response.kind === "failed" ? response.reason : "HTTP 404";
      return buildResult("lei", query, { checked: [], notChecked: [notChecked("gleif", reason)], records: [], notes }, ctx.now());
    }
    const mapped = mapOrReason(() => mapGleifSearch(parseJson(response.text, "GLEIF search")));
    if (!mapped.ok) {
      return buildResult("lei", query, { checked: [], notChecked: [notChecked("gleif", mapped.reason)], records: [], notes }, ctx.now());
    }
    const queryTokens = nameTokens(query);
    entities = mapped.value
      .map((entity) => ({ entity, score: nameScore(queryTokens, nameTokens(entity.legalName)) }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    if (entities.length > 1) notes.push("Only the top match's parent chain is walked; run `lei <LEI>` for another entity.");
  }
  if (entities.length === 0) {
    return buildResult("lei", query, { checked: ["gleif"], notChecked: [], records: [], notes }, ctx.now());
  }
  const records: LookupRecord[] = entities.map(({ entity, score }) => gleifEntityRecord(entity, score === null ? {} : { name_score: score }));
  const missing: NotChecked[] = [];
  const top = entities[0].entity.lei;
  for (const relation of ["direct", "ultimate"] as const) {
    const parent = await fetchParent(relation, top, deps);
    if (parent.ok) records.push(parent.record);
    else missing.push(notChecked("gleif", parent.reason, `${relation} parent`));
  }
  return buildResult("lei", query, { checked: ["gleif"], notChecked: missing, records, notes }, ctx.now());
}

export async function runCourts(query: string, options: RunOptions, ctx: LookupContext): Promise<CommandResult> {
  const deps = httpDeps("courtlistener", ctx);
  const response = await politeRequest(courtListenerSearchUrl(query.trim()), deps);
  if (response.kind !== "ok") {
    const reason = response.kind === "failed" ? response.reason : "HTTP 404";
    return buildResult("courts", query, { checked: [], notChecked: [notChecked("courtlistener", reason)], records: [], notes: [] }, ctx.now());
  }
  const mapped = mapOrReason(() => mapCourtListener(parseJson(response.text, "CourtListener response"), options.limit));
  if (!mapped.ok) {
    return buildResult("courts", query, { checked: [], notChecked: [notChecked("courtlistener", mapped.reason)], records: [], notes: [] }, ctx.now());
  }
  const notes = [
    `CourtListener reports ${mapped.value.total ?? "an unknown number of"} matching RECAP dockets; showing ${mapped.value.records.length} by relevance.`,
    "A party-name hit is not proof the docket concerns the same person or entity.",
  ];
  return buildResult("courts", query, { checked: ["courtlistener"], notChecked: [], records: mapped.value.records, notes }, ctx.now());
}

export async function runNonprofit(query: string, options: RunOptions, ctx: LookupContext): Promise<CommandResult> {
  const deps = httpDeps("propublica_nonprofits", ctx);
  const notes: string[] = [];
  const candidates: LookupRecord[] = [];
  let ein: string;
  if (isEin(query)) {
    ein = query.trim().replace("-", "");
  } else {
    const response = await politeRequest(nonprofitSearchUrl(query.trim()), deps);
    if (response.kind === "failed") {
      return buildResult("nonprofit", query, { checked: [], notChecked: [notChecked("propublica_nonprofits", response.reason)], records: [], notes }, ctx.now());
    }
    // The search endpoint answers 404 with a JSON body (total_results 0) when nothing matches.
    const mapped = mapOrReason(() => mapNonprofitSearch(parseJson(response.text, "ProPublica search"), options.limit));
    if (!mapped.ok) {
      return buildResult("nonprofit", query, { checked: [], notChecked: [notChecked("propublica_nonprofits", mapped.reason)], records: [], notes }, ctx.now());
    }
    if (mapped.value.length === 0) {
      return buildResult("nonprofit", query, { checked: ["propublica_nonprofits"], notChecked: [], records: [], notes }, ctx.now());
    }
    ein = mapped.value[0].ein;
    notes.push(`Resolved to the top search hit "${mapped.value[0].name}"; other hits listed as nonprofit_candidate.`);
    for (const c of mapped.value.slice(1)) {
      candidates.push({
        kind: "nonprofit_candidate",
        source: "propublica_nonprofits",
        source_url: nonprofitSearchUrl(query.trim()),
        page_url: nonprofitPageUrl(c.ein),
        ein: formatEin(c.ein),
        name: c.name,
        city: c.city,
        state: c.state,
        ntee_code: c.ntee,
      });
    }
  }
  const response = await politeRequest(nonprofitOrgUrl(ein), deps);
  if (response.kind === "failed") {
    return buildResult("nonprofit", query, { checked: [], notChecked: [notChecked("propublica_nonprofits", response.reason)], records: candidates, notes }, ctx.now());
  }
  if (response.kind === "not_found") {
    notes.push(`No organization with EIN ${formatEin(ein)}.`);
    return buildResult("nonprofit", query, { checked: ["propublica_nonprofits"], notChecked: [], records: candidates, notes }, ctx.now());
  }
  const mapped = mapOrReason(() => mapNonprofitOrg(parseJson(response.text, "ProPublica organization"), options.limit));
  if (!mapped.ok) {
    return buildResult("nonprofit", query, { checked: [], notChecked: [notChecked("propublica_nonprofits", mapped.reason)], records: candidates, notes }, ctx.now());
  }
  return buildResult("nonprofit", query, { checked: ["propublica_nonprofits"], notChecked: [], records: [...mapped.value, ...candidates], notes }, ctx.now());
}

export async function runContracts(query: string, options: RunOptions, ctx: LookupContext): Promise<CommandResult> {
  const deps = httpDeps("usaspending", ctx);
  const recipient = query.trim();
  const notes = [
    "Recipient amount is USAspending's recipient-list figure for contracts; its API contract does not state the period it covers.",
    "award_amount is USAspending's 'Award Amount' field for each contract award.",
  ];
  const records: LookupRecord[] = [];
  const missing: NotChecked[] = [];
  let anyChecked = false;
  const parts: Array<{ scope: string; url: string; body: unknown; map: (json: unknown) => LookupRecord[] }> = [
    { scope: "recipients", url: USASPENDING_RECIPIENT_URL, body: recipientRequestBody(recipient, options.limit), map: (j) => mapRecipients(j, options.limit) },
    { scope: "awards", url: USASPENDING_AWARDS_URL, body: awardsRequestBody(recipient, options.limit), map: (j) => mapAwards(j, options.limit) },
  ];
  for (const part of parts) {
    const response = await politeRequest(part.url, deps, { method: "POST", jsonBody: part.body });
    if (response.kind !== "ok") {
      missing.push(notChecked("usaspending", response.kind === "failed" ? response.reason : "HTTP 404", part.scope));
      continue;
    }
    const mapped = mapOrReason(() => part.map(parseJson(response.text, `USAspending ${part.scope}`)));
    if (!mapped.ok) {
      missing.push(notChecked("usaspending", mapped.reason, part.scope));
      continue;
    }
    anyChecked = true;
    records.push(...mapped.value);
  }
  return buildResult("contracts", query, { checked: anyChecked ? ["usaspending"] : [], notChecked: missing, records, notes }, ctx.now());
}

export async function runHistory(query: string, options: RunOptions, ctx: LookupContext): Promise<CommandResult> {
  const target = parseHistoryTarget(query);
  if (target === null) throw new Error(`runHistory called with "${query}", which parseCli rejects as a history target`);
  const deps = httpDeps("wayback_cdx", ctx);
  const records: LookupRecord[] = [];
  const missing: NotChecked[] = [];
  const notes: string[] = [];
  let anyChecked = false;

  const countUrl = captureCountQuery(target);
  const count = await politeRequest(countUrl, deps);
  let countRows: Array<Record<string, string>> | null = null;
  if (count.kind === "ok") {
    const mapped = mapOrReason(() => mapCdxRows(parseJson(count.text, "CDX response")));
    if (mapped.ok) countRows = mapped.value;
    else missing.push(notChecked("wayback_cdx", mapped.reason, "capture count"));
  } else {
    missing.push(notChecked("wayback_cdx", count.kind === "failed" ? count.reason : "HTTP 404", "capture count"));
  }
  if (countRows !== null) {
    anyChecked = true;
    let lastRow: Record<string, string> | null = null;
    if (countRows.length >= CAPTURE_COUNT_CAP) {
      notes.push(`Capture count stopped at the ${CAPTURE_COUNT_CAP} cap; the true count is at least that.`);
      const last = await politeRequest(lastCaptureQuery(target), deps);
      const lastRows = last.kind === "ok" ? mapOrReason(() => mapCdxRows(parseJson(last.text, "CDX response"))) : null;
      if (lastRows && lastRows.ok && lastRows.value.length > 0) lastRow = lastRows.value[lastRows.value.length - 1];
      else missing.push(notChecked("wayback_cdx", last.kind === "failed" ? last.reason : lastRows && !lastRows.ok ? lastRows.reason : "no latest capture returned", "last capture"));
    }
    const summary = summarizeCaptures(target, countRows, lastRow, countUrl);
    if (summary) records.push(summary);
    else notes.push(`No captures of the exact URL ${target.cdxUrl}.`);
  }

  const sampleUrl = sampleQuery(target, options.limit);
  const sample = await politeRequest(sampleUrl, deps);
  if (sample.kind === "ok") {
    const mapped = mapOrReason(() => mapCdxRows(parseJson(sample.text, "CDX response")));
    if (mapped.ok) {
      anyChecked = true;
      records.push(...mapArchivedUrls(mapped.value));
      notes.push(`archived_url rows are the first ${options.limit} distinct URLs ${target.isDomain ? "under the domain and its subdomains" : "under this URL prefix"}, in CDX key order (not a random sample).`);
    } else missing.push(notChecked("wayback_cdx", mapped.reason, "URL sample"));
  } else {
    missing.push(notChecked("wayback_cdx", sample.kind === "failed" ? sample.reason : "HTTP 404", "URL sample"));
  }
  return buildResult("history", query, { checked: anyChecked ? ["wayback_cdx"] : [], notChecked: missing, records, notes }, ctx.now());
}

export async function runFara(query: string, options: RunOptions, ctx: LookupContext): Promise<CommandResult> {
  const deps = httpDeps("fara_efile", ctx);
  const notes = [
    "Matches registrant names (the agents who file), not foreign-principal names; a principal-name search is not covered by FARA's API.",
    "A name match is not an identity match: confirm the registration number and address before treating a registrant as the entity you mean.",
  ];
  const missing: NotChecked[] = [];
  const registrants: FaraRegistrant[] = [];
  let anyChecked = false;
  for (const status of ["Active", "Terminated"] as const) {
    if (anyChecked || missing.length > 0) await ctx.sleep(FARA_PACE_MS);
    const list = await fetchCached(faraRegistrantsUrl(status), `fara-registrants-${status.toLowerCase()}.json`, deps, ctx, options.refresh, faraRegistrantsValidator(status));
    if (!list.ok) {
      missing.push(notChecked("fara_efile", list.reason, `${status.toLowerCase()} registrants`));
      continue;
    }
    anyChecked = true;
    registrants.push(...mapFaraRegistrants(parseJson(list.text, "FARA registrants"), status));
  }
  if (!anyChecked) return buildResult("fara", query, { checked: [], notChecked: missing, records: [], notes }, ctx.now());
  const matches = matchFaraRegistrants(query, registrants, options.threshold, options.limit);
  notes.push(`${registrants.length} registrants searched; match threshold ${options.threshold}.`);
  const records: LookupRecord[] = [];
  for (const m of matches) {
    records.push({
      kind: "fara_registrant",
      source: "fara_efile",
      source_url: faraRegistrantsUrl(m.status),
      score: m.score,
      reg_number: m.reg_number,
      name: m.name,
      status: m.status,
      registration_date: m.registration_date,
      termination_date: m.termination_date,
      city: m.city,
      state: m.state,
    });
    for (const status of ["Active", "Terminated"] as const) {
      await ctx.sleep(FARA_PACE_MS);
      const response = await politeRequest(faraPrincipalsUrl(status, m.reg_number), deps);
      if (response.kind !== "ok") {
        missing.push(notChecked("fara_efile", response.kind === "failed" ? response.reason : "HTTP 404", `${status.toLowerCase()} principals of #${m.reg_number}`));
        continue;
      }
      const mapped = mapOrReason(() => mapFaraPrincipals(parseJson(response.text, "FARA foreign principals"), status, m.reg_number));
      if (!mapped.ok) {
        missing.push(notChecked("fara_efile", mapped.reason, `${status.toLowerCase()} principals of #${m.reg_number}`));
        continue;
      }
      records.push(...mapped.value);
    }
  }
  return buildResult("fara", query, { checked: ["fara_efile"], notChecked: missing, records, notes }, ctx.now());
}

export const RUNNERS: Record<CommandName, (query: string, options: RunOptions, ctx: LookupContext) => Promise<CommandResult>> = {
  sanctions: runSanctions,
  sec: runSec,
  lei: runLei,
  courts: runCourts,
  nonprofit: runNonprofit,
  contracts: runContracts,
  history: runHistory,
  fara: runFara,
};

// ============================================================================
// CLI parsing (pure)
// ============================================================================

export type Cli =
  | { kind: "help"; json: boolean }
  | {
      kind: "command";
      command: CommandName;
      query: string;
      json: boolean;
      timeoutMs: number | null;
      options: RunOptions;
    };

export type ParseOutcome = { ok: true; cli: Cli } | { ok: false; error: string; json: boolean };

export const DEFAULT_THRESHOLD = 80;
const MAX_QUERY_LENGTH = 200;

function isCommand(value: string): value is CommandName {
  return (COMMANDS as readonly string[]).includes(value);
}

export function parseCli(argv: readonly string[]): ParseOutcome {
  const wantsJson = argv.includes("--json");
  let parsed: ReturnType<typeof nodeParseArgs>;
  try {
    parsed = nodeParseArgs({
      args: [...argv],
      options: {
        json: { type: "boolean", default: false },
        limit: { type: "string" },
        timeout: { type: "string" },
        threshold: { type: "string" },
        form: { type: "string" },
        refresh: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), json: wantsJson };
  }
  const values = parsed.values as Record<string, string | boolean | undefined>;
  const json = values.json === true;
  const [first, ...rest] = parsed.positionals;
  if (values.help === true || first === undefined || first === "help") return { ok: true, cli: { kind: "help", json } };
  if (!isCommand(first)) return { ok: false, error: `unknown command "${first}"; expected one of ${COMMANDS.join(", ")}`, json };
  const command = first;
  const query = rest.join(" ").trim();
  if (query === "") return { ok: false, error: `${command} needs a query`, json };
  if (query.length > MAX_QUERY_LENGTH) return { ok: false, error: `query longer than ${MAX_QUERY_LENGTH} characters`, json };

  const intFlag = (name: string, min: number, max: number): number | null | string => {
    const raw = values[name];
    if (raw === undefined) return null;
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return `--${name} must be a whole number`;
    const n = Number(raw);
    if (n < min || n > max) return `--${name} must be between ${min} and ${max}`;
    return n;
  };
  const limit = intFlag("limit", 1, 100);
  if (typeof limit === "string") return { ok: false, error: limit, json };
  const timeout = intFlag("timeout", 1, 300);
  if (typeof timeout === "string") return { ok: false, error: timeout, json };
  const threshold = intFlag("threshold", 50, 100);
  if (typeof threshold === "string") return { ok: false, error: threshold, json };
  if (threshold !== null && command !== "sanctions" && command !== "fara") return { ok: false, error: "--threshold applies only to sanctions and fara", json };
  const form = typeof values.form === "string" ? values.form.trim() : null;
  if (form !== null && command !== "sec") return { ok: false, error: "--form applies only to sec", json };
  if (form !== null && !/^[A-Za-z0-9/\- ]{1,20}$/.test(form)) return { ok: false, error: "--form must be a form type such as 10-K", json };
  if (values.refresh === true && command !== "sanctions" && command !== "sec" && command !== "fara") {
    return { ok: false, error: "--refresh applies only to sanctions, sec and fara (the cached sources)", json };
  }

  if ((command === "sanctions" || command === "lei" || command === "nonprofit" || command === "contracts" || command === "fara") && nameTokens(query).length === 0) {
    return { ok: false, error: "query has no Latin letters or digits after normalisation", json };
  }
  if (command === "sanctions" && normalizeName(query).replace(/ /g, "").length < 2) {
    return { ok: false, error: "sanctions query needs at least two letters or digits", json };
  }
  if (command === "history" && parseHistoryTarget(query) === null) {
    return { ok: false, error: "history needs a URL or domain such as example.com or https://example.com/page", json };
  }

  return {
    ok: true,
    cli: {
      kind: "command",
      command,
      query,
      json,
      timeoutMs: timeout === null ? null : timeout * 1000,
      options: {
        limit: limit ?? DEFAULT_LIMIT[command],
        threshold: threshold ?? DEFAULT_THRESHOLD,
        form,
        refresh: values.refresh === true,
      },
    },
  };
}

// ============================================================================
// Catalog and output
// ============================================================================

export function helpCatalog(): Record<string, unknown> {
  const command = (
    name: CommandName,
    args: string,
    description: string,
    endpoints: string[],
    flags: string[],
  ) => ({ name, usage: `OsintLookup.ts ${name} ${args} [flags]`, description, source: SOURCE_LABEL[COMMAND_SOURCE[name]], endpoints, flags, default_limit: DEFAULT_LIMIT[name] });
  return {
    tool: "OsintLookup.ts",
    version: "1.0.0",
    description: "Keyless public-records lookups. Every record carries source_url; a failed source is NOT CHECKED, never an empty clean result.",
    commands: [
      command("sanctions", "<name>", "Fuzzy-match a name against OFAC SDN primary names and aliases; returns candidates with score, programs and SDN entry id, never an identity claim.", [SDN_CSV_URL, SDN_ALT_CSV_URL], ["--limit", "--threshold", "--refresh", "--timeout", "--json"]),
      command("sec", "<company|ticker|CIK>", "Resolve an EDGAR filer and list recent filings with form, date and URL. Needs a declared contact User-Agent (OSINT_SEC_USER_AGENT or SEC_USER_AGENT in the user Config.md).", [SEC_TICKERS_URL, "https://data.sec.gov/submissions/CIK##########.json"], ["--limit", "--form", "--refresh", "--timeout", "--json"]),
      command("lei", "<name|LEI>", "GLEIF entity record(s) and the top match's direct and ultimate parent (or the reporting exception).", [`${GLEIF_API}/lei-records?filter[entity.legalName]=…`, `${GLEIF_API}/lei-records/{lei}/{direct,ultimate}-parent`, `${GLEIF_API}/lei-records/{lei}/{direct,ultimate}-parent-reporting-exception`], ["--limit", "--timeout", "--json"]),
      command("courts", "<query>", "CourtListener RECAP docket search: case name, court, date filed, docket URL.", [`${COURTLISTENER_BASE}/api/rest/v4/search/?type=r&q=…`], ["--limit", "--timeout", "--json"]),
      command("nonprofit", "<name|EIN>", "ProPublica Nonprofit Explorer: EIN, name and latest Form 990 filings with revenue and expenses.", [`${PROPUBLICA_API}/search.json?q=…`, `${PROPUBLICA_API}/organizations/{ein}.json`], ["--limit", "--timeout", "--json"]),
      command("contracts", "<recipient>", "USAspending contract recipients with amounts and the largest contract awards with URLs.", [USASPENDING_RECIPIENT_URL, USASPENDING_AWARDS_URL], ["--limit", "--timeout", "--json"]),
      command("history", "<url|domain>", "Wayback CDX: capture count (capped), first and last capture, and a sample of distinct archived URLs.", [CDX_API], ["--limit", "--timeout", "--json"]),
      command("fara", "<registrant name>", "DOJ FARA registrants (active and terminated) matching the name, with each match's foreign principals, countries and dates. Registrant names only; candidates, never identifications.", [faraRegistrantsUrl("Active"), faraRegistrantsUrl("Terminated"), `${FARA_API}/ForeignPrincipals/json/{Active,Terminated}/{reg_number}`], ["--limit", "--threshold", "--refresh", "--timeout", "--json"]),
    ],
    flags: {
      "--json": "one JSON object on stdout",
      "--limit N": "records per list (1-100; per-command default)",
      "--timeout S": "per-request timeout in seconds (1-300), overriding the per-source default",
      "--threshold N": "sanctions and fara: minimum match score 50-100 (default 80)",
      "--form F": "sec only: keep filings of this form type (e.g. 10-K)",
      "--refresh": "sanctions, sec and fara: bypass the one-day cache",
    },
    exit_codes: { "0": "results", "1": "no results (every source checked)", "2": "usage error", "3": "source unavailable (nothing found and a source NOT CHECKED)", "70": "internal error" },
    env: { OSINT_SEC_USER_AGENT: "SEC contact User-Agent, e.g. \"<name or org> <contact email>\"", CLAUDE_CONFIG_DIR: "config root for the optional user Config.md (default ~/.claude)" },
  };
}

export const USAGE = `OsintLookup.ts — keyless public-records lookups

Usage:
  bun OsintLookup.ts <command> <query> [--json] [--limit N] [--timeout S]
  bun OsintLookup.ts help [--json]

Commands:
  sanctions <name>            OFAC SDN candidates (fuzzy; --threshold N, --refresh)
  sec <company|ticker|CIK>    SEC EDGAR filer + recent filings (--form 10-K, --refresh)
  lei <name|LEI>              GLEIF entity + direct/ultimate parent
  courts <query>              CourtListener RECAP dockets
  nonprofit <name|EIN>        ProPublica Nonprofit Explorer filings
  contracts <recipient>       USAspending contract recipients and awards
  history <url|domain>        Wayback CDX capture history
  fara <registrant name>      DOJ FARA registrants + foreign principals (--threshold N, --refresh)

Exit codes: 0 results, 1 no results, 2 usage error, 3 source unavailable, 70 internal error.
SEC needs OSINT_SEC_USER_AGENT="<name or org> <contact email>" (or SEC_USER_AGENT in the user Config.md).`;

/** Columns shown per record kind in plain mode. */
const PLAIN_COLUMNS: Record<string, string[]> = {
  sdn_candidate: ["score", "ent_num", "name", "type", "programs", "matched_on"],
  company: ["cik", "name", "tickers", "sic_description"],
  company_candidate: ["score", "cik", "ticker", "title"],
  filing: ["form", "filing_date", "source_url"],
  lei_entity: ["lei", "legal_name", "jurisdiction", "entity_status"],
  lei_parent: ["relation", "lei", "legal_name", "jurisdiction"],
  lei_parent_exception: ["relation", "category", "reason"],
  lei_parent_none: ["relation", "note"],
  docket: ["date_filed", "case_name", "court_id", "source_url"],
  nonprofit: ["ein", "name", "city", "state", "ntee_code"],
  nonprofit_filing: ["tax_year", "form", "total_revenue", "total_expenses", "source_url"],
  nonprofit_candidate: ["ein", "name", "city", "state"],
  recipient: ["name", "uei", "level", "amount"],
  award: ["award_id", "award_amount", "awarding_agency", "start_date", "source_url"],
  capture_summary: ["capture_count", "first_capture", "last_capture"],
  archived_url: ["first_seen", "statuscode", "original"],
  fara_registrant: ["score", "reg_number", "name", "status", "registration_date", "termination_date"],
  fara_principal: ["reg_number", "foreign_principal", "country", "principal_registered", "principal_terminated"],
};

/** Money and count columns get thousands separators; ids and years stay raw. */
const GROUPED_COLUMNS = new Set(["amount", "award_amount", "total_revenue", "total_expenses", "capture_count"]);

function cell(value: unknown, max: number, column = ""): string {
  if (value === null || value === undefined) return "-";
  const text = Array.isArray(value)
    ? value.join(", ")
    : typeof value === "number" && GROUPED_COLUMNS.has(column)
      ? value.toLocaleString("en-US", { maximumFractionDigits: 2 })
      : String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function renderPlain(result: CommandResult): string {
  const lines: string[] = [`${result.command} "${result.query}"`];
  for (const source of result.checked) lines.push(`  ${SOURCE_LABEL[source]}: CHECKED`);
  for (const nc of result.not_checked) lines.push(`  ${nc.message}`);
  const groups = new Map<string, LookupRecord[]>();
  for (const r of result.records) groups.set(r.kind, [...(groups.get(r.kind) ?? []), r]);
  for (const [kind, rows] of groups) {
    const columns = PLAIN_COLUMNS[kind] ?? ["source_url"];
    const table = rows.map((r) => columns.map((c) => cell(r[c], c === "source_url" || c === "original" ? 100 : 48, c)));
    const widths = columns.map((c, i) => Math.max(c.length, ...table.map((row) => row[i].length)));
    lines.push("", `[${kind}]`);
    lines.push(columns.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd());
    for (const row of table) lines.push(row.map((v, i) => v.padEnd(widths[i])).join("  ").trimEnd());
  }
  if (result.records.length === 0) {
    lines.push("", result.status === "no_results" ? "No results." : "No results, and not every source was checked: this is not a clean result.");
  }
  if (result.notes.length > 0) lines.push("", ...result.notes.map((n) => `note: ${n}`));
  return lines.join("\n");
}

// ============================================================================
// Main
// ============================================================================

export async function main(argv: readonly string[]): Promise<number> {
  const parsed = parseCli(argv);
  if (!parsed.ok) {
    if (parsed.json) console.log(JSON.stringify({ error: "usage", message: parsed.error }, null, 2));
    console.error(`usage error: ${parsed.error}\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (parsed.cli.kind === "help") {
    console.log(parsed.cli.json ? JSON.stringify(helpCatalog(), null, 2) : USAGE);
    return EXIT.results;
  }
  const { command, query, json, timeoutMs, options } = parsed.cli;
  const result = await RUNNERS[command](query, options, defaultContext(timeoutMs));
  console.log(json ? JSON.stringify(result, null, 2) : renderPlain(result));
  return exitCodeFor(result.status);
}

if (import.meta.main) {
  try {
    process.exit(await main(Bun.argv.slice(2)));
  } catch (error) {
    // A bug, not a source failure: fail loud with a code that cannot read as "no results".
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(EXIT.internal_error);
  }
}

#!/usr/bin/env bun
/**
 * TregBatch — rails for looping a treg endpoint over many inputs.
 *
 * Sample first, cap every call, stop hard before a run ceiling, and reduce each
 * result in code so raw JSON never reaches a model's context. See
 * TregBatch.help.md for every flag, the exit codes and the intent-to-flag table.
 *
 * Calls are spawned with an argument array (Bun.spawn), never through a shell.
 *
 * @version 1.0.0.0
 */

import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";

// ---------------------------------------------------------------- constants

const HELP_PATH = resolve(import.meta.dir, "TregBatch.help.md");
const DEFAULT_CONFIG_PATH = resolve(
  import.meta.dir,
  "../../../LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Treg/Config.md",
);
const FALLBACK_CEILING_USD = 1.0;
const DEFAULT_MAX_COST_USD = 0.05;
const DEFAULT_SAMPLE = 5;
const DEFAULT_CALL_TIMEOUT_SEC = 120;
const DEFAULT_RETRY_DELAY_MS = 2000;
const COST_HEADER = "X-Treg-Route-Max-Cost";
const PROGRESS_EVERY = 25;
const AUTH_PATTERN =
  /not (?:signed|logged) in|sign(?:ed)? in|log ?in|unauthori[sz]ed|invalid (?:token|credentials)|no credentials|authentication (?:failed|required)/i;
const UNKNOWN_ID_PATTERN = /not found|unknown|no such|does not exist/i;

export const EXIT = { done: 0, usage: 2, unavailable: 3, stopped: 4, bug: 70 } as const;

// ------------------------------------------------------------------- errors

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

class TregUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TregUnavailable";
  }
}

// -------------------------------------------------------------------- types

export type Row = Record<string, unknown>;

export interface Options {
  help: boolean;
  id: string;
  inPath: string;
  outPath: string | null;
  sample: number;
  fields: string[] | null;
  ceilingUsd: number;
  maxCostUsd: number;
  resume: boolean;
  dryRun: boolean;
  json: boolean;
  callTimeoutSec: number;
}

export interface OutRecord {
  input: Row;
  result: unknown;
  call_id: string | null;
  charged_micro: number;
  http_status: number;
}

export interface OutState {
  path: string;
  hashes: Set<string>;
}

type Attempt =
  | { kind: "response"; result: unknown; httpStatus: number; callId: string | null; chargedMicro: number }
  | { kind: "none"; detail: string };

interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

// ------------------------------------------------------------------ helpers

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function clip(text: string, max = 300): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "..." : t;
}

function usdFromMicro(micro: number): number {
  return Number((micro / 1e6).toFixed(6));
}

function formatUsd(usd: number): string {
  return Number(usd.toFixed(6)).toString();
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function canonicalize(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonicalize).join(",") + "]";
  if (isPlainObject(v)) {
    const keys = Object.keys(v).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(v[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

/** Hash of a request body, independent of key order. */
export function hashRow(row: Row): string {
  return createHash("sha256").update(canonicalize(row)).digest("hex");
}

// ---------------------------------------------------------------- arguments

const VALUE_FLAGS = new Set([
  "--id",
  "--in",
  "--out",
  "--sample",
  "--fields",
  "--ceiling",
  "--max-cost-per-call",
  "--call-timeout",
]);
const BOOL_FLAGS = new Set(["--resume", "--dry-run", "--json", "--help", "-h"]);

function positiveNumber(flag: string, raw: string, min = 0): number {
  const n = raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(n) || n <= min) {
    throw new UsageError(flag + " needs a number greater than " + min + ", got '" + raw + "'");
  }
  return n;
}

function positiveInt(flag: string, raw: string): number {
  const n = raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new UsageError(flag + " needs a whole number of 1 or more, got '" + raw + "'");
  }
  return n;
}

/** Reads the line "default_run_ceiling_usd: <n>" from the Treg skill config; 1.00 when absent. */
export function readConfigCeiling(configPath: string): number {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch {
    return FALLBACK_CEILING_USD;
  }
  const m = text.match(/^[ \t>*-]*default_run_ceiling_usd:\s*(\d+(?:\.\d+)?)/m);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : FALLBACK_CEILING_USD;
}

export function parseArgs(
  argv: string[],
  configPath: string = process.env.TREG_BATCH_CONFIG || DEFAULT_CONFIG_PATH,
): Options {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    let flag = argv[i]!;
    let inline: string | undefined;
    const eq = flag.indexOf("=");
    if (flag.startsWith("--") && eq > 0) {
      inline = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    if (BOOL_FLAGS.has(flag)) {
      if (inline !== undefined) throw new UsageError(flag + " takes no value");
      bools.add(flag === "-h" ? "--help" : flag);
    } else if (VALUE_FLAGS.has(flag)) {
      let value = inline;
      if (value === undefined) {
        value = argv[i + 1];
        if (value === undefined || value.startsWith("--")) throw new UsageError(flag + " needs a value");
        i++;
      }
      if (values.has(flag)) throw new UsageError(flag + " given more than once");
      values.set(flag, value);
    } else {
      throw new UsageError("unknown argument '" + flag + "'");
    }
  }

  const base: Options = {
    help: bools.has("--help"),
    id: "",
    inPath: "",
    outPath: null,
    sample: DEFAULT_SAMPLE,
    fields: null,
    ceilingUsd: FALLBACK_CEILING_USD,
    maxCostUsd: DEFAULT_MAX_COST_USD,
    resume: bools.has("--resume"),
    dryRun: bools.has("--dry-run"),
    json: bools.has("--json"),
    callTimeoutSec: DEFAULT_CALL_TIMEOUT_SEC,
  };
  if (base.help) return base;

  const id = values.get("--id");
  if (!id) throw new UsageError("--id <endpoint id> is required");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new UsageError("--id '" + id + "' is not a valid endpoint id");
  const inPath = values.get("--in");
  if (!inPath) throw new UsageError("--in <rows.jsonl> is required");
  const outPath = values.get("--out") ?? null;
  if (!outPath && !base.dryRun) throw new UsageError("--out <results.jsonl> is required");
  if (!outPath && base.resume) throw new UsageError("--resume needs --out");

  let fields: string[] | null = null;
  const rawFields = values.get("--fields");
  if (rawFields !== undefined) {
    fields = rawFields.split(",").map((f) => f.trim());
    if (fields.some((f) => f === "" || f.split(".").some((seg) => seg === ""))) {
      throw new UsageError("--fields takes comma-separated dotted paths like a,b.c; got '" + rawFields + "'");
    }
  }

  const sample = values.get("--sample");
  const ceiling = values.get("--ceiling");
  const maxCost = values.get("--max-cost-per-call");
  const timeout = values.get("--call-timeout");

  return {
    ...base,
    id,
    inPath: resolve(inPath),
    outPath: outPath ? resolve(outPath) : null,
    sample: sample === undefined ? DEFAULT_SAMPLE : positiveInt("--sample", sample),
    fields,
    ceilingUsd: ceiling === undefined ? readConfigCeiling(configPath) : positiveNumber("--ceiling", ceiling),
    maxCostUsd: maxCost === undefined ? DEFAULT_MAX_COST_USD : positiveNumber("--max-cost-per-call", maxCost, 0.000001),
    callTimeoutSec: timeout === undefined ? DEFAULT_CALL_TIMEOUT_SEC : positiveNumber("--call-timeout", timeout),
  };
}

// --------------------------------------------------------------------- rows

export function readRows(path: string): Row[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new UsageError("cannot read --in file " + path + ": " + (e as Error).message);
  }
  const rows: Row[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new UsageError(path + ":" + (i + 1) + ": not valid JSON");
    }
    if (!isPlainObject(parsed)) throw new UsageError(path + ":" + (i + 1) + ": each line must be a JSON object");
    rows.push(parsed);
  }
  return rows;
}

function readDoneHashes(outPath: string): Set<string> {
  const done = new Set<string>();
  if (!existsSync(outPath)) return done;
  for (const line of readFileSync(outPath, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const rec: unknown = JSON.parse(line);
      if (isPlainObject(rec) && isPlainObject(rec.input)) done.add(hashRow(rec.input));
    } catch {
      // a truncated last line from a killed run: that row was not completed, so it is not done
    }
  }
  return done;
}

// --------------------------------------------------------------- projection

function getPath(v: unknown, segs: string[]): unknown {
  if (segs.length === 0) return v === undefined ? null : v;
  const [head, ...rest] = segs as [string, ...string[]];
  if (Array.isArray(v)) {
    if (/^\d+$/.test(head)) return getPath(v[Number(head)], rest);
    return v.map((el) => getPath(el, segs));
  }
  if (isPlainObject(v) && Object.hasOwn(v, head)) return getPath(v[head], rest);
  return null;
}

/** Reduces a result to the requested dotted paths; null fields means keep the result whole. */
export function projectFields(result: unknown, fields: string[] | null): unknown {
  if (fields === null) return result;
  return Object.fromEntries(fields.map((f) => [f, getPath(result, f.split("."))]));
}

// ------------------------------------------------------------------- output

function ensureTrailingNewline(path: string): void {
  invariant(path.length > 0, "--out path must be non-empty before the output file is touched");
  if (!existsSync(path)) return;
  const size = statSync(path).size;
  if (size === 0) return;
  const last = readFileSync(path).subarray(size - 1, size)[0];
  if (last !== 10) appendFileSync(path, "\n");
}

/** Appends one result line to --out. Asserts the record shape and that its input was never written before. */
export function appendResult(out: OutState, rec: OutRecord): void {
  invariant(out.path.length > 0, "--out path must be non-empty before a result is appended");
  invariant(isPlainObject(rec.input), "an output record's input must be the JSON object that was sent");
  invariant(
    Number.isInteger(rec.charged_micro) && rec.charged_micro >= 0,
    "charged_micro must be a non-negative integer, got " + String(rec.charged_micro),
  );
  invariant(
    Number.isInteger(rec.http_status) && rec.http_status >= 100 && rec.http_status <= 599,
    "http_status must be an HTTP status code, got " + String(rec.http_status),
  );
  invariant(rec.call_id === null || typeof rec.call_id === "string", "call_id must be a string or null");
  const hash = hashRow(rec.input);
  invariant(!out.hashes.has(hash), "an input already present in --out must never be written a second time");
  mkdirSync(dirname(out.path), { recursive: true });
  appendFileSync(out.path, JSON.stringify(rec) + "\n");
  out.hashes.add(hash);
}

// -------------------------------------------------------------- treg process

async function runTreg(bin: string, args: string[], timeoutMs: number): Promise<SpawnResult> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([bin, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TREG_TELEMETRY: "0" },
    });
  } catch (e) {
    throw new TregUnavailable("cannot start '" + bin + "': " + (e as Error).message);
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

function parseEnvelope(stdout: string): Attempt | null {
  const lines = stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  for (let i = lines.length - 1; i >= 0; i--) {
    let o: unknown;
    try {
      o = JSON.parse(lines[i]!);
    } catch {
      continue;
    }
    if (!isPlainObject(o) || !isPlainObject(o._treg)) continue;
    const t = o._treg;
    const status = t.http_status;
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) return null;
    let charged = t.charged_micro;
    if (charged === undefined || charged === null) {
      if (status >= 400) charged = 0;
      else return null;
    }
    if (typeof charged !== "number" || !Number.isFinite(charged) || charged < 0) return null;
    let result: unknown;
    if ("result" in o) {
      result = o.result;
    } else {
      const { _treg: _ignored, ...rest } = o;
      result = rest;
    }
    return {
      kind: "response",
      result,
      httpStatus: status,
      callId: typeof t.call_id === "string" ? t.call_id : null,
      chargedMicro: Math.round(charged),
    };
  }
  return null;
}

async function attemptCall(bin: string, opts: Options, row: Row): Promise<Attempt> {
  const args = [
    "--json",
    "call",
    opts.id,
    "--data",
    JSON.stringify(row),
    "--header",
    COST_HEADER + ": " + formatUsd(opts.maxCostUsd),
  ];
  const r = await runTreg(bin, args, opts.callTimeoutSec * 1000);
  const envelope = parseEnvelope(r.stdout);
  if (envelope) return envelope;
  const text = r.stdout + "\n" + r.stderr;
  if (AUTH_PATTERN.test(text)) throw new TregUnavailable("treg is not signed in: " + clip(text));
  return { kind: "none", detail: r.timedOut ? "timed out" : "exit " + r.exitCode + ": " + clip(text) };
}

function isRetryable(a: Attempt): boolean {
  return a.kind === "none" || a.httpStatus === 429 || a.httpStatus >= 500;
}

function listedPrice(catalog: unknown): unknown {
  if (isPlainObject(catalog) && isPlainObject(catalog.endpoint) && isPlainObject(catalog.endpoint.cost)) {
    const c = catalog.endpoint.cost;
    const picked: Record<string, unknown> = {};
    for (const k of ["type", "usd", "value", "per", "unit", "varies"]) if (k in c) picked[k] = c[k];
    if (typeof c.note === "string") picked.note = clip(c.note, 400);
    return picked;
  }
  const found: Record<string, unknown> = {};
  const walk = (v: unknown, path: string, depth: number): void => {
    if (depth > 4 || Object.keys(found).length >= 6) return;
    if (isPlainObject(v)) {
      for (const [k, child] of Object.entries(v)) {
        const p = path ? path + "." + k : k;
        if (/price|cost/i.test(k) && (typeof child !== "object" || child === null)) found[p] = child;
        else walk(child, p, depth + 1);
      }
    }
  };
  walk(catalog, "", 0);
  return Object.keys(found).length > 0 ? found : null;
}

// ---------------------------------------------------------------------- run

export interface Summary {
  rows_in: number;
  rows_unique: number;
  called: number;
  ok: number;
  failed: number;
  skipped_resume: number;
  charged_usd: number;
  ceiling_usd: number;
  stopped_reason: null | "ceiling" | "projection";
  projected_usd: number | null;
  [extra: string]: unknown;
}

export async function runBatch(opts: Options): Promise<number> {
  const bin = process.env.TREG_BIN || "treg";
  const retryDelayMs = envInt("TREG_BATCH_RETRY_MS", DEFAULT_RETRY_DELAY_MS);
  const say = (line: string): void => {
    if (!opts.json) console.log(line);
  };

  const rows = readRows(opts.inPath);
  const seen = new Set<string>();
  const unique: Row[] = [];
  for (const row of rows) {
    const h = hashRow(row);
    if (seen.has(h)) continue;
    seen.add(h);
    unique.push(row);
  }

  if (opts.outPath) {
    if (existsSync(opts.outPath) && existsSync(opts.inPath) && realpathSync(opts.outPath) === realpathSync(opts.inPath)) {
      throw new UsageError("--out and --in are the same file");
    }
    if (!opts.dryRun && !opts.resume && existsSync(opts.outPath) && statSync(opts.outPath).size > 0) {
      throw new UsageError("--out " + opts.outPath + " already has results: pass --resume to continue it, or choose a new file");
    }
  }

  const done = opts.resume && opts.outPath ? readDoneHashes(opts.outPath) : new Set<string>();
  const pending = unique.filter((r) => !done.has(hashRow(r)));
  const skippedResume = unique.length - pending.length;

  const ceilMicro = Math.round(opts.ceilingUsd * 1e6);
  const maxMicro = Math.round(opts.maxCostUsd * 1e6);
  let spent = 0;
  let called = 0;
  let okCount = 0;
  let failed = 0;
  let stopped: Summary["stopped_reason"] = null;
  let projectedMicro: number | null = null;
  let unavailable: string | null = null;
  const extras: Record<string, unknown> = {};
  const sampleEntries: Record<string, unknown>[] = [];

  const summary = (): Summary => ({
    rows_in: rows.length,
    rows_unique: unique.length,
    called,
    ok: okCount,
    failed,
    skipped_resume: skippedResume,
    charged_usd: usdFromMicro(spent),
    ceiling_usd: opts.ceilingUsd,
    stopped_reason: stopped,
    projected_usd: projectedMicro === null ? null : usdFromMicro(projectedMicro),
    ...extras,
  });
  const finish = (exitCode: number): number => {
    const s: Record<string, unknown> = summary();
    if (opts.json) s.sample = sampleEntries;
    console.log(JSON.stringify(s));
    return exitCode;
  };

  if (opts.dryRun) {
    say("rows_in=" + rows.length + " rows_unique=" + unique.length + " skipped_resume=" + skippedResume + " would_call=" + pending.length);
    try {
      const r = await runTreg(bin, ["--json", "catalog", "get", opts.id], opts.callTimeoutSec * 1000);
      const text = r.stdout + "\n" + r.stderr;
      let catalog: unknown = null;
      try {
        catalog = JSON.parse(r.stdout);
      } catch {
        // handled below
      }
      if (r.exitCode !== 0 || catalog === null) {
        if (AUTH_PATTERN.test(text)) throw new TregUnavailable("treg is not signed in: " + clip(text));
        if (UNKNOWN_ID_PATTERN.test(text)) throw new UsageError("treg catalog has no endpoint '" + opts.id + "': " + clip(text));
        throw new TregUnavailable("treg catalog get failed: " + clip(text));
      }
      const price = listedPrice(catalog);
      extras.dry_run = true;
      extras.would_call = pending.length;
      extras.listed_price = price;
      say("listed price for " + opts.id + ": " + (price === null ? "not found in catalog entry" : JSON.stringify(price)));
    } catch (e) {
      if (!(e instanceof TregUnavailable)) throw e;
      extras.error = e.message;
      console.error("TregBatch: " + e.message);
      return finish(EXIT.unavailable);
    }
    return finish(EXIT.done);
  }

  invariant(opts.outPath !== null, "a real run needs --out; parseArgs enforces it");
  const out: OutState = { path: opts.outPath, hashes: new Set(done) };
  if (pending.length > 0) {
    mkdirSync(dirname(out.path), { recursive: true });
    ensureTrailingNewline(out.path);
  }

  const sampleCount = Math.min(opts.sample, pending.length);
  let envelopeSeen = false;

  const processRow = async (row: Row, index: number): Promise<"continue" | "ceiling"> => {
    if (spent + maxMicro > ceilMicro) return "ceiling";
    let charged = 0;
    const account = (a: Attempt): void => {
      if (a.kind === "response") {
        envelopeSeen = true;
        charged += a.chargedMicro;
        spent += a.chargedMicro;
      }
    };
    let attempt = await attemptCall(bin, opts, row);
    account(attempt);
    let ceilingHit = false;
    if (isRetryable(attempt)) {
      if (spent + maxMicro > ceilMicro) {
        ceilingHit = true;
      } else {
        await Bun.sleep(retryDelayMs);
        attempt = await attemptCall(bin, opts, row);
        account(attempt);
      }
    }
    called++;
    if (attempt.kind === "none") {
      if (!envelopeSeen) throw new TregUnavailable("treg returned no usable answer: " + attempt.detail);
      failed++;
      console.error("TregBatch: row " + (index + 1) + " got no usable answer (" + attempt.detail + "); not recorded, so --resume retries it");
    } else {
      const isOk = attempt.httpStatus >= 200 && attempt.httpStatus < 300;
      const result = isOk ? projectFields(attempt.result, opts.fields) : attempt.result;
      appendResult(out, {
        input: row,
        result,
        call_id: attempt.callId,
        charged_micro: charged,
        http_status: attempt.httpStatus,
      });
      if (isOk) okCount++;
      else failed++;
      if (index < sampleCount) {
        const entry = { input: row, result, call_id: attempt.callId, charged_micro: charged, http_status: attempt.httpStatus };
        sampleEntries.push(entry);
        say("sample " + (index + 1) + "/" + sampleCount + ": " + JSON.stringify(entry));
      }
    }
    if (index >= sampleCount && (index + 1) % PROGRESS_EVERY === 0) {
      console.error("TregBatch: " + (index + 1) + "/" + pending.length + " rows, spent $" + formatUsd(usdFromMicro(spent)));
    }
    return ceilingHit ? "ceiling" : "continue";
  };

  try {
    for (let i = 0; i < sampleCount && stopped === null; i++) {
      if ((await processRow(pending[i]!, i)) === "ceiling") stopped = "ceiling";
    }

    const remaining = pending.length - sampleCount;
    if (stopped === null && remaining > 0) {
      const mean = spent / called;
      projectedMicro = Math.round(mean * remaining);
      const line =
        "projection: mean $" + formatUsd(usdFromMicro(Math.round(mean))) + "/call x " + remaining +
        " remaining rows = $" + formatUsd(usdFromMicro(projectedMicro)) +
        "; spent so far $" + formatUsd(usdFromMicro(spent)) +
        "; ceiling $" + formatUsd(opts.ceilingUsd);
      if (spent + projectedMicro > ceilMicro) {
        stopped = "projection";
        say(line + " -> over the ceiling, stopped after the sample");
      } else {
        say(line + " -> within the ceiling, continuing");
      }
    }

    for (let i = sampleCount; i < pending.length && stopped === null; i++) {
      if ((await processRow(pending[i]!, i)) === "ceiling") stopped = "ceiling";
    }
  } catch (e) {
    if (!(e instanceof TregUnavailable)) throw e;
    unavailable = e.message;
  }

  if (unavailable !== null) {
    extras.error = unavailable;
    console.error("TregBatch: " + unavailable);
    return finish(EXIT.unavailable);
  }
  if (stopped === "ceiling") {
    console.error("TregBatch: stopped before a call that could pass the $" + formatUsd(opts.ceilingUsd) + " ceiling; partial results kept in " + out.path);
  }
  return finish(stopped === null ? EXIT.done : EXIT.stopped);
}

// --------------------------------------------------------------------- main

async function main(argv: string[]): Promise<number> {
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      console.log(existsSync(HELP_PATH) ? readFileSync(HELP_PATH, "utf8") : "usage: TregBatch.ts --id <endpoint> --in rows.jsonl --out results.jsonl [flags]");
      return EXIT.done;
    }
    return await runBatch(opts);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error("TregBatch: " + e.message + "\nRun with --help for usage.");
      return EXIT.usage;
    }
    console.error("TregBatch: internal error: " + ((e as Error).stack ?? String(e)));
    return EXIT.bug;
  }
}

if (import.meta.main) {
  process.exitCode = await main(Bun.argv.slice(2));
}

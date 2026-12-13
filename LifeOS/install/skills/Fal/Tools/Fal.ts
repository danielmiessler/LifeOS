#!/usr/bin/env bun
// Fal.ts — one CLI for fal.ai: find a model, price it, run it, chain models, read spend, mirror the docs.
// Every call that costs money is priced first (POST /v1/models/pricing/estimate) and refused above the ceiling:
// per_call_usd (or --max-usd) for one request, per_run_usd (or --run-usd) for one run or one --batch of runs.
// Key: FAL_KEY from the environment, else loaded through the install's LoadSecrets.ts. Never printed.

import { getClaudeDir, getMemoryDir } from "../../../LIFEOS/TOOLS/Paths";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, basename } from "node:path";

const HOME = process.env.HOME ?? "";
const CONFIG_ROOT = getClaudeDir();
const FAL_CONFIG_DIR = join(CONFIG_ROOT, "LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Fal");
const MIRROR = join(FAL_CONFIG_DIR, "Docs");
const API = "https://api.fal.ai/v1";
const QUEUE = "https://queue.fal.run";
const DOCS = "https://fal.ai/docs";
const BATCHES = join(getMemoryDir(), "STATE", "Fal", "batches");

function die(msg: string, code = 1): never { console.error("fal: " + msg); process.exit(code); }

async function key(required = true): Promise<string | undefined> {
  if (!process.env.FAL_KEY) {
    const loader = join(CONFIG_ROOT, "LIFEOS/TOOLS/LoadSecrets.ts");
    if (existsSync(loader)) await import(loader);
  }
  const k = process.env.FAL_KEY;
  if (!k && required) die("FAL_KEY is not set (see skills/Fal/Setup.md)", 2);
  return k;
}
async function headers(json = true): Promise<Record<string, string>> {
  const h: Record<string, string> = { Authorization: "Key " + (await key()) };
  if (json) h["Content-Type"] = "application/json";
  return h;
}

// ── args ──
const argv = Bun.argv.slice(2);
const flags: Record<string, string | true> = {};
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const [k, v] = a.slice(2).split("=", 2);
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
    else flags[k] = true;
  } else pos.push(a);
}
const JSON_OUT = flags.json === true;

/** A dollar flag is a finite positive number or the command refuses: Number("abc") is NaN and NaN > max is false, so an unchecked value would wave every request through. */
function usdFlag(name: string): number | undefined {
  const v = flags[name];
  if (v === undefined) return undefined;
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) die("--" + name + " must be a finite positive dollar amount, got " + (v === true ? "no value" : JSON.stringify(v)), 1);
  return n;
}
const MAX_USD = usdFlag("max-usd");
const RUN_USD = usdFlag("run-usd");
const out = (human: string, data: unknown) => console.log(JSON_OUT ? JSON.stringify(data, null, 2) : human);

async function readInput(v: string | true | undefined): Promise<any> {
  if (v === undefined || v === true) return {};
  const s = v.startsWith("@") ? await Bun.file(v.slice(1)).text() : v;
  try { return JSON.parse(s); } catch { die("--input is not valid JSON"); }
}

// ── config: ceilings ──
async function ceilings(): Promise<{ perCall: number; perRun: number }> {
  const f = join(FAL_CONFIG_DIR, "Config.md");
  let perCall = 1, perRun = 5;
  if (existsSync(f)) {
    const t = await Bun.file(f).text();
    const c = t.match(/per_call_usd:\s*([\d.]+)/); if (c) perCall = Number(c[1]);
    const r = t.match(/per_run_usd:\s*([\d.]+)/); if (r) perRun = Number(r[1]);
  }
  for (const [k, v] of [["per_call_usd", perCall], ["per_run_usd", perRun]] as const)
    if (!Number.isFinite(v) || v <= 0) die(k + " in " + f + " must be a finite positive dollar amount", 1);
  return { perCall, perRun };
}

// ── run ceiling: one run, or one --batch of runs, stays inside per_run_usd (or --run-usd) ──
type Basis = "estimate" | "max-usd";
type BatchEntry = { at: string; endpoint: string; usd: number; basis: Basis };
type Batch = { id: string; entries: BatchEntry[] };
const batchTotal = (b: Batch) => b.entries.reduce((s, e) => s + e.usd, 0);

function readBatch(path: string, id: string): Batch {
  if (!existsSync(path)) return { id, entries: [] };
  const b = JSON.parse(readFileSync(path, "utf8")) as Batch;
  if (b?.id !== id || !Array.isArray(b.entries) || !b.entries.every((e) => Number.isFinite(e?.usd) && e.usd > 0)) die("batch ledger " + path + " is malformed; move it aside to start the batch again", 1);
  return b;
}

/** Writes one reservation to a batch ledger: the new total stays inside the ceiling and the ledger only grows. */
function writeBatch(path: string, before: Batch, after: Batch, ceiling: number): void {
  invariant(after.id === before.id, "batch id changed while reserving: " + before.id + " -> " + after.id);
  invariant(after.entries.length === before.entries.length + 1, "a reservation adds exactly one ledger entry");
  invariant(after.entries.every((e) => Number.isFinite(e.usd) && e.usd > 0), "every batch entry is a finite positive amount");
  invariant(batchTotal(after) <= ceiling + 1e-9, "batch " + after.id + " total $" + batchTotal(after) + " passes the $" + ceiling + " run ceiling");
  invariant(realpathSync(dirname(path)) === realpathSync(BATCHES), "batch ledger escapes " + BATCHES + ": " + path);
  const tmp = path + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(after, null, 2));
  renameSync(tmp, path);
}

/** Holds the run's cost against the run ceiling before anything is submitted. With --batch, the cost is added to that batch's running total. */
async function reserveRun(endpoint: string, usd: number, basis: Basis): Promise<void> {
  invariant(Number.isFinite(usd) && usd > 0, "reserveRun needs a finite positive amount, got " + usd);
  const ceiling = RUN_USD ?? (await ceilings()).perRun;
  const raise = " Pass --run-usd <amount> only with the principal's yes for this task.";
  const id = flags.batch;
  if (id === undefined) {
    if (usd > ceiling) die("refused: this run's cost of $" + usd.toFixed(4) + " (" + basis + ") is over the $" + ceiling + " run ceiling (per_run_usd)." + raise, 4);
    return;
  }
  if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(id) || id.startsWith(".")) die("--batch takes a name of letters, digits, dot, dash or underscore", 1);
  mkdirSync(BATCHES, { recursive: true });
  const path = join(BATCHES, id + ".json"), lock = path + ".lock";
  let fd = -1;
  for (let i = 0; i < 100 && fd < 0; i++) {
    try { fd = openSync(lock, "wx"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; await Bun.sleep(50); }
  }
  if (fd < 0) die("batch " + id + " is locked by another run (" + lock + "); retry, or remove the lock if no run is going", 1);
  let refusal = "";
  try {
    const before = readBatch(path, id);
    const total = batchTotal(before);
    if (total + usd > ceiling + 1e-9) refusal = "refused: batch " + id + " has $" + total.toFixed(4) + " committed; this run's $" + usd.toFixed(4) + " (" + basis + ") would pass the $" + ceiling + " run ceiling (per_run_usd)." + raise;
    else {
      writeBatch(path, before, { id, entries: [...before.entries, { at: new Date().toISOString(), endpoint, usd, basis }] }, ceiling);
      console.error("fal: batch " + id + " now $" + (total + usd).toFixed(4) + " of $" + ceiling);
    }
  } finally { closeSync(fd); unlinkSync(lock); }
  if (refusal) die(refusal, 4);
}

async function api(path: string, init: RequestInit = {}, auth = true): Promise<any> {
  const h = auth ? await headers() : { "Content-Type": "application/json" };
  const r = await fetch(API + path, { ...init, headers: { ...h, ...(init.headers as any) } });
  const text = await r.text();
  let body: any; try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) die(path + " -> " + r.status + " " + (typeof body === "string" ? body : JSON.stringify(body)).slice(0, 600));
  return body;
}

// ── pricing ──
async function estimate(endpoint: string, input: any): Promise<{ usd: number | null; status: string; raw: any }> {
  const r = await api("/models/pricing/estimate", { method: "POST", body: JSON.stringify({ items: [{ endpoint_id: endpoint, input }] }) });
  const item = r?.items?.[0] ?? r;
  const v = item?.cost_subtotal ?? r?.cost_subtotal ?? item?.total_cost ?? r?.total_cost;
  const status = item?.error ? (item.error.type ?? "error") : (item?.status ?? r?.status ?? "ok");
  return { usd: v === undefined || v === null || status === "not_supported" || status === "error" ? null : Number(v), status, raw: r };
}
async function unitPrice(endpoints: string[]): Promise<any[]> {
  const r = await api("/models/pricing?endpoint_id=" + encodeURIComponent(endpoints.join(",")));
  return r.prices ?? r.items ?? r;
}

// ── queue ──
async function submit(endpoint: string, input: any, extra: Record<string, string> = {}, query = ""): Promise<any> {
  const r = await fetch(QUEUE + "/" + endpoint + query, { method: "POST", headers: { ...(await headers()), ...extra }, body: JSON.stringify(input) });
  const t = await r.text();
  if (!r.ok) die("submit " + endpoint + " -> " + r.status + " " + t.slice(0, 800), 3);
  return JSON.parse(t);
}
async function waitFor(sub: any, timeoutMin: number): Promise<any> {
  const h = await headers();
  const t0 = Date.now();
  let last = "";
  for (;;) {
    const s = await (await fetch(sub.status_url + "?logs=0", { headers: h })).json() as any;
    if (s.status !== last) { console.error("fal: " + s.status + (s.queue_position !== undefined ? " (position " + s.queue_position + ")" : "")); last = s.status; }
    if (s.status === "COMPLETED") break;
    if (s.status === "FAILED" || s.error) die("request failed: " + JSON.stringify(s).slice(0, 800), 3);
    if (Date.now() - t0 > timeoutMin * 60_000) die("still running after " + timeoutMin + " min; request " + sub.request_id + " keeps going on fal (fal.ts status/result)", 5);
    await Bun.sleep(3000);
  }
  const r = await fetch(sub.response_url, { headers: h });
  const j = await r.json() as any;
  if (!r.ok) die("result " + r.status + " " + JSON.stringify(j).slice(0, 800), 3);
  return j;
}

function mediaUrls(o: any, acc: string[] = []): string[] {
  if (typeof o === "string") { if (/^https:\/\/[^\s]*fal\.media\//.test(o)) acc.push(o); }
  else if (Array.isArray(o)) o.forEach((x) => mediaUrls(x, acc));
  else if (o && typeof o === "object") Object.values(o).forEach((x) => mediaUrls(x, acc));
  return [...new Set(acc)];
}
/** A new folder for every saved result: the millisecond stamp plus a random suffix, created non-recursively so a collision fails instead of sharing a folder. */
function outputDir(endpoint: string): string {
  const base = typeof flags.out === "string" ? resolve(flags.out) : join(HOME, "Downloads", "fal");
  mkdirSync(base, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
  const dir = join(base, stamp + "-" + crypto.randomUUID().slice(0, 8) + "-" + endpoint.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 60));
  try { mkdirSync(dir); } catch (e) { die("output folder " + dir + " could not be created new: " + (e as Error).message, 1); }
  invariant(realpathSync(dirname(dir)) === realpathSync(base), "output folder escapes " + base + ": " + dir);
  return dir;
}

async function save(result: any, endpoint: string, meta: any): Promise<{ dir: string; files: string[] }> {
  const dir = outputDir(endpoint);
  await Bun.write(join(dir, "result.json"), JSON.stringify({ endpoint, ...meta, result }, null, 2));
  const files: string[] = [];
  const urls = mediaUrls(result);
  for (const [i, u] of urls.entries()) {
    const name = String(i + 1).padStart(2, "0") + "-" + basename(new URL(u).pathname);
    const missing = "media file " + (i + 1) + " of " + urls.length + " (" + name + ") was not saved from " + u + "; result.json is in " + dir + " and the outputs are incomplete";
    let r: Response;
    try { r = await fetch(u); } catch (e) { die(missing + ": " + (e as Error).message, 3); }
    if (!r.ok) die(missing + ": HTTP " + r.status, 3);
    const bytes = await r.arrayBuffer();
    invariant(dirname(join(dir, name)) === dir, "media file name escapes the output folder: " + name);
    await Bun.write(join(dir, name), bytes);
    files.push(join(dir, name));
  }
  return { dir, files };
}

/** The cost of one request: fal's estimate when it has one, else the --max-usd the caller accepted. Refuses over the call ceiling or with no cost at all. */
async function gate(endpoint: string, input: any): Promise<{ estimate: number | null; usd: number; basis: Basis }> {
  const { perCall } = await ceilings();
  const max = MAX_USD ?? perCall;
  const est = await estimate(endpoint, input);
  if (est.usd === null) {
    const up = await unitPrice([endpoint]).catch(() => []);
    console.error("fal: no request estimate for " + endpoint + " (" + est.status + "); unit price: " + JSON.stringify(up).slice(0, 300));
    if (MAX_USD === undefined) die("refused: cost unknown. Read the unit price above, then pass --max-usd <amount> to accept it.", 4);
    return { estimate: null, usd: MAX_USD, basis: "max-usd" };
  }
  console.error("fal: estimated $" + est.usd.toFixed(4) + " (ceiling $" + max + ")");
  if (est.usd > max) die("refused: estimate $" + est.usd.toFixed(4) + " is over the $" + max + " ceiling. Pass --max-usd to raise it for this call.", 4);
  return { estimate: est.usd, usd: est.usd, basis: "estimate" };
}

/** Each model step of a workflow definition: its endpoint and its fallbacks (only one of them bills, since fal never bills a failed request). */
function workflowSteps(def: any): { node: string; apps: string[] }[] {
  const nodes = def?.nodes;
  if (!nodes || typeof nodes !== "object") die("workflow definition has no nodes object", 1);
  const steps = Object.entries(nodes).flatMap(([id, n]: [string, any]) => typeof n?.app === "string"
    ? [{ node: id, apps: [n.app, ...((n.config?.fallbacks ?? []) as any[]).map((f) => f?.endpoint).filter((e): e is string => typeof e === "string")] }]
    : []);
  if (!steps.length) die("workflow definition has no model steps (no node with an app)", 1);
  return steps;
}

/** Pre-run check for a workflow: sums one billing unit of each step (the dearest of its endpoint and fallbacks) and refuses
 *  over --max-usd, or when a step has no price unless --accept-unpriced was given. */
async function workflowGate(def: any, max: number): Promise<number> {
  const steps = workflowSteps(def);
  const all = [...new Set(steps.flatMap((s) => s.apps))];
  const raw = await unitPrice(all);
  const list: any[] = Array.isArray(raw) ? raw : [];
  const price = new Map<string, { usd: number; unit: string }>();
  for (const p of list) { const n = Number(p?.unit_price); if (typeof p?.endpoint_id === "string" && Number.isFinite(n) && n >= 0) price.set(p.endpoint_id, { usd: n, unit: String(p.unit ?? "unit") }); }
  let total = 0; const unpriced: string[] = [];
  for (const s of steps) {
    const known = s.apps.map((a) => price.get(a));
    s.apps.forEach((a, i) => { if (!known[i]) unpriced.push(s.node + " (" + a + ")"); });
    const worst = Math.max(0, ...known.filter(Boolean).map((k) => k!.usd));
    total += worst;
    console.error("fal: step " + s.node + " " + s.apps.map((a, i) => a + (known[i] ? " $" + known[i]!.usd + "/" + known[i]!.unit : " unpriced")).join(" | "));
  }
  console.error("fal: one unit of every step sums to $" + total.toFixed(4) + " (ceiling $" + max + ")");
  if (unpriced.length && !flags["accept-unpriced"]) die("refused: no unit price for " + unpriced.join(", ") + ". Pass --accept-unpriced to run with that cost unknown and bounded only by --max-usd.", 4);
  if (total > max) die("refused: the steps' unit prices sum to $" + total.toFixed(4) + ", over the $" + max + " ceiling.", 4);
  return total;
}

async function streamWorkflow(body: any): Promise<{ res: any; events: any[] }> {
  const q = flags["test-fallbacks"] ? "?fal_fallbacks=1" : "";
  const r = await fetch("https://fal.run/workflows/execute/stream" + q, { method: "POST", headers: { ...(await headers()), Accept: "text/event-stream" }, body: JSON.stringify(body) });
  if (!r.ok || !r.body) die("workflow -> " + r.status + " " + (await r.text()).slice(0, 800), 3);
  const events: any[] = [];
  let buf = "", final: any = null;
  const dec = new TextDecoder();
  for await (const chunk of r.body as any) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("\n");
      if (!data) continue;
      let ev: any; try { ev = JSON.parse(data); } catch { continue; }
      events.push(ev);
      const t = ev.type ?? "event";
      console.error("fal: " + t + (ev.node_id ? " " + ev.node_id : "") + (ev.app_id ? " (" + ev.app_id + ")" : "") + (ev.app ? " -> " + ev.app : ""));
      if (t === "error") die("workflow step " + ev.node_id + " failed: " + JSON.stringify(ev.error ?? ev.message).slice(0, 600), 3);
      if (t === "output") final = ev.output;
    }
  }
  if (!final) die("workflow stream ended without an output event", 3);
  return { res: final, events };
}

// ── docs mirror ──
function insideMirror(p: string) {
  mkdirSync(MIRROR, { recursive: true });
  const root = realpathSync(MIRROR);
  const parent = dirname(p);
  mkdirSync(parent, { recursive: true });
  invariant(realpathSync(parent).startsWith(root), "docs write escapes the mirror: " + p);
}
function stripChrome(t: string): string {
  const i = t.search(/^# /m);
  return i > 0 ? t.slice(i) : t;
}
async function docsSync() {
  const indexes = [DOCS + "/llms.txt", DOCS + "/_llms/documentation.txt", DOCS + "/_llms/model-api-reference.txt"];
  const texts = await Promise.all(indexes.map(async (u) => (await fetch(u)).text()));
  const links = new Map<string, string>();
  for (const t of texts) for (const m of t.matchAll(/\[([^\]]+)\]\((https:\/\/fal\.ai\/docs\/[^)\s]+\.md)\)/g)) links.set(m[2], m[1]);
  invariant(links.size > 100, "docs index returned only " + links.size + " pages; refusing to overwrite the mirror");
  const urls = [...links.keys()];
  let ok = 0, failed: string[] = [];
  const work = async () => { for (;;) { const u = urls.pop(); if (!u) return;
    try {
      const r = await fetch(u); if (!r.ok) throw new Error(String(r.status));
      const rel = u.replace(DOCS + "/", "");
      const dest = join(MIRROR, rel); insideMirror(dest);
      await Bun.write(dest, stripChrome(await r.text())); ok++;
    } catch (e) { failed.push(u + " " + (e as Error).message); } } };
  await Promise.all(Array.from({ length: 8 }, work));
  for (const spec of ["api-reference/inference-api/openapi/queue.json", "api-reference/inference-api/openapi/sync.json", "api-reference/platform-apis/openapi/v1.json"]) {
    const r = await fetch(DOCS + "/" + spec); if (r.ok) { const d = join(MIRROR, spec); insideMirror(d); await Bun.write(d, await r.text()); ok++; }
  }
  const index = [...links.entries()].map(([u, t]) => "- " + t + " — " + u.replace(DOCS + "/", "")).sort().join("\n");
  insideMirror(join(MIRROR, "INDEX.md"));
  await Bun.write(join(MIRROR, "INDEX.md"), "# fal docs mirror\n\nSynced " + new Date().toISOString() + " from " + DOCS + " (" + ok + " files).\n\n" + index + "\n");
  await Bun.write(join(MIRROR, "llms.txt"), texts[0]);
  out("Synced " + ok + " files into " + MIRROR + (failed.length ? "\n" + failed.length + " failed:\n" + failed.join("\n") : ""), { ok, failed, mirror: MIRROR });
  if (failed.length > 10) process.exit(1);
}
function docsAge(): string {
  const f = join(MIRROR, "INDEX.md");
  if (!existsSync(f)) return "no mirror yet (fal.ts docs sync)";
  const d = Math.floor((Date.now() - statSync(f).mtimeMs) / 86_400_000);
  return "mirror synced " + d + " day(s) ago";
}

// ── commands ──
const HELP = "fal.ts — fal.ai from the command line\n\n" +
"  models [query] [--category text-to-video] [--limit 20] [--recent]   search the catalog\n" +
"  model <endpoint> [--schema]                                        one model, optionally its OpenAPI input/output\n" +
"  price <endpoint[,endpoint...]>                                     unit prices (up to 50)\n" +
"  estimate <endpoint> --input <json|@file>                           what this exact request would cost\n" +
"  run <endpoint> --input <json|@file> [--max-usd N] [--run-usd N] [--batch name] [--out dir] [--tag k=v] [--timeout 30] [--no-wait]\n" +
"                                                                     price-gated queue run; saves result.json and media\n" +
"  status|result|cancel <endpoint> <request_id>\n" +
"  upload <file>                                                      fal CDN URL for a local file\n" +
"  workflow run (--def <file.json> | <user/name>) --input <json|@file> --max-usd N [--accept-unpriced] [--run-usd N] [--batch name] [--steps] [--test-fallbacks]\n" +
"  workflow list [--search q] | workflow get <user/name>\n" +
"  balance | usage [--since YYYY-MM-DD] [--endpoint id]\n" +
"  docs sync | docs search <q> [--live] | docs status\n\n" +
"  --json on any command. Exit: 0 ok, 1 error, 2 no key, 3 fal refused/failed, 4 over ceiling or unpriced, 5 timed out (request still running).";

const [cmd, ...rest] = pos;
switch (cmd) {
  case "models": {
    const q = new URLSearchParams();
    if (rest[0]) q.set("q", rest.join(" "));
    if (typeof flags.category === "string") q.set("category", flags.category);
    q.set("limit", typeof flags.limit === "string" ? flags.limit : "20");
    if (flags.recent) q.set("sort", "recent");
    const k = await key(false);
    const r = await fetch(API + "/models?" + q, { headers: k ? { Authorization: "Key " + k } : {} });
    const j = await r.json() as any;
    if (!r.ok) die("models -> " + r.status + " " + JSON.stringify(j).slice(0, 400));
    const ms = j.models ?? [];
    out(ms.map((m: any) => (m.endpoint_id + "  [" + (m.metadata?.category ?? m.category ?? "?") + "]  " + (m.metadata?.display_name ?? "") + (m.metadata?.status && m.metadata.status !== "active" ? "  (" + m.metadata.status + ")" : ""))).join("\n") || "no matches", j);
    break;
  }
  case "model": {
    if (!rest[0]) die("model <endpoint>");
    const q = new URLSearchParams({ endpoint_id: rest[0] });
    if (flags.schema) q.set("expand", "openapi-3.0");
    const k = await key(false);
    const j = await (await fetch(API + "/models?" + q, { headers: k ? { Authorization: "Key " + k } : {} })).json() as any;
    const m = j.models?.[0];
    if (!m) die("no model " + rest[0]);
    out(JSON.stringify(flags.schema ? m : { endpoint_id: m.endpoint_id, ...m.metadata }, null, 2), m);
    break;
  }
  case "price": {
    if (!rest[0]) die("price <endpoint[,endpoint]>");
    const p = await unitPrice(rest.join(",").split(","));
    out((Array.isArray(p) ? p : [p]).map((x: any) => x.endpoint_id + "  $" + x.unit_price + " per " + x.unit + (x.currency && x.currency !== "USD" ? " " + x.currency : "")).join("\n"), p);
    break;
  }
  case "estimate": {
    if (!rest[0]) die("estimate <endpoint> --input <json>");
    const e = await estimate(rest[0], await readInput(flags.input));
    out(e.usd === null ? "no estimate (" + e.status + ")" : "$" + e.usd.toFixed(4), e.raw);
    break;
  }
  case "run": {
    const ep = rest[0]; if (!ep) die("run <endpoint> --input <json>");
    const input = await readInput(flags.input);
    const g = await gate(ep, input);
    await reserveRun(ep, g.usd, g.basis);
    const est = g.estimate;
    const extra: Record<string, string> = {};
    if (typeof flags.tag === "string") extra["X-Fal-Tags"] = flags.tag;
    const sub = await submit(ep, input, extra);
    console.error("fal: submitted " + sub.request_id);
    if (flags["no-wait"]) { out(sub.request_id, sub); break; }
    const res = await waitFor(sub, typeof flags.timeout === "string" ? Number(flags.timeout) : 30);
    const saved = await save(res, ep, { request_id: sub.request_id, estimate_usd: est, input });
    out("Saved to " + saved.dir + "\n" + saved.files.join("\n"), { request_id: sub.request_id, estimate_usd: est, ...saved, result: res });
    break;
  }
  case "status": case "result": case "cancel": {
    const [ep, id] = rest; if (!ep || !id) die(cmd + " <endpoint> <request_id>");
    const app = ep.split("/").slice(0, 2).join("/");
    const url = QUEUE + "/" + app + "/requests/" + id + (cmd === "status" ? "/status" : cmd === "cancel" ? "/cancel" : "");
    const r = await fetch(url, { method: cmd === "cancel" ? "PUT" : "GET", headers: await headers() });
    const j = await r.json().catch(() => ({})) as any;
    if (cmd === "result" && r.ok) { const saved = await save(j, ep, { request_id: id }); out("Saved to " + saved.dir, { ...saved, result: j }); }
    else out(JSON.stringify(j, null, 2), j);
    break;
  }
  case "upload": {
    const p = rest[0]; if (!p || !existsSync(p)) die("upload <existing file>");
    const f = Bun.file(p);
    const type = f.type || "application/octet-stream";
    const init = await fetch("https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3", { method: "POST", headers: await headers(), body: JSON.stringify({ content_type: type, file_name: basename(p) }) });
    if (!init.ok) die("upload initiate " + init.status + " " + (await init.text()).slice(0, 300), 3);
    const { upload_url, file_url } = await init.json() as any;
    const put = await fetch(upload_url, { method: "PUT", headers: { "Content-Type": type }, body: f });
    if (!put.ok) die("upload put " + put.status, 3);
    out(file_url, { file_url });
    break;
  }
  case "workflow": {
    const sub = rest[0];
    if (sub === "list") {
      const q = new URLSearchParams(); if (typeof flags.search === "string") q.set("search", flags.search);
      const j = await api("/workflows?" + q);
      out((j.workflows ?? []).map((w: any) => w.user_nickname + "/" + w.name + "  " + (w.title ?? "")).join("\n") || "no saved workflows", j);
    } else if (sub === "get") {
      if (!rest[1]) die("workflow get <user/name>");
      const j = await api("/workflows/" + rest[1]);
      out(JSON.stringify(j, null, 2), j);
    } else if (sub === "run") {
      if (MAX_USD === undefined) die("workflow run needs --max-usd: a workflow has no single estimate, so its ceiling is stated up front and checked against the sum of the steps' unit prices.", 4);
      const input = await readInput(flags.input);
      let endpoint: string, body: any, def: any;
      if (typeof flags.def === "string") { endpoint = "workflows/execute"; def = JSON.parse(await Bun.file(flags.def).text()); body = { input, workflow: def }; }
      else {
        if (!rest[1]) die("workflow run <user/name> or --def <file>");
        endpoint = "workflows/" + rest[1]; body = input;
        def = (await api("/workflows/" + rest[1]))?.workflow?.contents;
        if (!def?.nodes) die("saved workflow " + rest[1] + " came back without a definition (workflow.contents.nodes), so its steps cannot be priced", 1);
      }
      if (typeof flags.def === "string" && !body.workflow?.nodes) die("--def is in the old tutorial format (input/display nodes at the top level); fal answers that with a 500. Use {name, version, nodes, output, schema} (References/Capabilities.md § Workflows).", 1);
      const ceiling = MAX_USD;
      const unitSum = await workflowGate(def, ceiling);
      await reserveRun(endpoint, ceiling, "max-usd");
      const extra: Record<string, string> = flags.steps ? { "X-Fal-Workflow-Envelope": "true" } : {};
      if (typeof flags.def === "string") {
        // An inline definition runs on fal.run's stream endpoint; the queue has no workflows/execute app (404, 2026-12-12).
        const { res, events } = await streamWorkflow(body);
        const saved = await save(res, endpoint, { ceiling_usd: ceiling, unit_sum_usd: unitSum, input, events });
        out("Saved to " + saved.dir + "\n" + saved.files.join("\n"), { ...saved, events, result: res });
      } else {
        const s = await submit(endpoint, body, extra, flags["test-fallbacks"] ? "?fal_fallbacks=1" : "");
        console.error("fal: submitted " + s.request_id);
        const res = await waitFor(s, typeof flags.timeout === "string" ? Number(flags.timeout) : 30);
        const saved = await save(res, endpoint, { request_id: s.request_id, ceiling_usd: ceiling, unit_sum_usd: unitSum, input });
        out("Saved to " + saved.dir + "\n" + saved.files.join("\n"), { request_id: s.request_id, ...saved, result: res });
      }
    } else die("workflow run|list|get");
    break;
  }
  case "balance": {
    const j = await api("/account/billing?expand=credits");
    out("$" + j.credits?.current_balance + " " + (j.credits?.currency ?? ""), j);
    break;
  }
  case "usage": {
    const q = new URLSearchParams({ expand: "time_series", timeframe: "day" });
    if (typeof flags.since === "string") q.set("start", flags.since);
    if (typeof flags.endpoint === "string") q.set("endpoint_id", flags.endpoint);
    const j = await api("/models/usage?" + q);
    out(JSON.stringify(j, null, 2).slice(0, 6000), j);
    break;
  }
  case "docs": {
    const sub = rest[0];
    if (sub === "sync") await docsSync();
    else if (sub === "status") out(docsAge(), { status: docsAge(), mirror: MIRROR });
    else if (sub === "search") {
      const q = rest.slice(1).join(" "); if (!q) die("docs search <query>");
      if (flags.live) { const r = await fetch(DOCS + "/.well-known/search?q=" + encodeURIComponent(q)); out(await r.text(), null); break; }
      if (!existsSync(MIRROR)) die("no mirror yet: run fal.ts docs sync, or add --live");
      const p = Bun.spawnSync(["rg", "-i", "-l", "--sort", "path", q, MIRROR]);
      const files = p.stdout.toString().trim().split("\n").filter(Boolean);
      out(docsAge() + "\n" + (files.map((f) => f.replace(MIRROR + "/", "")).join("\n") || "no matches"), { files });
    } else die("docs sync|search|status");
    break;
  }
  default:
    console.log(HELP);
    if (cmd && cmd !== "help" && cmd !== "--help") process.exit(1);
}

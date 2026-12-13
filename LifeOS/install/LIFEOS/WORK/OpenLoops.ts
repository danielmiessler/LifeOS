#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 */
// OpenLoops: everything that is waiting on us, in one list, shown again every day until it is closed.
//
// A loop is one thing somebody is waiting for: a person who wrote and got no answer, a request the
// principal sent to the DA's mailbox, an unpaid invoice, a follow-up whose date passed, a top-priority
// card nobody touched, a workflow that keeps failing, a queue that is full. Every other part of the
// system reports such a thing once and then forgets it; this tool keeps it listed until it is gone.
//
//   OpenLoops.ts collect [--emit] [--json]   gather every source, write MEMORY/STATE/open-loops.json
//   OpenLoops.ts list [--kind K]             print the current list, oldest first
//   OpenLoops.ts close <id> --note "<why>"   close a loop that will never close by itself
//
// No model runs here. Sources are read live; a source that fails is listed as a loop of its own, so a
// broken collector never reads as "nothing waiting". Mailboxes and addresses come from
// USER/WORK/open-loops.json; with that file absent the mail sources are off and say so.

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseAddressList } from "../TOOLS/lib/MailAuth.ts";
import { invariant } from "../TOOLS/Invariant";
import { lifeosUserDir } from "../TOOLS/LifeosConfig";
import { parse as parseYaml } from "yaml";
import { pauseListed, readPauseNote } from "../WORKFLOWS/engine/paused.ts";

export type Loop = {
  id: string;        // stable across runs: "<kind>:<key>"
  kind: "forward" | "mail" | "invoice" | "followup" | "card" | "workflow" | "paused" | "queue" | "collector";
  title: string;
  who: string;       // who is waiting, or what is stuck
  since: string;     // YYYY-MM-DD
  age_days: number;
  move: string;      // the next move, in plain words
  ref: string;       // where to look
};

export type Msg = { id?: string; threadId?: string; from: string; to?: string; date: string; subject?: string; snippet?: string; labels?: string[] };
type Mailbox = { name: string; account: string | null; self: string };
type Config = { mailboxes: Mailbox[]; principal: string[]; da: string[]; window_days: number; min_age_days: number };

const LIFEOS = join(import.meta.dir, "..");
const TOOLS = join(LIFEOS, "TOOLS");
const STATE_DIR = join(LIFEOS, "MEMORY", "STATE");
const OUT = join(STATE_DIR, "open-loops.json");
const CONFIG = join(lifeosUserDir(), "WORK", "open-loops.json");
const CLOSED = join(lifeosUserDir(), "WORK", "open-loops-closed.jsonl");
const DAY = 86_400_000;
const AUTO = /(no-?reply|notifications?@|mailer-daemon|calendar-notification|invoice\+|receipts?@|@docs\.google\.com|bounce|newsletter@|alerts?@|digest@)/i;

export const ageDays = (iso: string, now = Date.now()): number => Math.max(0, Math.floor((now - Date.parse(iso)) / DAY));
const day = (ms: number | string): string => new Date(ms).toISOString().slice(0, 10);
const clean = (s: string): string => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
// The address a mail server reads: '"<boss@x>" <stranger@y>' is stranger@y. The plain reading stands in only when that parser is unsure.
const addr = (s: string): string => { const p = parseAddressList(s); return (p && p.length === 1 ? p[0]! : s.match(/<([^>]+)>/)?.[1] ?? s).trim().toLowerCase(); };
// The sender of a message, strictly: a From line the parser cannot read with certainty, or one naming several
// senders, is nobody's. The lenient reading above stays for our own To lists, which nobody outside writes.
const fromAddr = (s: string): string => { const p = parseAddressList(s); return p && p.length === 1 ? p[0]!.trim().toLowerCase() : ""; };
const person = (s: string): string => clean(s.replace(/<.*>/, "").replace(/"/g, "")) || addr(s);

async function run(cmd: string[], timeoutMs = 120_000): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  if (code !== 0) throw new Error(`${cmd.slice(1, 4).join(" ")} exited ${code}: ${(await new Response(p.stderr).text()).slice(0, 200)}`);
  return out;
}

export function readConfig(path = CONFIG): Config | null {
  if (!existsSync(path)) return null;
  const c = JSON.parse(readFileSync(path, "utf8")) as Partial<Config>;
  return { mailboxes: c.mailboxes ?? [], principal: (c.principal ?? []).map((a) => a.toLowerCase()), da: (c.da ?? []).map((a) => a.toLowerCase()), window_days: c.window_days ?? 45, min_age_days: c.min_age_days ?? 2 };
}

export function closedIds(path = CLOSED): Set<string> {
  if (!existsSync(path)) return new Set();
  return new Set(readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id));
}

const gmailCli = (mb: Mailbox, args: string[]) => run(["bun", join(TOOLS, "gmail.ts"), ...(mb.account ? ["--account", mb.account] : []), ...args]);
// A row gmail.ts could not read is {id, error}: it is not a message, and treating it as one sent "undefined" on as a thread id.
const rows = (out: string): Msg[] => out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) as Msg & { error?: string }; } catch { return null; } }).filter((m): m is Msg => !!m && !m.error && typeof m.threadId === "string");

/**
 * Every thread of a mailbox in one gmail.ts process (it used to be one process, and one token exchange, per thread).
 * A thread deleted since it was listed is skipped; any other failure is thrown, so a rate limit fails the mail source
 * loudly instead of reading as nothing waiting.
 */
async function threadsOf(gmail: MailReader, mb: Mailbox, tids: string[]): Promise<Map<string, Msg[]>> {
  const out = new Map<string, Msg[]>();
  for (let i = 0; i < tids.length; i += 200) {
    for (const line of (await gmail(mb, ["threadmany", tids.slice(i, i + 200).join(",")])).split("\n")) {
      if (!line.trim().startsWith("{")) continue;
      const t = JSON.parse(line) as { threadId: string; messages?: Msg[]; error?: string };
      if (t.error) { if (/^404\b/.test(t.error)) continue; throw new Error("gmail.ts threadmany: " + t.error); }
      out.set(t.threadId, t.messages ?? []);
    }
  }
  return out;
}

/**
 * Whether the newest message of a thread leaves someone waiting. Pure, so it can be tested.
 * `ours` is every address that counts as us in this mailbox. In the DA's own mailbox the principal
 * is not "us": a message from the principal with nothing from the DA after it is a request to the DA.
 */
export function threadLoop(msgs: Msg[], ours: Set<string>, principal: Set<string>, daMailbox: boolean, now = Date.now(), minAge = 2): { kind: "forward" | "mail"; last: Msg } | null {
  // A draft is a reply nobody sent: it answers nothing.
  const sent = msgs.filter((m) => !(m.labels ?? []).includes("DRAFT"));
  if (!sent.length) return null;
  const last = sent[sent.length - 1]!;
  const from = fromAddr(last.from);
  if (ageDays(last.date, now) < minAge) return null;
  if (daMailbox && principal.has(from)) return { kind: "forward", last };
  if (ours.has(from) || AUTO.test(from)) return null;
  return { kind: "mail", last };
}

function mailLoop(mb: Mailbox, tid: string, kind: "forward" | "mail", m: Msg, now: number): Loop {
  const said = clean(m.snippet ?? "").slice(0, 110);
  return {
    id: `${kind}:${mb.name}:${tid}`, kind, title: clean(m.subject ?? "(no subject)").slice(0, 80),
    who: kind === "forward" ? "the principal asked the DA" : person(m.from),
    since: day(m.date), age_days: ageDays(m.date, now),
    move: kind === "forward" ? `Do it, or say what is in the way: "${said}"` : `Answer it, draft the answer, or close it: "${said}"`,
    ref: `gmail ${mb.name} thread ${tid}`,
  };
}

/** How mailLoops reads a mailbox: gmail.ts by default, a stand-in under test. */
type MailReader = (mb: Mailbox, args: string[]) => Promise<string>;

export async function mailLoops(cfg: Config, now: number, gmail: MailReader = gmailCli): Promise<Loop[]> {
  const all = new Set([...cfg.principal, ...cfg.da]);
  const da = new Set(cfg.da);
  const principal = new Set(cfg.principal);
  const loops: Loop[] = [];
  const sentTo = new Set<string>();
  const answered = new Map<string, Set<string>>();
  // Pass 1: threads we wrote in, where the other side spoke last.
  for (const mb of cfg.mailboxes) {
    const isDa = da.has(mb.self.toLowerCase());
    const sent = rows(await gmail(mb, ["list", `in:sent newer_than:${cfg.window_days}d`, "400"]));
    for (const m of sent) for (const a of (m.to ?? "").split(",")) if (a.trim()) sentTo.add(addr(a));
    const tids = [...new Set(sent.map((m) => m.threadId!))];
    answered.set(mb.name, new Set(tids));
    for (const [tid, messages] of tids.length ? await threadsOf(gmail, mb, tids) : new Map<string, Msg[]>()) {
      const hit = threadLoop(messages, isDa ? da : all, principal, isDa, now, cfg.min_age_days);
      if (hit) loops.push(mailLoop(mb, tid, hit.kind, hit.last, now));
    }
  }
  // Pass 2: mail in a thread we never answered at all, from the principal (in the DA's mailbox) or
  // from someone we have written to before.
  for (const mb of cfg.mailboxes) {
    const isDa = da.has(mb.self.toLowerCase());
    const inbound = rows(await gmail(mb, ["list", `newer_than:${cfg.window_days}d -in:sent -category:promotions -category:social -category:forums`, "500"]));
    // A request from the principal never ages out of the window and is read whatever Gmail filed it
    // under: a forwarded receipt or promotion lands in a category the query above leaves out.
    const asked = isDa && cfg.principal.length ? rows(await gmail(mb, ["list", `from:(${cfg.principal.join(" OR ")}) newer_than:${cfg.window_days * 4}d -in:sent`, "200"])) : [];
    const newest = new Map<string, Msg>();
    for (const m of [...asked, ...inbound]) if (!newest.has(m.threadId!)) newest.set(m.threadId!, m);
    const waiting = [...newest].filter(([tid, m]) => !answered.get(mb.name)?.has(tid) && ageDays(m.date, now) >= cfg.min_age_days);
    // The principal's requests in the DA's mailbox are settled by their threads, read together in one call.
    const askTids = isDa ? waiting.filter(([, m]) => principal.has(fromAddr(m.from))).map(([tid]) => tid) : [];
    const askThreads = askTids.length ? await threadsOf(gmail, mb, askTids) : new Map<string, Msg[]>();
    for (const [tid, m] of waiting) {
      const from = fromAddr(m.from);
      if (isDa && principal.has(from)) {
        // The answered set above covers only the sent window, and a request stays listed four windows long: an answer
        // older than one window is not in it. The thread itself says whether the DA spoke after the principal.
        const open = threadLoop(askThreads.get(tid) ?? [], da, principal, true, now, cfg.min_age_days);
        if (open?.kind === "forward") loops.push(mailLoop(mb, tid, "forward", open.last, now));
        continue;
      }
      if (all.has(from) || AUTO.test(from) || !sentTo.has(from)) continue;
      loops.push(mailLoop(mb, tid, "mail", m, now));
    }
  }
  return loops;
}

async function invoiceLoops(now: number): Promise<Loop[]> {
  const list = JSON.parse(await run(["bun", join(TOOLS, "InvoiceWatch.ts"), "list", "--json"])) as { id: string; number: string; customer: string; amount: number; currency: string; due: string | null; status: string }[];
  return list.filter((i) => i.status === "open" && i.due && Date.parse(i.due) < now).map((i) => ({
    id: `invoice:${i.id}`, kind: "invoice" as const, title: `Invoice ${i.number} unpaid, ${i.currency.toUpperCase()} ${(i.amount / 100).toFixed(2)}`, who: i.customer,
    since: i.due!, age_days: ageDays(i.due!, now), move: "Read the customer's mail for what is blocking payment, then answer it or send a nudge.", ref: `stripe ${i.id}`,
  }));
}

export function followupLoops(dir: string, now = Date.now()): Loop[] {
  if (!existsSync(dir)) return [];
  const loops: Loop[] = [];
  for (const f of readdirSync(dir).filter((f) => f.startsWith("followup-") && f.endsWith(".workflow.yaml"))) {
    const s = readFileSync(join(dir, f), "utf8");
    if (/^enabled:\s*false/m.test(s)) continue;
    const when = s.match(/^\s*at:\s*"([^"]+)"/m)?.[1] ?? s.match(/checkOn:\s*"([^"]+)"/)?.[1];
    if (!when || Date.parse(when) >= now) continue;
    const name = f.replace(".workflow.yaml", "");
    const what = clean(s.match(/^description:\s*"?(.*?)"?$/m)?.[1] ?? name).replace(/^Follow-up:\s*/i, "").slice(0, 110);
    loops.push({ id: `followup:${name}`, kind: "followup", title: name.replace(/^followup-/, ""), who: "a follow-up whose date passed", since: day(when), age_days: ageDays(when, now), move: `Check whether it happened, then remove the workflow or act: ${what}`, ref: `workflow ${name}` });
  }
  return loops;
}

/**
 * Paused workflows waiting on something (Workflows ISA ISC-1391, Work ISA ISC-1331), named one by one in the
 * digest every session reads, from the moment of the pause until it is resumed or retired: a pause with no
 * note, a workflow whose every trigger is switched off, or a pause whose note names a condition (or a date
 * that has arrived). A note that starts "by design" is a workflow shipped off and is not listed. The loop id
 * carries the pause's start and reason (or the file's change time when there is no note), so closing one loop
 * covers that pause only and never hides a later one.
 */
export function pausedLoops(dir: string, now = Date.now(), zone?: string): Loop[] {
  if (!existsSync(dir)) return [];
  const loops: Loop[] = [];
  const at = (ms: number) => ({ since: day(ms), age_days: ageDays(new Date(ms).toISOString(), now) });
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".workflow.yaml"))) {
    const path = join(dir, f);
    let doc: { enabled?: unknown; paused?: unknown; triggers?: unknown } | null;
    try { doc = parseYaml(readFileSync(path, "utf8")); } catch { continue; }
    if (!doc || typeof doc !== "object") continue;
    const name = f.replace(".workflow.yaml", "");
    const ref = `workflow show ${name}`;
    const triggers = Array.isArray(doc.triggers) ? doc.triggers as { enabled?: unknown }[] : [];
    if (doc.enabled !== false) {
      // Switched on but still carrying a pause note: the definition fails validation, so it neither runs nor reads as paused.
      if (doc.paused !== undefined) {
        loops.push({ id: `paused:${name}:orphan:${statSync(path).mtimeMs}`, kind: "paused", title: `${name}: switched on but still carries a pause note, so it is invalid and does not run`, who: "a workflow that silently stopped", ...at(statSync(path).mtimeMs), move: "Delete its paused: block by hand (resume refuses an invalid file), then validate it.", ref });
        continue;
      }
      if (triggers.length && triggers.every((t) => t && t.enabled === false)) {
        loops.push({ id: `paused:${name}:triggers:${statSync(path).mtimeMs}`, kind: "paused", title: `${name}: every trigger is switched off, no reason recorded`, who: "a paused workflow nobody owns", ...at(statSync(path).mtimeMs), move: "Find why its triggers were switched off; switch them back on, retire it, or pause it with --until.", ref });
      }
      continue;
    }
    const note = readPauseNote(doc.paused, false);
    if (typeof note === "string") {
      loops.push({ id: `paused:${name}:nonote:${statSync(path).mtimeMs}`, kind: "paused", title: `${name}: no reason recorded`, who: "a paused workflow nobody owns", ...at(statSync(path).mtimeMs), move: "Find why it was paused; resume it, retire it, or pause it again with --until.", ref });
      continue;
    }
    if (!pauseListed(note, now, zone)) continue;
    loops.push({ id: `paused:${name}:${note.since}:${createHash("sha1").update(note.until).digest("hex").slice(0, 8)}`, kind: "paused", title: `${name}: until ${note.until.slice(0, 100)}`, who: "a paused workflow waiting on something", ...at(Date.parse(note.since)), move: "Check whether what it waits on has happened; resume it, retire it, or ask the principal the ruling it waits on.", ref });
  }
  return loops;
}

function cardLoops(now: number): Loop[] {
  const p = join(STATE_DIR, "work-attention.json");
  if (!existsSync(p)) return [];
  const a = JSON.parse(readFileSync(p, "utf8")) as { stale_p1?: { number: number; title: string; idle_days: number }[] };
  return (a.stale_p1 ?? []).map((c) => ({ id: `card:${c.number}`, kind: "card" as const, title: c.title.slice(0, 80), who: "a top-priority card nobody touched", since: day(now - c.idle_days * DAY), age_days: c.idle_days, move: "Work it, lower its priority with a reason, or close it.", ref: `work #${c.number}` }));
}

async function workflowLoops(now: number): Promise<Loop[]> {
  const raw = JSON.parse(await run(["bun", join(LIFEOS, "WORKFLOWS", "workflow.ts"), "runs", "--status", "failed", "--since", "1d", "--limit", "500", "--json"]));
  const runs = (raw.runs ?? raw) as { workflow?: string; name?: string }[];
  const by = new Map<string, number>();
  for (const r of runs) { const n = r.workflow ?? r.name ?? "?"; by.set(n, (by.get(n) ?? 0) + 1); }
  return [...by].filter(([, n]) => n >= 3).map(([name, n]) => ({ id: `workflow:${name}`, kind: "workflow" as const, title: `${name} failed ${n} times in a day`, who: "a workflow that keeps failing", since: day(now), age_days: 0, move: "Read the last failed run, fix the cause, or pause it with a reason.", ref: `workflow runs ${name} --status failed` }));
}

/**
 * The full sources in `Upgrades.ts budget` output. Only a row marked FULL counts: a budget-0 source prints PAUSED, a
 * deliberate stop rather than a queue to empty, so it is never a loop (health triage F4). Pure.
 */
export function fullQueues(budgetOut: string): { source: string; open: number; budget: number }[] {
  return budgetOut.split("\n").map((l) => l.match(/^(\S+)\s+(\d+) open\s+budget (\d+)\s+FULL\s*$/)).filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ source: m[1]!, open: Number(m[2]), budget: Number(m[3]) }));
}

async function queueLoops(now: number): Promise<Loop[]> {
  const out = await run(["bun", join(TOOLS, "Upgrades.ts"), "budget"]);
  return fullQueues(out).map((q) => ({ id: `queue:upgrades:${q.source}`, kind: "queue" as const, title: `Upgrades from ${q.source}: ${q.open} open against a budget of ${q.budget}`, who: "a full queue, so new findings cannot be filed", since: day(now), age_days: 0, move: "Decide or expire its open records.", ref: "Upgrades.ts stale" }));
}

export async function collect(now = Date.now()): Promise<Loop[]> {
  const cfg = readConfig();
  const sources: [string, () => Promise<Loop[]>][] = [
    ["mail", () => (cfg ? mailLoops(cfg, now) : Promise.reject(new Error("no USER/WORK/open-loops.json, so the mail sources are off")))],
    ["invoices", () => invoiceLoops(now)],
    ["followups", async () => followupLoops(join(lifeosUserDir(), "WORKFLOWS"), now)],
    ["cards", async () => cardLoops(now)],
    ["workflows", () => workflowLoops(now)],
    ["paused", async () => pausedLoops(join(lifeosUserDir(), "WORKFLOWS"), now)],
    ["queues", () => queueLoops(now)],
  ];
  const settled = await Promise.allSettled(sources.map(([, fn]) => fn()));
  const closed = closedIds();
  const loops: Loop[] = [];
  settled.forEach((s, i) => {
    if (s.status === "fulfilled") loops.push(...s.value.filter((l) => !closed.has(l.id)));
    else loops.push({ id: `collector:${sources[i]![0]}`, kind: "collector", title: `The ${sources[i]![0]} source could not be read`, who: "the open-loops collector", since: day(now), age_days: 0, move: String(s.reason?.message ?? s.reason).slice(0, 160), ref: "LIFEOS/WORK/OpenLoops.ts" });
  });
  return loops.sort((a, b) => b.age_days - a.age_days);
}

const ORDER: Loop["kind"][] = ["forward", "mail", "invoice", "followup", "card", "workflow", "paused", "queue", "collector"];
const LABEL: Record<Loop["kind"], string> = { forward: "Requests to me unanswered", mail: "People waiting on a reply", invoice: "Invoices unpaid past due", followup: "Follow-ups past their date", card: "Top-priority cards untouched", workflow: "Workflows failing", paused: "Workflows paused, waiting on something", queue: "Queues full", collector: "Sources unreadable" };

export function summary(loops: Loop[]): string[] {
  const lines: string[] = [];
  for (const k of ORDER) {
    const of = loops.filter((l) => l.kind === k).sort((a, b) => b.age_days - a.age_days);
    if (!of.length) continue;
    // Paused workflows are named one by one, newest first, so a fresh pause is never hidden behind an old one (ISC-1331).
    if (k === "paused") { lines.push(`- ${LABEL[k]}: ${of.length}: ${[...of].reverse().map((l) => `${l.ref.replace(/^workflow show /, "")} ${l.age_days}d`).join(", ")}`); continue; }
    lines.push(`- ${LABEL[k]}: ${of.length}, oldest ${of[0]!.age_days}d (${of[0]!.who}: ${of[0]!.title})`);
  }
  return lines;
}

export function write(loops: Loop[], out = OUT): void {
  const ids = new Set<string>();
  for (const l of loops) { invariant(/^[a-z]+:.+/.test(l.id), `bad loop id ${l.id}`); invariant(!ids.has(l.id), `duplicate loop ${l.id}`); ids.add(l.id); }
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${out}.tmp`;
  writeFileSync(tmp, JSON.stringify({ updated: new Date().toISOString(), count: loops.length, summary: summary(loops), loops }, null, 2) + "\n");
  renameSync(tmp, out);
}

function emit(loops: Loop[]): void {
  if (!loops.length) return;
  const text = `🔁 ${loops.length} things are waiting on us. ${summary(loops).slice(0, 3).map((l) => l.replace(/^- /, "")).join(" · ")}`.slice(0, 390);
  const dir = mkdtempSync(join(tmpdir(), "openloops-"));
  try {
    const file = join(dir, "text.txt");
    writeFileSync(file, text, { mode: 0o600 });
    Bun.spawnSync(["bun", join(LIFEOS, "VIGIL", "Vigil.ts"), "emit", "--text-file", file, "--source", "work", "--key", `openloops:${day(Date.now())}`, "--severity", "medium", "--class", "ops"], { stdout: "ignore", stderr: "inherit", timeout: 60_000 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "collect") {
    const loops = await collect();
    write(loops);
    if (rest.includes("--emit")) emit(loops);
    if (rest.includes("--json")) console.log(JSON.stringify({ ok: true, count: loops.length, forwards: loops.filter((l) => l.kind === "forward").length }));
    else console.log([`${loops.length} open loops`, ...summary(loops)].join("\n"));
  } else if (cmd === "list") {
    const kind = rest[rest.indexOf("--kind") + 1];
    const { loops } = JSON.parse(readFileSync(OUT, "utf8")) as { loops: Loop[] };
    for (const l of loops.filter((x) => !rest.includes("--kind") || x.kind === kind)) console.log(`${String(l.age_days).padStart(3)}d  ${l.id}\n      ${l.who}: ${l.title}\n      ${l.move}`);
  } else if (cmd === "close") {
    const id = rest[0];
    const note = rest[rest.indexOf("--note") + 1];
    invariant(!!id && /^[a-z]+:.+/.test(id), "close needs a loop id");
    invariant(rest.includes("--note") && !!note && note.length >= 4, "close needs --note with the reason");
    mkdirSync(join(lifeosUserDir(), "WORK"), { recursive: true });
    appendFileSync(CLOSED, JSON.stringify({ id, closed: new Date().toISOString(), note }) + "\n");
    console.log(`closed ${id}`);
  } else {
    console.error("usage: OpenLoops.ts collect [--emit] [--json] | list [--kind K] | close <id> --note <why>");
    process.exit(2);
  }
}

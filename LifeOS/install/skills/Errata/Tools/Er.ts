#!/usr/bin/env bun
/**
 * @version 1.1.0.0
 * Er.ts — file one erratum from the principal's words (the /er command).
 *
 *   bun Er.ts [-h|--help] [--product] [--channel <channel>] [--system <name>] [--session <id>] [--transcript <path>] "<text>"
 *
 * A leading tag sets the kind (bug: feature: praise: question: incident:);
 * default is complaint. The text after the tag is written verbatim.
 *
 * The /er command's own words are never filed (Errata ISA ISC-244): a bare `review` or `list` lists recent entries,
 * `show ERR-…` opens one, and `triage` runs enrichment then triage, each through Errata.ts. On 2026-12-04 two ledger
 * rows held the complaint "review", filed when the command word reached this add path.
 */
import { outputIdsSince, readTranscript, tildePath, writeReactionLabels } from "../../../LIFEOS/ERRATA/Capture";
import { ErrataStore } from "../../../LIFEOS/ERRATA/Store";
import { frustrationRead } from "../../../LIFEOS/ERRATA/Signals";
import { CHANNELS, SYSTEMS, type Channel, type Kind, type System } from "../../../LIFEOS/ERRATA/Schema";
import { sessionTranscript } from "../../../LIFEOS/TOOLS/lib/SessionAsk";
import { join } from "node:path";

const TAGS: Record<string, Kind> = {
  bug: "bug", feature: "feature-request", feat: "feature-request", praise: "praise",
  question: "question", q: "question", incident: "incident", complaint: "complaint",
};

export const ER_USAGE = "usage: er [--product] [--channel <channel>] [--system <name>] [--session <id>] [--transcript <path>] [--] \"<text>\"\n  A leading tag (bug: feature: praise: question: incident:) sets the kind; default is complaint.\n  -h, --help  print this and exit. -- ends options, so a complaint that is literally a flag can be filed.\n  review | list | show ERR-… | triage  run that action through Errata.ts and file nothing.";

type ErArgs = { text: string; kind: Kind; product: boolean; system: System; session?: string; transcript?: string; channel: Channel; help: boolean };

// public issue #2430, @pybe: --help, -h and mistyped flags used to be filed as complaints, and a value flag
// with no value read past the end of argv. Option-shaped tokens (start with "-", no spaces) are now parsed
// or refused; "--" ends option parsing; anything with a space is complaint text and files verbatim.
export function parseErArgs(argv: string[]): ErArgs {
  let product = false; let help = false; let channel: Channel = "er-command"; let system: System = "lifeos"; let session: string | undefined; let transcript: string | undefined;
  const rest: string[] = [];
  let firstError: string | undefined;
  const value = (flag: string, i: number): string => {
    const v = argv[i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    try {
      if (a === "--") { rest.push(...argv.slice(i + 1)); break; }
      else if (a === "--help" || a === "-h") help = true;
      else if (a === "--product") product = true;
      else if (a === "--system") { const v = value(a, ++i); if (!(SYSTEMS as readonly string[]).includes(v)) throw new Error(`unknown system: ${v}`); system = v as System; }
      else if (a === "--channel") { const v = value(a, ++i); if (!(CHANNELS as readonly string[]).includes(v)) throw new Error(`unknown channel: ${v}`); channel = v as Channel; }
      else if (a === "--session") session = value(a, ++i);
      else if (a === "--transcript") transcript = value(a, ++i);
      else if (a.length > 1 && a.startsWith("-") && !/\s/.test(a)) throw new Error(`unknown argument: ${a} (put -- before text that starts with a dash)`);
      else rest.push(a);
    } catch (err) { firstError ??= err instanceof Error ? err.message : String(err); }
  }
  // Help wins over any other mistake: the user asked how to use it.
  if (help) return { text: "", kind: "complaint", product, system, session, transcript, channel, help: true };
  if (firstError) throw new Error(firstError);
  let text = rest.join(" ").trim();
  let kind: Kind = "complaint";
  const m = text.match(/^([a-z]+):\s*/i);
  if (m && TAGS[m[1].toLowerCase()]) { kind = TAGS[m[1].toLowerCase()]; text = text.slice(m[0].length).trim(); }
  if (!text) throw new Error("nothing to file");
  return { text, kind, product, system, session, transcript, channel, help: false };
}

/** A command the /er door runs instead of filing: the Review and Triage intents' words. */
export type ErCommand = { action: "list" } | { action: "show"; id: string } | { action: "triage" };

/** The /er command a payload names, or null when it is something to file. Only the whole payload counts: "review the deploy" is a complaint. */
export function erCommand(text: string): ErCommand | null {
  const t = text.trim().replace(/\s+/g, " ");
  if (/^(review|list)$/i.test(t)) return { action: "list" };
  if (/^triage$/i.test(t)) return { action: "triage" };
  const show = /^show (ERR-\S+)$/i.exec(t);
  return show ? { action: "show", id: show[1]! } : null;
}

/** Errata.ts argument lists, in order, that carry out an /er command. */
export function erCommandArgs(c: ErCommand): string[][] {
  if (c.action === "list") return [["list", "--limit", "20"]];
  if (c.action === "show") return [["show", c.id]];
  return [["enrich"], ["triage"]];
}

/** Runs one Errata.ts command against the given ledger, output straight to the terminal; returns its exit code. */
export type ErrataRunner = (args: string[], store: ErrataStore) => number;
const ERRATA_CLI = join(import.meta.dir, "../../../LIFEOS/ERRATA/Errata.ts");
export const runErrata: ErrataRunner = (args, store) =>
  Bun.spawnSync(["bun", ERRATA_CLI, ...args], { stdio: ["inherit", "inherit", "inherit"], env: { ...process.env, ERRATA_DIR: store.dir, ERRATA_TENANT_DIR: store.tenantDir } }).exitCode ?? 1;

export function fileErratum(argv: string[], store = new ErrataStore()) {
  const a = parseErArgs(argv);
  if (a.help) throw new Error("help requested; nothing to file");
  if (erCommand(a.text)) throw new Error(`"${a.text}" is an /er command, not a complaint; nothing filed`);
  const currentSession = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID;
  const sessionId = a.session ?? currentSession ?? null;
  const transcript = a.transcript ?? (sessionId ? sessionTranscript(sessionId) ?? undefined : undefined);
  const t = readTranscript(transcript, {
    isFilingPrompt: sessionId === currentSession ? () => true : undefined,
  });
  const fr = frustrationRead(a.text);
  const row = store.append({
    system: a.system,
    target: a.product ? "lifeos-product" : "instance",
    source: "principal",
    channel: a.channel,
    kind: a.kind,
    frustration: a.kind === "praise" ? 0 : fr.score,
    complaint: a.text,
    context: {
      requested: t.requested, doing: t.tool_calls.length ? t.tool_calls.map((c) => `${c.name}: ${c.summary}`).join(" · ") : null,
      response_preview: t.response_preview, response_hash: t.response_hash,
      session_id: sessionId, output_ids: outputIdsSince(sessionId, t.requested_ts, undefined, undefined, t.filing_prompt_ts),
      cwd: t.cwd ?? tildePath(process.cwd()), model: t.model, tool_calls: t.tool_calls,
      ...(t.dispatches.length ? { dispatches: t.dispatches } : {}),
    },
    reporter: { id: "principal", role: "principal" },
  });
  if (row) writeReactionLabels(row);
  return row;
}

export interface CliIo { out: (s: string) => void; err: (s: string) => void }

export function runCli(argv: string[], io: CliIo = { out: (s) => console.log(s), err: (s) => console.error(s) }, store = new ErrataStore(), run: ErrataRunner = runErrata): number {
  try {
    const parsed = parseErArgs(argv);
    if (parsed.help) { io.out(ER_USAGE); return 0; }
    // Only an untagged payload is a command; "bug: triage" carries a kind, so it goes to fileErratum, which refuses it.
    const command = parsed.kind === "complaint" ? erCommand(parsed.text) : null;
    if (command) {
      // The door's own words run their action and file nothing; a failing step stops the ones after it.
      for (const args of erCommandArgs(command)) { const code = run(args, store); if (code !== 0) return code; }
      return 0;
    }
    const e = fileErratum(argv, store);
    if (!e) { io.err("duplicate; nothing filed"); return 1; }
    io.out(`${e.id} · ${e.kind} · ${e.system}${e.target === "lifeos-product" ? " · product" : ""}`);
    return 0;
  } catch (err) {
    io.err(`er: ${err instanceof Error ? err.message : err}`); return 2;
  }
}

if (import.meta.main) process.exit(runCli(process.argv.slice(2)));

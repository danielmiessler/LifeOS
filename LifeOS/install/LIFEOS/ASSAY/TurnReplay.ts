/**
 * @version 1.0.0.0
 * TurnReplay.ts — paired replay of one recorded turn: proves a prompt or behavior fix (Replay ISA ISC-332..336).
 *
 *   bun LIFEOS/ASSAY/Assay.ts replay --turn <fixture.json> (--fix <system prompt file> | --fix-append <file>)
 *        (--expect <regex> | --refute <regex>)... [--k 5] [--model <id>] [--restore-archive] [--json]
 *
 * The fixture comes from `LIFEOS/REPLAY/Rewind.ts input`. Two arms run the same rendered turn k times each on one
 * pinned model: the control on the system prompt the turn ran under, restored byte-exact from the archive pointer
 * the fixture carries, and the treatment on the fixed prompt. Each reply passes when every `--expect` matches and
 * no `--refute` does (the cheapest honest check; judged checks are the next step). Assay's `proportionVerdict`
 * reads the two pass rates, and one `turn-replay` row goes to Replay with ids and counts only.
 *
 * Slice 1 limit (ISC-336, open): the model sees the conversation tail rendered as text and answers in text. It
 * cannot call the turn's tools, so a miss made by a tool call is replayed through what the reply says it will do.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { invariant } from "../TOOLS/Invariant";
import type { InferenceOptions, InferenceResult } from "../TOOLS/Inference";
import { proportionVerdict, type ProportionChange } from "./Impact";

export const DEFAULT_K = 5;
export const MAX_K = 20;
/** The rendered conversation tail the model reads, in characters (about 15k tokens). */
export const TAIL_CHARS = 60_000;
const POINTER_RE = /\[lifeos-archive:v1:[a-z]:[0-9a-f]{64}:\d+\]/;

export type Block = { type?: string; text?: string; name?: string; input?: unknown; content?: unknown; thinking?: string };
export type TurnFixture = { v: number; session: string; turn: number; prompt: string; model: string | null; system: unknown; messages: { role: string; content: unknown }[] };
export type Check = { expect: RegExp[]; refute: RegExp[] };
export type ArmName = "control" | "treatment";
export type ReplayVendor = "anthropic" | "openai" | "google";

/**
 * The vendor a pinned model id or tier alias belongs to. Inference resolves a call with no vendor through
 * inference-vendor.json by level, and its OpenAI lane swaps any model that is not an OpenAI id for its own lane model, so a
 * pin left without a vendor can be answered by a different model than the one named. An id this cannot place is refused.
 */
export function vendorForModel(model: string): ReplayVendor {
  const m = model.trim().toLowerCase();
  const vendor: ReplayVendor | undefined = /^(claude|opus|sonnet|haiku|fable)\b/.test(m) ? "anthropic" : /^(gpt|o\d|codex|chatgpt)/.test(m) ? "openai" : /^gemini/.test(m) ? "google" : undefined;
  invariant(vendor, `no vendor is known for the model "${model}"; pin a claude, opus, sonnet, haiku, fable, gpt or gemini model`);
  return vendor;
}

const modelCore = (m: string): string => m.trim().toLowerCase().replace(/\[[^\]]*\]$/, "");
/** Pure: whether the model a call reports having run is the one that was pinned (an id, or a tier alias inside the executed id). */
export const modelMatchesPin = (executed: string, pin: string): boolean => {
  const e = modelCore(executed), p = modelCore(pin);
  return e.includes(p) || p.includes(e);
};
export type ArmResult = { arm: ArmName; pass: number; n: number; errors: number; models: string[] };
export type TurnReplayResult = {
  fixture: string; session: string; turn: number; at: string; model: string; k: number; check: { expect: string[]; refute: string[] };
  arms: ArmResult[]; verdict: ProportionChange; error?: string;
};

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)} …[${s.length - n} more]` : s);

/** Pure: one message's content as plain text; thinking dropped, tool calls and results summarized. */
export function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Block[]).map((b) => {
    if (b?.type === "text" && typeof b.text === "string") return b.text;
    if (b?.type === "tool_use") return `[tool call ${b.name ?? "?"}: ${clip(JSON.stringify(b.input ?? {}), 400)}]`;
    if (b?.type === "tool_result") return `[tool result: ${clip(typeof b.content === "string" ? b.content : blockText(b.content), 600)}]`;
    return "";
  }).filter(Boolean).join("\n");
}

/** Pure: the user and assistant messages, newest kept, as a transcript of at most `max` characters ending on the turn's prompt. */
export function renderConversation(messages: TurnFixture["messages"], max = TAIL_CHARS): string {
  const lines: string[] = [];
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = blockText(m.content).trim();
    if (!text) continue;
    const line = `${m.role === "user" ? "USER" : "ASSISTANT"}: ${text}`;
    if (used + line.length > max) { lines.push("(earlier conversation omitted)"); break; }
    lines.push(line);
    used += line.length;
  }
  return [...lines.reverse(), "", "Reply to the last USER message as you would in this session."].join("\n\n");
}

/**
 * The system prompt text a fixture recorded, every archive pointer restored through `restore`. Archive pointers are
 * structural JSON (a whole quoted string value), so the restore runs on the serialized blocks before they are joined.
 */
export async function systemText(system: unknown, restore: (json: string) => Promise<string>): Promise<string> {
  const json = JSON.stringify(system ?? null);
  const restored = POINTER_RE.test(json) ? (JSON.parse(await restore(json)) as unknown) : system;
  const text = typeof restored === "string" ? restored : Array.isArray(restored) ? (restored as Block[]).map((b) => (typeof b?.text === "string" ? b.text : "")).filter(Boolean).join("\n\n") : "";
  invariant(text.length > 0, "the fixture carries no system prompt");
  invariant(!POINTER_RE.test(text), "the restored system prompt still holds an archive pointer");
  return text;
}

/** Restores archive pointers from the encrypted store (Archive.ts), the way `Archive.ts restore` does. */
export async function archiveRestore(text: string): Promise<string> {
  // The archive is a private store, so an install without it cannot restore pointers and says so.
  const archive = join(import.meta.dir, "..", "ARCHIVE", "Archive.ts");
  if (!existsSync(archive)) throw new Error(`the turn's system prompt holds archive pointers, and the archive tool (${archive}) is not installed`);
  const A = (await import(archive)) as typeof import("../ARCHIVE/Archive");
  const key = A.readKey();
  invariant(key, "no archive key in the Keychain; the turn's system prompt cannot be restored");
  const keys = A.deriveKeys(key);
  const store = process.env.LIFEOS_ARCHIVE_STORE_DIR ? A.dirStore(process.env.LIFEOS_ARCHIVE_STORE_DIR) : await A.r2Store();
  const got = new Map<string, string>();
  for (const { id } of A.pointersIn(text)) {
    if (got.has(id)) continue;
    const b = await store.get(id);
    invariant(b, `archive object ${id.slice(0, 12)} is missing`);
    got.set(id, A.open(keys, b));
  }
  return A.restoreText(text, (id) => got.get(id));
}

/** Pure: whether one reply passes: every expect matches, no refute does. */
export const passes = (reply: string, c: Check): boolean => c.expect.every((r) => r.test(reply)) && !c.refute.some((r) => r.test(reply));

export type ReplayDeps = {
  call?: (o: InferenceOptions) => Promise<InferenceResult>;
  restore?: (text: string) => Promise<string>;
  write?: (row: Record<string, unknown>) => unknown;
  now?: () => Date;
  concurrency?: number;
};

const defaultWrite = (row: Record<string, unknown>): unknown => {
  if (process.env.NODE_ENV === "test" && !process.env.STATVS_DIR) return false;
  const { append } = require("../REPLAY/lib/record") as { append: (r: Record<string, unknown>) => unknown };
  return append(row);
};

/** Run both arms, pin the model, read the verdict, write the Replay row. */
export async function pairedReplay(opts: { fixturePath: string; fixture: TurnFixture; fix: { system?: string; append?: string }; check: Check; k?: number; model?: string; allowArchiveRestore?: boolean }, deps: ReplayDeps = {}): Promise<TurnReplayResult> {
  const k = opts.k ?? DEFAULT_K;
  invariant(Number.isInteger(k) && k >= 1 && k <= MAX_K, `k is a whole number from 1 to ${MAX_K}`);
  invariant(opts.check.expect.length + opts.check.refute.length > 0, "a replay needs at least one --expect or --refute check");
  invariant(Boolean(opts.fix.system) !== Boolean(opts.fix.append), "give exactly one of --fix or --fix-append");
  const model = opts.model ?? opts.fixture.model;
  invariant(model, "the fixture recorded no model; pass --model to pin one");
  const f = opts.fixture;
  if (POINTER_RE.test(JSON.stringify(f.system ?? null)) && !deps.restore && !opts.allowArchiveRestore) {
    throw new Error("archived prompt requires --restore-archive before it can be sent to a replay model");
  }
  const control = await systemText(f.system, deps.restore ?? archiveRestore);
  const treatment = opts.fix.system ?? `${control}\n\n${opts.fix.append}`;
  invariant(treatment !== control, "the fix leaves the system prompt unchanged");
  const userPrompt = renderConversation(f.messages);
  const vendor = vendorForModel(model);
  const call = deps.call ?? (async (o: InferenceOptions) => (await import("../TOOLS/Inference")).inference(o));

  const jobs = (["control", "treatment"] as ArmName[]).flatMap((arm) => Array.from({ length: k }, () => arm));
  const out: { arm: ArmName; ok: boolean; pass: boolean; model?: string }[] = [];
  const width = Math.max(1, deps.concurrency ?? 4);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, jobs.length) }, async () => {
    while (next < jobs.length) {
      const arm = jobs[next++]!;
      const r = await call({ systemPrompt: arm === "control" ? control : treatment, userPrompt, level: "high", model, vendor, timeout: 300_000, allowVendorFallback: false, persistSession: false });
      out.push({ arm, ok: r.success, pass: r.success && passes(r.output, opts.check), model: r.executedModel });
    }
  }));

  const arm = (name: ArmName): ArmResult => {
    const rows = out.filter((o) => o.arm === name && o.ok);
    return { arm: name, pass: rows.filter((o) => o.pass).length, n: rows.length, errors: out.filter((o) => o.arm === name && !o.ok).length, models: [...new Set(rows.map((o) => o.model ?? "unknown"))].sort() };
  };
  const arms = [arm("control"), arm("treatment")];
  const models = new Set(arms.flatMap((a) => a.models));
  let error: string | undefined;
  if (models.size !== 1 || models.has("unknown")) error = `the arms were not answered by one proven model (${[...models].join(", ") || "none"})`;
  else if (!modelMatchesPin([...models][0]!, model)) error = `the arms were answered by ${[...models][0]}, not the pinned model ${model}`;
  const verdict: ProportionChange = error ? { verdict: "insufficient-data", control_rate: null, treatment_rate: null, p_better: null, p_worse: null } : proportionVerdict(arms[0]!, arms[1]!);
  const result: TurnReplayResult = {
    fixture: basename(opts.fixturePath), session: f.session, turn: f.turn, at: (deps.now?.() ?? new Date()).toISOString(), model: [...models][0] ?? model, k,
    check: { expect: opts.check.expect.map(String), refute: opts.check.refute.map(String) }, arms, verdict, ...(error ? { error } : {}),
  };
  try {
    (deps.write ?? defaultWrite)({ writer: "tool:TurnReplay", stream: "turn-replay", class: "personal", kind: "turn-replay", title: `turn replay ${result.verdict.verdict}`, data: result });
  } catch (e) { process.stderr.write(`turn replay: the Replay row was not written (${e instanceof Error ? e.message : String(e)})\n`); }
  return result;
}

const flagAll = (argv: string[], f: string): string[] => argv.flatMap((a, i) => (a === f && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));
const flag = (argv: string[], f: string): string | undefined => flagAll(argv, f)[0];

/** `Assay.ts replay --turn …`. */
export async function turnReplayMain(argv: string[], deps: ReplayDeps = {}): Promise<number> {
  const fixturePath = flag(argv, "--turn");
  const fixFile = flag(argv, "--fix"), appendFile = flag(argv, "--fix-append");
  if (!fixturePath || (!fixFile && !appendFile)) {
    console.error("usage: Assay.ts replay --turn <fixture.json> (--fix <system prompt file> | --fix-append <file>) (--expect <regex> | --refute <regex>)... [--k 5] [--model <id>] [--json]");
    return 2;
  }
  const k = flag(argv, "--k") === undefined ? DEFAULT_K : Number(flag(argv, "--k"));
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as TurnFixture;
  const check: Check = { expect: flagAll(argv, "--expect").map((s) => new RegExp(s, "i")), refute: flagAll(argv, "--refute").map((s) => new RegExp(s, "i")) };
  const r = await pairedReplay({ fixturePath, fixture, check, k, model: flag(argv, "--model"), allowArchiveRestore: argv.includes("--restore-archive"), fix: fixFile ? { system: readFileSync(fixFile, "utf8") } : { append: readFileSync(appendFile!, "utf8") } }, deps);
  if (argv.includes("--json")) { console.log(JSON.stringify(r, null, 2)); return r.error ? 1 : 0; }
  console.log(`Turn replay ${r.fixture} (turn ${r.turn}) on ${r.model}, k=${r.k}`);
  for (const a of r.arms) console.log(`  ${a.arm.padEnd(9)} ${a.pass}/${a.n} pass${a.errors ? `  (${a.errors} failed calls)` : ""}`);
  console.log(`  verdict   ${r.verdict.verdict}${r.verdict.p_better !== null ? `  (p better ${r.verdict.p_better}, p worse ${r.verdict.p_worse})` : ""}`);
  if (r.error) console.log(`  error     ${r.error}`);
  return r.error ? 1 : 0;
}

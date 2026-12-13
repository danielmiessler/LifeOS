/**
 * Every phone call with the assistant is its own conversation (Relay ISA F40).
 *
 * At hang-up the bridge writes the full transcript to a dated markdown file under MEMORY/CALLS/, then opens a
 * saved Claude Code session whose first message is that transcript, so `claude --resume <id>` from the LifeOS root
 * brings the call back as a conversation the principal can turn into a post or a project. The session runs with no tools: it
 * only reads the transcript and answers with a title and a summary, which go back into the file and to the principal by text.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { getClaudeDir, lifeosPath } from "../../TOOLS/Paths.ts";
import { loadLifeosConfig } from "../../TOOLS/LifeosConfig.ts";

/** The DA's calls folder, named after the DA in the LifeOS config. */
export const callsDir = (): string => lifeosPath("MEMORY", "CALLS", loadLifeosConfig().da.name.toLowerCase());
const SEED_TIMEOUT_MS = 180_000;
export const DEFAULT_TITLE = "Phone call with {{DA_NAME}}";

export interface CallRecord {
  callId: string;
  endedAt: Date;
  tz: string;
  /** Transcript lines with local HH:mm. */
  transcript: string;
  path: string;
  /** Local date and time, for example "2031-01-01 12:00". */
  when: string;
  title?: string;
  summary?: string;
  sessionId?: string;
}

function parts(d: Date, tz: string): { date: string; time: string } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** The Worker stamps each line with UTC HH:mm (call-core.ts transcriptText); the principal reads local 24-hour time. */
export function localizeTranscript(transcript: string, endedAt: Date, tz: string): string {
  return transcript.split("\n").map(line => {
    const m = line.match(/^(\d{2}):(\d{2}) (.*)$/);
    if (!m) return line;
    const at = new Date(Date.UTC(endedAt.getUTCFullYear(), endedAt.getUTCMonth(), endedAt.getUTCDate(), Number(m[1]), Number(m[2])));
    // A line stamped after the hang-up minute was spoken the UTC day before (a call across UTC midnight).
    if (at.getTime() > endedAt.getTime() + 60_000) at.setUTCDate(at.getUTCDate() - 1);
    return `${parts(at, tz).time} ${m[3]}`;
  }).join("\n");
}

/** The record already written for this call, if any: a replayed `call.ended` must not make a second conversation. */
export function existingRecord(callId: string, dir: string = callsDir()): string | undefined {
  if (!existsSync(dir)) return undefined;
  const tail = `${shortId(callId)}.md`;
  // The file name carries only the end of the id, so the file itself is asked whose record it is.
  const hit = readdirSync(dir).filter(f => f.endsWith(tail)).map(f => join(dir, f)).find(p => {
    try { return readFileSync(p, "utf8").slice(0, 600).split("\n").includes(`call_id: ${callId}`); } catch { return false; }
  });
  return hit;
}

function shortId(callId: string, chars = 8): string {
  return callId.replace(/[^A-Za-z0-9]/g, "").slice(-chars) || "call";
}

export function newRecord(callId: string, transcript: string, endedAt: Date, tz: string, dir: string = callsDir()): CallRecord {
  invariant(transcript.trim().length > 0, "a call record has a transcript");
  const { date, time } = parts(endedAt, tz);
  // The name ends in the last eight characters of the id. If another call's record already has that name (same
  // minute, same ending), more of the id is used, so one call's record never takes another's place.
  const named = (chars: number) => join(dir, `${date}-${time.replace(":", "")}-${shortId(callId, chars)}.md`);
  let chars = 8;
  while (existsSync(named(chars)) && chars < 64) chars += 8;
  invariant(!existsSync(named(chars)), "a call record never takes the place of another file");
  return { callId, endedAt, tz, transcript: localizeTranscript(transcript.trim(), endedAt, tz), when: `${date} ${time}`, path: named(chars) };
}

export function recordMarkdown(r: CallRecord): string {
  const title = r.title || DEFAULT_TITLE;
  const front = [
    "---", "kind: phone-call", `call_id: ${r.callId}`, `ended: ${r.endedAt.toISOString()}`, `timezone: ${r.tz}`,
    `title: ${JSON.stringify(title)}`, ...(r.sessionId ? [`session_id: ${r.sessionId}`] : []), "---",
  ];
  return [
    ...front, "", `# 📞 ${title}`, "", `${r.when} (${r.tz})`, "",
    ...(r.summary ? ["## Summary", "", r.summary, ""] : []),
    ...(r.sessionId ? ["## Conversation", "", `Resume it from the LifeOS root: \`cd ${getClaudeDir().replace(homedir(), "~")} && claude --resume ${r.sessionId}\``, ""] : []),
    "## Transcript", "", r.transcript, "",
  ].join("\n");
}

export function writeRecord(r: CallRecord): void {
  mkdirSync(join(r.path, ".."), { recursive: true, mode: 0o700 });
  // A record is rewritten only by its own call (when its title and summary arrive), never by another's.
  if (existsSync(r.path)) invariant(readFileSync(r.path, "utf8").slice(0, 600).split("\n").includes(`call_id: ${r.callId}`), "a call record never takes the place of another call's file");
  const tmp = `${r.path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, recordMarkdown(r), { mode: 0o600 });
  renameSync(tmp, r.path);
}

/** The first message of the call's own conversation: the whole transcript, then a short job so the session has an answer. */
export function seedPrompt(r: CallRecord): string {
  return [
    `📞 Phone call with {{DA_NAME}}, ${r.when} — full transcript`,
    "",
    `This is the complete transcript of a live phone call between {{PRINCIPAL_NAME}} and {{DA_NAME}}, saved at ${r.path}. {{PRINCIPAL_NAME}} may come back to this conversation to turn the call into a blog post, a project or anything else, so the transcript is the shared context of this conversation.`,
    "",
    "For now, answer with exactly these two parts and nothing else:",
    "TITLE: a 3 to 8 word title for the call",
    "SUMMARY: 2 to 4 short bullets (\"- \") on what was discussed and decided",
    "",
    "<transcript>",
    r.transcript,
    "</transcript>",
  ].join("\n");
}

export function parseSeedAnswer(text: string): { title?: string; summary?: string } {
  const title = text.match(/^\s*TITLE:\s*(.+)$/m)?.[1]?.trim().replace(/^["*]+|["*]+$/g, "");
  const after = text.split(/^\s*SUMMARY:\s*/m)[1]?.trim();
  return { ...(title ? { title: title.slice(0, 100) } : {}), ...(after ? { summary: after.slice(0, 1200) } : {}) };
}

export type SeedRunner = (prompt: string, sessionId: string) => Promise<string>;

/**
 * The answer text of a headless turn's JSON envelope. An error result, a refusal, a reply that is not text or a blank one is not an
 * answer: it throws, so the record keeps its transcript and the failure is logged, instead of a titleless summary-less "saved" call.
 */
export function seedResult(out: string): string {
  let j: { result?: unknown; is_error?: unknown; stop_reason?: unknown };
  try { j = JSON.parse(out); } catch { throw new Error("unparseable claude output"); }
  if (!j || typeof j !== "object") throw new Error("unparseable claude output");
  if (j.is_error === true) throw new Error(`claude turn reported an error: ${String(j.result ?? "").slice(0, 200)}`);
  if (j.stop_reason === "refusal") throw new Error("claude declined the turn");
  if (typeof j.result !== "string" || !j.result.trim()) throw new Error("claude turn returned no text");
  return j.result;
}

/** The claude CLI arguments of the seed turn: no tools, no MCP servers, and verbose pinned off so the envelope keeps its object shape. */
export const seedArgs = (sessionId: string): string[] => ["-p", "--setting-sources", "user", "--session-id", sessionId, "--tools", "", "--strict-mcp-config", "--settings", '{"verbose":false}', "--output-format", "json"];

/** One headless turn in a saved session (Inference.ts billing contract: subscription only, never --bare). */
export const runSeed: SeedRunner = (prompt, sessionId) => new Promise((resolve, reject) => {
  const env: Record<string, string | undefined> = { ...process.env, LIFEOS_NOTIFICATION_CHANNEL: "headless" };
  delete env.CLAUDECODE; delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.ANTHROPIC_BASE_URL;
  const fallback = join(homedir(), ".local", "bin", "claude");
  const bin = Bun.which("claude") ?? (existsSync(fallback) ? fallback : "claude");
  const proc = spawn(bin, seedArgs(sessionId), { cwd: getClaudeDir(), env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  const timer = setTimeout(() => { proc.kill("SIGTERM"); reject(new Error("seed turn timed out")); }, SEED_TIMEOUT_MS);
  proc.stdout.on("data", d => { out += d; });
  proc.stderr.on("data", d => { err += d; });
  proc.on("error", e => { clearTimeout(timer); reject(e); });
  proc.on("close", code => {
    clearTimeout(timer);
    if (code !== 0) return reject(new Error(`claude exited ${code}: ${err.slice(0, 200)}`));
    try { resolve(seedResult(out)); } catch (e) { reject(e); }
  });
  proc.stdin.end(prompt);
});

/** Opens the call's own conversation and writes its title, summary and session id back into the record. */
export async function seedConversation(r: CallRecord, run: SeedRunner = runSeed): Promise<CallRecord> {
  const sessionId = randomUUID();
  const answer = await run(seedPrompt(r), sessionId);
  const done: CallRecord = { ...r, ...parseSeedAnswer(answer), sessionId };
  writeRecord(done);
  return done;
}

/** The text the principal gets once the call is saved. */
export function savedText(r: CallRecord): string {
  return [`📞 Saved our call: **${r.title || DEFAULT_TITLE}**`, ...(r.summary ? ["", r.summary] : []), "", `Resume it: claude --resume ${r.sessionId}`].join("\n");
}

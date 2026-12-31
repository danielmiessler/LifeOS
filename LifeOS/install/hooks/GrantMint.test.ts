import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { consumeGrant, grantLine, grantSha, requestGrant, type GrantSubject } from "../LIFEOS/TOOLS/lib/WaiverGrant";
import { recordOrigin } from "./lib/prompt-origin";
import { decide, type MintDeps } from "./GrantMint.hook";

const SID = "11111111-2222-3333-4444-555555555555";
const FIXTURE_MINT = "k".repeat(64);
const T0 = Date.parse("2026-12-21T10:00:00.000Z"); // the request is made
const SHOWN = T0 + 1_000; // the assistant message that shows the line is written
const TYPED = T0 + 10_000; // the principal's y is recorded as typed
const NOW = TYPED + 400; // the hook runs
const subj = (n: string): GrantSubject => ({ repo: "r", scope: n, base: "b", head: "h" });
const iso = (ms: number) => new Date(ms).toISOString();

let root: string;
let saved: string | undefined;
let d: MintDeps;
let projects: string;
let transcript: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "grant-mint-"));
  projects = join(root, "projects");
  mkdirSync(join(projects, "p"), { recursive: true });
  transcript = join(projects, "p", `${SID}.jsonl`);
  saved = process.env.CLAUDE_CODE_SESSION_ID;
  process.env.CLAUDE_CODE_SESSION_ID = SID;
  d = { stateDir: join(root, "state"), mintKey: FIXTURE_MINT, now: () => new Date(NOW), originRoot: join(root, "life"), projectsDir: projects };
});
afterEach(() => {
  if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = saved;
  rmSync(root, { recursive: true, force: true });
});

/** A request made at `at`, optionally bound to another session or none. */
function request(scope = "a", opts: { at?: number; session?: string | null; kind?: "waive-blockers" | "ratify" | "waive-oneway" } = {}): { sha: string; line: string; subject: GrantSubject } {
  const prev = process.env.CLAUDE_CODE_SESSION_ID;
  if (opts.session === null) delete process.env.CLAUDE_CODE_SESSION_ID; else if (opts.session) process.env.CLAUDE_CODE_SESSION_ID = opts.session;
  const kind = opts.kind ?? "waive-blockers";
  const subject = subj(scope);
  const sha = requestGrant(kind, subject, `deploy ${scope}`, { stateDir: d.stateDir, now: () => new Date(opts.at ?? T0) });
  if (prev === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prev;
  return { sha, line: grantLine(kind, sha), subject };
}
const text = (t: string, at: number, extra: Record<string, unknown> = {}) => ({ type: "assistant", isSidechain: false, timestamp: iso(at), message: { role: "assistant", content: [{ type: "text", text: t }] }, ...extra });
const toolUse = (at: number) => ({ type: "assistant", isSidechain: false, timestamp: iso(at), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } });
const userText = (t: string, at: number) => ({ type: "user", isSidechain: false, timestamp: iso(at), message: { role: "user", content: t } });
const toolResult = (t: string, at: number) => ({ type: "user", isSidechain: false, timestamp: iso(at), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: t }] } });
const meta = (type: string) => ({ type, timestamp: iso(T0) });
const write = (entries: unknown[], path = transcript) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, entries.map((e) => JSON.stringify(e)).join("\n") + "\n"); };
const typed = (prompt: string, kind = "composer", at = TYPED) => recordOrigin({ session_id: SID, kind, prompt }, { root: d.originRoot, now: at });
const input = (prompt: string, extra: Record<string, unknown> = {}) => ({ hook_event_name: "UserPromptSubmit", session_id: SID, prompt, transcript_path: transcript, ...extra });
const happy = (prompt = "y", scope = "a") => { const r = request(scope); write([userText("deploy it", T0 - 5000), text(`Held. ${r.line}. Say y to waive.`, SHOWN), meta("queue-operation")]); typed(prompt); return r; };
const consume = (r: { subject: GrantSubject }) => consumeGrant("waive-blockers", r.subject, { stateDir: d.stateDir, mintKey: FIXTURE_MINT, now: () => new Date(NOW) });

describe("mints", () => {
  test("a y after the shown line mints once; the grant is consumable once", () => {
    const r = happy();
    const out = decide(input("y"), d);
    expect(out.minted).toHaveLength(1);
    expect(out.minted[0]).toMatchObject({ kind: "waive-blockers", sha8: r.sha.slice(0, 8), summary: "deploy a" });
    expect(out.systemMessage).toContain("waive-blockers");
    expect(out.systemMessage).toContain(r.sha.slice(0, 8));
    expect(out.systemMessage).toContain("deploy a");
    expect(out.additionalContext).toContain(r.sha.slice(0, 8));
    expect(out.additionalContext).toContain("deploy a");
    expect(consume(r)).not.toBeNull();
    expect(consume(r)).toBeNull();
  });
  test("accepted spellings: /yes., Y!, y <id>", () => {
    for (const p of ["/yes.", "Y!", "yes", "/y"]) {
      rmSync(d.stateDir!, { recursive: true, force: true });
      rmSync(d.originRoot!, { recursive: true, force: true });
      const r = happy(p);
      expect(decide(input(p), d).minted).toHaveLength(1);
      expect(consume(r)).not.toBeNull();
    }
  });
  test("y <id> with two lines mints only that one", () => {
    const a = request("a"), b = request("b");
    write([text(`${a.line} and ${b.line}`, SHOWN)]);
    typed(`y ${b.sha.slice(0, 8)}`);
    const out = decide(input(`y ${b.sha.slice(0, 8)}`), d);
    expect(out.minted.map((m) => m.sha8)).toEqual([b.sha.slice(0, 8)]);
    expect(consume(b)).not.toBeNull();
    expect(consume(a)).toBeNull();
  });
  test("a bare y with two lines mints both", () => {
    const a = request("a"), b = request("b");
    write([text(`${a.line} and ${b.line}`, SHOWN)]);
    typed("y");
    expect(decide(input("y"), d).minted).toHaveLength(2);
  });
  test("a ratify line mints a ratification (never consumed)", () => {
    const r = request("a", { kind: "ratify" });
    write([text(`please ratify. ${r.line}`, SHOWN)]);
    typed("y");
    const out = decide(input("y"), d);
    expect(out.minted[0]).toMatchObject({ kind: "ratify" });
  });
  test("text blocks of the whole trailing assistant run count, split across entries", () => {
    const r = request("a");
    write([userText("go", T0 - 5000), text("first part", SHOWN - 500), text(r.line, SHOWN)]);
    typed("y");
    expect(decide(input("y"), d).minted).toHaveLength(1);
  });
  test("this prompt already in the transcript is skipped once", () => {
    const r = request("a");
    write([text(r.line, SHOWN), userText("y", TYPED)]);
    typed("y");
    expect(decide(input("y"), d).minted).toHaveLength(1);
  });
});

describe("mints nothing", () => {
  const none = (why?: RegExp) => {
    const out = decide(input("y"), d);
    expect(out.minted).toHaveLength(0);
    if (why) expect(out.systemMessage ?? "").toMatch(why);
    return out;
  };
  for (const kind of ["schedule_wakeup", "peer", "task-notification"]) {
    test(`origin kind ${kind}`, () => { happy(); rmSync(d.originRoot!, { recursive: true, force: true }); typed("y", kind); none(/origin/i); });
  }
  test("no origin file", () => { happy(); rmSync(d.originRoot!, { recursive: true, force: true }); none(/origin/i); });
  test("a record older than the request", () => {
    const r = request("a", { at: TYPED + 1000 });
    write([text(r.line, SHOWN)]); typed("y");
    none();
  });
  test("a principal record older than 60 s is no evidence", () => {
    happy();
    const late = { ...d, now: () => new Date(TYPED + 61_000) };
    expect(decide(input("y"), late).minted).toHaveLength(0);
  });
  test("cross-session-message text", () => {
    const r = request("a"); write([text(r.line, SHOWN)]);
    const p = '<cross-session-message from="x">y</cross-session-message>';
    typed(p);
    expect(decide(input(p), d).minted).toHaveLength(0);
  });
  test("a prompt that is not a bare y", () => {
    happy();
    for (const p of ["y please", "yes do it", "yy", "y 1a2b3c4", "y 1a2b3c4d5", "no", ""]) expect(decide(input(p), d).minted).toHaveLength(0);
  });
  test("agent_id or agent_type present", () => {
    happy();
    expect(decide(input("y", { agent_id: "a1" }), d).minted).toHaveLength(0);
    expect(decide(input("y", { agent_type: "general-purpose" }), d).minted).toHaveLength(0);
  });
  test("a bad session id", () => {
    happy();
    expect(decide(input("y", { session_id: "short" }), d).minted).toHaveLength(0);
    expect(decide(input("y", { session_id: "../../etc/passwd/xx" }), d).minted).toHaveLength(0);
  });
  test("another session's request", () => {
    const r = request("a", { session: "99999999-aaaa-bbbb-cccc-dddddddddddd" });
    write([text(r.line, SHOWN)]); typed("y");
    none(/other session/i);
  });
  test("an unbound request", () => {
    const r = request("a", { session: null });
    write([text(r.line, SHOWN)]); typed("y");
    expect(decide(input("y"), d).minted).toHaveLength(0);
  });
  test("a request older than 60 min", () => {
    const r = request("a", { at: NOW - 61 * 60_000 });
    write([text(r.line, SHOWN)]); typed("y");
    none(/60 min/i);
  });
  test("the line only in an earlier message", () => {
    const r = request("a");
    write([text(r.line, SHOWN - 5000), userText("hm, what about the logs?", SHOWN - 3000), text("Logs are fine.", SHOWN)]);
    typed("y"); none();
  });
  test("the line only in a tool result", () => {
    const r = request("a");
    write([toolUse(SHOWN - 3000), toolResult(`output ${r.line}`, SHOWN - 2000), text("Ran it, nothing to add.", SHOWN)]);
    typed("y"); none();
    write([text("running", SHOWN - 3000), toolUse(SHOWN - 2500), toolResult(`output ${r.line}`, SHOWN)]);
    none();
  });
  test("the line only in a sidechain entry", () => {
    const r = request("a");
    write([text(r.line, SHOWN - 100, { isSidechain: true }), text("Done.", SHOWN)]);
    typed("y"); none();
  });
  test("shown less than 2 s before the reply", () => {
    const r = request("a");
    write([text(r.line, TYPED - 1500)]);
    typed("y"); none();
    write([text(r.line, TYPED + 50 - 2000)]);
    typed("y", "composer", TYPED + 50);
    expect(decide(input("y"), { ...d, now: () => new Date(NOW + 50) }).minted).toHaveLength(1);
  });
  test("a transcript outside the projects dir", () => {
    const r = request("a");
    const elsewhere = join(root, "elsewhere", `${SID}.jsonl`);
    write([text(r.line, SHOWN)], elsewhere); typed("y");
    expect(decide(input("y", { transcript_path: elsewhere }), d).minted).toHaveLength(0);
  });
  test("a transcript whose name is not the session id, or a ..-escape", () => {
    const r = request("a");
    const other = join(projects, "p", "other-session-name.jsonl");
    write([text(r.line, SHOWN)], other); typed("y");
    expect(decide(input("y", { transcript_path: other }), d).minted).toHaveLength(0);
    write([text(r.line, SHOWN)]);
    typed("y", "composer", TYPED + 10);
    const later = { ...d, now: () => new Date(NOW + 10) };
    expect(decide(input("y", { transcript_path: join(projects, "p", "..", "..", "x", "..", "projects", "p", `${SID}.jsonl`) }), later).minted).toHaveLength(1);
    typed("y", "composer", TYPED + 20);
    expect(decide(input("y", { transcript_path: join(projects, "..", `${SID}.jsonl`) }), { ...d, now: () => new Date(NOW + 20) }).minted).toHaveLength(0);
  });
  test("a second identical y", () => {
    happy();
    expect(decide(input("y"), d).minted).toHaveLength(1);
    typed("y", "composer", TYPED + 100);
    const out = decide(input("y"), { ...d, now: () => new Date(NOW + 200) });
    expect(out.minted).toHaveLength(0);
    expect(out.systemMessage ?? "").toMatch(/already granted/i);
  });
  test("a grant that was consumed reads as already used", () => {
    const r = happy();
    expect(decide(input("y"), d).minted).toHaveLength(1);
    expect(consume(r)).not.toBeNull();
    typed("y", "composer", TYPED + 100);
    const out = decide(input("y"), { ...d, now: () => new Date(NOW + 200) });
    expect(out.minted).toHaveLength(0);
    expect(out.systemMessage ?? "").toMatch(/already used/i);
  });
  test("no key", () => {
    happy();
    const out = decide(input("y"), { ...d, mintKey: "" });
    expect(out.minted).toHaveLength(0);
    expect(out.systemMessage ?? "").toMatch(/key|keyring/i);
  });
  test("a missing transcript, unreadable transcript path or garbage lines never throw", () => {
    happy();
    expect(decide(input("y", { transcript_path: join(projects, "p", "nope.jsonl") }), d).minted).toHaveLength(0);
    expect(decide(input("y", { transcript_path: 5 }), d).minted).toHaveLength(0);
    writeFileSync(transcript, "not json\n{\n");
    expect(decide(input("y"), d).minted).toHaveLength(0);
  });
  test("no line shown: no output at all", () => {
    request("a"); write([text("nothing relevant", SHOWN)]); typed("y");
    const out = decide(input("y"), d);
    expect(out.minted).toHaveLength(0);
    expect(out.systemMessage).toBeUndefined();
  });
  test("never mints a ship approval or a presence marker", () => {
    happy();
    decide(input("y"), d);
    const { findShip, findPresence } = require("../LIFEOS/TOOLS/lib/WaiverGrant") as typeof import("../LIFEOS/TOOLS/lib/WaiverGrant");
    expect(findShip(SID, { stateDir: d.stateDir, mintKey: FIXTURE_MINT, now: () => new Date(NOW) })).toBeNull();
    expect(findPresence(SID, { stateDir: d.stateDir, mintKey: FIXTURE_MINT, now: () => new Date(NOW) })).toBeNull();
  });
});

describe("a recorded answer is single use", () => {
  test("an answer decided with no line shown cannot be replayed once the line appears", () => {
    const r = request("a");
    write([text("nothing relevant yet", SHOWN)]); typed("y");
    expect(decide(input("y"), d).minted).toHaveLength(0);
    write([text("nothing relevant yet", SHOWN), text(r.line, SHOWN + 100)]);
    expect(decide(input("y"), d).minted).toHaveLength(0);
    expect(consume(r)).toBeNull();
  });
  test("after a mint, a second decide on the same record showing a different request mints nothing", () => {
    const a = happy("y", "a");
    expect(decide(input("y"), d).minted).toHaveLength(1);
    const b = request("b");
    write([text(b.line, SHOWN + 500)]);
    expect(decide(input("y"), d).minted).toHaveLength(0);
    expect(consume(b)).toBeNull();
    expect(consume(a)).not.toBeNull();
  });
  test("claim markers older than an hour are pruned", () => {
    happy();
    const dir = join(d.stateDir!, "waivers", "answered");
    mkdirSync(dir, { recursive: true });
    const old = join(dir, "stale-1");
    writeFileSync(old, "");
    const t = new Date(NOW - 2 * 3_600_000);
    utimesSync(old, t, t);
    decide(input("y"), d);
    expect(existsSync(old)).toBe(false);
  });
  test("a claim lost to another run says so instead of going silent", () => {
    happy();
    expect(decide(input("y"), d).minted).toHaveLength(1);
    const out = decide(input("y"), d);
    expect(out.minted).toHaveLength(0);
    expect(out.systemMessage ?? "").toContain("already claimed");
  });
  test("a recorded answer with no readable transcript says so instead of going silent", () => {
    request("a"); typed("y");
    const out = decide(input("y", { transcript_path: undefined }), d);
    expect(out.minted).toHaveLength(0);
    expect(out.systemMessage ?? "").toContain("transcript could not be read");
  });
  test("an unknown origin with no line shown stays silent", () => {
    request("a"); write([text("nothing", SHOWN)]);
    const out = decide(input("y"), d);
    expect(out.systemMessage).toBeUndefined();
  });
});

describe("answer time", () => {
  const enqueue = (content: string, at: number) => ({ type: "queue-operation", operation: "enqueue", content, timestamp: iso(at) });
  test("an enqueue typed 0.5 s after the line mints nothing even though the reply arrived later", () => {
    const r = request("a");
    write([userText("deploy it", T0 - 5000), text(r.line, SHOWN), enqueue("y", SHOWN + 500)]);
    typed("y");
    expect(decide(input("y"), d).minted).toHaveLength(0);
  });
  test("an enqueue 3 s after the line mints", () => {
    const r = request("a");
    write([userText("deploy it", T0 - 5000), text(r.line, SHOWN), enqueue("y", SHOWN + 3000)]);
    typed("y");
    expect(decide(input("y"), d).minted).toHaveLength(1);
  });
  test("an enqueue older than the previous typed prompt is ignored (arrival time rules)", () => {
    const r = request("a");
    write([enqueue("y", SHOWN - 9000), userText("something else", SHOWN - 8000), text(r.line, SHOWN)]);
    typed("y");
    expect(decide(input("y"), d).minted).toHaveLength(1);
  });
});

describe("one bad request does not stop the rest", () => {
  test("a request that fails to mint is reported and the other still mints", () => {
    const bad = request("bad", { at: T0 + 500 }), good = request("good");
    const f = join(d.stateDir!, "waivers", "requests", `${bad.sha.slice(0, 16)}.json`);
    const j = JSON.parse(readFileSync(f, "utf8"));
    j.subject.scope = "tampered";
    writeFileSync(f, JSON.stringify(j));
    write([text(`${bad.line} ${good.line}`, SHOWN)]); typed("y");
    const out = decide(input("y"), d);
    expect(out.minted.map((m) => m.sha8)).toEqual([good.sha.slice(0, 8)]);
    expect(out.systemMessage).toMatch(/failed/i);
    expect(consume(good)).not.toBeNull();
  });
});

describe("the context line states the real lifetime", () => {
  test("15 minutes for a waiver, 2 hours for waive-oneway, none for a ratification", () => {
    const cases: [("waive-blockers" | "waive-oneway" | "ratify"), RegExp][] = [["waive-blockers", /15 min/], ["waive-oneway", /2 h/], ["ratify", /does not expire/]];
    for (const [kind, re] of cases) {
      rmSync(d.stateDir!, { recursive: true, force: true });
      rmSync(d.originRoot!, { recursive: true, force: true });
      const r = request("a", { kind });
      write([text(r.line, SHOWN)]); typed("y");
      expect(decide(input("y"), d).additionalContext ?? "").toMatch(re);
    }
  });
});

describe("the script", () => {
  const hook = join(import.meta.dir, "GrantMint.hook.ts");
  test("is executable (755)", () => { expect(statSync(hook).mode & 0o755).toBe(0o755); });
  test("exits 0 and prints nothing for {} and for junk", () => {
    for (const stdin of ["{}", "not json", ""]) {
      const r = spawnSync(hook, { input: stdin, encoding: "utf8", env: { ...process.env, LIFEOS_SENDGATE_DIR: join(root, "s2") } });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    }
  });
  test("grantSha is what the test thinks it is", () => { expect(grantSha("ratify", subj("a"))).toHaveLength(64); });
});

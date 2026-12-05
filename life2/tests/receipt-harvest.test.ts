/**
 * Receipts found in sessions: the source keeps only their content-free fields, the matcher links a session to the
 * project its receipt names, evidence carries them to the ledger, HANDOFF.md lists the ones PROJECT.md does not record
 * yet, and `SessionLedger receipts` previews and applies them one at a time. Synthetic data only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderHandoff } from "../sessions/brief.ts";
import { buildEvidence, buildLedger, parseEvidence, receiptRecorded, type Evidence, type LedgerConfig } from "../sessions/ledger.ts";
import { matchSession } from "../sessions/match.ts";
import { parseProject, type Project } from "../sessions/projects.ts";
import { enrich, parseExport, scanReceipts, type SessionRow } from "../sessions/source.ts";
import { main } from "../tools/SessionLedger.ts";

const REPO = join(import.meta.dir, "..");
const LADDER =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" +
  "| M-AA-01 | Build | Export | a | doing | |\n| M-AA-02 | Build | Import | b | todo | |\n";
const PROJECT = (slug: string, ladder = LADDER, history = "| 2026-07-01 | Codex | [M-AA-01] did it |\n") =>
  `---\nstatus: active\nupdated: 2026-07-01\n---\n# ${slug}\n\n## Current Status\n**In build.**\n\n## Milestones\n${ladder}\n` +
  `## Next Actions\n1. First step\n\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n${history}`;
const BETA_LADDER = LADDER.replaceAll("M-AA-", "M-BB-");

const RECEIPT = (o: Partial<Record<string, string>> = {}) =>
  [
    "RECEIPT",
    `project: ${o.project ?? "alpha"}`,
    `milestone: ${o.milestone ?? "M-AA-02"}`,
    `agent: ${o.agent ?? "Codex"}`,
    `date: ${o.date ?? "2026-07-02"}`,
    `did: ${o.did ?? "Imported the ledger rows"}`,
    ...(o.status ? [`status: ${o.status}`] : []),
  ].join("\n");

/** A receipt whose author left the date out (or blank): it takes the day of the message that holds it. */
const UNDATED = (o: Partial<Record<string, string>> = {}, blank = false) =>
  RECEIPT(o).split("\n").map((ln) => (ln.startsWith("date:") ? (blank ? "date: " : null) : ln)).filter((ln) => ln !== null).join("\n");

function row(o: Partial<SessionRow> = {}): SessionRow {
  return {
    id: "s1", agent: "codex", project: "", machine: "", git_branch: null, started_at: null, ended_at: null,
    last_activity_at: "2026-07-02T10:00:00Z", parent_session_id: null, is_automated: false, message_count: 0,
    cost_microdollars: null, input_tokens: null, output_tokens: null, title: null, cwd: null, touched_paths: [],
    written_paths: [], milestone_ids_seen: [], receipts_seen: [], ...o,
  };
}

describe("scanReceipts", () => {
  test("a real receipt keeps project, milestone, status, date and agent, never the did line", () => {
    const got = scanReceipts(`Work is done.\n\n${RECEIPT({ status: "M-AA-02 done" })}\n`);
    expect(got).toEqual([{ project: "alpha", milestone: "M-AA-02", status: "done", date: "2026-07-02", agent: "Codex" }]);
    expect(JSON.stringify(got)).not.toContain("Imported");
  });
  test("templates and briefs never count: placeholder did, placeholder milestone, placeholder date or agent", () => {
    const brief = RECEIPT({ milestone: "<milestone ID from the list above, or none>", did: "<one line, 300 characters or fewer>" });
    expect(scanReceipts(brief)).toEqual([]);
    expect(scanReceipts(RECEIPT({ did: "<one line>" }))).toEqual([]);
    expect(scanReceipts(RECEIPT({ milestone: "<step ID>" }))).toEqual([]);
    expect(scanReceipts(RECEIPT({ date: "<YYYY-MM-DD>" }))).toEqual([]);
    expect(scanReceipts(RECEIPT({ agent: "<ChatGPT | Claude.ai>" }))).toEqual([]);
    expect(scanReceipts(RECEIPT({ project: "<slug>" }))).toEqual([]);
  });
  test("a did line that only contains a < still counts", () => {
    expect(scanReceipts(RECEIPT({ did: "Cut load time to < 2 s" }))).toHaveLength(1);
  });
  test("every block in a message is read, duplicates once; an invalid one is skipped", () => {
    const text = [RECEIPT(), "", RECEIPT({ project: "beta", milestone: "none" }), "", RECEIPT(), "", RECEIPT({ agent: "Bard" })].join("\n");
    expect(scanReceipts(text).map((r) => r.project)).toEqual(["alpha", "beta"]);
  });
  test("a milestone that is not an ID or none is refused", () => {
    expect(scanReceipts(RECEIPT({ milestone: "the import step" }))).toEqual([]);
  });
  test("an undated receipt takes the message's day, the same on every later run; with no day it is skipped", () => {
    expect(scanReceipts(UNDATED(), "2026-07-02")).toEqual([{ project: "alpha", milestone: "M-AA-02", status: "", date: "2026-07-02", agent: "Codex" }]);
    expect(scanReceipts(UNDATED({}, true), "2026-07-02")[0]!.date).toBe("2026-07-02");
    expect(scanReceipts(UNDATED())).toEqual([]);
    expect(scanReceipts(UNDATED(), "July 2")).toEqual([]);
    expect(scanReceipts(RECEIPT({ date: "2026-07-01" }), "2026-07-02")[0]!.date).toBe("2026-07-01"); // a written date wins
  });
});

describe("enrich reads receipts only from the agent's replies", () => {
  const exportText =
    '{"type":"meta","schema_version":7}\n' +
    '{"id":"s1","agent":"codex","project":{"display_label":"home"},"started_at":"2026-07-02T09:00:00Z","last_activity_at":"2026-07-02T10:00:00Z","message_count":3}\n';
  const api = (messages: { role: string; content: string; timestamp?: string }[]) => ({
    async get(path: string): Promise<unknown> {
      const p = path.split("?")[0]!;
      if (p === "/api/v1/recent-edits") return { files: [], has_more: false };
      if (p.endsWith("/tool-calls")) return { tool_calls: [] };
      if (p.endsWith("/messages")) return { messages: messages.map((m, i) => ({ ...m, ordinal: i })) };
      if (p.startsWith("/api/v1/sessions/")) return { cwd: "/home/tester", machine: "box", display_name: "chat" };
      throw new Error("unexpected " + path);
    },
  });
  test("an assistant receipt is kept without its text; a pasted one from the user is ignored", async () => {
    const [r] = await enrich(parseExport(exportText), api([
      { role: "user", content: RECEIPT({ project: "beta", milestone: "none", did: "pasted by the user" }) },
      { role: "assistant", content: `Finished.\n${RECEIPT()}` },
    ]));
    expect(r!.receipts_seen).toEqual([{ project: "alpha", milestone: "M-AA-02", status: "", date: "2026-07-02", agent: "Codex" }]);
    expect(JSON.stringify(r)).not.toContain("Imported the ledger rows");
    expect(JSON.stringify(r)).not.toContain("pasted by the user");
  });
  test("an undated receipt is dated by its message's timestamp", async () => {
    const [r] = await enrich(parseExport(exportText), api([{ role: "assistant", content: UNDATED(), timestamp: "2026-07-02T09:30:00Z" }]));
    expect(r!.receipts_seen).toEqual([{ project: "alpha", milestone: "M-AA-02", status: "", date: "2026-07-02", agent: "Codex" }]);
  });
});

describe("receipt and ids match rules", () => {
  const alpha = parseProject("alpha", PROJECT("alpha"));
  const beta = parseProject("beta", `---\nstatus: active\nrepos: [o/home]\n---\n# beta\n\n## Milestones\n${BETA_LADDER}\n`);
  const seen = (project: string) => ({ project, milestone: "none", status: "", date: "2026-07-02", agent: "Codex" });
  const opts = { lifeRoots: ["/home/tester/USER"] };
  test("a session whose receipts name one known project matches it, ahead of the repo rule", () => {
    const r = matchSession(row({ project: "home", receipts_seen: [seen("alpha")] }), [alpha, beta], opts);
    expect(r).toMatchObject({ project: "alpha", rule: "receipt" });
  });
  test("receipts for two projects match neither; an unknown slug is ignored", () => {
    expect(matchSession(row({ receipts_seen: [seen("alpha"), seen("beta")] }), [alpha, beta], opts).rule).toBe("none");
    expect(matchSession(row({ receipts_seen: [seen("gamma"), seen("alpha")] }), [alpha, beta], opts)).toMatchObject({ project: "alpha", rule: "receipt" });
  });
  test("a cwd match still comes first", () => {
    const withPath = parseProject("alpha", PROJECT("alpha").replace("status: active\n", "status: active\nwork_paths:\n  - '/home/tester/alpha'\n"));
    expect(matchSession(row({ cwd: "/home/tester/beta-work", receipts_seen: [seen("beta")] }), [withPath, beta], opts).rule).toBe("receipt");
    expect(matchSession(row({ cwd: "/home/tester/alpha/x", receipts_seen: [seen("beta")] }), [withPath, beta], opts)).toMatchObject({ project: "alpha", rule: "cwd" });
  });
  test("step IDs from two ladders match neither", () => {
    expect(matchSession(row({ milestone_ids_seen: ["M-AA-01", "M-BB-01"] }), [alpha, beta], opts).rule).toBe("none");
    expect(matchSession(row({ milestone_ids_seen: ["M-BB-02", "M-ZZ-77"] }), [alpha, beta], opts)).toMatchObject({ project: "beta", rule: "ids" });
  });
});

const CFG: LedgerConfig = {
  parallel_days: 3, repeat_days: 7, drift_days: 14, recent_days: 14, now: "2026-07-03T00:00:00.000Z",
  match: { lifeRoots: ["/home/tester/USER"] }, machines: ["mac"],
};

describe("evidence and the ledger", () => {
  const alpha = parseProject("alpha", PROJECT("alpha"));
  const beta = parseProject("beta", PROJECT("beta", BETA_LADDER, ""));
  const ok = (rows: SessionRow[]) => ({ status: "ok" as const, rows, schema_version: 7, fetched_at: CFG.now });
  test("a receipt counts for the project it names, whatever the session matched; evidence holds no did text", () => {
    const rc = { project: "beta", milestone: "M-BB-01", status: "done", date: "2026-07-02", agent: "Codex" };
    const ev = buildEvidence("mac", ok([row({ id: "codex:1", receipts_seen: [rc] })]), [alpha, beta], "2026-07-03", CFG);
    expect(ev.per_project.find((p) => p.slug === "beta")!.receipts).toEqual([{ session: "codex:1", milestone: "M-BB-01", status: "done", date: "2026-07-02", agent: "Codex" }]);
    expect(ev.per_project.find((p) => p.slug === "alpha")!.receipts).toBeUndefined();
    expect(parseEvidence(JSON.stringify(ev))).not.toBeNull();
  });
  test("parseEvidence refuses a malformed receipts list and reads files without one", () => {
    const ev = buildEvidence("mac", ok([row()]), [alpha], "2026-07-03", CFG);
    expect(parseEvidence(JSON.stringify(ev))).not.toBeNull();
    const bad = JSON.parse(JSON.stringify(ev));
    bad.per_project[0].receipts = [{ session: "s1", milestone: 3 }];
    expect(parseEvidence(JSON.stringify(bad))).toBeNull();
  });
  test("pending lists receipts no Change History row records; a recorded one drops out", () => {
    const rc = (milestone: string, date: string) => ({ project: "alpha", milestone, status: "", date, agent: "Codex" });
    const rows = [row({ id: "codex:1", receipts_seen: [rc("M-AA-01", "2026-07-01"), rc("M-AA-02", "2026-07-02")] })];
    const recorded = parseProject("alpha", PROJECT("alpha", LADDER, "| 2026-07-01 | Codex | [M-AA-01] did it *(receipt)* |\n"));
    const ev = buildEvidence("mac", ok(rows), [recorded], "2026-07-03", CFG);
    const ledger = buildLedger([ev], [recorded], "2026-07-03", CFG);
    expect(ledger.projects[0]!.receipts_pending).toEqual([{ machine: "mac", session: "codex:1", milestone: "M-AA-02", status: "", date: "2026-07-02", agent: "Codex" }]);
    expect(receiptRecorded(alpha, { session: "x", ...rc("M-AA-01", "2026-07-01") })).toBe(false); // that row has no receipt marker
  });
  test("HANDOFF.md lists waiting receipts only when there are some", () => {
    const evNone = buildEvidence("mac", ok([row()]), [alpha], "2026-07-03", CFG);
    const quiet = renderHandoff(alpha, buildLedger([evNone], [alpha], "2026-07-03", CFG), [evNone], "2026-07-03", 14, "PROJECTS");
    expect(quiet).not.toContain("Receipts waiting");
    const rc = { project: "alpha", milestone: "M-AA-02", status: "done", date: "2026-07-02", agent: "Codex" };
    const ev = buildEvidence("mac", ok([row({ id: "codex:9", receipts_seen: [rc] })]), [alpha], "2026-07-03", CFG);
    const text = renderHandoff(alpha, buildLedger([ev], [alpha], "2026-07-03", CFG), [ev], "2026-07-03", 14, "PROJECTS");
    expect(text).toContain("## Receipts waiting for review");
    expect(text).toContain("- 2026-07-02 Codex: M-AA-02, status done (computer mac, session codex:9)");
  });
});

describe("SessionLedger receipts", () => {
  let home: string;
  let user: string;
  let profilePath: string;
  const project = () => readFileSync(join(user, "PROJECTS", "alpha", "PROJECT.md"), "utf8");
  const messages = { current: [] as { role: string; content: string; timestamp?: string }[] };
  const api = {
    async get(path: string): Promise<unknown> {
      if (path.startsWith("/api/v1/sessions/codex%3A1/messages")) return { messages: messages.current.map((m, i) => ({ ...m, ordinal: i })) };
      throw new Error("unexpected " + path);
    },
  };
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main([...argv, "--user", user, "--profile", profilePath], { out: (s) => out.push(s), err: (s) => err.push(s) }, undefined, api);
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const evidence = (receipts: object[]): Evidence => ({
    machine: "mac", generated_at: "2026-07-03T00:00:00.000Z", source: "agentsview", unassigned: 0, system: 0,
    per_project: [{ slug: "alpha", sessions: 1, last_activity: "2026-07-02", last_tool: "Codex", milestones_seen: [], cost_microdollars: null, cost_partial: false, recent: [], receipts: receipts as never }],
  });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "receipts-"));
    user = join(home, "USER");
    profilePath = join(user, "CONFIG", "LIFE2", "profile.json");
    mkdirSync(join(user, "PROJECTS", "alpha"), { recursive: true });
    writeFileSync(join(user, "PROJECTS", "alpha", "PROJECT.md"), PROJECT("alpha"));
    const p = JSON.parse(readFileSync(join(REPO, "profile", "example.profile.json"), "utf8"));
    p.layout = "native";
    delete p.vault;
    p.machines = { mac: { os: "darwin", records_roots: [] } };
    mkdirSync(join(user, "CONFIG", "LIFE2"), { recursive: true });
    writeFileSync(profilePath, JSON.stringify(p, null, 2));
    mkdirSync(join(user, "STATE", "life2-evidence"), { recursive: true });
    writeFileSync(
      join(user, "STATE", "life2-evidence", "mac.json"),
      JSON.stringify(evidence([{ session: "codex:1", milestone: "M-AA-02", status: "doing", date: "2026-07-02", agent: "Codex" }])),
    );
    messages.current = [{ role: "assistant", content: `Done.\n${RECEIPT({ status: "M-AA-02 doing" })}` }];
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("lists each waiting receipt with its text read back from the session and a preview; writes nothing", async () => {
    const before = project();
    const r = await run(["receipts", "--machine", "mac"]);
    expect(r.code).toBe(0);
    const [item] = JSON.parse(r.out).pending;
    expect(item).toMatchObject({ n: 1, project: "alpha", session: "codex:1", did: "Imported the ledger rows", ok: true, already_applied: false });
    expect(item.diff).toContain("| 2026-07-02 | Codex | [M-AA-02] Imported the ledger rows *(receipt)* |");
    expect(item.sha256_before).toMatch(/^[0-9a-f]{64}$/);
    expect(item.token).toMatch(/^[0-9a-f]{64}$/);
    expect(item.token).not.toBe(item.sha256_before);
    expect(item.receipt).toBeUndefined();
    expect(project()).toBe(before);
  });
  test("--apply <n> --token writes that one receipt, then it no longer waits", async () => {
    const token = JSON.parse((await run(["receipts", "--machine", "mac"])).out).pending[0].token;
    expect((await run(["receipts", "--machine", "mac", "--apply", "1"])).code).toBe(2);
    expect((await run(["receipts", "--machine", "mac", "--apply", "1", "--token", "abc"])).code).toBe(2);
    const done = await run(["receipts", "--machine", "mac", "--apply", "1", "--token", token]);
    expect(done.code).toBe(0);
    expect(JSON.parse(done.out)).toMatchObject({ n: 1, changed: true, next: "SessionLedger build --apply" });
    expect(project()).toContain("| M-AA-02 | Build | Import | b | doing | |");
    expect(project()).toContain("[M-AA-02] Imported the ledger rows *(receipt)*");
    expect(JSON.parse((await run(["receipts", "--machine", "mac"])).out).pending).toEqual([]);
  });
  test("a wrong token, a missing number or a receipt the session no longer holds is refused and writes nothing", async () => {
    const before = project();
    expect((await run(["receipts", "--machine", "mac", "--apply", "1", "--token", "0".repeat(64)])).code).toBe(1);
    expect((await run(["receipts", "--machine", "mac", "--apply", "2", "--token", "0".repeat(64)])).code).toBe(1);
    messages.current = [{ role: "user", content: RECEIPT({ status: "M-AA-02 doing" }) }];
    const gone = await run(["receipts", "--machine", "mac"]);
    expect(JSON.parse(gone.out).pending[0]).toMatchObject({ ok: false, did: null });
    expect(project()).toBe(before);
  });
  test("a token from an earlier list is refused once the numbers shift or the project file changes", async () => {
    const before = project();
    const token = JSON.parse((await run(["receipts", "--machine", "mac"])).out).pending[0].token;
    // An older receipt arrives with the next evidence run: it sorts first and takes number 1.
    writeFileSync(
      join(user, "STATE", "life2-evidence", "mac.json"),
      JSON.stringify(evidence([
        { session: "codex:1", milestone: "M-AA-02", status: "doing", date: "2026-07-02", agent: "Codex" },
        { session: "codex:1", milestone: "M-AA-01", status: "done", date: "2026-07-01", agent: "Codex" },
      ])),
    );
    messages.current = [
      { role: "assistant", content: RECEIPT({ milestone: "M-AA-01", date: "2026-07-01", status: "M-AA-01 done", did: "Shipped the export" }) },
      ...messages.current,
    ];
    const shifted = await run(["receipts", "--machine", "mac", "--apply", "1", "--token", token]);
    expect(shifted.code).toBe(1);
    expect(JSON.parse(shifted.out)).toMatchObject({ ok: false, n: 1, kind: "conflict" });
    expect(project()).toBe(before);
    // Same receipt, same number, but PROJECT.md was edited after the review.
    const list = JSON.parse((await run(["receipts", "--machine", "mac"])).out).pending;
    expect(list.map((i: { milestone: string }) => i.milestone)).toEqual(["M-AA-01", "M-AA-02"]);
    writeFileSync(join(user, "PROJECTS", "alpha", "PROJECT.md"), before.replace("1. First step", "1. First step, edited"));
    const edited = await run(["receipts", "--machine", "mac", "--apply", "1", "--token", list[0].token]);
    expect(JSON.parse(edited.out)).toMatchObject({ ok: false, kind: "conflict" });
    expect(project()).toContain("1. First step, edited");
    expect(project()).not.toContain("*(receipt)*");
  });
  test("an undated receipt stays reviewable on later days: it is dated by its message, not by today", async () => {
    messages.current = [{ role: "assistant", content: `Done.\n${UNDATED({ status: "M-AA-02 doing" })}`, timestamp: "2026-07-02T10:00:00Z" }];
    const [item] = JSON.parse((await run(["receipts", "--machine", "mac"])).out).pending;
    expect(item).toMatchObject({ ok: true, date: "2026-07-02", did: "Imported the ledger rows" });
    const done = await run(["receipts", "--machine", "mac", "--apply", "1", "--token", item.token]);
    expect(done.code).toBe(0);
    expect(project()).toContain("| 2026-07-02 | Codex | [M-AA-02] Imported the ledger rows *(receipt)* |");
  });
  test("receipts from another computer are not listed here", async () => {
    expect(JSON.parse((await run(["receipts", "--machine", "pc"])).out).pending).toEqual([]);
  });
});

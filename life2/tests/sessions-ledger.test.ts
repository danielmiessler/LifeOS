import { describe, expect, test } from "bun:test";
import { buildEvidence, buildLedger, parseEvidence, type Evidence, type LedgerConfig } from "../sessions/ledger.ts";
import { parseProject, type Project } from "../sessions/projects.ts";
import type { SessionRow, SourceResult } from "../sessions/source.ts";

const TODAY = "2026-11-28";
const CFG: LedgerConfig = {
  parallel_days: 7,
  repeat_days: 14,
  drift_days: 2,
  recent_days: 14,
  now: "2026-11-28T12:00:00.000Z",
  match: { lifeRoots: ["/Users/a/USER"], systemDirs: ["CONFIG", "STATE"], mountNames: [] },
};

/** Five steps: two done, one doing, one todo, one dropped. */
const LADDER5 =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" +
  "| M-AA-01 | Build | Export | a | done | 2026-10-01 |\n" +
  "| M-AA-02 | Build | Import | b | done | 2026-10-05 |\n" +
  "| M-AA-03 | Build | Parser | c | doing | |\n" +
  "| M-AA-04 | Ship | Release | d | todo | |\n" +
  "| M-AA-05 | Run | Cadence | e | dropped | 2026-10-06 |\n";

function project(slug: string, work: string, opts: { ladder?: string; history?: string; status?: string } = {}): Project {
  const ladder = opts.ladder ?? LADDER5;
  const history = opts.history ?? "| 2026-11-27 | Codex | [M-AA-03] did it |\n";
  return parseProject(
    slug,
    `---\nstatus: ${opts.status ?? "active"}\nupdated: 2026-11-20\nwork_paths:\n  - '${work}'\n---\n# ${slug.toUpperCase()}\n\n## Milestones\n${ladder}\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n${history}`,
  );
}
const ALPHA = project("alpha", "/work/alpha");
const BETA = project("beta", "/work/beta");
const PROJECTS = [ALPHA, BETA];

const TITLE = "SECRET-TITLE-do-not-leak";
function row(id: string, cwd: string | null, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id, agent: "Claude Code", project: "", machine: "m", git_branch: null,
    started_at: "2026-11-27T10:00:00Z", ended_at: "2026-11-27T10:30:00Z", last_activity_at: "2026-11-27T10:30:00Z",
    parent_session_id: null, is_automated: false, message_count: 3, cost_microdollars: null,
    input_tokens: null, output_tokens: null, title: TITLE, cwd, touched_paths: ["/private/file-path-leak.txt"],
    written_paths: [], milestone_ids_seen: [], ...over,
  };
}
const ok = (rows: SessionRow[]): SourceResult => ({ status: "ok", rows, schema_version: 6, fetched_at: "2026-11-28T12:00:00Z" });
const notTracked: SourceResult = { status: "not tracked", code: "binary-missing", reason: "agentsview binary not found or not runnable", since: "2026-11-28T09:00:00.000Z" };
const LEAKY = "agentsview export failed (exit 3): cannot open /Users/a/.agentsview/sessions.db via http://127.0.0.1:8080/api";
const per = (e: Evidence, slug: string) => e.per_project.find((p) => p.slug === slug)!;

describe("buildEvidence", () => {
  test("counts matched sessions per project, plus unassigned and system", () => {
    const e = buildEvidence("mac", ok([row("s1", "/work/alpha"), row("s2", "/work/alpha/sub"), row("s3", "/elsewhere"), row("s4", "/Users/a/USER/STATE")]), PROJECTS, TODAY, CFG);
    expect(e.machine).toBe("mac");
    expect(e.source).toBe("agentsview");
    expect(e.generated_at).toBe(CFG.now);
    expect(per(e, "alpha").sessions).toBe(2);
    expect(per(e, "beta").sessions).toBe(0);
    expect([e.unassigned, e.system]).toEqual([1, 1]);
    expect(per(e, "alpha").last_activity).toBe("2026-11-27");
    expect(per(e, "alpha").last_tool).toBe("Claude Code");
  });
  test("recent covers brief_recent_days and carries ids, durations and confirmed milestones only", () => {
    const e = buildEvidence(
      "mac",
      ok([
        row("new", "/work/alpha", { milestone_ids_seen: ["M-AA-03", "M-ZZ-99"] }),
        row("old", "/work/alpha", { started_at: "2026-10-01T10:00:00Z", ended_at: "2026-10-01T11:00:00Z", last_activity_at: "2026-10-01T11:00:00Z" }),
      ]),
      PROJECTS, TODAY, CFG,
    );
    const a = per(e, "alpha");
    expect(a.sessions).toBe(2);
    expect(a.recent.map((r) => r.id)).toEqual(["new"]);
    expect(a.recent[0]).toEqual({ id: "new", agent: "Claude Code", started_at: "2026-11-27T10:00:00Z", duration_seconds: 1800, cost_microdollars: null, milestones_confirmed: ["M-AA-03"] });
    expect(a.milestones_seen).toEqual(["M-AA-03"]);
  });
  test("not tracked gives every project cost null, no sessions and the reason", () => {
    const e = buildEvidence("mac", notTracked, PROJECTS, TODAY, CFG);
    expect(e.source).toBe("not tracked");
    expect(e.source_reason).toBe("binary-missing");
    expect(e.since).toBe("2026-11-28T09:00:00.000Z");
    expect(e.per_project.map((p) => p.slug)).toEqual(["alpha", "beta"]);
    for (const p of e.per_project) {
      expect(p.cost_microdollars).toBeNull();
      expect(p.cost_partial).toBe(false);
      expect(p.recent).toEqual([]);
      expect(p.sessions).toBeNull(); // not tracked, never 0
    }
    expect([e.unassigned, e.system]).toEqual([null, null]);
  });
  test("an error source is also null, never 0", () => {
    const e = buildEvidence("mac", { status: "error", code: "export-failed", reason: "x" } as SourceResult, PROJECTS, TODAY, CFG);
    expect([e.unassigned, e.system, e.per_project[0]!.sessions]).toEqual([null, null, null]);
  });
  test("an error source is recorded as error", () => {
    const e = buildEvidence("mac", { status: "error", code: "bad-export", reason: "bad export" }, PROJECTS, TODAY, CFG);
    expect([e.source, e.source_reason]).toEqual(["error", "bad-export"]);
    const v = buildEvidence("mac", { status: "error", code: "version-mismatch", versions: { pinned: "0.30.0", running: "0.31.2" }, reason: "x" }, PROJECTS, TODAY, CFG);
    expect(v.source_reason).toBe("version-mismatch: pinned 0.30.0, running 0.31.2");
    const odd = buildEvidence("mac", { status: "error", code: "version-mismatch", versions: { pinned: "0.30.0", running: "/Users/a x" }, reason: "x" }, PROJECTS, TODAY, CFG);
    expect(odd.source_reason).toBe("version-mismatch: pinned 0.30.0, running unknown");
  });
  test("cost is null unless a matched session has cost; one of two costing gives partial", () => {
    const none = buildEvidence("mac", ok([row("s1", "/work/alpha"), row("s2", "/work/alpha")]), PROJECTS, TODAY, CFG);
    expect(per(none, "alpha").cost_microdollars).toBeNull();
    const half = buildEvidence("mac", ok([row("s1", "/work/alpha", { cost_microdollars: 1_500_000 }), row("s2", "/work/alpha")]), PROJECTS, TODAY, CFG);
    expect(per(half, "alpha").cost_microdollars).toBe(1_500_000);
    expect(per(half, "alpha").cost_partial).toBe(true);
    const all = buildEvidence("mac", ok([row("s1", "/work/alpha", { cost_microdollars: 1_000_000 }), row("s2", "/work/alpha", { cost_microdollars: 500_000 })]), PROJECTS, TODAY, CFG);
    expect([per(all, "alpha").cost_microdollars, per(all, "alpha").cost_partial]).toEqual([1_500_000, false]);
  });
  test("a not tracked or error source keeps only a fixed reason category, never the raw text", () => {
    const nt = buildEvidence("mac", { status: "not tracked", code: "export-failed", reason: LEAKY, since: CFG.now }, PROJECTS, TODAY, CFG);
    const er = buildEvidence("mac", { status: "error", code: "api-unreachable", reason: LEAKY }, PROJECTS, TODAY, CFG);
    const unknown = buildEvidence("mac", { status: "error", reason: LEAKY } as SourceResult, PROJECTS, TODAY, CFG);
    expect([nt.source_reason, er.source_reason, unknown.source_reason]).toEqual(["export-failed", "api-unreachable", "unknown"]);
    for (const e of [nt, er, unknown]) {
      const json = JSON.stringify(e);
      for (const leak of ["/Users/a", "http://", "sessions.db", "cannot open", "exit 3"]) expect(json).not.toContain(leak);
    }
  });
  test("evidence JSON holds no title, cwd, path or message text", () => {
    const rows = [row("s1", "/work/alpha/secret-dir", { git_branch: "branch-leak", milestone_ids_seen: ["M-AA-03"] }), row("s2", "/nowhere/leak-cwd")];
    const json = JSON.stringify(buildEvidence("mac", ok(rows), PROJECTS, TODAY, CFG));
    for (const leak of [TITLE, "/work/alpha", "secret-dir", "leak-cwd", "file-path-leak", "branch-leak"]) expect(json).not.toContain(leak);
  });
});

describe("buildLedger: the step metric", () => {
  test("five steps (2 done, 1 doing, 1 todo, 1 dropped) give 2 of 4 with now and next", () => {
    const l = buildLedger([buildEvidence("mac", ok([]), [ALPHA], TODAY, CFG)], [ALPHA], TODAY, CFG);
    const p = l.projects[0]!;
    expect([p.steps_total, p.steps_done, p.steps_dropped]).toEqual([4, 2, 1]);
    expect(p.current_step?.id).toBe("M-AA-03");
    expect(p.next_step?.id).toBe("M-AA-04");
    expect(p.last_moved).toEqual({ date: "2026-11-27", agent: "Codex", machine: null });
    expect(p.status).toBe("active");
  });
  test("with no doing step the first todo is current and the next todo is next", () => {
    const ladder = LADDER5.replace("| doing |", "| todo |");
    const p = buildLedger([], [project("alpha", "/w", { ladder })], TODAY, CFG).projects[0]!;
    expect([p.current_step?.id, p.next_step?.id]).toEqual(["M-AA-03", "M-AA-04"]);
  });
  test("an unreadable or fill-in ladder counts no steps", () => {
    const bad = project("alpha", "/w", { ladder: "| ID | Stage |\n|---|---|\n| M-AA-01 | Build |\n" });
    const fill = project("beta", "/w2", { ladder: "[FILL-IN: milestone ladder]\n" });
    const l = buildLedger([], [bad, fill], TODAY, CFG);
    for (const p of l.projects) {
      expect([p.steps_total, p.steps_done, p.steps_dropped]).toEqual([0, 0, 0]);
      expect([p.current_step, p.next_step]).toEqual([null, null]);
    }
  });
  test("last moved is the newest Change History row; none gives null", () => {
    const history = "| 2026-11-01 | Operator | a |\n| 2026-11-20 | Claude Code | b |\n| 2026-11-05 | Codex | c |\n";
    expect(buildLedger([], [project("alpha", "/w", { history })], TODAY, CFG).projects[0]!.last_moved).toEqual({ date: "2026-11-20", agent: "Claude Code", machine: null });
    expect(buildLedger([], [project("alpha", "/w", { history: "" })], TODAY, CFG).projects[0]!.last_moved).toBeNull();
  });
  test("steps are never inferred from sessions", () => {
    const e = buildEvidence("mac", ok([row("s1", "/work/alpha", { milestone_ids_seen: ["M-AA-04"] })]), [ALPHA], TODAY, CFG);
    const p = buildLedger([e], [ALPHA], TODAY, CFG).projects[0]!;
    expect(p.steps_done).toBe(2);
    expect(p.current_step?.id).toBe("M-AA-03");
  });
});

describe("buildLedger: two computers", () => {
  const mac = buildEvidence("mac", ok([row("m1", "/work/alpha", { milestone_ids_seen: ["M-AA-03"], cost_microdollars: 1_000_000 })]), PROJECTS, TODAY, CFG);
  const UNTAGGED = [project("alpha", "/work/alpha", { history: "| 2026-11-27 | Codex | did it |\n" }), BETA];
  const pcRows = [
    row("p1", "/work/alpha", { agent: "Claude Code", started_at: "2026-11-25T09:00:00Z", ended_at: "2026-11-25T09:10:00Z", last_activity_at: "2026-11-25T09:10:00Z", milestone_ids_seen: ["M-AA-03"] }),
    row("p2", "/work/beta"),
  ];
  const pcCfg = { ...CFG, now: "2026-11-27T08:00:00.000Z" };
  const pc = buildEvidence("pc", ok(pcRows), PROJECTS, "2026-11-27", pcCfg);

  test("counts and per-machine evidence merge", () => {
    const l = buildLedger([mac, pc], PROJECTS, TODAY, CFG);
    const a = l.projects.find((p) => p.slug === "alpha")!;
    expect(a.evidence_by_machine).toEqual({
      mac: { sessions: 1, last_activity: "2026-11-27", source: "agentsview" },
      pc: { sessions: 1, last_activity: "2026-11-25", source: "agentsview" },
    });
    expect(l.machines.map((m) => [m.machine, m.source, m.stale, m.reporting])).toEqual([["mac", "agentsview", false, true], ["pc", "agentsview", false, true]]);
    expect(l.unassigned + l.system).toBe(0);
  });
  test("the same step worked on both computers within parallel_days raises parallel work", () => {
    const a = buildLedger([mac, pc], UNTAGGED, TODAY, CFG).projects.find((p) => p.slug === "alpha")!;
    expect(a.flags).toContainEqual({
      project: "alpha",
      kind: "parallel_work",
      detail: "Computers mac and pc both have evidence on M-AA-03 within 2 days (2026-11-25, 2026-11-27).",
    });
    const onlyMac = buildLedger([mac], UNTAGGED, TODAY, CFG).projects.find((p) => p.slug === "alpha")!;
    expect(onlyMac.flags.some((f) => f.detail.startsWith("Computers "))).toBe(false);
  });
  test("one fact, one flag: a step Task 8 already flags as parallel gets no second computer flag", () => {
    // The tagged Codex row and the Claude Code sessions are already a Task 8 parallel flag on M-AA-03.
    const a = buildLedger([mac, pc], PROJECTS, TODAY, CFG).projects.find((p) => p.slug === "alpha")!;
    const onStep = a.flags.filter((f) => f.kind === "parallel_work" && f.detail.includes("M-AA-03"));
    expect(onStep).toHaveLength(1);
    expect(onStep[0]!.detail.startsWith("Computers ")).toBe(false);
  });
  test("with no tracked computer the unassigned and system totals are null, not 0", () => {
    const l = buildLedger([buildEvidence("pc", notTracked, PROJECTS, TODAY, CFG)], PROJECTS, TODAY, CFG);
    expect([l.unassigned, l.system]).toEqual([null, null]);
    const none = buildLedger([], PROJECTS, TODAY, CFG);
    expect([none.unassigned, none.system]).toEqual([null, null]);
  });
  test("a profile computer with no evidence is listed as not tracked and not reporting", () => {
    const l = buildLedger([mac], PROJECTS, TODAY, { ...CFG, machines: ["mac", "pc"] });
    expect(l.machines).toEqual([
      { machine: "mac", source: "agentsview", generated_at: CFG.now, stale: false, reporting: true },
      { machine: "pc", source: "not tracked", generated_at: null, stale: false, reporting: false },
    ]);
    const a = l.projects.find((p) => p.slug === "alpha")!;
    expect(a.evidence_by_machine.pc).toEqual({ sessions: null, last_activity: null, source: "not tracked" });
    expect(a.cost_partial).toBe(true);
  });
  test("a computer whose evidence is older than drift_days is stale", () => {
    const oldPc = { ...pc, generated_at: "2026-11-20T08:00:00.000Z" };
    const l = buildLedger([mac, oldPc], PROJECTS, TODAY, CFG);
    expect(l.machines.find((m) => m.machine === "pc")!.stale).toBe(true);
    expect(l.machines.find((m) => m.machine === "mac")!.stale).toBe(false);
  });
  test("cost is known when some computer knows it, and partial when another does not", () => {
    const l = buildLedger([mac, pc], PROJECTS, TODAY, CFG);
    const a = l.projects.find((p) => p.slug === "alpha")!;
    expect([a.cost_microdollars, a.cost_partial]).toEqual([1_000_000, true]);
    const b = l.projects.find((p) => p.slug === "beta")!;
    expect(b.cost_microdollars).toBeNull();
    const nt = buildLedger([buildEvidence("pc", notTracked, PROJECTS, TODAY, CFG)], PROJECTS, TODAY, CFG);
    for (const p of nt.projects) expect(p.cost_microdollars).toBeNull();
  });
  test("last moved names the computer when exactly one had that agent on that day", () => {
    const history = "| 2026-11-25 | Claude Code | [M-AA-03] step |\n";
    const alpha = project("alpha", "/work/alpha", { history });
    const pcE = buildEvidence("pc", ok([pcRows[0]!]), [alpha], "2026-11-27", pcCfg);
    expect(buildLedger([pcE], [alpha], TODAY, CFG).projects[0]!.last_moved).toEqual({ date: "2026-11-25", agent: "Claude Code", machine: "pc" });
  });
  test("ledger JSON holds only slugs, counts, ids, dates, agent and machine names", () => {
    const json = JSON.stringify(buildLedger([mac, pc], PROJECTS, TODAY, CFG));
    for (const leak of [TITLE, "/work/alpha", "/work/beta", "file-path-leak", "/Users/a"]) expect(json).not.toContain(leak);
  });
  test("a not tracked computer contributes no counts", () => {
    const l = buildLedger([mac, buildEvidence("pc", notTracked, PROJECTS, TODAY, CFG)], PROJECTS, TODAY, CFG);
    const a = l.projects.find((p) => p.slug === "alpha")!;
    expect(a.evidence_by_machine.pc).toEqual({ sessions: null, last_activity: null, source: "not tracked" });
  });
});

describe("parseEvidence", () => {
  test("round-trips evidence and refuses anything else", () => {
    const e = buildEvidence("mac", ok([row("s1", "/work/alpha")]), PROJECTS, TODAY, CFG);
    expect(parseEvidence(JSON.stringify(e))).toEqual(e);
    for (const bad of ["", "{", "[]", JSON.stringify({ ...e, machine: "../x" }), JSON.stringify({ ...e, source: "maybe" }), JSON.stringify({ ...e, per_project: "x" })])
      expect(parseEvidence(bad)).toBeNull();
  });
  test("refuses malformed recent sessions, milestone lists and free-text reasons", () => {
    const e = buildEvidence("mac", ok([row("s1", "/work/alpha", { milestone_ids_seen: ["M-AA-03"] })]), PROJECTS, TODAY, CFG);
    const withRecent = (r: Record<string, unknown>) => {
      const c = structuredClone(e) as any;
      c.per_project[0].recent[0] = { ...c.per_project[0].recent[0], ...r };
      return JSON.stringify(c);
    };
    for (const bad of [{ started_at: 5 }, { duration_seconds: "x" }, { cost_microdollars: "1" }, { milestones_confirmed: [1] }, { agent: 3 }, { id: null }])
      expect(parseEvidence(withRecent(bad))).toBeNull();
    const seen = structuredClone(e) as any;
    seen.per_project[0].milestones_seen = [{}];
    expect(parseEvidence(JSON.stringify(seen))).toBeNull();
    const nt = buildEvidence("pc", notTracked, PROJECTS, TODAY, CFG);
    expect(parseEvidence(JSON.stringify(nt))).toEqual(nt);
    expect(parseEvidence(JSON.stringify({ ...nt, source_reason: "cannot open /Users/a/db" }))).toBeNull();
  });
});

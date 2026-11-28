import { describe, expect, test } from "bun:test";
import { buildLedger, recentSessions, renderPage, type Ledger, type LedgerConfig } from "../sessions/page.ts";
import { parseProject, type Project } from "../sessions/projects.ts";
import type { SessionRow, SourceResult } from "../sessions/source.ts";

const TODAY = "2026-11-28";
const URL_BASE = "http://127.0.0.1:8080";
const CFG: LedgerConfig = {
  parallel_days: 7,
  repeat_days: 14,
  drift_days: 2,
  recent_days: 7,
  now: "2026-11-28T12:00:00.000Z",
  match: { lifeRoots: ["/Users/a/USER"], systemDirs: ["CONFIG", "CUSTOMIZATIONS", "DECISIONS", "INBOX", "STATE", "PULSE"], mountNames: [] },
};

const LADDER =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" +
  "| M-AA-01 | Build | Export | a | doing | |\n| M-AA-02 | Build | Import | b | todo | |\n| M-AA-03 | Ship | Release | c | done | 2026-09-01 |\n";
const project = (slug: string, work: string): Project =>
  parseProject(
    slug,
    `---\nstatus: active\nupdated: 2026-11-20\nwork_paths:\n  - '${work}'\n---\n# ${slug}\n\n## Milestones\n${LADDER}\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n| 2026-11-27 | Codex | [M-AA-01] did it |\n`,
  );
const PROJECTS = [project("alpha", "/work/alpha"), project("beta", "/work/beta")];

const TITLE = "SECRET-TITLE-do-not-leak";
function row(id: string, cwd: string | null, over: Partial<SessionRow> = {}): SessionRow {
  return {
    id, agent: "Claude Code", project: "proj-name-leak", machine: "m", git_branch: null,
    started_at: "2026-11-27T10:00:00Z", ended_at: "2026-11-27T10:30:00Z", last_activity_at: "2026-11-27T10:30:00Z",
    parent_session_id: null, is_automated: false, message_count: 3, cost_microdollars: null,
    input_tokens: null, output_tokens: null, title: TITLE, cwd, touched_paths: ["/private/file-path-leak.txt"],
    written_paths: [], milestone_ids_seen: [], ...over,
  };
}
const ok = (rows: SessionRow[]): SourceResult => ({ status: "ok", rows, schema_version: 6, fetched_at: "2026-11-28T12:00:00Z" });
const notTracked: SourceResult = { status: "not tracked", reason: "agentsview binary not found or not runnable", since: "2026-11-28T09:00:00.000Z" };

describe("buildLedger", () => {
  test("not tracked: source says so and every project cost is null", () => {
    const l = buildLedger(notTracked, PROJECTS, TODAY, CFG);
    expect(l.source).toBe("not tracked");
    expect(l.source_reason).toContain("agentsview");
    expect(l.source_since).toBe("2026-11-28T09:00:00.000Z");
    expect(l.projects.map((p) => p.slug)).toEqual(["alpha", "beta"]);
    for (const p of l.projects) {
      expect(p.cost_microdollars).toBeNull();
      expect(p.cost_partial).toBe(false);
      expect(p.cost_7d_microdollars).toBeNull();
      expect(p.milestones.length).toBe(3);
    }
  });
  test("error source is reported as error with its reason", () => {
    const l = buildLedger({ status: "error", reason: "bad export" }, PROJECTS, TODAY, CFG);
    expect(l.source).toBe("error");
    expect(l.source_reason).toBe("bad export");
  });
  test("one of two matched sessions with cost: the sum is the known cost and it is partial", () => {
    const l = buildLedger(ok([row("s1", "/work/alpha", { cost_microdollars: 1_500_000 }), row("s2", "/work/alpha")]), PROJECTS, TODAY, CFG);
    const a = l.projects.find((p) => p.slug === "alpha")!;
    expect(a.sessions).toBe(2);
    expect(a.cost_microdollars).toBe(1_500_000);
    expect(a.cost_partial).toBe(true);
    expect(a.cost_7d_microdollars).toBe(1_500_000);
    const html = renderPage(l, { agentsviewUrl: URL_BASE });
    expect(html).toContain("partial");
  });
  test("all matched sessions with cost: a full sum, not partial; none with cost: null", () => {
    const l = buildLedger(
      ok([row("s1", "/work/alpha", { cost_microdollars: 1_000_000 }), row("s2", "/work/alpha", { cost_microdollars: 500_000 }), row("s3", "/work/beta")]),
      PROJECTS, TODAY, CFG,
    );
    const a = l.projects.find((p) => p.slug === "alpha")!;
    expect(a.cost_microdollars).toBe(1_500_000);
    expect(a.cost_partial).toBe(false);
    const b = l.projects.find((p) => p.slug === "beta")!;
    expect(b.cost_microdollars).toBeNull();
    expect(b.cost_partial).toBe(false);
  });
  test("a known zero cost is zero, not null", () => {
    const l = buildLedger(ok([row("s1", "/work/alpha", { cost_microdollars: 0 })]), PROJECTS, TODAY, CFG);
    expect(l.projects[0]!.cost_microdollars).toBe(0);
  });
  test("unassigned and system sessions are counted, never attributed", () => {
    const l = buildLedger(
      ok([row("s1", "/elsewhere"), row("s2", "/Users/a/USER/STATE"), row("s3", "/work/alpha")]),
      PROJECTS, TODAY, CFG,
    );
    expect(l.unassigned).toBe(1);
    expect(l.system).toBe(1);
    expect(l.projects.find((p) => p.slug === "alpha")!.sessions).toBe(1);
  });
  test("last activity, last tool, and per-tool sources", () => {
    const l = buildLedger(
      ok([
        row("s1", "/work/alpha", { last_activity_at: "2026-11-20T10:00:00Z" }),
        row("s2", "/work/alpha", { agent: "Codex", last_activity_at: "2026-11-26T10:00:00Z" }),
      ]),
      PROJECTS, TODAY, CFG,
    );
    const a = l.projects.find((p) => p.slug === "alpha")!;
    expect(a.last_activity).toBe("2026-11-26");
    expect(a.last_tool).toBe("codex");
    const byTool = Object.fromEntries(l.sources.map((s) => [s.tool, s]));
    expect(byTool.codex).toEqual({ tool: "codex", sessions: 1, newest: "2026-11-26" });
    expect(byTool.claude_code!.newest).toBe("2026-11-20");
    expect(byTool.antigravity).toEqual({ tool: "antigravity", sessions: 0, newest: null });
  });
  test("7 and 30 day windows count only their own sessions", () => {
    const l = buildLedger(
      ok([
        row("new", "/work/alpha", { cost_microdollars: 1_000_000, last_activity_at: "2026-11-27T10:00:00Z" }),
        row("mid", "/work/alpha", { cost_microdollars: 2_000_000, last_activity_at: "2026-11-10T10:00:00Z" }),
        row("old", "/work/alpha", { cost_microdollars: 4_000_000, last_activity_at: "2026-09-10T10:00:00Z" }),
      ]),
      PROJECTS, TODAY, CFG,
    );
    const a = l.projects.find((p) => p.slug === "alpha")!;
    expect(a.cost_7d_microdollars).toBe(1_000_000);
    expect(a.cost_30d_microdollars).toBe(3_000_000);
    expect(a.cost_microdollars).toBe(7_000_000);
  });
  test("the ledger JSON holds only slugs, counts, ids and dates", () => {
    const rows = [row("s1", "/work/alpha", { cost_microdollars: 1 }), row("s2", "/Users/a/USER/STATE"), row("s3", "/private/cwd-leak")];
    const json = JSON.stringify(buildLedger(ok(rows), PROJECTS, TODAY, CFG));
    for (const leak of [TITLE, "/work/alpha", "/private", "file-path-leak", "proj-name-leak", "cwd-leak", "/Users/a"]) expect(json).not.toContain(leak);
  });
});

describe("recentSessions", () => {
  test("lists the matched sessions of the last brief_recent_days, newest first, with titles", () => {
    const rows = [
      row("old", "/work/alpha", { last_activity_at: "2026-11-01T10:00:00Z" }),
      row("a", "/work/alpha", { last_activity_at: "2026-11-26T10:00:00Z" }),
      row("b", "/elsewhere", { last_activity_at: "2026-11-27T10:00:00Z" }),
    ];
    const r = recentSessions(ok(rows), PROJECTS, TODAY, CFG);
    expect(r.map((x) => x.id)).toEqual(["b", "a"]);
    expect(r[0]).toMatchObject({ project: "Unassigned", title: TITLE, agent: "Claude Code" });
    expect(r[1]!.project).toBe("alpha");
    expect(recentSessions(notTracked, PROJECTS, TODAY, CFG)).toEqual([]);
  });
});

describe("renderPage", () => {
  const costRows = [row("s1", "/work/alpha", { cost_microdollars: 2_500_000 }), row("s2", "/work/beta"), row("s3", "/elsewhere", { title: null })];
  const l: Ledger = buildLedger(ok(costRows), PROJECTS, TODAY, CFG);
  const recent = recentSessions(ok(costRows), PROJECTS, TODAY, CFG);
  const html = renderPage(l, { agentsviewUrl: URL_BASE, recent });

  test("a null cost is never shown as $0.00", () => {
    expect(html).not.toContain("$0.00");
    expect(renderPage(buildLedger(ok([row("s", "/work/beta")]), PROJECTS, TODAY, CFG), { agentsviewUrl: URL_BASE })).not.toContain("$0.00");
    expect(html).toContain("not tracked");
    expect(html).toContain("$2.50");
  });
  test("is one self-contained file: no scripts, no external requests, only agentsview links", () => {
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link[^>]+href/i);
    expect(html).not.toMatch(/@import|url\(/);
    const urls = html.match(/https?:\/\/[^\s"'<>)]*/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const u of urls) expect(u.startsWith(URL_BASE + "/sessions/")).toBe(true);
    expect(html).toContain(`href="${URL_BASE}/sessions/s1"`);
  });
  test("a reason that contains a URL never puts one on the page", () => {
    const nt: SourceResult = { status: "not tracked", reason: "agentsview API unreachable: http://127.0.0.1:9/api failed", since: "2026-11-28T09:00:00.000Z" };
    const page = renderPage(buildLedger(nt, PROJECTS, TODAY, CFG), { agentsviewUrl: URL_BASE });
    expect(page).not.toMatch(/https?:\/\//);
  });
  test("Needs you: empty state, and one entry per flag with project, why and an action", () => {
    expect(html).toContain("Nothing needs you");
    const flagged: Ledger = JSON.parse(JSON.stringify(l));
    flagged.projects[0]!.flags = [{ project: "alpha", kind: "state_drift", detail: "Sessions through 2026-11-27 are 17 days newer than the last Change History row." }];
    const page = renderPage(flagged, { agentsviewUrl: URL_BASE });
    expect(page).not.toContain("Nothing needs you");
    expect(page).toContain("alpha");
    expect(page).toContain("17 days newer");
    expect(page).toContain("receipt");
  });
  test("a title appears on the page, escaped; no title shows untitled", () => {
    expect(html).toContain(TITLE);
    expect(html).toContain("untitled");
    const evil = row("e", "/work/alpha", { title: "<img src=x onerror=alert(1)>" });
    const page = renderPage(l, { agentsviewUrl: URL_BASE, recent: recentSessions(ok([evil]), PROJECTS, TODAY, CFG) });
    expect(page).not.toContain("<img src=x");
    expect(page).toContain("&lt;img");
  });
  test("a session id cannot break out of the link", () => {
    const page = renderPage(l, {
      agentsviewUrl: URL_BASE,
      recent: [{ id: 'a"><b>', agent: "Codex", project: "alpha", title: null, started_at: null, ended_at: null, cost_microdollars: null }],
    });
    expect(page).not.toContain('a"><b>');
  });
  test("Projects: ladder progress, current milestone, flag count; Actions and Sources sections", () => {
    expect(html).toContain("1 of 3 done");
    expect(html).toContain("M-AA-01");
    expect(html).toContain("SessionLedger brief alpha");
    expect(html).toContain("SessionLedger receipt --file");
    expect(html).toContain("--apply --sha");
    expect(html).toContain("Sources");
    expect(html).toContain("no sessions");
    expect(html).not.toContain("healthy");
  });
  test("a not tracked source shows 'Sessions unavailable since' and project state from PROJECT.md", () => {
    const page = renderPage(buildLedger(notTracked, PROJECTS, TODAY, CFG), { agentsviewUrl: URL_BASE });
    expect(page).toContain("Sessions unavailable since 2026-11-28T09:00:00.000Z");
    expect(page).toContain("alpha");
    expect(page).toContain("M-AA-01");
    expect(page).not.toContain("$0.00");
    expect(page).not.toMatch(/https?:\/\//);
  });
  test("an error source says so", () => {
    const page = renderPage(buildLedger({ status: "error", reason: "bad export" }, PROJECTS, TODAY, CFG), { agentsviewUrl: URL_BASE });
    expect(page).toContain("bad export");
    expect(page).toContain("alpha");
  });
});

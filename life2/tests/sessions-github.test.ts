import { describe, expect, test } from "bun:test";
import { CLIENT_ZONE_RULES, HANDOFF_BANNER, renderHandoff } from "../sessions/brief.ts";
import { buildGithubEvidence, listedRepos, readGithub, type GhRunner, type GithubResult } from "../sessions/github.ts";
import { buildLedger, parseEvidence, type Evidence, type LedgerConfig } from "../sessions/ledger.ts";
import { parseProject, type Project } from "../sessions/projects.ts";

const LADDER = (prefix: string) =>
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" +
  `| M-${prefix}-01 | Build | First | a | doing | |\n| M-${prefix}-02 | Build | Second | b | todo | |\n`;

function project(slug: string, prefix: string, repos: string[], extra = ""): Project {
  return parseProject(
    slug,
    `---\nstatus: active\nrepos:\n${repos.map((r) => `  - ${r}\n`).join("")}${extra}---\n# ${slug} name\n\n## Current Status\n**In build.**\n\n## Milestones\n${LADDER(prefix)}\n## Next Actions\n1. Do it\n`,
  );
}

const cfg: LedgerConfig = {
  parallel_days: 3, repeat_days: 7, drift_days: 3, recent_days: 14, now: "2026-12-02T10:00:00.000Z", match: { lifeRoots: ["/u"] }, machines: ["mac"],
};
const TODAY = "2026-12-02";

/** A fake gh that answers from a table keyed by endpoint. */
function fakeGh(table: Record<string, string>, calls: string[][] = []): GhRunner {
  return (args) => {
    calls.push(args);
    const endpoint = args[3]!;
    return endpoint in table ? { code: 0, stdout: table[endpoint]! } : { code: 1, stdout: "" };
  };
}
const ndjson = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

describe("readGithub", () => {
  const table = {
    "repos/o/app/commits": ndjson([
      { sha: "abcdef1234567", date: "2026-12-01T09:00:00Z", message: "Fix export [M-AA-01]\n\nsecret words here" },
      { sha: "1111111999", date: "2026-11-30T09:00:00Z", message: "chore" },
    ]),
    "repos/o/app/pulls": ndjson([
      { number: 7, date: "2026-12-01T12:00:00Z", title: "Ship M-AA-02", body: "body text", branch: "feat/x" },
      { number: 3, date: "2026-10-01T12:00:00Z", title: "old M-AA-01", body: null, branch: "old" },
    ]),
  };

  test("reads commits and recent pull requests, keeps IDs and dates, drops text", () => {
    const calls: string[][] = [];
    const r = readGithub(["o/app"], "2026-11-02T00:00:00Z", fakeGh(table, calls));
    expect(r.status).toBe("ok");
    if (r.status !== "ok") throw new Error();
    expect(r.items).toEqual([
      { repo: "o/app", id: "commit:abcdef1", date: "2026-12-01T09:00:00Z", ids: ["M-AA-01"] },
      { repo: "o/app", id: "commit:1111111", date: "2026-11-30T09:00:00Z", ids: [] },
      { repo: "o/app", id: "pr:7", date: "2026-12-01T12:00:00Z", ids: ["M-AA-02"] },
    ]);
    expect(JSON.stringify(r)).not.toContain("secret");
    expect(JSON.stringify(r)).not.toContain("feat/x");
    expect(calls[0]).toContain("since=2026-11-02T00:00:00Z");
    expect(calls[0]).toContain("--paginate");
  });
  test("a missing gh, or any failed request, makes the whole source not tracked", () => {
    expect(readGithub(["o/app"], "2026-11-02T00:00:00Z", () => null, "T")).toMatchObject({ status: "not tracked", code: "gh-missing", since: "T" });
    expect(readGithub(["o/app", "o/gone"], "2026-11-02T00:00:00Z", fakeGh(table))).toMatchObject({ status: "not tracked", code: "gh-request-failed" });
  });
  test("malformed repository names are never sent to gh", () => {
    const calls: string[][] = [];
    readGithub(["o/app; rm -rf", "../x"], "2026-11-02T00:00:00Z", fakeGh(table, calls));
    expect(calls).toEqual([]);
  });
  test("listedRepos de-duplicates across projects", () => {
    expect(listedRepos([project("a", "AA", ["o/app", "o/Shared"]), project("b", "BB", ["o/shared"])])).toEqual(["o/app", "o/Shared"]);
  });
});

describe("buildGithubEvidence", () => {
  const a = project("alpha", "AA", ["o/app", "o/vault"]);
  const b = project("beta", "BB", ["o/site"]);
  const c = project("gamma", "GG", ["o/vault"]);
  const ok = (items: { repo: string; id: string; date: string; ids: string[] }[]): GithubResult => ({ status: "ok", items, repos: 3 });

  test("step IDs win; otherwise the one project listing the repo; otherwise unassigned", () => {
    const e = buildGithubEvidence(
      ok([
        { repo: "o/site", id: "commit:1", date: "2026-12-01T00:00:00Z", ids: ["M-AA-01"] },
        { repo: "o/site", id: "commit:2", date: "2026-11-30T00:00:00Z", ids: [] },
        { repo: "o/vault", id: "commit:3", date: "2026-11-29T00:00:00Z", ids: [] },
        { repo: "o/vault", id: "pr:4", date: "2026-11-28T00:00:00Z", ids: ["M-GG-02", "M-ZZ-01"] },
      ]),
      [a, b, c],
      TODAY,
      cfg,
    );
    const by = Object.fromEntries(e.per_project.map((p) => [p.slug, p]));
    expect(e).toMatchObject({ machine: "github", source: "github", unassigned: 1, system: null });
    expect(by.alpha).toMatchObject({ sessions: 1, milestones_seen: ["M-AA-01"], last_activity: "2026-12-01", last_tool: "GitHub", cost_microdollars: null });
    expect(by.beta).toMatchObject({ sessions: 1, milestones_seen: [] });
    expect(by.gamma).toMatchObject({ sessions: 1, milestones_seen: ["M-GG-02"] });
    expect(by.gamma!.recent).toEqual([
      { id: "pr:4", agent: "GitHub", started_at: "2026-11-28T00:00:00Z", duration_seconds: null, cost_microdollars: null, milestones_confirmed: ["M-GG-02"] },
    ]);
    expect(parseEvidence(JSON.stringify(e))).not.toBeNull();
  });
  test("items older than the recent window count but are not listed", () => {
    const e = buildGithubEvidence(ok([{ repo: "o/app", id: "commit:9", date: "2026-10-01T00:00:00Z", ids: [] }]), [a], TODAY, cfg);
    expect(e.per_project[0]).toMatchObject({ sessions: 1, recent: [] });
  });
  test("a source that is not tracked gives null counts and a fixed reason that parseEvidence accepts", () => {
    const e = buildGithubEvidence({ status: "not tracked", code: "gh-missing", reason: "x", since: "T" }, [a], TODAY, cfg);
    expect(e).toMatchObject({ source: "not tracked", source_reason: "gh-missing", unassigned: null });
    expect(e.per_project[0]!.sessions).toBeNull();
    expect(parseEvidence(JSON.stringify(e))).not.toBeNull();
  });
});

describe("the ledger with GitHub evidence", () => {
  const a = project("alpha", "AA", ["o/app"]);
  const mac: Evidence = {
    machine: "mac", generated_at: cfg.now, source: "agentsview", unassigned: 0, system: 0,
    per_project: [{ slug: "alpha", sessions: 2, last_activity: "2026-12-01", last_tool: "Claude Code", milestones_seen: [], cost_microdollars: 5_000_000, cost_partial: false, recent: [] }],
  };
  const gh = buildGithubEvidence(
    { status: "ok", repos: 1, items: [{ repo: "o/app", id: "commit:1", date: "2026-12-01T00:00:00Z", ids: ["M-AA-01"] }] },
    [a], TODAY, cfg,
  );
  test("GitHub items add a count per project without making cost partial or adding flags", () => {
    const withGh = buildLedger([mac, gh], [a], TODAY, cfg).projects[0]!;
    const without = buildLedger([mac], [a], TODAY, cfg).projects[0]!;
    expect(withGh.evidence_by_machine.github).toEqual({ sessions: 1, last_activity: "2026-12-01", source: "github" });
    expect(withGh.cost_microdollars).toBe(5_000_000);
    expect(withGh.cost_partial).toBe(false);
    expect(withGh.flags).toEqual(without.flags);
  });
  test("a GitHub source that is not tracked does not make cost partial either", () => {
    const down = buildGithubEvidence({ status: "not tracked", code: "gh-missing", reason: "x", since: "T" }, [a], TODAY, cfg);
    const p = buildLedger([mac, down], [a], TODAY, cfg).projects[0]!;
    expect(p.cost_partial).toBe(false);
    expect(p.evidence_by_machine.github).toEqual({ sessions: null, last_activity: null, source: "not tracked" });
  });
});

describe("renderHandoff", () => {
  const a = project("alpha", "AA", ["o/app"]);
  const client = project("client-x", "CX", [], "sensitivity: client_confidential\n");
  const ledger = buildLedger([], [a, client], TODAY, cfg);

  test("holds the brief and one next prompt per tool, with that tool in the receipt", () => {
    const text = renderHandoff(a, ledger, [], TODAY, 14, "VAULT");
    expect(text.startsWith(HANDOFF_BANNER + "\n")).toBe(true);
    expect(text).toContain("# Handoff: alpha name");
    expect(text).toContain("--- PROJECT BRIEF ---");
    expect(text).toContain("## Next prompt for Claude Code");
    expect(text).toContain("## Next prompt for Codex");
    expect(text).toContain("agent: Claude Code\n");
    expect(text).toContain("agent: Codex\n");
    expect(text).toContain("Step: M-AA-01 First (doing)");
    expect(text).not.toContain("ZONE RULES");
    expect(renderHandoff(a, ledger, [], TODAY, 14, "VAULT")).toBe(text);
  });
  test("a client project carries the zone rules in the file and in every prompt", () => {
    const text = renderHandoff(client, ledger, [], TODAY, 14, "VAULT");
    expect(text.split(CLIENT_ZONE_RULES[0]!).length - 1).toBe(3);
  });
  test("with no doing or todo step the prompts say none", () => {
    const done = parseProject("d", "---\nstatus: active\n---\n# D\n\n## Milestones\n| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n| M-DD-01 | Build | X | y | done | 2026-01-01 |\n");
    const text = renderHandoff(done, buildLedger([], [done], TODAY, cfg), [], TODAY, 14);
    expect(text.split("None: no step is doing or todo").length - 1).toBe(2);
  });
});

describe("shared step IDs", () => {
  test("an ID two ladders share goes to the project that lists the repository", () => {
    const a = project("alpha", "AA", ["o/app"]);
    const twin = project("twin", "AA", ["o/other"]);
    const e = buildGithubEvidence({ status: "ok", repos: 2, items: [{ repo: "o/app", id: "commit:1", date: "2026-12-01T00:00:00Z", ids: ["M-AA-01"] }] }, [a, twin], TODAY, cfg);
    expect(e.per_project.map((p) => [p.slug, p.sessions])).toEqual([["alpha", 1], ["twin", 0]]);
  });
});

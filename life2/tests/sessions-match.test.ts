import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { matchSession } from "../sessions/match.ts";
import { parseProject, type Project } from "../sessions/projects.ts";
import type { SessionRow } from "../sessions/source.ts";

const FX = join(import.meta.dir, "fixtures", "projects");
const GOLDEN = join(import.meta.dir, "parity", "golden");
const ROOT = "C:/Users/w/USER";

const LADDER =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" +
  "| M-AA-01 | Build | Feed | writes a file | todo | |\n";

function mk(slug: string, workPaths: string[] = [], keywords: string[] = [], ladder = LADDER): Project {
  const fm =
    (workPaths.length ? "work_paths:\n" + workPaths.map((w) => `  - '${w}'\n`).join("") : "") +
    (keywords.length ? `match_keywords: [${keywords.join(", ")}]\n` : "");
  return parseProject(slug, `---\nstatus: active\n${fm}---\n# ${slug}\n\n## Milestones\n${ladder}\n`);
}

function row(o: Partial<SessionRow> = {}): SessionRow {
  return {
    id: "s1", agent: "claude", project: "", machine: "", git_branch: null, started_at: null, ended_at: null,
    last_activity_at: null, parent_session_id: null, is_automated: false, message_count: 0, cost_microdollars: null,
    input_tokens: null, output_tokens: null, title: null, cwd: null, touched_paths: [], written_paths: [],
    milestone_ids_seen: [], ...o,
  };
}

const opts = { lifeRoots: [ROOT] };

describe("matchSession matches the reference implementation", () => {
  const slugs = ["alpha", "beta", "gamma", "delta"];
  const projects = slugs.map((s) => parseProject(s, readFileSync(join(FX, `${s}.md`), "utf8")));
  const spec = JSON.parse(readFileSync(join(FX, "match-sessions.json"), "utf8"));
  const golden = JSON.parse(readFileSync(join(GOLDEN, "match.json"), "utf8")) as { id: string }[];
  test("golden covers every fixture session", () => expect(golden.map((g) => g.id)).toEqual(spec.sessions.map((s: { id: string }) => s.id)));
  test("every fixture session deep-equals its golden", () => {
    const got = spec.sessions.map((s: Partial<SessionRow>) => ({ id: s.id, ...matchSession(row(s), projects, { lifeRoots: spec.lifeRoots, systemDirs: spec.systemDirs, mountNames: spec.mountNames }) }));
    expect(got).toEqual(golden);
  });
});

describe("path rules", () => {
  const a = mk("proj-a", ["c:/work/alpha"]);
  const b = mk("proj-b", ["c:/work/other", "c:/work/other/deep"]);
  const all = [a, b];

  test("cwd C:\\Work\\Alpha\\src matches c:/work/alpha; c:/work/alphabet does not", () => {
    expect(matchSession(row({ cwd: "C:\\Work\\Alpha\\src" }), all, opts)).toMatchObject({ project: "proj-a", rule: "cwd" });
    expect(matchSession(row({ cwd: "c:/work/alphabet" }), all, opts)).toMatchObject({ project: "Unassigned", rule: "none" });
  });
  test("Git Bash drive paths match", () => {
    for (const cwd of ["/c/work/alpha", "/c/Work/Alpha/x", "/mnt/c/work/alpha"])
      expect(matchSession(row({ cwd }), all, opts).project).toBe("proj-a");
  });
  test("dot segments cannot hide a path from the prefix test", () => {
    expect(matchSession(row({ cwd: "c:/work/other/../alpha/x" }), all, opts).project).toBe("proj-a");
  });
  test("longest prefix wins", () => {
    expect(matchSession(row({ cwd: "c:/work/other/deep/x" }), all, opts).project).toBe("proj-b");
  });
  test("test_cwd_beats_touched_paths_which_apply_only_without_a_cwd_match", () => {
    expect(matchSession(row({ cwd: "c:/work/alpha", touched_paths: ["c:/work/other/f.md"] }), all, opts)).toMatchObject({ project: "proj-a", rule: "cwd" });
    expect(matchSession(row({ cwd: "c:/elsewhere", touched_paths: ["c:/work/other/f.md"] }), all, opts)).toMatchObject({ project: "proj-b", rule: "touched" });
    expect(matchSession(row({ touched_paths: ["c:/work/alpha/a.md", "c:/work/other/deep/b.md"] }), all, opts).project).toBe("proj-b"); // longest prefix across touched paths
  });
  test("written paths apply only after cwd and touched paths", () => {
    const w = mk("proj-w");
    const target = `${ROOT}/PROJECTS/proj-w/PROJECT.md`;
    expect(matchSession(row({ cwd: "c:/elsewhere", written_paths: [target] }), [w], opts)).toMatchObject({ project: "proj-w", rule: "written" });
    expect(matchSession(row({ cwd: "c:/elsewhere", touched_paths: [target] }), [w], opts)).toMatchObject({ project: "Unassigned" });
    expect(matchSession(row({ cwd: ROOT, written_paths: ["PROJECTS/proj-w/x.md"] }), [w], opts).rule).toBe("written");
    expect(matchSession(row({ cwd: "c:/elsewhere", written_paths: [`${ROOT}/PROJECTS/proj-w/../../x.md`] }), [w], opts).project).toBe("Unassigned");
    const two = [mk("p1"), mk("p2")];
    const one = `${ROOT}/PROJECTS/p1/a.md`;
    const tw = `${ROOT}/PROJECTS/p2/b.md`;
    expect(matchSession(row({ cwd: "c:/x", written_paths: [one, tw] }), two, opts).project).toBe("Unassigned");
    expect(matchSession(row({ cwd: "c:/x", written_paths: [one, tw, tw] }), two, opts).project).toBe("p2");
  });
});

describe("VM mount prefixes", () => {
  const o = { lifeRoots: [ROOT], mountNames: ["userroot"], systemDirs: ["notes"] };
  const w = mk("proj-w", [ROOT + "/PROJECTS/proj-w"]);
  test("$HOME/mnt/<name> and /sessions/<id>/mnt/<name> map to the tree root", () => {
    for (const cwd of ["$HOME/mnt/UserRoot/PROJECTS/proj-w/sub", "/sessions/abc-def/mnt/userroot/PROJECTS/proj-w", "~/mnt/userroot/PROJECTS/proj-w", "/home/someone/mnt/userroot/PROJECTS/proj-w"])
      expect(matchSession(row({ cwd }), [w], o)).toMatchObject({ project: "proj-w", rule: "cwd" });
    expect(matchSession(row({ cwd: "$HOME/mnt/userroot" }), [w], o).project).toBe("System");
    expect(matchSession(row({ cwd: "$HOME/mnt/userroot/notes/x" }), [w], o).project).toBe("System");
  });
  test("other mount names, and no configured names, do not map", () => {
    expect(matchSession(row({ cwd: "$HOME/mnt/userroot-other/PROJECTS/proj-w" }), [w], o).project).toBe("Unassigned");
    expect(matchSession(row({ cwd: "$HOME/mnt/userroot/PROJECTS/proj-w" }), [w], { lifeRoots: [ROOT] }).project).toBe("Unassigned");
  });
  test("a written path under a mount counts as a write into the project folder", () => {
    expect(matchSession(row({ cwd: "/x", written_paths: ["/sessions/a/mnt/userroot/PROJECTS/proj-w/f.md"] }), [mk("proj-w")], o)).toMatchObject({ project: "proj-w", rule: "written" });
  });
});

describe("keyword, system and unassigned", () => {
  const a = mk("proj-a", ["c:/work/alpha"], ["invoice", "job search"]);
  const b = mk("proj-b", ["c:/work/b"], ["interview"]);
  test("keyword invoice matches the whole word in the title, not invoices", () => {
    expect(matchSession(row({ title: "fix invoice export" }), [a, b], opts)).toMatchObject({ project: "proj-a", rule: "keyword" });
    expect(matchSession(row({ title: "fix invoices" }), [a, b], opts).rule).toBe("none");
  });
  test("a tie between projects gives none; the most hits wins", () => {
    expect(matchSession(row({ title: "invoice then interview" }), [a, b], opts).rule).toBe("none");
    expect(matchSession(row({ title: "invoice and job search for an interview" }), [a, b], opts).project).toBe("proj-a");
  });
  test("test_chat_matches_only_by_keyword_never_path", () => {
    const chat = row({ agent: "claude.ai", cwd: null, touched_paths: [], title: "invoice review" });
    expect(matchSession(chat, [a, b], opts)).toMatchObject({ project: "proj-a", rule: "keyword" });
    expect(matchSession(row({ agent: "claude.ai", title: "weather" }), [a, b], opts).project).toBe("Unassigned");
  });
  test("System only for a cwd equal to a life root or inside a systemDirs folder of one", () => {
    const o = { lifeRoots: [ROOT], systemDirs: ["notes"] };
    for (const cwd of [ROOT, "C:\\Users\\w\\USER", ROOT + "/notes", ROOT + "/notes/deep/x"])
      expect(matchSession(row({ cwd }), [a, b], o)).toMatchObject({ project: "System", rule: "system" });
    for (const cwd of [ROOT + "/PROJECTS/x", ROOT + "/notes-old", ROOT + "-copy", "C:/Users/w", null])
      expect(matchSession(row({ cwd }), [a, b], o)).toMatchObject({ project: "Unassigned", rule: "none" });
    expect(matchSession(row({ cwd: ROOT + "/notes" }), [a, b], opts).project).toBe("Unassigned");
  });
  test("keyword beats System", () => {
    expect(matchSession(row({ cwd: ROOT, title: "invoice" }), [a], opts).project).toBe("proj-a");
  });
});

describe("milestones", () => {
  const a = mk("proj-a", ["c:/work/alpha"], [], LADDER.replace("M-AA-01", "M-AA-01"));
  test("M-AA-01 seen confirms only when the matched project's ladder has it", () => {
    const hit = matchSession(row({ cwd: "c:/work/alpha", milestone_ids_seen: ["M-AA-01", "M-ZZ-09"] }), [a], opts);
    expect(hit.milestones_confirmed).toEqual(["M-AA-01"]);
    const other = mk("proj-b", ["c:/work/b"], [], LADDER.replace("M-AA-01", "M-BB-01"));
    expect(matchSession(row({ cwd: "c:/work/b", milestone_ids_seen: ["M-AA-01"] }), [a, other], opts).milestones_confirmed).toEqual([]);
  });
  test("test_unmatched_session_never_links_a_milestone", () => {
    const r = matchSession(row({ cwd: "c:/nowhere", milestone_ids_seen: ["M-AA-01"] }), [a], opts);
    expect(r).toEqual({ project: "Unassigned", rule: "none", milestones_confirmed: [] });
    const s = matchSession(row({ cwd: ROOT, milestone_ids_seen: ["M-AA-01"] }), [a], opts);
    expect(s.milestones_confirmed).toEqual([]);
  });
  test("a project with no table links no milestone", () => {
    const f = mk("proj-f", ["c:/work/f"], [], "[FILL-IN: milestone ladder]\n");
    expect(matchSession(row({ cwd: "c:/work/f", milestone_ids_seen: ["M-AA-01"] }), [f], opts).milestones_confirmed).toEqual([]);
  });
});

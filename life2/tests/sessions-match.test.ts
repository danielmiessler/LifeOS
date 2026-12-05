import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { matchSession, slugCollisions } from "../sessions/match.ts";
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
    milestone_ids_seen: [], receipts_seen: [], ...o,
  };
}

const opts = { lifeRoots: [ROOT] };

describe("matchSession matches the reference implementation", () => {
  const slugs = ["alpha", "beta", "gamma", "delta"];
  const projects = slugs.map((s) => parseProject(s, readFileSync(join(FX, `${s}.md`), "utf8")));
  const spec = JSON.parse(readFileSync(join(FX, "match-sessions.json"), "utf8"));
  const golden = JSON.parse(readFileSync(join(GOLDEN, "match.json"), "utf8")) as { id: string }[];
  test("golden covers every fixture session", () => expect(golden.map((g) => g.id)).toEqual(spec.sessions.map((s: { id: string }) => s.id)));
  /**
   * Intended differences from the reference. m12 names one project's step ID from an unknown folder: the reference
   * leaves it Unassigned, Life2 links it by the ids rule (decision 2026-12-02: sessions link to projects by repository
   * and step IDs).
   */
  const DIVERGES: Record<string, object> = { m12: { id: "m12", project: "alpha", rule: "ids", milestones_confirmed: ["M-AA-01"] } };
  test("every fixture session deep-equals its golden, apart from the listed intended differences", () => {
    const got = spec.sessions.map((s: Partial<SessionRow>) => ({ id: s.id, ...matchSession(row(s), projects, { lifeRoots: spec.lifeRoots, systemDirs: spec.systemDirs, mountNames: spec.mountNames }) }));
    expect(got).toEqual(golden.map((g) => DIVERGES[g.id] ?? g));
  });
  test("the intended differences are still differences", () => {
    for (const id of Object.keys(DIVERGES)) expect(golden.find((g) => g.id === id)).not.toEqual(DIVERGES[id]);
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
    for (const cwd of ["$HOME/mnt/UserRoot/PROJECTS/proj-w/sub", "/sessions/abc-def/mnt/userroot/PROJECTS/proj-w", "~/mnt/userroot/PROJECTS/proj-w", "/root/mnt/userroot/PROJECTS/proj-w"])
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

describe("project folders and System under a vault prefix", () => {
  const a = mk("proj-a", ["c:/work/alpha"]);
  test("projectsDir moves the written rule to <root>/<projectsDir>/<slug>/", () => {
    const o = { lifeRoots: [ROOT], projectsDir: "VAULT/40_PROJECTS" };
    expect(matchSession(row({ cwd: "/x", written_paths: [`${ROOT}/VAULT/40_PROJECTS/proj-a/PROJECT.md`] }), [a], o)).toMatchObject({ project: "proj-a", rule: "written" });
    expect(matchSession(row({ cwd: "/x", written_paths: [`${ROOT}/PROJECTS/proj-a/PROJECT.md`] }), [a], o).rule).toBe("none");
  });
  test("systemExclude keeps a subtree of a system folder out of System", () => {
    const o = { lifeRoots: [ROOT], systemDirs: ["STATE", "VAULT"], systemExclude: ["VAULT/40_PROJECTS"] };
    for (const cwd of [ROOT + "/VAULT", ROOT + "/VAULT/10_SYSTEM", ROOT + "/STATE"])
      expect(matchSession(row({ cwd }), [a], o).project).toBe("System");
    for (const cwd of [ROOT + "/VAULT/40_PROJECTS", ROOT + "/VAULT/40_projects/proj-a/x"])
      expect(matchSession(row({ cwd }), [a], o).project).toBe("Unassigned");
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
  test("a session no path matches links to the one project whose ladder holds its step IDs (ids rule)", () => {
    const r = matchSession(row({ cwd: "c:/nowhere", milestone_ids_seen: ["M-AA-01"] }), [a], opts);
    expect(r).toEqual({ project: "proj-a", rule: "ids", milestones_confirmed: ["M-AA-01"] });
  });
  test("unknown step IDs, or IDs named in a System folder, never link a milestone", () => {
    const r = matchSession(row({ cwd: "c:/nowhere", milestone_ids_seen: ["M-ZZ-99"] }), [a], opts);
    expect(r).toEqual({ project: "Unassigned", rule: "none", milestones_confirmed: [] });
    const s = matchSession(row({ cwd: ROOT, milestone_ids_seen: ["M-AA-01"] }), [a], opts);
    expect(s).toEqual({ project: "System", rule: "system", milestones_confirmed: [] });
  });
  test("a project with no table links no milestone", () => {
    const f = mk("proj-f", ["c:/work/f"], [], "[FILL-IN: milestone ladder]\n");
    expect(matchSession(row({ cwd: "c:/work/f", milestone_ids_seen: ["M-AA-01"] }), [f], opts).milestones_confirmed).toEqual([]);
  });
});

describe("agentsview-rule is the first rule", () => {
  const alpha = mk("alpha", ["C:/Work/Alpha"]);
  const beta = mk("beta", ["C:/Work/Beta"]);
  const hyph = mk("my-proj", ["C:/Work/Hyph"], ["zeta"]);

  test("wins over a conflicting cwd match", () => {
    const r = matchSession(row({ project: "beta", cwd: "C:/Work/Alpha/src" }), [alpha, beta], opts);
    expect(r).toEqual({ project: "beta", rule: "agentsview-rule", milestones_confirmed: [] });
  });
  test("a hyphenated slug is matched from the underscored export value and returns the real slug", () => {
    const r = matchSession(row({ project: "my_proj", cwd: "C:/Work/Alpha" }), [alpha, hyph], opts);
    expect(r.project).toBe("my-proj");
    expect(r.rule).toBe("agentsview-rule");
  });
  test("confirms milestones from the matched project's ladder", () => {
    const r = matchSession(row({ project: "alpha", milestone_ids_seen: ["M-AA-01", "M-ZZ-09"] }), [alpha], opts);
    expect(r.milestones_confirmed).toEqual(["M-AA-01"]);
  });
  test("colliding slugs are ambiguous and fall through", () => {
    const ab = mk("a-b", ["C:/Work/AB"]);
    const a_b = mk("a_b", ["C:/Work/A_B"]);
    const r = matchSession(row({ project: "a_b", cwd: "C:/Work/AB/x" }), [ab, a_b], opts);
    expect(r).toEqual({ project: "a-b", rule: "cwd", milestones_confirmed: [] });
  });
  test("slugCollisions lists the normalised value and its slugs", () => {
    expect(slugCollisions([mk("a-b"), mk("a_b"), mk("c")])).toEqual([{ normalised: "a_b", slugs: ["a-b", "a_b"] }]);
    expect(slugCollisions([mk("alpha"), mk("beta")])).toEqual([]);
  });
  test("an unknown project falls through to the existing rules", () => {
    const r = matchSession(row({ project: "inferred_dir", cwd: "C:/Work/Alpha/src" }), [alpha, beta], opts);
    expect(r.rule).toBe("cwd");
    expect(r.project).toBe("alpha");
  });
  test("an empty project falls through to Unassigned", () => {
    expect(matchSession(row({ project: "" }), [alpha], opts).rule).toBe("none");
  });
});

describe("repo rule", () => {
  const withSources = (slug: string, repos: string[], drive: string[] = [], extra = ""): Project =>
    parseProject(
      slug,
      `---\nstatus: active\nrepos:\n${repos.map((r) => `  - ${r}\n`).join("")}drive_folders: [${drive.map((d) => `'${d}'`).join(", ")}]\n${extra}---\n# ${slug}\n\n## Milestones\n${LADDER}\n`,
    );
  const life = withSources("life-two", ["someone/Life2.0", "someone/vault-os"]);
  const jobs = withSources("job-hunt", ["someone/ai-job-search"], ["Job Search 2026"]);
  const all = [life, jobs];

  test("PROJECT.md repos and drive_folders are parsed; malformed repo entries are dropped", () => {
    const p = withSources("x", ["someone/Life2.0", "not a repo", "a/b/c"], ["Folder A"]);
    expect(p.repos).toEqual(["someone/Life2.0"]);
    expect(p.drive_folders).toEqual(["Folder A"]);
    expect(parseProject("y", "---\nstatus: active\ndrive_folders: []  # none\n---\n# y\n").drive_folders).toEqual([]);
  });
  test("a session whose agentsview project is a listed repo name matches that project", () => {
    expect(matchSession(row({ project: "Life2.0" }), all, opts)).toMatchObject({ project: "life-two", rule: "repo" });
    expect(matchSession(row({ project: "vault_os" }), all, opts)).toMatchObject({ project: "life-two", rule: "repo" });
    expect(matchSession(row({ project: "AI-Job-Search" }), all, opts)).toMatchObject({ project: "job-hunt", rule: "repo" });
  });
  test("a Drive folder name matches too", () => {
    expect(matchSession(row({ project: "job search 2026" }), all, opts)).toMatchObject({ project: "job-hunt", rule: "repo" });
  });
  test("confirmed milestones still come only from the matched ladder", () => {
    expect(matchSession(row({ project: "Life2.0", milestone_ids_seen: ["M-AA-01", "M-ZZ-09"] }), all, opts).milestones_confirmed).toEqual(["M-AA-01"]);
  });
  test("a name two projects list matches neither", () => {
    const twin = withSources("other", ["else/Life2.0"]);
    expect(matchSession(row({ project: "Life2.0" }), [life, twin], opts)).toMatchObject({ project: "Unassigned", rule: "none" });
  });
  test("path rules win over the repo rule", () => {
    const pathy = mk("pathy", ["c:/work/alpha"]);
    expect(matchSession(row({ project: "Life2.0", cwd: "c:/work/alpha" }), [life, pathy], opts)).toMatchObject({ project: "pathy", rule: "cwd" });
  });
  test("the repo rule wins over keywords", () => {
    const kw = mk("kw", [], ["resume"]);
    expect(matchSession(row({ project: "ai-job-search", title: "fix resume" }), [jobs, kw], opts)).toMatchObject({ project: "job-hunt", rule: "repo" });
  });
});

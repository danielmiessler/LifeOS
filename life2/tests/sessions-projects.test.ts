import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KNOWN_AGENTS, loadProjects, parseProject, projectsBase, STATUSES, SYSTEM, UNASSIGNED } from "../sessions/projects.ts";

const FX = join(import.meta.dir, "fixtures", "projects");
const GOLDEN = join(import.meta.dir, "parity", "golden");
const EM = "\u2014";

const LADDER =
  "| ID | Stage | Milestone | Done when | Status | Date |\n" +
  "|---|---|---|---|---|---|\n" +
  `| M-AA-01 | Build | Discovery feed | tracker writes new jobs file | doing [INFERRED ${EM} VERIFY] ${EM} sessions | |\n` +
  "| M-AA-02 | Build | Resume generator | tailored resume cites facts | todo | |\n" +
  "| M-AA-03 | Ship | First application | submitted application recorded | done | 2026-09-01 |\n" +
  "| M-AA-04 | Run | Weekly cadence | four weeks at quota | dropped | 2026-09-02 |\n";

function projectText(ladder: string | null = LADDER, changes = "", fm = ""): string {
  const milestones = ladder ?? "[FILL-IN: milestone ladder]\n";
  return (
    `---\nstatus: active\ntype: project\n${fm}tags: [a, b]\n---\n# One\n\n` +
    `## Current Status\n**The status line.** \u00b7 Updated 2026-01-01 by X\n\n## Milestones\n${milestones}\n` +
    "## Next Actions\n1. First step\n   continued here\n2. Second step\n\n" +
    "## Change History\n| Date | Agent | Change |\n|---|---|---|\n" +
    changes
  );
}

describe("constants", () => {
  test("statuses, agents and sentinel projects", () => {
    expect([...STATUSES]).toEqual(["todo", "doing", "done", "blocked", "dropped"]);
    expect([...KNOWN_AGENTS]).toEqual(["Claude Code", "Claude.ai", "ChatGPT", "Codex", "Antigravity", "Hermes", "Operator"]);
    expect([SYSTEM, UNASSIGNED]).toEqual(["System", "Unassigned"]);
  });
});

describe("parseProject matches the reference implementation", () => {
  const slugs = readdirSync(FX).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
  test("every fixture has a golden", () => expect(slugs.length).toBeGreaterThanOrEqual(4));
  for (const slug of slugs) {
    test(`parseProject matches reference: ${slug}`, () => {
      const golden = JSON.parse(readFileSync(join(GOLDEN, `project-${slug}.json`), "utf8"));
      // sensitivity, context_node, repos and drive_folders are Life2 additions the reference does not have; every reference field must match.
      const { sensitivity, context_node, repos, drive_folders, ...core } = parseProject(slug, readFileSync(join(FX, `${slug}.md`), "utf8"));
      expect(core).toEqual(golden);
      expect([typeof sensitivity === "string" || sensitivity === null, typeof context_node === "string" || context_node === null]).toEqual([true, true]);
      expect([Array.isArray(repos), Array.isArray(drive_folders)]).toEqual([true, true]);
    });
  }
  test("fixtures cover table, fill-in, unreadable, CRLF and BOM", () => {
    const bytes = (s: string) => readFileSync(join(FX, `${s}.md`));
    expect(bytes("beta").includes(Buffer.from("\r\n"))).toBe(true);
    expect([...bytes("gamma").subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const state = (s: string) => parseProject(s, bytes(s).toString("utf8")).ladder_state;
    expect([state("alpha"), state("beta"), state("gamma")]).toEqual(["ok", "fill-in", "unreadable"]);
  });
});

describe("ported reference cases", () => {
  test("test_table_ladder_and_inferred_flag", () => {
    const p = parseProject("one", projectText());
    expect(p.ladder_state).toBe("ok");
    expect(p.milestones.map((m) => m.id)).toEqual(["M-AA-01", "M-AA-02", "M-AA-03", "M-AA-04"]);
    const by = Object.fromEntries(p.milestones.map((m) => [m.id, m]));
    expect([by["M-AA-01"]!.status, by["M-AA-01"]!.date]).toEqual(["doing", null]);
    expect(by["M-AA-02"]!.title).toBe("Resume generator");
    expect([by["M-AA-03"]!.status, by["M-AA-03"]!.date]).toEqual(["done", "2026-09-01"]);
  });

  test("test_fill_in_ladder", () => {
    const p = parseProject("one", projectText(null));
    expect([p.ladder_state, p.milestones]).toEqual(["fill-in", []]);
  });

  test("test_unreadable_ladders_never_raise", () => {
    const badHeader = "| ID | Stage | Name |\n|---|---|---|\n| M-AA-01 | Build | x |\n";
    expect(parseProject("one", projectText(badHeader)).ladder_state).toBe("unreadable");
    const extraCell = LADDER + "| M-AA-05 | Build | a | b | done | 2026-01-01 | extra |\n";
    expect(parseProject("one", projectText(extraCell)).ladder_state).toBe("unreadable");
    for (const ladder of ["just prose\n", LADDER.replace("Build | Discovery", "Plan | Discovery"), LADDER.replace("todo", "maybe")])
      expect(parseProject("one", projectText(ladder)).ladder_state).toBe("unreadable");
    expect(parseProject("one", "---\nstatus: x\n---\n# T\n\n## Current Status\nx\n").ladder_state).toBe("unreadable");
    expect(parseProject("one", "").ladder_state).toBe("unreadable");
    expect(() => parseProject("one", "\u0000\ufffd| | |\n## Milestones\n|")).not.toThrow();
  });

  test("test_project_without_ladder", () => {
    const p = parseProject("one", projectText(null));
    expect(p.ladder_state).toBe("fill-in");
    expect(p.milestones).toEqual([]);
  });

  test("fields, status line and next actions", () => {
    const p = parseProject("one", projectText(LADDER, "", "updated: 2026-11-20\nwork_paths:\n  - 'C:\\w\\one'\nmatch_keywords: [alpha]\n"));
    expect([p.slug, p.status, p.updated]).toEqual(["one", "active", "2026-11-20"]);
    expect(p.work_paths).toEqual(["C:\\w\\one"]);
    expect(p.match_keywords).toEqual(["alpha"]);
    expect(p.current_status).toBe("The status line.");
    expect(p.next_actions).toEqual(["First step continued here", "Second step"]);
  });

  test("change history agents and pipes in text", () => {
    const rows = parseProject(
      "one",
      projectText(
        LADDER,
        `| 2026-10-01 | claude code | [M-AA-01] x |\n| 2026-10-02 | Claude | h |\n| 2026-10-03 | ${EM} | u |\n| 2026-10-04 |  | e |\n| 2026-10-05 | Claude.ai | a | pipe |\n`,
      ),
    ).change_history;
    expect(rows.map((r) => r.agent)).toEqual(["Claude Code", "Claude (any surface)", "unknown", "unknown", "Claude.ai"]);
    expect(rows[4]!.text).toBe("a | pipe");
  });

  test("a BOM and CRLF do not change the result", () => {
    const plain = parseProject("one", projectText(LADDER, "", "work_paths: [/w]\n"));
    expect(parseProject("one", "\ufeff" + projectText(LADDER, "", "work_paths: [/w]\n").replaceAll("\n", "\r\n"))).toEqual(plain);
  });
});

describe("loadProjects", () => {
  test("reads <projects>/*/PROJECT.md sorted, skipping loose files and empty folders", () => {
    const root = mkdtempSync(join(tmpdir(), "life2-proj-"));
    const base = join(root, "VAULT", "40_PROJECTS");
    mkdirSync(join(base, "two"), { recursive: true });
    mkdirSync(join(base, "one"), { recursive: true });
    mkdirSync(join(base, "empty"), { recursive: true });
    writeFileSync(join(base, "loose.md"), "x");
    writeFileSync(join(base, "one", "PROJECT.md"), "\ufeff" + projectText(LADDER, "", "work_paths: [/w]\n").replaceAll("\n", "\r\n"));
    writeFileSync(join(base, "two", "PROJECT.md"), projectText(null));
    const got = loadProjects(root);
    expect(got.map((p) => p.slug)).toEqual(["one", "two"]);
    expect([got[0]!.work_paths, got[0]!.ladder_state, got[1]!.ladder_state]).toEqual([["/w"], "ok", "fill-in"]);
    expect(loadProjects(root, "OTHER/40_PROJECTS")).toEqual([]);
    expect(projectsBase(root, "MINE/40_PROJECTS")).toBe(join(root, "MINE", "40_PROJECTS"));
    expect(projectsBase(root, "PROJECTS")).toBe(join(root, "PROJECTS"));
  });
  test("a missing projects folder gives no projects", () => {
    expect(loadProjects(join(tmpdir(), "life2-does-not-exist"))).toEqual([]);
  });
});

describe("name, repo, stage and unverified", () => {
  test("the name is the first heading, the repo a frontmatter key", () => {
    const p = parseProject("one", projectText(LADDER, "", "repo: https://github.com/OWNER/one\n"));
    expect([p.name, p.repo]).toEqual(["One", "https://github.com/OWNER/one"]);
    expect(parseProject("bare", "no heading").name).toBe("bare");
    expect(parseProject("one", projectText()).repo).toBeNull();
  });
  test("milestones carry their stage and the inferred marker", () => {
    const m = parseProject("one", projectText()).milestones;
    expect(m.map((x) => [x.stage, x.unverified])).toEqual([["Build", true], ["Build", false], ["Ship", false], ["Run", false]]);
  });
});

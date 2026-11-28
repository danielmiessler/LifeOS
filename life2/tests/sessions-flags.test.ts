import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeFlags, type FlagConfig } from "../sessions/flags.ts";
import { parseProject, type Project } from "../sessions/projects.ts";
import type { SessionRow } from "../sessions/source.ts";

const FX = join(import.meta.dir, "fixtures", "projects");
const GOLDEN = join(import.meta.dir, "parity", "golden");
const CFG: FlagConfig = { parallel_days: 7, repeat_days: 14, drift_days: 2 };
const TODAY = "2026-11-28";

const LADDER =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" +
  "| M-AA-01 | Build | One | a | doing | |\n| M-AA-02 | Build | Two | b | todo | |\n";

function proj(changes = "", fm = ""): Project {
  return parseProject(
    "p-one",
    `---\nstatus: active\n${fm}---\n# One\n\n## Milestones\n${LADDER}\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n${changes}`,
  );
}

const ts = (day: string, h = 12) => `${day}T${String(h).padStart(2, "0")}:00:00Z`;

function sess(agent: string, id: string, day: string, seen: string[] = [], title = "", started?: string): SessionRow {
  return {
    id, agent, project: "", machine: "", git_branch: null, started_at: ts(started ?? day), ended_at: null,
    last_activity_at: ts(day), parent_session_id: null, is_automated: false, message_count: 0,
    cost_microdollars: null, input_tokens: null, output_tokens: null, title, cwd: null, touched_paths: [],
    written_paths: [], milestone_ids_seen: seen,
  };
}

const flags = (p: Project, s: SessionRow[], cfg = CFG) => computeFlags(p, s, TODAY, cfg);
const kinds = (f: { kind: string }[]) => f.map((x) => x.kind);

describe("computeFlags matches the reference implementation", () => {
  const golden = JSON.parse(readFileSync(join(GOLDEN, "flags.json"), "utf8"));
  const spec = JSON.parse(readFileSync(join(FX, "flag-sessions.json"), "utf8"));
  test("fixture sessions give the golden flags with today fixed", () => {
    expect(spec.today).toBe(TODAY);
    for (const slug of Object.keys(spec.sessions)) {
      const p = parseProject(slug, readFileSync(join(FX, `${slug}.md`), "utf8"));
      const rows = spec.sessions[slug].map((s: Partial<SessionRow>) => ({ ...sess("claude", "x", "2026-01-01"), ...s }));
      expect(computeFlags(p, rows, golden.today, golden.cfg)).toEqual(golden.flags[slug]);
    }
  });
  test("the golden exercises all three kinds", () => {
    expect(new Set(Object.values(golden.flags).flat().map((f: any) => f.kind))).toEqual(new Set(["parallel_work", "repeat_start", "state_drift"]));
  });
});

describe("parallel work", () => {
  test("fires at seven days, not at eight", () => {
    const cc = sess("claude", "a", "2026-10-01", ["M-AA-01"]);
    expect(kinds(flags(proj(), [cc, sess("codex", "b", "2026-10-08", ["M-AA-01"])]))).toContain("parallel_work");
    expect(kinds(flags(proj(), [cc, sess("codex", "c", "2026-10-09", ["M-AA-01"])]))).not.toContain("parallel_work");
  });
  test("test_single_tool_is_never_parallel", () => {
    const a = sess("claude", "a", "2026-10-01", ["M-AA-01"]);
    const b = sess("claude", "b", "2026-10-02", ["M-AA-01"]);
    expect(kinds(flags(proj(), [a, b]))).not.toContain("parallel_work");
  });
  test("different milestones do not pair; a milestone outside the ladder never counts", () => {
    expect(kinds(flags(proj(), [sess("claude", "a", "2026-10-01", ["M-AA-01"]), sess("codex", "b", "2026-10-02", ["M-AA-02"])]))).not.toContain("parallel_work");
    expect(kinds(flags(proj(), [sess("claude", "a", "2026-10-01", ["M-ZZ-01"]), sess("codex", "b", "2026-10-02", ["M-ZZ-01"])]))).not.toContain("parallel_work");
  });
  test("a tagged change history row counts with its tool; an Operator row never does", () => {
    const a = sess("claude", "a", "2026-10-01", ["M-AA-01"]);
    expect(kinds(flags(proj("| 2026-10-08 | Codex | [M-AA-01] did a thing |\n"), [a]))).toContain("parallel_work");
    expect(kinds(flags(proj("| 2026-10-02 | Claude Code | [M-AA-01] x |\n"), [a]))).not.toContain("parallel_work");
    expect(kinds(flags(proj("| 2026-10-02 | Claude.ai | [M-AA-01] x |\n"), [a]))).toContain("parallel_work");
    expect(kinds(flags(proj("| 2026-10-02 | Operator | [M-AA-01] x |\n"), [a]))).not.toContain("parallel_work");
    expect(kinds(flags(proj("| 2026-10-02 | Codex | no tag |\n"), [a]))).not.toContain("parallel_work");
  });
  test("message names both tools, the milestone and the gap", () => {
    const f = flags(proj(), [sess("claude", "a", "2026-10-01", ["M-AA-01"]), sess("codex", "b", "2026-10-02", ["M-AA-01"])]).find((x) => x.kind === "parallel_work")!;
    expect(f.project).toBe("p-one");
    expect(f.detail).toBe("Claude Code and Codex both have evidence on M-AA-01 within 1 day (2026-10-01, 2026-10-02).");
  });
});

describe("repeat start", () => {
  const PA = "alpha beta gamma delta";
  const pair = (pb: string, dayB = "2026-10-01", agentB = "codex", pa = PA) => [
    sess("claude", "a", "2026-10-01", [], pa),
    sess(agentB, "b", dayB, [], pb),
  ];
  const rep = (s: SessionRow[]) => flags(proj(), s).filter((f) => f.kind === "repeat_start");
  test("fires at fourteen days, not fifteen", () => {
    expect(rep(pair(PA, "2026-10-15"))).toHaveLength(1);
    expect(rep(pair(PA, "2026-10-16"))).toHaveLength(0);
  });
  test("a Jaccard of exactly one half fires, just under does not", () => {
    expect(rep(pair("alpha beta gamma epsilon zeta"))).toHaveLength(1);
    expect(rep(pair("alpha beta gamma epsilon zeta theta"))).toHaveLength(0);
  });
  test("same tool, short prompts and stop words never count", () => {
    expect(rep(pair(PA, "2026-10-01", "claude"))).toHaveLength(0);
    expect(rep(pair("alpha beta gamma", "2026-10-01", "codex", "alpha beta gamma"))).toHaveLength(0);
    expect(rep(pair("the alpha, beta; gamma! delta and is it"))).toHaveLength(1);
  });
  test("test_repeat_window_uses_the_start_date_not_the_last_update", () => {
    const longOne = sess("codex", "long", "2026-10-08", [], PA, "2026-09-20");
    const fresh = sess("claude", "fresh", "2026-10-08", [], PA);
    expect(rep([longOne, fresh])).toEqual([]);
  });
  test("overlap is printed with two decimals and the message hides the prompt", () => {
    const f = rep(pair(PA, "2026-10-04"))[0]!;
    expect(f.detail).toBe("Claude Code and Codex started similar work on 2026-10-01 and 2026-10-04 (prompt overlap 1.00).");
  });
});

describe("two-decimal formatting follows Python", () => {
  /** Two sessions whose prompts share `shared` words and differ by a and b extra words. */
  const overlap = (shared: number, a: number, b: number) => {
    const w = (p: string, n: number, from = 0) => Array.from({ length: n }, (_, i) => `${p}${String(i + from).padStart(3, "0")}`);
    const common = w("sh", shared).join(" ");
    return flags(proj(), [
      sess("claude", "a", "2026-10-01", [], `${common} ${w("xa", a).join(" ")}`),
      sess("codex", "b", "2026-10-01", [], `${common} ${w("yb", b).join(" ")}`),
    ]).find((x) => x.kind === "repeat_start")?.detail;
  };
  test("21/40 prints 0.53, 23/40 prints 0.57", () => {
    expect(overlap(21, 9, 10)).toContain("overlap 0.53)");
    expect(overlap(23, 8, 9)).toContain("overlap 0.57)");
  });
  test("exact ties round half to even: 5/8 prints 0.62, 7/8 prints 0.88", () => {
    expect(overlap(5, 1, 2)).toContain("overlap 0.62)");
    expect(overlap(7, 1, 0)).toContain("overlap 0.88)");
  });
});

describe("impossible dates", () => {
  test("a change history row dated 2026-02-30 is ignored", () => {
    const f = flags(proj("| 2026-02-30 | Codex | x |\n"), [sess("codex", "a", "2026-10-03")]);
    expect(f[0]!.detail).toContain("no rows");
  });
});

describe("state drift", () => {
  const ROW = "| 2026-10-01 | Codex | untagged work |\n";
  const drift = (s: SessionRow[], changes = ROW, fm = "") => flags(proj(changes, fm), s).filter((f) => f.kind === "state_drift");
  test("fires at two days, not one", () => {
    expect(drift([sess("codex", "a", "2026-10-03")])).toHaveLength(1);
    expect(drift([sess("codex", "a", "2026-10-02")])).toHaveLength(0);
  });
  test("test_session_older_than_last_row_does_not_drift", () => {
    expect(drift([sess("codex", "a", "2026-09-01")])).toEqual([]);
  });
  test("test_no_change_history_rows_with_sessions_drifts", () => {
    const f = drift([sess("codex", "a", "2026-10-03")], "");
    expect(f).toHaveLength(1);
    expect(f[0]!.detail).toContain("no rows");
    expect(drift([], "")).toEqual([]);
  });
  test("uses the newest session and newest row", () => {
    const f = drift([sess("codex", "a", "2026-09-20"), sess("claude", "b", "2026-10-03")], ROW + "| 2026-09-01 | Codex | older |\n");
    expect(f[0]!.detail).toBe("Sessions through 2026-10-03 are 2 days newer than the last Change History row (2026-10-01).");
  });
  test("archived projects give no flags", () => {
    expect(drift([sess("codex", "a", "2026-10-05")], ROW, "status: archived\n")).toEqual([]);
  });
  test("compares calendar dates in UTC", () => {
    const s = sess("codex", "a", "2026-10-03");
    s.last_activity_at = "2026-10-03T00:30:00+02:00";
    expect(drift([s])).toEqual([]);
    s.last_activity_at = "2026-10-03T23:30:00-02:00";
    expect(drift([s])).toHaveLength(1);
  });
  test("ended_at and started_at stand in for a missing last activity", () => {
    const s = sess("codex", "a", "2026-10-03");
    s.last_activity_at = null;
    s.ended_at = ts("2026-10-03");
    expect(drift([s])).toHaveLength(1);
  });
});

describe("ordering", () => {
  test("newest first, then kind and message; deterministic", () => {
    const s = [
      sess("claude", "a", "2026-10-01", ["M-AA-01"], "alpha beta gamma delta"),
      sess("codex", "b", "2026-10-04", ["M-AA-01"], "alpha beta gamma delta"),
    ];
    const a = flags(proj(), s);
    expect(a).toEqual(flags(proj(), [...s].reverse()));
    expect(kinds(a)).toEqual(["parallel_work", "repeat_start", "state_drift"]);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KNOWN_AGENTS } from "../sessions/projects.ts";
import {
  applyReceipt,
  checkReceipt,
  parseFields,
  parseReceipt,
  previewReceipt,
  type Receipt,
} from "../sessions/receipts.ts";
import { sha256 } from "../lib/render.ts";

const FX = join(import.meta.dir, "fixtures", "projects");
const GOLDEN = join(import.meta.dir, "parity", "golden");
const TODAY = "2026-10-09";
const EM = "—";

const LADDER =
  "| ID | Stage | Milestone | Done when | Status | Date |\n|---|---|---|---|---|---|\n" +
  `| M-ON-01 | Build | Discovery feed | tracker writes new jobs file | doing [INFERRED ${EM} VERIFY] ${EM} sessions | |\n` +
  "| M-ON-02 | Build | Resume generator | tailored resume cites fact identifiers | todo | |\n" +
  "| M-ON-03 | Ship | First application | submitted application recorded in tracker | done | 2026-09-01 |\n" +
  "| M-ON-04 | Run | Weekly cadence | four weeks at quota | dropped | 2026-09-02 |\n";
const ROW_OLD = "| 2026-01-01 | Claude Code | first row |\n";
const ROW_M02_TODO = "| M-ON-02 | Build | Resume generator | tailored resume cites fact identifiers | todo | |";
const ROW = "| 2026-10-08 | ChatGPT | [M-ON-02] Did a thing *(receipt)* |";

function projectText(fm = "updated: 2026-01-01\n", ladder: string | null = LADDER, changes = ROW_OLD): string {
  const ms = ladder ?? "[FILL-IN: milestone ladder]\n";
  return (
    `---\nstatus: active\ntype: project\n${fm}tags: [a, b]\n---\n# One\n\n` +
    `## Current Status\n**The status line.** · Updated 2026-01-01 by X\n\n## Milestones\n${ms}\n## Next Actions\n1. First step\n   continued here\n2. Second step\n\n` +
    "## Change History\n| Date | Agent | Change |\n|---|---|---|\n" + changes
  );
}

function block(o: Partial<{ project: string; milestone: string; agent: string; date: string | null; did: string; status: string | null }> = {}): string {
  const x = { project: "p-one", milestone: "M-ON-02", agent: "ChatGPT", date: "2026-10-08", did: "Did a thing", status: null, ...o };
  const lines = ["RECEIPT", `project: ${x.project}`, `milestone: ${x.milestone}`, `agent: ${x.agent}`];
  if (x.date !== null) lines.push(`date: ${x.date}`);
  lines.push(`did: ${x.did}`);
  if (x.status !== null) lines.push(`status: ${x.status}`);
  return lines.join("\n") + "\n";
}

let root: string;
let file: string;
const writeProject = (slug: string, text: string | Uint8Array) => {
  mkdirSync(join(root, "VAULT", "40_PROJECTS", slug), { recursive: true });
  writeFileSync(join(root, "VAULT", "40_PROJECTS", slug, "PROJECT.md"), text);
  return join(root, "VAULT", "40_PROJECTS", slug, "PROJECT.md");
};
const bytes = () => readFileSync(file);
const text = () => readFileSync(file, "utf8");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "receipts-"));
  file = writeProject("p-one", projectText());
  writeProject("p-fill", projectText(undefined, null));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Full path as the CLI runs it: parse the text, then preview against the tree. */
function prev(b: string, today = TODAY) {
  const c = checkReceipt(root, b, today);
  if (!c.receipt) return { ok: false, errors: c.errors, diff: "", sha256_before: "", warnings: c.warnings };
  return { ...previewReceipt(root, c.receipt), warnings: c.warnings };
}
function apply(b: string, sha?: string, today = TODAY) {
  const c = checkReceipt(root, b, today);
  if (!c.receipt) return { ok: false, errors: c.errors, changed: false };
  return applyReceipt(root, c.receipt, sha ?? previewReceipt(root, c.receipt).sha256_before);
}
const hasError = (r: { ok: boolean; errors: string[] }, fragment: string) => {
  expect(r.ok).toBe(false);
  expect(r.errors.some((e) => e.includes(fragment))).toBe(true);
};
const expected = (src: string, replacements: [string, string][] = [], row: string | null = null, finalNewline = true) => {
  for (const [a, b] of replacements) {
    expect(src.includes(a)).toBe(true);
    src = src.replace(a, b);
  }
  return row === null ? src : src.replace(/\n+$/, "") + "\n" + row + (finalNewline ? "\n" : "");
};

describe("parseReceipt", () => {
  test("prose around the block is ignored and a blank line ends it", () => {
    const got = parseFields("Sure.\n\nRECEIPT\nproject: p-one\nmilestone: none\n\nThanks!\nproject: other\n");
    expect(got.errors).toEqual([]);
    expect(got.fields).toEqual({ project: "p-one", milestone: "none" });
  });
  test("code fence, key case and key order", () => {
    const got = parseFields("```\n  receipt  \nDID: x\nAgent: Codex\nPROJECT: p-one\n```\nproject: nope\n");
    expect(got.errors).toEqual([]);
    expect(got.fields).toEqual({ did: "x", agent: "Codex", project: "p-one" });
  });
  test("duplicate and unknown keys, two blocks and no block are errors", () => {
    expect(parseFields("RECEIPT\nproject: a\nproject: b\ncolour: red\n").errors).toEqual(["duplicate key 'project'", "unknown key 'colour'"]);
    expect(parseFields("RECEIPT\nproject: a\n\nRECEIPT\nproject: b\n").errors).toEqual(["more than one RECEIPT block; paste one receipt at a time"]);
    expect(parseFields("just prose, project: a").errors).toEqual(["no RECEIPT block found"]);
  });
  test("a comment needs two spaces before the hash and never applies to did", () => {
    const got = parseFields("RECEIPT\nproject: p-one   # slug\nmilestone: none  # x\ndid: fix issue #12  # keep\nagent: Hermes  \t# t\n");
    expect(got.fields).toEqual({ project: "p-one", milestone: "none", did: "fix issue #12  # keep", agent: "Hermes" });
    expect(parseFields("RECEIPT\nmilestone: none # x\n").fields.milestone).toBe("none # x");
  });
  test("a valid receipt has exactly the six keys", () => {
    const r = parseReceipt(block({ agent: "claude code", milestone: "NONE", did: "a | b" }), TODAY);
    expect(r).toEqual({ ok: true, receipt: { project: "p-one", milestone: "none", agent: "Claude Code", date: "2026-10-08", did: "a / b", status: "" } });
    expect(Object.keys((r as { receipt: Receipt }).receipt)).toEqual(["project", "milestone", "agent", "date", "did", "status"]);
  });
  test("parse errors come back as a list", () => {
    const r = parseReceipt("RECEIPT\nproject: p-one\nmilestone: M-ON-02\nagent: Bard\ndate: 2030-01-01\ndid: " + "x".repeat(400) + "\n", TODAY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.length).toBeGreaterThanOrEqual(3);
  });
  test("every KNOWN_AGENT is accepted", () => {
    for (const a of KNOWN_AGENTS) expect(parseReceipt(block({ agent: a }), TODAY).ok).toBe(true);
  });
});

describe("validation against the tree", () => {
  test("test_valid_receipt_is_ok", () => {
    const got = prev(block());
    expect(got.ok).toBe(true);
    expect(got.errors).toEqual([]);
  });
  test("unknown and hostile slugs are refused and give no hash", () => {
    for (const slug of ["nope", "..", "../x", "a/b", "a\\b", "%2e", "", "P-ONE", "p-one/", ".", "p one", "p-oneа"]) {
      const got = prev(block({ project: slug }));
      expect(got.ok).toBe(false);
      expect(got.sha256_before).toBe("");
    }
    hasError(prev(block({ project: "../x" })), "slug of letters");
    hasError(prev(block({ project: "nope" })), "unknown project");
    hasError(prev(block({ project: "" })), "project is required");
  });
  test("a folder without PROJECT.md is unknown", () => {
    mkdirSync(join(root, "VAULT", "40_PROJECTS", "empty"));
    hasError(prev(block({ project: "empty" })), "unknown project");
  });
  test("a project folder that is a symlink is refused", () => {
    symlinkSync(join(root, "VAULT", "40_PROJECTS", "p-one"), join(root, "VAULT", "40_PROJECTS", "p-alias"), "dir");
    hasError(prev(block({ project: "p-alias" })), "symlink");
  });
  test("a symlinked project outside the tree is refused and left alone", () => {
    const outside = mkdtempSync(join(tmpdir(), "receipts-out-"));
    try {
      writeFileSync(join(outside, "PROJECT.md"), projectText());
      symlinkSync(outside, join(root, "VAULT", "40_PROJECTS", "evil"), "dir");
      hasError(prev(block({ project: "evil" })), "symlink");
      expect(apply(block({ project: "evil" }), "0".repeat(64)).ok).toBe(false);
      expect(readFileSync(join(outside, "PROJECT.md"), "utf8")).toBe(projectText());
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
  test("milestone rules", () => {
    hasError(prev(block({ milestone: "M-ON-99" })), "not in the project's Milestones table");
    expect(prev(block({ milestone: "NONE" })).ok).toBe(true);
    expect(prev(block({ milestone: "m-on-02" })).ok).toBe(true);
    hasError(prev(block({ project: "p-fill", milestone: "M-ON-02" })), "[FILL-IN]");
    expect(prev(block({ project: "p-fill", milestone: "none" })).ok).toBe(true);
  });
  test("a dropped milestone warns but is allowed", () => {
    const got = prev(block({ milestone: "M-ON-04" }));
    expect(got.ok).toBe(true);
    expect(got.warnings.some((w) => w.includes("dropped"))).toBe(true);
  });
  test("status rules", () => {
    hasError(prev(block({ milestone: "none", status: "M-ON-02 doing" })), "not allowed when milestone is none");
    hasError(prev(block({ status: "M-ON-01 doing" })), "must equal milestone");
    hasError(prev(block({ status: "M-ON-02 finished" })), "status value");
    hasError(prev(block({ status: "doing" })), "'<ID> <value>'");
    expect(prev(block({ status: "m-on-02 DOING" })).ok).toBe(true);
  });
  test("agent rules", () => {
    hasError(prev(block({ agent: "Bard" })), "agent must be one of");
    expect(prev(block({ agent: "claude code" })).diff).toContain("| Claude Code |");
  });
  test("date rules", () => {
    hasError(prev(block({ date: "2026-10-10" })), "in the future");
    expect(prev(block({ date: "2026-10-09" })).ok).toBe(true);
    hasError(prev(block({ date: "2026-02-30" })), "not a real calendar date");
    hasError(prev(block({ date: "10/08/2026" })), "YYYY-MM-DD");
    expect(prev(block({ date: null })).diff).toContain("2026-10-09");
  });
  test("did length, pipe and missing", () => {
    expect(prev(block({ did: "x".repeat(300) })).ok).toBe(true);
    hasError(prev(block({ did: "x".repeat(301) })), "301 characters");
    expect(prev(block({ did: "x".repeat(299) + "|" })).ok).toBe(true);
    expect(prev(block({ did: "a | b" })).diff).toContain("a / b");
    hasError(prev(block({ did: "" })), "did is required");
  });
  test("all errors are collected", () => {
    const got = prev(block({ milestone: "M-ON-99", agent: "Bard", date: "2030-01-01", did: "x".repeat(400) }));
    expect(got.errors.length).toBeGreaterThanOrEqual(4);
  });
  test("test_unreadable_ladder_accepts_only_none", () => {
    writeProject("p-bad", projectText(undefined, "| ID | Stage |\n|---|---|\n| M-ON-01 | Build |\n"));
    hasError(prev(block({ project: "p-bad" })), "unreadable");
    expect(prev(block({ project: "p-bad", milestone: "none" })).ok).toBe(true);
  });
});

describe("vault prefix", () => {
  test("the target is <projects>/<slug>/PROJECT.md and another projects folder is another tree", () => {
    const c = checkReceipt(root, block(), TODAY);
    expect(c.target).toBe("VAULT/40_PROJECTS/p-one/PROJECT.md");
    expect(previewReceipt(root, c.receipt!).diff).toContain("--- a/VAULT/40_PROJECTS/p-one/PROJECT.md");
    expect(checkReceipt(root, block(), TODAY, "OTHER/40_PROJECTS").errors).toEqual(["40_PROJECTS folder not found"]);
    mkdirSync(join(root, "OTHER", "40_PROJECTS", "p-one"), { recursive: true });
    writeFileSync(join(root, "OTHER", "40_PROJECTS", "p-one", "PROJECT.md"), projectText());
    const o = checkReceipt(root, block(), TODAY, "OTHER/40_PROJECTS");
    const pv = previewReceipt(root, o.receipt!, "OTHER/40_PROJECTS");
    expect(pv.target).toBe("OTHER/40_PROJECTS/p-one/PROJECT.md");
    expect(applyReceipt(root, o.receipt!, pv.sha256_before, "OTHER/40_PROJECTS").changed).toBe(true);
    expect(readFileSync(join(root, "OTHER", "40_PROJECTS", "p-one", "PROJECT.md"), "utf8")).toContain("*(receipt)*");
    expect(text()).not.toContain("*(receipt)*");
  });
});

describe("previewReceipt", () => {
  test("writes nothing and reports the hash and the diff", () => {
    const before = bytes();
    const got = prev(block({ status: "M-ON-02 doing" }));
    expect(bytes().equals(before)).toBe(true);
    expect(got.sha256_before).toBe(sha256(before.toString("utf8")));
    expect(got.diff).toContain("+" + ROW);
    expect(got.diff).toContain("-" + ROW_M02_TODO);
    expect(got.diff).toContain("+updated: 2026-10-08");
    expect(readdirSync(join(root, "VAULT", "40_PROJECTS", "p-one"))).toEqual(["PROJECT.md"]);
  });
  test("test_preview_of_invalid_receipt_has_no_diff", () => {
    const got = prev(block({ agent: "Bard" }));
    expect(got.ok).toBe(false);
    expect(got.diff).toBe("");
  });
  test("a receipt that is invalid against the tree has no diff either", () => {
    const r: Receipt = { project: "p-one", milestone: "M-ON-99", agent: "Codex", date: "2026-10-08", did: "x", status: "" };
    const got = previewReceipt(root, r);
    expect(got.ok).toBe(false);
    expect(got.diff).toBe("");
  });
  test("the diff is capped", () => {
    const rows = Array.from({ length: 400 }, (_, i) => `| 2026-01-01 | Operator | r${i} |\n`).join("");
    writeProject("p-big", projectText(undefined, LADDER, rows));
    expect(prev(block({ project: "p-big" })).diff.split("\n").length).toBeLessThanOrEqual(201);
  });
});

describe("applyReceipt", () => {
  const milestoneStatus = (id: string) => {
    const line = text().split("\n").find((l) => l.startsWith(`| ${id} |`))!;
    return line.split("|")[5]!.trim().split(" ")[0];
  };

  test("appends exactly one row and changes nothing else", () => {
    const original = projectText();
    const got = apply(block());
    expect(got.ok && got.changed).toBe(true);
    expect(text()).toBe(expected(original, [["updated: 2026-01-01", "updated: 2026-10-08"]], ROW));
    expect(text().split("*(receipt)*").length - 1).toBe(1);
  });
  test("three-edit guarantee: a line diff shows only the history row, the milestone row and updated", () => {
    const before = projectText().split("\n");
    expect(apply(block({ status: "M-ON-02 done" })).changed).toBe(true);
    const after = text().split("\n");
    const removed = before.filter((l) => !after.includes(l));
    const added = after.filter((l) => !before.includes(l));
    expect(removed.sort()).toEqual(["updated: 2026-01-01", ROW_M02_TODO].sort());
    expect(added.sort()).toEqual(
      [
        "updated: 2026-10-08",
        "| M-ON-02 | Build | Resume generator | tailored resume cites fact identifiers | done | 2026-10-08 |",
        ROW,
      ].sort(),
    );
    expect(after.length).toBe(before.length + 1);
  });
  test("test_resending_the_identical_receipt_is_still_a_no_op", () => {
    apply(block({ status: "M-ON-02 doing" }));
    const before = bytes();
    const again = apply(block({ status: "M-ON-02 doing" }));
    expect(again.ok).toBe(true);
    expect(again.changed).toBe(false);
    expect(bytes().equals(before)).toBe(true);
  });
  test("a status change with the same text is refused with a reason, a new did line works", () => {
    apply(block({ status: "M-ON-02 doing" }));
    const before = bytes();
    const got = apply(block({ status: "M-ON-02 done" }));
    hasError(got, "send the status change with a new did line");
    expect(bytes().equals(before)).toBe(true);
    expect(apply(block({ status: "M-ON-02 done", did: "Finished the thing" })).changed).toBe(true);
    expect(milestoneStatus("M-ON-02")).toBe("done");
  });
  test("test_hash_mismatch_is_refused_and_file_untouched", () => {
    const base = prev(block()).sha256_before;
    writeFileSync(file, bytes().toString("utf8") + "| 2026-10-01 | Operator | edited by hand |\n");
    const edited = bytes();
    const got = apply(block(), base);
    expect(got.ok).toBe(false);
    expect(got.errors.join(" ")).toContain("changed since preview");
    expect(bytes().equals(edited)).toBe(true);
  });
  test("apply needs a well formed hash", () => {
    const before = bytes();
    for (const bad of ["", "abc", "z".repeat(64)]) expect(apply(block(), bad).ok).toBe(false);
    expect(bytes().equals(before)).toBe(true);
  });
  test("test_invalid_receipt_is_not_applied", () => {
    const before = bytes();
    const got = apply(block({ agent: "Bard" }), sha256(before.toString("utf8")));
    expect(got.ok).toBe(false);
    expect(bytes().equals(before)).toBe(true);
    const r: Receipt = { project: "p-one", milestone: "M-ON-99", agent: "Codex", date: "2026-10-08", did: "x", status: "" };
    expect(applyReceipt(root, r, sha256(before.toString("utf8"))).ok).toBe(false);
    expect(bytes().equals(before)).toBe(true);
  });
  test("a milestone-none receipt has no tag", () => {
    apply(block({ milestone: "none", did: "housekeeping" }));
    expect(text()).toContain("| 2026-10-08 | ChatGPT | housekeeping *(receipt)* |");
  });
  test("status rewrite keeps the other cells; done and dropped set the date, doing does not", () => {
    apply(block({ status: "M-ON-02 blocked" }));
    expect(text()).toBe(
      expected(projectText(), [["updated: 2026-01-01", "updated: 2026-10-08"], [ROW_M02_TODO, ROW_M02_TODO.replace("| todo | |", "| blocked | |")]], ROW),
    );
    writeFileSync(file, projectText());
    apply(block({ status: "M-ON-02 done" }));
    expect(text()).toContain("| done | 2026-10-08 |");
    writeFileSync(file, projectText());
    apply(block({ milestone: "M-ON-03", status: "M-ON-03 doing", did: "reopened" }));
    expect(text()).toContain("| First application | submitted application recorded in tracker | doing | 2026-09-01 |");
  });
  test("an inferred marker is replaced", () => {
    apply(block({ milestone: "M-ON-01", status: "M-ON-01 doing", did: "verified" }));
    expect(text()).not.toContain("INFERRED");
    expect(text()).toContain("| M-ON-01 | Build | Discovery feed | tracker writes new jobs file | doing | |");
  });
  test("updated only moves forward and a missing key is not added", () => {
    writeFileSync(file, projectText("updated: 2026-10-08\n"));
    apply(block({ date: "2026-09-01" }));
    expect(text()).toContain("\nupdated: 2026-10-08\n");
    writeFileSync(file, projectText("updated: '2026-01-01'  # note\n"));
    apply(block());
    expect(text()).toContain("\nupdated: '2026-10-08'  # note\n");
    writeFileSync(file, projectText(""));
    apply(block());
    expect(text()).not.toContain("updated:");
  });
  test("EOL style, BOM and a missing final newline are kept", () => {
    const want = expected(projectText(), [["updated: 2026-01-01", "updated: 2026-10-08"]], ROW);
    writeFileSync(file, projectText().replaceAll("\n", "\r\n"));
    apply(block());
    expect(bytes().toString("utf8")).toBe(want.replaceAll("\n", "\r\n"));

    writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(projectText())]));
    apply(block());
    expect([...bytes().subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes().subarray(3).toString("utf8")).toBe(want);

    const noNl = projectText().replace(/\n+$/, "");
    writeFileSync(file, noNl);
    apply(block());
    expect(text()).toBe(expected(noNl, [["updated: 2026-01-01", "updated: 2026-10-08"]], ROW, false));
  });
  test("non-ASCII content survives", () => {
    writeFileSync(file, projectText(undefined, LADDER, `| 2026-01-01 | Operator | café ${EM} ✓ |\n`));
    apply(block());
    expect(text()).toContain(`café ${EM} ✓`);
  });
  test("test_receipt_dated_before_newest_row_is_appended_at_the_end", () => {
    apply(block({ date: "2026-02-01" }));
    const lines = text().trimEnd().split("\n");
    expect(lines.at(-1)).toBe("| 2026-02-01 | ChatGPT | [M-ON-02] Did a thing *(receipt)* |");
    expect(lines.at(-2)).toBe(ROW_OLD.trim());
    expect(text()).toContain("\nupdated: 2026-02-01\n");
  });
  test("test_dropped_milestone_receipt_applies", () => {
    expect(apply(block({ milestone: "M-ON-04" })).changed).toBe(true);
  });
  test("an unreadable or missing Change History is refused", () => {
    const noTable = projectText().replace("## Change History\n| Date | Agent | Change |\n|---|---|---|\n", "## Change History\nnone yet\n");
    writeFileSync(file, noTable);
    hasError(prev(block()), "Change History table cannot be read");
    writeFileSync(file, projectText().replace("## Change History", "## Log"));
    hasError(prev(block()), "Change History cannot be edited");
    writeFileSync(file, projectText() + "\n## Change History\n| Date | Agent | Change |\n|---|---|---|\n");
    const before = bytes();
    hasError(apply(block()), "more than one");
    expect(bytes().equals(before)).toBe(true);
  });
  test("other sections stay byte-identical when the table is not last", () => {
    writeFileSync(file, projectText() + "\n## Handoff\nkeep this | exactly\n");
    apply(block());
    expect(text().endsWith("\n## Handoff\nkeep this | exactly\n")).toBe(true);
    expect(text().split("*(receipt)*").length - 1).toBe(1);
  });
  test("a read-only target fails cleanly and leaves no temp file", () => {
    const before = bytes();
    chmodSync(join(root, "VAULT", "40_PROJECTS", "p-one"), 0o555);
    try {
      if (process.getuid?.() === 0) return; // root ignores directory modes
      const got = apply(block());
      expect(got.ok).toBe(false);
      expect(bytes().equals(before)).toBe(true);
    } finally {
      chmodSync(join(root, "VAULT", "40_PROJECTS", "p-one"), 0o755);
    }
    expect(readdirSync(join(root, "VAULT", "40_PROJECTS", "p-one"))).toEqual(["PROJECT.md"]);
  });
  test("a successful apply leaves no temp files", () => {
    apply(block());
    expect(readdirSync(join(root, "VAULT", "40_PROJECTS", "p-one"))).toEqual(["PROJECT.md"]);
  });
});

describe("receipts match the reference implementation", () => {
  const cases = JSON.parse(readFileSync(join(FX, "receipts.json"), "utf8")) as { name: string; text: string; today: string; twice?: boolean }[];
  const golden = JSON.parse(readFileSync(join(GOLDEN, "receipts.json"), "utf8")) as any[];
  const copyTree = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "receipts-gold-"));
    for (const f of readdirSync(FX).filter((n) => n.endsWith(".md"))) {
      mkdirSync(join(dir, "VAULT", "40_PROJECTS", f.slice(0, -3)), { recursive: true });
      writeFileSync(join(dir, "VAULT", "40_PROJECTS", f.slice(0, -3), "PROJECT.md"), readFileSync(join(FX, f)));
    }
    return dir;
  };
  test("golden covers every fixture receipt", () => expect(golden.map((g) => g.name)).toEqual(cases.map((c) => c.name)));
  test("the fixtures exercise valid and invalid receipts", () => {
    expect(golden.filter((g) => g.preview_ok).length).toBeGreaterThan(10);
    expect(golden.filter((g) => !g.preview_ok).length).toBeGreaterThan(10);
  });
  for (const c of cases) {
    test(c.name, () => {
      const g = golden.find((x) => x.name === c.name)!;
      const dir = copyTree();
      try {
        expect(parseFields(c.text)).toEqual({ fields: g.fields, errors: g.parse_errors });
        const v = checkReceipt(dir, c.text, c.today);
        expect(v.errors).toEqual(g.errors);
        expect(v.warnings).toEqual(g.warnings);
        expect(v.receipt).toEqual(g.receipt);
        expect(v.receipt !== null).toBe(g.preview_ok);
        if (!v.receipt) {
          // Invalid: the reference refuses the apply and leaves the fixture bytes as they were.
          expect(g.apply.ok).toBe(false);
          expect(g.apply.applied).toBe(false);
          if (g.bytes_b64 !== null)
            expect(g.bytes_b64).toBe(readFileSync(join(FX, `${g.fields.project}.md`)).toString("base64"));
          return;
        }
        const pv = previewReceipt(dir, v.receipt!);
        expect(pv.ok).toBe(g.preview_ok);
        expect(pv.sha256_before).toBe(g.base_sha256);
        const res = applyReceipt(dir, v.receipt!, pv.sha256_before);
        expect(res.ok).toBe(g.apply.ok);
        expect(res.changed).toBe(g.apply.applied);
        const slug = g.fields.project as string;
        expect(readFileSync(join(dir, "VAULT", "40_PROJECTS", slug, "PROJECT.md")).toString("base64")).toBe(g.bytes_b64);
        if (c.twice) {
          const again = applyReceipt(dir, v.receipt!, sha256(readFileSync(join(dir, "VAULT", "40_PROJECTS", slug, "PROJECT.md"), "utf8")));
          expect(again.ok).toBe(g.again.ok);
          expect(again.changed).toBe(g.again.applied);
          expect(readFileSync(join(dir, "VAULT", "40_PROJECTS", slug, "PROJECT.md")).toString("base64")).toBe(g.again_bytes_b64);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
  test("a missing projects folder is reported", () => {
    const empty = mkdtempSync(join(tmpdir(), "receipts-empty-"));
    try {
      expect(existsSync(join(empty, "VAULT", "40_PROJECTS"))).toBe(false);
      expect(checkReceipt(empty, block(), TODAY).errors).toEqual(["40_PROJECTS folder not found"]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

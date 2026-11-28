import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rulesFromProjects } from "../sessions/rules.ts";
import { main, type RuleApi } from "../tools/ProjectRules.ts";

const REPO = join(import.meta.dir, "..");

describe("rulesFromProjects", () => {
  test("one rule per work_paths entry, ~ expanded, longest prefix first", () => {
    const r = rulesFromProjects(
      [
        { slug: "alpha", work_paths: ["~/code/alpha", "C:\\Users\\w\\alpha\\"] },
        { slug: "beta", work_paths: ["/Users/a/code/beta/deep", "/Users/a/code/beta2"] },
      ],
      "m1",
      "/Users/a",
    );
    expect(r.rules.map((x) => x.prefix)).toEqual(["/Users/a/code/beta/deep", "/Users/a/code/alpha", "/Users/a/code/beta2", "C:/Users/w/alpha"]);
    expect(r.rules).toHaveLength(4);
    expect(r.rules.every((x) => x.machine === "m1")).toBe(true);
    expect(r.rules.find((x) => x.prefix === "/Users/a/code/alpha")?.project).toBe("alpha");
    expect(r.overlaps).toEqual([]);
  });

  test("sorts /a/b/c before /a/b and reports the overlap across slugs", () => {
    const r = rulesFromProjects(
      [
        { slug: "alpha", work_paths: ["/a/b"] },
        { slug: "beta", work_paths: ["/a/b/c"] },
      ],
      "m1",
      "/Users/a",
    );
    expect(r.rules.map((x) => x.prefix)).toEqual(["/a/b/c", "/a/b"]);
    expect(r.overlaps).toEqual([{ outer: "/a/b", inner: "/a/b/c" }]);
  });

  test("nesting inside one slug is not an overlap; a sibling prefix is not nesting", () => {
    expect(rulesFromProjects([{ slug: "alpha", work_paths: ["/a/b", "/a/b/c"] }], "m1", "/h").overlaps).toEqual([]);
    expect(
      rulesFromProjects([{ slug: "alpha", work_paths: ["/a/b"] }, { slug: "beta", work_paths: ["/a/bc"] }], "m1", "/h").overlaps,
    ).toEqual([]);
  });

  test("the same prefix under two slugs is an overlap; the prefix keeps its case", () => {
    const r = rulesFromProjects(
      [{ slug: "alpha", work_paths: ["/A/Code"] }, { slug: "beta", work_paths: ["/a/code/"] }],
      "m1",
      "/h",
    );
    expect(r.overlaps).toHaveLength(1);
    expect(r.rules.map((x) => x.prefix)).toContain("/A/Code");
  });
});

// ---- ProjectRules CLI against a fake API ----------------------------------------------------------------

interface Call { method: string; path: string; body?: unknown }
function fakeApi(existing: unknown[], calls: Call[]): RuleApi {
  return {
    async get(path: string) {
      calls.push({ method: "GET", path });
      return { machine: "m1", machines: ["m1"], local_machine: "m1", rules: existing };
    },
    async send(method, path, body) {
      calls.push({ method, path, body });
      return { id: 99 };
    },
  };
}

let dir: string;
let profilePath: string;
let projectsPath: string;

function writeProjects(list: unknown) {
  writeFileSync(projectsPath, JSON.stringify(list));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rules-"));
  profilePath = join(dir, "profile.json");
  projectsPath = join(dir, "projects.json");
  const p = JSON.parse(readFileSync(join(REPO, "profile", "example.profile.json"), "utf8"));
  p.machines = { m1: { os: "linux", records_roots: [] } };
  writeFileSync(profilePath, JSON.stringify(p));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(argv: string[], api: RuleApi) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (s) => out.push(s), err: (s) => err.push(s) }, { api, home: "/Users/a" });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const existingRule = (o: Record<string, unknown>) => ({
  id: 1, machine: "m1", path_prefix: "/x", layout: "explicit", project: "alpha", original_project: "", enabled: true,
  created_at: "", updated_at: "", source_archive_id: "s", governed_sessions: 0, ...o,
});

describe("ProjectRules", () => {
  test("dry run prints creates, updates and leaves the API untouched", async () => {
    writeProjects([
      { slug: "alpha", work_paths: ["~/code/alpha", "~/code/alpha-old"] },
      { slug: "beta", work_paths: ["~/code/beta"] },
    ]);
    const calls: Call[] = [];
    const api = fakeApi(
      [
        existingRule({ id: 7, path_prefix: "/Users/a/code/alpha", project: "alpha" }), // unchanged
        existingRule({ id: 8, path_prefix: "/Users/a/code/alpha-old", project: "beta" }), // known slug, wrong target: update
        existingRule({ id: 9, path_prefix: "/Users/a/code/beta", project: "someone-elses", enabled: true }), // foreign: left alone
        existingRule({ id: 10, path_prefix: "/elsewhere", project: "other" }), // not ours, untouched
      ],
      calls,
    );
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath], api);
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out);
    expect(j.applied).toBe(false);
    expect(j.overlaps).toEqual([]);
    expect(j.updates).toEqual([{ id: 8, prefix: "/Users/a/code/alpha-old", from_project: "beta", project: "alpha" }]);
    expect(j.creates).toEqual([]);
    expect(j.foreign).toEqual([{ prefix: "/Users/a/code/beta", project: "beta", existing_project: "someone-elses" }]);
    expect(j.unchanged).toBe(1);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(calls[0]!.path).toBe("/api/v1/data/project-rules?machine=m1");
  });

  test("dry run lists a create for a missing rule", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["~/code/alpha"] }]);
    const calls: Call[] = [];
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath], fakeApi([], calls));
    expect(JSON.parse(r.out).creates).toEqual([{ prefix: "/Users/a/code/alpha", project: "alpha" }]);
    expect(calls).toHaveLength(1);
  });

  test("--apply creates and updates through the settings API and never deletes", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["~/code/alpha", "~/code/alpha-old"] }]);
    const calls: Call[] = [];
    const api = fakeApi([existingRule({ id: 8, path_prefix: "/Users/a/code/alpha-old", project: "alpha", enabled: false }), existingRule({ id: 3, path_prefix: "/gone", project: "alpha" })], calls);
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath, "--apply"], api);
    expect(r.code).toBe(0);
    const writes = calls.filter((c) => c.method !== "GET");
    expect(writes).toEqual([
      { method: "POST", path: "/api/v1/settings/worktree-mappings", body: { machine: "m1", path_prefix: "/Users/a/code/alpha", layout: "explicit", project: "alpha", enabled: true } },
      { method: "PUT", path: "/api/v1/settings/worktree-mappings/8", body: { path_prefix: "/Users/a/code/alpha-old", layout: "explicit", project: "alpha", enabled: true } },
    ]);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(JSON.parse(r.out).applied).toBe(true);
  });

  test("--apply with an overlap exits 1 and writes nothing", async () => {
    writeProjects([
      { slug: "alpha", work_paths: ["/a/b"] },
      { slug: "beta", work_paths: ["/a/b/c"] },
    ]);
    const calls: Call[] = [];
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath, "--apply"], fakeApi([], calls));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/overlap/);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  test("an overlap alone does not fail a dry run; it is reported", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["/a/b"] }, { slug: "beta", work_paths: ["/a/b/c"] }]);
    const r = await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath], fakeApi([], []));
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).overlaps).toEqual([{ outer: "/a/b", inner: "/a/b/c" }]);
  });

  test("unknown machine, missing projects file and malformed projects fail with exit 1", async () => {
    writeProjects([{ slug: "alpha", work_paths: ["/a"] }]);
    expect((await run(["--machine", "nope", "--projects", projectsPath, "--profile", profilePath], fakeApi([], []))).code).toBe(1);
    expect((await run(["--machine", "m1", "--projects", join(dir, "none.json"), "--profile", profilePath], fakeApi([], []))).code).toBe(1);
    writeProjects({ slug: "alpha" });
    expect((await run(["--machine", "m1", "--projects", projectsPath, "--profile", profilePath], fakeApi([], []))).code).toBe(1);
    expect((await run(["--projects", projectsPath], fakeApi([], []))).code).toBe(2);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ApiHttpError,
  checkEgress,
  enrich,
  EXPORT_ARGS,
  ExportError,
  parseExport,
  readSessions,
  scanMilestoneIds,
  type SessionRow,
} from "../sessions/source.ts";

const FX = join(import.meta.dir, "fixtures");
const exportText = readFileSync(join(FX, "export-v6.ndjson"), "utf8");
const apiFile = (name: string) => JSON.parse(readFileSync(join(FX, "api", name), "utf8"));

/** Fake loopback API serving the fixture files; query strings ignored. */
function fakeApi(settings = "settings.json") {
  const calls: string[] = [];
  return {
    calls,
    async get(path: string): Promise<unknown> {
      calls.push(path);
      const p = path.split("?")[0]!;
      if (p === "/api/v1/version") return { version: "0.30.0" };
      if (p === "/api/v1/settings") return apiFile(settings);
      if (p === "/api/v1/recent-edits") return { files: [], has_more: false };
      let m = p.match(/^\/api\/v1\/sessions\/([^/]+)\/tool-calls$/);
      if (m) return apiFile(`tool-calls-${m[1]}.json`);
      m = p.match(/^\/api\/v1\/sessions\/([^/]+)\/messages$/);
      if (m) return apiFile(`messages-${m[1]}.json`);
      m = p.match(/^\/api\/v1\/sessions\/([^/]+)$/);
      if (m) return apiFile(`session-${m[1]}.json`);
      throw new Error("unexpected " + path);
    },
  };
}

describe("parseExport", () => {
  const rows = parseExport(exportText);

  test("maps real v6 fields exactly", () => {
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      id: "alpha-1",
      agent: "claude",
      project: "alpha",
      machine: "",
      git_branch: "main",
      started_at: "2026-07-03T10:00:00Z",
      ended_at: "2026-07-03T10:30:00Z",
      last_activity_at: "2026-07-03T10:30:00Z",
      parent_session_id: null,
      is_automated: false,
      message_count: 4,
      cost_microdollars: 4760,
      input_tokens: 1200,
      output_tokens: 240,
      title: null,
    });
    expect(rows[2]).toMatchObject({ parent_session_id: "alpha-1", is_automated: true, ended_at: null, git_branch: "feat/x" });
  });

  test("whitelist: unknown fields never survive", () => {
    const json = JSON.stringify(rows);
    expect(json).not.toContain("first_message");
    expect(json).not.toContain("LEAK");
    expect(json).not.toContain("leak-cwd");
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(Object.keys(rows[0]!).sort());
  });

  test("missing cost is null, never 0", () => {
    expect(rows[1]!.cost_microdollars).toBeNull(); // has_cost false
    expect(rows[2]!.cost_microdollars).toBeNull(); // no model_usage
    expect(rows[2]!.input_tokens).toBeNull();
    expect(rows[1]!.input_tokens).toBe(300);
    expect(rows[1]!.git_branch).toBeNull(); // checkout state unknown
  });

  test("schema v7 is read, and a null model_usage gives null cost and tokens", () => {
    const lines = exportText.trim().split("\n");
    const row = JSON.parse(lines[1]!);
    row.model_usage = null;
    const v7 = [lines[0]!.replace('"schema_version": 6', '"schema_version": 7'), JSON.stringify(row)].join("\n");
    const [r] = parseExport(v7);
    expect(r!.id).toBe(row.id);
    expect(r!.cost_microdollars).toBeNull();
    expect(r!.input_tokens).toBeNull();
    expect(r!.output_tokens).toBeNull();
  });

  test("unsupported schema_version throws naming it", () => {
    const bad = exportText.replace('"schema_version": 6', '"schema_version": 99');
    expect(() => parseExport(bad)).toThrow(ExportError);
    expect(() => parseExport(bad)).toThrow(/99/);
  });

  test("bad JSON names the line", () => {
    const lines = exportText.trim().split("\n");
    lines[2] = "{not json";
    expect(() => parseExport(lines.join("\n"))).toThrow(/line 3/);
  });

  test("missing meta line is an error", () => {
    const lines = exportText.trim().split("\n").slice(1);
    expect(() => parseExport(lines.join("\n"))).toThrow(ExportError);
  });

  test("meta only gives zero rows", () => {
    expect(parseExport(exportText.trim().split("\n")[0]!)).toEqual([]);
  });
});

describe("scanMilestoneIds", () => {
  test("unique, sorted, case sensitive", () => {
    expect(scanMilestoneIds("did M-AD-09 and M-AD-09, then m-ad-10")).toEqual(["M-AD-09"]);
    expect(scanMilestoneIds("M-ZZ-02 then M-AD-10 and M-AD-09")).toEqual(["M-AD-09", "M-AD-10", "M-ZZ-02"]);
    expect(scanMilestoneIds("no ids; M-TOOLONG-1 and XM-AD-09x")).toEqual([]);
    // Matches the PROJECT.md parser: three-digit numbers count, five-letter prefixes do not.
    expect(scanMilestoneIds("moved M-LIFE-100 and M-ABCDE-01")).toEqual(["M-LIFE-100"]);
  });
});

describe("enrich", () => {
  test("fills cwd, machine, title, paths, milestones", async () => {
    const out = await enrich(parseExport(exportText), fakeApi());
    const a = out.find((r) => r.id === "alpha-1")!;
    expect(a.cwd).toBe("/Users/a/code/alpha");
    expect(a.machine).toBe("machine-a");
    expect(a.title).toBe("Alpha session");
    expect(a.touched_paths).toEqual([
      "/Users/a/code/alpha/README.md",
      "/Users/a/code/alpha/notes.md",
      "/Users/a/code/alpha/src",
      "/Users/a/code/alpha/src/main.ts",
    ]);
    expect(a.written_paths).toEqual(["/Users/a/code/alpha/notes.md", "/Users/a/code/alpha/src/main.ts"]);
    expect(a.touched_paths).toContain("/Users/a/code/alpha/README.md");
    expect(a.written_paths).not.toContain("/Users/a/code/alpha/README.md");
    expect(a.milestone_ids_seen).toEqual(["M-AD-09", "M-AD-10"]);
    const b = out.find((r) => r.id === "beta-1")!;
    expect(b.written_paths).toEqual(["C:/Users/w/beta/lib.py"]);
    expect(b.title).toBeNull();
    expect(b.milestone_ids_seen).toEqual([]);
    const g = out.find((r) => r.id === "gamma-1")!;
    expect(g.touched_paths).toEqual([]);
  });

  test("content-free: no message text, first message or tool input content in the result", async () => {
    const out = await enrich(parseExport(exportText), fakeApi());
    const json = JSON.stringify(out);
    for (const s of [
      "Please finish the work",
      "Done with",
      "Nothing about milestones",
      "LEAK",
      "echo",
      "shell command text",
      "old string",
      "written file content",
      "grep pattern",
      "first message",
    ]) {
      expect(json).not.toContain(s);
    }
    for (const r of out)
      expect(Object.keys(r).sort()).toEqual(
        [
          "agent", "cost_microdollars", "cwd", "ended_at", "git_branch", "id", "input_tokens", "is_automated",
          "last_activity_at", "machine", "message_count", "milestone_ids_seen", "output_tokens", "parent_session_id",
          "project", "receipts_seen", "started_at", "title", "touched_paths", "written_paths",
        ].sort(),
      );
  });

  /** tool_calls without input_json, as agentsview serves them under archive_content = "transcripts". */
  const noInputs = (feed: (offset: number) => unknown) => {
    const base = fakeApi();
    return {
      async get(path: string): Promise<unknown> {
        if (path.split("?")[0]!.endsWith("/tool-calls")) return { tool_calls: [{ category: "Edit", tool_name: "Edit" }] };
        const m = path.match(/^\/api\/v1\/recent-edits\?limit=200&offset=(\d+)$/);
        if (m) return feed(Number(m[1]));
        return base.get(path);
      },
    };
  };

  test("edited files come from the recent-edits feed when tool inputs are not stored, across pages", async () => {
    const pages: Record<number, unknown> = {
      0: { has_more: true, files: [{ file_path: "/Users/a/code/alpha/b.ts", edits: [{ session_id: "alpha-1", tool_name: "LEAK" }] }] },
      200: {
        has_more: false,
        files: [
          { file_path: "/Users/a/code/alpha/a.ts", edits: [{ session_id: "alpha-1" }, { session_id: "gamma-1" }] },
          { file_path: "/Users/a/code/alpha/t.ts", edits: [], edits_truncated: true, last_session_id: "gamma-1" },
          { file_path: "/Users/a/code/alpha/ignored.ts", edits: [], last_session_id: "alpha-1" },
        ],
      },
    };
    const out = await enrich(parseExport(exportText), noInputs((o) => pages[o]));
    const a = out.find((r) => r.id === "alpha-1")!;
    expect(a.written_paths).toEqual(["/Users/a/code/alpha/a.ts", "/Users/a/code/alpha/b.ts"]);
    expect(a.touched_paths).toEqual(a.written_paths);
    expect(out.find((r) => r.id === "gamma-1")!.written_paths).toEqual(["/Users/a/code/alpha/a.ts", "/Users/a/code/alpha/t.ts"]);
    expect(out.find((r) => r.id === "beta-1")!.written_paths).toEqual([]);
    expect(JSON.stringify(out)).not.toContain("LEAK");
  });

  test("an agentsview without the recent-edits feed changes nothing; other failures reject", async () => {
    const missing = noInputs(() => {
      throw new ApiHttpError("/api/v1/recent-edits", 404);
    });
    const out = await enrich(parseExport(exportText), missing);
    expect(out.every((r) => r.written_paths.length === 0)).toBe(true);
    const broken = noInputs(() => {
      throw new ApiHttpError("/api/v1/recent-edits", 500);
    });
    await expect(enrich(parseExport(exportText), broken)).rejects.toThrow(/recent-edits returned 500/);
  });

  test("pages messages and runs at most 4 requests at once", async () => {
    const calls: string[] = [];
    let live = 0;
    let peak = 0;
    const api = {
      async get(path: string): Promise<unknown> {
        live++;
        peak = Math.max(peak, live);
        calls.push(path);
        await new Promise((r) => setTimeout(r, 3));
        live--;
        const base = fakeApi();
        const m = path.match(/^\/api\/v1\/sessions\/([^/]+)\/messages\?limit=(\d+)&from=(\d+)$/);
        if (m && m[1] === "alpha-1") {
          const all = (apiFile("messages-alpha-1.json") as { messages: unknown[] }).messages;
          const from = Number(m[3]);
          const page = all.slice(from, from + Number(m[2]));
          return { messages: page, count: page.length, last_ordinal: from + page.length - 1 };
        }
        return base.get(path);
      },
    };
    const many = Array.from({ length: 10 }, () => parseExport(exportText)[0]!);
    const out = await enrich(many, api, { pageSize: 1 });
    expect(out[0]!.milestone_ids_seen).toEqual(["M-AD-09", "M-AD-10"]);
    expect(calls.filter((c) => c.includes("limit=1&from=1")).length).toBe(10);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(1);
  });
});

describe("checkEgress", () => {
  test("clean settings and no config: null", async () => {
    expect(checkEgress("")).toBeNull();
    expect(checkEgress('[terminal]\nmode = "auto"\n')).toBeNull();
  });

  test("a configured mirror is a reason", async () => {
    expect(checkEgress('[pg]\nurl = "postgres://u@h/db"\n')).toMatch(/PostgreSQL/);
    expect(checkEgress('[clickhouse]\nurl = "https://ch.example"\n')).toMatch(/ClickHouse/);
    expect(checkEgress('[duckdb]\nurl = "quack://x"\n')).toMatch(/DuckDB/);
    expect(checkEgress('[insights]\nendpoint = "https://llm.example"\n')).toMatch(/insights/);
  });

  test("empty values and comments do not count", async () => {
    expect(checkEgress('[pg]\nurl = ""\n# [clickhouse]\n[duckdb]\npath = ""\n')).toBeNull();
  });

  test("a remote embeddings server is egress; a loopback one is not", () => {
    expect(checkEgress('[vector.embeddings.servers.cloud]\nendpoint = "https://emb.example/v1"\n')).toMatch(/embeddings/);
    expect(checkEgress('[vector.embeddings.servers.local]\nendpoint = "http://127.0.0.1:11434/v1"\n')).toBeNull();
    expect(checkEgress('[vector.embeddings.servers.local]\nendpoint = "http://localhost:8081"\n')).toBeNull();
  });

  test("a publish credential alone is not egress", () => {
    expect(checkEgress('[github]\ntoken = "x"\n[terminal]\nmode = "auto"\n')).toBeNull();
  });
});

describe("readSessions", () => {
  const url = "http://127.0.0.1:1";
  const goodApi = () => fakeApi();
  const PIN = { configured: "0.30.0", pinFile: "/nonexistent/agentsview.pin.json" };

  test("no pin option: not tracked with the not-pinned reason, nothing fetched", async () => {
    const api = goodApi();
    const r = await readSessions({ bin: "x", url, exportText, api, configText: "" });
    expect(r).toMatchObject({ status: "not tracked", code: "version-not-pinned", reason: "agentsview version not pinned; run ApplyProfile doctor" });
    expect(api.calls).toEqual([]);
  });

  test("ok with injected export and api", async () => {
    const r = await readSessions({ bin: "x", url, exportText, api: goodApi(), configText: "", pin: PIN });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.rows).toHaveLength(3);
    expect(r.schema_version).toBe(6);
    expect(Date.parse(r.fetched_at)).not.toBeNaN();
  });

  test("input option is used instead of the binary", async () => {
    const r = await readSessions({ bin: "/nonexistent/agentsview", url, input: exportText, api: goodApi(), configText: "", pin: PIN });
    expect(r.status).toBe("ok");
  });

  test("the binary is asked for one-shot and automated sessions, but not child sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "life2-export-args-"));
    const argsFile = join(dir, "args");
    const bin = join(dir, "agentsview");
    writeFileSync(join(dir, "export.ndjson"), exportText);
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\ncat "${join(dir, "export.ndjson")}"\n`);
    chmodSync(bin, 0o755);
    try {
      const r = await readSessions({ bin, url, api: goodApi(), configText: "", pin: PIN });
      expect(r.status).toBe("ok");
      const args = readFileSync(argsFile, "utf8").trim().split("\n");
      expect(args).toEqual([...EXPORT_ARGS]);
      expect(args).toContain("--include-one-shot");
      expect(args).toContain("--include-automated");
      expect(args).not.toContain("--include-children");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing binary: not tracked with since", async () => {
    const r = await readSessions({ bin: "/nonexistent/agentsview-xyz", url, api: goodApi(), configText: "", pin: PIN });
    expect(r).toMatchObject({ status: "not tracked", code: "binary-missing" });
    if (r.status === "not tracked") expect(Date.parse(r.since)).not.toBeNaN();
  });

  test("unreachable url: not tracked (default fetch)", async () => {
    const r = await readSessions({ bin: "x", url: "http://127.0.0.1:1", exportText, configText: "", pin: PIN });
    expect(r).toMatchObject({ status: "not tracked", code: "api-unreachable" });
  });

  test("api failure: not tracked", async () => {
    const api = { get: async () => { throw new Error("ECONNREFUSED"); } };
    const r = await readSessions({ bin: "x", url, exportText, api, configText: "", pin: PIN });
    expect(r).toMatchObject({ status: "not tracked", code: "api-unreachable" });
  });

  test("non-2xx during enrich: not tracked, names path and status", async () => {
    const base = fakeApi();
    const api = {
      get: async (p: string) => {
        if (p.endsWith("/tool-calls")) throw new ApiHttpError("/api/v1/sessions/alpha-1/tool-calls", 404);
        return base.get(p);
      },
    };
    const r = await readSessions({ bin: "x", url, exportText, api, configText: "", pin: PIN });
    expect(r).toMatchObject({ status: "not tracked", code: "api-request-failed" });
    if (r.status === "not tracked") expect(r.reason).toBe("agentsview API request failed: /api/v1/sessions/alpha-1/tool-calls returned 404");
  });

  test("egress on: error, and no session detail was fetched", async () => {
    const api = fakeApi();
    const r = await readSessions({ bin: "x", url, exportText, api, configText: '[pg]\nurl = "postgres://u@h/db"\n', pin: PIN });
    expect(r).toMatchObject({ status: "error", code: "egress-enabled" });
    if (r.status === "error") expect(r.reason).toMatch(/PostgreSQL/);
    expect(api.calls.filter((c) => c.includes("/sessions/"))).toEqual([]);
  });

  test("zero rows: not tracked with the fixed reason", async () => {
    const meta = exportText.trim().split("\n")[0]!;
    const r = await readSessions({ bin: "x", url, exportText: meta, api: goodApi(), configText: "", pin: PIN });
    expect(r).toMatchObject({ status: "not tracked", code: "no-rows", reason: "agentsview export returned no sessions" });
  });

  test("bad export schema: error", async () => {
    const r = await readSessions({ bin: "x", url, exportText: exportText.replace('"schema_version": 6', '"schema_version": 99'), api: goodApi(), configText: "", pin: PIN });
    expect(r).toMatchObject({ status: "error", code: "bad-export" });
    if (r.status === "error") expect(r.reason).toMatch(/99/);
  });
});

test("a failing export binary is export-failed", async () => {
  const bin = join(mkdtempSync(join(tmpdir(), "av-bin-")), "agentsview");
  writeFileSync(bin, "#!/bin/sh\necho 'cannot open /Users/a/.agentsview/db' >&2\nexit 3\n");
  chmodSync(bin, 0o755);
  const r = await readSessions({ bin, url: "http://127.0.0.1:1", configText: "", pin: { configured: "0.30.0", pinFile: "/nonexistent" } });
  expect(r).toMatchObject({ status: "not tracked", code: "export-failed" });
  rmSync(dirname(bin), { recursive: true, force: true });
});

describe("agentsview version pin", () => {
  const url = "http://127.0.0.1:1";
  const withVersion = (version: unknown) => {
    const base = fakeApi();
    return {
      calls: base.calls,
      async get(p: string): Promise<unknown> {
        if (p === "/api/v1/version") {
          base.calls.push(p);
          return { version, commit: "abc" };
        }
        return base.get(p);
      },
    };
  };
  let dir: string;
  const pinFile = () => join(dir, "agentsview.pin.json");
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "pin-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("a configured version that matches the running one reads sessions", async () => {
    const api = withVersion("0.30.0");
    const r = await readSessions({ bin: "x", url, exportText, api, configText: "", pin: { configured: "0.30.0", pinFile: pinFile() } });
    expect(r.status).toBe("ok");
    expect(api.calls).toContain("/api/v1/version");
  });

  test("a mismatch is an error naming both versions, and no session detail is fetched", async () => {
    const api = withVersion("0.31.2");
    const r = await readSessions({ bin: "x", url, exportText, api, configText: "", pin: { configured: "0.30.0", pinFile: pinFile() } });
    expect(r.status).toBe("error");
    expect(r).toMatchObject({ code: "version-mismatch", versions: { pinned: "0.30.0", running: "0.31.2" } });
    if (r.status === "error") {
      expect(r.reason).toContain("0.30.0");
      expect(r.reason).toContain("0.31.2");
    }
    expect(api.calls.filter((c) => c.includes("/sessions/"))).toEqual([]);
  });

  test("detect reads the pin file ApplyProfile wrote", async () => {
    writeFileSync(pinFile(), JSON.stringify({ version: "0.31.2", detected_at: "2026-01-02T03:04:05.000Z", url: "http://127.0.0.1:8080" }));
    const ok = await readSessions({ bin: "x", url, exportText, api: withVersion("0.31.2"), configText: "", pin: { configured: "detect", pinFile: pinFile() } });
    expect(ok.status).toBe("ok");
    const bad = await readSessions({ bin: "x", url, exportText, api: withVersion("0.30.0"), configText: "", pin: { configured: "detect", pinFile: pinFile() } });
    expect(bad.status).toBe("error");
    if (bad.status === "error") expect(bad.reason).toMatch(/0\.31\.2.*0\.30\.0|0\.30\.0.*0\.31\.2/);
  });

  test("detect without a pin file is not tracked, with the fixed reason, and calls nothing", async () => {
    const api = withVersion("0.30.0");
    const r = await readSessions({ bin: "x", url, exportText, api, configText: "", pin: { configured: "detect", pinFile: pinFile() } });
    expect(r).toMatchObject({ status: "not tracked", reason: "agentsview version not pinned; run ApplyProfile doctor" });
    if (r.status === "not tracked") expect(Date.parse(r.since)).not.toBeNaN();
    expect(api.calls).toEqual([]);
  });

  test("an unreadable pin file counts as not pinned; the version endpoint without a version is not tracked", async () => {
    writeFileSync(pinFile(), "{nope");
    const r = await readSessions({ bin: "x", url, exportText, api: withVersion("0.30.0"), configText: "", pin: { configured: "detect", pinFile: pinFile() } });
    expect(r.status).toBe("not tracked");
    const r2 = await readSessions({ bin: "x", url, exportText, api: withVersion(undefined), configText: "", pin: { configured: "0.30.0", pinFile: pinFile() } });
    expect(r2).toMatchObject({ status: "not tracked", code: "version-unknown" });
  });
});

test("SessionRow type is exported", () => {
  const r: SessionRow | null = null;
  expect(r).toBeNull();
});

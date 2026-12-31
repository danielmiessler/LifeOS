import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleRequest } from "./velocity";

// deeds.json `since` is whatever the deeds config holds, shorthand included (the default is "90d").
const dir = mkdtempSync(join(tmpdir(), "velocity-since-"));
const before = process.env.VELOCITY_STATE_DIR;

const write = (since: string) => writeFileSync(join(dir, "deeds.json"), JSON.stringify({
  generated: "2026-01-20T00:00:00Z", since, owner: "example",
  repos: [{ repo: "sample", target: "github.com/example/sample", ok: true, commits: 2, judged: 2, cached: 0, notJudged: 0,
    totals: { cap: 2, fix: 0, tend: 0 }, caps: [],
    weeks: [{ week: "2025-11-03", cap: 1, fix: 0, tend: 0 }, { week: "2026-01-12", cap: 1, fix: 0, tend: 0 }] }],
}));

const get = async () => (await handleRequest(new Request("http://x/api/velocity/deeds?range=all"), "/api/velocity/deeds"))!.json();

beforeAll(() => { process.env.VELOCITY_STATE_DIR = dir; });
afterAll(() => {
  if (before === undefined) delete process.env.VELOCITY_STATE_DIR; else process.env.VELOCITY_STATE_DIR = before;
  rmSync(dir, { recursive: true, force: true });
});

describe("/api/velocity/deeds?range=all", () => {
  for (const since of ["90d", "1y", "all", "2 months ago"]) {
    test(`starts at the first counted week when since is ${since}`, async () => {
      write(since);
      const body = await get();
      expect(body.range.from).toBe("2025-11-03");
      expect(body.totals.cap).toBe(2);
    });
  }
  test("keeps a dated since as the start", async () => {
    write("2025-10-01");
    expect((await get()).range.from).toBe("2025-10-01");
  });
});

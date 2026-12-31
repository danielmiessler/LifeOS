import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forward } from "./Emit";
import { outbox } from "./Tick";

const event = (n: number) => JSON.stringify({ id: `e${n}`, source: "test", ts: "2026-01-01T00:00:00.000Z", kind: "infra", severity: "info", title: `t${n}`, summary: "s", ref: null, url: null, privacy_class: "personal", dedup_key: `k${n}` });
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

/** A power loss during an append can leave NUL bytes in front of the next row, or half a row. */
test("a damaged outbox line costs at most that line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vigil-damaged-")), prior = process.env.VIGIL_STATE_DIR, path = join(dir, "outbox.jsonl");
  process.env.VIGIL_STATE_DIR = dir;
  try {
    const good = [0, 1, 2, 3].map(event), all = ["e0", "e1", "e2", "e3"];
    for (let at = 0; at < good.length; at++) {
      const write = (bad: string) => writeFileSync(path, good.map((l, i) => (i === at ? bad : l)).join("\n") + "\n");
      write("\0".repeat(285) + good[at]);
      expect(ids(outbox())).toEqual(all);
      for (const bad of ["\0".repeat(285), good[at].slice(0, -2), "not json"]) {
        write(bad);
        expect(ids(outbox())).toEqual(all.filter((_, i) => i !== at));
        expect((await forward()).remaining).toBe(good.length - 1);
      }
    }
    // The tick parses only appended bytes on later calls; damage in that tail is tolerated too.
    writeFileSync(path, good.join("\n") + "\n");
    expect(ids(outbox())).toEqual(all);
    appendFileSync(path, "\0".repeat(9) + event(4) + "\n");
    expect(ids(outbox())).toEqual([...all, "e4"]);
  } finally {
    if (prior === undefined) delete process.env.VIGIL_STATE_DIR; else process.env.VIGIL_STATE_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  }
});

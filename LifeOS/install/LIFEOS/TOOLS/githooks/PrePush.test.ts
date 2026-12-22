import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./PrePush";

const dir = mkdtempSync(join(tmpdir(), "prepush-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const list = (name: string, body: string) => { const p = join(dir, name); writeFileSync(p, body); return p; };
const good = list("good.json", JSON.stringify({ private_remotes: ["backup-box:backups/a.git"] }));
const push = (url: string, path: string) => main(["r", url], path);

describe("pre-push allowlist", () => {
  test("allows an exact listed non-GitHub remote", () => expect(push("backup-box:backups/a.git", good)).toBe(0));
  test("refuses anything that is not the exact address", () => {
    for (const url of ["backup-box:backups/b.git", "backup-box:backups/a.git/", "evil:backups/a.git", "BACKUP-BOX:backups/a.git", "https://gitlab.com/x/y.git", ""])
      expect(push(url, good)).toBe(1);
  });
  test("a missing, broken or wrongly shaped list allows nothing", () => {
    for (const path of [join(dir, "none.json"), list("bad.json", "{"), list("str.json", JSON.stringify({ private_remotes: "backup-box:backups/a.git" })), list("null.json", "null")])
      expect(push("backup-box:backups/a.git", path)).toBe(1);
  });
});

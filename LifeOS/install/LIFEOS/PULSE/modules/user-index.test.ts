import { test, expect } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// LifeOsSchema.md § 4: "Users may define their own category values. Pulse auto-groups by category string;
// adding `category: travel` creates a new section."
test("a USER file with its own category gets its own section instead of stopping the index", () => {
  const root = mkdtempSync(join(tmpdir(), "user-index-test-"))
  try {
    const lifeos = join(root, "LIFEOS")
    mkdirSync(join(lifeos, "USER"), { recursive: true })
    writeFileSync(join(lifeos, "USER", "TRAVEL.md"), "---\ncategory: travel\nkind: reference\n---\n# Trips\n")
    writeFileSync(join(lifeos, "USER", "BOOKS.md"), "---\ncategory: taste\nkind: collection\n---\n# Books\n")

    const p = Bun.spawnSync(["bun", join(import.meta.dir, "user-index.ts")], {
      env: { PATH: process.env.PATH ?? "", HOME: root, LIFEOS_DIR: lifeos },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(p.stderr.toString()).not.toContain("TypeError")

    const indexPath = join(lifeos, "PULSE", "state", "user-index.json")
    expect(existsSync(indexPath)).toBe(true)
    const index = JSON.parse(readFileSync(indexPath, "utf-8"))
    expect(index.by_category.travel.map((f: { path: string }) => f.path)).toEqual(["TRAVEL.md"])
    expect(index.by_category.taste.map((f: { path: string }) => f.path)).toEqual(["BOOKS.md"])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

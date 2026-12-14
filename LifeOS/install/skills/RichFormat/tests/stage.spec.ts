import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findEntry } from "./stage.ts"

describe("findEntry", () => {
  test("a release install's own plugin.json is the manifest", () => {
    const dir = mkdtempSync(join(tmpdir(), "rf-stage-spec-"))
    mkdirSync(join(dir, ".claude-plugin"))
    writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "rich-format", userConfig: { enabled: { default: true } } }))
    expect(findEntry(dir).name).toBe("rich-format")
  })
  test("a folder with no manifest and no marketplace entry still fails clearly", () => {
    const dir = mkdtempSync(join(tmpdir(), "rf-stage-spec-"))
    expect(() => findEntry(dir)).toThrow("no marketplace entry found")
  })
})

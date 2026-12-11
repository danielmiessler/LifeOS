// A copy of this mod's folder with its manifest in it, for the engine's own checks.
//
// The mod's manifest is its entry in the marketplace file above this folder (`strict: false`),
// so the folder holds no `.claude-plugin/plugin.json`. Run in place, `claude plugin validate`
// exits 1 on the missing manifest, and `claude plugin test` finds no `userConfig` default to
// fill in, so the mod stays off and drawing tests see an empty display. Stage the entry as the manifest.
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const MOD_DIR = realpathSync(resolve(import.meta.dir, '..'))
const STAGE_PREFIX = 'rich-format-engine-'

type Entry = { source?: unknown; strict?: unknown; [k: string]: unknown }

/** The marketplace entry whose source is this folder, from the nearest marketplace file above it. */
function findEntry(): Entry {
  for (let dir = dirname(MOD_DIR); ; dir = dirname(dir)) {
    const file = join(dir, '.claude-plugin', 'marketplace.json')
    if (existsSync(file)) {
      const plugins = (JSON.parse(readFileSync(file, 'utf8')) as { plugins?: Entry[] }).plugins ?? []
      const hit = plugins.find(p => {
        if (typeof p.source !== 'string') return false
        const at = resolve(dir, p.source)
        return existsSync(at) && realpathSync(at) === MOD_DIR
      })
      if (hit) return hit
    }
    if (dirname(dir) === dir) throw new Error(`no marketplace entry found for ${MOD_DIR}`)
  }
}

/** Stages the copy and returns its folder; pass it to `unstage` when done. */
export function stageMod(): string {
  const { source: _source, strict: _strict, ...manifest } = findEntry()
  const stage = mkdtempSync(join(tmpdir(), STAGE_PREFIX))
  cpSync(MOD_DIR, stage, { recursive: true })
  mkdirSync(join(stage, '.claude-plugin'), { recursive: true })
  writeFileSync(join(stage, '.claude-plugin', 'plugin.json'), JSON.stringify(manifest, null, 2))
  return stage
}

/** Removes a folder `stageMod` made, and nothing else. */
export function unstage(stage: string): void {
  const real = realpathSync(stage)
  const root = realpathSync(tmpdir())
  if (dirname(real) !== root || !real.slice(root.length + 1).startsWith(STAGE_PREFIX)) {
    throw new Error(`refusing to remove ${stage}: not a staged copy`)
  }
  rmSync(real, { recursive: true, force: true })
}

/**
 * Can the dashboard actually be served? (Pulse ISA ISC-2.1)
 *
 * A process answering /healthz proves nothing about the page: v10.0.215.1 installs passed their health check
 * while the module that serves the dashboard had failed to load, or while index.html named chunks the export
 * did not hold. This is the one owner of that question, so every consumer of /healthz (the installer's verify,
 * PulseHealth, manage.sh) gets the same answer:
 *  - "missing":    no index.html in the export directory
 *  - "unservable": index.html exists, but the module that serves it never loaded, or a /_next/ asset it names
 *                  is absent from the export
 *  - "ok":         all of the above hold
 *  - "off":        the dashboard is switched off in PULSE.toml ([observability] enabled = false), which is a choice, not a fault
 * The asset scan is memoized per index.html mtime and size, because /healthz is polled.
 */
import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

export interface DashboardHealth {
  status: "ok" | "off" | "missing" | "unservable"
  indexPath: string
  reason?: string
  missingAssets?: string[]
}

let memo: { key: string; missing: string[] } | null = null

/** The /_next/ files index.html references, as paths relative to the export root. */
export function referencedAssets(html: string): string[] {
  const out = new Set<string>()
  for (const m of html.matchAll(/(?:src|href)="\/(_next\/[^"?#]+)/g)) out.add(m[1])
  return [...out]
}

export function dashboardHealthAt(dir: string, servingModuleLoaded: boolean, switchedOff = false): DashboardHealth {
  const indexPath = join(dir, "index.html")
  if (switchedOff) return { status: "off", indexPath, reason: "dashboard switched off in PULSE.toml" }
  if (!existsSync(indexPath)) return { status: "missing", indexPath, reason: "dashboard build missing" }
  if (!servingModuleLoaded) {
    return { status: "unservable", indexPath, reason: "the Observability module that serves the dashboard did not load (see the startup log)" }
  }
  const st = statSync(indexPath)
  const key = `${indexPath}:${st.mtimeMs}:${st.size}`
  if (memo?.key !== key) {
    const missing = referencedAssets(readFileSync(indexPath, "utf8")).filter((a) => !existsSync(join(dir, a)))
    memo = { key, missing }
  }
  if (memo.missing.length > 0) {
    return { status: "unservable", indexPath, reason: `${memo.missing.length} file(s) index.html needs are missing from the export`, missingAssets: memo.missing.slice(0, 10) }
  }
  return { status: "ok", indexPath }
}

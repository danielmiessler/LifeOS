import { NextResponse } from "next/server"
import fs from "fs"
import path from "path"
import { TELOS_DIR } from "@/lib/telos-data"
import { confinedPath, crossOriginRefusal } from "@/lib/write-guard"

export const dynamic = 'force-dynamic'

// The only names discovery lists (lib/telos-data.ts): a top-level `<name>.md` or a
// `data/<name>.csv`, never a dotfile. Anything else is not a TELOS file this route serves.
const LISTED_NAME = /^(?:[^./\\][^/\\]*\.md|data\/[^./\\][^/\\]*\.csv)$/

const invalid = () => NextResponse.json({ error: "Invalid filename" }, { status: 400 })

export async function GET(request: Request) {
  try {
    // This route returns personal TELOS content. It answers the dashboard's own page and
    // clients on this machine only, by the same rule the write routes use: the Host must be
    // a loopback name (a LAN address or a DNS-rebinding hostname is refused) and a browser
    // request must be same-origin. TELOS_DASHBOARD_ALLOWED_HOSTS extends the host list.
    const refusal = crossOriginRefusal(request.headers)
    if (refusal) {
      return NextResponse.json({ error: `Read refused: ${refusal}` }, { status: 403 })
    }

    const { searchParams } = new URL(request.url)
    const filename = searchParams.get('filename')

    if (!filename) {
      return NextResponse.json(
        { error: "Filename parameter is required" },
        { status: 400 }
      )
    }
    if (!LISTED_NAME.test(filename)) return invalid()

    // Resolve inside the real TELOS directory with symlinks dereferenced, so a link planted
    // in TELOS (or a symlinked data/) can never carry the read to a file outside it.
    if (!fs.existsSync(TELOS_DIR)) {
      return NextResponse.json({ error: `File ${filename} not found` }, { status: 404 })
    }
    let target: string
    try {
      target = confinedPath(TELOS_DIR, filename)
    } catch {
      return invalid()
    }
    if (!fs.existsSync(target)) {
      return NextResponse.json({ error: `File ${filename} not found` }, { status: 404 })
    }
    const realTarget = fs.realpathSync(target)
    const realBase = fs.realpathSync(TELOS_DIR)
    if (!realTarget.startsWith(realBase + path.sep)) return invalid()
    if (!fs.statSync(realTarget).isFile()) {
      return NextResponse.json({ error: `File ${filename} not found` }, { status: 404 })
    }

    const type = filename.endsWith('.csv') ? 'csv' : 'markdown'
    const base = path.basename(filename)
    return NextResponse.json({
      content: fs.readFileSync(realTarget, 'utf-8'),
      type,
      name: type === 'csv' ? base.replace('.csv', '') : base.replace('.md', ''),
      filename,
    })
  } catch (error) {
    console.error("Error fetching file:", error)
    return NextResponse.json(
      { error: "Failed to fetch file" },
      { status: 500 }
    )
  }
}

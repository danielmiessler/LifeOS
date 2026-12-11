import { NextResponse } from "next/server"
import { getTelosFileCount, getTelosFileList } from "@/lib/telos-data"
import { crossOriginRefusal } from "@/lib/write-guard"

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    // Personal TELOS reaches the caller here, so the same loopback and same-origin rule as the file routes applies.
    const refusal = crossOriginRefusal(request.headers)
    if (refusal) {
      return NextResponse.json({ error: `Listing refused: ${refusal}` }, { status: 403 })
    }
    const count = getTelosFileCount()
    const files = getTelosFileList()

    return NextResponse.json({
      count,
      files,
    })
  } catch (error) {
    console.error("Error getting file count:", error)
    return NextResponse.json(
      { error: "Failed to get file count" },
      { status: 500 }
    )
  }
}

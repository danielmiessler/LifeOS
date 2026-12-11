import { NextResponse } from "next/server"
import { getTelosContext } from "@/lib/telos-data"
import { crossOriginRefusal } from "@/lib/write-guard"
import { inferenceCommand, configRoot, runChild } from "@/lib/inference"

export async function POST(request: Request) {
  try {
    // Personal TELOS reaches the caller here, so the same loopback and same-origin rule as the file routes applies.
    const refusal = crossOriginRefusal(request.headers)
    if (refusal) {
      return NextResponse.json({ error: `Chat refused: ${refusal}` }, { status: 403 })
    }
    const { message } = await request.json()

    if (!message) {
      return NextResponse.json(
        { error: "Message is required" },
        { status: 400 }
      )
    }

    // Load all TELOS context
    const telosContext = getTelosContext()

    const systemPrompt = `You are a helpful AI assistant with access to the user's complete Personal TELOS (Life Operating System).

${telosContext}

When answering questions:
- Reference specific information from the TELOS files above
- Be conversational and helpful
- If asked about goals, projects, beliefs, wisdom, etc., use the exact information from the relevant sections
- If information isn't in the TELOS data, say so clearly
- Keep responses concise but informative`

    // Use Inference tool instead of direct API
    const { cmd, args } = inferenceCommand(configRoot(), systemPrompt, message)
    const inferenceResult = await runChild(cmd, args)

    if (!inferenceResult.success) {
      console.error("Inference Error:", inferenceResult.error)
      throw new Error(`Inference failed: ${inferenceResult.error}`)
    }

    const assistantMessage = inferenceResult.output

    if (!assistantMessage) {
      throw new Error("No response from inference")
    }

    return NextResponse.json({ response: assistantMessage })
  } catch (error) {
    console.error("Error in chat API:", error)
    return NextResponse.json(
      { error: "Failed to process request" },
      { status: 500 }
    )
  }
}

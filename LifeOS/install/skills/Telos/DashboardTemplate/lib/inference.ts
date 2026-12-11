import { spawn } from 'child_process'
import os from 'os'
import path from 'path'

/** The model call's own deadline, passed to Inference.ts; the process is killed a little after it if the child stalls. */
export const INFERENCE_TIMEOUT_MS = 90_000
const KILL_GRACE_MS = 15_000

/** Config root honors CLAUDE_CONFIG_DIR (isolated installs), as telos-data.ts does. */
export function configRoot(env: Record<string, string | undefined> = process.env, home: string = os.homedir()): string {
  return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')
}

export function inferenceCommand(root: string, systemPrompt: string, message: string): { cmd: string; args: string[] } {
  // medium (Sonnet): cross-section synthesis over the user's full TELOS; low/haiku goes shallow (task-intelligence review P3)
  return {
    cmd: 'bun',
    args: ['run', path.join(root, 'LIFEOS', 'TOOLS', 'Inference.ts'), '--level', 'medium', '--timeout', String(INFERENCE_TIMEOUT_MS), systemPrompt, message],
  }
}

export interface RunResult { success: boolean; output?: string; error?: string }

/** Runs one child to the end. A child that outlives `killAfterMs` is killed and reported as a failure, never left hanging. */
export function runChild(cmd: string, args: string[], killAfterMs: number = INFERENCE_TIMEOUT_MS + KILL_GRACE_MS): Promise<RunResult> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const settle = (r: RunResult) => { if (settled) return; settled = true; clearTimeout(timer); resolve(r) }
    const timer = setTimeout(() => { proc.kill('SIGKILL'); settle({ success: false, error: `Inference timed out after ${killAfterMs} ms` }) }, killAfterMs)

    proc.stdout.on('data', (data) => { stdout += data.toString() })
    proc.stderr.on('data', (data) => { stderr += data.toString() })
    proc.on('close', (code) => {
      if (code !== 0) settle({ success: false, error: stderr || `Process exited with code ${code}` })
      else settle({ success: true, output: stdout.trim() })
    })
    proc.on('error', (err) => settle({ success: false, error: err.message }))
  })
}

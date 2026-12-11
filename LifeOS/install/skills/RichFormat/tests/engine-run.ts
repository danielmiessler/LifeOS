// Runs the engine's own checks against this mod as it is installed: `bun tests/engine-run.ts`
// runs the engine tests (`claude plugin test`), `bun tests/engine-run.ts validate` the manifest
// and hooks check (`claude plugin validate --json`). Both run on the staged copy (tests/stage.ts),
// because neither works in place. Exit code: the check's.
import { stageMod, unstage } from './stage'

const mode = process.argv[2] ?? 'test'
if (mode !== 'test' && mode !== 'validate') {
  console.error('usage: bun tests/engine-run.ts [test|validate]')
  process.exit(2)
}
const argv = mode === 'test' ? ['claude', 'plugin', 'test', '.'] : ['claude', 'plugin', 'validate', '--json', '.']

const stage = stageMod()
let code = 1
try {
  const run = Bun.spawnSync(argv, { cwd: stage, stdout: 'inherit', stderr: 'inherit' })
  code = run.exitCode ?? 1
} finally {
  unstage(stage)
}
process.exit(code)

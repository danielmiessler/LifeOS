import fs from 'fs'
import path from 'path'
import os from 'os'
import { confinedPath } from './write-guard'

export interface TelosFile {
  name: string
  filename: string
  content: string
  type: 'markdown' | 'csv'
}

// Config root honors CLAUDE_CONFIG_DIR (isolated installs); LIFEOS_USER_DIR relocates the user data tree.
// This template also runs after being copied out of the install. Mirror Paths.claudeDirFor here.
export function configRoot(env: Record<string, string | undefined> = process.env, home: string = os.homedir()): string {
  const expand = (p: string) => p.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home)
  const root = env.CLAUDE_PLUGIN_ROOT || env.CLAUDE_CONFIG_DIR
  if (root) return expand(root)
  return env.LIFEOS_SKILLS_DIR ? path.dirname(expand(env.LIFEOS_SKILLS_DIR)) : path.join(home, '.claude')
}
const CONFIG_ROOT = configRoot()
// The one TELOS location: discovery, save and upload all use it.
export const TELOS_DIR = path.join(process.env.LIFEOS_USER_DIR || path.join(CONFIG_ROOT, 'LIFEOS/USER'), 'TELOS')

export function getAllTelosData(): TelosFile[] {
  const files: TelosFile[] = []

  try {
    // Scan for all .md files in TELOS directory
    if (fs.existsSync(TELOS_DIR)) {
      const dirFiles = fs.readdirSync(TELOS_DIR)

      for (const filename of dirFiles) {
        if (filename.endsWith('.md') && !filename.startsWith('.')) {
          try {
            const filePath = fs.realpathSync(confinedPath(TELOS_DIR, filename))
            const stats = fs.statSync(filePath)

            if (stats.isFile()) {
              const content = fs.readFileSync(filePath, 'utf-8')
              files.push({
                name: filename.replace('.md', ''),
                filename,
                content,
                type: 'markdown',
              })
            }
          } catch (error) {
            console.error(`Error reading ${filename}:`, error)
          }
        }
      }

      // Also scan for CSV files in data subdirectory
      let dataDir: string | undefined
      try { dataDir = confinedPath(TELOS_DIR, 'data') } catch { /* Outside TELOS. */ }
      if (dataDir && fs.statSync(dataDir, { throwIfNoEntry: false })?.isDirectory()) {
        const csvFiles = fs.readdirSync(dataDir)

        for (const filename of csvFiles) {
          if (filename.endsWith('.csv') && !filename.startsWith('.')) {
            try {
              const filePath = fs.realpathSync(confinedPath(TELOS_DIR, path.join('data', filename)))
              const stats = fs.statSync(filePath)

              if (stats.isFile()) {
                const content = fs.readFileSync(filePath, 'utf-8')
                files.push({
                  name: filename.replace('.csv', ''),
                  filename: `data/${filename}`,
                  content,
                  type: 'csv',
                })
              }
            } catch (error) {
              console.error(`Error reading ${filename}:`, error)
            }
          }
        }
      }
    }
  } catch (error) {
    console.error('Error scanning TELOS directory:', error)
  }

  // Sort files: put core TELOS files first, then alphabetically
  const coreFiles = ['TELOS', 'MISSION', 'BELIEFS', 'WISDOM', 'GOALS', 'PROJECTS']
  files.sort((a, b) => {
    const aIsCore = coreFiles.includes(a.name)
    const bIsCore = coreFiles.includes(b.name)

    if (aIsCore && !bIsCore) return -1
    if (!aIsCore && bIsCore) return 1
    if (aIsCore && bIsCore) {
      return coreFiles.indexOf(a.name) - coreFiles.indexOf(b.name)
    }
    return a.name.localeCompare(b.name)
  })

  return files
}

export function getTelosContext(): string {
  const files = getAllTelosData()

  let context = "# Personal TELOS (Life Operating System)\n\n"
  context += "You have access to the complete TELOS context. Use this information to answer questions about life, goals, beliefs, projects, and wisdom.\n\n"

  for (const file of files) {
    context += `\n## ${file.name}\n\n`
    context += file.content
    context += '\n\n---\n\n'
  }

  return context
}

export function getTelosFileList(): string[] {
  const files = getAllTelosData()
  return files.map(f => f.filename)
}

export function getTelosFileCount(): number {
  const files = getAllTelosData()
  return files.length
}

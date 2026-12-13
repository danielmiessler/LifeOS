/**
 * LifeOS Pulse - Wiki Module
 *
 * Backend API for the Documentation, Knowledge, Skills, Hooks, and
 * Workflows views in Pulse.
 *
 * Route prefixes handled:
 *   GET /api/wiki
 *   GET /api/wiki/doc/:slug
 *   GET /api/wiki/knowledge/:domain/:slug
 *   GET /api/wiki/search?q=query
 *   GET /api/wiki/backlinks/:slug
 *   GET /api/wiki/graph
 *   GET /api/wiki/skills
 *   GET /api/wiki/skills/:name
 *   PUT /api/wiki/skills/:name
 *   GET /api/wiki/hooks
 *   GET /api/wiki/hooks/:name
 *   GET /api/wiki/workers         (configured:false with a reason when the Workers folder was never set up)
 *   GET /api/wiki/workers/:name
 */

import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "path"
import {
  Dirent,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  watch,
  writeFileSync,
  type Stats,
} from "fs"
import MiniSearch from "minisearch"
import { homedir } from "node:os";
import { invariant } from "../../TOOLS/Invariant.ts"
import { claudeDirFor } from "../../TOOLS/Paths.ts"
import { disabledSkills } from "../../TOOLS/SkillOverrides.ts"
import { isLoopbackPeer } from "../lib/host-guard.ts"
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts"
import { isObservedRequest } from "../lib/observer-project.ts"
import { isPublicDoc, isPublicHookCommand, isPublicHookFile, isPublicSkillDir, publicSkillDescription, rowsEntry, withRowsWithheld } from "../lib/observer-public.ts"

// Path Construction

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir()
// The install root (CLAUDE_PLUGIN_ROOT, CLAUDE_CONFIG_DIR or LIFEOS_SKILLS_DIR), $HOME/.claude on a default install (public PR #3156, @photomohsen).
// Resolved against the HOME read above, not os.homedir(), which Bun fixes at process start.
const CLAUDE_DIR = claudeDirFor(process.env, HOME)
const LIFEOS_DIR = join(CLAUDE_DIR, "LIFEOS")
const DOCUMENTATION_DIR = join(LIFEOS_DIR, "DOCUMENTATION")
const KNOWLEDGE_DIR = join(LIFEOS_DIR, "MEMORY", "KNOWLEDGE")
const ALGORITHM_DIR = join(LIFEOS_DIR, "ALGORITHM")
const SKILLS_DIR = join(CLAUDE_DIR, "skills")
const HOOKS_DIR = join(CLAUDE_DIR, "hooks")
const SETTINGS_PATH = join(CLAUDE_DIR, "settings.json")
const WORKERS_DIR = join(LIFEOS_DIR, "USER", "CUSTOMIZATIONS", "WORKFLOWS", "Workers")

const SYSTEM_PROMPT_PATH = join(LIFEOS_DIR, "CONSTITUTION.md")
const KNOWLEDGE_DOMAINS = ["People", "Companies", "Ideas", "Blogs", "Books", "Research"] as const
type KnowledgeDomain = (typeof KNOWLEDGE_DOMAINS)[number]

// Memory silos beyond KNOWLEDGE/ — indexed as first-class, searchable object
// types (the wiki is the whole memory system, not just the knowledge archive). FAILURES/ raw context dumps and REFLECTIONS jsonl
// stay out — their distilled essence already lands in the learning files.
const WORK_DIR = join(LIFEOS_DIR, "MEMORY", "WORK")
const LEARNING_DIR = join(LIFEOS_DIR, "MEMORY", "LEARNING")
const LEARNING_SUBDIRS = ["SYSTEM", "ALGORITHM", "SYNTHESIS"] as const
const WISDOM_DIR = join(LIFEOS_DIR, "MEMORY", "WISDOM")
const WISDOM_SUBDIRS = ["FRAMES", "PRINCIPLES", "META"] as const
const RESEARCH_DIR = join(LIFEOS_DIR, "MEMORY", "RESEARCH")

// Types

interface WikiPage {
  slug: string
  title: string
  category: string
  tags: string[]
  quality: number | null
  qualityInferred: boolean
  rating?: number
  lastModified: string
  wordCount: number
  wikilinks: string[]
  filePath: string
  group?: string
  related?: string[]
  author?: string
  source?: string
  sourceUrl?: string
  postDate?: string
}

interface TreeNode {
  label: string
  slug?: string
  category?: string
  children?: TreeNode[]
  count?: number
}

interface BacklinkEntry {
  slug: string
  title: string
  category: string
}

interface IndexOptions {
  category: string
  slug?: string
  group?: string
}

// State

const pageIndex: Map<string, WikiPage> = new Map()
const backlinkIndex: Map<string, BacklinkEntry[]> = new Map()
let searchIndex: MiniSearch<SearchDocument> | null = null
let moduleStartedAt: string | null = null
let lastIndexedAt: string | null = null

const naturalCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
})

// Filesystem Helpers

function isMarkdownFile(name: string): boolean {
  return name.endsWith(".md") && !name.startsWith(".")
}

function stripMarkdownExtension(filename: string): string {
  return filename.replace(/\.md$/i, "")
}

function pathParts(pathValue: string): string[] {
  return pathValue.split(/[\\/]+/).filter(Boolean)
}

// GHSA-5f2j-98hm-rrcg: resolve URL segments and symlinks before serving files.
function containedPath(baseDir: string, ...segments: string[]): string | null {
  function realPathWithMissingTail(path: string): string {
    let current = path
    const tail: string[] = []
    while (true) {
      try {
        return resolve(realpathSync(current), ...tail)
      } catch {
        const parent = dirname(current)
        if (parent === current) return current
        tail.unshift(basename(current))
        current = parent
      }
    }
  }

  function inside(base: string, target: string): boolean {
    const rel = relative(base, target)
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }

  const decoded: string[] = []
  for (const segment of segments) {
    if (!segment || segment.includes("\0")) return null
    let value = segment
    try {
      while (value.includes("%")) {
        const next = decodeURIComponent(value)
        if (next === value) break
        value = next
      }
    } catch {
      return null
    }
    if (!value || value.includes("\0") || isAbsolute(value)) return null
    decoded.push(value)
  }

  const base = resolve(baseDir)
  const target = resolve(base, ...decoded)
  if (!inside(base, target)) return null
  if (!inside(realPathWithMissingTail(base), realPathWithMissingTail(target))) return null
  return target
}

function walkMarkdown(dir: string): string[] {
  const files: string[] = []
  if (!existsSync(dir)) return files

  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return files
  }

  for (const entry of entries) {
    // Underscore prefix = metadata/queue/scope-private by LifeOS convention
    // (KNOWLEDGE/_archive, WISDOM/FRAMES/_hypotheses) — never indexed.
    if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue
    const entryPath = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...walkMarkdown(entryPath))
    } else if (entry.isFile() && isMarkdownFile(entry.name)) {
      files.push(entryPath)
    }
  }

  return files.sort((a, b) => naturalCollator.compare(a, b))
}

function systemDocMetadata(filePath: string): { slug: string; group: string } | null {
  if (filePath === SYSTEM_PROMPT_PATH) {
    return { slug: "CONSTITUTION", group: "Overview" }
  }

  if (filePath.startsWith(DOCUMENTATION_DIR)) {
    const rel = relative(DOCUMENTATION_DIR, filePath)
    if (rel.startsWith("..")) return null

    const relParts = pathParts(rel)
    const filename = relParts[relParts.length - 1]
    const bareSlug = stripMarkdownExtension(filename)

    if (relParts.length === 1) {
      return { slug: bareSlug, group: "Overview" }
    }

    const group = relParts[relParts.length - 2]
    return { slug: `${group}__${bareSlug}`, group }
  }

  if (filePath.startsWith(ALGORITHM_DIR)) {
    const filename = basename(filePath)
    return {
      slug: `Algorithm__${stripMarkdownExtension(filename)}`,
      group: "Algorithm",
    }
  }

  return null
}

// Frontmatter Parser

function parseFrontmatter(
  content: string
): Record<string, string | string[] | number> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return {}

  const result: Record<string, string | string[] | number> = {}
  const lines = match[1].split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const idx = line.indexOf(":")
    if (idx === -1) continue

    const key = line.substring(0, idx).trim()
    let value = line.substring(idx + 1).trim()
    if (line.startsWith(" ") || line.startsWith("\t") || !key) continue

    if (value.startsWith("[") && value.endsWith("]")) {
      result[key] = value
        .slice(1, -1)
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean)
      continue
    }

    // Block sequence: key:\n  - slug: foo\n    type: bar
    if (value === "" && i + 1 < lines.length && /^\s+-\s/.test(lines[i + 1])) {
      const arr: string[] = []
      let j = i + 1
      while (j < lines.length && /^\s+/.test(lines[j])) {
        const m = lines[j].match(/^\s+-\s+slug:\s*(.+)$/)
        if (m) arr.push(m[1].trim().replace(/^["']|["']$/g, ""))
        j++
      }
      if (arr.length > 0) {
        result[key] = arr
        i = j - 1
        continue
      }
    }

    if (key === "quality") {
      const num = parseInt(value, 10)
      if (!Number.isNaN(num)) {
        result[key] = num
        continue
      }
    }

    value = value.replace(/^["']|["']$/g, "")
    result[key] = value
  }

  return result
}

// Content Extraction

function stripFrontmatter(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
}

function extractTitle(
  content: string,
  fm: Record<string, unknown>,
  filename: string,
  category: string
): string {
  if (fm.title) return String(fm.title)
  if (category === "isa" && typeof fm.task === "string" && fm.task.trim()) return fm.task.trim()
  const headingMatch = content.match(/^#\s+(.+)$/m)
  if (headingMatch) return headingMatch[1].trim()
  return stripMarkdownExtension(filename)
}

function normalizeWikilink(raw: string): string {
  const [target] = raw.split("|")
  const [slug] = target.split("#")
  return slug.trim()
}

function extractWikilinks(content: string): string[] {
  const matches = content.matchAll(/\[\[([^\]]+)\]\]/g)
  const links: string[] = []

  for (const match of matches) {
    const slug = normalizeWikilink(match[1])
    if (slug) links.push(slug)
  }

  return [...new Set(links)]
}

function countWords(content: string): number {
  const body = stripFrontmatter(content)
  return body.split(/\s+/).filter(Boolean).length
}

/** The reader's own stated rating: a `rating` key, else the first `<word>_rating` key. Whole numbers only; undefined when none. */
export function ratingFromFrontmatter(fm: Record<string, unknown>): number | undefined {
  for (const key of ["rating", ...Object.keys(fm).filter((k) => /^[a-z]+_rating$/.test(k))]) {
    const n = parseInt(String(fm[key] ?? ""), 10)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

function stringArrayFromFrontmatter(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : []
}

// Index a Single File

interface IndexedFile {
  page: WikiPage
  // Search text from the same read that built the page, so a file is read once
  // per index pass. Held only until the pass hands it to MiniSearch.
  searchContent: string
}

function searchContentOf(raw: string): string {
  return stripFrontmatter(raw).slice(0, 5000)
}

function readSearchContent(filePath: string): string {
  try {
    return searchContentOf(readFileSync(filePath, "utf-8"))
  } catch {
    return ""
  }
}

function indexFile(filePath: string, options: IndexOptions, mtime: Date): IndexedFile | null {
  try {
    const raw = readFileSync(filePath, "utf-8")
    const fm = parseFrontmatter(raw)
    const filename = basename(filePath)
    const slug = options.slug ?? stripMarkdownExtension(filename)

    const page: WikiPage = {
      slug,
      title: extractTitle(raw, fm, filename, options.category),
      category: options.category,
      tags: stringArrayFromFrontmatter(fm.tags),
      quality: typeof fm.quality === "number" ? fm.quality : null,
      qualityInferred: fm.quality_inferred === true || fm.quality_inferred === "true",
      rating: ratingFromFrontmatter(fm),
      lastModified: mtime.toISOString(),
      wordCount: countWords(raw),
      wikilinks: extractWikilinks(raw),
      filePath,
      group: options.group,
      related: stringArrayFromFrontmatter(fm.related),
      author: typeof fm.source_author === "string" ? fm.source_author : (typeof fm.author === "string" ? fm.author : undefined),
      source: typeof fm.source_name === "string" ? fm.source_name : (typeof fm.source === "string" ? fm.source : undefined),
      sourceUrl: typeof fm.source_url === "string" ? fm.source_url : undefined,
      postDate: typeof fm.source_date === "string" ? fm.source_date : (typeof fm.post_date === "string" ? fm.post_date : undefined),
    }
    return { page, searchContent: searchContentOf(raw) }
  } catch {
    return null
  }
}

// Index Manifest
//
// Every file the wiki covers, in the order a full build visits it. The order
// is load-bearing: when two files map to one slug the later file wins, and the
// page map keeps each slug at its first sighting, which fixes backlink, graph
// and equal-recency order. Listing needs readdir only; no file is opened.

interface IndexEntry {
  filePath: string
  options: IndexOptions
}

function relSlug(baseDir: string, filePath: string): string {
  return stripMarkdownExtension(relative(baseDir, filePath)).replace(/[\\/]+/g, "--")
}

function listSystemDocEntries(entries: IndexEntry[]): void {
  const add = (filePath: string): void => {
    const metadata = systemDocMetadata(filePath)
    if (!metadata) return
    entries.push({
      filePath,
      options: { category: "system-doc", slug: metadata.slug, group: metadata.group },
    })
  }

  add(SYSTEM_PROMPT_PATH)

  for (const filePath of walkMarkdown(DOCUMENTATION_DIR)) add(filePath)

  if (!existsSync(ALGORITHM_DIR)) return

  try {
    const algorithmFiles = readdirSync(ALGORITHM_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isMarkdownFile(entry.name))
      .map((entry) => join(ALGORITHM_DIR, entry.name))
      .sort((a, b) => naturalCollator.compare(a, b))

    for (const filePath of algorithmFiles) add(filePath)
  } catch {
    // Algorithm docs are optional when LifeOS is partially installed.
  }
}

function listKnowledgeEntries(entries: IndexEntry[]): void {
  const domainToCategory: Record<KnowledgeDomain, string> = {
    People: "person",
    Companies: "company",
    Ideas: "idea",
    Blogs: "blog",
    Books: "book",
    Research: "research",
  }

  for (const domain of KNOWLEDGE_DOMAINS) {
    const domainDir = join(KNOWLEDGE_DIR, domain)
    if (!existsSync(domainDir)) continue

    try {
      const files = readdirSync(domainDir, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isFile() && entry.name.endsWith(".md") && !entry.name.startsWith("_")
        )
        .map((entry) => join(domainDir, entry.name))
        .sort((a, b) => naturalCollator.compare(a, b))

      for (const filePath of files) {
        entries.push({ filePath, options: { category: domainToCategory[domain] } })
      }
    } catch {
      // Skip unreadable knowledge domains.
    }
  }
}

// Memory silos beyond KNOWLEDGE/: WORK ISAs, LEARNING lessons, WISDOM, RESEARCH.
function listMemorySiloEntries(entries: IndexEntry[]): void {
  if (existsSync(WORK_DIR)) {
    try {
      for (const entry of readdirSync(WORK_DIR, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("_")) continue
        entries.push({
          filePath: join(WORK_DIR, entry.name, "ISA.md"),
          options: { category: "isa", slug: entry.name },
        })
      }
    } catch {
      // Skip an unreadable WORK directory.
    }
  }

  for (const sub of LEARNING_SUBDIRS) {
    const dir = join(LEARNING_DIR, sub)
    for (const filePath of walkMarkdown(dir)) {
      entries.push({
        filePath,
        options: {
          category: "lesson",
          slug: `${sub}--${relSlug(dir, filePath)}`,
          group: sub.charAt(0) + sub.slice(1).toLowerCase(),
        },
      })
    }
  }

  for (const sub of WISDOM_SUBDIRS) {
    const dir = join(WISDOM_DIR, sub)
    for (const filePath of walkMarkdown(dir)) {
      entries.push({
        filePath,
        options: {
          category: "wisdom",
          slug: `${sub}--${relSlug(dir, filePath)}`,
          group: sub.charAt(0) + sub.slice(1).toLowerCase(),
        },
      })
    }
  }

  for (const filePath of walkMarkdown(RESEARCH_DIR)) {
    entries.push({
      filePath,
      options: { category: "research", slug: relSlug(RESEARCH_DIR, filePath) },
    })
  }
}

function listIndexEntries(): IndexEntry[] {
  const entries: IndexEntry[] = []
  listSystemDocEntries(entries)
  listKnowledgeEntries(entries)
  listMemorySiloEntries(entries)
  return entries
}

// Index Scan
//
// One pass over the manifest. Each file is stat'ed; a file whose mtime and size
// match the cache reuses its cached page object, anything else is read and
// re-indexed. Reused pages keep their object identity, which is how the
// incremental path tells which search documents changed.

interface CachedFile {
  page: WikiPage
  mtimeMs: number
  ctimeMs: number
  ino: number
  size: number
}

// Keyed by file path. A path's index options are derived from the path alone,
// so a matching stat means the cached page is still the page. mtime and size
// alone are not enough: cp -p, rsync -t, touch -r and restores keep the mtime,
// and a same-length rewrite keeps the size. ctime
// cannot be set from user space and a replaced file gets a new inode.
let fileCache: Map<string, CachedFile> = new Map()
let lastScanStartedAtMs = 0

interface IndexScan {
  pages: Map<string, WikiPage>
  freshContent: Map<string, string>
  cache: Map<string, CachedFile>
  filesListed: number
  filesRead: number
}

type ScanAcc = { pages: Map<string, WikiPage>; freshContent: Map<string, string>; cache: Map<string, CachedFile>; filesRead: number }
const newScanAcc = (): ScanAcc => ({ pages: new Map(), freshContent: new Map(), cache: new Map(), filesRead: 0 })

/** One manifest entry into the scan: the step both the blocking and the yielding passes share. */
function scanEntry({ filePath, options }: IndexEntry, reuseCache: boolean, acc: ScanAcc): void {
  let stat: Stats | undefined
  try {
    stat = statSync(filePath, { throwIfNoEntry: false })
  } catch {
    return // Unreadable path (permissions): absent, as in a full build.
  }
  if (!stat) return

  const cached = reuseCache ? fileCache.get(filePath) : undefined
  let page: WikiPage
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.ctimeMs === stat.ctimeMs && cached.ino === stat.ino && cached.size === stat.size) {
    page = cached.page
  } else {
    const indexed = indexFile(filePath, options, stat.mtime)
    acc.filesRead++
    if (!indexed) return
    page = indexed.page
    acc.freshContent.set(filePath, indexed.searchContent)
  }

  acc.cache.set(filePath, { page, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, ino: stat.ino, size: stat.size })
  acc.pages.set(page.slug, page)
}

function scanIndex(reuseCache: boolean): IndexScan {
  const entries = listIndexEntries()
  const acc = newScanAcc()
  for (const entry of entries) scanEntry(entry, reuseCache, acc)
  return { pages: acc.pages, freshContent: acc.freshContent, cache: acc.cache, filesListed: entries.length, filesRead: acc.filesRead }
}

/** Gives the event loop a turn, so requests are served between batches of a long build (Pulse ISA ISC-716). */
const yieldTurn = () => new Promise<void>((r) => setTimeout(r, 0))
const BUILD_BATCH = 200

// Same slugs, same order, same page objects.
function samePages(a: Map<string, WikiPage>, b: Map<string, WikiPage>): boolean {
  if (a.size !== b.size) return false
  const bEntries = b.entries()
  for (const [slug, page] of a) {
    const next = bEntries.next()
    if (next.done || next.value[0] !== slug || next.value[1] !== page) return false
  }
  return true
}

function commitScan(scan: IndexScan, startedAtMs: number, pagesChanged: boolean): void {
  if (pagesChanged) {
    pageIndex.clear()
    for (const [slug, page] of scan.pages) pageIndex.set(slug, page)
    rebuildBacklinks()
  }
  invariant(searchIndex !== null, "wiki search index missing after an index pass")
  invariant(
    searchIndex.documentCount === pageIndex.size,
    `wiki search index holds ${searchIndex.documentCount} documents for ${pageIndex.size} pages`
  )
  fileCache = scan.cache
  lastScanStartedAtMs = startedAtMs
  lastIndexedAt = new Date().toISOString()
}

// Full Index Build (boot and /api/wiki/reindex)

/**
 * The full build at boot, in batches that yield to the event loop: a large archive takes many seconds alone and over a minute
 * on a loaded machine, and run synchronously that kept Pulse's port closed the whole time (ISC-716). Same result as
 * buildFullIndex: the scan step is shared, and the search index is the same MiniSearch built by addAllAsync.
 */
async function buildFullIndexAsync(): Promise<IndexScan> {
  const startedAtMs = Date.now()
  const entries = listIndexEntries()
  await yieldTurn()
  const acc = newScanAcc()
  for (let i = 0; i < entries.length; i++) {
    scanEntry(entries[i]!, false, acc)
    if (i % BUILD_BATCH === BUILD_BATCH - 1) await yieldTurn()
  }
  const scan: IndexScan = { pages: acc.pages, freshContent: acc.freshContent, cache: acc.cache, filesListed: entries.length, filesRead: acc.filesRead }
  const docs: SearchDocument[] = []
  for (const page of scan.pages.values()) {
    const content = scan.freshContent.get(page.filePath)
    invariant(content !== undefined, `full wiki build has no search text for ${page.filePath}`)
    docs.push(searchDocument(page, content))
  }
  const index = createSearchIndex()
  await index.addAllAsync(docs, { chunkSize: BUILD_BATCH })
  searchIndex = index
  commitScan(scan, startedAtMs, true)
  return scan
}

let building: Promise<void> | null = null

function buildFullIndex(): IndexScan {
  const startedAtMs = Date.now()
  const scan = scanIndex(false)
  const docs: SearchDocument[] = []
  for (const page of scan.pages.values()) {
    const content = scan.freshContent.get(page.filePath)
    invariant(content !== undefined, `full wiki build has no search text for ${page.filePath}`)
    docs.push(searchDocument(page, content))
  }
  const index = createSearchIndex()
  index.addAll(docs)
  searchIndex = index
  commitScan(scan, startedAtMs, true)
  return scan
}

// Incremental Reconcile (file watcher and safety tick)
//
// A full build rereads every page and holds a second MiniSearch index alongside the live one.
// Rebuilding after each write increases peak memory, and the allocator can keep that memory mapped.
// Reconcile checks every file's metadata, reads only changed files, and patches the live index
// in place. The result matches a full build page for page.

export interface ReconcileResult {
  filesListed: number
  filesRead: number
  added: number
  replaced: number
  removed: number
  ms: number
  // Settles when the search index has dropped every posting left by a replaced
  // or removed page. Until then a term's document frequency still counts the
  // stale postings, so scores drift slightly from a full build's.
  searchCompaction: Promise<void>
}

// MiniSearch's replace and discard hide the old document at once but leave its
// postings in place; the vacuum walks the term index in small batches between
// event-loop turns, so search scoring returns to exactly a full build's.
function compactSearchIndex(index: MiniSearch<SearchDocument>): Promise<void> {
  if (index.dirtCount === 0) return Promise.resolve()
  return index.vacuum({ batchSize: 1000, batchWait: 10 }).catch((err: unknown) => {
    console.warn(`[wiki] search index vacuum failed (results stay correct, scores drift until the next full build): ${String(err)}`)
  })
}

export function reconcileIndex(): ReconcileResult {
  const startedAtMs = Date.now()
  if (!searchIndex) {
    const scan = buildFullIndex()
    return {
      filesListed: scan.filesListed,
      filesRead: scan.filesRead,
      added: pageIndex.size,
      replaced: 0,
      removed: 0,
      ms: Date.now() - startedAtMs,
      searchCompaction: Promise.resolve(),
    }
  }

  const scan = scanIndex(true)
  const index = searchIndex

  const gone: string[] = []
  for (const slug of pageIndex.keys()) {
    if (!scan.pages.has(slug)) gone.push(slug)
  }
  if (gone.length > 0) index.discardAll(gone)

  let added = 0
  let replaced = 0
  for (const [slug, page] of scan.pages) {
    const previous = pageIndex.get(slug)
    if (previous === page) continue
    // A slug can change hands to a file that was not re-read this pass (the
    // file that used to win a slug collision was deleted); read it here.
    const content = scan.freshContent.get(page.filePath) ?? readSearchContent(page.filePath)
    const doc = searchDocument(page, content)
    if (previous) {
      index.replace(doc)
      replaced++
    } else {
      index.add(doc)
      added++
    }
  }

  commitScan(scan, startedAtMs, !samePages(pageIndex, scan.pages))

  return {
    filesListed: scan.filesListed,
    filesRead: scan.filesRead,
    added,
    replaced,
    removed: gone.length,
    ms: Date.now() - startedAtMs,
    searchCompaction: compactSearchIndex(index),
  }
}

// Backlink Computation

function rebuildBacklinks(): void {
  backlinkIndex.clear()

  for (const page of pageIndex.values()) {
    for (const targetSlug of page.wikilinks) {
      if (!backlinkIndex.has(targetSlug)) {
        backlinkIndex.set(targetSlug, [])
      }

      backlinkIndex.get(targetSlug)!.push({
        slug: page.slug,
        title: page.title,
        category: page.category,
      })
    }
  }
}

// Search Index

interface SearchDocument {
  id: string
  title: string
  content: string
  tagsText: string
  category: string
  slug: string
  author?: string
  source?: string
  sourceUrl?: string
  postDate?: string
}

function createSearchIndex(): MiniSearch<SearchDocument> {
  return new MiniSearch<SearchDocument>({
    fields: ["title", "content", "tagsText", "author"],
    storeFields: ["title", "category", "slug", "author", "source", "sourceUrl", "postDate"],
    searchOptions: {
      boost: { title: 3, tagsText: 2 },
      fuzzy: 0.2,
      prefix: true,
    },
  })
}

function searchDocument(page: WikiPage, content: string): SearchDocument {
  return {
    id: page.slug,
    title: page.title,
    content,
    tagsText: page.tags.join(" "),
    category: page.category,
    slug: page.slug,
    author: page.author,
    source: page.source,
    sourceUrl: page.sourceUrl,
    postDate: page.postDate,
  }
}

// File Watcher

let watchers: ReturnType<typeof watch>[] = []
let reindexTimer: ReturnType<typeof setTimeout> | null = null

function startWatchers(): void {
  stopWatchers()

  // Watch only what buildPages actually reads. Watching all of LIFEOS_DIR was
  // both too broad and pointless: MEMORY/ is the busiest subtree in an install
  // (constant .jsonl appends) and the one place non-regular files appear —
  // sockets and FIFOs a recursive walk cannot open — while skills/ and hooks/
  // live outside LIFEOS/ and were never covered anyway. The system prompt is a
  // direct child of LIFEOS_DIR, so it gets a NON-recursive watch: it stays live
  // without the walk descending into MEMORY/. public PR #1683
  const watchPaths: Array<{ path: string; recursive: boolean }> = [
    { path: DOCUMENTATION_DIR, recursive: true },
    { path: KNOWLEDGE_DIR, recursive: true },
    { path: ALGORITHM_DIR, recursive: true },
    { path: LIFEOS_DIR, recursive: false },
  ]

  for (const { path: watchPath, recursive } of watchPaths) {
    if (!existsSync(watchPath)) continue

    try {
      const watcher = watch(watchPath, { recursive }, (_event, filename) => {
        if (!filename) return
        const filenameText = String(filename)
        if (filenameText.endsWith(".md")) scheduleReindex()
      })

      // A recursive watch that meets a broken symlink or ELOOP under the tree
      // emits an ASYNC 'error' event the surrounding try/catch cannot reach —
      // unhandled, it crashes all of Pulse at boot (public issues #1186 and
      // #1568).
      watcher.on("error", (err) => {
        console.warn(`[wiki] watch error on ${watchPath} (continuing, best-effort): ${String(err)}`)
      })

      watchers.push(watcher)
    } catch {
      // File watching is best-effort; manual refresh still rebuilds on restart.
    }
  }
}

function stopWatchers(): void {
  for (const watcher of watchers) {
    try {
      watcher.close()
    } catch {
      // Ignore close failures.
    }
  }

  watchers = []
}

let safetyTimer: ReturnType<typeof setInterval> | null = null
const SAFETY_INTERVAL_MS = 60_000

// Safety net for the recursive fs.watch above, which silently misses events on
// macOS and leaves a freshly written KNOWLEDGE note absent from the in-memory
// index until a full restart. This cheap tick reconciles ONLY when a KNOWLEDGE
// .md file is newer than the start of the last index pass, so a missed watcher
// event self-heals within a minute at near-zero idle cost.
function knowledgeMaxMtimeMs(): number {
  let max = 0
  for (const domain of KNOWLEDGE_DOMAINS) {
    const dir = join(KNOWLEDGE_DIR, domain)
    if (!existsSync(dir)) continue
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue
        try {
          max = Math.max(max, statSync(join(dir, entry.name)).mtimeMs)
        } catch {
          // Skip unreadable entry.
        }
      }
    } catch {
      // Skip unreadable domain.
    }
  }
  return max
}

// Timer entry point. A throw from a timer callback would end the Pulse process, and a
// patch that failed halfway leaves the search index ahead of pageIndex, so every later
// pass would throw too. On any failure, log it loudly and rebuild both indexes from
// scratch, which restores a consistent state.
function reconcileFromTimer(): void {
  try {
    reconcileIndex()
  } catch (err) {
    console.error(`[wiki] incremental reconcile failed, running a full rebuild: ${String(err)}`)
    try {
      buildFullIndex()
    } catch (fullErr) {
      console.error(`[wiki] full rebuild after a failed reconcile also failed: ${String(fullErr)}`)
    }
  }
}

function startSafetyRebuild(): void {
  stopSafetyRebuild()
  safetyTimer = setInterval(() => {
    if (knowledgeMaxMtimeMs() > lastScanStartedAtMs) reconcileFromTimer()
  }, SAFETY_INTERVAL_MS)
}

function stopSafetyRebuild(): void {
  if (safetyTimer) {
    clearInterval(safetyTimer)
    safetyTimer = null
  }
}

// The changed path is not trusted to be the only change (macOS drops watch
// events), so the debounced pass reconciles every indexed file by mtime.
// Continuous writes would keep resetting a plain debounce and postpone the pass forever,
// so a burst waits at most RECONCILE_MAX_WAIT_MS after its first event.
const RECONCILE_MAX_WAIT_MS = 5000
let firstPendingEventAt = 0

function scheduleReindex(): void {
  const now = Date.now()
  if (reindexTimer) {
    if (now - firstPendingEventAt >= RECONCILE_MAX_WAIT_MS) return // let the pending pass fire
    clearTimeout(reindexTimer)
  } else {
    firstPendingEventAt = now
  }
  const delay = Math.min(500, Math.max(0, firstPendingEventAt + RECONCILE_MAX_WAIT_MS - now))
  reindexTimer = setTimeout(() => {
    reindexTimer = null
    reconcileFromTimer()
  }, delay)
}

// Tree Builder

function treeLeaf(page: WikiPage): TreeNode {
  return {
    label: page.title,
    slug: page.slug,
    category: page.category,
  }
}

function sortedPages(pages: WikiPage[]): WikiPage[] {
  return [...pages].sort((a, b) => {
    const titleCompare = naturalCollator.compare(a.title, b.title)
    if (titleCompare !== 0) return titleCompare
    return naturalCollator.compare(a.slug, b.slug)
  })
}

function sortedGroupNames(groups: Record<string, WikiPage[]>): string[] {
  return Object.keys(groups).sort((a, b) => {
    if (a === "Overview") return -1
    if (b === "Overview") return 1
    return naturalCollator.compare(a, b)
  })
}

/**
 * The pages a request may see: every page, or under observer mode only the documentation that ships (ISC-1466), so no
 * knowledge or memory note reaches a projected answer through the tree, recent changes, stats, graph, search or a doc.
 */
function visiblePages(observed: boolean): WikiPage[] {
  const pages = [...pageIndex.values()]
  return observed ? pages.filter(isPublicDoc) : pages
}

function buildTree(observed = false): TreeNode[] {
  const tree: TreeNode[] = []

  const systemDocs = [...pageIndex.values()].filter(
    (page) => page.category === "system-doc" && (!observed || isPublicDoc(page))
  )

  const systemNode: TreeNode = {
    label: "Documentation",
    children: [],
    count: systemDocs.length,
  }

  const groups: Record<string, WikiPage[]> = {}
  for (const page of systemDocs) {
    const group = page.group ?? "Other"
    if (!groups[group]) groups[group] = []
    groups[group].push(page)
  }

  for (const groupName of sortedGroupNames(groups)) {
    const pages = groups[groupName]
    systemNode.children!.push({
      label: groupName,
      count: pages.length,
      children: sortedPages(pages).map(treeLeaf),
    })
  }

  tree.push(systemNode)
  if (observed) return tree

  // recency: true sections (work + learning) sort newest-first — recency is
  // the natural browse order for time-stamped memory, not the alphabet.
  const domainMap: Array<{ category: string; label: string; recency?: boolean }> = [
    { category: "person", label: "People" },
    { category: "company", label: "Companies" },
    { category: "idea", label: "Ideas" },
    { category: "blog", label: "Blogs" },
    { category: "book", label: "Books" },
    { category: "research", label: "Research", recency: true },
    { category: "isa", label: "ISAs", recency: true },
    { category: "lesson", label: "Lessons", recency: true },
    { category: "wisdom", label: "Wisdom" },
  ]

  for (const { category, label, recency } of domainMap) {
    const pages = [...pageIndex.values()].filter((page) => page.category === category)
    const ordered = recency
      ? [...pages].sort(
          (a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime()
        )
      : sortedPages(pages)
    tree.push({
      label,
      count: pages.length,
      children: ordered.map(treeLeaf),
    })
  }

  return tree
}

// Recent Changes

/** True when the page a slug names is one an observed request may see. */
function publicSlug(slug: string): boolean {
  const page = pageIndex.get(slug)
  return page !== undefined && isPublicDoc(page)
}

/** A page as an observed request sees it: its links narrowed to pages it may see, so no note is named by a link. */
function observedPage(page: WikiPage): WikiPage {
  return { ...page, wikilinks: page.wikilinks.filter(publicSlug), related: (page.related ?? []).filter(publicSlug) }
}

function getRecentChanges(limit = 20, observed = false): WikiPage[] {
  return visiblePages(observed)
    .map((page) => (observed ? observedPage(page) : page))
    .sort(
      (a, b) =>
        new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime()
    )
    .slice(0, limit)
}

// Stats

function getStats(observed = false): Record<string, number> {
  const pages = visiblePages(observed)
  return {
    totalPages: pages.length,
    totalSystem: pages.filter((page) => page.category === "system-doc").length,
    totalPeople: pages.filter((page) => page.category === "person").length,
    totalCompanies: pages.filter((page) => page.category === "company").length,
    totalIdeas: pages.filter((page) => page.category === "idea").length,
    totalBlogs: pages.filter((page) => page.category === "blog").length,
    totalBooks: pages.filter((page) => page.category === "book").length,
    totalResearch: pages.filter((page) => page.category === "research").length,
    totalIsas: pages.filter((page) => page.category === "isa").length,
    totalLessons: pages.filter((page) => page.category === "lesson").length,
    totalWisdom: pages.filter((page) => page.category === "wisdom").length,
  }
}

// Route Helpers

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

function notFound(message: string): Response {
  return jsonResponse({ error: message }, 404)
}

function readPageContent(page: WikiPage): string {
  try {
    return readFileSync(page.filePath, "utf-8")
  } catch {
    return ""
  }
}

// Wiki Routes

/** The categories the reader's own memory writes; everything else in the index is documentation that ships. */
export const MEMORY_CATEGORIES: ReadonlySet<string> = new Set(["person", "company", "idea", "blog", "book", "research", "isa", "lesson", "wisdom"])

export const MEMORY_UNSET = "Nothing is in memory yet. Notes about people, companies, ideas, research and lessons appear here as they are written."

/**
 * True when an index pass has finished and holds no note of the reader's own (Pulse ISA F67): memory was never set up.
 * Before the first pass ends nothing is known, so a booting Pulse never reads as never set up. Notes only accumulate,
 * so a quiet day never reads this way either. Pure over its arguments.
 */
export function memoryNeverSetUp(pages: Iterable<{ category: string }>, indexedAt: string | null): boolean {
  if (indexedAt === null) return false
  for (const p of pages) if (MEMORY_CATEGORIES.has(p.category)) return false
  return true
}

function handleIndex(observed = false): Response {
  // The index also carries the documentation that ships, which /docs and /system read, so a memory never set up is
  // filed as one part under `unavailable`, and only that part is drawn from the shipped sample.
  const unset = !observed && memoryNeverSetUp(pageIndex.values(), lastIndexedAt)
  const answer = {
    tree: buildTree(observed),
    recentChanges: getRecentChanges(20, observed),
    stats: getStats(observed),
    lastIndexedAt,
    ...(unset ? { unavailable: { memory: { reason: MEMORY_UNSET } } } : {}),
  }
  // Under observer mode the answer names that the public-release filter took pages out (ISC-1466), never which or how many.
  return jsonResponse(observed ? withRowsWithheld(answer, [rowsEntry("pages", pageIndex.size - visiblePages(true).length)]) : answer)
}

function handleDoc(slug: string, observed = false): Response {
  if (!containedPath(LIFEOS_DIR, slug)) return notFound(`Wiki page "${slug}" not found`)
  const page = pageIndex.get(slug)
  if (!page || (observed && !isPublicDoc(page))) {
    return notFound(`Wiki page "${slug}" not found`)
  }

  // Knowledge categories (person/company/idea/blog) get the full knowledge
  // shape — including related, tags, source — so MarkdownRenderer wikilinks
  // landing here render identically to the dedicated knowledge route.
  const knowledgeCategories = new Set([
    "person", "company", "idea", "blog", "book", "research", "isa", "lesson", "wisdom",
  ])
  if (knowledgeCategories.has(page.category)) {
    const related = (page.related ?? [])
      .map((relSlug) => {
        const target = pageIndex.get(relSlug)
        if (!target) return null
        return { slug: relSlug, title: target.title, category: target.category }
      })
      .filter((x): x is { slug: string; title: string; category: string } => x !== null)

    return jsonResponse({
      slug: page.slug,
      title: page.title,
      category: page.category,
      content: readPageContent(page),
      wordCount: page.wordCount,
      lastModified: page.lastModified,
      tags: page.tags,
      quality: page.quality,
      qualityInferred: page.qualityInferred,
      rating: page.rating,
      type: page.category,
      author: page.author,
      source: page.source,
      sourceUrl: page.sourceUrl,
      postDate: page.postDate,
      related,
      backlinks: backlinkIndex.get(slug) ?? [],
      wikilinks: page.wikilinks,
    })
  }

  return jsonResponse({
    slug: page.slug,
    title: page.title,
    category: page.category,
    content: readPageContent(page),
    wordCount: page.wordCount,
    lastModified: page.lastModified,
    group: page.group,
    ...docLinks(slug, page, observed),
  })
}

/** A doc's backlinks and wikilinks; under observer mode only public pages, and the collections that lost one are named. */
function docLinks(slug: string, page: WikiPage, observed: boolean): { backlinks: Array<{ slug: string }>; wikilinks: string[] } {
  const backlinks = backlinkIndex.get(slug) ?? []
  if (!observed) return { backlinks, wikilinks: page.wikilinks }
  const shownBack = backlinks.filter((b) => publicSlug(b.slug))
  const shownLinks = observedPage(page).wikilinks
  return withRowsWithheld({ backlinks: shownBack, wikilinks: shownLinks }, [
    rowsEntry("backlinks", backlinks.length - shownBack.length),
    rowsEntry("wikilinks", page.wikilinks.length - shownLinks.length),
  ])
}

function handleKnowledgeNote(domain: string, slug: string, observed = false): Response {
  if (observed || !containedPath(KNOWLEDGE_DIR, domain, slug)) {
    return notFound(`Knowledge note "${domain}/${slug}" not found`)
  }
  const validDomains: Record<string, string> = {
    people: "person",
    companies: "company",
    ideas: "idea",
    blogs: "blog",
    books: "book",
    person: "person",
    company: "company",
    idea: "idea",
    blog: "blog",
    book: "book",
    research: "research",
    isa: "isa",
    isas: "isa",
    lesson: "lesson",
    lessons: "lesson",
    wisdom: "wisdom",
  }

  const category = validDomains[domain.toLowerCase()]
  if (!category) return notFound(`Invalid knowledge domain "${domain}"`)

  const page = pageIndex.get(slug)
  if (!page || page.category !== category) {
    return notFound(`Knowledge note "${domain}/${slug}" not found`)
  }

  // Resolve related slugs to {slug, title, category} where the target exists
  const related = (page.related ?? [])
    .map((relSlug) => {
      const target = pageIndex.get(relSlug)
      if (!target) return null
      return { slug: relSlug, title: target.title, category: target.category }
    })
    .filter((x): x is { slug: string; title: string; category: string } => x !== null)

  return jsonResponse({
    slug: page.slug,
    title: page.title,
    category: page.category,
    content: readPageContent(page),
    wordCount: page.wordCount,
    lastModified: page.lastModified,
    tags: page.tags,
    quality: page.quality,
    qualityInferred: page.qualityInferred,
    rating: page.rating,
    type: page.category,
    author: page.author,
    source: page.source,
    sourceUrl: page.sourceUrl,
    postDate: page.postDate,
    related,
    backlinks: backlinkIndex.get(slug) ?? [],
    wikilinks: page.wikilinks,
  })
}

function buildExcerpt(page: WikiPage, query: string): string {
  let body = ""

  try {
    body = stripFrontmatter(readFileSync(page.filePath, "utf-8"))
  } catch {
    body = ""
  }

  if (!body) return ""

  const lowerBody = body.toLowerCase()
  const lowerQuery = query.toLowerCase().split(/\s+/)[0] ?? ""
  const idx = lowerQuery ? lowerBody.indexOf(lowerQuery) : -1

  if (idx >= 0) {
    const start = Math.max(0, idx - 60)
    const end = Math.min(body.length, idx + 140)
    return (
      (start > 0 ? "..." : "") +
      body.slice(start, end).replace(/\n/g, " ").trim() +
      (end < body.length ? "..." : "")
    )
  }

  const excerpt = body.slice(0, 200).replace(/\n/g, " ").trim()
  return body.length > 200 ? `${excerpt}...` : excerpt
}

function handleSearch(query: string, limit = 20, observed = false): Response {
  if (!searchIndex || !query.trim()) {
    return jsonResponse({ results: [] })
  }

  // Equal scores tie-break by slug. MiniSearch returns ties in posting order,
  // which depends on the order pages were added, so without this a reconciled
  // index and a fresh full build could rank the same tie differently. Scores
  // compare at 9 significant digits: an incrementally maintained index can
  // differ from a full build in the last float bits of a field-length average.
  const rankScore = (score: number): number => Number(score.toPrecision(9))
  const ranked = searchIndex
    .search(query)
    .sort((a, b) => rankScore(b.score) - rankScore(a.score) || naturalCollator.compare(String(a.id), String(b.id)))
  const shown = ranked.filter((result) => {
    if (!observed) return true
    const page = pageIndex.get(String(result.id))
    return page !== undefined && isPublicDoc(page)
  })
  const results = shown.slice(0, Math.max(1, Math.min(200, limit)))
  const note = observed ? [rowsEntry("results", ranked.length - shown.length)] : []

  return jsonResponse(withRowsWithheld({
    results: results.map((result) => {
      const page = pageIndex.get(String(result.id))
      return {
        slug: String(result.id),
        title: page?.title ?? String((result as any).title ?? result.id),
        category: page?.category ?? String((result as any).category ?? "unknown"),
        excerpt: page ? buildExcerpt(page, query) : "",
        score: result.score,
        author: page?.author,
        source: page?.source,
        sourceUrl: page?.sourceUrl,
        postDate: page?.postDate,
      }
    }),
  }, note))
}

function handleBacklinks(slug: string, observed = false): Response {
  if (!containedPath(LIFEOS_DIR, slug)) return notFound(`Wiki page "${slug}" not found`)
  const all = backlinkIndex.get(slug) ?? []
  const backlinks = all.filter((b) => !observed || publicSlug(b.slug))
  return jsonResponse(withRowsWithheld({ backlinks }, [rowsEntry("backlinks", all.length - backlinks.length)]))
}

function handleGraph(observed = false): Response {
  const nodes: Array<{
    id: string
    title: string
    category: string
    quality?: number | null
    backlinkCount: number
  }> = []

  const edgeSet: Set<string> = new Set()
  const edges: Array<{ source: string; target: string }> = []

  const shown = (slug: string): boolean => {
    const page = pageIndex.get(slug)
    return page !== undefined && (!observed || isPublicDoc(page))
  }
  for (const [slug, page] of pageIndex) {
    if (!shown(slug)) continue
    const backlinks = backlinkIndex.get(slug) ?? []
    nodes.push({
      id: slug,
      title: page.title,
      category: page.category,
      quality: page.quality,
      backlinkCount: observed ? backlinks.filter((link) => shown(link.slug)).length : backlinks.length,
    })

    for (const target of page.wikilinks) {
      if (!shown(target)) continue
      const key = `${slug}->${target}`
      if (edgeSet.has(key)) continue
      edgeSet.add(key)
      edges.push({ source: slug, target })
    }

    for (const target of page.related ?? []) {
      if (!shown(target)) continue
      const key = `${slug}->${target}`
      if (edgeSet.has(key)) continue
      edgeSet.add(key)
      edges.push({ source: slug, target })
    }
  }

  // The graph also carries the documentation that ships, so a memory never set up is filed as one part under
  // `unavailable` (Pulse ISA F67) and the real documentation nodes stay as they are.
  const unset = !observed && memoryNeverSetUp(pageIndex.values(), lastIndexedAt)
  const answer = { nodes, edges, ...(unset ? { unavailable: { memory: { reason: MEMORY_UNSET } } } : {}) }
  const removedNodes = pageIndex.size - nodes.length
  return jsonResponse(observed ? withRowsWithheld(answer, [rowsEntry("nodes", removedNodes), rowsEntry("edges", removedNodes)]) : answer)
}

// Lifecycle

export function startWiki(): Promise<void> {
  moduleStartedAt = new Date().toISOString()
  // The port is already open when this runs; pages and search fill in as the build finishes. The watchers start after
  // it, so a file change during the build never triggers a second, blocking full build through reconcileIndex.
  building = buildFullIndexAsync()
    .then(() => { startWatchers(); startSafetyRebuild() })
    .catch((err: unknown) => { console.error(`[wiki] index build failed: ${String(err)}`) })
    .finally(() => { building = null })
  return building
}

/** True while the boot build runs: routes answer from what is indexed so far. */
export const wikiBuilding = () => building !== null

export function stopWiki(): void {
  stopWatchers()
  stopSafetyRebuild()
  if (reindexTimer) {
    clearTimeout(reindexTimer)
    reindexTimer = null
  }
}

export function wikiHealth(): Record<string, unknown> {
  return {
    module: "wiki",
    startedAt: moduleStartedAt,
    lastIndexedAt,
    totalPages: pageIndex.size,
    building: building !== null,
    watchersActive: watchers.length,
  }
}

// Skills Handlers

interface SkillMeta {
  name: string
  dir: string
  description: string
  effort: string
  hasIntents: boolean
  /** False when Claude Code's skillOverrides turns the skill off. Set per request, never cached with the list. */
  enabled?: boolean
  lastModified: string
}

// The skills list is rebuilt only when the skills directory or one of its SKILL.md files changed
// (Pulse ISA ISC-58). The signature is stat-only: the directory mtime catches an added or removed skill,
// each SKILL.md mtime catches an edit (the directory mtime does not move for those). No file is read on a hit.
let skillsListCache: { sig: string; skills: SkillMeta[] } | null = null

export function skillsListSignature(dir = SKILLS_DIR): string {
  const parts: string[] = [String(statSync(dir).mtimeMs)]
  for (const name of readdirSync(dir).sort(naturalCollator.compare)) {
    try {
      parts.push(name + ":" + statSync(join(dir, name, "SKILL.md")).mtimeMs)
    } catch {
      continue
    }
  }
  return parts.join("|")
}

function handleSkillsList(observed = false): Response {
  if (!existsSync(SKILLS_DIR)) return Response.json({ skills: [], total: 0 })
  const sig = skillsListSignature()
  if (skillsListCache?.sig !== sig) skillsListCache = { sig, skills: readSkillsList() }
  const off = disabledSkills(CLAUDE_DIR)
  const listed = skillsListCache.skills.map((s) => ({ ...s, enabled: !off.has(s.dir) }))
  const skills = observed ? publicSkills(listed) : listed
  const answer = { skills, total: skills.length }
  return Response.json(observed ? withRowsWithheld(answer, [rowsEntry("skills", skillsListCache.skills.length - skills.length)]) : answer)
}

/** Under observer mode (ISC-1466): the skills that ship, each description cut before its NOT FOR clause. Pure. */
export function publicSkills(skills: readonly SkillMeta[]): SkillMeta[] {
  return skills.filter((s) => isPublicSkillDir(s.dir)).map((s) => ({ ...s, description: publicSkillDescription(s.description) }))
}

function readSkillsList(): SkillMeta[] {
  const skills: SkillMeta[] = []

  for (const name of readdirSync(SKILLS_DIR).sort(naturalCollator.compare)) {
    const skillDir = join(SKILLS_DIR, name)
    const skillMd = join(skillDir, "SKILL.md")

    try {
      if (!statSync(skillDir).isDirectory()) continue
      if (!existsSync(skillMd)) continue

      const content = readFileSync(skillMd, "utf-8")
      const fm = parseFrontmatter(content)

      skills.push({
        name: String(fm.title || fm.name || name),
        dir: name,
        description: String(fm.description || ""),
        effort: String(fm.effort || "standard"),
        hasIntents: existsSync(join(skillDir, "Intents")),
        lastModified: statSync(skillMd).mtime.toISOString(),
      })
    } catch {
      continue
    }
  }

  skills.sort((a, b) => naturalCollator.compare(a.name, b.name))
  return skills
}

/**
 * The SKILL.md a skill route names. The list answers each skill by its frontmatter name and its folder (`dir`); a skill
 * whose folder differs from its name (every private _ALLCAPS skill) is opened by either. A folder wins over a name.
 */
function skillMdFor(name: string): string | null {
  const byFolder = containedPath(SKILLS_DIR, name, "SKILL.md")
  if (byFolder && existsSync(byFolder)) return byFolder
  if (!existsSync(SKILLS_DIR)) return null
  const sig = skillsListSignature()
  if (skillsListCache?.sig !== sig) skillsListCache = { sig, skills: readSkillsList() }
  const hit = skillsListCache.skills.find((s) => s.name === name)
  return hit ? containedPath(SKILLS_DIR, hit.dir, "SKILL.md") : null
}

function handleSkillDetail(name: string, observed = false): Response {
  const skillMd = skillMdFor(name)
  if (!skillMd || !existsSync(skillMd) || (observed && !isPublicSkillDir(basename(dirname(skillMd))))) {
    return Response.json({ error: "Skill not found" }, { status: 404 })
  }

  const content = readFileSync(skillMd, "utf-8")
  const fm = parseFrontmatter(content)
  const stat = statSync(skillMd)

  return Response.json({
    name: String(fm.title || fm.name || name),
    dir: basename(dirname(skillMd)),
    description: observed ? publicSkillDescription(String(fm.description || "")) : String(fm.description || ""),
    effort: String(fm.effort || "standard"),
    content,
    filePath: skillMd,
    lastModified: stat.mtime.toISOString(),
    wordCount: countWords(content),
  })
}

async function handleSkillUpdate(name: string, req: Request): Promise<Response> {
  const skillMd = skillMdFor(name)
  if (!skillMd || !existsSync(skillMd)) {
    return Response.json({ error: "Skill not found" }, { status: 404 })
  }

  let body: { content?: unknown }
  try { body = (await req.json()) as { content?: unknown } } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }) }
  if (!body || typeof body.content !== "string" || !body.content) {
    return Response.json({ error: "Missing content field" }, { status: 400 })
  }

  writeFileSync(skillMd, body.content, "utf-8")
  return Response.json({ ok: true, updated: new Date().toISOString() })
}

// Hooks Handlers

interface HookEntry {
  event: string
  matcher: string
  type: string
  command: string
  fileName: string
}

/**
 * A hook's command or URL as the page may show it: a URL loses its credentials and query string, and a command loses the
 * value of any environment assignment or flag whose name says it is a secret. The name the list draws comes from what is
 * left, through hookFileName. Pure.
 */
export function redactHookTarget(target: string): string {
  const secretName = "[A-Za-z0-9_-]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)[A-Za-z0-9_-]*"
  let t = target.replace(/\b(https?:\/\/)([^\s/?#@]*@)?([^\s?#]*)(?:[?#]\S*)?/gi, (_m, scheme: string, _user: string | undefined, rest: string) => scheme + rest)
  t = t.replace(new RegExp("\\b(" + secretName + ")=(\"[^\"]*\"|'[^']*'|\\S+)", "gi"), "$1=…")
  t = t.replace(new RegExp("(--" + secretName + ")(?:=|\\s+)(\"[^\"]*\"|'[^']*'|\\S+)", "gi"), "$1 …")
  return t
}

/**
 * The name a hook is listed and opened by: the first script path in its command (a .hook.ts, .ts or .sh file, by its file
 * name, so the detail route finds it under hooks/), a URL's last path segment (or its host), or else a readable command
 * label: the program and its first plain words, with a sh -c wrapper unwrapped and interpreters, env settings, flags,
 * redirects and shell operators left out. The last slash can belong to a redirection target,
 * so splitting the command on slashes can label the hook with shell syntax. This function is pure.
 */
export function hookFileName(command: string): string {
  const c = command.trim()
  const url = /^https?:\/\/([^\s/]+)(\/[^\s]*)?/i.exec(c)
  if (url) return (url[2] ?? "").split("/").filter(Boolean).pop() || url[1]!
  const script = /[^\s'"`=]*?([^\s'"`=\/]+\.(?:hook\.ts|ts|sh))(?=[\s'"`;|&)]|$)/.exec(c)
  if (script) return script[1]!
  let body = c
  const wrapped = /^(?:\S*\/)?(?:sh|bash|zsh)\s+-l?c\s+(['"])([\s\S]*)\1\s*$/.exec(body)
  if (wrapped) body = wrapped[2]!
  const skip = new Set(["sh", "bash", "zsh", "bun", "bunx", "node", "npx", "deno", "python", "python3", "env", "exec"])
  const out: string[] = []
  for (const w of body.split(/\s+/).filter(Boolean)) {
    if (/^(\|\||&&|[|;&])$/.test(w) || /[<>|;]/.test(w)) break
    if (out.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) continue
    const bare = w.replace(/['"`]/g, "")
    const base = bare.split("/").pop() ?? ""
    if (out.length === 0 && skip.has(base)) continue
    if (bare.startsWith("-")) break
    if (bare) out.push(out.length === 0 ? base : bare)
    if (out.length === 3) break
  }
  return out.join(" ") || c
}

function handleHooksList(observed = false): Response {
  const hooks: HookEntry[] = []
  let hiddenHooks = 0
  if (!existsSync(SETTINGS_PATH)) {
    return Response.json({ hooks: [], total: 0, events: [] })
  }

  try {
    const settings = JSON.parse(readFileSync(SETTINGS_PATH, "utf-8"))
    const hookConfig = settings.hooks || {}

    for (const [event, handlers] of Object.entries(hookConfig)) {
      if (!Array.isArray(handlers)) continue

      for (const handler of handlers as Array<{
        matcher?: string
        hooks?: Array<{ type: string; command?: string; url?: string }>
      }>) {
        const matcher = handler.matcher || "*"
        if (!handler.hooks) continue

        for (const hook of handler.hooks) {
          const command = redactHookTarget(hook.command || hook.url || "")
          const fileName = hookFileName(command)
          // Under observer mode only hooks outside the reader's own tree are listed (ISC-1466), and the drop is counted.
          if (observed && !isPublicHookCommand(hook.command || hook.url || "")) { hiddenHooks++; continue }
          hooks.push({ event, matcher, type: hook.type, command, fileName })
        }
      }
    }
  } catch {
    return Response.json({ hooks: [], total: 0, events: [] })
  }

  const events = [...new Set(hooks.map((hook) => hook.event))].sort(
    naturalCollator.compare
  )
  const answer = { hooks, total: hooks.length, events }
  return Response.json(observed ? withRowsWithheld(answer, [rowsEntry("hooks", hiddenHooks)]) : answer)
}

function handleHookDetail(name: string, observed = false): Response {
  let hookPath = containedPath(HOOKS_DIR, name)
  if (!hookPath || !existsSync(hookPath)) hookPath = containedPath(HOOKS_DIR, `${name}.hook.ts`)

  if (!hookPath || !existsSync(hookPath) || (observed && !isPublicHookFile(relative(HOOKS_DIR, hookPath).split(sep).join("/")))) {
    return Response.json({ error: "Hook not found" }, { status: 404 })
  }

  const content = readFileSync(hookPath, "utf-8")
  const stat = statSync(hookPath)

  return Response.json({
    name: basename(hookPath),
    content,
    filePath: hookPath,
    lastModified: stat.mtime.toISOString(),
    size: stat.size,
  })
}

// Workflows Handlers

interface CloudWorker {
  name: string
  type: "action" | "pipeline" | "flow"
  cfName: string | null
  lastModified: string
}

function getWorkerType(name: string): "action" | "pipeline" | "flow" {
  if (name.startsWith("_A_")) return "action"
  if (name.startsWith("_P_")) return "pipeline"
  return "flow"
}

export const WORKERS_UNSET = "No Cloudflare Worker is set up yet. Each worker you deploy from your Workflows folder appears here with its kind and when it last changed."

/** The files the release ships in the Workers folder; a folder holding only these (or nothing at all) was never set up. */
const SHIPPED_WORKER_FILES: ReadonlySet<string> = new Set(["README.md"])

/**
 * True when the Workers folder was never set up (Pulse ISA F67): it is absent, or it holds only what the release ships.
 * A folder the reader emptied is set up and empty. Dot files (Finder's own) are not entries. Pure over its argument.
 */
export function workersNeverSetUp(entries: readonly string[] | null): boolean {
  if (entries === null) return true
  const own = entries.filter((name) => !name.startsWith("."))
  return own.length > 0 && own.every((name) => SHIPPED_WORKER_FILES.has(name))
}

function handleWorkerList(): Response {
  const workers: CloudWorker[] = []
  const entries = existsSync(WORKERS_DIR) ? readdirSync(WORKERS_DIR) : null
  const unset = workersNeverSetUp(entries)
  if (entries === null || unset) {
    return Response.json({
      configured: false,
      reason: WORKERS_UNSET,
      workers: [],
      total: 0,
      actions: 0,
      pipelines: 0,
      flows: 0,
    })
  }

  for (const name of [...entries].sort(naturalCollator.compare)) {
    const workerDir = join(WORKERS_DIR, name)

    try {
      if (!statSync(workerDir).isDirectory()) continue

      const configPath = ["cloudflare.config.ts", "wrangler.jsonc"].map((f) => join(workerDir, f)).find((p) => existsSync(p))
      let cfName: string | null = null

      if (configPath) {
        const raw = readFileSync(configPath, "utf-8")
        const nameMatch = raw.match(/\bname\s*:\s*["']([^"']+)["']/) ?? raw.match(/"name"\s*:\s*"([^"]+)"/)
        if (nameMatch) cfName = nameMatch[1]
      }

      workers.push({
        name,
        type: getWorkerType(name),
        cfName,
        lastModified: statSync(workerDir).mtime.toISOString(),
      })
    } catch {
      continue
    }
  }

  workers.sort((a, b) => naturalCollator.compare(a.name, b.name))

  return Response.json({
    workers,
    total: workers.length,
    actions: workers.filter((worker) => worker.type === "action").length,
    pipelines: workers.filter((worker) => worker.type === "pipeline").length,
    flows: workers.filter((worker) => worker.type === "flow").length,
  })
}

function handleWorkerDetail(name: string): Response {
  const workerDir = containedPath(WORKERS_DIR, name)
  if (!workerDir || !existsSync(workerDir)) {
    return Response.json({ error: "Worker not found" }, { status: 404 })
  }

  const wranglerPath =
    [containedPath(WORKERS_DIR, name, "cloudflare.config.ts"), containedPath(WORKERS_DIR, name, "wrangler.jsonc")].find(
      (p): p is string => !!p && existsSync(p),
    ) ?? null
  const srcPath = containedPath(WORKERS_DIR, name, "src", "index.ts")

  let wranglerContent: string | null = null
  let srcContent: string | null = null

  if (wranglerPath && existsSync(wranglerPath)) {
    wranglerContent = readFileSync(wranglerPath, "utf-8")
  }
  if (srcPath && existsSync(srcPath)) {
    srcContent = readFileSync(srcPath, "utf-8")
  }

  if (!wranglerContent && !srcContent) {
    return Response.json({ error: "No readable files in worker" }, { status: 404 })
  }

  return Response.json({
    name,
    type: getWorkerType(name),
    wrangler: wranglerContent,
    source: srcContent,
    lastModified: statSync(workerDir).mtime.toISOString(),
  })
}

// Request Router

/**
 * `peerAddress` is the socket's remote address (Bun's server.requestIP). Every wiki route serves the reader's own
 * memory, skills and hook settings, and the skill PUT writes a SKILL.md, so the handler runs the caller check at its
 * own door (lib/module-caller.ts) and the write answers a loopback peer only.
 */
export async function handleWikiRequest(
  req: Request,
  pathname: string,
  peerAddress?: string | null
): Promise<Response | null> {
  if (!pathname.startsWith("/api/wiki")) return null
  const refusal = moduleCallerRefusal(req, peerAddress)
  if (refusal) return callerRefusedResponse(refusal)

  if (pathname === "/api/wiki/reindex") {
    if (!building) await buildFullIndexAsync()
    return jsonResponse({ ok: true, pages: pageIndex.size, indexedAt: lastIndexedAt })
  }

  if (req.method !== "GET" && req.method !== "PUT") return null
  // Set by the daemon while it projects this request for observer mode (lib/observer-project.ts, ISC-1466).
  const observed = isObservedRequest(req)

  if (pathname === "/api/wiki") {
    return handleIndex(observed)
  }

  if (pathname === "/api/wiki/skills") {
    return handleSkillsList(observed)
  }

  const skillMatch = pathname.match(/^\/api\/wiki\/skills\/(.+)$/)
  if (skillMatch) {
    const skillName = decodeURIComponent(skillMatch[1])
    if (req.method === "PUT") {
      if (!isLoopbackPeer(peerAddress)) return Response.json({ error: "skill edits answer loopback peers only" }, { status: 403 })
      return handleSkillUpdate(skillName, req)
    }
    return handleSkillDetail(skillName, observed)
  }

  if (pathname === "/api/wiki/hooks") {
    return handleHooksList(observed)
  }

  const hookMatch = pathname.match(/^\/api\/wiki\/hooks\/(.+)$/)
  if (hookMatch) {
    return handleHookDetail(decodeURIComponent(hookMatch[1]), observed)
  }

  const workerMatch = pathname.match(/^\/api\/wiki\/workers(?:\/(.+))?$/)
  if (workerMatch) {
    // Observer projection applies to reads. A worker read must never run under a write method.
    if (req.method !== "GET") return new Response("method not allowed", { status: 405, headers: { Allow: "GET" } })
    return workerMatch[1] ? handleWorkerDetail(decodeURIComponent(workerMatch[1])) : handleWorkerList()
  }

  if (pathname === "/api/wiki/search") {
    const url = new URL(req.url)
    const limit = parseInt(url.searchParams.get("limit") ?? "20", 10) || 20
    return handleSearch(url.searchParams.get("q") ?? "", limit, observed)
  }

  if (pathname === "/api/wiki/graph") {
    return handleGraph(observed)
  }

  const backlinksMatch = pathname.match(/^\/api\/wiki\/backlinks\/(.+)$/)
  if (backlinksMatch) {
    return handleBacklinks(decodeURIComponent(backlinksMatch[1]), observed)
  }

  const knowledgeMatch = pathname.match(
    /^\/api\/wiki\/knowledge\/([^/]+)\/(.+)$/
  )
  if (knowledgeMatch) {
    return handleKnowledgeNote(
      decodeURIComponent(knowledgeMatch[1]),
      decodeURIComponent(knowledgeMatch[2]),
      observed
    )
  }

  const docMatch = pathname.match(/^\/api\/wiki\/doc\/(.+)$/)
  if (docMatch) {
    return handleDoc(decodeURIComponent(docMatch[1]), observed)
  }

  return null
}

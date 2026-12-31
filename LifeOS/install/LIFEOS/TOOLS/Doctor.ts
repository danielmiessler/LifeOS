#!/usr/bin/env bun
/**
 * @version 1.0.0.17
 * Doctor — LifeOS capability prober and manifest writer.
 *
 * Probes the external tools that LifeOS doctrine depends on (cross-vendor
 * audit CLI, browser verification, Cloudflare/wrangler, voice) plus core
 * wiring, and writes an advisory capability manifest. Born from community
 * feedback (LifeOS discussion #1461): capabilities that are assumed but
 * never verified degrade silently; anything dormant at rest is invisible
 * to change-scoped checks.
 *
 * Design contract (RedTeam-derived, 2026-07-12):
 *   - The manifest is a TTL'd advisory CACHE, never truth. Readers treat it
 *     as untrusted input; doctrine-critical gates re-verify live.
 *   - Four states: live | broken | declined | stale. Declined is first-class
 *     and permanently silent — opted-out is not a defect.
 *   - No scores, no percentages. Diagnostic register only.
 *   - Never install-fatal: default run always exits 0, every probe is
 *     timeout-bounded, network probes are opt-in (--network) and only fire
 *     for capabilities the user has configured.
 *   - Tamper-evident: manifest carries a salted integrity hash (salt is a
 *     separate 0600 file). Detects casual/model edits, not a determined
 *     local attacker.
 *
 * Usage:
 *   bun Doctor.ts                  # probe (offline checks), table output
 *   bun Doctor.ts --network        # include network probes for configured caps
 *   bun Doctor.ts --json           # machine-readable
 *   bun Doctor.ts --no-network     # explicit offline (default is offline)
 *   bun Doctor.ts decline <cap>    # mark capability declined (silent forever)
 *   bun Doctor.ts enable <cap>     # undo a decline
 *   bun Doctor.ts ack              # acknowledge current broken set (statusline delta)
 *   bun Doctor.ts --statusline     # one glyph if NEW regression since ack, else empty
 *   bun Doctor.ts --verify         # integrity-check the manifest (exit 2 on tamper)
 *   bun Doctor.ts --reclaim        # merge + retire shadow-$HOME trees (public issue #1485)
 *   bun Doctor.ts --hooks          # per-hook interpreter resolution (public issue #1600)
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync, readdirSync, statSync, lstatSync, readlinkSync, realpathSync } from 'fs';
import { join, basename, dirname, delimiter, isAbsolute, resolve, sep } from 'path';
import { createHash, randomBytes } from 'crypto';
import { homedir } from "node:os";
import { userDataRoot } from './lib/ForeignDataCheck';
import { treeWalk, type WalkFailure } from './lib/TreeWalk';
import { installHint, liveProbeTimeoutDetail, liveProbeTimeoutMs } from './lib/DoctorPlatform';
import { PAGER_OFF_DETAIL, pagerChannel, pagerDoctor, readPagerFailure } from './SchedulerWatch'; // public issue #2780, @jeroensangers
import { getClaudeDir, getLifeosDir } from './Paths'; // public issue #1968 @bytebyrobert, #1974 @sabo961
import { membersOf, scriptsOf, stripComments } from './HookRegistry';
import { hookCommandScript } from './LifeosUpgrade';

const HOME = process.env.HOME ?? process.env.USERPROFILE ?? homedir();
// Both roots come from the ONE resolver (Paths.ts), so Doctor probes exactly the
// install every hook and tool resolves to. Doctor used to re-derive them here with
// LIFEOS_DIR outranking CLAUDE_CONFIG_DIR — the reverse of the resolver — so a dev
// shell exporting LIFEOS_DIR sent a scratch-root Doctor run's manifest write into
// the real install's state file (caught by a builder's probe).
// install.sh's LIFEOS_SKILLS_DIR-only installs resolve through the same call.
// public issue #1968, @bytebyrobert
const CONFIG_ROOT = getClaudeDir();
const LIFEOS_DIR = getLifeosDir();
const STATE_DIR = join(LIFEOS_DIR, 'MEMORY', 'STATE');
const MANIFEST = join(STATE_DIR, 'capabilities.json');
const SALT_FILE = join(STATE_DIR, '.capabilities-salt');
const HEARTBEAT = join(STATE_DIR, 'doctor-heartbeat.json');
const PROBE_TIMEOUT_MS = 15_000;

// off: an optional capability with no setup on this machine. Not a fault, never nagged, and re-probed every
// run (unlike declined, which is sticky), so adding the key later turns it live with no extra step.
type CapState = 'live' | 'broken' | 'declined' | 'stale' | 'off';

interface CapResult {
  state: CapState;
  checkedAt: string;      // ISO timestamp of last real probe
  ttlHours: number;       // readers treat entries older than this as stale
  detail: string;         // one-line human diagnosis
  fixCmd: string | null;  // copy-paste remediation, null when live/declined
  probeClass: 'offline' | 'network';
}

interface Manifest {
  version: 1;
  updatedAt: string;
  note: string;
  capabilities: Record<string, CapResult>;
  ackedBroken: string[];  // broken set acknowledged via `ack` (statusline delta base)
  integrity?: string;
}

// A probe may name its own remediation when the cause it found needs a
// different fix from the CapSpec's static one (quota vs bad key, mis-rooted
// tree vs never-ran Setup). Absent → the CapSpec fixCmd applies.
// ported from public PR #2053, @hjbrandt
interface ProbeResult {
  ok: boolean;
  detail: string;
  fixCmd?: string;
}

interface CapSpec {
  id: string;
  title: string;
  powers: string;
  ttlHours: number;
  // Returns null when the capability has no local configuration at all —
  // network probing it would be pre-consent egress (never allowed).
  configured: () => boolean;
  probeOffline: () => Promise<ProbeResult>;
  probeNetwork?: () => Promise<ProbeResult>;
  fixCmd: string;
  // Set when running without this capability is a supported install: an unconfigured run records state
  // 'off' with this detail instead of 'broken'.
  offWhenUnconfigured?: string;
}

// ── helpers ──────────────────────────────────────────────────────────────────

// `input` feeds the child's stdin (the tracked-set probe pipes NUL-separated paths to
// `git check-ignore --stdin`); absent, stdin stays closed as before.
// `env` is merged over Doctor's own environment for this one child; absent, the child
// inherits Doctor's environment unchanged. Only a probe that has to hand a secret to a
// specific, already-installed binary passes it (the cloudflare network probe).
// public issue #2422, @jacobo-ortiz
async function run(cmd: string[], timeoutMs = PROBE_TIMEOUT_MS, input?: string, env?: Record<string, string>): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn(cmd, {
      stdout: 'pipe', stderr: 'ignore', stdin: input === undefined ? 'ignore' : new Blob([input]),
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
    // Race the read: a killed child's grandchildren can inherit the stdout pipe
    // and hold it open past the kill, so awaiting stream EOF alone can hang.
    return await Promise.race([
      (async () => {
        const out = await new Response(proc.stdout).text();
        const code = await proc.exited;
        return { code, out: out.trim() };
      })(),
      new Promise<{ code: number; out: string }>(resolve =>
        setTimeout(() => { try { proc.kill(9); } catch {} resolve({ code: 124, out: '' }); }, timeoutMs)),
    ]);
  } catch {
    return { code: 127, out: '' };
  }
}

// Native Windows (win32, Git Bash included) runs a second probe path beside the
// POSIX one: PATH separates on ';' and an executable carries a PATHEXT suffix.
// public issue #1810, @umair-a11y
const IS_WIN = process.platform === 'win32';
const WIN_PATHEXT = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);

function which(bin: string): boolean {
  return whichPath(bin) !== null;
}

/**
 * Like which(), but returns the resolved path instead of a boolean — callers
 * such as chromeBinary() feed the result into detail strings that split on
 * '/', so the fallback must yield a real path (public PR #1567, @vibecrypto).
 */
function whichPath(bin: string): string | null {
  // path.delimiter is ':' on macOS/Linux — same split as before — and ';' on
  // Windows. On Windows a bare `existsSync(join(p, 'codex'))` also never sees
  // `codex.exe` or `codex.cmd`, so the extensions are tried first there.
  // public issue #1810, @umair-a11y
  const paths = (process.env.PATH || '').split(delimiter);
  let names = [bin];
  if (IS_WIN && !WIN_PATHEXT.some(ext => bin.toLowerCase().endsWith(ext.toLowerCase()))) {
    names = [...WIN_PATHEXT.map(ext => bin + ext), bin];
  }
  for (const p of paths) {
    if (!p) continue;
    for (const name of names) {
      const full = join(p, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/**
 * Probe whether a binary on PATH actually works — runs `bin --version` (or a
 * custom versionArgs) with a 3s timeout (10s on Windows). Returns { ok, detail } where ok is
 * true only if the binary runs and exits 0. Also detects timeout (wedged
 * binary) and date-versioned rotting (yt-dlp against YouTube). Keeps the fast
 * absence path: if which() fails, returns immediately without spawning.
 * public issue #2066, @BS-WS04
 */
async function probeLive(opts: {
  bin: string;
  versionArgs?: string[];
  staleAfterDays?: number;
}): Promise<{ ok: boolean; detail: string }> {
  const { bin, versionArgs = ['--version'], staleAfterDays } = opts;
  if (!which(bin)) {
    return { ok: false, detail: `${bin} not on PATH` };
  }

  // 3 s, or 10 s on Windows, where a onefile exe (the winget yt-dlp) unpacks itself on every
  // launch and takes ~4 s to answer (public issue #2531, @flashrollin).
  const timeoutMs = liveProbeTimeoutMs();
  const { code, out } = await run([bin, ...versionArgs], timeoutMs);
  if (code === 124) {
    return { ok: false, detail: liveProbeTimeoutDetail(bin, versionArgs, timeoutMs) };
  }
  if (code !== 0) {
    return { ok: false, detail: `${bin} on PATH but \`${bin} ${versionArgs.join(' ')}\` exited ${code} — installed and not runnable` };
  }

  const version = (out.split('\n')[0] || '').trim() || 'version unreported';
  if (staleAfterDays) {
    const m = version.match(/(\d{4})\.(\d{2})\.(\d{2})/);
    if (m) {
      const ageDays = Math.floor((Date.now() - Date.UTC(+m[1], +m[2] - 1, +m[3])) / 86400000);
      if (ageDays > staleAfterDays) {
        return { ok: false, detail: `${bin} runs but is ${ageDays} days old (${version}) — date-versioned tools rot against the services they scrape` };
      }
      return { ok: true, detail: `${bin} runs (${version}, ${ageDays}d old)` };
    }
  }
  return { ok: true, detail: `${bin} runs (${version})` };
}

function envKey(name: string): string | null {
  if (process.env[name]) return process.env[name]!;
  // .env at config root is the canonical secrets file on a LifeOS install.
  const envFile = join(CONFIG_ROOT, '.env');
  if (existsSync(envFile)) {
    const m = readFileSync(envFile, 'utf8').match(new RegExp(`^${name}=["']?([^"'\\n]+)`, 'm'));
    if (m) return m[1];
  }
  return null;
}

// ── Research engines (public discussion #3144, @MaswekGit) ───────────────────
// The vendors Research fans out to, each read from local configuration only: a key in the env or .env, or a CLI
// and its login. Claude's web search comes with the harness, so it is always configured.
interface ResearchEngine { name: string; configured: boolean; needs: string }
function researchEngines(): ResearchEngine[] {
  return [
    { name: 'Claude', configured: true, needs: 'built in' },
    { name: 'Perplexity', configured: !!envKey('PERPLEXITY_API_KEY'), needs: 'PERPLEXITY_API_KEY' },
    { name: 'Gemini', configured: !!envKey('GOOGLE_API_KEY') || which('gemini') || which('agy'), needs: 'the Gemini CLI or GOOGLE_API_KEY' },
    { name: 'Codex', configured: which('codex') && existsSync(join(HOME, '.codex', 'auth.json')), needs: 'codex login' },
  ];
}

// ── shadow-$HOME trees (public issue #1485, @vanvonlj; class: #1404/#1451) ───
// Pre-#1451 installs interpolated the literal string "$HOME" into paths, so
// every project directory a session ran in grew a `$HOME/.claude/LIFEOS/MEMORY`
// shadow tree. #1451 stopped NEW ones; the accumulated ones persist after
// upgrade, holding real ratings/learning/observability data that is valid,
// complete, and invisible to MemoryRetriever. Nothing else ever notices.

const RECLAIM_BACKUP_DIR = join(STATE_DIR, 'reclaimed-shadow-backups');

// macOS gates these per-app behind a consent prompt. A diagnostic that walks
// $HOME crosses every one of them, so a read-only probe made the OS ask the
// user to grant the terminal access to their Photos and Desktop.
const TCC_PROTECTED = ['Desktop', 'Documents', 'Downloads', 'Movies', 'Pictures', 'Music'];

// Conventional code roots. Shadow trees are born where sessions run, which is
// inside project directories — never in the media folders above.
const CONVENTIONAL_ROOTS = ['Projects', 'LocalProjects', 'code', 'Developer', 'src'];

/**
 * `~`-rooted paths named by the principal's own project registry. Ours is the
 * PROJECTS.md markdown table (adapted from the upstream PR, which read a
 * project-registry.yaml), so the parse is over backticked path spans in the
 * Path column rather than YAML keys.
 */
function registryRoots(): string[] {
  const registry = join(CONFIG_ROOT, 'LIFEOS', 'USER', 'PROJECTS.md');
  if (!existsSync(registry)) return [];
  let text = '';
  try { text = readFileSync(registry, 'utf8'); } catch { return []; }
  const out: string[] = [];
  for (const m of text.matchAll(/`(~\/[^`]+)`/g)) {
    const expanded = join(HOME, m[1].slice(2)).replace(/\/+$/, '');
    // Registry cells also name files and non-existent planned paths; only real
    // directories are searchable, and only ones actually under $HOME.
    if (!expanded.startsWith(HOME + '/')) continue;
    try { if (statSync(expanded).isDirectory()) out.push(expanded); } catch {}
  }
  return out;
}

/**
 * The bounded search set: config root + conventional code dirs + registry
 * paths, minus anything sitting under a TCC-protected folder.
 *
 * ported from public PR #1884, @abseg (adapted: registry source is PROJECTS.md)
 */
function shadowSearchRoots(): { roots: string[]; skipped: string[] } {
  const candidates = [
    CONFIG_ROOT,
    ...CONVENTIONAL_ROOTS.map(d => join(HOME, d)),
    ...registryRoots(),
  ];
  const roots: string[] = [];
  const skipped: string[] = [];
  for (const c of candidates) {
    const path = c.replace(/\/+$/, '');
    const rel = path === HOME ? '' : path.startsWith(HOME + '/') ? path.slice(HOME.length + 1) : path;
    if (TCC_PROTECTED.includes(rel.split('/')[0])) { if (!skipped.includes(path)) skipped.push(path); continue; }
    if (!existsSync(path)) continue;
    // Drop exact duplicates and any root already covered by an ancestor root.
    if (roots.some(r => path === r || path.startsWith(r + '/'))) continue;
    // A new root may itself be the ancestor of ones already collected.
    for (let i = roots.length - 1; i >= 0; i--) if (roots[i].startsWith(path + '/')) roots.splice(i, 1);
    roots.push(path);
  }
  return { roots, skipped };
}

let reportedSkippedRoots = false;

/** Only the legacy generated directory shape can be moved as a unit. */
function shadowMemoryDir(shadow: string): string | null {
  if (basename(shadow) !== '$HOME') return null;
  let dir = shadow;
  for (const child of ['.claude', 'LIFEOS', 'MEMORY']) {
    if (!lstatSync(dir).isDirectory()) return null;
    const entries = readdirSync(dir);
    if (entries.length !== 1 || entries[0] !== child) return null;
    dir = join(dir, child);
  }
  if (!lstatSync(dir).isDirectory()) return null;
  const known = new Set(['CAPTURE', 'HISTORY', 'KNOWLEDGE', 'LEARNING', 'LEDGER', 'OBSERVABILITY', 'STATE', 'SYSTEMUPDATES', 'WORK']);
  return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory() && known.has(entry.name)) ? dir : null;
}

async function findShadowHomeDirs(): Promise<string[]> {
  return (await searchShadowHomeDirs()).found;
}

/** A folder under the root that this user may not read and does not own, such as a container's data volume. */
function isForeignUnreadable(root: string, f: WalkFailure): boolean {
  const uid = process.getuid?.();
  if (uid === undefined || f.code !== 'EACCES' || f.path === root) return false;
  try { return lstatSync(f.path).uid !== uid; } catch { return false; }
}

/**
 * Search result that says whether the scan finished; incomplete is unknown, never "none found".
 * skipped names the folders another user owns and this one cannot read: reclaim could not touch
 * them either, so they do not make a root incomplete, but callers must name them.
 */
async function searchShadowHomeDirs(): Promise<{ found: string[]; incomplete: string[]; skipped: string[] }> {
  // The in-process walk (lib/TreeWalk.ts, machine-overload ISA ISC-12), no spawned `find`; prune heavy/irrelevant dirs and our
  // own reclaim backups (which contain moved '$HOME' dirs by construction —
  // without the prune every past reclaim would re-trigger detection forever).
  // Scoped to the roots above rather than $HOME: the old $HOME-wide walk tripped
  // macOS TCC consent prompts on Desktop/Movies/Pictures for a read-only probe.
  // ported from public PR #1884, @abseg (adapted: registry source is PROJECTS.md)
  const { roots, skipped: protectedRoots } = shadowSearchRoots();
  if (protectedRoots.length && !reportedSkippedRoots) {
    reportedSkippedRoots = true;
    console.error(
      `doctor: skipped ${protectedRoots.length} search root(s) under macOS-protected folders (${protectedRoots.join(', ')}) — ` +
      `scanning them would prompt for privacy access. To check them yourself:\n` +
      `  fd --hidden --no-ignore --case-sensitive --type d --max-depth 6 --exclude node_modules --exclude .git --exclude Library --glob '$HOME' ${protectedRoots.map(s => `"${s}"`).join(' ')}`,
    );
  }
  const found = new Set<string>();
  const incomplete: string[] = [];
  const skipped: string[] = [];
  for (const root of roots) {
    const r = treeWalk(root, {
      type: 'd', names: ['$HOME'], maxDepth: 6, deadline: Date.now() + 60_000,
      prune: (path, name) => name === 'node_modules' || name === '.git' || name === 'Library' || path === RECLAIM_BACKUP_DIR,
    });
    // An unreadable subtree, a root that cannot be read, or the 60 s deadline means the
    // root was not fully searched, so it is unknown, never "none found".
    const foreign = r.failures.filter((f) => isForeignUnreadable(root, f));
    skipped.push(...foreign.map((f) => f.path));
    if (r.failures.length > foreign.length || r.timedOut) incomplete.push(root);
    for (const line of r.paths) {
      try { if (shadowMemoryDir(line)) found.add(line); }
      catch { if (!incomplete.includes(root)) incomplete.push(root); }
    }
  }
  return { found: [...found], incomplete, skipped };
}

// Disposable state — never worth merging (issue #1485's cache list).
function isDisposable(rel: string): boolean {
  const base = rel.split('/').pop() || '';
  return /-cache\./.test(base) || base === 'instruction-hashes.json' || base === 'last-response.txt' || rel.includes('/CACHE/');
}

function* walkFiles(dir: string, prefix = ''): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* walkFiles(join(dir, entry.name), rel);
    else if (entry.isFile()) yield rel;
  }
}

function countShadowMemoryFiles(shadows: string[]): number {
  let n = 0;
  for (const s of shadows) {
    const mem = shadowMemoryDir(s);
    if (!mem) continue;
    for (const rel of walkFiles(mem)) if (!isDisposable(rel)) n++;
  }
  return n;
}

function mergeJsonl(destPath: string, shadowPath: string): { added: number } {
  const destLines = existsSync(destPath)
    ? readFileSync(destPath, 'utf8').split('\n').filter(Boolean) : [];
  const seen = new Set(destLines);
  const fresh = readFileSync(shadowPath, 'utf8').split('\n').filter(Boolean)
    .filter(l => !seen.has(l));
  if (!fresh.length) return { added: 0 };
  const merged = [...destLines, ...fresh];
  // Sort by timestamp only when EVERY line parses with one — otherwise keep
  // append order (jsonl here is append-only; a half-sorted file lies).
  const ts = (l: string): number | null => {
    try { const o = JSON.parse(l); const t = o.timestamp ?? o.ts; const n = Date.parse(t); return Number.isFinite(n) ? n : null; }
    catch { return null; }
  };
  const stamps = merged.map(ts);
  if (stamps.every(s => s !== null)) {
    merged.sort((a, b) => (ts(a) as number) - (ts(b) as number));
  }
  mkdirSync(join(destPath, '..'), { recursive: true });
  writeFileSync(destPath, merged.join('\n') + '\n');
  return { added: fresh.length };
}

async function reclaimShadows(): Promise<void> {
  // public issue #2716, @drpaulobernardy: an unfinished scan is unknown, never "none found".
  const { found: shadows, incomplete, skipped } = await searchShadowHomeDirs();
  if (skipped.length) console.log(`skipped ${skipped.length} unreadable folder(s) owned by another user: ${skipped.join(', ')}`);
  if (!shadows.length && incomplete.length) {
    console.log(`scan did not finish: ${incomplete.length} root(s) could not be fully searched (${incomplete.join(', ')}), so shadow-$HOME trees may exist. Nothing was reclaimed; fix access to those roots and re-run.`);
    return;
  }
  if (!shadows.length) { console.log(`no shadow-$HOME trees found${skipped.length ? ' in the folders searched' : ''} — nothing to reclaim.`); return; }
  if (incomplete.length) console.error(`doctor: scan did not finish for ${incomplete.join(', ')}; reclaiming only the trees found elsewhere.`);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let mergedLines = 0, copiedFiles = 0, skippedDisposable = 0, backedUpLedger = 0, reclaimed = 0;
  const { renameSync, cpSync } = await import('fs');
  for (let i = 0; i < shadows.length; i++) {
    const shadow = shadows[i];
    const mem = shadowMemoryDir(shadow);
    if (!mem) continue;
    {
      for (const rel of walkFiles(mem)) {
        if (rel.startsWith('LEDGER/')) { backedUpLedger++; continue; }
        if (isDisposable(rel)) { skippedDisposable++; continue; }
        const src = join(mem, rel);
        const dest = join(LIFEOS_DIR, 'MEMORY', rel);
        if (rel.endsWith('.jsonl')) {
          mergedLines += mergeJsonl(dest, src).added;
        } else if (!existsSync(dest)) {
          mkdirSync(join(dest, '..'), { recursive: true });
          cpSync(src, dest);
          copiedFiles++;
        }
        // non-jsonl with an existing destination: destination wins, shadow copy
        // survives in the backup below.
      }
    }
    // Backup IS the removal: move the whole shadow tree out of the live
    // filesystem into a timestamped backup under STATE (pruned from future
    // scans). Nothing is deleted.
    const backupTarget = join(RECLAIM_BACKUP_DIR, stamp, String(i));
    mkdirSync(backupTarget, { recursive: true });
    try {
      renameSync(shadow, join(backupTarget, '$HOME'));
    } catch {
      cpSync(shadow, join(backupTarget, '$HOME'), { recursive: true });
      const { rmSync } = await import('fs');
      rmSync(shadow, { recursive: true, force: true });
    }
    reclaimed++;
    console.log(`reclaimed: ${shadow} → ${backupTarget}`);
  }
  console.log(`done: ${reclaimed} shadow tree(s) retired · ${mergedLines} jsonl line(s) merged · ${copiedFiles} artefact(s) copied · ${skippedDisposable} disposable file(s) dropped · ${backedUpLedger} ledger file(s) preserved only in backup. Backup: ${join(RECLAIM_BACKUP_DIR, stamp)}`);
}

/** One value from the Interceptor skill's preferences.env (the LIFEOS/USER seam copy first, then the skill-dir copy); the process environment wins. */
function interceptorPref(name: string): string {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) return fromEnv;
  for (const p of [
    join(CONFIG_ROOT, 'LIFEOS', 'USER', 'CUSTOMIZATIONS', 'SKILLS', 'Interceptor', 'preferences.env'),
    join(CONFIG_ROOT, 'skills', 'Interceptor', 'preferences.env'),
  ]) {
    if (!existsSync(p)) continue;
    try {
      const m = readFileSync(p, 'utf8').match(new RegExp(`^\\s*(?:export\\s+)?${name}=(?:"([^"\\n]*)"|'([^'\\n]*)'|([^\\s#]*))`, 'm'));
      const v = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
      if (v) return v;
    } catch { /* unreadable prefs: fall through to the fixed list */ }
  }
  return '';
}

function chromeBinary(): string | null {
  // The test profile's own browser choice comes first: INTERCEPTOR_TEST_BROWSER_BIN (a direct path), then the
  // /Applications/<name>.app binary for INTERCEPTOR_TEST_BROWSER; the fixed list below only when neither is set.
  // public issue #2729, @hjbrandt
  const pinnedBin = interceptorPref('INTERCEPTOR_TEST_BROWSER_BIN');
  if (pinnedBin && existsSync(pinnedBin)) return pinnedBin;
  const pinnedName = interceptorPref('INTERCEPTOR_TEST_BROWSER');
  if (pinnedName && !IS_WIN) {
    const app = `/Applications/${pinnedName}.app/Contents/MacOS/${pinnedName}`;
    if (existsSync(app)) return app;
  }
  // Windows gets its own candidate list (public issue #1810, @umair-a11y): none
  // of the macOS/Linux paths can exist there, and Chrome/Brave install under
  // Program Files or LOCALAPPDATA rather than /Applications or /usr/bin.
  const winRoots = IS_WIN
    ? [
        process.env.PROGRAMFILES || 'C:\\Program Files',
        process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)',
        process.env.LOCALAPPDATA || join(HOME, 'AppData', 'Local'),
      ]
    : [];
  const candidates = IS_WIN
    ? winRoots.flatMap(root => [
        join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(root, 'Chromium', 'Application', 'chrome.exe'),
        join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ])
    : [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
        // Google's .deb/.rpm install the stable channel as google-chrome-stable
        // and keep the real binary under /opt; a Chrome-only Linux box with no
        // google-chrome alias got a false "no browser found".
        // public issue #1969, @bytebyrobert
        '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome',
        // Linux Brave (public issue #1496, @waveman2020-sudo): a Brave-only Linux
        // box previously got a false "no browser found".
        '/usr/bin/brave-browser', '/usr/bin/brave-browser-stable',
        // Declarative installs (public PR #1567, @vibecrypto): nix-darwin /
        // Home Manager place GUI apps under /Applications/Nix Apps/.
        '/Applications/Nix Apps/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Nix Apps/Brave Browser.app/Contents/MacOS/Brave Browser',
        // macOS Chromium (public issue #1970, @bytebyrobert): the failure line
        // promised "Chrome/Brave/Chromium" while the list never had Chromium.app;
        // Interceptor's Viewport.ts already probes this path.
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ];
  const found = candidates.find(existsSync);
  if (found) return found;
  // PATH fallback (public PR #1567, @vibecrypto): Nix profiles expose the
  // binary only on PATH (e.g. /run/current-system/sw/bin/google-chrome), and
  // it also covers any distro not matched by the hardcoded candidates.
  // Windows ships the same browsers under different binary names (public issue
  // #1810, @umair-a11y); whichPath() supplies the .exe suffix there.
  // google-chrome-stable / chromium-browser are the distro-packaged names
  // (public issue #1969, @bytebyrobert).
  for (const bin of IS_WIN
    ? ['chrome', 'chromium', 'brave']
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave', 'brave-browser']) {
    const p = whichPath(bin);
    if (p) return p;
  }
  return null;
}

/**
 * Names the resolved identity is still carrying from the shipped scaffold.
 * Resolution-time, not file-time: it asks the same loader every hook asks, so
 * it sees whatever the DA is actually called right now, wherever that came
 * from. Empty when identity.ts is absent or unreadable — this probe never
 * turns a missing module into a defect.
 *
 * public issue #1885, @MatiasBarboza
 */
async function activeScaffoldIdentity(): Promise<string[]> {
  try {
    const idPath = join(CONFIG_ROOT, 'hooks', 'lib', 'identity.ts');
    if (!existsSync(idPath)) return [];
    const { getDAName, getPrincipal, isScaffoldSentinel, unansweredIdentityNames } = await import(idPath);
    // Honours `confirmed = true` (a real name that equals a scaffold default); an older identity.ts lacks it.
    // public PR #2577, @JuckZ
    if (typeof unansweredIdentityNames === 'function') return unansweredIdentityNames();
    if (typeof isScaffoldSentinel !== 'function') return [];
    const hits: string[] = [];
    const da = getDAName();
    if (isScaffoldSentinel(da)) hits.push(`DA name is still "${da}"`);
    const principal = getPrincipal()?.name;
    if (isScaffoldSentinel(principal)) hits.push(`principal name is still "${principal}"`);
    return hits;
  } catch {
    return [];
  }
}

// ── tracked-set scan ─────────────────────────────────────────────────────────

// Extensions that mean "a person or the installer authored this" — the files a
// stray ignore rule must never hide. Folded directories are always kept.
const AUTHORED_EXT = /\.(md|ts|sh|ya?ml|toml|json)$/i;

/**
 * Authored-looking paths that this repo's own ignore rules exclude, grouped by
 * the rule that excluded them. Read-only: `git ls-files --others --ignored`
 * lists what the rules hide (`--directory` folds a wholly-ignored tree such as
 * projects/ into one entry, so the walk stays bounded), `git check-ignore -v`
 * names the rule, and anything matched by one of the installer's own rules
 * (`shipped`) is expected and dropped. Rules from outside the repo (a global
 * excludesFile) are the machine's, not the repo's, and are skipped.
 * Never throws: a git failure comes back as `error`, which the caller reports
 * as broken rather than as a pass.
 *
 * public issue #2318, @abseg
 */
async function scanIgnoredAuthored(root: string, shipped: Set<string>): Promise<
  { error: string } | { hits: Array<{ rule: string; count: number; samples: string[] }> }
> {
  const listed = await run(['git', '-C', root, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
  if (listed.code !== 0) {
    return { error: listed.code === 124 ? `git ls-files timed out after ${PROBE_TIMEOUT_MS / 1000}s in ${root}` : `git ls-files failed (exit ${listed.code}) in ${root}` };
  }
  const candidates = listed.out.split('\0').filter(p => p && (p.endsWith('/') || AUTHORED_EXT.test(p)));
  if (!candidates.length) return { hits: [] };
  const checked = await run(['git', '-C', root, 'check-ignore', '-v', '-z', '--stdin'], PROBE_TIMEOUT_MS, candidates.join('\0') + '\0');
  // check-ignore exits 1 when nothing matched; anything above that is a real failure.
  if (checked.code > 1) {
    return { error: checked.code === 124 ? `git check-ignore timed out after ${PROBE_TIMEOUT_MS / 1000}s in ${root}` : `git check-ignore failed (exit ${checked.code}) in ${root}` };
  }
  const f = checked.out.split('\0');
  const byRule = new Map<string, { count: number; samples: string[] }>();
  for (let i = 0; i + 3 < f.length; i += 4) {
    const [source, line, pattern, path] = [f[i], f[i + 1], f[i + 2], f[i + 3]];
    if (!source || isAbsolute(source) || pattern.startsWith('!') || shipped.has(pattern)) continue;
    const key = `${source}:${line}:${pattern}`;
    const e = byRule.get(key) ?? { count: 0, samples: [] };
    e.count++;
    if (e.samples.length < 3) e.samples.push(path);
    byRule.set(key, e);
  }
  return { hits: [...byRule.entries()].map(([rule, v]) => ({ rule, ...v })).sort((a, b) => b.count - a.count) };
}

/**
 * Git repos Doctor can check: the config root and the USER_DATA root this install
 * links to (LIFEOS/USER resolved), when each is a git top level. Following the link,
 * not the conventional data path, keeps a probe of one install from scanning another.
 */
function trackedSetRoots(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of [CONFIG_ROOT, join(CONFIG_ROOT, 'LIFEOS', 'USER')]) {
    let real = r;
    try { real = realpathSync(r); } catch { continue; }
    if (seen.has(real) || !existsSync(join(real, '.git'))) continue;
    seen.add(real);
    out.push(real);
  }
  return out;
}

// ── capability registry ──────────────────────────────────────────────────────

const CAPS: CapSpec[] = [
  {
    // Identity substitution runs through skills/LifeOS/Tools/RenderIdentity.ts
    // (InstallAll, then the Interview hand-off with --strict), but a
    // skipped step ships a system addressing its owner by a raw
    // PRINCIPAL_NAME-style token with nothing failing. This probe makes that
    // state permanently detectable post-install (public issues #1813, @tzioup;
    // #1817, @catchingknives — G23 covers the release side, this covers the
    // install side). Scope is the MODEL-FACING runtime surfaces only:
    // transcripts (projects/), release staging, and install templates all
    // carry tokens legitimately and must not be scanned.
    id: 'identity-placeholders',
    title: 'Identity placeholders rendered',
    powers: 'the DA knowing who you are — every prompt surface and hook that names you',
    ttlHours: 24 * 7,
    configured: () => true, // every install must have run substitution
    probeOffline: async () => {
      // Sibling defect, same root cause: substitution can be complete while the
      // Interview never ran, leaving the scaffold's own values ("Aria", "Your
      // Name") as the ACTIVE resolved identity. No token survives for the scan
      // below to find, and the system addresses its owner by a placeholder name.
      // public issue #1885, @MatiasBarboza
      const scaffold = await activeScaffoldIdentity();
      const enginePath = join(CONFIG_ROOT, 'skills', 'LifeOS', 'Tools', 'InstallEngine.ts');
      try {
        const { checkSurvivingPlaceholders } = await import(enginePath);
        const roots = [
          join(CONFIG_ROOT, 'hooks'), join(CONFIG_ROOT, 'commands'), join(CONFIG_ROOT, 'agents'),
          join(LIFEOS_DIR, 'ALGORITHM'), join(LIFEOS_DIR, 'CONSTITUTION.md'),
          join(CONFIG_ROOT, 'CLAUDE.md'), join(CONFIG_ROOT, 'settings.json'),
        ];
        let total = 0;
        const sites: Array<{ file: string; placeholder: string }> = [];
        for (const root of roots) {
          const r = checkSurvivingPlaceholders(root);
          total += r.total;
          sites.push(...r.files);
        }
        if (total === 0) {
          return scaffold.length
            ? { ok: false, detail: `never-interviewed scaffold identity active — ${scaffold.join(', ')}; placeholders are rendered but the Interview never replaced the shipped defaults` }
            : { ok: true, detail: 'no surviving identity placeholders on model-facing surfaces' };
        }
        const sample = sites.slice(0, 3).map((f) => `${f.placeholder} in ${f.file}`).join('; ');
        const scaffoldNote = scaffold.length ? ` Also: never-interviewed scaffold identity active — ${scaffold.join(', ')}.` : '';
        return { ok: false, detail: `${total} unrendered identity placeholder(s) across ${sites.length} site(s) — substitution never ran or was mis-rooted. E.g. ${sample}.${scaffoldNote}` };
      } catch (e) {
        // A probe that could not run is not a pass. This branch returned
        // ok:true "check unavailable", so a Doctor probing the wrong tree (a
        // mis-rooted CLAUDE_CONFIG_DIR, #1974) reported the identity surface
        // green without ever scanning it. Name the resolved path so the
        // mis-root is diagnosable from the detail line alone.
        // public issue #2026, @ebrett
        const why = existsSync(enginePath)
          ? `InstallEngine present at ${enginePath} but the scan threw: ${String(e).split('\n')[0]}`
          : `InstallEngine not found at ${enginePath}`;
        const scaffoldNote = scaffold.length ? ` Also: never-interviewed scaffold identity active — ${scaffold.join(', ')}.` : '';
        return {
          ok: false,
          detail: `placeholder scan could not run — ${why}. Doctor is probing config root ${CONFIG_ROOT}; if that is not your install, the root is mis-resolved.${scaffoldNote}`,
          fixCmd: 'check that CLAUDE_CONFIG_DIR (or LIFEOS_SKILLS_DIR) points at the real install root, then re-run Setup (skills/LifeOS/Intents/Setup.md) so skills/LifeOS/Tools/InstallEngine.ts lands; then: bun LIFEOS/TOOLS/Doctor.ts',
        };
      }
    },
    // The remediation is the one identity renderer. A hand-built substituteTree over the config root
    // once rewrote the installer with this machine's identity (public issue #1852, @DRAZY);
    // RenderIdentity skips skills/LifeOS/{install,Tools,Intents} and gates on these same roots.
    fixCmd: 'bun <configRoot>/skills/LifeOS/Tools/RenderIdentity.ts --apply --strict',
  },
  {
    id: 'shadow-home',
    title: 'Orphaned memory (shadow-$HOME trees)',
    powers: 'the learning loop, satisfaction ratings, failure capture',
    ttlHours: 24 * 7,
    configured: () => true, // every upgraded install could carry them
    probeOffline: async () => {
      const { found: shadows, incomplete, skipped } = await searchShadowHomeDirs();
      const skippedNote = skipped.length ? `; skipped ${skipped.length} unreadable folder(s) owned by another user: ${skipped.join(', ')}` : '';
      // Fail closed: an unfinished search cannot claim "none on disk".
      if (incomplete.length) {
        return { ok: false, detail: `shadow-$HOME search incomplete (timed out or could not run) under ${incomplete.join(', ')}; status unknown${shadows.length ? `; ${shadows.length} found so far` : ''}${skippedNote}` };
      }
      if (!shadows.length) return { ok: true, detail: `${skipped.length ? 'no shadow-$HOME trees in the folders searched' : 'no shadow-$HOME trees on disk'}${skippedNote}` };
      const files = countShadowMemoryFiles(shadows);
      return {
        ok: false,
        detail: `${shadows.length} shadow tree(s) holding ${files} orphaned memory file(s) — written by a pre-#1451 install and invisible to MemoryRetriever${skippedNote}`,
      };
    },
    fixCmd: 'bun <configRoot>/LIFEOS/TOOLS/Doctor.ts --reclaim',
  },
  {
    // A backup can report OK while a stray ignore rule (a bare `lib/`, `*secret*`)
    // keeps authored files out of every commit. The installer's own rules are narrow,
    // so this catches the ones a user adds later. Detect-and-warn only: Doctor never
    // exits non-zero, and ack/decline silence a deliberate exclusion.
    // public issue #2318, @abseg
    id: 'tracked-set',
    title: 'Authored files hidden from git by ignore rules',
    powers: 'the config-root and USER-data backups actually holding your hooks, skills, and notes',
    ttlHours: 24 * 7,
    configured: () => which('git') && trackedSetRoots().length > 0,
    offWhenUnconfigured: 'no git repo at the config root or the USER-data root (or git is not on PATH) — nothing to check',
    probeOffline: async () => {
      const enginePath = join(CONFIG_ROOT, 'skills', 'LifeOS', 'Tools', 'InstallEngine.ts');
      const shipped = new Set<string>();
      try {
        const eng = await import(enginePath);
        const lines: string[] = [...eng.CONFIG_ROOT_GITIGNORE_RULES, ...String(eng.USER_DATA_GITIGNORE).split('\n')];
        for (const l of lines) { const t = l.trim(); if (t && !t.startsWith('#')) shipped.add(t); }
      } catch (e) {
        // Without the installer's rule list every shipped rule would read as a stray one.
        return { ok: false, detail: `cannot tell the installer's own ignore rules from added ones — InstallEngine ${existsSync(enginePath) ? 'failed to load: ' + String(e).split('\n')[0] : 'not found'} at ${enginePath}` };
      }
      const problems: string[] = [];
      for (const root of trackedSetRoots()) {
        const r = await scanIgnoredAuthored(root, shipped);
        if ('error' in r) { problems.push(`${r.error}; status unknown`); continue; }
        if (!r.hits.length) continue;
        const total = r.hits.reduce((n, h) => n + h.count, 0);
        const rules = r.hits.slice(0, 5).map(h => `${h.rule} (${h.count}: ${h.samples.join(', ')})`).join('; ');
        problems.push(`${root}: ${total} path(s) hidden by ${r.hits.length} rule(s) — ${rules}${r.hits.length > 5 ? `; and ${r.hits.length - 5} more rule(s)` : ''}`);
      }
      return problems.length
        ? { ok: false, detail: problems.join(' | ') }
        : { ok: true, detail: 'no authored files hidden by ignore rules beyond the installer\'s own' };
    },
    fixCmd: 'check the rule with: git -C <root> check-ignore -v <path>; then add a "!" re-include or narrow the rule in that .gitignore. If the exclusion is deliberate: bun <configRoot>/LIFEOS/TOOLS/Doctor.ts ack',
  },
  {
    // 8.x guards commits and pushes in git itself: the pre-commit hook refuses a plaintext env
    // file and scans for leaked secrets, the pre-push hook refuses a push to a public repo. They
    // only exist where `Secrets.ts install-hook` put them, and git ignores them if core.hooksPath
    // points at another directory, so an upgraded install can have no guard at all with nothing
    // failing. Report-only: Doctor never installs a hook, and the fix is the one command below.
    // public issue #2425, @udeepji
    id: 'git-hooks',
    title: 'Git commit/push guards installed',
    powers: 'refusing a commit that carries secrets and a push to a public repo from the config root',
    ttlHours: 24 * 7,
    configured: () => which('git') && existsSync(join(CONFIG_ROOT, '.git')),
    offWhenUnconfigured: 'no git repo at the config root (or git is not on PATH) — no commit or push hooks to check',
    probeOffline: async () => {
      const git = (...a: string[]) => run(['git', '-C', CONFIG_ROOT, ...a]);
      const [effective, common, configured] = await Promise.all([git('rev-parse', '--git-path', 'hooks'), git('rev-parse', '--git-common-dir'), git('config', '--get', 'core.hooksPath')]);
      // Fail closed: if git cannot say where hooks live, no hook can be proven installed.
      if (effective.code !== 0 || !effective.out || common.code !== 0 || !common.out) {
        return { ok: false, detail: `git could not report the hooks directory of ${CONFIG_ROOT} (exit ${effective.code === 0 ? common.code : effective.code}); hook installation unknown` };
      }
      const hooksDir = resolve(CONFIG_ROOT, effective.out);
      const defaultDir = resolve(CONFIG_ROOT, common.out, 'hooks');
      const redirected = configured.code === 0 && !!configured.out && hooksDir !== defaultDir;
      const problems: string[] = [];
      for (const [name, marker] of [['pre-commit', 'lifeos-secrets-guard'], ['pre-push', 'lifeos-pre-push']] as const) {
        const file = join(hooksDir, name);
        if (!existsSync(file)) { problems.push(`no ${name} hook in ${hooksDir}`); continue; }
        let body = '';
        try { body = readFileSync(file, 'utf8'); } catch { problems.push(`${name} hook in ${hooksDir} is unreadable`); continue; }
        if (!body.includes(marker)) { problems.push(`${name} hook in ${hooksDir} is not the LifeOS guard (no ${marker} marker)`); continue; }
        // git skips a hook that is not executable; the Unix exec bit has no meaning on NTFS.
        if (!IS_WIN) {
          let mode = 0;
          try { mode = statSync(file).mode; } catch {}
          if (!(mode & 0o111)) problems.push(`${name} hook in ${hooksDir} is not executable, so git skips it`);
        }
      }
      if (!problems.length) {
        return { ok: true, detail: `pre-commit and pre-push guards installed in ${hooksDir}${redirected ? ` (core.hooksPath = ${configured.out})` : ''}` };
      }
      const where = redirected
        ? `core.hooksPath is set to ${configured.out}, so git runs hooks from ${hooksDir} and ignores ${defaultDir}; `
        : '';
      const install = `bun ${join(CONFIG_ROOT, 'LIFEOS', 'TOOLS', 'Secrets.ts')} install-hook`;
      // fixCmd matches what install-hook itself prints when it refuses a redirect: public issue #2650, PR #2651, @pareidox
      return {
        ok: false,
        detail: `${where}${problems.join('; ')}`,
        fixCmd: redirected
          ? `install-hook refuses (exit 2) while core.hooksPath sends git away from ${defaultDir}: run git -C "${CONFIG_ROOT}" config --local core.hooksPath .git/hooks (a local value overrides a global one), then ${install}; or copy the pre-commit and pre-push hooks from ${join(CONFIG_ROOT, 'LIFEOS', 'TOOLS', 'githooks')} into ${hooksDir} and chmod +x them`
          : install,
      };
    },
    fixCmd: 'bun <configRoot>/LIFEOS/TOOLS/Secrets.ts install-hook',
  },
  {
    // The installer once created the USER link and never MEMORY, so the first
    // recursive mkdir turned LIFEOS/MEMORY into a real directory inside the
    // system tree: writes landed there, the real archive sat unreachable, and
    // every layer stayed green. Link creation is fixed (0ab4d399d); this is the
    // detector for installs born before it. Adapted from the reporter's patch.
    // public issue #1972, @willhern829 (migrate-form fixCmd: @spazbg)
    id: 'userdata-mounts',
    title: 'USER-data mounts (USER + MEMORY symlinks)',
    powers: 'every read and write of identity, TELOS, knowledge, work history and observability',
    ttlHours: 24 * 7,
    configured: () => true, // both mounts are structural; absence is broken, not unconfigured
    probeOffline: async () => {
      const real = (p: string): string | null => { try { return realpathSync(p); } catch { return null; } };
      // userDataRoot() honors LIFEOS_CONFIG_DIR. When that override resolves back
      // INSIDE the harness tree, "expected" equals the live path and the compare
      // below is a tautology that passes on a broken mount — the same self-link
      // LinkUser.ts refuses. Ignore the override and check the conventional root.
      let dataRoot = userDataRoot();
      const lifeosReal = real(LIFEOS_DIR) ?? LIFEOS_DIR;
      const rootReal = real(dataRoot) ?? dataRoot;
      // Both the resolved and the lexical tree root: a not-yet-created target
      // under a symlinked prefix (/var on macOS) only matches the lexical form.
      const selfLink = [lifeosReal, LIFEOS_DIR].some(root => rootReal === root || rootReal.startsWith(root + '/'));
      if (selfLink) dataRoot = join(HOME, '.config', 'LIFEOS', 'USER');
      const broken: string[] = [];
      const fixes: string[] = [];
      for (const name of ['USER', 'MEMORY']) {
        const live = join(LIFEOS_DIR, name);
        const expected = name === 'USER' ? dataRoot : join(dataRoot, 'MEMORY');
        let st: ReturnType<typeof lstatSync>;
        try { st = lstatSync(live); } catch { broken.push(`${name}: missing (expected a symlink → ${expected})`); continue; }
        if (!st.isSymbolicLink()) {
          let stranded = 0;
          try { for (const _ of walkFiles(live)) stranded++; } catch {}
          const targetExists = existsSync(expected);
          broken.push(`${name}: real directory, not a symlink — ${stranded} file(s) stranded in the system tree while ${expected} ${targetExists ? 'sits unreachable' : 'was never created'}`);
          // A born-broken install holds the ONLY copy in the real directory:
          // moving it aside and linking to a never-created target leaves a
          // dangling link, so the target-absent population gets the migrating
          // form. Both are one compound command — a hook write landing between
          // the mv and the ln recreates the directory and ln fails EEXIST.
          fixes.push(targetExists
            ? `mv ${live} ${live}.misplaced-$(date +%Y%m%d) && ln -s ${expected} ${live}   # then diff the .misplaced copy against ${expected} before discarding`
            : `mv ${live} ${expected} && ln -s ${expected} ${live}`);
          continue;
        }
        const actual = real(live);
        if (!actual) { broken.push(`${name}: dangling symlink → ${readlinkSync(live)}`); continue; }
        const canonical = real(expected);
        if (!canonical) { broken.push(`${name}: link target ${expected} does not exist`); continue; }
        if (actual !== canonical) broken.push(`${name}: resolves to ${actual}, expected ${canonical}`);
      }
      if (!broken.length) return { ok: true, detail: `USER → ${dataRoot}, MEMORY → ${join(dataRoot, 'MEMORY')}` };
      return {
        ok: false,
        detail: broken.join('; ') + (selfLink ? ' (LIFEOS_CONFIG_DIR resolves inside the harness tree — ignored)' : ''),
        fixCmd: fixes.length ? `stop the LifeOS launch agents first, then: ${fixes.join(' ; ')}` : undefined,
      };
    },
    // Move or relink, never delete: whatever landed in a real directory is real
    // runtime state, and the operator should diff it before discarding it.
    fixCmd: 'stop the LifeOS launch agents, then relink: ln -sfn <configDir>/USER <configRoot>/LIFEOS/USER && ln -sfn <configDir>/USER/MEMORY <configRoot>/LIFEOS/MEMORY (default configDir: ~/.config/LIFEOS)',
  },
  {
    id: 'codex',
    title: 'Cross-vendor audit (codex CLI)',
    powers: 'independent second-vendor review on high-impact work',
    ttlHours: 24 * 7,
    configured: () => which('codex') || existsSync(join(HOME, '.codex')),
    probeOffline: async () => {
      if (!which('codex')) return { ok: false, detail: 'codex binary not on PATH' };
      const authed = existsSync(join(HOME, '.codex', 'auth.json'));
      return authed
        ? { ok: true, detail: 'binary present, auth file present' }
        : { ok: false, detail: 'binary present but not logged in (~/.codex/auth.json missing)' };
    },
    fixCmd: 'bun install -g @openai/codex && codex login',
  },
  {
    // public discussion #3144, @MaswekGit: Doctor read every capability live while Research ran on one vendor, because
    // nothing listed its engines. This lists the ones configured on this machine (a key or a signed-in CLI) and makes
    // no live call: a call per vendor would spend quota on every Doctor run. Claude's own web search is always there,
    // so the row is off, never broken, while it is the only engine: Research is optional (skills/Research/Setup.md).
    id: 'research-engines',
    title: 'Research engines',
    powers: 'Research runs that ask more than one vendor (Standard depth and deeper)',
    ttlHours: 24,
    configured: () => researchEngines().some((e) => e.configured && e.name !== 'Claude'),
    offWhenUnconfigured: `off — Research: 1 of ${researchEngines().length} engines configured (Claude web search only), so every depth reads one vendor. To add one: set PERPLEXITY_API_KEY, sign in the Gemini CLI (or set GOOGLE_API_KEY), or run codex login (skills/Research/Setup.md)`,
    probeOffline: async () => {
      const engines = researchEngines();
      const on = engines.filter((e) => e.configured).map((e) => e.name);
      const missing = engines.filter((e) => !e.configured).map((e) => `${e.name} (${e.needs})`);
      return {
        ok: on.length >= 2,
        detail: `Research: ${on.length} of ${engines.length} engines configured (${on.join(', ')})` + (missing.length ? `; not configured: ${missing.join(', ')}` : '') + '; configuration only, no live call',
      };
    },
    fixCmd: 'add an engine per skills/Research/Setup.md (PERPLEXITY_API_KEY, the Gemini CLI or GOOGLE_API_KEY, codex login), then: bun LIFEOS/TOOLS/Doctor.ts',
  },
  {
    id: 'interceptor',
    title: 'Browser verification (Interceptor)',
    powers: 'real-browser verification of all web/UI claims',
    ttlHours: 24 * 7,
    configured: () => true, // ships with LifeOS; a missing browser is broken, not unconfigured
    probeOffline: async () => {
      const skill = existsSync(join(CONFIG_ROOT, 'skills', 'Interceptor', 'SKILL.md'));
      if (!skill) return { ok: false, detail: 'Interceptor skill not installed' };
      const browser = chromeBinary();
      if (!browser) return { ok: false, detail: 'no Chrome/Brave/Chromium binary found' };
      // Skill files + a browser binary are necessary, not sufficient (public
      // issue #1499, @waveman2020-sudo): the skill's own PreflightIsolation gate
      // also needs the interceptor CLI/daemon and a pinned test-profile context.
      // Report "live" only when the runtime setup exists; otherwise say exactly
      // what one-time setup is missing instead of a false green.
      const cli = which('interceptor') || existsSync(join(HOME, 'Projects', 'interceptor'));
      // The seam copy under LIFEOS/USER is what every real consumer sources (the
      // skill Intents and Tools/EnsureTestProfile.sh); the skill-dir copy is a
      // fallback for installs that never moved it. Match `export FOO=` and quoted
      // values too — the canonical seam file writes `export FOO="<uuid>"`, which
      // the old anchored regex missed, reporting red on a working setup.
      // public issue #1775, @bnkath2o
      const prefsCandidates = [
        join(CONFIG_ROOT, 'LIFEOS', 'USER', 'CUSTOMIZATIONS', 'SKILLS', 'Interceptor', 'preferences.env'),
        join(CONFIG_ROOT, 'skills', 'Interceptor', 'preferences.env'),
      ];
      const prefsPath = prefsCandidates.find((p) => existsSync(p));
      const hasContext = !!prefsPath &&
        /^\s*(?:export\s+)?INTERCEPTOR_TEST_CONTEXT_ID=["']?\S/m.test(readFileSync(prefsPath, 'utf8'));
      if (!cli || !hasContext) {
        const missing = [
          !cli ? 'interceptor CLI/daemon (repo not cloned, binary not on PATH)' : null,
          !hasContext ? 'pinned test-profile context (INTERCEPTOR_TEST_CONTEXT_ID in preferences.env)' : null,
        ].filter(Boolean).join('; ');
        return { ok: false, detail: `skill + browser present, but runtime setup incomplete: ${missing}` };
      }
      // Windows paths separate on '\' (public issue #1810, @umair-a11y) — a
      // '/' split there would print the whole path instead of the binary name.
      const browserName = IS_WIN ? browser.split('\\').pop() : browser.split('/').pop();
      return { ok: true, detail: `skill, browser (${browserName}), CLI, and test-profile context all present` };
    },
    fixCmd: 'run the Interceptor skill setup (clone repo, install extension, pin INTERCEPTOR_TEST_CONTEXT_ID), then re-run: bun LIFEOS/TOOLS/Doctor.ts',
  },
  {
    id: 'cloudflare',
    title: 'Scheduled cloud flows (Cloudflare/cf)',
    powers: 'Workflows scheduled flows and Worker deploys',
    ttlHours: 24,
    configured: () => !!envKey('CLOUDFLARE_API_TOKEN') || existsSync(join(HOME, '.wrangler')) || which('cf') || which('wrangler'),
    probeOffline: async () => {
      const hasToken = !!envKey('CLOUDFLARE_API_TOKEN');
      const hasCf = which('cf') || which('wrangler') || which('bunx');
      if (!hasCf) return { ok: false, detail: 'cf not available (install the cf CLI)' };
      return hasToken
        ? { ok: true, detail: 'CLOUDFLARE_API_TOKEN set, cf reachable' }
        : { ok: false, detail: 'no CLOUDFLARE_API_TOKEN in env or .env' };
    },
    probeNetwork: async () => {
      // The token lives in <configRoot>/.env, which a child process does not read
      // (Bun loads .env from the working directory only), so run() hands it over
      // explicitly. Only an already-installed cf or wrangler gets it: `bunx wrangler`
      // may download a package first, and a downloaded package never receives a secret.
      // public issue #2422, @jacobo-ortiz
      const token = envKey('CLOUDFLARE_API_TOKEN');
      const cmd = which('cf') ? ['cf', 'auth', 'whoami'] : which('wrangler') ? ['wrangler', 'whoami'] : null;
      if (!cmd) {
        // Untested is never a pass (Verification rule 9): a dead token must not read green here.
        return { ok: false, detail: 'token not tested — neither cf nor wrangler is on PATH, and the token is never handed to a bunx download (install the cf CLI to test it)' };
      }
      const r = await run(cmd, PROBE_TIMEOUT_MS, undefined, token ? { CLOUDFLARE_API_TOKEN: token } : undefined);
      return r.code === 0
        ? { ok: true, detail: 'cf auth OK' }
        : { ok: false, detail: 'cf auth check failed (token invalid or expired)' };
    },
    fixCmd: 'add CLOUDFLARE_API_TOKEN to <configRoot>/.env, then: bun LIFEOS/TOOLS/Doctor.ts --network',
  },
  {
    // A token that deploys Workers but lacks Workers AI fails every judgment-layer call open with HTTP 401, silently.
    // public issue #2446, @IvanLeontev-stack; public PR #2563, @hjbrandt
    id: 'assay-engine',
    title: "Assay's judgment layer (Workers AI engine)",
    powers: 'typed judgment questions: eval judges, recall ranking, Errata triage',
    ttlHours: 24,
    configured: () => !!envKey('CLOUDFLARE_ACCOUNT_ID') && !!envKey('CLOUDFLARE_API_TOKEN'),
    // The judgment layer is optional (Setup/Glance.md): without its keys every caller fails open, which is a supported install.
    offWhenUnconfigured: 'off — CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN is not set, so judgment-layer calls fail open. To turn it on: see LIFEOS/DOCUMENTATION/Setup/Glance.md',
    probeOffline: async () => {
      const missing = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'].filter((k) => !envKey(k));
      return missing.length
        ? { ok: false, detail: `${missing.join(' and ')} not set (env or .env)` }
        : { ok: true, detail: 'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN set' };
    },
    probeNetwork: async () => {
      // One fixed public sentence through ask() with the registered "probe" caller, the path of
      // `bun LIFEOS/ASSAY/Engine.ts probe`; only Assay itself may call the raw engine.
      const { engineProbeFailed, engineProbePassed } = await import('./lib/EngineProbe');
      try {
        const { ask } = await import('../ASSAY/Assay');
        const r = await ask('The deploy finished and every test passed.', { urgent: { type: 'noul', instructions: 'Does this message express urgency?' } }, { caller: 'probe', timeoutMs: PROBE_TIMEOUT_MS });
        return engineProbePassed(r);
      } catch (e) {
        return engineProbeFailed(e);
      }
    },
    fixCmd: 'set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in <configRoot>/.env (LIFEOS/DOCUMENTATION/Setup/Glance.md), then: bun LIFEOS/TOOLS/Doctor.ts --network',
  },
  {
    // public issue #2780, @jeroensangers: every pager text (SchedulerWatch freeze alarms, CloudPager site pages) goes through
    // Relay's own-number channel; without it each alarm failed into a stderr line while Doctor reported the install healthy.
    id: 'pager',
    title: 'Pager texts (own-line alarms)',
    powers: 'scheduler-freeze alarms and cloud site-health pages texted to your own number',
    ttlHours: 24,
    configured: () => pagerDoctor(pagerChannel(), null).configured,
    offWhenUnconfigured: PAGER_OFF_DETAIL,
    probeOffline: async () => {
      const r = pagerDoctor(pagerChannel(), readPagerFailure());
      return { ok: r.ok, detail: r.detail };
    },
    fixCmd: 'check Relay (its bridge config and send path), then: bun LIFEOS/TOOLS/Doctor.ts',
  },
  {
    id: 'voice',
    title: 'Voice notifications (ElevenLabs)',
    powers: 'spoken notifications via the Pulse voice server',
    ttlHours: 24,
    configured: () => !!envKey('ELEVENLABS_API_KEY'),
    // No voice key is a supported install: notifications stay silent and nothing errors (ISA 20261014-lifeos-installer ISC-21).
    offWhenUnconfigured: 'off — no ELEVENLABS_API_KEY, so notifications are silent. To turn voice on: bun LIFEOS/TOOLS/Secrets.ts set ELEVENLABS_API_KEY, and set voice_id under [da.voices.main] in LIFEOS_CONFIG.toml',
    probeOffline: async () => {
      if (!envKey('ELEVENLABS_API_KEY')) return { ok: false, detail: 'ELEVENLABS_API_KEY is not set (env or .env)' };
      return { ok: true, detail: 'ELEVENLABS_API_KEY configured' };
    },
    probeNetwork: async () => {
      const key = envKey('ELEVENLABS_API_KEY');
      if (!key) return { ok: false, detail: 'ELEVENLABS_API_KEY is not set (env or .env)' };
      // Probe the TTS endpoint itself, the exact path notifications use: a
      // one-word synthesis in the DA's main voice. Cost is negligible, and only
      // opted-in configured installs run it.
      try {
        const { elevenSpeak } = await import('./ElevenTTS');
        const { CROSS_VENDOR } = await import('./models');
        const audio = await elevenSpeak('ok', { voice: 'main', model: CROSS_VENDOR.elevenFast, apiKey: key, timeoutMs: PROBE_TIMEOUT_MS });
        return { ok: true, detail: `TTS round-trip OK (${audio.byteLength} bytes of audio on the notification path)` };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes('voice_id')) {
          return { ok: false, detail: `key set but no ElevenLabs voice configured — ${msg}`, fixCmd: 'set voice_id under [da.voices.main] in LIFEOS_CONFIG.toml, then: bun LIFEOS/TOOLS/Doctor.ts --network' };
        }
        const status = msg.match(/ElevenLabs API error: (\d{3})/)?.[1];
        if (status === '401' || status === '403') return { ok: false, detail: `ElevenLabs rejected the request (${status}) — ELEVENLABS_API_KEY is invalid, revoked, out of quota or missing the text-to-speech permission` };
        if (status === '402') return { ok: false, detail: 'ElevenLabs credit exhausted (402) — top up at elevenlabs.io, key and voice are fine' };
        if (status) return { ok: false, detail: `TTS failed (${status}): ${msg.slice(0, 120)}` };
        return { ok: false, detail: `ElevenLabs unreachable (offline or timeout): ${msg.slice(0, 120)}` };
      }
    },
    fixCmd: 'set ELEVENLABS_API_KEY in <configRoot>/.env',
  },

  // ── external binaries shipped code shells out to ───────────────────────────
  // Each of these is spawned directly by shipped code, so absence is "broken",
  // not "unconfigured" — hence configured: () => true. They stay honest about
  // what absence actually costs: `gh` fails outright, the rest degrade.
  // public PR #1660 and #1661, @elhoim
  {
    id: 'ripgrep',
    title: 'Fast filesystem search (ripgrep)',
    powers: 'ContextSearch queries, work sweeps, and the model-drift scan',
    ttlHours: 24 * 7,
    configured: () => true, // shipped code shells out to `rg`; absence is broken, not unconfigured
    probeOffline: async () => probeLive({ bin: 'rg' }),
    fixCmd: installHint('rg', 'brew install ripgrep  (Linux: sudo apt-get install ripgrep)'),
  },
  // AD-3 (LifeosSystemArchitecture.md) and the identity template tell the model to prefer fd, bat and eza in shell
  // work, and native builds route search through Bash with rg and fd. A missing one fails quietly: `fd … 2>/dev/null`
  // prints nothing and the session concludes a file does not exist. Probed like rg so absence shows (public issue
  // #3261, @gjaworski86). fd skips symlinks without -L, and LIFEOS/USER is one, so search under LIFEOS/ with `fd -L`.
  {
    id: 'fd',
    title: 'Fast file finding (fd)',
    powers: 'shell file search the model is told to prefer over find (AD-3); under LIFEOS/ use fd -L, since LIFEOS/USER is a symlink',
    ttlHours: 24 * 7,
    configured: () => true, // the model is told to shell out to `fd`; absence is broken, not unconfigured
    probeOffline: async () => probeLive({ bin: 'fd' }),
    fixCmd: installHint('fd', 'brew install fd  (Linux: sudo apt-get install fd-find, then link fdfind to fd on PATH)'),
  },
  {
    id: 'bat',
    title: 'File viewing (bat)',
    powers: 'shell file reads the model is told to prefer over cat (AD-3)',
    ttlHours: 24 * 7,
    configured: () => true,
    probeOffline: async () => probeLive({ bin: 'bat' }),
    fixCmd: installHint('bat', 'brew install bat  (Linux: sudo apt-get install bat, then link batcat to bat on PATH)'),
  },
  {
    id: 'eza',
    title: 'Directory listing (eza)',
    powers: 'shell directory listings the model is told to prefer over ls (AD-3)',
    ttlHours: 24 * 7,
    configured: () => true,
    probeOffline: async () => probeLive({ bin: 'eza' }),
    fixCmd: installHint('eza', 'brew install eza  (Linux: sudo apt-get install eza)'),
  },
  {
    id: 'imagemagick',
    title: 'Image inspection (ImageMagick)',
    powers: "Interceptor's blank-frame guard, measured zoom, and Art composition",
    ttlHours: 24 * 7,
    configured: () => true, // the capture guard and Art both shell out to `magick`
    probeOffline: async () => probeLive({ bin: 'magick' }),
    fixCmd: installHint('magick', 'brew install imagemagick  (Linux: sudo apt-get install imagemagick)'),
  },
  {
    id: 'gh',
    title: 'Work system of record (GitHub CLI)',
    powers: 'work capture, sweeps, commitments, and the Pulse Work tab',
    ttlHours: 24 * 7,
    configured: () => true, // WorkSweep/CommitmentSweep/Pulse spawn `gh` with no fallback
    probeOffline: async () => probeLive({ bin: 'gh' }),
    fixCmd: installHint('gh', 'brew install gh && gh auth login  (Linux: see cli.github.com)', process.platform, 'gh auth login'),
  },
  {
    id: 'ffmpeg',
    title: 'Audio/video processing (ffmpeg)',
    powers: 'AudioEditor, transcript splitting, Conveyor renders, Interceptor zoom fallback',
    ttlHours: 24 * 7,
    configured: () => true, // SplitAndTranscribe and AudioEditor spawn `ffmpeg` directly; ffmpeg needs single-dash -version
    probeOffline: async () => probeLive({ bin: 'ffmpeg', versionArgs: ['-version'] }),
    fixCmd: installHint('ffmpeg', 'brew install ffmpeg  (Linux: sudo apt-get install ffmpeg)'),
  },
  {
    id: 'ytdlp',
    title: 'YouTube ingestion (yt-dlp)',
    powers: "the Feed YouTube source and the Upgrade skill's channel scan",
    ttlHours: 24 * 7,
    configured: () => true,
    // public issue #2066, @BS-WS04: yt-dlp is date-versioned and rots against YouTube; detect staleness > 180 days
    probeOffline: async () => probeLive({ bin: 'yt-dlp', staleAfterDays: 180 }),
    fixCmd: installHint('yt-dlp', 'brew install yt-dlp  (Linux: sudo apt-get install yt-dlp)'), // public issue #2531, @flashrollin
  },
  {
    id: 'fabric',
    title: 'Prompt patterns (fabric)',
    powers: "YouTube transcript fetch (fabric -y) and URL fallback (-u); Fabric patterns run natively without it",
    ttlHours: 24 * 7,
    configured: () => true,
    // public PR #2153 (issue #2152), @NAmorim: Homebrew installs this project as
    // `fabric-ai` (the `fabric` formula is an unrelated Python SSH tool). Callers
    // exec `fabric` (GetTranscript.ts, HookBridge.ts), so fabric-ai alone is still
    // broken for them: say how to fix it rather than report live.
    probeOffline: async () =>
      !which('fabric') && which('fabric-ai')
        ? { ok: false, detail: 'fabric-ai on PATH but callers run `fabric` — link it: ln -s "$(command -v fabric-ai)" ~/.local/bin/fabric' }
        : probeLive({ bin: 'fabric' }),
    fixCmd: 'brew install fabric-ai, then link it as `fabric` (not `brew install fabric`, an unrelated Python SSH tool)',
  },
  {
    id: 'jq',
    title: 'JSON in shell hooks (jq)',
    powers: 'hook-side JSON parsing, including the command-compression rewrite',
    ttlHours: 24 * 7,
    configured: () => true,
    probeOffline: async () => probeLive({ bin: 'jq' }),
    fixCmd: installHint('jq', 'brew install jq  (Linux: sudo apt-get install jq)'),
  },
  {
    id: 'hook-interpreters',
    title: 'Hook interpreter resolution',
    powers: 'every hook registered in settings.json — enforcement, injection, gates',
    ttlHours: 24 * 7,
    configured: () => existsSync(join(CONFIG_ROOT, 'settings.json')),
    probeOffline: async () => {
      // A hook whose interpreter can't be resolved fails as `env: bun: No such
      // file or directory` on stderr and is otherwise INVISIBLE — the gate just
      // stops gating (public issue #1600, @cristbc). Writing a resolved PATH into
      // settings.json was rejected: that PATH would then apply to every session
      // Bash call. Reporting it is the fix.
      const problems = hookInterpreterProblems();
      if (!problems.length) return { ok: true, detail: 'every registered hook resolves its interpreter' };
      return { ok: false, detail: problems.join('; ') };
    },
    fixCmd: 'bun <configRoot>/LIFEOS/TOOLS/Doctor.ts --hooks   # per-hook detail and remediation',
  },
];

/**
 * Resolve the interpreter of every hook command registered in settings.json.
 *
 * Two registration shapes, two failure modes:
 *   - explicit  (`bun /path/x.hook.ts`) → the named interpreter must be on PATH
 *   - bare      (`/path/x.hook.ts`)     → exec needs BOTH the execute bit and a
 *                                         `#!` line, and the shebang's own
 *                                         interpreter must resolve
 * Returns one short string per broken hook; empty array means all resolve.
 */
/** Expand hook paths with `~`, `$VAR`, `${VAR}` or a `${VAR:-default}` path. */
function expandPath(p: string): string {
  return p
    .replace(/^~(?=\/|$)/, HOME)
    .replace(/\$\{([A-Za-z_]\w*)(?::-((?:\$\{[A-Za-z_]\w*\}|[^{}])*))?\}|\$([A-Za-z_]\w*)/g, (match, braced: string | undefined, fallback: string | undefined, bare: string) => {
      const name = braced ?? bare;
      const value = process.env[name];
      if (fallback !== undefined) return value || expandPath(fallback);
      // Claude Code supplies these at hook time; Doctor's own env may not have
      // them, and both point at the install root here.
      if (name === 'CLAUDE_PROJECT_DIR' || name === 'CLAUDE_CONFIG_DIR') {
        return value || CONFIG_ROOT;
      }
      return value ?? match;
    });
}

// ── inline-shell hook commands (public issue #2427, @udeepji) ────────────────
// A hook's `command` is run by a shell, so it may be a snippet (`if [ -f x ]; then bun y.ts; fi`,
// `FOO=1 bun x.ts`, `(cd d && bun y.ts)`), not just `<interpreter> <script>`. Splitting such a
// snippet on whitespace and looking its first word up on PATH reports `if: not on PATH`.
// Shell syntax is checked by PARSING it with `sh -n` (reads the command, never runs it).

/** Leading `VAR=value` assignments (value bare, "double" or 'single' quoted), each followed by space or end. */
const ASSIGNMENT_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)(?:\s+|$))+/;
/** First words that start a shell compound command rather than name a program. */
const SHELL_COMPOUND_START = new Set(['if', 'case', 'for', 'while', 'until', '{', '!', '[[']);
/** Shell builtins with no binary on PATH on every platform; a snippet may legitimately start with one. */
const SHELL_BUILTINS = new Set([
  'cd', 'export', 'source', '.', ':', 'exit', 'set', 'unset', 'eval', 'exec', 'read', 'trap', 'type', 'command',
  'alias', 'wait', 'umask', 'shift', 'return', 'break', 'continue', 'local', 'true', 'false', 'test', '[', 'echo', 'printf', 'pwd', 'kill',
]);

/** True when `cmd` has shell control syntax outside quotes: ; & | < > ( ) newline, `$(` or a backtick. */
function hasShellControlSyntax(cmd: string): boolean {
  let q: '' | "'" | '"' = '';
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { i++; continue; }
    if (c === '`' || (c === '$' && cmd[i + 1] === '(')) return true;
    if (q === '"') { if (c === '"') q = ''; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (';&|<>()\n'.includes(c)) return true;
  }
  return false;
}

/**
 * Parse-only syntax check of a shell snippet. null = parses; a string = why not (or why it cannot be
 * judged). `sh -n -c` never executes the command, and the snippet travels as one argv element, so
 * nothing in it is interpreted by Doctor. No `sh` is an unknown, never a pass.
 */
function shellSyntaxProblem(cmd: string): string | null {
  const label = cmd.length > 60 ? cmd.slice(0, 57) + '...' : cmd;
  const sh = whichPath('sh');
  if (!sh) return `${label}: shell snippet, and sh is not on PATH to parse-check it (unknown)`;
  let r;
  try { r = Bun.spawnSync([sh, '-n', '-c', cmd], { stdout: 'ignore', stderr: 'pipe', stdin: 'ignore', timeout: 5000 }); }
  catch (e) { return `${label}: shell snippet could not be parse-checked (${(e as Error).message}) (unknown)`; }
  if (r.exitCode === 0) return null;
  const why = new TextDecoder().decode(r.stderr).trim().split('\n')[0]?.replace(/^.*?: /, '') || `sh -n exited ${r.exitCode}`;
  return `${label}: shell syntax problem (${why})`;
}

/** Words of the first simple command, without evaluating expansions or shell syntax. */
function hookWords(command: string): string[] | null {
  const words: string[] = [];
  let quote = '';
  let word = '';
  let started = false;
  const flush = () => {
    if (started) words.push(word);
    word = '';
    started = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const next = command[i + 1];
    if (!quote) {
      if (';&|<>()\n'.includes(c) || (c === '#' && !started)) break;
      if (/\s/.test(c)) { flush(); continue; }
    }
    started = true;
    if (c === quote) { quote = ''; continue; }
    if (!quote && (c === '"' || c === "'")) { quote = c; continue; }
    if (c === '\\' && quote !== "'") {
      if (IS_WIN && (/^[A-Za-z]:/.test(word) || (!word && next === '\\') || word.startsWith('\\'))) {
        if (next === quote) { word += next; i++; }
        else word += c;
        continue;
      }
      if (next === undefined) return null;
      if (!quote || /[\\"$`\n]/.test(next)) {
        if (next !== '\n') word += next;
        i++;
        continue;
      }
    }
    word += c;
  }
  if (quote) return null;
  flush();
  return words;
}

const SCRIPT_INTERPRETER = /^(?:bun|node|deno|bash|sh|zsh|python(?:[23](?:\.\d+)?)?|ruby|perl)(?:\.exe)?$/i;
const hookFilename = (path: string) => path.split(/[/\\]/).pop() ?? path;

function interpreterScript(raw: string, tokens: string[]): string | undefined {
  const interpreter = hookFilename(tokens[0] ?? '');
  if (!SCRIPT_INTERPRETER.test(interpreter)) return undefined;
  if (/^bun(?:\.exe)?$/i.test(interpreter)) {
    const parsed = hookCommandScript(raw);
    if (parsed && parsed !== tokens[0] && !/^bun(?:\.exe)?$/i.test(hookFilename(parsed))) return parsed;
  }
  const start = (/^(?:bun|deno)(?:\.exe)?$/i.test(interpreter) && tokens[1] === 'run') ? 2 : 1;
  const script = tokens[tokens[start] === '--' ? start + 1 : start];
  return script?.startsWith('-') ? undefined : script;
}

function hookInterpreterProblems(): string[] {
  const settingsPath = join(CONFIG_ROOT, 'settings.json');
  let hooksBlob: any;
  // Fail closed: an unreadable or malformed settings.json, or one with no hooks
  // block, means NO hook can be proven to resolve. That is a blocking unknown,
  // never "every hook resolves".
  try { hooksBlob = JSON.parse(readFileSync(settingsPath, 'utf8')).hooks; }
  catch (e) { return [`settings.json unreadable or malformed (${(e as Error).message}); hook interpreters unknown`]; }
  if (!hooksBlob || typeof hooksBlob !== 'object') return ['settings.json has no hooks block; hook interpreters unknown'];

  const commands: string[] = [];
  const walk = (node: any): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') {
      if (typeof node.command === 'string') commands.push(node.command);
      return Object.values(node).forEach(walk);
    }
  };
  walk(hooksBlob);

  // A hooks block that registers no command proves nothing resolves: it is the
  // same blocking unknown as no hooks block at all.
  if (commands.length === 0) return ['settings.json registers no hook commands; hook interpreters unknown'];

  const problems: string[] = [];
  const seen = new Set<string>();
  for (const rawCommand of commands) {
    // Leading `VAR=value` assignments are environment for the command, not the command:
    // strip them and judge the real command that follows.
    const whole = rawCommand.trim();
    const assigned = whole.match(ASSIGNMENT_PREFIX);
    // An assignment whose value is itself shell syntax (`FOO=$(date) bun x.ts`) cannot be split by
    // whitespace; parse the whole line instead of guessing where the command starts.
    if (assigned && hasShellControlSyntax(assigned[0])) {
      const key = `sh:${whole}`;
      if (!seen.has(key)) { seen.add(key); const bad = shellSyntaxProblem(whole); if (bad) problems.push(bad); }
      continue;
    }
    const raw = assigned ? whole.slice(assigned[0].length).trim() : whole;
    if (!raw) {
      const key = `assign:${rawCommand.trim()}`;
      if (!seen.has(key)) { seen.add(key); problems.push(`${rawCommand.trim().slice(0, 60)}: only variable assignments, no command to run`); }
      continue;
    }
    // First token wins: `bun x.ts` → bun; `/path/x.hook.ts` → the script itself.
    const tokens = hookWords(raw);
    if (!tokens) {
      const key = `syntax:${raw}`;
      if (!seen.has(key)) problems.push(`${raw.slice(0, 60)}: shell syntax problem (unclosed quote or escape)`);
      seen.add(key);
      continue;
    }
    const first = tokens[0] ?? '';
    // Shell syntax (compound command, group, or control operators) is parse-checked, never skipped.
    // A snippet that begins with a compound command or group has no single interpreter to resolve.
    // One that merely chains commands (`bun x.ts && echo done`) still has its first program checked,
    // so a missing interpreter is not hidden behind an operator.
    const compound = SHELL_COMPOUND_START.has(first) || raw.startsWith('(');
    if (compound || hasShellControlSyntax(raw)) {
      const key = `sh:${raw}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const bad = shellSyntaxProblem(raw);
      if (bad) { problems.push(bad); continue; }
      if (compound || SHELL_BUILTINS.has(first)) continue;
    }
    if (!first) continue;
    const script = interpreterScript(raw, tokens);
    if (script && /[/\\]/.test(script) && !/[*?]/.test(script)) {
      const file = expandPath(script);
      const key = `script:${file}`;
      if (!seen.has(key)) {
        seen.add(key);
        if (file.includes('$') && !existsSync(file)) problems.push(`${hookFilename(script)}: script path has an unresolved variable (unknown)`);
        else if (!existsSync(resolve(CONFIG_ROOT, file))) problems.push(`${hookFilename(file)}: file not found`);
      }
    }
    if (seen.has(first)) continue;
    seen.add(first);
    const resolved = expandPath(first);
    // An unexpandable $VAR means Doctor's env differs from the hook's, so it
    // cannot judge that path. That is an unknown, reported as a blocking problem,
    // never silently skipped into a clean result.
    if (resolved.includes('$')) { problems.push(`${first}: interpreter path has an unresolved variable; cannot verify it resolves (unknown)`); continue; }

    if (!/[/\\]/.test(first)) {
      // Bare interpreter name (bun, node, sh, jq…) — must be on PATH.
      if (!which(first)) problems.push(`${first}: not on PATH`);
      continue;
    }
    // A PATH-ful first token followed by more tokens is an interpreter invoking
    // a script (`/usr/bin/python3 x.py`), not a script run bare. Its shebang is
    // irrelevant and usually absent — a compiled interpreter has none — so
    // reading one reported "no #! shebang" against a perfectly working hook.
    // Existence and the exec bit are the only real requirements here.
    // public issue #1856, @Yang642514
    if (tokens.length > 1) {
      const name = basename(resolved);
      if (!existsSync(resolved)) { problems.push(`${name}: file not found`); continue; }
      // The Unix exec bit has no meaning on NTFS — checking it there reports
      // every working hook as unexecutable (public issue #1810, @umair-a11y).
      if (IS_WIN) continue;
      let mode = 0;
      try { mode = statSync(resolved).mode; } catch {}
      if (!(mode & 0o111)) problems.push(`${name}: not executable (chmod +x)`);
      continue;
    }
    // A bare script path. exec() needs mode + shebang.
    if (!existsSync(resolved)) { problems.push(`${basename(resolved)}: file not found`); continue; }
    const name = basename(resolved);
    if (!IS_WIN) {
      let mode = 0;
      try { mode = statSync(resolved).mode; } catch {}
      if (!(mode & 0o111)) { problems.push(`${name}: not executable (chmod +x)`); continue; }
    }
    // A native executable (Mach-O / ELF, e.g. iTerm2's compiled cc-status
    // status-line helper) needs no shebang; exec() runs it directly. Only
    // scripts do, so check the magic bytes before demanding a `#!` line.
    // public PR #2119, @Rubix-BNL
    let magic = Buffer.alloc(0);
    try { magic = readFileSync(resolved).subarray(0, 4); } catch {}
    if (isNativeBinary(magic)) continue;

    let head = '';
    try { head = readFileSync(resolved, 'utf8').slice(0, 200).split('\n')[0]; } catch {}
    if (!head.startsWith('#!')) {
      // Windows has no shebang mechanism — the file association or the harness
      // picks the interpreter — so a missing `#!` is not a defect there.
      // public issue #1810, @umair-a11y
      if (IS_WIN) continue;
      problems.push(`${name}: no #! shebang`); continue;
    }
    // `#!/usr/bin/env bun` → the interpreter env will look up is the 2nd word.
    const shebang = head.slice(2).trim().split(/\s+/);
    const interp = shebang[0].endsWith('/env') ? shebang[1] : shebang[0];
    if (!interp) continue;
    if (interp.includes('/')) {
      // A POSIX absolute interpreter path never exists on Windows, so judge the
      // basename against PATH instead of calling every hook broken.
      // public issue #1810, @umair-a11y
      if (IS_WIN) {
        const interpName = basename(interp);
        if (!which(interpName)) problems.push(`${name}: shebang needs '${interpName}', not on PATH`);
      } else if (!existsSync(interp)) {
        problems.push(`${name}: shebang interpreter ${interp} missing`);
      }
    } else if (!which(interp)) {
      problems.push(`${name}: shebang needs '${interp}', not on PATH`);
    }
  }
  return problems;
}

/**
 * True when the first four bytes are an ELF, Mach-O (32/64, either byte order)
 * or fat/universal header. Native binaries need no shebang.
 */
function isNativeBinary(magic: Buffer): boolean {
  if (magic.length < 4) return false;
  const be = magic.readUInt32BE(0);
  return be === 0x7f454c46 || // ELF
    be === 0xfeedface || // Mach-O 32-bit BE
    be === 0xfeedfacf || // Mach-O 64-bit BE
    be === 0xcefaedfe || // Mach-O 32-bit LE
    be === 0xcffaedfe || // Mach-O 64-bit LE
    be === 0xcafebabe || // Fat/universal BE
    be === 0xbebafeca;   // Fat/universal LE
}

// ── manifest io ──────────────────────────────────────────────────────────────

function loadManifest(): Manifest {
  if (existsSync(MANIFEST)) {
    try { return JSON.parse(readFileSync(MANIFEST, 'utf8')); } catch {}
  }
  return {
    version: 1, updatedAt: new Date().toISOString(),
    note: 'Advisory cache, not truth. Written only by LIFEOS/TOOLS/Doctor.ts. Readers must treat entries past ttlHours as stale and re-verify doctrine-critical capabilities live.',
    capabilities: {}, ackedBroken: [],
  };
}

function salt(): string {
  if (!existsSync(SALT_FILE)) {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(SALT_FILE, randomBytes(32).toString('hex'));
    try { chmodSync(SALT_FILE, 0o600); } catch {}
  }
  return readFileSync(SALT_FILE, 'utf8').trim();
}

function computeIntegrity(m: Manifest): string {
  const { integrity: _drop, ...body } = m;
  return createHash('sha256').update(salt() + JSON.stringify(body)).digest('hex');
}

function saveManifest(m: Manifest): void {
  m.updatedAt = new Date().toISOString();
  m.integrity = computeIntegrity(m);
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(MANIFEST, JSON.stringify(m, null, 2));
  // Display sidecar for the statusline: precomputed here so the shell script
  // renders with a bare `cat` — no bun spawn, no hash math, per refresh tick.
  const broken = Object.entries(m.capabilities)
    .filter(([, r]) => r.state === 'broken').map(([id]) => id);
  const fresh = broken.filter(id => !(m.ackedBroken || []).includes(id));
  writeFileSync(join(STATE_DIR, 'capabilities-statusline.txt'),
    fresh.length ? `⚠ ${fresh.length} capability regression — lifeos doctor` : '');
}

function isStale(r: CapResult): boolean {
  return Date.now() - Date.parse(r.checkedAt) > r.ttlHours * 3_600_000;
}

// ── commands ─────────────────────────────────────────────────────────────────

async function probeAll(network: boolean): Promise<Manifest> {
  const m = loadManifest();
  const currentIds = new Set(CAPS.map((cap) => cap.id));
  for (const id of Object.keys(m.capabilities)) {
    if (!currentIds.has(id)) delete m.capabilities[id];
  }
  m.ackedBroken = (m.ackedBroken || []).filter((id) => currentIds.has(id));
  for (const cap of CAPS) {
    const prev = m.capabilities[cap.id];
    if (prev?.state === 'declined') continue; // declined is silent and sticky

    if (!cap.configured()) {
      m.capabilities[cap.id] = cap.offWhenUnconfigured
        ? { state: 'off', checkedAt: new Date().toISOString(), ttlHours: cap.ttlHours, detail: cap.offWhenUnconfigured, fixCmd: null, probeClass: 'offline' }
        : { state: 'broken', checkedAt: new Date().toISOString(), ttlHours: cap.ttlHours, detail: 'not set up on this machine', fixCmd: cap.fixCmd, probeClass: 'offline' };
      continue;
    }
    let res = await cap.probeOffline();
    let probeClass: 'offline' | 'network' = 'offline';
    if (res.ok && network && cap.probeNetwork) {
      res = await cap.probeNetwork();
      probeClass = 'network';
    }
    // public issue #2135, @hjbrandt: downgrade-only guard — offline pass cannot
    // clear a network failure that is still fresh. offline failure still lands immediately.
    if (
      probeClass === 'offline' && res.ok &&
      prev?.state === 'broken' && prev.probeClass === 'network' && !isStale(prev)
    ) {
      // Add the note once, never stacked run after run (public PR #2564, @hjbrandt).
      const KEPT = ' [network verdict kept]';
      m.capabilities[cap.id] = { ...prev, detail: prev.detail.endsWith(KEPT) ? prev.detail : `${prev.detail}${KEPT}` };
      continue;
    }
    m.capabilities[cap.id] = {
      state: res.ok ? 'live' : 'broken',
      checkedAt: new Date().toISOString(), ttlHours: cap.ttlHours,
      // A probe that diagnosed a specific cause names its own fix; the CapSpec's
      // static one is the fallback. ported from public PR #2053, @hjbrandt
      detail: res.detail, fixCmd: res.ok ? null : (res.fixCmd ?? cap.fixCmd), probeClass,
    };
  }
  saveManifest(m);
  writeFileSync(HEARTBEAT, JSON.stringify({ ranAt: new Date().toISOString(), network }, null, 2));
  return m;
}

function renderTable(m: Manifest): string {
  const lines: string[] = ['', 'LifeOS Doctor — capability check', ''];
  for (const cap of CAPS) {
    const r = m.capabilities[cap.id];
    if (!r) continue;
    const stale = r.state !== 'declined' && r.state !== 'off' && isStale(r);
    const icon = r.state === 'live' ? (stale ? '◌' : '✅')
      : r.state === 'declined' || r.state === 'off' ? '⏸'
      : r.state === 'broken' ? '❌' : '◌';
    const label = r.state === 'declined' ? 'off (declined)' : r.state === 'off' ? 'off' : stale ? `${r.state} (stale — re-run doctor)` : r.state;
    lines.push(`${icon} ${cap.title} — ${label}`);
    lines.push(`   powers: ${cap.powers}`);
    if (r.state !== 'declined') lines.push(`   ${r.detail}`);
    if (r.state === 'broken' && r.fixCmd) lines.push(`   fix: ${r.fixCmd}`);
    lines.push('');
  }
  lines.push('Re-run any time: bun <configRoot>/LIFEOS/TOOLS/Doctor.ts  (add --network for live auth checks)');
  lines.push('Opt out of a capability forever: bun ... Doctor.ts decline <name>  — declined is silent, never nagged.');
  return lines.join('\n');
}

function statuslineGlyph(): string {
  if (!existsSync(MANIFEST)) return '';
  let m: Manifest;
  try { m = JSON.parse(readFileSync(MANIFEST, 'utf8')); } catch { return '⚠ doctor: manifest unreadable'; }
  // Fail closed: a manifest with no integrity field, or the wrong shape, is
  // treated as tampered. Deleting the field must not skip the check.
  if (!m || typeof m !== 'object' || !m.capabilities || typeof m.capabilities !== 'object') return '⚠ doctor: manifest tampered';
  if (typeof m.integrity !== 'string' || !m.integrity || m.integrity !== computeIntegrity(m)) return '⚠ doctor: manifest tampered';
  const broken = Object.entries(m.capabilities)
    .filter(([, r]) => r.state === 'broken').map(([id]) => id);
  const fresh = broken.filter(id => !(m.ackedBroken || []).includes(id));
  return fresh.length ? `⚠ ${fresh.length} capability regression — lifeos doctor` : '';
}

// ── main ─────────────────────────────────────────────────────────────────────

// ── reconciler: declared (hooks on disk) vs registered (settings.json) ──────
// v1 scope: hooks only, two inventories. "Observed" (fire evidence from
// observability logs) is deferred — noted in the output so absence is loud.
function reconcileHooks(): { unwired: string[]; missing: string[]; note: string } {
  const hookFile = /\.hook\.(?:ts|js|sh)$/;
  const systemHooks = join(CONFIG_ROOT, 'hooks');
  const hookDirs = [systemHooks, join(LIFEOS_DIR, 'USER', 'HOOKS')];
  const declared = new Set<string>();
  const discover = (dir: string): void => {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) discover(path);
        else if (hookFile.test(entry.name) && existsSync(path)) declared.add(path);
      }
    } catch {}
  };
  hookDirs.forEach(discover);
  const onDisk = new Set([...declared].filter(path => dirname(path) === systemHooks).map(path => basename(path).replace(hookFile, '')));
  const wired = new Set<string>();
  const missing = new Set<string>();
  const sourceQueue = new Set<string>([join(LIFEOS_DIR, 'TOOLS', 'HookBridge.ts')]);
  const wire = (path: string): void => {
    if (!existsSync(path)) { missing.add(basename(path)); return; }
    if (!declared.has(path)) {
      try {
        const actual = realpathSync(path);
        path = [...declared].find(candidate => realpathSync(candidate) === actual) ?? path;
      } catch {}
    }
    if (declared.has(path)) {
      wired.add(path);
      sourceQueue.add(path);
    }
  };
  try {
    const s = JSON.parse(readFileSync(join(CONFIG_ROOT, 'settings.json'), 'utf8'));
    for (const groups of Object.values(s.hooks ?? {})) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!Array.isArray(group?.hooks)) continue;
        for (const entry of group.hooks) {
          if (typeof entry?.command !== 'string') continue;
          const raw = entry.command.trim().replace(ASSIGNMENT_PREFIX, '');
          const tokens = hookWords(raw);
          const script = tokens?.length ? interpreterScript(raw, tokens) ?? tokens[0] : undefined;
          if (script && hookFile.test(script) && /[/\\]/.test(script)) {
            wire(resolve(CONFIG_ROOT, expandPath(script)));
          } else {
            for (const candidate of scriptsOf(entry.command, CONFIG_ROOT, HOME)) {
              const path = candidate.kind === 'install' ? candidate.rel : expandPath(candidate.label);
              if (hookFile.test(path) && /[/\\]/.test(path)) wire(resolve(CONFIG_ROOT, path));
            }
          }
        }
      }
    }
  } catch {}
  for (const source of sourceQueue) {
    let src: string;
    try { src = readFileSync(source, 'utf8'); } catch { continue; }
    if (dirname(source) === systemHooks) {
      for (const member of membersOf(src, basename(source).replace(hookFile, ''), onDisk)) {
        const base = join(CONFIG_ROOT, member.file).replace(hookFile, '');
        for (const ext of ['.hook.ts', '.hook.js', '.hook.sh']) if (declared.has(base + ext)) wire(base + ext);
      }
    }
    for (const [, specifier] of stripComments(src).matchAll(/(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\brequire\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const base = resolve(dirname(source), specifier);
      if (!hookDirs.some(dir => base.startsWith(dir + sep))) continue;
      const imported = ['', '.ts', '.js', '.sh'].map(ext => base + ext).find(path => declared.has(path) || /\.[jt]s$/.test(path) && existsSync(path));
      if (!imported) continue;
      if (declared.has(imported)) wire(imported);
      else sourceQueue.add(imported);
    }
  }
  const unwired = [...declared].filter(path => !wired.has(path)).map(path => basename(path)).sort();
  return { unwired, missing: [...missing].sort(), note: 'Reconciles installed hooks with settings registrations, dispatcher members and HookBridge imports. Observed-fire evidence is deferred.' };
}

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);

if (flag('--statusline')) {
  console.log(statuslineGlyph());
  process.exit(0);
}

if (flag('--reconcile')) {
  const r = reconcileHooks();
  console.log(JSON.stringify(r, null, 2));
  process.exit(0);
}

if (flag('--hooks')) {
  const problems = hookInterpreterProblems();
  if (!problems.length) {
    console.log('hook interpreters: every registered hook resolves ✅');
  } else {
    console.log(`hook interpreters: ${problems.length} hook(s) cannot start —\n`);
    for (const p of problems) console.log(`  ✗ ${p}`);
    console.log('\nA hook that cannot start fails silently: no gate, no enforcement, just');
    console.log('`env: <interp>: No such file or directory` on a stderr nobody reads. Fix by');
    console.log('installing the interpreter, or `chmod +x` / restoring the `#!` line on the hook.');
    console.log('Do NOT hardcode a resolved PATH into settings.json — that PATH would then');
    console.log('apply to every session Bash call (public issue #1600, @cristbc).');
  }
  process.exit(0);
}

if (flag('--reclaim')) {
  await reclaimShadows();
  process.exit(0);
}

if (flag('--verify')) {
  // No manifest, or one that cannot be read or parsed, cannot be verified: that is
  // a blocking failure, never a pass.
  if (!existsSync(MANIFEST)) { console.log('INTEGRITY UNKNOWN — no manifest to verify; run Doctor first'); process.exit(2); }
  let m: Manifest;
  try { m = JSON.parse(readFileSync(MANIFEST, 'utf8')); }
  catch (e) { console.log(`INTEGRITY UNKNOWN — manifest unreadable or malformed (${(e as Error).message}). Re-run Doctor to regenerate.`); process.exit(2); }
  const ok = !!m && typeof m === 'object' && !!m.integrity && m.integrity === computeIntegrity(m);
  console.log(ok ? 'integrity OK' : 'INTEGRITY FAILURE — manifest was edited outside Doctor. Re-run Doctor to regenerate.');
  process.exit(ok ? 0 : 2);
}

if (args[0] === 'decline' || args[0] === 'enable') {
  const id = args[1];
  const cap = CAPS.find(c => c.id === id);
  if (!cap) { console.log(`unknown capability "${id}" — known: ${CAPS.map(c => c.id).join(', ')}`); process.exit(0); }
  const m = loadManifest();
  if (args[0] === 'decline') {
    m.capabilities[id] = {
      state: 'declined', checkedAt: new Date().toISOString(), ttlHours: 24 * 365,
      detail: 'declined by user — permanently silent', fixCmd: null, probeClass: 'offline',
    };
    m.ackedBroken = (m.ackedBroken || []).filter(x => x !== id);
    console.log(`${cap.title}: off (declined). It will never warn or nag. Re-enable: bun ... Doctor.ts enable ${id}`);
  } else {
    delete m.capabilities[id];
    console.log(`${cap.title}: re-enabled — run Doctor to probe it.`);
  }
  saveManifest(m);
  process.exit(0);
}

if (args[0] === 'ack') {
  const m = loadManifest();
  m.ackedBroken = Object.entries(m.capabilities)
    .filter(([, r]) => r.state === 'broken').map(([id]) => id);
  saveManifest(m);
  console.log(`acknowledged ${m.ackedBroken.length} broken capabilit${m.ackedBroken.length === 1 ? 'y' : 'ies'} — statusline stays quiet until something NEW regresses.`);
  process.exit(0);
}

const network = flag('--network') && !flag('--no-network');
const m = await probeAll(network);
if (flag('--json')) {
  console.log(JSON.stringify(m, null, 2));
} else {
  console.log(renderTable(m));
}
process.exit(0);

/**
 * @version 1.0.0.5
 * event-capture.ts — what EventLogger.hook.ts writes to disk, and how.
 *
 * Extracted from EventLogger.hook.ts so the capture logic is testable without
 * running the hook (the hook calls main() on import). Every string that lands
 * in an observability file goes through `capture()` / `previewJson()`: redact
 * secret-shaped values FIRST, then truncate, so a cut can never split a token
 * into a tail that no longer matches a shape. Every append goes through
 * `appendPrivateLine()`, which keeps the file at 0600.
 * GHSA-8qfr-7fpx-68x9, @godagoo.
 * The redactor is label-redact.ts: secret shapes plus any value under a credential label,
 * whatever its length (hooks audit ac item 4, 2026-10-13).
 */

import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { claudeDirFor, parseEnvText } from '../../LIFEOS/TOOLS/Paths';
import { isSecretLabel, redactLabelled, redactStructured } from './label-redact';
import { invariant } from '../../LIFEOS/TOOLS/Invariant';
import { windowsOwnerOnly, type AclVerdict } from '../../LIFEOS/TOOLS/lib/WindowsAcl';

/** Extra text redacted past the cut point before truncating. A token that starts
 * inside the kept window and runs past it is still a shape match on this span,
 * and the bound keeps regex work per field small when stdout is megabytes. */
const REDACT_MARGIN = 4096;
const PRIVATE_MODE = 0o600;

// ── Exact values (GHSA-jh3h-j8vm-cwx4 fix 2, @Raazgar) ─────────────────────
// A secret with no known shape and no label (a short key printed alone, a password with symbols) matches no rule,
// so the values the install keeps in its secrets file are replaced exactly, before the shape and label passes.
// egress-shapes.ts stays pure (the plugin mirrors it), so this I/O lives here. Read once per process.

const KNOWN_MIN = 12;
let knownForms: string[] | null | undefined; // undefined: not read yet; null: the file exists but cannot be read

/** Values that are plainly not secrets (a path, a URL with no credentials, a number or boolean) are skipped,
 * or the log would lose every mention of them. */
function looksLikeSecret(v: string): boolean {
  if (v.length < KNOWN_MIN) return false;
  if (/^[~\/.]/.test(v)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\/[^@\s]*$/i.test(v)) return false;
  if (/^(?:true|false|[0-9.,_-]+)$/i.test(v)) return false;
  return true;
}

/** Every spelling a consumer can print: raw, JSON-escaped one to three levels deep, URL-encoded in both hex cases,
 * and form-encoded spaces. Longest first, so a value that contains another is replaced whole. */
export function knownValueForms(values: Iterable<string>): string[] {
  const forms = new Set<string>();
  for (const v of values) {
    if (!looksLikeSecret(v)) continue;
    let j = v;
    forms.add(v);
    for (let i = 0; i < 3; i++) { j = JSON.stringify(j).slice(1, -1); forms.add(j); }
    const enc = encodeURIComponent(v);
    forms.add(enc);
    forms.add(enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
    forms.add(enc.replace(/%20/g, '+'));
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/** The forms of every value in the install's secrets file, the one LIFEOS/TOOLS/Secrets.ts reads
 * (LIFEOS_SECRETS_ENV, else <config root>/.env). Both readings of a line count: the literal text and the value
 * parseEnvText gives (quotes stripped). A missing file means no values; an unreadable one is null. */
function loadKnownForms(): string[] | null {
  if (knownForms !== undefined) return knownForms;
  const path = process.env.LIFEOS_SECRETS_ENV ?? join(claudeDirFor(process.env, homedir()), '.env');
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (e) { knownForms = (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null; return knownForms; }
  const values = new Set<string>(parseEnvText(text).values());
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=(.*)$/.exec(line);
    if (m) values.add(m[1].trim());
  }
  knownForms = knownValueForms(values);
  return knownForms;
}

/** For tests: forget what was read, so the next call reads the file again. */
export function resetKnownValues(): void { knownForms = undefined; }

const WITHHELD = '[preview withheld: the secrets file could not be read]';

/** `s` with every known secret value replaced. When the secrets file exists but cannot be read, the whole text is
 * withheld rather than logged unchecked. */
export function redactKnownValues(s: string, forms: string[] | null = loadKnownForms()): string {
  if (!s) return s;
  if (forms === null) return WITHHELD;
  let out = s;
  for (const f of forms) if (out.includes(f)) out = out.split(f).join('[REDACTED]');
  return out;
}

/** The one redaction every captured preview goes through: exact values first, then shapes and labels. */
export function redactCaptured(s: string): string {
  return redactLabelled(redactKnownValues(s));
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '...[truncated]' : s;
}

/** Redact, then truncate with the `...[truncated]` marker. */
export function capture(s: string, max: number): string {
  return truncate(redactCaptured(s.slice(0, max + REDACT_MARGIN)), max);
}

/** JSON preview of a tool input: redact the structured value (every leaf under a credential label,
 * every string leaf by shape and label), serialize, redact the text again, then cut with the legacy
 * `...` marker. Redacting before serialization means an escaped quote inside a value can never end
 * the redaction early (2026-10-14). */
export function previewJson(value: unknown, max: number): string {
  const raw = JSON.stringify(redactStructured(value)) ?? '';
  const clean = redactCaptured(raw.slice(0, max + REDACT_MARGIN));
  return clean.length > max ? clean.slice(0, max) + '...' : clean;
}

// ── Ground truth (PostToolUse) ────────────────────────────────────────────

// Tools that mutate filesystem state — capture extra ground truth.
const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
const BASH_TOOLS = new Set(['Bash']);

function gitSnapshot(cwd: string): { head?: string; dirty?: boolean } | undefined {
  try {
    const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500,
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500,
    });
    return { head, dirty: status.trim().length > 0 };
  } catch {
    return undefined;
  }
}

export function captureGroundTruth(
  toolName: string,
  input: Record<string, unknown>,
  response: unknown,
  cwd: string = process.cwd(),
): Record<string, unknown> | undefined {
  const gt: Record<string, unknown> = {};

  if (WRITE_TOOLS.has(toolName) && typeof input.file_path === 'string') {
    gt.file_path = input.file_path;
    // Edit/MultiEdit carry the before/after diff in args; capture bounded.
    if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
      gt.diff = {
        removed: capture(input.old_string, 500),
        added: capture(input.new_string, 500),
      };
    }
    if (typeof input.content === 'string') {
      gt.content_preview = capture(input.content, 500);
      gt.content_bytes = input.content.length;
    }
    const gs = gitSnapshot(cwd);
    if (gs) gt.git = gs;
  }

  if (BASH_TOOLS.has(toolName) && typeof input.command === 'string') {
    gt.command = capture(input.command, 500);
    // Claude Code puts stdout/stderr/exit in tool_response — shape varies.
    if (response && typeof response === 'object') {
      const r = response as Record<string, unknown>;
      if ('stdout' in r && typeof r.stdout === 'string') {
        gt.stdout_preview = capture(r.stdout, 800);
        gt.stdout_bytes = r.stdout.length;
      }
      if ('stderr' in r && typeof r.stderr === 'string') {
        gt.stderr_preview = capture(r.stderr, 800);
      }
      if ('exit_code' in r || 'exitCode' in r) {
        gt.exit_code = r.exit_code ?? r.exitCode;
      }
    }
  }

  return Object.keys(gt).length > 0 ? gt : undefined;
}

// ── Private JSONL append ──────────────────────────────────────────────────

/** Append one JSON line, creating the file 0600 and tightening an existing
 * file to 0600 (appendFileSync's `mode` applies only on create). */
export function appendPrivateLine(filePath: string, record: unknown): void {
  const line = JSON.stringify(record);
  invariant(typeof line === 'string' && !line.includes('\n'), 'JSONL record serializes to exactly one line');
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, line + '\n', { encoding: 'utf-8', mode: PRIVATE_MODE });
  chmodSync(filePath, PRIVATE_MODE);
}

const PRIVATE_DIR_MODE = 0o700;

/** Where the owner-only check runs: the platform, the Windows ACL reader, and the paths this
 * process has already seen pass. Tests pass `win32`, a fake reader and a fresh set. */
export interface PrivacyHost {
  platform: NodeJS.Platform;
  ownerOnly: (path: string) => AclVerdict;
  verified: Set<string>;
}

const nativePrivacyHost: PrivacyHost = { platform: process.platform, ownerOnly: windowsOwnerOnly, verified: new Set() };

/**
 * Windows: `path` must be owner-only by its ACL, which stat and chmod cannot see or narrow there.
 * It is read (an icacls spawn) the first time this process uses `path`, whether this call created
 * it or it was already there, as POSIX re-verifies the mode of an existing directory; a pass is
 * cached so later hook events skip the spawn, and a failure is never cached (public PR #2574, @JuckZ).
 */
function assertOwnerOnlyAcl(path: string, what: string, host: PrivacyHost): void {
  if (host.verified.has(path)) return;
  const acl = host.ownerOnly(path);
  invariant(acl.ok, `${what} is owner-only (${acl.reason})`);
  host.verified.add(path);
}

/** Create `dir` (and parents) 0700, and strip group/other bits from an existing `dir`. On Windows
 * the directory's ACL must be owner-only instead, new or existing. */
export function ensurePrivateDir(dir: string, host: PrivacyHost = nativePrivacyHost): void {
  if (host.platform === 'win32') {
    mkdirSync(dir, { recursive: true });
    assertOwnerOnlyAcl(dir, 'private record directory', host);
    return;
  }
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const mode = statSync(dir).mode & 0o777;
  if (mode & 0o077) chmodSync(dir, mode & PRIVATE_DIR_MODE);
  invariant((statSync(dir).mode & 0o077) === 0, 'private record directory is owner-only');
}

/** appendPrivateLine into a private directory: the file is 0600 and its directory owner-only,
 * whether either existed before or not (2026-10-14). On Windows an existing file's ACL is checked
 * before the line is written, and a new file's after it is created. */
export function appendPrivateRecord(filePath: string, record: unknown, host: PrivacyHost = nativePrivacyHost): void {
  ensurePrivateDir(dirname(filePath), host);
  if (host.platform === 'win32') {
    if (existsSync(filePath)) assertOwnerOnlyAcl(filePath, 'private record file', host);
    appendPrivateLine(filePath, record);
    assertOwnerOnlyAcl(filePath, 'private record file', host);
    return;
  }
  appendPrivateLine(filePath, record);
  invariant((statSync(filePath).mode & 0o777) === PRIVATE_MODE, 'private record file is 0600');
}

// ── Settings snapshot diff (ConfigChange) ─────────────────────────────────

const HASHED_ENV_VALUE = /^sha256:[0-9a-f]{64}$/;

/** Every `env` value → `sha256:<hex>`. Idempotent, so an already-hashed
 * snapshot read back from disk compares equal to freshly hashed settings. */
function hashEnvValues(settings: Record<string, unknown>): Record<string, unknown> {
  const env = settings.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return settings;
  const hashed: Record<string, string> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    const text = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
    hashed[k] = HASHED_ENV_VALUE.test(text) ? text : `sha256:${createHash('sha256').update(text).digest('hex')}`;
  }
  return { ...settings, env: hashed };
}

/** A value's stable stand-in: change still diffs, the value never persists. Idempotent. */
function hashLeaf(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return HASHED_ENV_VALUE.test(text) ? text : `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/** Containers whose every leaf is a credential carrier: an MCP server's `env` and `headers`. */
const CREDENTIAL_CONTAINERS = new Set(['env', 'headers']);

/**
 * True when a settings key labels its value as a secret: the shared classifier in
 * label-redact.ts (`isSecretLabel`), judged by the key's last word or two, so
 * `apiKeyHelper` (a script path) and `maxTokens` (a count) stay readable.
 */
export function isSecretKey(key: string): boolean {
  return isSecretLabel(key);
}

/** Redact each string leaf and hash values labelled as credentials. Walk parsed values to preserve
 * valid JSON even when a credential delimiter is unmatched. */
function redactDeep(value: unknown, sensitive = false): unknown {
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, sensitive));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v, sensitive || isSecretKey(k) || CREDENTIAL_CONTAINERS.has(k.toLowerCase()));
    }
    return out;
  }
  if (sensitive && value !== null && value !== undefined) return hashLeaf(value);
  if (typeof value === 'string') return redactCaptured(value);
  return value;
}

/** True when every leaf under a secret-labelled key or credential container is a hash. */
function secretLeavesHashed(value: unknown, sensitive = false): boolean {
  if (Array.isArray(value)) return value.every((v) => secretLeavesHashed(v, sensitive));
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).every(([k, v]) =>
      secretLeavesHashed(v, sensitive || isSecretKey(k) || CREDENTIAL_CONTAINERS.has(k.toLowerCase())));
  }
  return !sensitive || value === null || value === undefined || (typeof value === 'string' && HASHED_ENV_VALUE.test(value));
}

/** The form a settings object takes on disk and in every comparison. */
export function normalizeSettings(settings: Record<string, unknown>): Record<string, unknown> {
  return redactDeep(hashEnvValues(settings)) as Record<string, unknown>;
}

/**
 * Diff current settings.json against the cached snapshot, then replace the
 * snapshot. Both sides are normalized (env hashed, strings redacted), so the
 * snapshot never holds a secret and an old raw snapshot does not diff as changed.
 * Returns the top-level keys that changed, plus a summary string.
 */
export function diffSettings(settingsPath: string, snapshotPath: string): { changedKeys: string[]; summary: string } {
  let current: Record<string, unknown> = {};
  let snapshot: Record<string, unknown> = {};

  try {
    current = normalizeSettings(JSON.parse(readFileSync(settingsPath, 'utf-8')));
  } catch {
    return { changedKeys: ['settings.json'], summary: 'could not read settings.json' };
  }

  try {
    if (existsSync(snapshotPath)) {
      snapshot = normalizeSettings(JSON.parse(readFileSync(snapshotPath, 'utf-8')));
    }
  } catch {
    // No snapshot or corrupt — treat everything as new
  }

  // Save new snapshot for next comparison
  try {
    const env = current.env;
    invariant(
      !env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).every((v) => typeof v === 'string' && HASHED_ENV_VALUE.test(v)),
      'settings snapshot holds only hashed env values',
    );
    invariant(secretLeavesHashed(current), 'settings snapshot holds only hashed values under secret-labelled keys');
    mkdirSync(dirname(snapshotPath), { recursive: true });
    writeFileSync(snapshotPath, JSON.stringify(current), { encoding: 'utf-8', mode: PRIVATE_MODE });
    chmodSync(snapshotPath, PRIVATE_MODE);
  } catch (e) {
    if (e instanceof Error && e.name === 'InvariantViolation') throw e;
    // Non-fatal I/O
  }

  // If no prior snapshot, we can't diff
  if (Object.keys(snapshot).length === 0) {
    return { changedKeys: ['initial'], summary: 'initial snapshot (no prior to diff)' };
  }

  // Compare top-level keys
  const allKeys = new Set([...Object.keys(current), ...Object.keys(snapshot)]);
  const changed: string[] = [];
  const summaryParts: string[] = [];

  for (const key of allKeys) {
    const curVal = JSON.stringify(current[key]);
    const snapVal = JSON.stringify(snapshot[key]);

    if (curVal !== snapVal) {
      changed.push(key);

      if (!(key in snapshot)) {
        summaryParts.push(`${key}: added`);
      } else if (!(key in current)) {
        summaryParts.push(`${key}: removed`);
      } else if (typeof current[key] === 'object' && current[key] && typeof snapshot[key] === 'object' && snapshot[key]) {
        // For arrays/objects, show what changed at the second level (names only)
        const curObj = current[key] as Record<string, unknown>;
        const snapObj = snapshot[key] as Record<string, unknown>;
        const subKeys = new Set([...Object.keys(curObj), ...Object.keys(snapObj)]);
        const subChanged: string[] = [];
        for (const sk of subKeys) {
          if (JSON.stringify(curObj[sk]) !== JSON.stringify(snapObj[sk])) subChanged.push(sk);
        }
        if (subChanged.length <= 3) {
          summaryParts.push(`${key}.{${subChanged.join(',')}}: modified`);
        } else {
          summaryParts.push(`${key}: ${subChanged.length} sub-keys modified`);
        }
      } else {
        summaryParts.push(`${key}: → ${redactLabelled(JSON.stringify(current[key]) ?? '').slice(0, 80)}`);
      }
    }
  }

  if (changed.length === 0) {
    return { changedKeys: ['unchanged'], summary: 'no diff detected (possible race)' };
  }

  return { changedKeys: changed, summary: summaryParts.join('; ') };
}

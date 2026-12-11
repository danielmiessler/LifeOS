#!/usr/bin/env bun

/**
 * GetTranscript.ts - Extract transcript from YouTube video
 *
 * Usage:
 *   bun ~/.claude/LIFEOS/TOOLS/GetTranscript.ts <youtube-url>
 *   bun ~/.claude/LIFEOS/TOOLS/GetTranscript.ts <youtube-url> --save <output-file>
 *
 * Examples:
 *   bun ~/.claude/LIFEOS/TOOLS/GetTranscript.ts "https://www.youtube.com/watch?v=abc123"
 *   bun ~/.claude/LIFEOS/TOOLS/GetTranscript.ts "https://youtu.be/abc123" --save transcript.txt
 *
 * Two tiers (public issue #2850, @Luo0oo): yt-dlp's original-language auto-caption track
 * (`en-orig`, json3) first, because YouTube answered fabric's derived `en` track with HTTP 429 on
 * most videos; then `fabric -y`, which covers manual-only captions and videos with no `en-orig`.
 * On failure each tier's own error line is printed. Both tools run through spawnSync with an
 * argument array, and only a validated YouTube URL reaches them.
 *
 * @author LifeOS System
 * @version 1.1.0.0
 */

import { spawnSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const HELP = `
GetTranscript - Extract transcript from YouTube video (yt-dlp en-orig captions, then fabric)

Usage:
  bun GetTranscript.ts <youtube-url> [options]

Options:
  --save <file>    Save transcript to file
  --help           Show this help message

Examples:
  bun GetTranscript.ts "https://www.youtube.com/watch?v=abc123"
  bun GetTranscript.ts "https://youtu.be/xyz789" --save ~/transcript.txt

Supported URL formats:
  - https://www.youtube.com/watch?v=VIDEO_ID
  - https://youtu.be/VIDEO_ID
  - https://www.youtube.com/watch?v=VIDEO_ID&t=123
  - https://youtube.com/shorts/VIDEO_ID
`;

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

/** The URL when it is an http(s) YouTube URL, else null; anything else never reaches yt-dlp or fabric. */
export function youtubeUrl(arg: string): string | null {
  let u: URL;
  try { u = new URL(arg); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  return YOUTUBE_HOSTS.has(u.hostname.toLowerCase()) ? u.toString() : null;
}

/** The text of a json3 caption file: every event's segments joined, whitespace collapsed. */
export function json3Text(raw: string): string {
  const doc = JSON.parse(raw) as { events?: Array<{ segs?: Array<{ utf8?: unknown }> }> };
  const parts: string[] = [];
  for (const e of doc.events ?? []) for (const s of e.segs ?? []) if (typeof s.utf8 === 'string') parts.push(s.utf8);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/** The last non-empty line a tool wrote to stderr (or its spawn error), for the failure report. */
function lastLine(stderr: string | null | undefined, fallback: string): string {
  const lines = (stderr ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.at(-1) ?? fallback;
}

type Tier = { text: string } | { error: string };

function ytDlpTier(url: string): Tier {
  const dir = mkdtempSync(join(tmpdir(), 'gettranscript-'));
  try {
    const r = spawnSync('yt-dlp', [
      '--no-playlist', '--skip-download', '--write-auto-subs', '--sub-langs', 'en-orig', '--sub-format', 'json3',
      '-o', join(dir, 'subs'), '--', url,
    ], { encoding: 'utf-8', timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
    if (r.error) return { error: `yt-dlp: ${r.error.message}` };
    if (r.status !== 0) return { error: `yt-dlp: ${lastLine(r.stderr, `exit ${r.status}`)}` };
    const file = readdirSync(dir).find((f) => f.endsWith('.json3'));
    if (!file) return { error: 'yt-dlp: no en-orig caption track' };
    const text = json3Text(readFileSync(join(dir, file), 'utf-8'));
    return text ? { text } : { error: 'yt-dlp: the en-orig caption track is empty' };
  } catch (e) {
    return { error: `yt-dlp: ${(e as Error).message}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fabricTier(url: string): Tier {
  const r = spawnSync('fabric', ['-y', url], { encoding: 'utf-8', timeout: 120000, maxBuffer: 10 * 1024 * 1024 });
  if (r.error) return { error: `fabric: ${r.error.message}` };
  if (r.status !== 0) return { error: `fabric: ${lastLine(r.stderr, `exit ${r.status}`)}` };
  const text = (r.stdout ?? '').trim();
  return text ? { text } : { error: 'fabric: no transcript available for this video' };
}

/** The transcript from the first tier that gives one, or every tier's error line. */
export function getTranscript(url: string): { text: string; errors: string[] } | { errors: string[] } {
  const errors: string[] = [];
  for (const tier of [ytDlpTier, fabricTier]) {
    const r = tier(url);
    if ('text' in r) return { text: r.text, errors };
    errors.push(r.error);
  }
  return { errors };
}

if (import.meta.main) {
  const args = process.argv.slice(2);

  if (args.includes('--help') || args.length === 0) {
    console.log(HELP);
    process.exit(0);
  }

  // The first arg that parses as a YouTube URL; a substring match let an option-shaped arg through.
  const url = args.map(youtubeUrl).find((u): u is string => u !== null);

  if (!url) {
    console.error('❌ Error: No YouTube URL provided');
    console.log('\nUsage: bun GetTranscript.ts <youtube-url>');
    process.exit(1);
  }

  const saveIndex = args.indexOf('--save');
  const outputFile = saveIndex !== -1 ? args[saveIndex + 1] : null;

  console.log(`📺 Extracting transcript from: ${url}`);
  const result = getTranscript(url);

  if (!('text' in result)) {
    console.error('❌ Failed to extract transcript');
    for (const e of result.errors) console.error(`  - ${e}`);
    process.exit(1);
  }

  const transcript = result.text;
  console.log(`✅ Transcript extracted: ${transcript.length} characters\n`);

  if (outputFile) {
    writeFileSync(outputFile, transcript, 'utf-8');
    console.log(`💾 Saved to: ${outputFile}`);
  } else {
    console.log('--- TRANSCRIPT START ---\n');
    console.log(transcript);
    console.log('\n--- TRANSCRIPT END ---');
  }
}

/**
 * The default panel uses the OpenAI and Anthropic seats and their existing rubric calibration.
 * Add an explicit `google` seat to change the panel. Each seat still requires valid egress consent.
 */
import { readFileSync } from 'node:fs';
import { lifeosPath } from '../Paths.ts';

export type VisionRubricConfig =
  | { provider: 'panel' }
  | { provider: 'anthropic' }
  | { provider: 'openai'; level: 'medium'; fallback?: 'google' }
  | { provider: 'google' };
export interface VisionJudgeConfig { version: 1; suites: Record<string, VisionRubricConfig>; allow_private_images?: boolean }

/** What every suite without an entry gets: OpenAI and Anthropic both judge, and a case passes only when both pass. */
export const DEFAULT_VISION_JUDGE: VisionRubricConfig = Object.freeze({ provider: 'panel' }) as VisionRubricConfig;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function parseVisionJudgeConfig(value: unknown): VisionJudgeConfig {
  if (!object(value) || value.version !== 1 || !object(value.suites) || Object.keys(value).some((k) => !['version', 'suites', 'allow_private_images'].includes(k))) throw new Error('invalid vision judge config: expected version 1 and suites');
  if (value.allow_private_images !== undefined && typeof value.allow_private_images !== 'boolean') throw new Error('allow_private_images must be true or false');
  for (const [suite, entry] of Object.entries(value.suites)) {
    if (!suite.trim() || !object(entry)) throw new Error('invalid vision judge suite config');
    const only = (...keys: string[]) => Object.keys(entry).every((k) => keys.includes(k));
    if ((entry.provider === 'panel' || entry.provider === 'anthropic' || entry.provider === 'google') && only('provider')) continue;
    if (entry.provider === 'openai' && entry.level === 'medium' && (entry.fallback === undefined || entry.fallback === 'google') && only('provider', 'level', 'fallback')) continue;
    throw new Error('invalid vision judge provider: panel, anthropic, OpenAI medium (optional Google fallback), or Google required');
  }
  return value as unknown as VisionJudgeConfig;
}

function loadVisionJudgeConfig(path = lifeosPath('USER', 'CONFIG', 'vision-judge.json')): VisionJudgeConfig {
  let text: string;
  try { text = readFileSync(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, suites: {} };
    throw new Error('vision judge configuration unavailable');
  }
  return parseVisionJudgeConfig(JSON.parse(text));
}

export const IMAGE_CONSENT_NEEDED = 'needs consent: set allow_private_images to true in vision-judge.json';

export function privateImagesAllowed(path?: string): boolean {
  try { return loadVisionJudgeConfig(path).allow_private_images === true; }
  catch { return false; }
}

export function resolveVisionJudge(suite?: string, path?: string): VisionRubricConfig {
  const config = loadVisionJudgeConfig(path);
  const entry = suite && Object.hasOwn(config.suites, suite) ? config.suites[suite] : undefined;
  return entry ?? { ...DEFAULT_VISION_JUDGE };
}

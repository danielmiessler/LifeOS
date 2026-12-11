/** OpenAI image judge (Sol), run through codex on the ChatGPT subscription. openAiVisionBody/ResponseOf stay as the Responses payload contract.
 * Payload contract: https://developers.openai.com/api/docs/guides/images-vision
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { CROSS_VENDOR } from '../../../LIFEOS/TOOLS/models.ts';
import { inferenceDisabledBy, runCodexOnSubscription } from '../../../LIFEOS/TOOLS/Inference.ts';
import { faceBox } from '../../../LIFEOS/TOOLS/FaceBox.ts';
import { IMAGE_CONSENT_NEEDED, privateImagesAllowed } from '../../../LIFEOS/TOOLS/lib/VisionJudgeConfig.ts';

export interface VisionResponse { text: string; executed_model?: string; needsConsent?: true }

/**
 * An early refusal shared with the other vision seats. OpenAI also clears the actual
 * image content before it attaches an image that has no explicit identity clearance.
 */
export function guardVisionRequest(file: string, allowIdentity = false): void {
  if (!allowIdentity && /headshot/i.test(file)) throw new Error('identity guard: identity-bearing image requires explicit clearance (--allow-identity)');
  const disabled = inferenceDisabledBy();
  if (disabled) throw new Error(`inference disabled in this context (LIFEOS_INFERENCE_DISABLED=${disabled}); this probe must be deterministic`);
}

export function openAiVisionBody(prompt: string, bytes: Uint8Array, mime: string) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) throw new Error('unsupported vision image MIME type');
  return {
    model: CROSS_VENDOR.openaiJudge,
    reasoning: { effort: 'low' },
    store: false,
    max_output_tokens: 2048,
    input: [{ role: 'user', content: [
      { type: 'input_text', text: prompt },
      { type: 'input_image', image_url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`, detail: 'high' },
    ] }],
  };
}

export function openAiVisionResponseOf(value: unknown): VisionResponse {
  const j = value as { status?: unknown; error?: unknown; model?: unknown; output?: { type?: string; content?: { type?: string; text?: unknown }[] }[] } | null;
  if (!j || typeof j !== 'object' || j.error || (j.status !== undefined && j.status !== 'completed')) throw new Error('OpenAI vision response incomplete or failed');
  const text = (Array.isArray(j.output) ? j.output : []).filter((x) => x?.type === 'message')
    .flatMap((m) => Array.isArray(m.content) ? m.content : [])
    .filter((c) => c?.type === 'output_text' && typeof c.text === 'string').map((c) => c.text as string).join('\n').trim();
  if (!text) throw new Error('OpenAI vision response returned no text');
  return { text, ...(typeof j.model === 'string' && j.model.trim() ? { executed_model: j.model } : {}) };
}

/**
 * The OpenAI judge seat reads the image through `codex exec -i` on the signed-in codex CLI.
 * The image path stays local to the codex child.
 */
export const OPENAI_VISION_TIMEOUT_MS = 360_000;

export async function openAiVision(file: string | string[], prompt: string, allowIdentity = false, deps: {
  run?: typeof runCodexOnSubscription;
  detectFaces?: typeof faceBox;
  publicMaterial?: boolean;
  assertIdentityFree?: boolean;
  configPath?: string;
} = {}): Promise<VisionResponse> {
  // Several images go in one call, in order (codex exec -i per image): the frames of one clip are read together.
  const files = typeof file === 'string' ? [file] : file;
  if (!files.length) throw new Error('OpenAI vision needs at least one image');
  for (const f of files) {
    guardVisionRequest(f, allowIdentity === true);
    if (!['.png', '.jpg', '.jpeg', '.webp'].includes(extname(f).toLowerCase())) throw new Error('unsupported OpenAI vision image extension');
  }
  if (deps.publicMaterial !== true && !privateImagesAllowed(deps.configPath)) return { text: IMAGE_CONSENT_NEEDED, needsConsent: true };

  const checkedDir = allowIdentity === true || deps.assertIdentityFree === true ? null : mkdtempSync(join(tmpdir(), 'assay-vision-'));
  try {
    // Detect on private copies so a source file replaced after detection cannot change the attachment.
    const attachments = checkedDir ? files.map((file, index) => {
      const copy = join(checkedDir, `${index}${extname(file).toLowerCase()}`);
      try {
        copyFileSync(file, copy);
        const detected = (deps.detectFaces ?? faceBox)(copy);
        if (Array.isArray(detected?.faces) && detected.faces.length === 0) return copy;
      } catch { /* an unreadable or unclassifiable image needs explicit clearance */ }
      throw new Error('identity guard: could not clear image content; explicit clearance required (--allow-identity)');
    }) : files;
    const t0 = Date.now();
    const r = await (deps.run ?? runCodexOnSubscription)(prompt, CROSS_VENDOR.openaiJudge, OPENAI_VISION_TIMEOUT_MS, attachments);
    if (!r.ok) throw new Error(Date.now() - t0 >= OPENAI_VISION_TIMEOUT_MS - 1000 ? `OpenAI vision (codex) timed out after ${OPENAI_VISION_TIMEOUT_MS / 1000} s` : 'OpenAI vision (codex) failed');
    return { text: r.output };
  } finally {
    if (checkedDir) rmSync(checkedDir, { recursive: true, force: true });
  }
}

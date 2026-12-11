/**
 * EngineProbe — Doctor's reading of one Assay engine call (public issue #2446, @IvanLeontev-stack; public PR #2563,
 * @hjbrandt). A Cloudflare token that deploys Workers but lacks the Workers AI permission makes every judgment-layer
 * call fail open with HTTP 401, and nothing else says so. The probe asks through Assay's ask() (caller "probe"), the
 * path `bun LIFEOS/ASSAY/Engine.ts probe` takes, and this module turns its outcome into Doctor's verdict. Pure, so
 * each branch is tested without a network.
 */

export interface EngineProbeVerdict { ok: boolean; detail: string; fixCmd?: string }

const RERUN = 'then: bun LIFEOS/TOOLS/Doctor.ts --network';

/** The verdict for an engine answer. */
export function engineProbePassed(r: { model?: string | null; latency_ms?: number }): EngineProbeVerdict {
  return { ok: true, detail: `engine answered (${r.model ?? 'unknown model'}, ${r.latency_ms ?? '?'} ms)` };
}

/** The verdict for a failed ask(): an EngineError carries `kind` and, for HTTP, `status`. */
export function engineProbeFailed(e: unknown): EngineProbeVerdict {
  const err = (e ?? {}) as { kind?: string; status?: number; message?: string };
  const msg = (typeof err.message === 'string' ? err.message : String(e)).slice(0, 160);
  if (err.kind === 'http' && (err.status === 401 || err.status === 403)) {
    return {
      ok: false,
      detail: `engine refused the token (HTTP ${err.status}): CLOUDFLARE_API_TOKEN lacks the Workers AI permission for CLOUDFLARE_ACCOUNT_ID`,
      fixCmd: `add Account · Workers AI · Edit to the token in CLOUDFLARE_API_TOKEN (Cloudflare dashboard → API tokens), ${RERUN}`,
    };
  }
  if (err.kind === 'no-key') return { ok: false, detail: msg, fixCmd: `set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in <configRoot>/.env, ${RERUN}` };
  if (err.kind === 'disabled') return { ok: false, detail: `judgment layer disabled in this environment: ${msg}`, fixCmd: `unset LIFEOS_GLANCE_DISABLED and LIFEOS_INFERENCE_DISABLED, ${RERUN}` };
  if (err.kind === 'timeout' || err.kind === 'network') return { ok: false, detail: `engine unreachable (${err.kind}): ${msg}` };
  if (err.kind === 'http') return { ok: false, detail: `engine HTTP ${err.status ?? '?'}: ${msg}` };
  return { ok: false, detail: `engine call failed: ${msg}` };
}

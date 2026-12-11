/** Actual harness sessions, graded by the existing suite runner. No alternate grader. */
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runSuite, type EvalRunDeps, type EvalSuiteV2 } from './EvalRunner.ts';

export interface HarnessAdapter {
  /** Identifies the real carrier and configuration in persisted trial evidence. */
  id: string;
  /** Explicit offline fixture/replay; never a live harness certification. */
  offline?: boolean;
  runCase(input: { prompt: string; workspace: string }): Promise<{
    output: string;
    model: string;
    /** Content hashes of the context actually loaded by the harness. */
    context: Record<string, string>;
    /** Final-state evidence or transcript pointer, rather than claimed tool calls. */
    evidence: string;
  }>;
}

/** Files kept in a workspace snapshot; a larger tree is marked truncated rather than read whole. */
const SNAPSHOT_MAX_FILES = 2000;

/**
 * The trial's final workspace, read before cleanup: sha256 per regular file (symlinks are never followed) and one
 * digest over the sorted listing, so the evidence a run keeps describes what the agent left, not only what it said.
 */
export function snapshotWorkspace(root: string): { digest: string; files: Record<string, string>; truncated: boolean } {
  const files: Record<string, string> = {};
  let truncated = false;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (Object.keys(files).length >= SNAPSHOT_MAX_FILES) { truncated = true; return; }
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) files[relative(root, full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(root);
  const digest = createHash('sha256').update(Object.entries(files).map(([k, v]) => `${v}  ${k}`).join('\n')).digest('hex');
  return { digest, files, truncated };
}

/**
 * A failed trial says which kind it was: infra_unavailable when the harness itself threw, agent_incomplete when it
 * returned without the model, context receipts or final-state evidence. Both stay excluded from the score, as before;
 * how agent_incomplete should score is the principal's call.
 */
export async function runAgenticSuite(name: string, adapter: HarnessAdapter, requiredContext: string[],
  override: Partial<EvalSuiteV2> = {}, deps: Omit<EvalRunDeps, 'invoke'> = {}) {
  if (!adapter.id || !requiredContext.length) throw new Error('A harness id and required context receipts are necessary');
  if (process.env.LIFEOS_INFERENCE_DISABLED && !adapter.offline) throw new Error('Agentic evaluation is unavailable in an assert-only run');
  return runSuite(name, { ...override, requires_context: requiredContext }, {
    ...deps,
    invoke: async (options) => {
      const workspace = mkdtempSync(join(tmpdir(), 'lifeos-agent-eval-'));
      const started = Date.now();
      try {
        let r: Awaited<ReturnType<HarnessAdapter['runCase']>>;
        try { r = await adapter.runCase({ prompt: options.userPrompt, workspace }); } catch (error) {
          return { success: false, output: '', error: `infra_unavailable: ${String(error)}`, latencyMs: Date.now() - started, level: options.level ?? 'medium' };
        }
        if (!r.model || !r.evidence || requiredContext.some(key => !/^[a-f0-9]{64}$/.test(r.context?.[key] ?? ''))) {
          return { success: false, output: '', error: 'agent_incomplete: harness did not return required context, model and final-state evidence',
            latencyMs: Date.now() - started, level: options.level ?? 'medium' };
        }
        const snapshot = snapshotWorkspace(workspace);
        return { success: true, output: r.output, executedModel: r.model, latencyMs: Date.now() - started,
          level: options.level ?? 'medium', harness: { id: adapter.id, offline: !!adapter.offline, context: r.context, evidence: r.evidence, workspace: snapshot } };
      } catch (error) {
        return { success: false, output: '', error: `infra_unavailable: ${String(error)}`, latencyMs: Date.now() - started, level: options.level ?? 'medium' };
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  });
}

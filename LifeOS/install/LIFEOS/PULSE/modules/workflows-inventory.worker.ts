/**
 * The workflow inventory build off Pulse's main thread (2026-11-30). buildInventory reads every
 * source synchronously (launchd, agent jobs, definitions, the ledger's indexes, skills, projects),
 * about a second, and ran on every /api/workflows* request that found the 30 s cache stale, holding
 * every route meanwhile. It runs here instead and posts back the finished inventory, apps attached.
 * The worker lives as long as Pulse, so module-level state in the sources persists between builds
 * as it did on the main thread.
 */
import { buildInventory } from "../../WORKFLOWS/Inventory.ts";
import type { Sources } from "../../WORKFLOWS/Inventory.ts";
import { attachApps, loadAppConfig } from "./workflowApps.ts";

declare const self: { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

self.onmessage = (e: MessageEvent) => {
  const { id, appMap, opts } = e.data as { id: number; appMap: string; opts?: Partial<Sources> };
  try {
    self.postMessage({ id, value: attachApps(buildInventory(opts ?? {}), loadAppConfig(appMap)) });
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.stack ?? err.message : String(err) });
  }
};

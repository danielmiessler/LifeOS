/**
 * The misses read off Pulse's main thread (Pulse ISA ISC-1479, Assay ISA ISC-1139): Errata's false passes joined to the checks
 * they became, through Assay's own readMisses. It is async (about 20 s, nearly all Errata's cached attribution read), so this
 * worker speaks lib/worker-builder.ts's protocol by hand instead of through the synchronous workerHandler.
 */
import { readMisses } from "../../ASSAY/Overview.ts";

declare const self: { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

self.onmessage = (e: MessageEvent) => {
  const { id } = e.data as { id: number };
  readMisses().then(
    (m) => self.postMessage({ id, text: JSON.stringify(m) }),
    (err) => self.postMessage({ id, error: { message: err instanceof Error ? err.message : String(err) } }),
  );
};

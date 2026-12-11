/**
 * The memory vitals off Pulse's main thread (Pulse ISA F59, ISC-1157): the read walks the Cortex ledger, every
 * conversation memory and the people store, so it runs here and posts back only the JSON text, which holds counts,
 * dates and states and nothing a memory says. The projection itself is projectVitals in memory.ts, the same function
 * the in-thread fallback calls; the message protocol is lib/worker-builder.ts's.
 */
import { projectVitals } from "./memory";
import { workerHandler } from "../lib/worker-builder";

declare const self: { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

self.onmessage = workerHandler<null>(self, () => projectVitals());

/**
 * The Assay overview off Pulse's main thread (Pulse ISA F74): Assay's own read of its stores, posted back as JSON text.
 * The message protocol is lib/worker-builder.ts's.
 */
import { overview } from "../../ASSAY/Overview.ts";
import { workerHandler } from "../lib/worker-builder";

declare const self: { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

self.onmessage = workerHandler<null>(self, () => JSON.stringify(overview()));

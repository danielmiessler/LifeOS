/**
 * The router projection off Pulse's main thread (Pulse ISA F54, F55): the route ledger read and the git walk behind
 * its markers are synchronous, so projectRouter runs here and posts back only the JSON text. The message protocol is
 * lib/worker-builder.ts's.
 */
import { projectRouter, type RouterRequest } from "./router";
import { workerHandler } from "../lib/worker-builder";

declare const self: { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

self.onmessage = workerHandler<RouterRequest>(self, (req) => projectRouter(req));

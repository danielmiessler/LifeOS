/**
 * The Replay reads off Pulse's main thread (Pulse ISA F60, ISC-1163): indexing and reading the record walks files, so
 * it runs here and posts back only the JSON text, which holds envelopes, counts, sizes and states, never a row's data.
 * The projection is project() in replay.ts; the protocol is lib/worker-builder.ts's.
 */
import { project, type ReplayReq } from "./replay";
import { workerHandler } from "../lib/worker-builder";

declare const self: { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

self.onmessage = workerHandler<ReplayReq>(self, (req) => project(req));

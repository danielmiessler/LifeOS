/**
 * The team projections off Pulse's main thread (Pulse ISA F54, ISC-1097): listRuns, viewRun and listRaces read every
 * run's transcripts, 1.5 to 2.8 s of synchronous work, so they run here and post back only the JSON text. The
 * projection itself is projectTeams in teams-routes.ts, the same function the in-thread fallback calls; the message
 * protocol is lib/worker-builder.ts's (ISC-1110).
 */
import { projectTeams, type TeamsRequest } from "./teams-routes";
import { workerHandler } from "../lib/worker-builder";
import { TeamError } from "../../TOOLS/lib/TeamRecord";

declare const self: { onmessage: ((e: MessageEvent) => void) | null; postMessage(m: unknown): void };

// A TeamError is an expected answer (404 or 400) and crosses the thread with its kind; anything else is a loud 500 on the main side.
self.onmessage = workerHandler<TeamsRequest>(self, ({ view, opts }) => projectTeams(view, opts), {
  kindOf: (err) => (err instanceof TeamError ? err.kind : undefined),
  describe: (err) => (err instanceof TeamError ? err.message : err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
});

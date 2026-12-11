/**
 * Child process for modules/fleet.ts (Pulse ISA F34, ISC-686, ISC-701): folds Fleet's skiff rows out of Replay, the
 * launch rows and the strike rows. Replay's scan is synchronous, so it runs here instead of on the Pulse event loop.
 * Input: one JSON argument { fromDate, since? }. Output: { runs, launches, offsets } where offsets feed the next,
 * incremental read.
 */
import { scan } from "../../REPLAY/lib/record";

const { fromDate, since } = JSON.parse(process.argv[2] ?? "{}") as { fromDate?: string; since?: Record<string, number> };
const r = scan({ fromDate, since, streams: ["event"], classes: ["personal"] } as never) as { rows: any[]; offsets: Record<string, number> };
const mine = r.rows.filter((x) => x.writer === "fleet" && typeof x.data?.meta?.what === "string");
const label = (m: any) => (typeof m.label === "string" && m.label ? m.label : null);
const runs = mine.filter((x) => x.data.meta.what === "skiff-run").map((x) => ({
  at: x.ts as string, machine: String(x.data.meta.machine), skiff: String(x.data.meta.skiff), exit: Number(x.data.meta.exit), seconds: Number(x.data.meta.seconds), label: label(x.data.meta),
}));
const launches = mine.filter((x) => x.data.meta.what === "skiff-launch").map((x) => ({
  at: x.ts as string, machine: String(x.data.meta.machine), skiff: String(x.data.meta.skiff), label: label(x.data.meta),
}));
process.stdout.write(JSON.stringify({ runs, launches, offsets: r.offsets }));

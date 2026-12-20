import { liveLeases, readLeases } from "./leases";
import { pendingReservations, reservationFor, workerSnapshot, freeRamGb, pickWorkerHost, type PlacedRun, type WorkerOptions } from "./placement";
import type { RunSize } from "./run-caps";

type Projection = Pick<WorkerOptions, "size" | "packageCaps" | "runner" | "morph">;

type BoxRoom = {
  host: string;
  reservation: RunSize;
  load5?: number;
  cores?: number | null;
  freeRamGb?: number;
  running: number;
  additional: number;
  reason?: string;
};

export type UnitCeiling = {
  reservation: RunSize;
  boxes: BoxRoom[];
  computed: number;
  maxUnits?: number;
  limit: number;
  counts: (id: string) => boolean;
  project: (request?: Projection, host?: string) => (() => void) | undefined;
};

export function unitCeiling(active: ReadonlySet<string>, maxUnits?: number, options: WorkerOptions = {}, estimate: WorkerOptions = options,
  pendingDispatch: (id: string) => (Projection & { host?: string }) | undefined = () => undefined): UnitCeiling {
  const snapshot = workerSnapshot("auto", options);
  const nowMs = options.nowMs ?? Date.now();
  const leases = liveLeases(readLeases(), nowMs);
  const { config, byName } = snapshot;
  const at = new Date(nowMs).toISOString();
  const pick = (host: string, placed: PlacedRun[], request: WorkerOptions) =>
    pickWorkerHost(host, { ...request, nowMs, runner: request.runner ?? "claude", morph: request.morph ?? false, linuxOnly: true, worktree: true, placed }, snapshot);
  // A Worker can start after the next dispatch decision. Charge its projected lease as soon as the ledger commits.
  const placed: PlacedRun[] = [...leases];
  const skipped = new Map(options.skipped);
  for (const [name, m] of byName) if (!Number.isFinite(freeRamGb(m, []))) skipped.set(name, "no free memory reading");
  const project: UnitCeiling["project"] = (request = {}, want = "auto") => {
    const spec = { ...options, ...request, skipped };
    const result = pick(want, placed, spec);
    if (!result.ok) return;
    const host = result.host.name;
    const { size, loadUnits } = reservationFor(config, config.machines.find(row => row.name === host), spec);
    return () => { placed.push({ host, ...size, loadUnits, at }); };
  };
  const workers = leases.filter(l => l.runner === "claude" || l.runner === "codex");
  const leased = new Set(workers.map(l => l.item.split("/")[0]!));
  const inactive = new Set<string>();
  for (const id of active) {
    if (leased.has(id)) continue;
    const pending = pendingDispatch(id);
    if (!pending) { inactive.add(id); continue; }
    const { host, ...request } = pending;
    if (host !== "local") project(request, host)?.();
  }
  const boxes = config.machines.map((row): BoxRoom => {
    const host = row.name, machine = byName.get(host), facts = machine?.facts;
    const held = placed.filter(l => l.host === host);
    const pending: PlacedRun[] = machine ? pendingReservations(machine, held) : [];
    const free = machine && freeRamGb(machine, pending);
    const running = workers.filter(l => l.host === host && active.has(l.item.split("/")[0]!)).length;
    const { size: reservation, loadUnits } = reservationFor(config, row, estimate);
    const box: BoxRoom = { host, reservation, load5: facts?.load?.load5, cores: facts?.cores, running, additional: 0,
      freeRamGb: Number.isFinite(free) ? free : undefined };
    if (row.prefer === "manual") return { ...box, reason: "manual-only" };
    const projected: PlacedRun[] = [...held];
    for (;;) {
      const result = pick(host, projected, estimate);
      if (!result.ok) return box.additional ? box : { ...box, reason: result.reason };
      if (box.freeRamGb === undefined) return { ...box, reason: "no free memory reading" };
      projected.push({ host, ...reservation, loadUnits, at });
      box.additional++;
    }
  });
  const computed = active.size - inactive.size + boxes.reduce((sum, b) => sum + b.additional, 0);
  return { reservation: reservationFor(config, undefined, estimate).size, boxes, computed, maxUnits, limit: Math.min(computed, maxUnits ?? computed),
    counts: id => !inactive.has(id), project };
}

export function describeCeiling({ reservation, boxes, computed, maxUnits, limit }: UnitCeiling): string {
  const cap = maxUnits === undefined ? "" : `, --max-units ${maxUnits}`;
  const describe = (s: RunSize) => `reservation ${s.cores} core${s.cores === 1 ? "" : "s"}, ${s.ramGb} GiB`;
  const title = `unit ceiling ${limit} (computed ${computed}${cap}), ${describe(reservation)}`;
  return [title, ...boxes.map(b => {
    const free = b.freeRamGb === undefined ? "unknown" : Number(b.freeRamGb.toFixed(2));
    return `${b.host} load5 ${b.load5 ?? "unknown"}, ${b.cores ?? "unknown"} cores, ${free} GiB free, ${b.running} running + ${b.additional} more`
      + (b.reservation.cores !== reservation.cores || b.reservation.ramGb !== reservation.ramGb ? ", " + describe(b.reservation) : "")
      + (b.reason ? ` (adds 0, ${b.reason.replace(/\s+/g, " ")})` : "");
  })].join(" | ");
}

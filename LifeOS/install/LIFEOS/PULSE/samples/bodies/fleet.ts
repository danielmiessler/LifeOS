/**
 * The fleet source's sample (Pulse ISA F67): a whole /api/fleet answer for an install whose roster lists no machine.
 * Three invented ships, one native job each, one skiff out and two weeks of skiff runs, drawn against a fixed anchor (the
 * reader's clock floored to the minute) so repeated polls give the same rows. Every name, chip and label is invented: no
 * real host, address, device or account.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The anchor every time is drawn from: the reader's clock floored to the minute. */
const anchorOf = (now: Date) => Math.floor(now.getTime() / MIN) * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

type Kind = "training" | "labelling" | "inference" | "agent" | "tool" | "other";

interface Ship {
  name: string; os: "macos" | "linux"; self: boolean; chip: string; model: string; cores: number; ramGb: number;
  gpu: { model: string; gb: number } | null; cpuPct: number; memPct: number; slots: number; models: number; loaded: string | null;
  placement: "prefer" | "normal" | "less" | "manual";
}

const SHIPS: Ship[] = [
  { name: "harbor-mini", os: "macos", self: true, chip: "Sample silicon 10-core", model: "Mac mini", cores: 10, ramGb: 32, gpu: null, cpuPct: 38, memPct: 61, slots: 2, models: 4, loaded: "sample-chat-8b", placement: "normal" },
  { name: "studio-north", os: "macos", self: false, chip: "Sample silicon 24-core", model: "Mac Studio", cores: 24, ramGb: 128, gpu: null, cpuPct: 22, memPct: 44, slots: 4, models: 9, loaded: "sample-coder-32b", placement: "prefer" },
  { name: "tower-east", os: "linux", self: false, chip: "Sample x86 16-core", model: "Linux tower", cores: 16, ramGb: 64, gpu: { model: "Sample GPU 24 GB", gb: 24 }, cpuPct: 57, memPct: 52, slots: 3, models: 6, loaded: "sample-vision-12b", placement: "normal" },
];

/**
 * [ship, kind, label, family, cpu %, mem GB, minutes running, on the GPU]: what each ship runs natively now. Labels fit
 * under a node on the fleet map whole, and a family reads as words, since the Jobs list names each job by it.
 */
const PROCS: Array<[string, Kind, string, string, number, number, number, boolean]> = [
  ["harbor-mini", "agent", "Plan the week", "Assistant", 18, 1.4, 42, false],
  ["harbor-mini", "tool", "Photo library index", "Photo indexer", 9, 0.8, 18, false],
  ["studio-north", "inference", "Local model server", "Model server", 14, 22.5, 310, false],
  ["tower-east", "training", "Train a classifier", "Trainer", 41, 9.6, 95, true],
  ["tower-east", "labelling", "Label garden photos", "Labeller", 8, 2.2, 27, false],
];

/** [ship, kind, label, family, hours ago it started, minutes it ran, on the GPU]: native jobs that finished earlier today. */
const DONE: Array<[string, Kind, string, string, number, number, boolean]> = [
  ["harbor-mini", "tool", "Back up the notes", "Backup", 7, 40, false],
  ["tower-east", "inference", "Caption the photo batch", "Captioner", 11, 120, true],
  ["harbor-mini", "agent", "Draft the weekly review", "Assistant", 5, 26, false],
  ["harbor-mini", "agent", "Sort the reading list", "Assistant", 14, 18, false],
  ["harbor-mini", "tool", "Photo library index", "Photo indexer", 9, 22, false],
  ["studio-north", "inference", "Local model server", "Model server", 20, 380, false],
  ["tower-east", "training", "Train a classifier", "Trainer", 16, 105, true],
  ["tower-east", "labelling", "Label garden photos", "Labeller", 6, 31, false],
  ["tower-east", "labelling", "Label garden photos", "Labeller", 18, 29, false],
];

/** [ship, skiff, label, minutes ago it ended, seconds, exit]: two weeks of skiff runs, newest first. */
const RUNS: Array<[string, string, string, number, number, number]> = [
  ["studio-north", "skiff-a41c", "Run the test suite", 35, 412, 0],
  ["tower-east", "skiff-b72e", "Build the docs site", 95, 188, 0],
  ["harbor-mini", "skiff-c13d", "Lint the notes app", 160, 74, 0],
  ["studio-north", "skiff-d58a", "Try a dependency upgrade", 290, 905, 0],
  ["tower-east", "skiff-e90f", "Render the weekly charts", 410, 236, 0],
  ["studio-north", "skiff-f24b", "Run the test suite", 26 * 60, 398, 0],
  ["harbor-mini", "skiff-g67c", "Package the desktop build", 30 * 60, 1240, 0],
  ["tower-east", "skiff-h35d", "Evaluate the classifier", 44 * 60, 1860, 0],
  ["studio-north", "skiff-i81e", "Run the test suite", 50 * 60, 405, 0],
  ["studio-north", "skiff-j46f", "Try a dependency upgrade", 3 * 1440 + 120, 870, 0],
  ["tower-east", "skiff-k12a", "Build the docs site", 3 * 1440 + 600, 192, 0],
  ["harbor-mini", "skiff-l59b", "Lint the notes app", 4 * 1440 + 30, 69, 0],
  ["studio-north", "skiff-m93c", "Run the test suite", 5 * 1440 + 200, 421, 0],
  ["tower-east", "skiff-n27d", "Render the weekly charts", 7 * 1440 + 60, 241, 0],
  ["studio-north", "skiff-o64e", "Benchmark the search index", 8 * 1440 + 300, 1530, 0],
  ["harbor-mini", "skiff-p38f", "Package the desktop build", 9 * 1440 + 90, 1275, 0],
  ["tower-east", "skiff-q71a", "Evaluate the classifier", 10 * 1440 + 400, 1790, 0],
  ["studio-north", "skiff-r15b", "Run the test suite", 11 * 1440 + 30, 402, 0],
  ["tower-east", "skiff-s82c", "Build the docs site", 12 * 1440 + 500, 201, 0],
  ["studio-north", "skiff-t46d", "Try a dependency upgrade", 13 * 1440 + 100, 860, 0],
];

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
}

function status(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  const checkedAt = iso(at - 4 * MIN);
  const machines = SHIPS.map((s) => ({
    name: s.name, os: s.os, self: s.self, reachable: true, error: null, checkedAt,
    chip: s.chip, model: s.model, cores: s.cores, ramGb: s.ramGb, gpu: s.gpu,
    load: { load1: Math.round((s.cpuPct / 100) * s.cores * 10) / 10, cpuPct: s.cpuPct, memPct: s.memPct, memUsedGb: Math.round((s.memPct / 100) * s.ramGb * 10) / 10 },
    inference: { ok: true, why: null, loaded: s.loaded, models: s.models },
    jobs: { ok: true, slots: s.slots, why: null },
    skiff: { ready: true, reason: null, lima: "1.0" },
    trouble: null,
    placement: s.placement,
  }));

  const active = [{ machine: "studio-north", skiff: "skiff-u03e", label: "Run the test suite", startedAt: iso(at - 3 * MIN), status: "Running" }];
  const skiffs: Record<string, Array<{ name: string; status: string; base: boolean }>> = {};
  for (const s of SHIPS) skiffs[s.name] = [{ name: "skiff-base", status: "Stopped", base: true }, ...active.filter((a) => a.machine === s.name).map((a) => ({ name: a.skiff, status: a.status, base: false }))];

  const work: Record<string, unknown> = {};
  const trail: Record<string, unknown[]> = {};
  for (const s of SHIPS) {
    const procs = PROCS.filter((p) => p[0] === s.name).map(([, kind, label, family, pct, memGb, minutes, gpu]) => ({
      kind, label, family, pct, memGb, startedAt: iso(at - minutes * MIN), work: true, ...(gpu ? { gpu: true as const } : {}),
    }));
    const ship = procs.reduce((n, p) => n + p.pct, 0);
    const skiff = active.some((a) => a.machine === s.name) ? 12 : 0;
    const other = Math.max(0, s.cpuPct - ship - skiff);
    const gpu = s.gpu ? 64 : null;
    work[s.name] = { at: iso(at - 20_000), mode: skiff ? "both" : procs.length ? "ship" : "idle", ship, skiff, other, gpu, procs };
    // Two hours of points, one a minute (the page hatches any gap over 90 seconds as not sampled), in a gentle wave so the
    // sparkline has shape.
    trail[s.name] = Array.from({ length: 121 }, (_, i) => {
      const t = at - (120 - i) * MIN;
      const wave = Math.round(6 * Math.sin((i / 5 + s.cores) / 3));
      return { t, ship: Math.max(0, ship + wave), skiff: i > 110 ? skiff : 0, other: Math.max(0, other - Math.round(wave / 2)), gpu: s.gpu ? Math.max(0, 60 + wave * 3) : null };
    });
  }

  const shipJobs = PROCS.map(([machine, kind, label, family, , , minutes, gpu]) => ({
    machine, kind, label, family, startedAt: iso(at - minutes * MIN), lastSeen: iso(at - 20_000), live: true, ...(gpu ? { gpu: true as const } : {}),
  }));
  // Native jobs that finished earlier in the day, so the timeline has history beside what runs now and every job in the
  // Jobs list has a median.
  for (const [machine, kind, label, family, hoursAgo, minutes, gpu] of DONE) {
    shipJobs.push({ machine, kind, label, family, startedAt: iso(at - hoursAgo * HOUR), lastSeen: iso(at - hoursAgo * HOUR + minutes * MIN), live: false, ...(gpu ? { gpu: true as const } : {}) });
  }

  // Runs Fleet placed and still has out (ISC-1555): a worker's label is slug/lane, any other run is its program's name.
  const placed = [
    { host: "studio-north", kind: "worker", label: "docs-site/lane-b", startedAt: iso(at - 9 * MIN) },
    { host: "tower-east", kind: "job", label: "render", startedAt: iso(at - 4 * MIN) },
  ];

  const runs = RUNS.map(([machine, skiff, label, minutesAgo, seconds, exit]) => ({ at: iso(at - minutesAgo * MIN), machine, skiff, exit, seconds, label })).reverse();
  const day = runs.filter((r) => at - Date.parse(r.at) <= DAY);
  const cpuOf = (k: "ship" | "skiff" | "other") => SHIPS.reduce((n, s) => n + ((work[s.name] as Record<string, number>)[k] ?? 0) * s.cores, 0) / SHIPS.reduce((n, s) => n + s.cores, 0);
  const ship = Math.round(cpuOf("ship")), skiff = Math.round(cpuOf("skiff")), other = Math.round(cpuOf("other"));

  return {
    generatedAt: iso(at),
    checkedAt,
    stale: false,
    machines,
    skiffs,
    runs,
    active,
    placed,
    work,
    trail,
    shipJobs,
    cpu: { ship, skiff, other, idle: Math.max(0, 100 - ship - skiff - other), unknown: 0 },
    modes: { idle: 0, ship: 2, skiffs: 0, both: 1, down: 0, unread: 0, failed: 0 },
    counts: {
      machines: machines.length, up: machines.length,
      cores: SHIPS.reduce((n, s) => n + s.cores, 0), ramGb: SHIPS.reduce((n, s) => n + s.ramGb, 0),
      gpuGb: SHIPS.reduce((n, s) => n + (s.gpu?.gb ?? 0), 0), slots: SHIPS.reduce((n, s) => n + s.slots, 0),
      inference: machines.length, skiffReady: machines.length, skiffsOut: active.length,
      runs24h: day.length, failed24h: day.filter((r) => r.exit !== 0).length,
      medianSeconds: median(runs.map((r) => r.seconds)),
    },
    loading: { skiffs: false, runs: false },
  };
}

export const routes = {
  "/api/fleet": status,
};

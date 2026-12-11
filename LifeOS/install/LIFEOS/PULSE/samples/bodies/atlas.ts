/**
 * The atlas source's sample (Pulse ISA F67): /api/atlas and /api/atlas/insights for an install whose first Census sweep
 * never ran. An invented estate of about 130 assets (projects, repos, workers, domains, data stores, models, machines and
 * the trust layer) with the links between them, who saw each one, what changed in the last fortnight and a written
 * reading of the map. Every name is invented; domains use the reserved .example suffix, and no credential carries a value.
 * It reads as a well-kept estate (Pulse ISA F67: sample data never wears alarm styling): every asset live, every worker
 * reachable, the models current, and the fortnight's changes are arrivals and returns, never losses.
 */

/** A small seeded generator, so the sample is the same on every poll and on every machine. */
function seeded(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The fixed point every sample time is drawn back from: the start of the reader's current hour, so polls within the hour give identical rows. */
function anchorOf(now: Date): number {
  const d = new Date(now.getTime());
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

const DAY = 86_400_000;
const HOUR = 3600_000;

const PROJECTS = ["harbor-notes", "lantern-site", "tidepool", "quarry-api", "fieldbook", "orchard-cli", "compass-docs", "kiln"];
const DOMAINS = ["harbor.example", "lantern.example", "tidepool.example", "fieldbook.example", "kiln.example"];
const MODELS: Array<[string, string, string, string[]]> = [
  ["sample-large-3", "Example Labs", "current", ["deep", "review"]],
  ["sample-fast-3", "Example Labs", "current", ["quick"]],
  ["placeholder-pro-2", "Placeholder AI", "current", ["research"]],
  ["placeholder-mini-2", "Placeholder AI", "current", ["quick"]],
  ["local-open-8b", "Open weights", "current", ["local"]],
];

interface Asset { id: number; kind: string; canonical_key: string; display_name: string; status: string; first_observed_at: string; last_observed_at: string; attrs?: string }
interface Edge { kind: string; src: number; dst: number; status: string; attrs?: string | null }

function estate(anchor: number) {
  const r = seeded(2207);
  const assets: Asset[] = [];
  const edges: Edge[] = [];
  const at = (ms: number) => new Date(anchor - ms).toISOString();
  const add = (kind: string, name: string, attrs?: Record<string, unknown>, status = "active"): number => {
    const id = assets.length + 1;
    const first = Math.round(20 + r() * 260) * DAY;
    const last = status === "active" ? Math.round(r() * 5) * HOUR + 25 * 60_000 : status === "stale" ? Math.round(9 + r() * 20) * DAY : Math.round(40 + r() * 60) * DAY;
    assets.push({ id, kind, canonical_key: kind + "/" + name, display_name: name, status, first_observed_at: at(Math.max(first, last + DAY)), last_observed_at: at(last), ...(attrs ? { attrs: JSON.stringify(attrs) } : {}) });
    return id;
  };
  const link = (kind: string, src: number, dst: number, attrs?: Record<string, unknown>, status = "active") =>
    edges.push({ kind, src, dst, status, attrs: attrs ? JSON.stringify(attrs) : null });

  const machines = ["sample-desktop", "sample-laptop"].map((m) => add("machine", m));
  ["sample-nas", "sample-router"].forEach((s) => add("system", s));
  const projects = PROJECTS.map((p) => add("project", p));
  const repos = PROJECTS.slice(0, 7).map((p) => add("repo", p));
  repos.push(add("repo", "dotfiles"));
  projects.slice(0, 6).forEach((p, i) => link("DEPENDS_ON", p, repos[i]!));
  const files = ["src/index.ts", "src/routes.ts", "README.md", "ISA.md", "scripts/deploy.sh", "src/store.ts", "docs/setup.md", "src/sync.ts", "tests/api.test.ts", "config.toml", "src/feed.ts", "src/render.tsx", "Makefile", "src/schema.ts", "notes/plan.md", "src/auth.ts"];
  files.forEach((f, i) => link("OWNS", repos[i % 7]!, add("code", PROJECTS[i % 7] + "/" + f)));
  const workflows = ["nightly-backup", "feed-digest", "site-health", "weekly-review", "atlas-sweep"].map((w) => add("workflow", w));
  const tools = ["note-capture", "deploy-helper", "link-checker", "report-builder"].map((t) => add("tool", t, { scope: "tool" }));
  workflows.forEach((w, i) => link("RUNS_ON", w, machines[i % 2]!));

  const workers = ["notes-api", "site-edge", "feed-worker", "image-resizer", "auth-gate", "digest-mailer", "short-links", "search-api", "webhook-relay", "status-page"].map((w, i) =>
    add("worker", w, { cron: i % 3 === 0, workers_dev: i % 4 === 1, scope: "deployed" }));
  workers.slice(0, 7).forEach((w, i) => link("DEPLOYED_FROM", w, repos[i % 7]!));
  const domains = DOMAINS.map((d, i) => add("domain", d, { is_zone: i < 4 }));
  const dns: number[] = [];
  DOMAINS.forEach((d, i) => ["", "www.", "api."].slice(0, i === 4 ? 1 : i < 2 ? 3 : 2).forEach((pre) => { const id = add("dns_record", pre + d); dns.push(id); link("OWNS", domains[i]!, id); }));
  workers.slice(0, 8).forEach((w, i) => link("SERVES", w, dns[i % dns.length]!));
  const targets = ["harbor.example/login", "api.lantern.example", "tidepool.example/admin", "kiln.example"].map((t) => add("target", t));
  targets.forEach((t, i) => link("MONITORS", t, domains[i % domains.length]!));

  const stores = [
    ...["notes-db", "links-db", "analytics-db"].map((n) => add("d1_database", n)),
    ...["sessions", "feature-flags", "cache", "seen-items"].map((n) => add("kv_namespace", n)),
    ...["image-originals", "backups"].map((n) => add("r2_bucket", n)),
  ];
  stores.forEach((s, i) => link("USES", workers[i % 8]!, s));

  const sources = [add("model-source", "workers-config", { coverage: "scanned" }), add("model-source", "workflow-steps", { coverage: "scanned" })];
  const models = MODELS.map(([id, vendor, registry, lanes]) => add("model", id, { id, vendor, registry, lanes }));
  models.forEach((m, i) => link("REGISTERED_IN", m, sources[i % 2]!));
  add("registry-snapshot", "notes-api@deployed", { worker: "notes-api", deployed: at(9 * DAY), behind: [] });
  add("registry-snapshot", "feed-worker@deployed", { worker: "feed-worker", deployed: at(3 * DAY), behind: [] });
  const useStatus = ["tracks", "tracks", "pinned", "auto-moving", "tracks", "tracks"];
  [...workers.slice(0, 6), ...workflows, ...tools].forEach((c, i) => link("USES", c, models[i % models.length]!, { status: useStatus[i % useStatus.length] }));

  const services = ["sync-agent", "backup-daemon", "local-model-server", "dashboard", "mail-bridge", "media-indexer", "print-spooler"].map((s) => add("service", s));
  services.forEach((s, i) => link("RUNS_ON", s, machines[i % 2]!));
  ["living-room-speaker", "office-printer", "garage-sensor", "porch-camera", "thermostat", "spare-tablet"].forEach((d) => add("device", d));

  const creds = ["cloud-api-token", "mail-api-key", "search-api-key", "backup-encryption-key", "repo-deploy-key", "model-api-key-a", "model-api-key-b", "webhook-secret", "dns-api-token", "analytics-key"].map((c) => add("credential", c));
  creds.slice(0, 9).forEach((c, i) => link("HOLDS", i < 7 ? workers[i]! : machines[i % 2]!, c));
  const controls = [["deploy-review", "blocking"], ["secret-scan", "blocking"], ["cost-alert", "advisory"], ["dependency-audit", "advisory"]].map(([c, mode]) => add("control", c!, { mode }));
  [["delete-backups", false, "estate"], ["rotate-keys", true, "estate"], ["publish-site", true, "project"], ["send-email", false, "project"]].forEach(([c, reversible, blast], i) => link("GUARDED_BY", add("capability", c as string, { reversible, blast }), controls[i]!));
  [["inbound-email", "untrusted", true], ["web-forms", "untrusted", false], ["feed-items", "untrusted", true]].forEach(([c, trust, persists], i) => link("FLOWS_INTO", add("ingest", c as string, { trust, persists }), workflows[i]!));
  link("SERVES", workers[8]!, dns[1]!);
  link("USES", workers[2]!, stores[6]!);

  const collectors: Record<string, string[]> = {
    project: ["projects", "github"], repo: ["github"], code: ["github"], workflow: ["projects"], tool: ["projects"], worker: ["cloudflare"],
    domain: ["cloudflare"], dns_record: ["cloudflare"], target: ["injection"], d1_database: ["cloudflare"], kv_namespace: ["cloudflare"], r2_bucket: ["cloudflare"],
    model: ["models-lifeos", "models-workflows"], "model-source": ["models-lifeos"], "registry-snapshot": ["models-cloudflare"], machine: ["infra-inventory"],
    service: ["launchd"], system: ["infra-inventory"], device: ["gear"], credential: ["secrets"], capability: ["infra-inventory"], control: ["infra-inventory"], ingest: ["injection"],
  };
  const observations = assets.flatMap((a) => (collectors[a.kind] ?? ["projects"]).map((collector) => ({ asset_id: a.id, collector, fresh: a.status === "active" ? 1 : 0, last_seen: a.last_observed_at })));
  // The fortnight's changes: new assets the collectors found, and two that came back after a redeploy or a restart.
  const arrived = [workflows[4]!, tools[3]!, stores[5]!, dns[2]!, workers[6]!, services[5]!];
  const lifecycle = [
    ...arrived.map((id, i) => ({ asset_id: id, event: "new", at: at((i * 2 + 1) * DAY + 3 * HOUR), detail: "First seen by its collector." })),
    { asset_id: workers[3]!, event: "stale->active", at: at(4 * DAY), detail: "Seen again after a redeploy." },
    { asset_id: services[2]!, event: "stale->active", at: at(6 * DAY), detail: "Running again on the sample desktop." },
  ];
  return {
    assets, edges, observations, lifecycle,
    unregistered: [],
  };
}

function snapshot(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  return { available: true, snapshot_age_ms: 25 * 60_000, generated_at: new Date(anchor - 25 * 60_000).toISOString(), ...estate(anchor) };
}

const NARRATIVE = [
  "## Running the system",
  "Ten workers carry the estate's traffic: 9 are served on a domain or workers.dev and the last runs on a schedule, so every one has a way in. Seven background services run across 2 machines, and 5 workflows keep the backups, digests and health checks moving.",
  "",
  "## Security",
  "Ten credentials are tracked and 9 are held by a worker or a machine, all seen in the last sweep. Four capabilities sit behind controls, and the three ingest points that take outside input each feed a workflow that checks it first.",
  "",
  "## How it connects",
  "Most links run from workers to the domains they serve and the stores they use. Six of the eight projects have a repo linked. The largest blast zone is the harbor.example zone, which owns 3 DNS records and the workers behind them.",
].join("\n");

function insights(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  return {
    available: true,
    metrics: {
      worker_wiring: { total: 10, served: 9, workers_dev: 3, cron: 4, service_binding_target: 1 },
      unwired_workers: 0,
      projects_no_repo: 2,
      blast_zones: [{ zone: "harbor.example", owns: 3 }, { zone: "lantern.example", owns: 3 }, { zone: "tidepool.example", owns: 2 }, { zone: "fieldbook.example", owns: 2 }],
      data_stores: [{ kind: "d1_database", n: 3 }, { kind: "kv_namespace", n: 4 }, { kind: "r2_bucket", n: 2 }],
      curated_targets: 4,
      auth_curation_gaps: 0,
    },
    metrics_at: new Date(anchor - 25 * 60_000).toISOString(),
    metrics_age_ms: 25 * 60_000,
    narrative: NARRATIVE,
    narrative_generated_at: new Date(anchor - 3 * HOUR).toISOString(),
    narrative_age_ms: 3 * HOUR,
    stale: false,
    generating: false,
  };
}

export const routes = { "/api/atlas": snapshot, "/api/atlas/insights": insights };

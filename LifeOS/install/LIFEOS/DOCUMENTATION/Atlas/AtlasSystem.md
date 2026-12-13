---
last_updated: 2026-11-04T19:00:00Z
last_updated_by: da
convention: lifeos-freshness-v1
version: 1.0.5.1
---

# Atlas — the map of the estate

> **Atlas is the map of what we own: the visual of the estate, drawn from Census.** Census (`../Census/CensusSystem.md`) is the asset management system, the register of everything owned. Atlas shows the estate part of that register as a queryable graph: Cloudflare workers, domains, DNS records, repos, projects, scanner targets, launchd services, machines, gear — reconciled from sources of authority into the local Replay record, folded into one graph by Census, and drawn as the 3D Map on the ATLAS tab in Pulse. Atlas keeps no database of its own. It is the current-state half of the LifeOS thesis made concrete: before you can climb toward an ideal state you need an accurate picture of the state you're in.

**Current-state split:** Census holds the state of owned assets and Atlas maps it, Conduit (`../Conduit/ConduitSystem.md`) is the principal's observed activity, and Vigil (`../Vigil/VigilSystem.md`) carries events.

**Inside Census (since 2026-11-05).** Atlas's assets are Census's observed estate kinds (`../Census/CensusSystem.md`, AD-12): domains, DNS records, services, stores, repos, machines, credentials, ingest surfaces, capabilities, controls, accounts and projects. Atlas is not the authority for any of them. Each asset's truth is the outside source a collector reads (Cloudflare, GitHub, the host, the curated files), and its history is in the Replay record as `observe` rows that a collector writes only when an asset appears, changes or expires, plus one row per sync run with its completeness. The collectors that fill those kinds and the graph queries (`owns`, `blast`, `exposed`, `reach`) are Census's too: they live in `LIFEOS/CENSUS/estate/` and run as `bun LIFEOS/CENSUS/Census.ts estate <command>`. Atlas itself is the Pulse map. How each Atlas asset kind maps to a RES kind, and which ones are not nouns at all, is `ATLAS_KIND_MAP` in `LIFEOS/CENSUS/genera.ts`. Credential, ingest, capability and control rows stay on this machine and never ship to the cloud until they can be sealed.

Modeled on CNCF Cartography's design (sync-and-expire collectors, per-source observations, first/last-seen stamps on every fact), rebuilt LifeOS-native: TypeScript, the Replay record as the store, no server daemon, no Neo4j.

## Where things live

| Piece | Path |
|---|---|
| CLI + store + collectors | `LIFEOS/CENSUS/estate/` (`Estate.ts`, `Store.ts`, `collectors/*.ts`) |
| Graph state | the local Replay record: graph rows (`Graph.ts`) written on change, folded by the Census `things-atlas` view (`LIFEOS/MEMORY/STATE/statvs-views/things-atlas*`). The previous SQLite store has been retired. |
| Redacted Pulse snapshot | `~/.local/state/lifeos/atlas/snapshot.json` |
| Event hints | `~/.local/state/lifeos/atlas/events.jsonl` |
| Hint hook | `hooks/AtlasEventCapture.hook.ts` (PostToolUse: Bash, Write, Edit, MultiEdit) |
| Background service | `com.lifeos.atlas` — launchd (macOS, 15-min tick + WatchPaths on events file) or a systemd --user timer plus a path unit on the events file (Linux, 15-min `OnUnitActiveSec`; the path unit is the WatchPaths equivalent and fires `census estate tick` as soon as `events.jsonl` changes); installed by `LIFEOS/CENSUS/estate/InstallAtlas.ts` |
| Pulse | module `PULSE/modules/atlas.ts` → `GET /api/atlas`, `GET /api/atlas/insights`, `POST /api/atlas/insights/regenerate` → page `/atlas` (tier1 nav): the 3D estate Map + Insights + Browse + Gaps + Models tabs |
| Insights cache | `MEMORY/STATE/atlas-insights.json` (Inference narrative, keyed by metric content hash) |

## Architecture

**One writer class, one reader artifact.** Collectors are the only thing that writes graph facts. Each run takes the write lock (`~/.local/state/lifeos/atlas/write.lock`), reads the fold, applies the run in memory with the same sweep gate, and appends only what changed: asset and edge rows, RES `observe` rows, and one sync row. Hour-moving times (last seen, last run) are derived from sync rows, never rewritten per asset. Credential-shaped attr values (DKIM public keys) are stored as `{withheld, sha256}`. Readers fold the record; Pulse reads the exported snapshot and never folds on a page load. A crash mid-write leaves part of one run on the record, and that collector's next run writes the rest; a sweep only ever comes from a complete full run.

**Observations, not assertions.** Every asset carries per-collector `source_observation` rows — the same domain can be observed by `cloudflare`, `projects`, and `infra-inventory` at once, on ONE asset (canonical keys like `domain:example.com`, `cloudflare:worker:mysite`, `github:repo:owner/name`). An asset's lifecycle derives from ALL observations: active while any collector still sees it; stale, then expired, only when everyone has stopped. One source going quiet expires that source's observation, never the asset.

**Sync-and-expire with hard gates (the Cartography pattern, plus audit teeth).** Each run stamps what it saw. Sweeping — marking observations unfresh — happens ONLY on a successful, enumeration-complete, `full`-scope run, and only within that collector's own observations. A partial page, an API error, a rate limit → `PARTIAL` run, no sweep, prior state intact. Targeted runs are structurally incapable of expiring anything.

**Two-tier updates: reconciliation is truth, hints are latency.**
- *Reconciliation:* `census estate tick` runs a full sync when the last one is >1h old (launchd fires every 15 min).
- *Hints:* the `AtlasEventCapture` hook watches mutating tool calls (wrangler deploys, `gh repo` mutations, edits to PROJECTS.md/GEAR.md/infra-inventory.ts, launchctl ops) and appends `{ts, source}` hints. The launchd WatchPaths fires, `census estate tick` consumes the hints, and runs a *targeted* re-collect of just those sources. **Hints never write facts** — the collector re-pulls truth from the authority. A missed hint costs nothing; the hourly cycle heals.

**No secrets, ever (anti-criterion A1).** No token, key, or cookie value is stored, logged, or exported. Credential-class assets, when added, carry references only, and the snapshot strips their attrs at export. Even value-free, the graph is a map of the estate — hence local-only, outside git, behind FDE.

## Collectors (v1)

| Collector | Source of authority | Produces |
|---|---|---|
| `cloudflare` | CF API (token from `~/.claude/.env`, header auth only) | domains (zones + hostnames + workers.dev hosts), dns_records, workers (with `cron`/`workers_dev`/`queue_consumer` attrs), kv/r2/d1; edges: OWNS, SERVES (custom domain + workers.dev), ROUTE (zone routes), CALLS (service bindings, worker→worker) |
| `github` | `gh repo list` | repos (visibility, archived, pushed_at) |
| `projects` | `USER/PROJECTS.md` main table | projects; SERVES → domains, DEPLOYED_FROM → repos |
| `infra-inventory` | `CUSTOMIZATIONS/WORKFLOWS/Shared/infra-inventory.ts` (observed, never replaced) | targets, security-plane system node; MONITORS → domains, REGISTERED_IN |
| `launchd` | `~/Library/LaunchAgents/com.{lifeos,pai}.*` (plutil always `-o -`) | services, this machine; RUNS_ON edges |
| `systemd` | `~/.config/systemd/user/com.{lifeos,pai}.*.{service,timer}` (Linux sibling of `launchd` — unit files parsed directly, no subprocess) | services, this machine; RUNS_ON edges |
| `gear` | `USER/GEAR.md` tables | devices with category/role |
| `injection` | `collectors/injection-surfaces.ts` (structural, ships) + optional private overlay `USER/SECURITY/injection-surfaces.ts` | ingest (trust/channel/persists), capability (blast/reversible), control (layer/mode/fail-open), the `system:agent-context` node; edges: FLOWS_INTO, GRANTS, GUARDED_BY |
| `docker` | local Docker daemon (`docker ps -aq` + one batched `docker inspect`; registered only when the `docker` CLI is on PATH — elsewhere `census estate sync docker` fails as an unknown collector, like `systemd` on macOS; degrades to PARTIAL when the daemon is stopped) | containers — all states, not just running — with image/state/ports/networks/mounts/restart-policy/compose-project attrs; RUNS_ON edges to this machine (ported from public PR #2046, @asdf8675309) |
| `models-lifeos`, `models-projects`, `models-workflows`, `models-cloudflare`, `models-codex`, `models-raycast`, `models-claude-code` (`collectors/Models.ts`; one collector per source so each sweeps on its own) | `~/.claude` code, config and agent frontmatter; every repo `PROJECTS.md` lists; workflow definitions; deployed Workers (plain-text vars and the deployed bundle); codex config; Raycast AI (its model choice is in an encrypted store, reported unreadable); the carrier and alias pins in `settings.json` | `USES` edges from each consumer to a `model:<vendor>:<id>` asset, each labelled by `LIFEOS/TOOLS/ModelEstate.ts` as tracks, pinned, stale or auto-moving; one `model-source:<name>` asset per run carrying that source's coverage (scanned, degraded or unreadable). Only model ids are stored |

`launchd` and `systemd` are platform-exclusive: `Estate.ts` registers exactly one of them by `process.platform`, so a macOS install's collector set is unchanged and `census estate sync systemd` there fails as an unknown collector rather than reporting a permanently incomplete run.

Worker credentials come from the `cloudflare` collector, not `secrets` — each script's `/settings` response lists its `secret_text` binding NAMES, and the provider is the authority. Source-grepping a worker repo finds a small fraction, because most worker secrets are pushed with `wrangler secret put` and appear in no file.

v2 candidates (ISA § Not yet specified): UniFi/network devices, smart home, expenses/accounts, cloud observation feeder (D1 staging → local pull), credentials that live only at a vendor (OAuth grants, dashboard-issued tokens) — currently invisible to every collector.

## CLI

```
bun ~/.claude/LIFEOS/CENSUS/estate/Estate.ts <cmd>

sync [collector ...]        full reconcile (all collectors default)
sync X --targeted <scope>   scoped upsert-only run (never sweeps)
tick                        events-then-hourly entry (what the atlas workflow runs)
status                      per-collector runs + counts
owns <key>                  OWNS closure — what deleting <key> orphans
blast <key>                 inbound operational closure — what relies on <key>
exposed <key>               credentials <key> would leak if compromised (priority-ordered)
injection                   ingestion surfaces by trust class, with control coverage
reach <key>                 what an injection at <key> could ultimately drive
stale                       assets no collector sees anymore
unregistered                domains something SERVES but no curated target MONITORS
models [--json] [--scope <s>] [--stale]   every model, where it is used, each use's status, source coverage
insights                    deterministic metric tiles (what the Pulse Insights tab renders)
list [--kind --status --collector --fresh --bare --match]   assets matching the filters
edges <key> [--kind] [--in]   a key's edges, out (default) or in
credentials                 every credential with its holders
sql                         retired 2026-11-05 (exits 2); use list, edges or credentials
export                      rewrite the redacted Pulse snapshot
```

**Credentials in the graph (2026-07-24).** Credentials are assets (`kind: credential`); whatever stores one gets a `HOLDS` edge to it. Because `HOLDS` is an operational edge kind, one relationship answers both directions: `census estate exposed <asset>` walks outbound (OWNS+HOLDS) for the incident-response question — *this got compromised, what did it leak* — while `census estate blast credential:X` walks inbound for the rotation question — *what breaks when I rotate this*. Exposure output is priority-ordered, compromise-tier first, and a credential the registry never classified still carries its tier when the shapes match, so the most dangerous entries can't sort to the bottom.

Values never enter the graph. Collectors read names only, and `exportSnapshot()` blanks credential attrs before anything reaches Pulse.

Reconcile environment and deployment metadata so credentials known to only one source can still appear in the inventory.

**Trust boundaries in the graph (2026-08-19).** Infrastructure is only half the estate. The other half is every place where text somebody else wrote reaches the agent, and everything the agent can do once persuaded — prompt injection is a confused-deputy problem, so both halves have to be in the same graph or neither question is answerable.

Three asset kinds carry it. `ingest` is an entry point, with a trust class (`untrusted` / `semi` / `principal`), a channel, and — the property that matters most — whether content from it *persists* past the session. `capability` is a consequential action class with a blast domain and whether it can be undone. `control` is an enforcement point with its layer and, crucially, its **mode**: blocking, advisory, or human-gate, plus whether it fails open.

They wire through one node:

```
ingest --FLOWS_INTO--> system:agent-context --GRANTS--> capability
    \                                                      /
     `------------------ GUARDED_BY --> control <---------'
```

That single context node is the design, not a shortcut. Every untrusted surface converges on one context holding every capability, so the graph states the confused-deputy shape structurally instead of asserting it in prose.

**Which makes reach the wrong ranking.** `census estate reach ingest:feed` returns every capability, and so does every other wired surface. Sorting by reach puts everything at the top and says nothing. What actually varies is the control band — governed (something blocks), advisory-only (something watches), ungoverned (nothing) — and persistence. A poisoned page ruins one turn; a poisoned surface that writes into memory, an archive, a ledger, or a log re-enters context on every later recall with its provenance gone. `census estate injection` ranks by those two and names the ungoverned surfaces rather than counting them, because a number invites a lower number and a list invites a fix.

The registry splits along the release boundary: structural surfaces ship in `collectors/injection-surfaces.ts` (no identity, no hostnames), instance specifics live in a private overlay. The overlay may add a surface or amend one by id, and cannot delete a bundled one — "we removed the row" must never be how a real exposure leaves the census. A malformed overlay throws; a missing one degrades silently, which is the normal case on a public install.

Planning against the output belongs to the `ThreatModel` skill's `InjectionSurfaceMap` intent; the private controls register carries the live findings.

**Destructive-op doctrine:** `census estate owns`/`census estate blast` are DERIVED EVIDENCE for restore parity (Verification.md rule 6) — run them for the blast-radius preview, then confirm against the provider's authority API before any delete. Atlas never replaces the authority; the CLI prints this reminder on every owns/blast call.

## What it catches

- **Registration gaps:** `census estate unregistered` lists serving-but-uncurated domains: apps with traffic but no auth-boundary assertions in the hourly scanner.
- **Blast radius:** `census estate owns domain:example.com` lists the DNS records and hostnames a zone deletion would orphan.
- **Drift:** an asset that stops being observed goes stale visibly (Pulse GAPS tab + lifecycle events) instead of silently vanishing.

## Pulse surfaces

- **Map** — the whole estate as a 3D WebGL cloud, drawn by the same renderer as the Cortex graph (`Observability/src/components/cloud/GraphCloud.tsx`; Pulse ISA F13, 2026-11-05). Every asset in the redacted snapshot is one glowing dot, laid out by a 3D force layout seeded on kind clusters; the cloud orbits slowly (still for reduced motion). Click a dot or label to focus it: it and its direct neighbours light across every edge kind, and a card shows kind, sources, first and last seen, and its links to jump to. The command line lights every asset whose key, name or kind matches, and the panels below (inspector, connections, kinds, graph index, edge kinds, kind × source matrix, hubs, console) read the live snapshot.
- **Insights** — deterministic metric tiles (`census estate insights`) PLUS an Inference-generated narrative across three axes: *running the system*, *security*, *how things interconnect*. The `atlas` workflow's `insights` step (`Estate.ts insights --refresh`, code in `LIFEOS/CENSUS/estate/Insights.ts`) rewrites the metrics every run and asks `Inference --level high` for a new narrative only when the metrics hash differs from the one the narrative was written for; both land in `MEMORY/STATE/atlas-insights.json`. Viewing the page never calls a model: the GET reads that file and reports its age and `stale` (Pulse ISA ISC-56). The Regenerate button starts the workflow with `{"force":true}`. The Algorithm tab's summary works the same way through the `algorithm-tab-summary` workflow.
- **Browse** — every asset by kind with its per-source observations. **Gaps** — auth-curation gaps + stale + lifecycle events.

## Risks and incidents

Estate risks in the ThreatModel register name the assets they cover by Atlas
canonical key (`assets: [...]`). Cassandra (`../Cassandra/CassandraSystem.md`)
resolves each key when it shows a risk and marks any key Atlas does not hold, so a
retired or renamed asset shows up as a broken link on `/risk`. Once Aegis
(`../Aegis/AegisSystem.md`, designed) is built, a security incident attaches the
`census estate exposed` result for each asset it names.

## Absence-metric rule

**A metric that claims a thing is unused/orphaned/dead must be built on COMPLETE edge coverage — absence of one edge type is never absence of use.** Workers may still be invoked via default origins, routes, bindings, queues or schedules when they have no custom domain. Three checks keep these mechanisms in view: (1) the Cloudflare collector captures all six invocation mechanisms before any orphan query runs; (2) the `unwired_workers` metric requires a worker to have NONE of {SERVES, ROUTE, CALLS-target, cron, workers.dev, queue}; (3) the insights narrative prompt forbids calling anything "unused/dead/orphaned" unless `unwired_workers` or a stale count backs it. When adding a new asset type, enumerate every way it can be connected before writing an absence query over it.

**The same rule, inverted, governs the injection census: presence of a control is never evidence of coverage.** A surface with a `GUARDED_BY` edge is only as protected as that control's *mode*, which is why mode and fail-open are stored on the control and why the census reports blocking and advisory counts separately instead of a single "controlled" boolean. An advisory control is a detector, and a detector catches what an adversary who has not read it would write. Never let a row that says "guarded" stand in for a surface that is actually stopped. Equally: a surface absent from the registry is *unenumerated*, never safe — the census must say so rather than implying its list is the world.

## Lineage

Cartography (Lyft → CNCF Sandbox 2024) proved the model: typed nodes/edges, intel modules, sync-and-expire, drift detection. Atlas keeps the model and swaps the substrate (SQLite for Neo4j at first, and since 2026-11-05 the Replay record folded by Census, with no database at all) (the 2026-07-21 audit's concurrency finding: embedded columnar graph engines are single-write-process; SQLite WAL matches the multi-process no-daemon topology), TS collectors for Python modules, recursive CTEs for Cypher.

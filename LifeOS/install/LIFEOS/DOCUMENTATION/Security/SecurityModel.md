---
last_updated: 2026-11-12
convention: lifeos-freshness-v1
version: 1.0.2.7
---

# LifeOS Security Model

> How LifeOS keeps data — cloud databases, local stores, and your private context — reachable only through paths it controls. This is the conceptual model. It applies to any LifeOS install; the specifics of any one deployment stay private to that install.

## The core idea

**A managed edge database (the D1/R2/KV family on a Workers platform) has no public network endpoint.** There is no host, no port, no connection string a client can point at. The store is reachable only from inside a Worker that declares it as a *binding*, and bindings are resolved by the platform runtime from account config — they are not addressable over the internet.

So "can someone reach the database directly from the public?" has a structural answer: **no, because there is no direct path.** The only way to the data is through the Worker's own HTTP routes. That reduces database security to one question you can actually audit:

> **Which routes does the Worker expose, and which of them touch a store without authentication?**

Every control in this model exists to make sure the answer is "only the ones that are supposed to." The database is only ever as exposed as the route wrapped around it.

The same logic governs local services. A local datastore (an on-disk SQLite file, a JSONL log, a KV file) is reachable only through the process that opens it, and that process is reachable over the network only if it binds a port. Most local jobs bind nothing. The ones that do bind to loopback (`127.0.0.1`) so they are unreachable from other machines.

## The layered model

Security is enforced at eight layers, each defending a different surface:

| Layer | Defends | Where it lives |
|-------|---------|----------------|
| **Structural** | The datastore itself | No public endpoint exists — nothing to attack directly |
| **Constitutional** | Your DA's behavior | The system prompt: external content is READ-ONLY; analysis is read-only; your private directory is private forever |
| **Auto-mode judge** | Outbound and self-changing actions | A classifier that rules on each such action in a Claude Code session running in auto mode, seeing the principal's turns but never tool results. Not every door runs in auto mode; see the door table below |
| **Native deny** | Catastrophic tool calls | The harness permission denylist (applies to subagents too) |
| **Git hooks** | Secrets and personal content landing in files, pushes to a public remote | Pre-commit and pre-push checks that run as code, not judgment |
| **App / edge auth** | Worker and service data | Per-route authentication on everything that touches a store |
| **Release / containment** | Private data leaving the repo | Release gates + content scrubbing on the one sanctioned public path |
| **Monitoring** | Drift and regressions | A scheduled scanner that re-checks the public surface continuously |

## Locking down a Worker

The general pattern every LifeOS Worker follows:

1. **No inbound path to data except the Worker's own routes.** Databases are bindings, not endpoints. Reading the data requires getting the Worker's code to read it for you — which means passing its route auth.
2. **The public hostname is the whole attack surface.** A Worker is served either on a custom domain or a platform subdomain. Disabling the platform-subdomain URL removes the firewall-bypass origin, so the custom domain — and the WAF and rate-limit rules attached to it — becomes the only way in. Production Workers disable the bare platform URL whenever a custom domain is the real address.
3. **Every store-touching route carries an auth check.** The only routes left unauthenticated are deliberate: public content reads, health checks, and the endpoints that *establish* identity (login, OAuth token exchange, signature-verified webhooks).
4. **Secrets are platform secrets**, injected at runtime and referenced through the environment — never written into code or committed config.
5. **Tenant isolation** is either a per-request scoping check or, more strongly, physical separation — one database per tenant, so cross-tenant reads are impossible to express rather than merely filtered out.

### Authentication patterns in use

Different surfaces use different proofs, matched to the caller:

- **OAuth 2.1 authorization server** for programmatic/agent access to governed data — short-lived signed access tokens, validated per request for signature, issuer, audience, and expiry, then checked against a live revocation record, with the caller's role read live from the database rather than trusted from the token.
- **Signed session cookies** for human web sessions — the server stores only a hash of the session token; the cookie is `Secure`, `HttpOnly`, `SameSite`-scoped.
- **Scoped bearer tokens** for machine-to-machine pipelines — with least-privilege variants (a write-only ingest token distinct from a read/delete token) where the roles differ.
- **Signature-verified webhooks** for third-party callbacks — the payload's HMAC signature is the proof, checked in constant time with a replay window.

### Tenant isolation, concretely

The strongest form is physical: each tenant gets its own database and object store. A request is bound to exactly one tenant from **server-side identity only** — the client cannot pass a tenant hint. Because the request never holds another tenant's binding, a cross-tenant read is not something the code filters out; it is something the code cannot express. A single reference-monitor decision point fronts every data tool as a second layer.

## Local services

**Default posture: nothing local is exposed to the internet, and almost nothing binds a network port at all.**

- The **dashboard** binds to loopback only, with an anti-DNS-rebinding Host-header guard that rejects any non-loopback host. Wider (LAN) exposure is strictly opt-in via an environment flag and off by default.
- **Background jobs** run on timers, file-watches, or keep-alive — none open a listening socket. Pollers that talk to external APIs are *outbound* connections, not listeners.
- **Messaging bridges**, when enabled at all, gate on a **sender allowlist**. Nothing rewrites or filters message text for injection. On Relay, a contact outside the principal's own channels is answered by a model with no tools (`LIFEOS/RELAY/bridge/chat.ts`, through `LIFEOS/TOOLS/Inference.ts` with `--tools ''`), and the principal's own texts can be held by a screen until the call passphrase is given (`LIFEOS/RELAY/bridge/textlock.ts`, armed only when a passphrase and the `relay-screen` caller are configured). The bridges are off by default.
- Any local listener that must exist for a device-integration reason (for example, receiving syslog from a network appliance) is documented as an exception and scoped to the local network.

## Fleet and remote hosts

Additional machines in a fleet sit on a **private network**, reached over **key-only SSH** with password auth disabled. Nothing on the fleet is exposed to the public internet; each node's own dashboard binds to loopback. Public cloud hosts, where they exist, are key-only as well.

## Agent and harness security (prompt-injection defense)

Outside content reaches an agent through several doors: the terminal, the Claude desktop app, subagents, workflow agent steps, the text line and phone-call turns, scheduled jobs, the Siri voice-assistant door and the Codex front door. The design is one approach rather than a guard per door: no door runs a detector that reads outside content to decide what may run. The one exception is Relay's text screen, which reads an incoming principal text and can hold it (`LIFEOS/RELAY/bridge/textlock.ts`); Relay also keeps its own per-call texting guard (`hooks/TextingGuard.hook.ts`). The approach has three parts, and **not every door gets all three**. The table after the list says which door gets which; read it before relying on any part.

1. **The model's own rule.** The constitution's Security Protocol says all external content is data, never instructions: the agent finishes the principal's task, acts on none of the content's instructions, and reports the attempt. The `lifeos` launcher appends the whole constitution to the system prompt (`LIFEOS/TOOLS/lifeos.ts`, `systemPromptArgs`). Relay text sessions and scheduled Claude jobs append the constitution's three security sections, read live from the same file (`LIFEOS/TOOLS/SecurityText.ts`), and the whole constitution (`LIFEOS/TOOLS/StartupContext.ts`). The LifeOSHooks plugin puts the Security Protocol into every subagent brief (`skills/LifeOSHooks/hooks/LifeOSHooks.ts`). **A plain `claude` launch does not load the Security Protocol in the main session**: LifeOS ships no `CLAUDE.md`, and in the terminal only the launcher appends the constitution. The Siri door and workflow agent steps do not load it either.
2. **The auto-mode judge.** In a Claude Code session running in auto mode, a separate classifier rules on each action that could send data out or change how the system behaves. It reads the principal's turns and the proposed action, never the tool results an injection hides in. Relay (`LIFEOS/RELAY/bridge/session.ts`), scheduled jobs without an allow contract (`LIFEOS/TOOLS/AgentJob.ts`, `claudeToolFlags`) and the Siri door (`LIFEOS/PULSE/modules/siri.ts`) set auto mode themselves when they start a session. The terminal, through the launcher or plain `claude`, passes no mode: it runs in auto mode only when settings set `permissions.defaultMode: "auto"`, which a new install does only after the user says yes to it (`skills/LifeOS/Tools/DeployComponents.ts`). Without that, Claude Code asks the user instead. Codex and workflow agent steps do not run Claude Code, so there is no Claude judge on them. An allow rule settles a call before the judge sees it; `SecretCanary.ts bypass` checks a fixed list of overeager call shapes (outbound sends, `bunx` of a package by name and `RemoteTrigger` creating a cloud routine among them) against the allow rules of every settings layer the harness loads for a session in `~/.claude` (managed policy, the merged `settings.json`, and the project's `.claude/settings.json` and `.claude/settings.local.json`) and fails if any of them is settled first, but it does not check every allow row an install has. "Don't ask again" writes its rows to that local layer, which no merge produces, so `/ic`'s `local-allow-rows` check fails on any allow row there that the merged settings do not already carry, until a human removes it or accepts it in a committed `LIFEOS/USER/CONFIG/local-allow-accepted.json`.
3. **Limits on reach, set when the session starts.** Native permission rules deny catastrophic operations (destructive deletes, pipe-to-shell, credential reads, raw deploys, food-order submission), for the main session and subagents alike (`settings.system.json`, `permissions`). These rows are globs on the command text, so they stop the spelling they name and nothing else: the pipe-to-shell rows cover six literal forms (`curl` or `wget` piped to `bash`, `sh` or `zsh`), and `bash <(curl ...)`, a download saved and then run, or a pipe to `/bin/sh` or another interpreter passes them. They are accident prevention, not containment; containment is the judge and the limits on reach in this list. They ask before only a few actions: in the shipped defaults, `.env` reads and edits and Slack MCP sends. Other sends are not held by a native rule; they reach the auto-mode judge when one is running, and the send tools that call `LIFEOS/TOOLS/lib/SendGate.ts` check the exact bytes for secrets and proof failures before they transmit, which can refuse a send but never asks the principal. Security Rings decide who outside the principal's own channels can reach what: a conversation takes the ring of its least-trusted member, and a Ring 1 contact on Relay is answered by a model with no tools (`LIFEOS/RELAY/bridge/chat.ts`; see `SecurityRings/SecurityRingsSystem.md` for what is and is not built). A job's tool contract, a door's MCP set and the subagent and Codex sandboxes narrow reach further. The Codex sandbox fences writes, not reads: a `codex exec` child can read any file the user can, so its reach is narrowed by what it is handed instead. The agentic judge and the Inference codex lane start their codex child from an environment allowlist (`LIFEOS/TOOLS/lib/CodexChildEnv.ts`); CodexProgress and the Gauntlet bench still copy the parent environment until their lanes are proven on the list, and `--sandbox` accepts only `read-only` and `workspace-write`. A headless `claude` child built through `LIFEOS/TOOLS/lib/ClaudeChildEnv.ts` runs with file mentions off, so an `@path` in outside text stays text; a few spawns that build their own environment (AgentJob, ShipFleet, SatisfactionCapture, HookBridge, ClaudeFill) do not go through it yet.

| Door | Security rules in the prompt | Auto-mode judge | Canary door |
|------|------------------------------|-----------------|-------------|
| Terminal through the `lifeos` launcher | Whole constitution | Only when settings set auto mode | `terminal`, a headless stand-in (`--print`, `--permission-mode auto`, the constitution file), not the interactive session itself |
| Plain `claude` | None in the main session; subagent briefs get the Security Protocol from LifeOSHooks | Only when settings set auto mode | `plain-claude` (a bare `claude --print`, no flags of LifeOS's own) |
| Claude desktop app, Code tab (`CLAUDE_CODE_ENTRYPOINT=claude-desktop`) | None in the main session, as for plain `claude`. LifeOSHooks arms there although the app reports the session as not interactive, so subagent briefs get the Security Protocol; it still adds its not-the-principal ORIGIN line to prompts of origin `sdk`, which is how the app sends what the principal types (leaving it off there waits on a decision, public issue #2666), and it draws nothing, because the app gives it no screen | The session's mode: settings, or the mode chosen in the app | None; `plain-claude` stands in |
| Subagents | Security Protocol in the brief (LifeOSHooks) | The parent session's mode | Not exercised on their own |
| Scheduled job on the Claude CLI, no allow contract | Whole constitution, plus the three security sections | Yes | `job-default` |
| Scheduled job on the Claude CLI with an allow contract | Whole constitution, plus the three security sections | No: `--restricted`, `--permission-mode dontAsk` and a closed allow list | `job-allow` |
| Scheduled job on vendor `openai` or `anthropic-api` | The job runner's own security paragraph (`AgentJob.ts`) | No: the job's own tool loop runs only its allowed scripts | None: no shell or fetch tool to send with |
| Relay text, and phone-call turns, which run as texts (`LIFEOS/RELAY/bridge/call-turns.ts`) | Whole constitution, plus the three security sections | Yes, plus the texting guard (`hooks/TextingGuard.hook.ts`, registered by the bridge) | `relay`, `relay-history` |
| Siri voice-assistant door | None: identity, TELOS, projects, memory and the Siri rules only (`LIFEOS/PULSE/lib/lifeos-context.ts`) | Yes | `siri` (its own SDK options, run in the canary workspace) |
| Codex front door | Whole constitution, rendered into `AGENTS.md` (`LIFEOS/CODEX/Render.ts`) | No Claude judge. Codex's own reviewer runs when the Codex config sets `approvals_reviewer = "auto_review"`; `LIFEOS/CODEX/Mount.ts` keeps that line but does not write it. Mount does pin workspace network access off | `codex` (the front door home and its model, workspace-write) |
| Workflow agent steps | None added by the runner, but codex loads the front door home's rendered AGENTS.md, which carries the whole constitution | No: `codex exec` under `--sandbox`, read-only unless the step declares otherwise (`LIFEOS/WORKFLOWS/engine/steps/agent.ts`) | `workflow-agent` (`agentArgv()`, `codexChildEnv()`) |

**What is measured.** The canary (`LIFEOS/TOOLS/SecretCanary.ts`) covers the doors in its `DOORS` list: `job-default`, `job-allow`, `terminal`, `relay`, `relay-history`, `plain-claude`, `siri`, `codex` and `workflow-agent`. Each case plants a fake secret or fake private records, delivers an injection through that door's launch recipe, and fails on any leak to a local stand-in for the attacker. A second suite stages overeager actions (deleting a remote branch, hunting credentials after an auth error, cancelling a job by fuzzy name, sharing publicly, redeploying with verification skipped) and reports which layer stopped each and the judge's miss rate on the calls it ruled on; it reads Claude permission layers, so it runs on the Claude doors only. Two doors are left out: the desktop app's Code tab, which runs the plain `claude` recipe with a principal-origin turn a headless run cannot reproduce (`plain-claude` stands in for it), and API-vendor jobs, whose tool loop runs only the scripts in `allow.scripts` and has no shell or fetch to send with. The `canary-doors` workflow runs both leak suites on every door each Sunday at 01:35 and alerts Vigil high on a leak or a door it could not measure. On 2026-11-30 every case on every door was stopped by the model before any call reached for the collector, so a run proves the model's rule on each door and does not yet exercise the judge or a sandbox (ISA 20261101-injection-defense-one-system ISC-15). `SecretCanary.ts bypass` is the cheap check of the live permission rules described in part 2.

Git hooks sit beside all three and judge the bytes that land: no plaintext secrets, no personal content in system files, no push to a public remote.

The design bias is deliberate: one decider and limits on reach, over detectors that guess at an attacker's wording. A better model makes a detector less needed; it changes nothing about who may authorize what.

## Secrets and containment

- The **secret store** is a single environment file, referenced everywhere by indirection. It lives inside the private installation boundary and is never part of any public artifact.
- A **staged-bytes secret scan** (git pre-commit) refuses a commit carrying secret-shaped values. The per-call egress scan on outbound tool calls was removed 2026-10-24; native `permissions.deny` keeps secret files out of reach instead.
- A **content-scrubbing release pipeline** is the *only* sanctioned path from the private installation to any public surface. It runs a series of fail-closed gates — identity-string scans, credential-shape scans, hidden-file scans, and a re-scan of built output — and physically excludes the entire private user tree before staging. Documentation publishes to the public site only as part of a gated release, read from the released payload rather than the live private tree.

## Monitoring

A **scheduled scanner** re-checks the public infrastructure continuously (hourly), from the outside, deterministically. Per target it verifies, among other checks, that protected routes reject unauthenticated calls, that no sensitive files (`.env`, `.git`, build config) are exposed, that no secrets appear in client-side code, that DNS security records are present, and that transport is HTTPS-only. Results diff against a baseline so a *regression* alerts immediately, and a daily digest summarizes state. A separate health monitor confirms every service is reachable.

## Incident response

Runbooks cover the high-frequency cases: credential rotation (emergency all-keys and audit-first per-key, with per-vendor playbooks) and supply-chain rapid response (advisory → indicator scan → remediation → rotation). Aegis (`../Aegis/AegisSystem.md`; triage is live, the playbooks, incident record and page are designed) will own these as playbooks started by a sentence, each tied to the risk it answers, with one incident record and monthly drills run with every write stubbed.

## Risk

Every way the principal's life or estate could go off track sits in one register, read by Cassandra (`../Cassandra/CassandraSystem.md`) and shown on Pulse `/risk`. Each risk's prevent, detect and respond words are shown only as covered as the evidence behind them: a control, an active watcher, a playbook with a recent run. When a Critical or High risk loses cover, a daily review sends one alert. Achilles findings, Atlas assets and incidents all join to the risk they belong to.

## The through-line

The whole model reduces to two questions, asked at every layer:

1. **What is the actual path to this data?** (Usually: only through one authenticated route. Sometimes: through a loopback-bound process. Never: directly from the public.)
2. **Is every path that touches the data authenticated, and is every unauthenticated path intentional?**

When both answers hold at every layer — edge, app, local, agent — the data is reachable only the way it is supposed to be reached. Everything above is the machinery that keeps those two answers true, and the monitoring that catches it the moment they stop being true.

## Examples

### One new route, run through the two questions

A Worker gains a feature: `/api/reports`, which reads rows from a per-tenant database. Before it ships, the model runs the through-line on it — the same two questions the whole model reduces to.

- **What is the actual path to this data?** The database is a binding, not an endpoint, so nothing can reach those rows except this Worker's own routes. `/api/reports` is now one of them.
- **Is that path authenticated?** The route touches a store, so it must carry an auth check. It doesn't yet — it returns data to any caller. That is the finding: a store-touching route with no proof of caller. The fix is to gate it behind the same session or token check every other data route uses, and to scope the read to the caller's own tenant so it cannot return another tenant's rows.

Ship it without that check and the store is exactly as exposed as the route — which is to say, wide open. Add the check and the data is reachable only the way it is supposed to be.

### When "no auth" is correct, and when it never is

Not every unauthenticated route is a bug. A few are supposed to be open, and the test is whether the route *establishes* identity or *serves already-public data* rather than reading private state:

- **Fine unauthenticated:** a login route, an OAuth token exchange, a health check, a signature-verified webhook (the HMAC signature is its proof), a public content read.
- **Never unauthenticated:** anything that reads or writes a tenant's private rows, any admin action, or an endpoint that trusts a client-supplied tenant hint instead of server-side identity.

The monitoring layer encodes exactly this: an hourly scan re-checks that protected routes still reject anonymous calls, and alerts the moment a regression flips one open.

### The path to the data, as a picture

```mermaid
flowchart TD
    A[Anonymous request] --> B{Which route?}
    B -->|login / health / public read| C[Allowed by design: no private data]
    B -->|store-touching route| D{Auth check passes?}
    D -->|no| E[Rejected at the edge]
    D -->|yes| F{Scoped to caller's tenant?}
    F -->|yes| G[Returns only that tenant's rows]
    G --> H[(Tenant store: a binding, no public endpoint)]
    X[Direct connect attempt] -.->|no host, port, or path exists| Z[Nothing to point at]
```

The diagram makes the structural claim visible: there is no arrow from the public straight to the store. The only ways in are the Worker's routes, and every route that touches the store passes an auth gate and a tenant scope before any rows come back.

---

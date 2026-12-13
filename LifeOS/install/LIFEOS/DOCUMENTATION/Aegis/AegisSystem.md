---
version: 1.0.2.0
convention: lifeos-freshness-v1
status: partial
---

# Aegis — incident response

> When an alarm fires, Aegis has already looked before you read it and tells you
> whether it was us; when it was not, it opens the incident, one word from you
> starts the right playbook, it runs to containment on evidence, and the record
> shows what was hit and which risk's response it proved.

**Status: triage is live (2026-11-07); playbooks, record and page are designed, not built.** This doc describes the system the ISA commits to.
Until the rest is built, the playbooks run from the incident-response skill and the
`INC-NNNN` record lives in Vigil (`../Vigil/VigilSystem.md` § Incidents). Each
section below says what exists today where that differs.

Aegis owns incident response in LifeOS. It looks at every security alarm first
(**triage**), and it holds two things that today live apart: the **playbooks**, which run as intents you start with words, and the **incident
record**, the one place an incident lives from the first report to its close. It is
named for the shield.

## Triage

Every high or critical Vigil event of kind `security` that reports a touch (a canary touch, a tripwire) gets looked at before you have to. An event from any source that names no resource triage can check keeps its own Vigil routing and opens no incident; triage takes an alarm only when it names a resource it can check: a decoy R2, D1 or KV, a canary tripwire's bait, or the canary's decoy mailbox or Cloudflare account audit log, each named by its own alert id.
The workflow runs `bun LIFEOS/AEGIS/Triage.ts run`, which reads only our own records
for anything that touched the alarm's resource in the hour before it:

| Record | What counts |
|---|---|
| Workflows ledger | a run overlapping the window that wrote a file in its working directory or `Logs/` naming the resource while it ran |
| Claude Code transcripts | a tool call or result inside the window, in a main session or a subagent, naming the resource |

Anything that names the resource makes the verdict **ours**. Touching the same
service without naming it is **likely ours**, which says so and offers a closer
look. Nothing at all is **unknown**: Aegis opens a security incident whose outside
copies carry only its id, kind and state, and the text says nothing has been
contained. Every verdict is one Replay event from source `aegis`, which Vigil
texts. The evidence stays in `~/.local/state/lifeos/aegis/triage.jsonl` (0600).

Triage is code with no model in it, because an alarm's text can be written by the
attacker; the resource name is used only after it matches a strict pattern. It
never contains, rotates, deletes or sends anything else. Containment starts on your
word, through a playbook. `bun LIFEOS/AEGIS/Triage.ts replay <alarm-id>` re-runs
triage on a past alarm as a dry run.

## Playbooks are intents

A playbook is an intent with a trigger phrase, a stated set of containment steps,
and a dry run. You start it by saying it ("execute key rotation", "Cloudflare is
compromised"); the words are the approval. No page button starts one, because a
button on a local page is reachable from anything on the network.

| Playbook | Answers | Today |
|---|---|---|
| EmergencyRotation | a credential compromise across the whole compromise tier | built (skill intent) |
| KeyRotation | routine and per-key rotation, env audit | built |
| CompromiseTriage | "X is compromised": what it reached, through Atlas | built |
| CloudflareCompromise | someone in the Cloudflare account | built |
| NpmRapidResponse | a malicious or compromised dependency | built |
| BreachContainment | stopping an active breach | not built |
| ForensicCollection | preserving evidence before it is lost | not built |
| AccessRevocation | removing a person's or a service's access everywhere | not built |
| PostmortemPrep | the write-up after an incident closes | not built |

Every playbook, built or not, follows the same rules:

- It names exactly one Cassandra risk it responds to.
- It opens or updates an incident record before its first containment step.
- A start from an outside notice (a vendor email, an alert) confirms the notice through the vendor's own console or a known channel first, so a forged notice starts nothing.
- Its trigger phrases carry the same cancel guard EmergencyRotation has: a quoted, forwarded or hypothetical mention starts nothing.
- Each containment step completes only on a recorded probe result; a failed probe stops the playbook and names the step.
- Every permission boundary still holds inside it. Rotation stays plan-held except where EmergencyRotation's own contract says otherwise, deploys need a ship, and a message to anyone else needs the ask.

## One incident record

Each incident is one `INC-NNNN` record with a `kind`:

| Kind | Lifecycle |
|---|---|
| `production` | filed → picked-up → diagnosed → fix-ready → awaiting-approval → deployed → verified → closed (the existing Vigil F15 lifecycle, unchanged) |
| `security` | reported → confirmed → contained → eradicated → recovered → reviewed → closed |

A record also carries the Cassandra risk it answers, the Atlas assets it touched
(with the `census estate exposed` result for each), and the Achilles entries it opened.

A security incident's details never leave the machine. Its work-repo issue, Errata
entry, Vigil event and any cloud row carry only its id, kind and state, because during
a compromise the attacker may be reading those. Containment never waits on
bookkeeping: a failed Replay, Vigil, Pulse or GitHub write is queued and retried,
never in the way of the next step.

The store stays plain JSON in the private local state directory it uses today. The
move from Vigil is of ownership and code, not of where the data sits, and it is a
parity migration: every writer paused, a snapshot taken, every record compared one
by one after the move, the old tool path kept as a shim that forwards to Aegis.
After it there is exactly one incident store.

## Drills

A playbook that has never run is a hope. Each playbook has a dry run, and the `aegis-drill` workflow will run every dry run monthly with every write, rotation and send stubbed. The drill records which steps it exercised and which can only be proven by a real run (a vendor revoke, the master token roll, fleet propagation).
The drill runner refuses to start if any step is unstubbed, and the emergency
trigger phrases are never passed to a headless run. A failed drill writes one Vigil
event naming the playbook and the step.

Cassandra reads each playbook's last drill and last real run. A drill alone shows a
risk's respond leg as `rehearsed`, never as proven; a real run that closes an
incident shows it as proven on that date.

## Pulse `/ir` (planned)

Not built yet: no Pulse module serves `/ir` or `GET /api/aegis`, and the release ships neither, so both answer 404 today. Until the page exists, open incidents are read from Vigil (`../Vigil/VigilSystem.md` § Incidents). The page, once built, reads `GET /api/aegis` and never writes:

- open incidents, security first, with id, kind, state, age, linked risk and the running playbook's last step;
- routine probe incidents grouped by source;
- recently closed incidents with their evidence;
- the playbook catalog, each with its trigger phrases and last drill result;
- links to `/risk`, `/achilles` and `/atlas`, each of which links back.

## CLI

| Command | Does |
|---|---|
| `playbooks [--json]` | every playbook with its trigger phrases, risk, dry-run command and last drill |
| `drill <Playbook> --dry-run` | runs one playbook with every write stubbed and reports the steps exercised |
| `audit-stores` | exits 1 if any incident store exists outside Aegis |

## Not Aegis's job

| Job | Owner |
|---|---|
| Noticing a problem | Vigil, Bunker, the scanner, the canary, Achilles' finders (triage starts from what they noticed) |
| Deciding who hears about it | Vigil |
| Tracking weaknesses | Achilles |
| Risk scoring and coverage | Cassandra |
| Offensive testing | Pentest |

Some risks are not LifeOS's to answer (a market correction, a health event, an
earthquake). Those carry `outside` in the register and have no playbook, so they
never look covered.

## Neighbors

| Neighbor | Connection |
|---|---|
| Cassandra | each playbook backs one risk's respond leg; an open linked incident turns the risk hot; Cassandra reads drill and run history from Aegis |
| Vigil | hands every high or critical security alarm to triage (`vigil.security`), texts each verdict, detects production problems and hands them to Aegis, hears every incident open and close through Replay, and gets one event per failed drill |
| Achilles | a weakness found during an incident is registered there with a `risk_ref` that rolls up to the incident's risk |
| Atlas | `census estate exposed` gives each named asset's blast radius, attached to the record |
| Replay | every playbook start, step and close writes a row |
| Workflows | `aegis-drill` (planned) will run the monthly drills |
| Pulse | `/ir` will read `GET /api/aegis` (planned; not built) |

## Open question

Where a playbook runs when the workstation, the config repo or Cloudflare is itself
the compromised thing. It needs a clean-machine or phone path decided before it
becomes a criterion (ISA § Not yet specified).

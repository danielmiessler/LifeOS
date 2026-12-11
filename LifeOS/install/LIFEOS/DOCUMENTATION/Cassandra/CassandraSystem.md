---
version: 1.0.0.3
---

# Cassandra — the risk register

> Every way your life could go off track sits in one register you can read in a
> minute, and each risk shows honestly whether it's prevented, watched and answered.

Cassandra owns risk in LifeOS. A risk is a standing scenario that could take the
principal off their path, scored by likelihood and impact. Cassandra reads the two
levels of the register as one tree, judges whether each state word has something
real behind it, joins each risk to the findings, assets and incidents that belong
to it, and shows the result on Pulse `/risk`.

## Two levels, one tree

| Level | Id | Where the words live | Who writes them |
|---|---|---|---|
| Life risk | `Rn` (`R0`, `R1`, …) | the `## Risks` section of TELOS | the principal |
| Estate risk | `R-NNN` | the ThreatModel register under `USER/SECURITY/THREATMODEL/` | the ThreatModel skill |

Each estate risk names the life risk it is an instance of with `telos_ref`. An estate
risk with no parent sits in an "unparented" group, and an unparented High or Critical
row fails `validate`. Cassandra does not move the words: the life risks stay in TELOS
because a risk is a claim about the gap between current and ideal state
(`Telos/RiskRegister.md`). Cassandra owns reading, coverage, joins and display.

## Coverage only runs downhill

Each life risk carries three written words, `prevent`, `detect` and `respond`, each
one of `none`, `partial`, `have`, `unknown` or `outside`. The written word is the
ceiling: Cassandra shows the same cover or less, never more.

| Shown state | Means |
|---|---|
| `earned` | written `have`, and something live stands behind it |
| `rehearsed` | written `have` on respond, and the playbook has only been run with writes blocked |
| `partial` | written `partial`, with something behind it |
| `unearned` | written `have` or `partial`, with nothing behind it |
| `stale` | respond has a playbook, but no real run or rehearsal in the last 90 days |
| `none` | written `none` |
| `unknown` | nobody has checked, or a source Cassandra reads failed |
| `outside` | not LifeOS's to answer (a market correction, a quake) |

What stands behind each leg:

- **prevent:** a SecurityPosture control (`Tn`) the risk links, or an estate risk under it with mitigations.
- **detect:** an active Socrates question the risk links, or an active question or a finder Achilles knows named in an estate risk's `detect_refs` (free text never counts).

A source Cassandra cannot read makes the leg `unknown`, never `unearned`, so a broken file never reads as lost cover.
- **respond:** an incident-response playbook the risk links (`runbook:`), with its run history from Aegis.

`unknown` and `outside` never count as covered in any total, page or alert.

## Joins

```
Achilles entry ──risk_ref──> R-NNN ──telos_ref──> Rn <──link── Aegis incident
                               │
                           assets[] ──canonical key──> Atlas asset
```

- **Achilles:** an open critical or high entry whose `risk_ref` rolls up to a risk turns it hot. Open critical and high entries with no `risk_ref` are listed as unmapped and shown above the tree.
- **Aegis:** an open incident linked to a risk turns it hot. Incidents link a risk directly at the life level, because an incident can be life-level. Both incident id shapes, `INC-NNNN` and `INC-YYYYMMDD-slug`, are valid links.
- **Atlas:** each estate risk's `assets` list names Atlas canonical keys; `show` resolves them and marks any key Atlas does not hold.
- **Socrates:** the `telos-risks` questions take their answers from Cassandra.
- **Vigil:** Cassandra emits one event when a Critical or High risk loses cover on a leg, at most once per risk, leg and day. The text carries the risk id, level and leg, never the scenario.
- **Replay:** every change Cassandra sees in a risk, through Cassandra or by hand, writes one row naming the risk id and the change.

## CLI

`bun LIFEOS/CASSANDRA/Cassandra.ts <command>`

| Command | Does |
|---|---|
| `tree [--json]` | life risks with their estate risks nested, plus the unparented group |
| `show <Rn\|R-NNN> [--json]` | one risk with its score, level, words, review date, coverage and resolved links |
| `relations <Rn\|R-NNN> [--json]` | one risk's graph of estate children, open findings, questions, playbooks, incidents, controls, assets and work issues |
| `coverage [--json]` | the shown state for every leg of every life risk, with the reason |
| `hot [--json]` | hot risks and why, plus unmapped Achilles entries |
| `validate` | exits 1 on a parse error, a broken link or an unparented High or Critical estate risk |
| `review` | compares the register with the last read: one Replay row per change, one Vigil alert when a Critical or High risk loses cover on a leg (at most once per risk, leg and day), one event per source it could not read, and the risks past their review date. The `cassandra-review` workflow runs it daily (`observe` is an alias) |
| `audit-readers [--json]` | exits 1 when any file other than Cassandra and its libraries reads either register; prints a clean count otherwise |

## Privacy

The register is a map of where a life is weakest. No secret value appears in any
output, and in Observer mode health and finance scenario text stays off the page and
out of the API.

## Neighbors

| Neighbor | Connection |
|---|---|
| TELOS | holds the life-risk words; Cassandra reads them |
| ThreatModel | holds the estate rows; its register is a library Cassandra calls |
| Achilles | findings land on risks through `risk_ref` |
| Atlas | estate risks name assets by canonical key |
| Aegis | playbooks back the respond leg; incidents turn risks hot |
| Socrates | questions back the detect leg and ask Cassandra for answers |
| Vigil | hears when a Critical or High risk loses cover |
| Replay | records every risk change |
| Pulse | `/risk` reads `GET /api/cassandra` |

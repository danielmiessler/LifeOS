---
last_updated: 2026-11-06T20:30:00.000Z
last_updated_by: da
convention: lifeos-freshness-v1
version: 1.0.1.0
---

# Hydra

Hydra runs long LifeOS batch jobs across the principal's own machines over plain SSH. The coordinator copies one unit of a job to a head, runs it there inside the job's own sandbox under that head's own login, reads the result back, and appends it to the job's own checkpoint and to Replay as if it had played locally.

It exists because a single machine caps a batch run's width. `ModelSlots` holds every machine to a ceiling on model processes, so one Mac can run about ten model calls at once however many a job could use. Every head brings its own slots, so the run's width becomes the fleet's.

**State:** building. Code and ISA live in the Hydra private repo; this doc is the concept.

## The pieces

| Piece | What it is |
|---|---|
| Coordinator | The process on the principal's main machine that owns the job, builds each unit's payload, sends it, and records results |
| Head | A fleet machine the principal owns, reached through an alias in the principal's own SSH config |
| Heads file | One USER config file naming every head, its SSH alias and its slot count; host names and addresses live only in the SSH config |
| Adapter | What a job hands Hydra: the unit list, each unit's payload, a code bundle, a local player, and how a result is recorded |
| `play.ts` | The small file that runs the bundle on a head and prints one result line |

## How a run goes

```
coordinator builds payload → tree copied to head once → unit files copied → bundle plays in the job's sandbox → result line back → checkpoint + Replay
```

1. `hydra heads` asks every head over SSH for its bun, claude, codex and ripgrep versions, whether claude and codex are logged in, and any leftover Hydra files.
2. For each unit the coordinator builds the payload from what the sandboxed run would see here. For a Gauntlet Ship cell that is the item's already-cut sandbox tree, its answer key and its meta: never the source repo, a `.env`, a credential file, or USER or MEMORY data.
3. The item's tree crosses to a head once per run and is shared by every lane of that item there; each unit's own files cross per unit.
4. The head plays the unit inside the job's own sandbox under its own login and prints the result on the same SSH connection. The unit's files are removed when it ends, and its processes die when the connection closes.
5. Anything that goes wrong remotely (a dropped connection, a crash, a head fault, the job's own failure) plays the unit once more locally. A head that faults takes nothing more that run.
6. The coordinator appends each result to the job's checkpoint in the job's own shape, adding the head's name and tool versions. Scoring never depends on where a unit played. When the run settles, every Hydra file is removed from every head.

## Security

- **Owned hardware only.** Milestone 1 admits only the principal's own macOS machines; the heads file refuses anything else. Cloud heads would need their own security review.
- **No credential moves.** Each head uses its own model logins (a Claude token minted on that head, codex's own sign-in there); a lane plays only on heads where its login works. Lanes whose helpers need API keys stay on the coordinator.
- **The sandbox is the guard.** Model-written code runs only inside the job's own sandbox, the same profile the coordinator uses, which denies the network, writes outside its copy, and reads of the answer key and every home.
- **Least payload.** A head never sees more than the sandboxed run would see on the coordinator.

## How it connects

| Neighbor | Connection |
|---|---|
| Gauntlet | First job: Ship runs send lane-item cells to heads; the gate and scores are computed exactly as for a local run |
| ModelSlots | Each head keeps its own ceiling; no coordinator slot is held for a remote unit |
| Replay | Every unit result, and every head that is down or faults, writes a row through `writeEvent()` |
| Vigil | A head that is down at run start or faults mid-run emits an event |
| Workflows | A scheduled Hydra run is a Workflows definition; Hydra adds no scheduler |

## Commands

```sh
hydra heads [--json]                       # versions, logins and leftovers on every head
hydra clean                                # remove every Hydra file from every head
hydra run <adapter> [--local N] [args]     # play a job here and on every usable head
hydra report --run <log>                   # cells per minute, by head
```

---
name: tt
description: Team track — run this request with an agent team (a lead and a small roster of specialists) instead of the Native track. "tt" or "t" as the first or last word of a request means the same thing, and so do "on the team track", "use the team" and any ask for a team in their words, such as "spin up a full team". "tt race <request>" runs it on both tracks and compares them.
argument-hint: "<the request> | race <the request>"
version: 1.0.0.2
---

# tt — Team track

{{PRINCIPAL_NAME}} typing `/tt` or `/t` (or `tt` or `t` as the first or last word of a request) asks for this one request to run on the Team track. Run `$ARGUMENTS` that way. The track, its roster and its tool contract are `LIFEOS/DOCUMENTATION/Agents/AgentSystem.md` § Tracks; read that section before the first team run of a session.

**Done looks like:**

- The run has an ISA, and the team is composed for this ask from it: the builders this work needs, each holding named open criteria, plus a prover who holds none. A backend change gets no designer.
- The first line names the track and the team with what each holds, e.g. `Team track · engineer ISC-4,5 · designer ISC-9 · prover`, before any member starts.
- `Team.ts start` ran with {{PRINCIPAL_NAME}}'s words verbatim, the ISA and one `--member` per specialist; each member was spawned by its roster name with its role card from `Team.ts brief`, and the run is visible on Pulse `/agents` → Team.
- The prover's verdict is the ISA's own evals run through the row engine, criterion by criterion, never a hand check.
- I am the lead for the run: I route, decide what is mine to decide, file what is {{PRINCIPAL_NAME}}'s as decision cards, and write the ISA. The members do the work. A card answer settles a question about the work only; it never approves a deploy, push, send or other P6–P13 action.
- Build, test or modify work against an ISA still goes through the Development skill; the track changes who does the work, never what done means or how it is proven.
- `tt race <request>` runs the request on both tracks, scores both with the ISA's evals frozen at the start, and reports evals passed, wall time and tokens for each, with the race count beside them, since one race is never a verdict.
- The run is ended with `Team.ts end`, and no member or process outlives it.
- No gate is bypassed. `tt` picks a track, not a deploy, a push, a send or any other row of the Permission Boundaries table.

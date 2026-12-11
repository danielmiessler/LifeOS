# ModelProfiles

The card in PREFERENCES § Routing that says, in one line per model, what each model we can dispatch is for and how it fails, with the evidence behind every line kept in the install's profile file and re-checked whenever the lineup moves.

## Ideal State

- The card has at most eight lines, one per model the harness can dispatch today, and each names what that model is for and the way it fails. With the names masked, a fresh model reading only the card matches every line to its model.
- A line carries a strength only when the strength is differential (the model beats a named other model on the card at it), holds at the effort level and through the door we actually run it, and comes from our own measurement or two independent ones. Anything weaker stays in the profile file, tagged, and out of the card.
- Every claim in the profile file carries its source class (ours, independent, vendor, reputation, or the principal's stated preference), the date, and the registry key, model id and effort level it was measured at, so a line measured on an older release reads as stale once the registry moves.
- The principal's stated preferences stand in the card as they were set. Where evidence contradicts one, the report shows the disagreement with its evidence and leaves the line alone.
- Strong models from the independent top twenty that have no lane here are listed on a watchlist, each with what it would beat and a pointer to the Models intent, which adds lanes.
- The report opens with what changed in the card and why, then the disagreements, the stale profiles and the watchlist, and ends with the measurements still owed, each with the run that would settle it.

## Anti-criteria

- The intent never writes § Routing itself. The card change is a proposed diff that lands on the principal's yes, because the section is the principal's preference document.
- No card line rests on vendor marketing alone, or on a headline score set at an effort level or through a harness we do not run.
- No card line could describe another model on the card, and no line says only that a model is strong, smart or capable.
- No model id appears in the card; it names models, and the registry (`LIFEOS/TOOLS/models.ts`) holds the ids.
- A model we cannot dispatch never gets a card line, and the card never exceeds eight lines.

## Inputs

- Our own measurements first: each agent's file in `agents/` (levels, costs, measured runs), the Gauntlet benches under `LIFEOS/USER/GAUNTLET/`, which models the principal reacted well or badly to (`bun LIFEOS/ROUTER/ModelRetro.ts --days 30`), and cold head-to-head audits recorded in ISAs.
- The lineup: `bun LIFEOS/ROUTER/Router.ts lanes` and `bun LIFEOS/ROUTER/Router.ts models` name what can be dispatched, through which door, at which level.
- Independent measurement that publishes its method and effort level, read through `Skill("Research")`; vendor pages for hard facts only (context, output caps, price, levels).
- The card: `LIFEOS/USER/CONFIG/PREFERENCES.md` § Routing, the bullet that opens "What each model is for".
- The evidence: `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Upgrade/ModelProfiles.md`, one section per carded model plus the watchlist and the measurements owed.

## Tool contract

```bash
cd ~/.claude
bun LIFEOS/ROUTER/Router.ts lanes                  # what can be dispatched, door and level
bun LIFEOS/ROUTER/Router.ts models                 # registry key → model id, to stamp each profile
bun LIFEOS/ROUTER/ModelRetro.ts --days 30 --json   # which models the principal liked, per role
```

## Gotchas

- **Compare scores at the reasoning level you use.** A published score at another setting may not describe the model's responses or failure rate in this lane.
- **The evidence feeds itself.** A model only ever sent sweeps only shows up in the retro doing sweeps, so a profile that rests on the retro alone confirms the routing that produced it; an off-pattern probe is the way out.
- **A profile is model, level and door together.** The same model through a grounded single call, a file-reading ask and a sandboxed audit has different strengths and failures; record which door a measurement used.

## Output format

1. Card diff: the proposed lines against the current ones, each change with its reason.
2. Disagreements with the principal's stated preferences, each with its evidence.
3. Stale profiles: carded models whose measured id differs from the registry.
4. Watchlist.
5. Measurements owed, each with the command or run that would settle it.

## Evals

- compiled: Assay checks every output against the Ideal State and Anti-criteria above.

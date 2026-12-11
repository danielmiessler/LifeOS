# Quality loop

Nothing this skill makes reaches the speaker as a first draft. Visual work goes through `Skill("ArtDirection")`: a direction round before new or large work, the critique panel (`skills/ArtDirection/Tools/Critique.ts`) scoring against its rubric, and iteration on the named defects until the bar or a reported shortfall. Record the speaker's verdict with `skills/ArtDirection/Tools/Calibrate.ts`.

Critique.ts judges images and video, never a deck file, so a deck is judged by its slides as images. Export them (`Keynote.ts --export <talk folder>/keynote-png`; for an HTML deck, screenshots of every slide in `<talk folder>/deck-png`). When exporting a Keynote deck, run `bun skills/ArtDirection/Tools/Deliver.ts --deck-digest "<talk folder>/<Talk>.key"` and put the returned hash in the `deckSha256` field of `Brief.json`. Then run `Critique.ts --image <first slide> --images '<that folder>/*.png' --brief <Brief.json with kind "slides"> --out <talk folder>`, which writes `Critique.json` beside the deck.

- **A Keynote deck** is handed over with `Deliver.ts --artifact "<talk folder>/<Talk>.key" --to <review folder>` after `Proof.ts run --artifact <first slide>`. Deliver checks the deck digest, the passing `slides` critique, and the scored slide's bytes and freshness. After a deck edit, export the slides again, update `deckSha256`, and run the critique again. Deliver also refuses a destination that already holds a deck of that name.
- **An HTML deck** is served, not copied, so its hand-over is the URL once the critique passes.


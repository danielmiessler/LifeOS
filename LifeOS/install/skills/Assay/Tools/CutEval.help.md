# CutEval.ts — the cut-judgment eval

VideoEval checks that a rendered video is sound. CutEval checks the decisions before it: which words the cut plan takes out, read against the video the principal published. Code grades everything and no model is called.

A **case** is one raw recording and the master published from it. **Truth** is which raw words the master plays. The **candidate** is today's cut plan for the raw file at two points: **automatic** (approved spans) and **recommended** (approved plus needs-review).

## Commands

```bash
bun skills/Assay/Tools/CutEval.ts case add <name> --raw <file> --published <file>
bun skills/Assay/Tools/CutEval.ts case list
bun skills/Assay/Tools/CutEval.ts prepare <name>            # both word ledgers and today's plan; long, cached
bun skills/Assay/Tools/CutEval.ts score <name> [--json]     # the scorecard
bun skills/Assay/Tools/CutEval.ts leftovers <name> [--recommended] [--all] [--json]
bun skills/Assay/Tools/CutEval.ts leftovers --plan <cutplan.json> --words <words.json>   # any plan, no case needed
bun skills/Assay/Tools/CutEval.ts ledger add --case <name> --from <s> --to <s> --expect cut|plays --quote "<words>" \
    --family <family> --cause transcript|finder|placement|ruling|eval [--check replay|trials|none] [--accept recommended] [--errata <id>] [--said "<his words>"]
bun skills/Assay/Tools/CutEval.ts ledger list
bun skills/Assay/Tools/CutEval.ts ledger check [--record] [--json]
bun skills/Assay/Tools/CutEval.ts sheet <name> [--n 12] [--out <file.html>]
bun skills/Assay/Tools/CutEval.ts sheet read <labels.json>
bun skills/Assay/Tools/CutEval.ts listen <name> [--n 24] [--json]
```

Exit 0 ok · 1 a known moment that passed on the last recorded run fails, or a rate rose past it · 2 usage or input error.

## The scorecard

- The first line prints the master's speed when it is not 1x. A master sped up 1.25x prints 0.8x: its words sit 0.8 as far apart.
- **Left in:** runs he cut that the plan plays, per 10 finished minutes, by kind: `filler`, `retake` (the words come again right after), `passage` (12 or more words of content), `fragment`.
- **Over-cut:** runs the plan takes that he kept, by the class of span that took them. This is the damaging direction.
- **Pauses:** where both keep two neighbouring words, the quiet the plan leaves against the quiet the master leaves; waits 0.5 s looser or tighter are counted.
- **Agreement:** of what he cut, how much the plan cuts, and the reverse. The master is this pipeline's cut plus his corrections, so agreement flatters the pipeline; the two deltas are the signal.
- Filler truth comes from two transcripts and a recognizer drops fillers freely, so the filler kind is the noisiest line. The rendered-audio filler check (`voice-fillers` in VideoEval) is the measure for fillers.

## Leftovers

What a plan would play, by family, per 10 played minutes: `shortPiece` (under 1 s between two cuts), `doubledAtJoin`, `deadAir` (1.5 s or more), `edgeInWord`, `restart` (a phrase of 3 to 6 words played twice in a row), `editMarker`. A flag is a place to listen, never a counted mistake until the listening sheet has measured its family.

## Known moments

One line per reported mistake: where in which raw recording, what should happen there (`cut` or `plays`), its family and its cause. `ledger check` replays each against today's plan.

- The cause says where the fix belongs: `transcript` (words missing or mistimed), `finder` (a code finder missed or over-reached), `placement` (an edge landed wrong), `ruling` (the model's take-map call), `eval` (the measurement was wrong).
- A `ruling` mistake is refused a replay check: a replay runs today's code, so it could pass only by code overriding the model. It is checked by model passes (`trials`) and reads ungraded until then.
- `ledger add` records how many of the same family the plan plays at that moment, so a later run shows whether the class fell or only the one spot.
- A moment that fails without ever having passed on the record is **open**: printed on every run, never a failure. Once a recorded run has it passing, a later fail is a regression and exits 1.
- Run `ledger check` before and after any change to a finder, the cut conventions or the take-map instructions, and `--record` the after.

## The listening sheet

`sheet` writes one self-contained page of short clips: flagged joins and as many unflagged joins, shuffled, named only Clip 1..N. Each clip plays the raw audio with the plan's cuts applied around that spot. The listener marks Mistake, Fine or Unsure and downloads the labels; `sheet read` reports precision per family beside the controls' mistake rate. The key stays with the case data, apart from the page.

## The listener

`listen` measures the cut step's listen the way it runs: Astra (GPT-6.3 on the codex subscription, through `AudioListen.ts`) hears the whole raw recording in stretches of at most 10 minutes and names every stumble, and the cut engine's own `placeStumble` turns each into a review spot. Each spot is scored against the published master: a hit when it sits on words he cut, a false alarm when it sits only on words he kept. The report also says how many of the runs he cut that the plan plays got a spot. `--oracle` measures the ear alone instead: blind moments picked from the master (his cuts the plan plays, review spans, and kept controls), each ruled cut or keep. Either way the plan is read, never changed, and the result goes to `listening/listen-<case>-<time>.json` in the case data. A disagreement can be the truth's fault too: of two identical takes, the alignment picks the one the published timing fits.

## Where things live

- Case data (case paths, known moments, the scoreboard, listening keys and results): `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/<video skill>/CutEval/`, or `LIFEOS_CUTEVAL_DATA`. Every writer refuses a path inside a skills folder.
- Ledgers, plans and sheets: `~/Library/Caches/lifeos/cuteval/<case>/` (`~/.cache/lifeos/cuteval` elsewhere), or `LIFEOS_CUTEVAL_CACHE`. All of it can be rebuilt with `prepare`.
- The cut engine's aligner and word normaliser are loaded from the video skill, so the eval reads words the way the cutter does. Without that skill the tool says so and exits 2.

## Gotchas

- A passage the master moved (a sponsor segue placed earlier, a cold open) reads kept only when eight or more of its words play elsewhere in the master. A shorter moved line reads cut.
- A word the two transcripts spell differently reads kept when it stands alone, and reads cut when it sits right beside a real cut (the run is settled as one). Expect a word or two of that per case.
- Cut words are the plan's anchors plus any word wholly inside a live cut. A tightened silence removes quiet, never a word, even where the ledger times a word across the pause; the eval snaps word starts to the voice as the cutter does, so a timestamp overlapping a tightened pause does not make a spoken word count as cut.
- Finished minutes are the span of published words that matched the raw, so a bumper, an outro or a longer master never inflates them.
- Two takes with the same words and the same rhythm cannot be told apart from words and times. The later take reads kept, which is the cutter's own convention for a retake.
- One or two kept words right after a passage the master inserted (a sponsor read spliced in) can read cut: a short run whose timing falls back behind the long runs around it is treated as coincidence. Five or more words in a row are never dropped this way.
- A master that plays at another speed is measured from word spacing and the pause comparison is scaled by it; the score prints the speed when it is off 1x by more than 2%.
- `prepare` runs the cutter's own ledger and plan stages. On a 90-minute recording that is tens of minutes.

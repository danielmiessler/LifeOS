# VisualRubric.ts

An anchored rubric over something to look at, judged by seats that watch it move. Bunker's eval-stage rubric runs it for every visual subject; the command below runs it by hand.

```bash
bun skills/Assay/Tools/VisualRubric.ts --subject <manifest.json | media...> --dimension <d> --rubric "..." \
  --anchors '{"1":"..","2":"..","3":"..","4":"..","5":".."}' [--threshold 0.6] [--trials 3] [--public] [--json] [--no-record]
```

| Flag | Meaning |
|---|---|
| `--subject` | A manifest file, or image and video files (repeatable, or as positionals). Paths must sit inside the working directory, symlinks followed. |
| `--dimension`, `--rubric` | The one dimension and the judge's question. |
| `--anchors` | Levels 1..N, N from 2 to 5, every one anchored. The seats answer 1..5; a shorter ladder is placed on theirs (level L of N at 1 + 4(L-1)/(N-1)). More than five levels reads unavailable. |
| `--threshold` | Pass bar on the normalized 0..1 score (default 0.6; 0.75 is level 4 of 5). |
| `--trials` | Calls per seat (default 3); the seat reads the median. |
| `--public` | The material is public (egress class for the Google seat). Default private. |
| `--json` | The whole result: every clip, seat and trial. |
| `--no-record` | Skip the run record (default: `LIFEOS/MEMORY/STATE/Evals-Results/visual-rubric/<name>/<time>.json`). |

Exit 0 pass · 1 fail · 2 unavailable · 64 usage.

## Subject forms (`Tools/VisualSubject.ts`)

- A manifest: `{"root"?: "<dir>", "clips": [{"id"?, "video"|"mp4"?, "sheets"|"images"|"frames"?: [...]}]}`. A clip with `creature` and `name` is named `creature/name`. Paths are relative to `root`, else the manifest's own folder, else the ISA's folder. A clip names a video, frame sheets, or both; one that names neither is refused.
- One clip as the top-level object, a JSON array of media paths, or one media path per line: each path is its own clip, a video moving and an image still.
- In an ISA, `cat <media...>` or a bare media path is read as the files themselves: each video its own clip, and several images one set judged together in the order named (a page beside its references).
- A `clips` list whose entries carry no media keys, and any other JSON or prose, is text and goes to the text judge. A subject that is visual in shape but broken is refused, never handed to the text judge.

## Seats and verdict

| Seat | Watches | Transport |
|---|---|---|
| openai | the clip as frames in time order, in one call: the manifest's frame sheets (at most 8), else 4x3 sheets cut from the video at 10 frames a real second, each stamped with its time (fewer frames only to fit 8 sheets, never under 4 a second) | `VisionJudge.judgeImageRubric` with several images, OpenAI alone |
| anthropic | the same frames | the same, Anthropic alone |
| gemini | the clip's video, slowed to 1/10 (fewer only to fit 900 s, never under 4 moments a real second); the prompt names the slowdown | `VideoJudge.judgeVideo` on the Antigravity plan |

- Every prompt says that cuts, dissolves, camera moves, motion blur and compression are not faults of the subject. On a motion reference set, sheet seats that saw 16 frames spread over a clip read those as a broken body and could not see timing.
- Code first: a clip whose video does not change between frames (under 0.05% of pixels, 320x180 grey at 5 frames a second) is level 1 on every dimension before any seat is asked. A frame counter or caption is enough motion to pass this check, so only a frozen picture trips it.
- Each seat answers `--trials` times and reads the median of the trials it answered; the record keeps every trial, the seat's spread and whether its trials fell on both sides of the bar, and the result lists those seats. One call moves a score by a point on its own.
- A seat that answered no more than half its trials (an error, nothing, an unparseable verdict twice, or `UNKNOWN:`) is unavailable. A clip reads its lowest seat and passes only when every seat passes and two vendors answered; the rubric reads its weakest clip. A fail anywhere is a fail, because the lowest can only go lower; otherwise anything unavailable makes the result unavailable (Bunker: `skip`, verifier unavailable). Never a pass.
- The video seat stays on the plan: the plan cannot set a frame rate and a rate on the key is paid per call, so the slowed copy carries the frame rate instead. When the plan cannot serve a call at all, VideoJudge falls back to the key, as it does for every caller, and logs why.
- Cost and time: clips x seats x trials calls per rubric (a 10-clip reel is 90 calls per dimension). Bunker gives a judged probe 15 minutes (`BUNKER_PROBE_TIMEOUT_MS` overrides); a reel that needs longer reads unavailable there.
- Calibration: like every inline rubric the verdict is PROVISIONAL until its calibration earns on the principal's labels.

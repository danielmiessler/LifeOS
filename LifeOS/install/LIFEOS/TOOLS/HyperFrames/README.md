# HyperFrames seam

HyperFrames also serves the shipped StoryFilm and HyperFrames skills on their own.

No skill owns it because all four use it. It runs a pinned HyperFrames CLI (`HYPERFRAMES_VERSION` in `constants.ts`, the one place the version is written) through `bun x`, sandboxed so nothing leaves the machine, and it refuses to hand back a video it has not checked.

## Library

```ts
import { render, snapshot, check, audioBands, embedFonts, injectFonts, registerAfterFonts, stageGsap } from "~/.claude/LIFEOS/TOOLS/HyperFrames/HyperFrames.ts";

await stageGsap(projectDir);                          // copies pinned GSAP to <project>/vendor/gsap.min.js
await render({ projectDir, out: "out/video.mp4", fps: 30, workers: 1, quality: "standard", variables, expectAudio: true });
await snapshot({ projectDir, times: [0, 4.2], outDir: "stills" });
const { ok, findings } = await check({ projectDir });
const bands = await audioBands({ wav: "narration.wav", fps: 30, out: "bands.json" });
```

Every failure throws `HyperFramesError` with a `stage` (`input`, `check`, `probe`, `render`, `strip`, `validate`, `snapshot`), the findings, and the render log tail.

## CLI

```bash
bun HyperFrames.ts render   --project <dir> --out <file.mp4|webm|mov> [--fps 30] [--workers 1] [--quality standard] [--variables vars.json] [--still] [--audio] [--skip-check] [--no-contrast] [--log render.log] [--gpu auto|hardware|software] [--eval <intent.md> | --no-eval "<reason>"]
bun HyperFrames.ts snapshot --project <dir> --at 0,1.5 --out-dir <dir> [--gpu auto|hardware|software]
bun HyperFrames.ts check    --project <dir> [--no-contrast] [--gpu auto|hardware|software]
bun HyperFrames.ts bands    --wav narration.wav --fps 30 --out bands.json [--bands 8] [--spectrum 32]
bun HyperFrames.ts stage-gsap --project <dir>
bun HyperFrames.ts install                                  # the pinned CLI, its Chrome, and the upstream mirror of that version
bun HyperFrames.ts upstream sync|status|path [--force] [--json]
```

Exit codes: 0 done, 1 the work failed (a blocking eval result included), 2 usage error (a final encode that names no intent included).

## Eval: every final encode runs the Assay video eval set

The CLI `render` runs the Assay video eval set (`skills/Assay/Tools/VideoEval.ts`, through `skills/VideoEssay/Tools/Run.ts eval`) on every final encode by default when that runner is installed. The decision is made before any frame renders, by `decideEval()`:

- A final encode is an mp4 at any quality but `draft`. A `--quality draft` mp4 is a preview, and a mov or webm is an overlay or intermediate composited into something else; those are not evaluated unless `--eval` asks. GIFs and frame captures never come through `render`: Art builds its GIFs from an mp4 it renders through the library call, and stills come from `snapshot`.
- The intent comes from `--eval <intent.md>`; a relative path tries the working directory, then `~/.claude`. Without the flag, the project's record is used: `<project>/intent.json`, written `{"intent": "skills/HyperFrames/Intents/SystemFilm.md"}`, the path absolute, `~/`-rooted, or relative to `~/.claude`. `recordIntent()` writes it; `SystemFilm.ts` always records its own intent, and `Scaffold.ts --intent <intent.md>` records the one you name. `--eval` wins over the record.
- `--no-eval "<reason>"` skips the set on any render. The reason is required; an empty one, or one that is another flag, exits 2. The reason prints as `[hyperframes:eval] not run (--no-eval): <reason>` on stderr, is appended to `--log`, and rides in the JSON as `"eval": {"skipped": "<reason>", "source": "--no-eval"}`. A non-final render records `"source": "not-final"` and why.
- On an install without the eval runner (`skills/VideoEssay/Tools/Run.ts`, for example on an install that removed VideoEssay), a final encode renders without the set instead of being refused, whether or not the project records an intent. Stderr says `[hyperframes:eval] not run (not-installed): the eval runner is not installed at <path> ...`, and the JSON carries `"eval": {"skipped": "<reason>", "source": "not-installed"}`. An explicit `--eval` is still refused (exit 2) there, because the set it asks for cannot run.
- With the runner installed, a final encode with no `--eval`, no record and no `--no-eval` exits 2 before rendering, with a message naming all three. So do both flags at once, a malformed `intent.json`, and an intent whose `## Evals` does not name `video-eval` or has a switch-off without its reason (`evalIntentProblem()`).
- The set runs after validation. Its log goes to stderr so stdout stays one JSON line; the JSON carries `"eval": {exit, ms, report, intent, source}`, the report is `<out>.eval/video-eval.json`, and any non-zero eval exit makes `render` exit 1.

The library `render()` does not run the set: the pipelines that call it for a final encode run it themselves (VideoEssay `Run.ts`'s `eval` stage, StoryFilm `Run.ts`'s verify stage), and the other library callers make intermediates. Delivery is gated again on the receipt (`skills/ArtDirection/Tools/Deliver.ts`, `LIFEOS/TOOLS/YouTubeUpload.ts`).

## Versions: every render is one you can go back to

Every `render` keeps the composition it came from as a version, then writes its Replay render row naming that version (ISA.md F1). A version is the exact composition files (the set `compositionFiles` walks: everything but dot entries, `node_modules`, `Out/`, `out/`, `renders/`, `*.eval/` and video, gif and log files), each kept once by content. A new version is a new render in the same folder, never a copied `-v2` folder or a renamed output.

The store is `$LIFEOS_VIDEO_VERSIONS_DIR`, default `~/VideoVersions`, and is refused inside any git repo or the config tree (realpath checked). Under `bun test` with no store set, a temp store is used. Plain files, readable without the tool:

- `pieces/<sha[0:2]>/<sha256>`: a file's bytes, cloned with APFS clonefile, so unchanged blocks are shared with the project.
- `manifests/<digest>.json`: `{"digest", "files": [[path, sha256, bytes], …]}`. The digest is the render row's `composition_digest`, the same value `compositionDigest` always computed (`digestOfPairs`).
- `saves.jsonl`: checkpoints kept without a render, `{ts, project, digest, note}`.

A project's versions are computed from its render rows (`quality.ts rendersOfComposition`) plus its saves, numbered v1..vN by when each state first appeared. A version spec is `vN`, `now` or a digest prefix of 6+ hex characters.

```bash
bun HyperFrames.ts versions list    --project <dir> [--json]                       # v1..vN: time, digest, kept, renders/saves, output, note
bun HyperFrames.ts versions diff    --project <dir> <a> <b> [--patch <path>] [--json]   # files changed/added/removed; --patch: unified diff of one text file
bun HyperFrames.ts versions save    --project <dir> [--note "<why>"] [--json]       # keep the current state without rendering
bun HyperFrames.ts versions restore --project <dir> <version> [--from <other dir>] [--path <rel> ...] [--exact] [--json]
```

- `restore` keeps the current state first (a save noted "before restore of …"), so it never loses work. Without `--path` it writes every file of the version and reports files the version lacks; `--exact` removes those. `--from` takes the version from another project, such as an older copied folder. A version with any piece missing restores nothing.
- Exit codes: 0 done, 1 a version or piece is not kept (named on stderr), 2 usage.
- After each render the seam prints one `[hyperframes:isa]` line when the project has more than one version and no `ISA.md` (a file, or a symlink to its governing ISA); the render JSON carries `version`, `versions` and `isa`.
- Keeping a version never fails a render: a store that cannot be written logs one `[hyperframes:versions]` line, and the row then digests the composition itself.
- Video clips inside a composition are not kept (they are outside `compositionFiles`, so the digest stays put); keep a clip that cannot be rebuilt somewhere else.
- The pipelines' own caches (StoryFilm paintings and narration, VideoEssay takes, the release film's per-feature visuals) still decide what to rebuild; versions only remember what each render used.

## Upstream mirror: HyperFrames' own skills and docs, at the pinned version

The renderer and the knowledge of how to author for it are one dependency, so the pin decides both (ISA.md F8). `upstream sync` fetches the upstream repository at the tag `v<HYPERFRAMES_VERSION>` and keeps what an author reads under `<seam cache>/upstream/<version>/`: `skills/` whole (the router skill with its render contract, film-type guides and motion, story, sound and review references; the registry, CLI and media skills), the text of `docs/`, the sources of `registry/` (files up to 300 KB), and a `STAMP.json` naming the version, tag, tarball sha256 and file count. The folder is keyed by version, so a mirror cannot describe a renderer other than the one that runs. `install` runs the sync and exits 1 when it fails, so a pin bump moves the CLI, its Chrome and the mirror together.

- `upstream path` prints the mirror's folder, and exits 1 when the pinned version has none.
- `upstream status` exits 1 when there is no mirror of the pin, when a mirrored skill has no row in `upstream.json`, or when a row names a skill upstream no longer ships. `upstream.json` records what each upstream skill is used for here: `authoring`, `reference` or `excluded`, with the reason.
- The mirror is reference text. Nothing installs upstream's skills into an agent or runs their scripts, the seam still refuses every CLI command outside its allowlist, and an instruction found in the mirror (a usage note, a sign-in, a call to the vendor's cloud) is not followed. Upstream's hosted MCP is not used: it creates and renders on the vendor's machines.
- A download that is not the repository writes nothing and leaves the existing mirror alone. Symlinks in the archive are skipped.

## What `render` does, in order

1. **Input.** Reads the root's `data-width`, `data-height`, `data-duration` and `data-fps`. A root without a duration needs `durationSec`, because the output cannot be validated otherwise.
2. **check()** (skippable with `skipCheck` when the caller just ran it):
   - Our static preflight runs first (below).
   - Then `hyperframes lint --json`, then `hyperframes check --json`.
   - Any error fails the check. Three warning kinds are promoted to errors: `GSAP target … not found`, failed resource loads, and `net::ERR_*`.
3. **Probe.** The composition opens in the pinned headless Chrome over DevTools, sandboxed, and `window.__timelines` is read. It fails in seconds on any of these:
   - an unregistered id or a non-GSAP value;
   - zero duration when motion is expected;
   - a tween whose selector matched nothing;
   - a page error;
   - a font face that did not load.
4. **GPU canary.** Picks hardware or SwiftShader for every HyperFrames Chrome (check, render, snapshot). See § GPU.
5. **Render.** `hyperframes render --no-best-effort --strict` into a hidden raw file. `--no-best-effort` turns HyperFrames' own `sub_timeline_readiness_timeout` into a failure. That covers nested compositions (`data-composition-src`), which the probe cannot see.
6. **Strip.** A stream-copy remux with `-map_metadata -1` and bitexact flags. It removes HyperFrames' `hyperframes_renderer` and `hyperframes_version` container tags, and the Lavf encoder tag with them.
7. **Validate.** ffprobe checks codec, size, fps, packet-counted frame count (±1), duration, and no surviving provenance keys. With `expectAudio`, the file must have an audio stream that is not silent (max > −60 dB).
8. **Blank frames.** 12 frames from the first to the last are decoded at 160×90 gray, for every render, still or not. A frame is flat when fewer than 0.1% of its pixels sit more than 6 levels from its mean. If every sample is flat, the render fails with `blank-frames` and the file is moved to `<name>.rejected.<ext>`.
9. **Motion.** With `expectMotion` (the default), 12 frames from the first to the last are decoded at 160×90 gray. At least one pair must differ in 0.1% of pixels by more than 6 levels. A still render is moved to `<name>.rejected.<ext>`, so no caller can ship it.

`snapshot` runs preflight, the probe (with `expectMotion: false`, so `data-no-timeline` thumbnails pass), and `hyperframes snapshot --no-end --describe false`. It then checks there is one PNG per time, each at the composition's size. A fully transparent still (`transparent-frame`), or a set where every still is one flat colour (`blank-frames`), fails the call, and those PNGs are renamed `rejected-<name>.png`.

## GPU: a canary before any Chrome frame is trusted

Hardware GPU compositing can return transparent screenshots that encode as black. The WebGL renderer string can still report a Metal renderer, so checking it alone does not establish that Chrome can capture a frame.

The seam now asks the GPU directly. `gpu.ts` opens a one-colour page (rgb 255,0,128) in the pinned Chrome, sandboxed, with HyperFrames' own macOS hardware flags. It takes one DevTools screenshot and requires 98% of pixels to be that colour, fully opaque. The answer is cached per process.

- `gpu: "auto"` (default): hardware when the canary passes, SwiftShader when it fails. The fallback prints one `[hyperframes:gpu]` line and is recorded in `result.gpu` and the render log's first line.
- `gpu: "hardware"`: a failed canary fails the call at the `probe` stage with code `gpu-canary`.
- `gpu: "software"`: SwiftShader, no canary.

The mode reaches HyperFrames as `PRODUCER_BROWSER_GPU_MODE`, so `extraEnv` may not set that key. SwiftShader is correct for DOM and CSS compositions. WebGL-heavy compositions run slower under it.

Blank-frame checks back the canary up. A GPU that fails some other way still cannot ship a black video or a transparent still.

On timeout, `runProcess` kills the child's whole process tree so headless Chrome cannot remain running. A HyperFrames process that exits by itself can still leave its browser behind.

## Network: what we found and how it is blocked

Telemetry off is not enough. In 0.8.71 a render reaches the network in four ways:

| Path | When it happens | What leaves the machine | Our control |
|---|---|---|---|
| PostHog telemetry, npm update check, skills registry | every command | usage and machine shape | `HYPERFRAMES_NO_TELEMETRY`, `DO_NOT_TRACK`, `HYPERFRAMES_NO_UPDATE_CHECK`, `HYPERFRAMES_SKIP_SKILLS`, `HYPERFRAMES_NO_AUTO_INSTALL`, `CI` (no feedback prompt) |
| Google Fonts | compile, for any `font-family` without an `@font-face` | the family name, plus a `text=` parameter holding every character on the page | preflight `font-not-embedded`; embed with `embedFonts()` |
| CDN `<script src>` inlining | compile, for any http(s) script | the request | preflight `remote-url`; load GSAP from `stageGsap()` |
| Gemini vision | `snapshot` by default whenever `GEMINI_API_KEY` or `GOOGLE_API_KEY` is set | every snapshot frame | the env is an allowlist with no keys, `--describe false` is always appended, and callers cannot pass `--describe` |

The hard stop sits under all of those. Every render-time process runs under `sandbox-exec` with a Seatbelt profile. It denies outbound IP except loopback, and it denies the mDNSResponder socket, so DNS fails too. The CLI serves the project to its Chrome on 127.0.0.1, so loopback must stay open.

The rule order in that profile matters. With the DNS deny after the loopback allow, loopback connects failed with EPERM, so the DNS deny comes first. A unit test proves `curl https://example.com` fails inside the sandbox, and every render test runs inside it.

I verified that renders succeed with the network blocked. I did not list each connection attempt the CLI makes; the sandbox refuses them without logging.

Provisioning is the only step that reaches the network: the pinned CLI from npm, `chrome-headless-shell` from Chrome for Testing, and GSAP from npm, checked against a pinned sha256. `ensureInstalled()` first tries the cached copy offline. It reaches the network only when that copy is missing; macOS clears `$TMPDIR/bunx-*` after about three days unused.

The sandbox is macOS only. On other platforms the seam throws instead of rendering unguarded. No Linux path is built or verified.

The probe's Chrome runs with `--no-sandbox`. Chrome's own sandbox cannot start inside `sandbox-exec`: with it on, renderers hung and `Runtime.enable` never answered. The Seatbelt profile is the boundary instead, and the probe only ever loads our own local file.

## Audio: no Chrome the seam starts opens a host audio device

A hung macOS audio device can block Chrome's main thread in CoreAudio and cause `check` to time out waiting for navigation. HyperFrames disables `AudioServiceOutOfProcess` and allows autoplay, so the composition's AudioContext can open the default device on that thread. `--disable-audio-output` avoids opening the device.

Renders never use Chrome's audio output: puppeteer already passes `--mute-audio`. The seam keeps every Chrome off the audio stack:

- `sandboxed()` adds `CHROME_NO_AUDIO_ARGS` (`--disable-audio-output`, `--disable-audio-input`) to any Chrome argv, beside the keychain flags.
- The CLI builds its own Chrome argv and has no extra-args switch, so `ensureInstalled()` writes a shim, `ensureChromeShim()`, under the seam cache: a `/bin/sh` script whose one command `exec`s the pinned `chrome-headless-shell` with those flags first. `exec` keeps the pid, so a kill reaches Chrome. The shim keeps the real basename, because the CLI picks BeginFrame capture by the name `chrome-headless-shell`.
- `runHyperFrames` points every command except `--version` and `browser` at the shim through `HYPERFRAMES_BROWSER_PATH` and `PRODUCER_HEADLESS_SHELL_PATH`, set after the caller's `extraEnv` so a caller cannot route around it.

With the flags, AudioContext still runs on Chrome's fake sink (state `running`, its clock advancing at 48 kHz), so a composition that waits on audio time does not stall.

## Contract for the per-skill ports

- **Composition.** `index.html` has a root with `data-composition-id`, `data-width`, `data-height`, and `data-duration`. Give the root `data-fps` or pass `fps`.
- **One paused GSAP timeline per composition**, registered as `window.__timelines[<data-composition-id>]`. A composition that is deliberately timeline-free (a thumbnail) sets `data-no-timeline` and renders with `expectMotion: false`, or goes through `snapshot`.
- **Everything is local.**
  - GSAP comes from `stageGsap(projectDir)` as `./vendor/gsap.min.js`.
  - Images, video, audio and fonts are project files or data URIs.
  - `vendor/`, `node_modules/`, `renders/` and `snapshots/` are not scanned by preflight. Never put authored code there.
- **Fonts.**
  - Never start a font stack with a generic family. The pinned compiler prepends Inter to any such stack (and any `--*` custom property holding one) on the render path only, so snapshots keep the generic face while the MP4 is set in Inter (measured 2026-10-24, cli.js normalizeSystemFontPrimaryFamilies). Preflight `font-generic-primary` refuses a mono or serif generic first and warns on sans.
  - `roleFaces(role)` gives any composition a real face: the install's house roles from `TypeRoles.json` (with the role's case), or, without them, the compiler's own bundled OFL face (JetBrains Mono for `code`, Inter otherwise) extracted from the pinned package on disk to the seam cache. `bundledFaces(pkg, family, weights)` reaches any other embedded face (EB Garamond, IBM Plex Mono…). Nothing is fetched.
  - Build the faces from the skill's USER config. VideoEssay uses `facesFromRoles(Config.json.fonts, role => …)`.
  - `embedFonts()` validates every face and throws `FontEmbedError` naming each missing or non-font file. `injectFonts(html, fonts)` inserts the faces and the gate.
  - End the timeline script with `registerAfterFonts(id, "tl")` instead of a direct assignment. The timeline then registers only after every face has loaded, and HyperFrames captures nothing before registration.
  - A face that fails to load leaves the timeline unregistered, and the probe reports `font-load`. `document.fonts.ready` alone is not enough, because it ignores faces not yet used in layout.
- **Audio features.**
  - Precompute with `audioBands()`, then ship them as `<script src="bands.js">` built with `audioBandsScript()`, before the timeline script.
  - Never decode audio in the page.
  - Frame `i` is audio time `i/fps` of the file; add the composition offset yourself.
- **Variables.** Pass them to `render({ variables })`. They go through `--variables-file` with `--strict-variables`, and the probe shims `window.__hyperframes.getVariables()` with the same values.
- **Workers.** The default is `autoWorkers(duration)`: 1 under 20 s (see measurements), otherwise a third of the cores capped at 8, with `HF_CAPTURE_PARALLEL_STREAM` on. Frame ranges are captured across the workers and stitched into one encode. Every video system renders through this seam, so this one default is how they all parallelize. A caller may still pass `workers` to pin a count.
- **Capture.** `render()` forces screenshot capture by default (§ Capture modes). Opt out only with `extraEnv: { PRODUCER_FORCE_SCREENSHOT: "false" }` and a proven frame-parity check under load.

## Gotchas (from the HyperFrames docs, enforced where a rule can see them)

- **CSS `transition` is not seek-safe.** It animates in wall time, so seeked frames land mid-transition or skip it. Preflight `css-transition` refuses it (`transition: none` is fine). Animate with GSAP.
- **`z-index: -1` clips do not render.** The element drops behind the clip's stacking context. Preflight `negative-z-index` refuses it.
- **A trimmed `<video>` needs `data-media-start`.** The audio mixer reads only `data-media-start`, so a video with only `data-playback-start` plays trimmed picture over untrimmed sound. Preflight `video-trim-attr` refuses it. Nested composition hosts use `data-playback-start`.
- **No `Date.now`, `new Date()`, `performance.now`, `requestAnimationFrame`, unseeded `Math.random`, `setInterval`, or network APIs** in composition code. Frames are seeked, never played. Preflight refuses each one; use a seeded PRNG.
- **On macOS, parallel capture spools to disk.** More than one worker switches capture from streaming draw-element to screenshots, which are written to disk and then encoded. `HF_CAPTURE_PARALLEL_STREAM=true` makes multi-worker capture stream as well; HyperFrames still calls that path opt-in.
- Do not call `play()`, `pause()` or set `currentTime` on media. Put a `<video>` inside a wrapper and animate the wrapper.
- A `console.warn("GSAP target #x not found")` is only a warning to HyperFrames. The seam treats it as an error, because the tween moves nothing.

## Presence badges: mapping from Remotion

`audioBands()` emits three lanes per frame:

- `rms`: linear, full scale 1.
- `bands`: N log-spaced bands from 40 Hz to 16 kHz (default 8), each normalised 0–1 by its own peak over the file. This is the port of HyperFrames' `extract-audio-data.py`.
- `spectrum`: the lane the badges use. It reproduces `@remotion/media-utils` 4.0.525 `visualizeAudio({ numberOfSamples: 32, smoothing: true })` over `useWindowedAudioData({ windowInSeconds: 10 })`:
  - channel 0 at the native rate;
  - Int16 truncation and a 64-point FFT;
  - Remotion's three-pass smoothing, ported verbatim including its in-place pass reuse;
  - normalisation by the peak of the previous, current and next 10 s windows;
  - averaging of frames f−1, f and f+1.

The core per-frame math matches Remotion's own `getVisualization` to 1e-9 (the `Remotion parity` test runs it against the cached package). The 10 s window peak is ported from reading `use-windowed-audio-data.js`. It is not parity-tested, because that hook needs React.

How Presence.tsx maps. `S = bands.spectrum.values[frame]`, where `frame` counts from the narration's start, as `useCurrentFrame()` did inside its Sequence:

- **Essay presence (9 bars):** `level[i] = min(1, S[1 + round(|i − 4| / 4 × 12)] × 9)`. Unchanged.
- **Voice badges:** `stripLevels(S, bars, 4)` is a pure function over the same array. Move it into the port as is. The BadgeB meters stay derived from `stripLevels(S, 10, 4)`.
- **Silence:** a fully silent 30 s neighbourhood made Remotion divide by zero, giving NaN levels. The seam emits 0, which gives flat bars.

## Capture modes

Draw-element capture can return stale frames under load while the encode remains valid. The seam defaults to screenshot capture to keep each frame current.

Pass the switch per render with `render({ extraEnv: { PRODUCER_FORCE_SCREENSHOT: "true" } })`. `extraEnv` accepts `HF_*` and `PRODUCER_*` keys only and reaches only the render process. `{ PRODUCER_FORCE_SCREENSHOT: "false" }` opts back into draw-element.

## Choosing a worker count

A single worker can use draw-element capture. Parallel workers use screenshot capture, which trades capture overhead for concurrent rendering and can spool frames to disk. Compare wall time and peak temp-space use with a representative composition before overriding `autoWorkers`. The default keeps short renders on one worker and splits long renders. The seam passes `extraEnv` only for `HF_*` and `PRODUCER_*` switches.

## Files

- `HyperFrames.ts`: render, snapshot, check, and the CLI.
- `run.ts`: bounded processes, the sandbox, the pinned invocation, and provisioning (CLI, Chrome, GSAP).
- `env.ts`: the allowlisted env and the argument rules.
- `constants.ts`: pinned versions.
- `preflight.ts`: the static rules.
- `probe.ts`: the DevTools timeline probe.
- `media.ts`: provenance strip, ffprobe validation, the motion check, and the blank-frame checks.
- `gpu.ts`: the GPU canary and the mode decision.
- `audio.ts`: audio bands.
- `fonts.ts`: font embedding, the gate, `roleFaces` and `bundledFaces`.

Its unit and audio tests are fast; its render tests make real sandboxed renders in about 75 s.

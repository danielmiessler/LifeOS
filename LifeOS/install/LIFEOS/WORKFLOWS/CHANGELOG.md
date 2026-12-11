# Changelog

## 1.0.5.1 — 2026-11-27
<!-- release: c2fc3e65904c3996404cd7e486196881e3aa8b8d -->
<!-- isc: ISC-258 -->

A cloud workflow run that finishes now writes its record before clearing its saved state, so a failed write can be retried instead of losing the run.

## 1.0.5.0 — 2026-11-27
<!-- release: c5c0f6e41e4557c48e409f5d671f38580d27e7c0 -->
<!-- isc: ISC-601 -->

Cloud workflow deploys now take the principal's own ship approval instead of an environment flag the agent would set itself, and two test rows point at the right folder.

## 1.0.4.4 — 2026-11-27
<!-- release: 94e574da56ebfea67dd1d9846b68058a2b348db4 -->
<!-- isc: ISC-600 -->

The puller refuses a runner name that is not a plain worker name, so the fleet token can only go to our own runners.

## 1.0.4.3 — 2026-11-27
<!-- release: 61aa69c87e6080ef9204764f61e8d66eb7ac003d -->
<!-- isc: ISC-341 -->

The run-history index refuses a shard that is a hard link to another file.

## 1.0.4.2 — 2026-11-27
<!-- release: 5909e8fe78efb6fa568778daa99bae561763e021 -->
<!-- isc: ISC-341, ISC-599 -->

A cloud run now gets exactly one final record even when it runs past its deadline, and the run-history index refuses to write through a symlink.

## 1.0.4.1 — 2026-11-27
<!-- release: efcec1134f6b96c648a283a579c24d6b67af681a -->
<!-- isc: ISC-341, ISC-599 -->

Run dedup now remembers occurrences older than the last 16 MB of the run history; the cloud sweep reads every page of in-flight runs and never marks an acknowledged run as abandoned.

## 1.0.4.0 — 2026-11-27
<!-- release: 85c9cd58ce8a6d43a711d1b69ad25f5dcac6c6bb -->
<!-- isc: ISC-598, ISC-592 -->

Failure-streak texts now come from the dispatcher itself, so a broken puller cannot silence them. Refused and dropped runs keep their alert level. Single failed runs, false disk alarms and stale Bunker alarms no longer text. The cloud build keeps entry.ts out of the bundle inputs when the temp directory is a symlink.

## 1.0.3.3 — 2026-11-24
<!-- release: 295af7f2f7120731a1c7cd9431a040f91c6e298f -->
<!-- isc: ISC-597 -->

The cloud runner fixes the second round of deploy-review findings: no lost or double-recorded runs, stricter outbound checks, bounded catch-up.

## 1.0.3.2 — 2026-11-24
<!-- release: 098503ae44d408fa41c67d2e7a09d7788afc195e -->
<!-- isc: ISC-596 -->

The cloud runner fixes what the deploy review found: a cron for every runner, a claim freed when a run cannot start, and safer builds.

## 1.0.3.1 — 2026-11-24
<!-- release: 2087fed65736a58dd546b5450ff473275174180e -->
<!-- isc: ISC-594, ISC-595 -->

Cloud runners no longer bundle the Assay eval engine or its stores; the deploy command now passes --appeal through.

## 1.0.3.0 — 2026-11-24
<!-- release: 671c5495d21abdd5bd540c617da7e1a98b2919a1 -->
<!-- isc: ISC-592, ISC-593, ISC-594 -->

The runner build records the workflow and action contracts it embeds and refuses a build whose sources moved mid-compile; a deploy that went live is reported live even if the after-checks fail; deploy takes --appeal.

## 1.0.2.0 — 2026-11-24
<!-- release: 3d0d47c99931c0d2d1d381113052a6e89830cb4d -->
<!-- isc: ISC-592 -->

The runner build records every repo file it compiles, with its hash, so the deploy review can read exactly what ships.

## 1.0.1.1 — 2026-11-24
<!-- release: 3dd437bec2cf71dce0efff86974eeb62891517c0 -->
<!-- isc: ISC-358 -->

The cloud runner's version now lives in package.json. Ships the every-minute schedule for the certificate log reader.

## 1.0.1.0 — 2026-11-24
<!-- release: 9e8c25d1b1c7498dc5dcea75427b47bd5c7689e3 -->

First release record for the cloud workflow runner. Adds the every-minute schedule for the certificate log reader that feeds the lookalike domain watch.


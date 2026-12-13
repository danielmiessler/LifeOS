<img src="art/release-art.png" width="820">

# LifeOS 10.0.311.1: Pulse Fixes for Every Install

Some of you upgraded to 10.0.215.1 and found Pulse broken. This release fixes the causes we found: Pulse now serves its dashboard from wherever you installed LifeOS, and its health check fails when the page can't load. The rest is the Windows, Linux and hook fixes you reported since the last release.

## Pulse

Pulse could report healthy while the dashboard in your browser was blank, because its checks only asked whether the process was up. On an install outside `~/.claude`, it also looked for its pages in the wrong folder.

- Pulse serves the dashboard from the install's own folder, so a relocated config root no longer 404s or serves an older copy ([photomohsen](https://github.com/photomohsen)'s port, reported by [sabo961](https://github.com/sabo961)).
- Pulse's health check now answers 503 with the reason when the dashboard can't be served: no build, the module that serves it never loaded, or a file the page needs is missing. The installer and `manage.sh` read the same answer.
- `manage.sh install` and `manage.sh start` say Pulse started only after that check passes, and they exit with the reason when it doesn't. The old install check sent an empty notification, which spoke a line out loud. The new check reads the health answer.
- Siri and Discord replies work again. Pulse pinned an Agent SDK whose bundled model alias was retired, so every reply failed while outbound messages kept working ([m8ryx](https://github.com/m8ryx)).
- The Pulse service PATH includes your user-local bin folder, so the Work tab finds `gh`, and NixOS finds `bash` ([gjaworski86](https://github.com/gjaworski86), [sin0x](https://github.com/sin0x)).
- A new install starts no dashboard leak probe until you switch that workflow on. Before, Pulse ran it 20 seconds after its first start, and the failed run replaced the samples on the Workflows and Replay pages.
- On Linux, the Workflows page reads live state from systemd, and Run Now starts the right timer ([MatiasBarboza](https://github.com/MatiasBarboza)).
- Skills you switched off stay off in Pulse, and private skills whose folder name differs from their frontmatter name open again ([r3g31rk](https://github.com/r3g31rk), [acq23](https://github.com/acq23)).
- The /telos page fills its Ideal State card from the template's flat bullets, keeps dropped goals out of the counts, and no longer lists the template's sample books as yours ([gjaworski86](https://github.com/gjaworski86)).
- Six more pages show the freshness pill, each dated from the files its own data comes from, and a hand-kept file is graded on its own review interval ([gjaworski86](https://github.com/gjaworski86), [hjbrandt](https://github.com/hjbrandt)).
- The menu no longer offers private pages like Campaigns or Gauntlet while Pulse is still checking which pages you have, and the Switched off page says why each module is off ([gjaworski86](https://github.com/gjaworski86)).

## Hooks and token use

Several hooks added text or model calls to turns that didn't need them.

- The memory block that loads at session start caps repeated openings and marks a cut line with an ellipsis ([Patrickraveaux](https://github.com/Patrickraveaux)).
- A new `followup_model` setting under `[prompt_processing]` turns off the per-follow-up model request when you don't want it ([tjkang](https://github.com/tjkang)).
- You can list which docs the doc-sync pass may write in `writable_prefixes`, and it skips its model call when none are writable ([tjkang](https://github.com/tjkang)).
- An agent with a turn cap is told the number when it starts, so it can plan to finish inside it ([Patrickraveaux](https://github.com/Patrickraveaux)).

## Memory and the record

These fix a memory health check that kept showing its last "ok" when it couldn't run, and several writers that dropped data.

- The status line draws a memory-health verdict only when it is under a day old. A report the check can't write is now a critical finding ([drpaulobernardy](https://github.com/drpaulobernardy)).
- The memory reviewer keeps a window's new entries when the writer refuses a stale base ([drpaulobernardy](https://github.com/drpaulobernardy)).
- The Replay backup removes a file only when the record names that exact file as erased, so a lost live record can no longer empty the backup ([bnkath2o](https://github.com/bnkath2o)).
- The record's secret filter catches classic GitHub tokens written with an underscore ([Darkloxer](https://github.com/Darkloxer)).
- The weekly learning report groups complaints by the failure class the enricher named ([photomohsen](https://github.com/photomohsen)).
- The coach review shows the model the commits since a correction, so a correction already fixed is no longer filed as open, and every reflection reaches the judge ([drpaulobernardy](https://github.com/drpaulobernardy), [gjaworski86](https://github.com/gjaworski86)).
- "Could you explain that again?" is no longer recorded as a complaint, and a reply that opens with a number is no longer read as a rating ([m8ryx](https://github.com/m8ryx), [ndp-tilted-bets](https://github.com/ndp-tilted-bets)).

## Settings and deny rules

- Restoring `settings.json` keeps your append list as an append, so the merge no longer drops security deny rules ([hydrohelix](https://github.com/hydrohelix)).
- The Codex bridge refuses tool calls when `settings.json` is missing its rules, unreadable or the wrong shape ([drpaulobernardy](https://github.com/drpaulobernardy)).
- The settings backport checks permissions as a set, so a reordered deny list no longer freezes the merge at every session start ([Trei-D](https://github.com/Trei-D)).

## Workflows and the dispatcher

- `workflow schedule` and `validate` refuse a time trigger on a workflow whose input requires a field ([ebrett](https://github.com/ebrett)).
- When a run outlives its deadline, the dispatcher stops the whole run, grandchildren included ([m8ryx](https://github.com/m8ryx)).
- Scheduled steps find tools installed in `~/.local/bin` and `~/.cargo/bin` ([m8ryx](https://github.com/m8ryx)).
- Workflow runs no longer load the whole Census checkpoint, which kept the machine under memory pressure on minute-level schedules ([cristbc](https://github.com/cristbc)).
- A Codex run past its time limit is stopped with its whole process group ([m8ryx](https://github.com/m8ryx)).

## Windows and Linux

- On Windows, the record, the Census and People take their locks a way Windows supports, `Secrets.ts set` works without POSIX tools, Doctor suggests `winget` commands, and the installer writes forward-slash paths into hook commands ([beetus1actual](https://github.com/beetus1actual), [MarcangeloFerri](https://github.com/MarcangeloFerri)).
- The Windows report probe tells you to run it from Git Bash, and the Interceptor test profile launches under Git Bash ([calistyl](https://github.com/calistyl), [cook1991](https://github.com/cook1991)).
- On Linux, model sync installs a systemd timer, the menu-bar service is skipped cleanly, and the hourly People run skips Apple Contacts ([sin0x](https://github.com/sin0x), [m8ryx](https://github.com/m8ryx)).
- Conduit keeps a cursor per repo, so one broken repo no longer re-logs every other repo's commits, and it reads the front app without asking for System Events access ([hjbrandt](https://github.com/hjbrandt), [asdf8675309](https://github.com/asdf8675309)).

## Smaller changes

- New skill: Fal runs fal.ai's hosted image, video and audio models on your own fal key. It prices a request before it runs, saves the outputs, and can chain models with a fallback for each step.
- Council seats xAI as a fourth lab when `XAI_API_KEY` is set. Without a key the seat is listed as missing and the council runs on the other three; `--members anthropic,openai,google` leaves it out.
- New installs and the 8.761.0 migration get an ElevenLabs voice that works on the free and Starter plans ([bvcyberguardian](https://github.com/bvcyberguardian)).
- The integrity check no longer opens red after an upgrade on the installer's backup or Claude Code's skill trash ([gjaworski86](https://github.com/gjaworski86), [timrutzen](https://github.com/timrutzen)).
- Five agents that shipped without `effort: high` now declare it, so the router check passes on a fresh install ([xmasyx](https://github.com/xmasyx)).
- Upgraded installs remove ten agent files the payload dropped long ago ([catchingknives](https://github.com/catchingknives)).
- X and Broadcast read the same `.env` that `Secrets.ts set` writes ([bnkath2o](https://github.com/bnkath2o)).
- `CommitOwn` commits a staged removal as a removal, and the git guards follow a `cd` on a new line ([m8ryx](https://github.com/m8ryx), [hjbrandt](https://github.com/hjbrandt)).
- The LifeOS hooks plugin arms in the Claude desktop app ([TheAngryPit](https://github.com/TheAngryPit)).
- ISAs: one shared reader for the `## Harness` block and each feature's `Reach:` line, and `coveringPass` can ignore paths so ticking an ISA doesn't void a review ([mj-deving](https://github.com/mj-deving)).
- Animated diagrams take per-diagram fonts, and technical diagrams stop drawing literal asterisks ([fnelson100](https://github.com/fnelson100)).
- Apple Health imports VO2 max and respiratory rate, and a title with "ß" gets a readable file name ([ivovekemans-sys](https://github.com/ivovekemans-sys), [Darkloxer](https://github.com/Darkloxer)).

## What it costs to run

From this candidate's install check, priced on claude-opus-5-5: a fresh install adds 30,289 tokens to every session and 76 tokens to every prompt. The first turn costs about $0.15 and a 20-turn session about $0.28 for LifeOS's own context. This is an estimate: a cl100k token count, since Claude's tokenizer is not public. It leaves out Claude Code's own prompt and the work you bring to each session.

## Security credits

- GHSA-jh3h-j8vm-cwx4 (medium): the EventLogger redaction missed tokens right after a backslash escape, and secrets with no label or known shape. Reported by [Raazgar](https://github.com/Raazgar).

Closes: #2733,#3038,#3135,#3150,#3151,#3152,#3153,#3154,#3156,#3157,#3158,#3159,#3160,#3161,#3162,#3163,#3166,#3167,#3168,#3169,#3170,#3171,#3172,#3175,#3176,#3177,#3178,#3180,#3181,#3182,#3183,#3184,#3185,#3187,#3189,#3190,#3191,#3192,#3194,#3195,#3196,#3198,#3200,#3201,#3202,#3203,#3204,#3205,#3206,#3207,#3209,#3210,#3211,#3213,#3214,#3215,#3218,#3219,#3220,#3221,#3222,#3223,#3225,#3226,#3227,#3229,#3230,#3231,#3232,#3234,#3235,#3236,#3237,#3238,#3240,#3241,#3242,#3243,#3244,#3245,#3246,#3248,#3249,#3251,#3252,#3253,#3254,#3255,#3256,#3257,#3258,#3259,#3260,#3261,#3262,#3263,#3264,#3265,#3266,#3267,#3270,#3272,#3273,#3275,#3276,#3277,#3278,#3279,#3280,#3281,#3282,#3283,#3284,#3287,#3288,#3289,#3290,#3291,#3292,#3293,#3294,#3295,#3300,#3301,#3302,#3304,#3306,#3307,#3308,#3309,#3310,#3320

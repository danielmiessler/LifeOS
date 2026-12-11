# DJSet setup

## What it does

Downloads or opens a video of a DJ playing, measures the audio with `ffmpeg`, sends the audio and short clips of the footage to Google's Gemini API for observation, and scores the result locally. The video leaves your machine only as uploads to the Gemini Files API, which the tool deletes after each call.

## Fill in

Nothing is required. Optional: a `PREFERENCES.md` under `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/DJSet/` for your own defaults (window count, where run folders go).

## Accounts and secrets

- `GOOGLE_API_KEY` in your LifeOS `.env`: a Gemini API key on a paid tier, since the strongest model is not served on the free tier. Check it is present with `bun LIFEOS/TOOLS/Secrets.ts has GOOGLE_API_KEY`.
- `ffmpeg` and `ffprobe` on the PATH (`brew install ffmpeg`).
- `yt-dlp` on the PATH for URL sources (`brew install yt-dlp`); not needed for local files.
- Google must be an approved vendor for the material in your install's model preferences. A public video is public material; a private recording is sent under your private-data rule.

## Prove it works

The CLI loads and prints its usage, with no network and no key:

```bash
bun skills/DJSet/Tools/DjSet.ts --help
```

The whole path, on any short clip of a DJ with the decks in frame (about two minutes and 100k tokens for a 90 s clip):

```bash
bun skills/DJSet/Tools/DjSet.ts rate <clip.mp4> --windows 2 --window-secs 45
```

A working run ends with three lines: a verdict, the four ratings, and the path of `report.md`. Exit code 2 names the missing tool or key.

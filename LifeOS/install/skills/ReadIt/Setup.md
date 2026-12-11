# ReadIt

Status: bun ~/.claude/LIFEOS/TOOLS/Secrets.ts has ELEVENLABS_API_KEY · required

## What it does

ReadIt reads an article, a file, pasted text or your assistant's last answer aloud in your assistant's ElevenLabs voice. The first chunk is synthesized, a detached player starts within a few seconds, and the rest is synthesized while earlier chunks play. `stop`, `pause`, `resume` and `status` act on the running read. It needs an ElevenLabs account and a voice, because there is no local fallback voice.

## Fill in

**1. A voice profile** in `LIFEOS/USER/CONFIG/LIFEOS_CONFIG.toml` under your config root (`$CLAUDE_CONFIG_DIR`, else `~/.claude`). ReadIt uses `[da.voices.reader]` when it exists, else `[da.voices.main]`, and `--voice <name>` picks any other `[da.voices.<name>]` section. The file is created during the LifeOS install and must already carry `name` under `[principal]` and `[da]` and a `timezone` under `[principal]`, or the config will not load. Within the voice section the only field ReadIt needs is `voice_id`. A made-up example:

```toml
[principal]
name = "Example Person"
timezone = "Europe/Berlin"

[da]
name = "Example"

[da.voices.main]
voice_id = "EXAMPLEvoiceid000000"
stability = 0.4
similarity_boost = 0.7
```

| Field | Meaning |
|---|---|
| `voice_id` | The id of a voice in your ElevenLabs library. Required. |
| `stability`, `similarity_boost`, `style`, `use_speaker_boost` | Optional ElevenLabs voice settings. Unset fields take the API defaults. There is no speed field: eleven_v4 ignores it, and ReadIt never stretches the audio. |

To read in a voice clone of your own, set `ELEVENLABS_PRINCIPAL_VOICE_ID` in the env file to that voice's id and pass `--voice principal`.

**2. Pronunciations**, optional, in `LIFEOS/USER/PRINCIPAL/PRONUNCIATIONS.json`, applied on word boundaries to anything read (a key that starts with `*` matches anywhere, in any letter case, which is what a name inside a domain or handle needs). Use it for names the voice gets wrong. Without it nothing is rewritten.

## Accounts and secrets

- An ElevenLabs account at <https://elevenlabs.io>, with a voice you can use and enough credits for the text you read. Create an API key in the account's developer settings; a key limited to text-to-speech is enough.
- Put the key in `~/.claude/.env` as `ELEVENLABS_API_KEY=...` (the name only is shown here). The tool never prints it and never puts it in a URL. Where your install has `LIFEOS/TOOLS/Secrets.ts`, re-seal after editing with `bun ~/.claude/LIFEOS/TOOLS/Secrets.ts seal`.
- `ffprobe` (part of ffmpeg) must be on PATH: ReadIt measures the first chunk with it before playing. On a Mac, `brew install ffmpeg`. Without it a read stops with `ffprobe not found`.
- Playback is macOS `afplay`, so reading aloud works on a Mac only for now; other platforms stop with `playback needs macOS afplay`.
- A headless run (`LIFEOS_NOTIFICATION_CHANNEL=headless`, or no terminal) prints `skipped: headless` and exits 0 on purpose. Scheduled jobs never speak.

## Prove it works

```bash
bun ~/.claude/LIFEOS/TOOLS/Secrets.ts has ELEVENLABS_API_KEY
command -v ffprobe
bun ~/.claude/skills/ReadIt/Tools/ReadIt.ts status
grep -n -A3 '^\[da.voices.main\]' ~/.claude/LIFEOS/USER/CONFIG/LIFEOS_CONFIG.toml
```

The first command prints `ELEVENLABS_API_KEY yes` (and exits 0), or `no` and exits 1 if the key is missing. `command -v ffprobe` prints a path, and prints nothing if ffmpeg is not installed. `status` is read-only and prints `no reads yet` on a fresh install, or the state, title, chunk position and audio folder of the last read. The `grep` shows your `[da.voices.main]` section with a `voice_id` line. Success is all four, and then a short read: ask your assistant to read a sentence aloud, or run `bun ~/.claude/skills/ReadIt/Tools/ReadIt.ts read --text "Reading works."` and hear it within a few seconds.

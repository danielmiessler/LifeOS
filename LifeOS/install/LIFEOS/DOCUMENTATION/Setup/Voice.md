---
version: 1.0.2.1
---

# Voice

Status: `bun LIFEOS/TOOLS/Doctor.ts` (the `voice` row) · optional

## What it does

Your DA can speak its notifications and spoken closers through the Pulse voice server. ElevenLabs is the one voice engine: a voice speaks when it has an ElevenLabs voice id and the install has an ElevenLabs key. Every speaker (the voice server, ReadIt, voice notes, narration, blog audio) calls the shared client `LIFEOS/TOOLS/ElevenTTS.ts`, and the audio plays exactly as ElevenLabs rendered it.

Voice is optional. With no voice key the install is complete and quiet: notifications show on screen, no turn reports a voice error, and Doctor shows voice as `off`.

## Fill in

| Where | What |
|---|---|
| `~/.claude/.env` | `ELEVENLABS_API_KEY`, from elevenlabs.io (the API keys page). A key scoped to text-to-speech alone is enough. |
| `CONFIG/LIFEOS_CONFIG.toml` `[da.voices.main]` | `voice_id`: the ElevenLabs voice id (the voice's ID on its elevenlabs.io page). `voice_name` and `volume` (0 to 1.0) are optional, as are `stability`, `similarity_boost`, `style` and `use_speaker_boost`. |

A minimal main voice:

```toml
[da.voices.main]
voice_id = "your-elevenlabs-voice-id"
voice_name = "Main"
volume = 1.0
```

Closers use ElevenLabs v4 Turbo and narration uses v4. Both perform square-bracket audio tags such as `[excited]`, `[sighs]` and `[whispers]` written in the text. v4 has no paired per-word tags and ignores a speed setting, so none is sent.

An optional `pace` under `[da.voices.main]` shapes delivery in words, because words are all v4 follows: `pace = "<register> | untagged: <manner>"`. The register (a voice quality such as `low voice`) is added to every line's opening tag. The manner (such as `calm, conversational`) goes only on a line that has no tag of its own. Keep the two apart. The manner is how your DA sounds at rest, and it should name no speed and no brightness: a bright, fast manner on every routine line is what makes a voice sound like a presenter, and a test refuses one. Feeling belongs to the tag on the line that has it, so a routine line stays calm and a real moment can still sound excited, embarrassed or angry. Add a register only when a voice needs holding on every line, as one that climbs in pitch does.

## Accounts and secrets

Voice needs an ElevenLabs account. Store a key without pasting it into a chat or a file by hand. This reads the value with echo off, writes `.env` at mode 0600 and reseals:

```bash
bun LIFEOS/TOOLS/Secrets.ts set ELEVENLABS_API_KEY
bun LIFEOS/TOOLS/Secrets.ts has ELEVENLABS_API_KEY   # "ELEVENLABS_API_KEY yes"; an empty value reads "no"
```

Voice ids are not secrets and live in `LIFEOS_CONFIG.toml`. A clone of your own voice keeps its id in `.env` (`ELEVENLABS_PRINCIPAL_VOICE_ID`), never under `USER/`; its model and voice settings live in `[principal.voice]`, the one profile every tool that speaks in your voice uses. Two optional keys there: `pace`, a direction v4 performs on every paragraph in that voice (speed is performed, never stretched), and `disclosure`, the line a published read of your writing in the clone opens with.

## Prove it works

```bash
bun LIFEOS/TOOLS/Doctor.ts             # voice: live with a key, off without one
bun LIFEOS/TOOLS/Doctor.ts --network   # one short ElevenLabs synthesis on the notification path
curl -s localhost:31337/voice/health   # voice_system: "ElevenLabs" or "off"
```

The check is one short text-to-speech call, so it works with a key that cannot list voices or read the account.

To silence voice for good without a key, `bun LIFEOS/TOOLS/Doctor.ts decline voice`.

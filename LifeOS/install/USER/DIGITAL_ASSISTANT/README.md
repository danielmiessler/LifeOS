---
provenance: template
---

# DA — Digital Assistant Identity

This directory holds the identity, voice, and personality of every Digital
Assistant (DA) in your LifeOS. Most users have one DA; advanced users can run
multiple (e.g., a primary DA plus a specialist).

## Files

| File | What it holds |
|------|----------------|
| `_presets.yaml` | Built-in personality presets the interview offers. **Don't edit** — used by `DAInterview.ts`. |
| `_registry.yaml` | The list of DAs you've created. Auto-managed by the interview. |
| `_example/` | A reference DA showing the file shapes (identity.md with YAML frontmatter, growth.jsonl, opinions.yaml, diary.jsonl). |
| `<your-da-name>/` | Created by `DAInterview.ts` once you complete the wizard. |

## Creating a DA

The installer's voice step launches the DA interview. If you skipped it,
or want to add another DA later:

```bash
bun ~/.claude/LIFEOS/TOOLS/DAInterview.ts                  # Quick mode
bun ~/.claude/LIFEOS/TOOLS/DAInterview.ts --depth standard # More detail
bun ~/.claude/LIFEOS/TOOLS/DAInterview.ts --depth deep     # Every phase
```

The interview asks for:

- **Name** — what you call your DA (and what they call themselves).
- **Voice** — the ElevenLabs voice id (`voice_id`). Pick from the public
  library or use a custom voice if you have one trained.
- **Personality traits** — twelve sliders (enthusiasm, warmth, precision,
  etc.) that shape how the DA writes and speaks.
- **Catchphrase** — the line shown under the DA's name in the startup banner.

Output lands in `<your-da-name>/`:

```
DA_IDENTITY.md     # Single identity file: YAML frontmatter (structured schema, read by hooks via lib/identity.ts) + markdown body (loaded at startup by the `lifeos` launcher)
growth.jsonl       # Append-only log of how the DA's understanding evolves
opinions.yaml      # The DA's opinions about you and your work
diary.jsonl        # The DA's session-by-session reflections
```

## Updating later

```bash
bun ~/.claude/LIFEOS/TOOLS/DAInterview.ts --update            # Update primary DA
bun ~/.claude/LIFEOS/TOOLS/DAInterview.ts --update --da <your-da-name>   # Update specific DA
```

## Privacy

Nothing in this directory ships in a public LifeOS release. The bootstrap
defaults at `Templates/USER/DA/` give a fresh installer the shape; your
real DA identities stay on your machine.

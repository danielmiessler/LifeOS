# SketchDiagram

Turn an idea, architecture, or process from the conversation into a hand-drawn-register Excalidraw diagram on the live canvas.

## Handoff and approval

The default handoff is the local `.excalidraw` file. Obtain explicit user approval before uploading the encrypted scene to `json.excalidraw.com`. The share link includes the key, so anyone with the link can open the scene.

## Ideal State

- The diagram communicates the idea at a glance: no truncated text, no overlapping shapes, no arrows crossing unrelated elements, ≥40px gaps, fonts ≥16.
- Every text element is verifiably readable: each label's style was set when its shape was created (shape `fontSize`, a stroke color that reads on the fill, a pale fill under a saturated stroke for focal boxes), and `bun ~/.claude/skills/Excalidraw/Tools/ContrastCheck.ts [--bg <backdrop-hex>]` exits 0; this gate is part of done, not optional polish.
- Colors and canvas ground come from the user's palette in `~/.claude/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Excalidraw/PREFERENCES.md` when present (a dark canvas ground if the user set one there); the cheatsheet palette is the fallback.
- If the user approves uploading a scene without embedded images, verify the resulting share link in a real browser before sending it. Scenes carrying embedded images use the exported `.excalidraw` file because share links drop image bytes.
- Elements carry meaningful custom `id`s (e.g. `"auth-svc"`) so later edits are addressable.
- The user receives the editable `.excalidraw` file or the approved share link.
- Run `describe` after each batch to check for overlaps and truncation. Visually check the exported file in an offline Excalidraw editor or open the approved share link in a browser. The bundled canvas mis-renders API-created text (SKILL.md Gotchas). If the visual check is unavailable, report it as pending.

## Anti-criteria

- The final render or handoff is never the local canvas screenshot and never the CLI `share`.
- No label is styled by a post-`add` patch or a free-text workaround; the share expansion resets bound labels to their shape's stroke color and `fontSize`.
- Quality-check failures are never glossed over: they are fixed before more elements are added, and a bad render is never passed over.

## Inputs

Verify the idea's shape is clear enough to draw: the components, their relationships, and the diagram's audience. If one interpretation fork would change the drawing, flag it inline (`⚠️ Picking X over Y because R; redirect if wrong`) and proceed; if the request is genuinely unreadable, ask up to 3 questions with a `proceed` override.

## Tool contract

All commands: `bun ~/.claude/skills/Excalidraw/Tools/Canvas.ts <command>`. Full reference: `../References/Cheatsheet.md`.

Core sequence:

```bash
bun ~/.claude/skills/Excalidraw/Tools/Canvas.ts add /path/to/elements.json   # batch create (or stdin)
bun ~/.claude/skills/Excalidraw/Tools/Canvas.ts describe                     # headless structure check
bun ~/.claude/skills/Excalidraw/Tools/Canvas.ts export --out d.excalidraw    # deliverable file
```

- After explicit approval to upload, run `bun "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/Excalidraw/Tools/Share.ts" d.excalidraw --bg <ground>` and open the returned link for the visual check.
- Plan the coordinate grid before writing JSON: (0,0) top-left, x right, y down; tiers 80–120px apart; shape width `max(160, labelChars * 12)`.
- For a non-white ground, add an oversized backdrop rectangle first (e.g. 8000×5000 centered on the scene) in the ground color. For an approved share, also pass `--bg <ground>` because the shared editor can ignore the file color.
- Mermaid shortcut: when the structure maps cleanly to a flowchart, pipe mermaid source to the `mermaid` command instead of hand-placing (browser tab required).
- Starting fresh on a dirty canvas: `snapshot save` first, then `clear --yes`.

---
name: sc
description: Visualize shortcuts — an ASCII map of every shortcut, grouped by what it is for, each with a one-line meaning, drawn from the live commands/ folder. Read-only. Bare "sc" means the same thing.
argument-hint: "[optional: narrow — one column of boxes, for a phone]"
version: 1.0.1.0
---

# sc — shortcuts map

{{PRINCIPAL_NAME}} typing `/sc` (or a bare `sc`) wants to see all their shortcuts at a glance.

Run, and paste its output verbatim inside one plain ```` ``` ```` code fence, nothing reworded:

```bash
bun ~/.claude/LIFEOS/TOOLS/ShortcutMap.ts            # fills the pane: reads its width from Rex, fits as many box columns as it can
bun ~/.claude/LIFEOS/TOOLS/ShortcutMap.ts --width 48 # only for `sc narrow`
```

- Done is the whole map in the answer, filling the pane's width, every command in `commands/` on it, and one line after it naming any shortcut in the 🆕 box (new and not yet grouped).
- When the 🆕 box is not empty, place those commands in `GROUPS` in `ShortcutMap.ts` in the same turn.
- Read-only otherwise: it never runs, changes or approves any shortcut it shows.

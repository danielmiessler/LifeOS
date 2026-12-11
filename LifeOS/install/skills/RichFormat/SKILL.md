---
name: RichFormat
metadata:
  short-description: "Draws assistant replies in the terminal with flow diagrams, charts, coloured labels, callouts, and diffs through a Claude Code plugin."
version: 1.1.0.3
evals:
  deterministic:
    - command: "cd skills/RichFormat && bun tests/engine-run.ts"
      falsifier: "an engine test fails: flushes that finish out of order are not drawn in flush order (a table cut in two, raw pipe rows, the rule after the table), a flow fence split across flushes is not held and then drawn as boxes, a VERIFY mark is not green or the closer lacks the LifeOS rule, the disabled option changes the display, compose adds the flow section in a headless session or omits it in an interactive one, or a table answer draws no framed grid"
    - command: "cd skills/RichFormat && bun tests/engine-run.ts validate && bun ./tests/hooked-events.check.ts"
      falsifier: "the manifest does not validate, or the mod hooks any event besides prompt.compose, classic.MessageDisplay and ui.render matched to fullscreen AssistantMessage"
description: The rich-answer rendering mod, a Claude Code function-hooks plugin that draws assistant replies in the terminal with boxed flow diagrams, bar charts, sparklines, trees and timelines, coloured section labels, insight and caution callout bars, red and green diffs, and green and red VERIFY marks, leaving the stored text untouched. USE WHEN rich format, RichFormat, flow diagram not drawn, chart not drawn, bar chart, sparkline, tree chart, timeline chart, diff not coloured, VERIFY marks plain, labels not coloured, turn off rich drawing, answer rendering, render mod, is the render mod loaded. NOT FOR the constitution's marker rules (edit the Format Rules there), the status band, statusline or hook-fed lines (LifeOSHooks), or generated images and diagrams (Art).
---

# RichFormat

**Contents:** Ideal State · Anti-criteria · Intent Routing · What it draws · The LifeOS rule · Tool contracts · Data & Config · Gotchas · Examples

A function-hooks plugin that makes assistant replies faster to read in the terminal. Claude Code loads it from this folder in every interactive session. It hooks three events and nothing else:

- `prompt.compose` adds one section to the system prompt that teaches the drawable conventions, in interactive terminal sessions only (Anti-criteria).
- `classic.MessageDisplay` receives each batch of finished lines while an answer streams and returns the text the terminal shows in their place, with ANSI colour. On the main screen (the classic layout) that text is the answer's first and only copy. A drawable fence is held until it closes, then drawn whole (`hooks/stream.ts`). A message's flushes are queued and drawn one at a time in flush order, whatever each waits on (`hooks/order.ts`). The hook also keeps each message's markdown source, what it showed, and the ISA state, agents line and workflow cards it fetched, for the hook below (at most 400 messages).
- `ui.render` on `AssistantMessage`, matched to `viewport.isFullscreen: true`, so only the fullscreen layout ever asks it. Fullscreen draws the transcript as a tree and asks again whenever the pane's width changes, so the hook draws each message again from its kept source at the width it is given (`hooks/settled.ts`): rows the mod drew become styled `Text` rows, rows it left as written go to the engine's own `Markdown`, which wraps them natively. Bullets and numbered items, tables, flow and chart fences, diffs, rules, the LifeOS rule and workflow cards (fetched again once per new width) all follow a resize, narrow to wide and back. A message it never streamed and that is plain markdown (a resumed session) is drawn from that markdown with a bare rule; one it never streamed that already carries colour (from before a reload) keeps the engine's drawing.

## Ideal State

- Every construct in What it draws that parses is drawn, never left as plain markdown: a `flow` fence as boxed nodes, a `diff` fence as numbered red and green lines, a fully marked VERIFY run as green and red marks, and a label line in its colour (the engine and pure-logic suites hold each).
- The stored message never changes. The model, the transcript file and ctrl+o all see plain markdown.
- On any doubt the lines show as written: a fence that does not parse, a fence still open at the message's last flush, a thrown error, or the option switched off.
- Every answer prints exactly once, at any length, under the full statusline.
- In the fullscreen layout every part the mod draws follows the pane: after a resize, narrow to wide or wide to narrow, bullets, tables, diagrams, rules and the LifeOS rule are drawn again at the new width.

## Anti-criteria

- The mod never hooks any event besides `prompt.compose`, `classic.MessageDisplay` and one `ui.render` matched to `{ component: 'AssistantMessage', viewport: { isFullscreen: true } }`; no `ui.render` hook the main screen can select comes back, even one that passes the answer straight through.
- On the main screen a finished answer is never repainted; there this mod shapes first draws only.
- The prompt section is never added outside an interactive terminal session, so iMessage bridges, `-p` runs, teammates and SDK sessions never learn a convention they cannot draw.
- A list is never split between two renderers: a 💡 line inside a list or table, a ✓ bullet outside VERIFY, a VERIFY run with any unmarked or nested bullet, and anything inside another code fence stay plain.
- A double-printed answer is never fixed by turning the statusline off.

## Intent Routing

No intents: the plugin runs on its own. Reference files:

| File | Read when |
|------|-----------|
| `Setup.md` | first-time setup, or filling in the optional USER `Config.md` and `PREFERENCES.md` |

## What it draws

| Written in the reply | Drawn as |
|---|---|
| A fenced `flow` block, one `a -> b -> c` chain per line | Rows of boxed nodes joined by `▶`, wrapped to the terminal width |
| A fenced `bar` block of `label: value` lines | A horizontal bar chart, cyan bars, values as written (`hooks/charts.ts`) |
| A fenced `spark` block, one series of numbers per line | A one-line trend with its min, max and last |
| A fenced `tree` block holding an indented outline | A hierarchy drawn with `├─`, `│` and `└─` |
| A fenced `timeline` block of `when: what` lines | Events on a vertical rail with a `●` per event |
| A fenced `diff` block holding one valid unified-diff hunk | Old and new line numbers, removals red, additions green |
| `🔧 CHANGE:`, `✅ VERIFY:`, `❓ OPEN:` label lines | Bold blue, green and yellow labels, glued to their list: blank lines between a label and its first item draw no row (a blank before prose is kept) |
| A first content line opening with ✅, ❓, ❌ or ⏳ (the state it declares, `declaredState`) | That line bold to its end, its text never changed, when it is plain words with whole single-backtick code spans; a lead holding emphasis, a link, a bracket, an escape or a web address is left exactly as written and not bold (`boldable` in `hooks/stream.ts`); only that line, never a section label or a line inside a fence |
| A standalone line starting with 💡 or ⚠️ | A cyan or amber bar before the line |
| A VERIFY run whose bullets all start `- ✓` or `- ✗` | Green and red marks |
| A markdown table (header, delimiter row, body), held until it ends | A rounded box grid: frame grey, header bold soft blue, numeric columns right-aligned, ✓ ✗ ⚠ cells toned, cell markdown escaped (`hooks/table.ts`) |
| `#`/`##` and `###` headings, a lone `**Mini header**`, a 🎯 line | Bold accent blue, bold soft blue, bold soft blue, bold; markers removed (`hooks/enrich.ts`) |
| `- ` items and `1. ` items | An accent `•` (nested: grey `◦`) and an accent number (yellow in OPEN), wrapped with a hanging indent |
| An item under `❓ OPEN:` | The words after its last `?` cyan, the pick, when what follows that `?` (and the markers and punctuation that close the question) is a space and then plain words to the end of the item; a leading ⛔ as its symbol in amber, a leading 🚨 red (🚨 stays the emoji: the glyph table has no symbol for it, and its own glyph is already red). The mod writes its colour before the engine reads the markdown and reads no inline markdown itself, so any other pick (one holding a marker, a backtick, a bracket, a quote mark, a slash or a web address) is left untoned and nothing can be split; an item with no `?` as any other item (`hooks/enrich.ts` `pickStart`) |
| Two adjacent top-level list items (`- `, `* ` or `1. `, 0 or 1 space deep), with only blank lines or nothing between them in the source | No blank row when each takes one row at the drawn width, exactly one when either wraps (an item with its own paragraph, nested items or a fence counts as wrapped), in every section (plain lists, CHANGE, VERIFY marks, OPEN); a nested item stays under its parent, and nothing inside a fence, table or drawn block changes (`hooks/stream.ts`) |
| `---` (or `* * *`), `> quote` | A grey `─` rule the content width; a grey `▎` bar |
| A fenced `workflow` block holding one line, `wf_<id> <plain summary>` | That run's brief card from the bridge (below); the stored text stays the one summary line (`hooks/workflow.ts`) |
| A `🗣️ Name:` closer line outside a code fence | The LifeOS rule on its own line just above it: `━━ ◆ LifeOS ━━━ <isa slug> <done>/<total> ━━`, name bold #3B82F6, rule dim, state cyan |
| A `🗣️ Name:` closer outside a code fence, on an answer whose state is not null (`answerState` in `hooks/answer-state-core.ts`, a byte-identical copy of the install's `hooks/lib/answer-state-core.ts`) | The state row directly above the closer, below the agents field and the LifeOS rule, no blank row between it and the closer: the label's lead phrase bold in the state's colour (stakes and failed red, blocked amber, question yellow, running cyan, done green), its later parts dim with a part ending ` not` red (on a done answer with a question for the principal, `Done` green and the question part yellow), then a dim `─` rule to the content width; where the label does not fit with a two-cell rule, parts are dropped lowest signal first (the checked count, then the not count, then whatever is last), so a question count outlasts the check counts and the lead phrase is always kept; read from the source up to the closer, drawn once; the label gives VERIFY counts only for a run the terminal draws as marks (marked items and blank lines, ended by a label or the closer), so the row never counts what is drawn as plain bullets |
| A `🗣️ Name:` closer, with no typed `🤖 AGENTS:` line outside a code fence | The `🤖 AGENTS: <line>` field from the bridge (below), a blank row above it: directly above the rule when the rule is drawn over the closer, directly above the closer when the answer opened with `◆` (`hooks/agents.ts`) |

A chart block with any line that does not parse, more than 40 lines, or too little width to draw stays plain code.

The agents line comes from `HookBridge.ts agents-line <session id>`, run as an argv array with the band-state 3 s timeout, only for the flush that holds the closer, side by side with the band-state read. It prints `{"line": "…"}` or `{"line": null}`; the line is shown as text only (escape sequences and control characters removed, inline markdown escaped, cut at 120 characters) and kept with the message, so the fullscreen redraw draws it again without asking. A typed `🤖 AGENTS:` line, a failed or slow bridge, null, an empty string or any other answer adds nothing. The prompt section tells the model the terminal draws this line, the state row and the blank row between list items (only where an item wraps), so it types none of them and writes lists with no blank line between items.

The workflow card comes from `HookBridge.ts workflow-card <session id> <run id> <columns>`, run as an argv array with a 3 s timeout, only for the flush that closes the fence: at most 3 cards per flush and 12 lines per card, escape sequences other than colour stripped. An id that is not `wf_…`, a failed bridge or any other answer leaves the fence as written. The prompt section teaches the fence (`WORKFLOW_FENCE_TEXT` in `hooks/workflow.ts`).

## The LifeOS rule

- It is drawn only by this mod, only on the terminal, on its own line just above a `🗣️ Name:` closer, with a blank line each side. It is the terminal width (read once per 5 s with `stty size` on the tty of the nearest ancestor that holds one, since a hook child has no controlling terminal; 80 when that fails) minus the 2-cell reply gutter. In the fullscreen layout it is the transcript width the engine reports instead, and it is drawn again at each new width.
- The state (slug and progress) comes from `HookBridge.ts band-state <session id>`, run as an argv array with a 3 s timeout, only for the flush that holds the closer. No session or a failed bridge draws the bare rule with no state.
- Rule and closer logic live in `hooks/banner.ts`, the streamed drawing in `hooks/stream.ts`; `hooks/register.tsx` only wires them.

## Tool contracts

- Validate: `cd skills/RichFormat && bun tests/engine-run.ts validate` (`claude plugin validate --json` on the staged copy)
- Engine tests (only `*.test.tsx` here, run in the hooks sandbox): `cd skills/RichFormat && bun tests/engine-run.ts`, which stages the folder with its manifest and runs `claude plugin test` there (Gotchas)
- Off switch: the plugin's `enabled` option (`userConfig`, default on). Off draws every reply exactly as the engine does and adds no prompt section.
- Terminal font: the drawn markers are Nerd Font symbols (`hooks/glyph-core.ts`), so the terminal needs a Nerd Font; see `Setup.md` § Terminal font.

## Data & Config

Install-specific values live at `<configRoot>/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/RichFormat/` (`configRoot` is `$CLAUDE_CONFIG_DIR` when set, else `~/.claude`): `Config.md` holds `marketplace` (the plugin marketplace the mod loads from), and `PREFERENCES.md` holds the principal's display preferences. When the directory is absent, the defaults here stand: the mod draws the same way and only the reload advice is generic. `Setup.md` documents each key.

## Gotchas

- **`claude plugin test .` run in this folder tests nothing.** The manifest is the marketplace entry (`strict: false`), so the test host finds none here, fills no `enabled` default in, and the mod stays off: every drawing test fails on an empty display, and for seven weeks nobody saw it (2026-12-04). `tests/engine-run.ts` stages a copy with the entry written as `plugin.json` and runs the tests there; `claude plugin validate` in place fails on the same missing manifest, and `bun tests/engine-run.ts validate` runs it on the staged copy.
- **The engine raises the next flush before the last one has answered.** A flush that awaits a fetch finishes after the ones behind it. Any state a flush handler shares per message must be reached through the queue in `hooks/order.ts`; without it a table was cut in two, its later rows stayed raw pipes, and fullscreen could not find the message to draw it again (2026-12-04).
- **`claude plugin test` loads every `*.test.ts` and `*.test.tsx` under the folder inside the hooks sandbox, which refuses any import except relative files and `claude-code`.** A `bun:test` suite named `*.test.ts` makes the whole run exit 1. The bun suites are `*.spec.ts` for that reason (2026-10-04).
- **The hooks loader refuses a module that stores, passes or returns `$` itself.** It must be spelled `$.noun.event(...)` at the call site. A holder (`host.current = $`) stopped the whole mod loading, so every reply fell back to the engine. Hand closures that spell `$.…` inside them instead (`BridgeCalls` in `hooks/register.tsx`). Lanes cannot run `claude plugin test`, so run it in the main session before landing anything that touches `register.tsx` (2026-10-04).
- **On the main screen, never repaint a finished answer.** Re-rendering an answer that had scrolled above the viewport smeared it, character-interleaved (2026-09-16). There this mod shapes first draws only; `tests/hooked-events.check.ts` and the no-`invalidate` check hold that.
- **Keep the AssistantMessage `ui.render` hook fullscreen-only.** The main screen keeps scrolled-off output and can print a second copy when a settled answer is redrawn. A tall statusline can cause even a short answer to overflow. Use `classic.MessageDisplay` on the main screen for the first draw. `tests/hooked-events.check.ts` checks the fullscreen matcher.
- **In fullscreen, a message is found by the text it showed, never by its id, and each flush is placed by its index (2026-11-03).** The `requestId` `ui.render` gets for a message is not the `message_id` `classic.MessageDisplay` streamed it under, so `MessageStore` (`hooks/settled.ts`) keys each message by its display text too. The engine runs a message's flushes side by side: the rule marker's flush waits up to 3 s on the bridge for the ISA state and finishes after the flushes behind it, so a store that appended in finishing order held a text the engine never showed, and that answer never redrew. A row a hook gets while an answer streams may still be the previous flush's text; the next ask carries the current one.
- **A tree's text refuses any control character, so the fullscreen hook never hands ANSI to the engine.** `next({ ...e, props: { text } })` with an escape in `text` is refused ("a props.text with a control character"), and a `Text` colour must be a theme key, a colour name or `#rrggbb` (`ansi:red`, `rgb()` and `ansi256()` are refused). `hooks/settled.ts` reads each drawn row's SGR codes into styled `Text` spans and draws the inline markdown inside them (bold, italic, code in `permission`, link text with its url dim) as the engine would; rows the mod left as written go to the engine's `Markdown`.
- **Fullscreen live probe: a hidden herdr pane held as a terminal controller.** `herdr workspace create --no-focus`, then `herdr terminal session control <pane> --takeover --cols 49 --rows 150` with `{"type":"terminal.resize","cols":117,"rows":150}` lines on stdin, and `herdr pane read <pane> --source visible --format text` before and after. Only a fresh `claude` loads an edit here: a `--plugin-dir` copy of this mod has its `prompt.compose` and `classic.MessageDisplay` hooks skipped (a managed plugin sends those events past the user tier), and the managed install ignores `enabledPlugins: false`, so that copy cannot stand in for it.
- **A diff the engine's parser refuses is drawn as grey plain code, which looks worse than plain Markdown.** `hooks/diff.ts` accepts only bodies stricter than the engine's jsdiff `parsePatch`.
- **Hold a blank line until its following row determines spacing.** Between top-level items, show it if either item wraps. `StreamState.itemRows` counts the preceding item's paragraphs and nested rows, and resets when the list ends. Use the blank supplied by a table, fence or closer group to avoid a double gap. Preserve a held blank before indented code. Width-dependent flushes set `needsWidth` and use `visibleWidth` from `hooks/enrich.ts`. The state row reads `StreamState.src` through the closer so it is independent of flush boundaries.
- **Box and arrow glyphs are one cell; emoji and ⚠️ with variation selector 16 are two.** `displayWidth` in `hooks/flow.ts` measures cells, and diagrams keep a two-cell margin. A one-cell overflow hard-wraps a row and breaks the box.
- **When the mods load from a local folder marketplace, a saved edit reaches no open session until `/reload-plugins` there**, and a module that fails to load leaves the engine drawing every reply itself. The install's marketplace name is the `marketplace` key in the USER `Config.md` (§ Data & Config); LifeOSHooks SKILL.md has the wiring (§ Gotchas, the local-marketplace entry) and the 2026-10-11 miss (§ Anti-criteria).

## Examples

**Example 1: A flow diagram shows as plain code**
```
User: "flow diagram not drawn"
→ Check the fence parses: one `a -> b -> c` chain per line, at most 40 lines, and enough terminal width to draw it
→ Check the mod is loaded: from a local folder marketplace, edits wait for /reload-plugins, and a broken module draws every reply as the engine does
→ bun tests/engine-run.ts validate and the engine tests name the failure
```

**Example 2: An answer printed twice**
```
User: "the answer printed twice under the statusline"
→ bun ./tests/hooked-events.check.ts in skills/RichFormat: any hook besides prompt.compose and classic.MessageDisplay is the cause
→ Remove that hook; the statusline stays on
→ Probe with the 60-row kitty tab from Gotchas and count repeated rows
```

**Example 3: A workflow card did not draw**
```
User: "the workflow card shows as a code block"
→ The fence must hold exactly one line led by the wf_ id the Workflow tool returned
→ Run HookBridge.ts workflow-card <session id> <run id> 100 and check it prints {lines: [...]} within 3 s
```

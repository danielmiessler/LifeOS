# LifeOSHooks

Status: test -f ~/.claude/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/LifeOSHooks/Config.md && echo ok · optional

## What it does

LifeOSHooks is the in-process half of the LifeOS hook system: one hooks module that Claude Code's function-hook runtime loads once per interactive session. The skill checks that the module is armed, explains why a line or banner did or did not draw, refreshes its type declarations after a Claude Code update, and keeps its pure-core copies equal to their sources. The module itself holds no personal data. The one thing that differs between installs is how the plugin is loaded, which decides whether a saved edit reaches an open session on its own or only after `/reload-plugins`. The skill reads that from your Config.md before it answers a reload question.

## Fill in

One optional file, `LIFEOS/USER/CUSTOMIZATIONS/SKILLS/LifeOSHooks/Config.md` (under `$CLAUDE_CONFIG_DIR`, else `~/.claude`). The release ships a template with made-up values. It is prose the skill reads, not a file any code parses, so keep the headings and fill each line in plain words.

If you load the plugin straight from the skills folder (`LifeOSHooks@skills-dir`, the default when the folder sits under `skills/`), you can delete the file: every save then hot-reloads the module in every open session, and the skill assumes that when the file is absent.

If you load it from a folder marketplace, fill in each line:

| Line | Meaning | Example |
|---|---|---|
| Marketplace | The name you gave the folder marketplace in `claude plugin marketplace add <folder>`. | `example-local` |
| Mods loaded from it | Every `<plugin>@<marketplace>` you installed from that marketplace, this hooks module first, plus any other mods (such as RichFormat) it lists. | `LifeOS@example-local`, `rich-format@example-local` |
| Skills-folder copies disabled in settings.json | Each `<name>@skills-dir` copy you disabled so the module never loads twice. | `LifeOSHooks@skills-dir` |
| Consequence | What a saved edit does to an open session under this topology. For a folder marketplace: nothing until `/reload-plugins` in that session, and `claude plugin update` reports "nothing to update". | as shown |

The release leaves out Claude Code's own plugin declarations (`.claude/types/claude-code.d.ts` and `claude-code-plugins.d.ts`); the module runs without them. To typecheck it, generate your own from the Claude Code build you run: its `plugin-authoring` skill provides that build's declarations when it loads; put them at `.claude/types/claude-code.d.ts`. A build that declares its built-in tool inputs in a second file needs that file too: without it `BuiltinToolInputs` stays empty and `tsc` reports errors in `hooks/LifeOSHooks.ts` (for example a comparison against `"Bash"` with no overlap). Copy `claude-code-tools/index.d.ts`, which the engine lays beside the declarations under `.claude-plugin/types/`, to `.claude/types/claude-code-tools.d.ts` (public issue #2778, @drpaulobernardy).

## Accounts and secrets

None. The plugin needs no key, token or account beyond your Claude Code login. Its one user setting is `forceBackground` in its plugin manifest (`.claude-plugin/plugin.json`, or the marketplace entry when the install keeps the manifest there), off by default.

## Load it

The release writes this folder's plugin manifest, `.claude-plugin/plugin.json`, so a release install loads the module from the skills folder as `LifeOSHooks@skills-dir` with no settings entry (`enabledPlugins` stays empty). The Claude desktop app's Code tab runs Claude Code against the same config folder, so the same path loads it there; the module arms in the app (`CLAUDE_CODE_ENTRYPOINT=claude-desktop`), but draws nothing, because the app gives it no screen. To load the folder from anywhere else, pass `--plugin-dir <folder>` or put it in `CLAUDE_CODE_PLUGIN_DIRS`, separated by `:` (a comma-separated list loads nothing). An install that keeps the manifest in a folder-marketplace entry (`strict: false`, the Fill in table above) has no plugin.json here, so validate its marketplace folder instead (public issue #2666, @jacobo-ortiz).

## Prove it works

```bash
claude plugin validate ~/.claude/skills/LifeOSHooks   # a folder marketplace: claude plugin validate <marketplace folder>
claude -p "Reply OK." --plugin-dir ~/.claude/skills/LifeOSHooks --debug-file "${TMPDIR:-/tmp}/lifeoshooks-probe.log" --max-turns 1
grep -E "settled|failed to load" "${TMPDIR:-/tmp}/lifeoshooks-probe.log"
```

Success: the validate command reports no error, and the debug log has a `settled` line and no `failed to load` line. In an open interactive session after a change, run `/reload-plugins` first when Config.md says the plugin loads from a marketplace.

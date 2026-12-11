-- Helm on Rex: the LifeOS config layer for Rex (https://www.superlogical.com/rex).
-- install.sh links ~/.config/rex to this directory, so updating LifeOS updates it.
-- Rex does not watch this file: after an edit run `rex config check`, then reload with
-- Cmd+Shift+R or `rex do client.config.reload`.
-- Your own chords and actions go in ~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/rex.local.lua,
-- which is read last, so it can rebind or unbind anything set here.

require("keys")
require("floats")

-- Session restore: after a Rex server restart, Rex starts Claude Code again as `claude --resume <id>` with the
-- flags its claude rule keeps, and skips a Claude Code that was started with a flag the rule does not list. The
-- LifeOS launcher starts Claude Code with its startup prompt file, which the built-in rule leaves out, so it is
-- kept here: a launcher session then comes back in the same conversation with the same startup prompt.
-- `rex block call -b "$REX_BLOCK" program_resume_records` shows what a pane would resume, or why not.
rex.set("resume.trust.claude.flags.--append-system-prompt-file", { "keep", values = 1 })
-- The resumed command starts in a new terminal's environment, not the launcher's. These are the variables the
-- launcher sets that are not secrets; Rex saves their values with the session and sets them again on resume.
rex.set("resume.trust.claude.env.SUBROUTER_OFF", "keep")
rex.set("resume.trust.claude.env.SUBROUTER_SLOT", "keep")
rex.set("resume.trust.claude.env.CLAUDE_CODE_WORKFLOWS", "keep")

local home = os.getenv("HOME")
if home then
  local path = home .. "/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/rex.local.lua"
  local f = io.open(path, "r")
  if f then
    f:close()
    dofile(path)
  end
end

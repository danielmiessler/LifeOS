-- Floating panes that open in the focused terminal's directory.
-- Adapted from Sam Natale's Rex walkthrough (youtu.be/9U0aJ1UbQy8), with two corrections from
-- the Lua API docs: `command` is a list, never a string, and pwd is a file://host/path URL, so
-- the host part is stripped along with the scheme.

local terminal = "com.superlogical.terminal"

-- The focused terminal's working directory as a plain path, or nil to let Rex choose.
-- pwd is only set when the shell reports it (OSC 7); without that it comes back empty and the
-- foreground process's cwd is the answer.
local function focused_cwd(ctx)
  local ok, res = pcall(rex.block.call, terminal, "pwd", { block_id = ctx.block_id })
  local url = ok and type(res) == "table" and res.pwd or nil
  if type(url) == "string" then
    local path = url:gsub("^file://[^/]*", "")
    return (path:gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end))
  end
  local pok, proc = pcall(rex.block.call, terminal, "process", { block_id = ctx.block_id })
  if pok and type(proc) == "table" and type(proc.foreground) == "table" then
    return proc.foreground.cwd
  end
  return nil
end

-- A floating terminal over 90% of the window, running `command` (a list) or a shell.
local function open_float(ctx, command)
  rex.session.new_layer{
    bounds = { 0.05, 0.05, 0.9, 0.9 },
    layout = rex.layout.block{
      flavor = terminal .. ".shell",
      options = { command = command, cwd = focused_cwd(ctx) },
    },
    focus = true,
  }
end

rex.action{
  name = "scratch_float",
  title = "Scratch Terminal",
  run = function(ctx) open_float(ctx) end,
}

rex.action{
  name = "lazygit_float",
  title = "Lazygit",
  run = function(ctx) open_float(ctx, { "lazygit" }) end,
}

-- Cmd+W closes the float. Lazygit is Ctrl+Cmd+G, so Cmd+G stays Rex's Find Next.
rex.bind("cmd+s", "scratch_float")
rex.bind("ctrl+cmd+g", "lazygit_float")

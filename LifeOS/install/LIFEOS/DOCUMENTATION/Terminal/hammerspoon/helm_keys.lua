-- Helm keys in Ghostty, the same as kitty. Doc: Terminal/Helm.md § Ghostty and kitty.
-- install.sh links this file to ~/.hammerspoon/helm_keys.lua; lifeos.lua requires it.
--
-- kitty decides per window (kitty.conf `--when-focus-on "not var:in_herdr=1"`): inside herdr a
-- Helm chord goes to herdr, anywhere else kitty runs its own tab, window or split action.
-- Ghostty has no per-window keybinds, so ghostty/config.ghostty unbinds the chords and they
-- reach herdr. This tap is kitty's other half: when the focused Ghostty terminal's foreground
-- process is not herdr, it takes the chord and runs kitty's action through Ghostty's
-- AppleScript. kitty's ctrl+shift window keys (kitty_mod) work everywhere, herdr or not, as
-- they do in kitty. New tabs, windows and splits open a plain zsh, as kitty's do.
-- Every chord here is in kitty/kitty.conf or is a kitty_mod default; change one, change both.

local M = {}
local GHOSTTY = "com.mitchellh.ghostty"
local SHELL = "/bin/zsh -l"
local FOCUSED = "focused terminal of selected tab of front window"

local function tell(body)
    return hs.osascript.applescript('tell application "Ghostty"\n' .. body .. '\nend tell')
end

local function act(action)
    return function() tell('perform action "' .. action .. '" on ' .. FOCUSED) end
end

local function newWindow()
    tell('new window with configuration {command:"' .. SHELL .. '"}')
end

local function newTab()
    tell('if (count of windows) is 0 then\nnew window with configuration {command:"' .. SHELL
        .. '"}\nelse\nnew tab in front window with configuration {command:"' .. SHELL .. '"}\nend if')
end

-- kitty splits with --cwd=current, so the new pane starts where the focused one is.
local function split(direction)
    return function()
        tell('set t to ' .. FOCUSED .. '\nsplit t direction ' .. direction
            .. ' with configuration {command:"' .. SHELL .. '", initial working directory:(working directory of t)}')
    end
end

-- kitty's actions for a window that is not running herdr (kitty.conf, `not var:in_herdr=1`).
M.outsideHerdr = {
    ["cmd+t"] = newTab,
    ["cmd+w"] = act("close_tab"),
    ["cmd+n"] = newWindow,
    ["cmd+shift+w"] = act("close_window"),
    ["cmd+shift+l"] = split("right"),
    ["cmd+shift+j"] = split("down"),
    ["ctrl+h"] = act("previous_tab"),
    ["ctrl+l"] = act("next_tab"),
    ["cmd+shift+["] = act("previous_tab"),
    ["cmd+shift+]"] = act("next_tab"),
    ["ctrl+shift+h"] = act("move_tab:-1"),
    ["ctrl+shift+l"] = act("move_tab:1"),
    ["cmd+h"] = act("goto_split:left"),
    ["cmd+j"] = act("goto_split:down"),
    ["cmd+k"] = act("goto_split:up"),
    ["cmd+l"] = act("goto_split:right"),
    ["cmd+ctrl+h"] = act("resize_split:left,20"),
    ["cmd+ctrl+l"] = act("resize_split:right,20"),
    ["cmd+ctrl+k"] = act("resize_split:up,20"),
    ["cmd+ctrl+j"] = act("resize_split:down,20"),
}

-- kitty_mod defaults that create or close windows, tabs and splits. kitty applies them inside
-- herdr too. The plain ones (copy, paste, font size, scrolling) are Ghostty keybinds instead.
M.everywhere = {
    ["ctrl+shift+n"] = newWindow,
    ["ctrl+shift+t"] = newTab,
    ["ctrl+shift+return"] = split("right"),
    ["ctrl+shift+w"] = act("close_surface"),
    ["ctrl+shift+q"] = act("close_tab"),
    ["ctrl+shift+right"] = act("next_tab"),
    ["ctrl+shift+left"] = act("previous_tab"),
    ["ctrl+shift+]"] = act("goto_split:next"),
    ["ctrl+shift+["] = act("goto_split:previous"),
}

-- Is the focused Ghostty terminal running herdr? The answer is kept for a second per window,
-- so a run of herdr chords asks Ghostty once, and dropped after every action this module runs.
local cache = { window = nil, at = 0, herdr = false }
function M.herdrFocused()
    local w = hs.window.focusedWindow()
    local id = w and w:id()
    if id and cache.window == id and hs.timer.secondsSinceEpoch() - cache.at < 1 then return cache.herdr end
    local ok, pid = tell("get pid of " .. FOCUSED)
    local herdr = false
    if ok and tonumber(pid) then
        local comm = hs.execute("/bin/ps -o comm= -p " .. math.tointeger(tonumber(pid)))
        herdr = comm:match("herdr%s*$") ~= nil
    end
    cache.window, cache.at, cache.herdr = id, hs.timer.secondsSinceEpoch(), herdr
    return herdr
end

function M.chord(e)
    local f = e:getFlags()
    if f.alt then return nil end
    local key = hs.keycodes.map[e:getKeyCode()]
    if not key then return nil end
    local mods = {}
    if f.cmd then mods[#mods + 1] = "cmd" end
    if f.ctrl then mods[#mods + 1] = "ctrl" end
    if f.shift then mods[#mods + 1] = "shift" end
    if #mods == 0 then return nil end
    return table.concat(mods, "+") .. "+" .. key
end

-- The action for a chord in the focused window, or nil to let the key through untouched.
function M.actionFor(chord)
    if not chord then return nil end
    if M.everywhere[chord] then return M.everywhere[chord] end
    if M.outsideHerdr[chord] and not M.herdrFocused() then return M.outsideHerdr[chord] end
    return nil
end

HelmKeysTap = hs.eventtap.new({ hs.eventtap.event.types.keyDown }, function(e)
    local action = M.actionFor(M.chord(e))
    if not action then return false end
    hs.timer.doAfter(0, function()
        action()
        cache.window = nil
    end)
    return true
end)

local function sync()
    local app = hs.application.frontmostApplication()
    local front = app ~= nil and app:bundleID() == GHOSTTY
    if front and not HelmKeysTap:isEnabled() then HelmKeysTap:start()
    elseif not front and HelmKeysTap:isEnabled() then HelmKeysTap:stop() end
end
HelmKeysWatcher = hs.application.watcher.new(function(_, event)
    if event == hs.application.watcher.activated then sync() end
end)
HelmKeysWatcher:start()
sync()
-- A dropped activation event would leave the tap on the wrong app until the next switch.
HelmKeysWatchdog = hs.timer.new(3, sync)
HelmKeysWatchdog:start()

return M

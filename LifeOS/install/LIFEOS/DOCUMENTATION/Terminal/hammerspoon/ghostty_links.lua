-- Ghostty links for Hammerspoon (macOS). Doc: Terminal/Helm.md § Clicking links (Ghostty).
-- install.sh links this file to ~/.hammerspoon/ghostty_links.lua beside lifeos.lua, which
-- requires it; a hand-written init.lua can `require("ghostty_links")` instead. `require` loads
-- it once however many files ask, so there is only ever one tap.
--
-- Herdr holds the mouse in every pane, so Ghostty opens nothing on a plain click and wants
-- Cmd+Shift for its own opener. Two fixes, only while Ghostty is in front:
--
--   Plain click   becomes Ctrl+click when the focused Ghostty terminal runs herdr, so herdr's own
--                 opener opens an http or https link; with no link under the pointer herdr replays
--                 the click unchanged, so focus, selection and the sidebar behave as before. Ghostty
--                 shows its context menu on Ctrl+click only when no program holds the mouse
--                 (SurfaceView_AppKit.swift menu(for:) checks mouseCaptured), and herdr always holds
--                 it, so the change is safe exactly there. In any other window, a plain click is left
--                 alone: the 2026-10-28 version keyed on "herdr runs anywhere" and every click in a
--                 plain window popped Ghostty's menu.
--   Cmd+click     and Cmd+hover get Shift added, so Ghostty underlines and opens any link, file links
--                 included (config.ghostty sets mouse-shift-capture = never).
--
-- Only the press of a single click changes. Herdr holds the drag and release of a Ctrl press until
-- it knows whether a link was hit, whatever their modifiers, and a double or triple click goes
-- through as written.

local M = {}

local GHOSTTY = "com.mitchellh.ghostty"
local types = hs.eventtap.event.types
local props = hs.eventtap.event.properties

-- Herdr's `mouse_capture = false` hands clicks back to Ghostty, which would then answer Ctrl+click
-- with its menu, so the plain-click change is off for that config.
local HERDR_CONFIG = (os.getenv("XDG_CONFIG_HOME") or (os.getenv("HOME") .. "/.config")) .. "/herdr/config.toml"
local function herdrCapturesMouse()
    local f = io.open(HERDR_CONFIG, "r")
    if not f then return true end
    local text = f:read("*a")
    f:close()
    for line in text:gmatch("[^\n]+") do
        if line:match("^%s*mouse_capture%s*=%s*false") then return false end
    end
    return true
end

-- The foreground process of the focused terminal in Ghostty's front window, from Ghostty's own
-- AppleScript dictionary. nil when Ghostty has no window or the query fails.
local function frontTerminalPid()
    local ok, pid = hs.osascript.applescript(
        'tell application id "' .. GHOSTTY .. '" to return pid of focused terminal of selected tab of front window')
    if ok and type(pid) == "number" and pid > 0 then return math.floor(pid) end
    return nil
end

-- Every process: its parent, whether it leads its tty's foreground group, and whether it is herdr.
local function processTable()
    local t = {}
    local out = hs.execute("/bin/ps -axo pid=,ppid=,pgid=,tpgid=,comm=") or ""
    for pid, ppid, pgid, tpgid, comm in out:gmatch("(%d+)%s+(%d+)%s+(%d+)%s+(%-?%d+)%s+([^\n]+)") do
        t[tonumber(pid)] = { ppid = tonumber(ppid), fg = pgid == tpgid, herdr = comm:match("herdr%s*$") ~= nil }
    end
    return t
end

local function descendsFrom(t, pid, root)
    local hops = 0
    while pid and pid > 1 and hops < 32 do
        if pid == root then return true end
        pid, hops = t[pid] and t[pid].ppid, hops + 1
    end
    return false
end

-- Whether the focused terminal of the Ghostty process `app` runs herdr in the foreground.
-- AppleScript answers for the first Ghostty process only. A second copy started from its binary
-- (the LinkProbe window) is judged whole: herdr only when every foreground program in it is herdr.
local function herdrInFront(app)
    local t = processTable()
    local root = app:pid()
    local pid = frontTerminalPid()
    if pid and descendsFrom(t, pid, root) then return t[pid] ~= nil and t[pid].herdr end
    -- The program each terminal shows is the deepest foreground process under it (login and the
    -- shell sit above it in the same group).
    local fgParent = {}
    for p, row in pairs(t) do
        if row.fg and p ~= root and descendsFrom(t, row.ppid, root) then fgParent[row.ppid] = true end
    end
    local any = false
    for p, row in pairs(t) do
        if row.fg and p ~= root and descendsFrom(t, row.ppid, root) and not fgParent[p] then
            if not row.herdr then return false end
            any = true
        end
    end
    return any
end

-- Whether the focused Ghostty terminal runs herdr, cached per window and refreshed in the
-- background while the mouse moves, so a click rarely waits on the AppleScript round trip.
local FRESH_SECONDS = 1.5
local STALE_SECONDS = 5
local cache = { window = nil, at = 0, herdr = false }

local function focusedGhosttyWindow()
    local w = hs.window.focusedWindow()
    if not w then return nil end
    local app = w:application()
    if not app or app:bundleID() ~= GHOSTTY then return nil end
    return w
end

local function refresh(w)
    cache.window = w and w:id() or nil
    cache.at = hs.timer.secondsSinceEpoch()
    cache.herdr = w ~= nil and herdrCapturesMouse() and herdrInFront(w:application())
    return cache.herdr
end

-- True when a plain click at `point` lands in the focused Ghostty window and that window runs herdr.
local function herdrUnder(point)
    local w = focusedGhosttyWindow()
    if not w then return false end
    if point and not hs.geometry.point(point):inside(w:frame()) then return false end
    local age = hs.timer.secondsSinceEpoch() - cache.at
    if cache.window == w:id() and age < STALE_SECONDS then return cache.herdr end
    return refresh(w)
end

-- The pure rule. `flags` is an event's modifier table, `kind` its type, `clicks` its click count,
-- `herdr` whether the click lands in a herdr terminal. Returns the modifier table to send.
function M.transform(flags, kind, clicks, herdr)
    local out = {}
    for k, v in pairs(flags) do out[k] = v end
    local bare = not (out.cmd or out.shift or out.alt or out.ctrl or out.fn)
    if out.cmd and not (out.shift or out.alt or out.ctrl or out.fn) then
        out.shift = true
    elseif bare and herdr and kind == types.leftMouseDown and (clicks or 1) <= 1 then
        out.ctrl = true
    end
    return out
end

local pending = false
function LifeosGhosttyLinkFlags(e)
    local kind = e:getType()
    local f = e:getFlags()
    if kind == types.mouseMoved then
        if not pending and hs.timer.secondsSinceEpoch() - cache.at > FRESH_SECONDS then
            pending = true
            hs.timer.doAfter(0, function() pending = false; refresh(focusedGhosttyWindow()) end)
        end
    end
    local herdr = false
    if kind == types.leftMouseDown and not (f.cmd or f.shift or f.alt or f.ctrl or f.fn) then
        herdr = herdrUnder(e:location())
    end
    local out = M.transform(f, kind, e:getProperty(props.mouseEventClickState), herdr)
    if out.shift ~= f.shift or out.ctrl ~= f.ctrl then e:setFlags(out) end
    return false
end

LifeosGhosttyLinkTap = hs.eventtap.new(
    { types.mouseMoved, types.leftMouseDown, types.leftMouseUp, types.leftMouseDragged },
    LifeosGhosttyLinkFlags)

function M.sync()
    local app = hs.application.frontmostApplication()
    local front = app ~= nil and app:bundleID() == GHOSTTY
    if front then refresh(focusedGhosttyWindow()) end
    if front and not LifeosGhosttyLinkTap:isEnabled() then LifeosGhosttyLinkTap:start()
    elseif not front and LifeosGhosttyLinkTap:isEnabled() then LifeosGhosttyLinkTap:stop() end
end

-- Whether a click in the focused Ghostty window would go to herdr now; LinkProbe reads it.
function M.herdrFront() return refresh(focusedGhosttyWindow()) end

LifeosGhosttyLinkWatcher = hs.application.watcher.new(function(_, event)
    if event == hs.application.watcher.activated then M.sync() end
end)
LifeosGhosttyLinkWatcher:start()
-- A dropped activation event would leave the tap on with another app in front, so a slow
-- watchdog re-syncs it.
LifeosGhosttyLinkWatchdog = hs.timer.new(3, M.sync)
LifeosGhosttyLinkWatchdog:start()
M.sync()

return M

-- LifeOS hotkeys for Hammerspoon (optional, macOS). Doc: Terminal/Helm.md § Hammerspoon.
-- install.sh links this file to ~/.hammerspoon/lifeos.lua and adds one line to
-- ~/.hammerspoon/init.lua:  pcall(require, "lifeos")
-- It is a link into the LifeOS tree, so updating LifeOS updates it. Put your own hotkeys
-- in init.lua, never here.
--
--   Cmd+Shift+K   new LifeOS session in Helm (Ghostty, Rex when Helm is on Rex, or kitty; a herdr session when herdr runs)
--   Cmd+Ctrl+K    the same, then starts dictation if the Dictation module is loaded
--   F18           the same as Cmd+Ctrl+K, for a pedal or macro key that sends F18
--   Shift+Cmd+M   mute or unmute the DA's voice (Pulse /voice/mute)
--   Shift+Cmd+V   toggle voice mode in the focused session (Helm terminals only)
--   Click         open a web link in a Ghostty window running herdr; Cmd+click opens any link

local M = {}

-- The shell command that starts a LifeOS session. Set LIFEOS_LAUNCH in init.lua before
-- the require to change it (for example a shorter alias of your own).
M.launch = LIFEOS_LAUNCH or "lifeos"
M.pulse = LIFEOS_PULSE_URL or "http://127.0.0.1:31337"

-- Helm runs in Ghostty (the default), Rex (install.sh --rex) or kitty (install.sh --kitty). A new
-- session always opens in the configured one, whichever terminal is in front; set LIFEOS_TERMINAL =
-- "rex", "kitty" or "ghostty" in init.lua before the require to choose.
local TERMINALS = { kitty = "net.kovidgoyal.kitty", ghostty = "com.mitchellh.ghostty", rex = "com.superlogical.rex" }
-- Helm is on Rex when ~/.config/rex resolves to Helm's own Terminal/rex layer (install.sh --rex links it).
-- Rex merely installed beside a Ghostty or kitty Helm keeps that terminal (public issue #3300, @gjaworski86).
local function helmOnRex()
    local home = os.getenv("HOME")
    if not home then return false end
    local target = hs.fs.pathToAbsolute(home .. "/.config/rex")
    return target ~= nil and target:match("/Terminal/rex$") ~= nil
end
-- With no setting: Helm on Rex uses Rex; a machine that has kitty and no Ghostty (an install.sh --kitty
-- Mac) uses kitty.
local function defaultTerminal()
    if helmOnRex() then return "rex" end
    if hs.application.pathForBundleID(TERMINALS.ghostty) then return "ghostty" end
    if hs.application.pathForBundleID(TERMINALS.kitty) then return "kitty" end
    return "ghostty"
end
M.terminal = TERMINALS[LIFEOS_TERMINAL or defaultTerminal()] or TERMINALS.ghostty

local function isHelm(app)
    if not app then return false end
    local id = app:bundleID()
    for _, b in pairs(TERMINALS) do if id == b then return true end end
    return false
end

-- The terminal a new session goes to: always the configured one.
local function pickTerminal() return M.terminal end

-- New session: bring the Helm terminal forward, Cmd+T, type the launch command, Enter. Cmd+T is a new
-- herdr session when herdr has focus (always, in Ghostty), a new tab in Rex (Helm's rex/keys.lua) or kitty. The pauses let each step
-- land before the next. DictationToggle comes from the Dictation module
-- (LIFEOS/DOCUMENTATION/Dictation/DictationSystem.md); without it, dictation is skipped.
local function startDictation()
    hs.timer.doAfter(1.0, function() if DictationToggle then DictationToggle() end end)
end

-- Keystrokes go to whatever app is frontmost, so every step checks the chosen terminal
-- still is and stops with an alert otherwise, rather than typing the launch command
-- somewhere else.
local function termFront(bundle)
    local app = hs.application.frontmostApplication()
    if app and app:bundleID() == bundle then return true end
    hs.alert.show("New LifeOS session cancelled: the Helm terminal is not in front", 2)
    return false
end

-- Types ASCII text as real key presses. hs.eventtap.keyStrokes posts every character with key code 0
-- and the text attached; Rex reads the key code, so "echo hi" arrives there as "aaaaaaa". Each
-- character here is its own key, with Shift where the US layout needs it. Ghostty and kitty read the
-- attached text, so they keep keyStrokes.
local SHIFTED = {
    ["_"] = "-", ["+"] = "=", [":"] = ";", ['"'] = "'", ["<"] = ",", [">"] = ".", ["?"] = "/",
    ["{"] = "[", ["}"] = "]", ["|"] = "\\", ["~"] = "`", ["!"] = "1", ["@"] = "2", ["#"] = "3",
    ["$"] = "4", ["%"] = "5", ["^"] = "6", ["&"] = "7", ["*"] = "8", ["("] = "9", [")"] = "0",
}
local function typeText(text, bundle)
    if bundle ~= TERMINALS.rex then hs.eventtap.keyStrokes(text); return end
    for ch in text:gmatch(".") do
        if ch == " " then hs.eventtap.keyStroke({}, "space", 0)
        elseif SHIFTED[ch] then hs.eventtap.keyStroke({ "shift" }, SHIFTED[ch], 0)
        elseif ch:match("%u") then hs.eventtap.keyStroke({ "shift" }, ch:lower(), 0)
        else hs.eventtap.keyStroke({}, ch, 0) end
    end
end

function LifeosNewSession(withDictation)
    local TERM = pickTerminal()
    local function typeLaunch()
        if not termFront(TERM) then return end
        typeText(M.launch, TERM)
        hs.timer.doAfter(0.15, function()
            if not termFront(TERM) then return end
            hs.eventtap.keyStroke({}, "return", 0)
            if withDictation then startDictation() end
        end)
    end
    local term = hs.application.get(TERM)
    if not term or #term:allWindows() == 0 then
        -- Cold start (or running with no window): wait (up to 10 s) for the terminal to come
        -- to the front, then give its first window a moment. A Ghostty window opens into
        -- herdr (Helm config `command`) showing whichever session herdr had focused, and Rex
        -- restores its own sessions, so Cmd+T makes a new session first and the launch never
        -- types into a running one. Only kitty opens on a fresh shell to type into.
        hs.application.launchOrFocusByBundleID(TERM)
        local function coldLaunch()
            if TERM == TERMINALS.kitty then typeLaunch(); return end
            if not termFront(TERM) then return end
            hs.eventtap.keyStroke({"cmd"}, "t", 0)
            hs.timer.doAfter(0.8, typeLaunch)
        end
        local tries = 0
        local function waitForTerm()
            local app = hs.application.frontmostApplication()
            if app and app:bundleID() == TERM then hs.timer.doAfter(1.2, coldLaunch); return end
            tries = tries + 1
            if tries >= 40 then termFront(TERM); return end
            hs.timer.doAfter(0.25, waitForTerm)
        end
        waitForTerm()
        return
    end
    term:activate()
    hs.timer.doAfter(0.3, function()
        if not termFront(TERM) then return end
        hs.eventtap.keyStroke({"cmd"}, "t", 0)
        hs.timer.doAfter(0.8, typeLaunch)
    end)
end
hs.hotkey.bind({"shift", "cmd"}, "K", function() LifeosNewSession(false) end)
hs.hotkey.bind({"ctrl", "cmd"}, "K", function() LifeosNewSession(true) end)
hs.hotkey.bind({}, "f18", function() LifeosNewSession(true) end)

-- Mute or unmute the DA's voice, for recordings and calls. Same switch as the Pulse menu
-- bar row. Shift matters: bare Cmd+M is system-wide minimize.
function LifeosToggleVoice()
    hs.http.asyncPost(M.pulse .. "/voice/mute", '{"source":"hammerspoon"}',
        { ["Content-Type"] = "application/json" },
        function(status, body)
            if status == 200 then
                local ok, obj = pcall(hs.json.decode, body)
                if ok and obj and obj.muted ~= nil then
                    hs.alert.show(obj.muted and "🔇 DA voice muted" or "🔊 DA voice on", 1.5)
                    return
                end
            end
            hs.alert.show("Voice toggle failed. Is Pulse running?", 3)
        end)
end
hs.hotkey.bind({"shift", "cmd"}, "M", LifeosToggleVoice)

-- Voice mode: types /voice + Enter into the focused Claude Code session. Live only while
-- a Helm terminal is frontmost, so Shift+Cmd+V keeps its normal meaning in every other app.
LifeosVoiceModeHotkey = hs.hotkey.new({"shift", "cmd"}, "V", function()
    local front = hs.application.frontmostApplication()
    typeText("/voice", front and front:bundleID())
    hs.timer.doAfter(0.05, function() hs.eventtap.keyStroke({}, "return", 0) end)
end)
local function syncVoiceMode()
    local app = hs.application.frontmostApplication()
    if isHelm(app) then LifeosVoiceModeHotkey:enable() else LifeosVoiceModeHotkey:disable() end
end
-- Ghostty links: a plain click opens a web link in a herdr terminal, Cmd+click opens any link
-- (ghostty_links.lua, linked beside this file by install.sh).
pcall(require, "ghostty_links")

-- Ghostty keys the same as kitty (helm_keys.lua, linked beside this file by install.sh).
pcall(require, "helm_keys")

local function syncFront() syncVoiceMode() end
LifeosVoiceModeWatcher = hs.application.watcher.new(function(_, event)
    if event == hs.application.watcher.activated then syncFront() end
end)
LifeosVoiceModeWatcher:start()
syncFront()
-- A dropped activation event would leave the hotkey stuck on the wrong app until the next
-- switch, so a slow watchdog re-syncs it.
LifeosVoiceModeWatchdog = hs.timer.new(3, syncFront)
LifeosVoiceModeWatchdog:start()

return M

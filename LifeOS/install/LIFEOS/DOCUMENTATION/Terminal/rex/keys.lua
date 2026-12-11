-- Helm chords for Rex: the same chord set Helm used on Ghostty with herdr, mapped onto Rex.
-- A herdr workspace is a Rex session, a herdr tab is a Rex tab, a herdr pane is a Rex pane.
-- Keys not listed keep Rex's defaults (Cmd+D split, Cmd+Shift+P palette, Cmd+. activity, ...).
-- Your own chords go in ~/.config/LIFEOS/USER/CUSTOMIZATIONS/HELM/rex.local.lua, read last.

-- Sessions. Each Claude session is a tab, one sidebar row with its status icon on it, inside one
-- Rex session per machine (the group). Rex draws a header for every Rex session, so one Rex
-- session per Claude session would put a second line above every row. Cmd+T opens a tab in the
-- group in front; Cmd+N starts another group. Cmd+Shift+W closes the tab in front and asks
-- first, because session.close there would close every tab in the group at once.
rex.bind("cmd+t", "client.tab.new")
rex.bind("cmd+n", "session.new")
rex.bind("cmd+shift+w", "client.tab.close")
-- Ctrl+H goes up the sidebar, Ctrl+L down, one row at a time, across groups and hosts in the
-- order the sidebar lists them; Ctrl+B [ and Ctrl+B ] jump between groups. They bind straight to
-- app actions: a server-side Lua step in between drops the move on a remotely connected Mac
-- ("no host lists it", build 1853).
rex.bind("ctrl+h", "client.tab.previous")
rex.bind("ctrl+l", "client.tab.next")
rex.bind("ctrl+b>[", "session.previous")
rex.bind("ctrl+b>]", "session.next")
rex.bind("ctrl+b>shift+w", "session.rename")
-- Cmd+K opens the command palette; the session switcher stays on Ctrl+B G.
rex.bind("cmd+k", "client.palette.toggle")
rex.bind("ctrl+b>g", "session.switch")

-- Tabs

-- Cmd+W closes without asking. The app's client.tab.close shows a confirmation card with no
-- setting to turn it off (build 1853), so this closes through the server, which never asks.
-- A focused float closes just its layer; a tiled pane closes its whole tab.
rex.action{
  name = "close_tab_now",
  title = "Close Tab Without Confirming",
  run = function(ctx)
    local view, err = rex.session.view{}
    if err ~= nil then error(err, 0) end
    for _, w in ipairs(view.windows or {}) do
      for _, layer in ipairs(w.layers or {}) do
        for _, b in ipairs(layer.blocks or {}) do
          if b.block_id == ctx.block_id then
            local _, cerr
            if layer.kind ~= "tiled" then
              _, cerr = rex.session.close_layer{ layer_id = layer.layer_id }
            else
              _, cerr = rex.session.close_window{ window_id = w.window_id }
            end
            if cerr ~= nil then error(cerr, 0) end
            return
          end
        end
      end
    end
    local _, cerr = rex.session.close_window{}
    if cerr ~= nil then error(cerr, 0) end
  end,
}
rex.bind("cmd+w", "close_tab_now")
rex.bind("cmd+shift+[", "client.tab.previous")
rex.bind("cmd+shift+]", "client.tab.next")
rex.bind("ctrl+k", "client.tab.previous")
rex.bind("ctrl+shift+h", "client.tab.move.backward")
rex.bind("ctrl+shift+l", "client.tab.move.forward")

-- Panes
rex.bind("cmd+shift+l", "pane.split.right")
rex.bind("cmd+shift+j", "pane.split.down")
rex.bind("cmd+h", "pane.focus.left")
rex.bind("cmd+j", "pane.focus.down")
rex.bind("cmd+l", "pane.focus.right")
rex.bind("ctrl+b>k", "pane.focus.up")
rex.bind("ctrl+cmd+h", "pane.resize", { direction = "left" })
rex.bind("ctrl+cmd+j", "pane.resize", { direction = "down" })
rex.bind("ctrl+cmd+k", "pane.resize", { direction = "up" }) -- Helm's Hammerspoon hotkeys take this chord system-wide for a new session when they are installed
rex.bind("ctrl+cmd+l", "pane.resize", { direction = "right" })

-- Sidebar and config
rex.bind("ctrl+b>b", "client.sidebar.toggle")

-- One sidebar view: Rex's plain sidebar, one row per Claude session in the order opened, the
-- status icon in front of its name. Nothing here sorts, filters or restores that view. Cmd+. is
-- unbound because Rex's default there turns on its Activity filter, a second view; the eye button
-- at the top of the sidebar still does it on purpose. Cmd+, stays Rex's Settings.
rex.unbind("cmd+.")
rex.bind("cmd+shift+r", "client.config.reload")

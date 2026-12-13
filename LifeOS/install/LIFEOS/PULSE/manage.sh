#!/bin/bash
# LifeOS Pulse — Process Management
# Usage: manage.sh {start|stop|restart|status|install|uninstall}

# Public issue #2492, @sabo961: this script lives at <config root>/LIFEOS/PULSE, so the root comes from where it
# sits, not from a hard-coded ~/.claude. A ~/.claude install resolves to exactly "$HOME/.claude", as before.
PULSE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_ROOT="$(dirname "$(dirname "$PULSE_DIR")")"
if [ -d "$HOME/.claude" ] && [ "$(cd "$CONFIG_ROOT" && pwd -P)" = "$(cd "$HOME/.claude" && pwd -P)" ]; then
  CONFIG_ROOT="$HOME/.claude"
  PULSE_DIR="$CONFIG_ROOT/LIFEOS/PULSE"
fi
PLIST_NAME="com.lifeos.pulse"
PLIST_SRC="$PULSE_DIR/$PLIST_NAME.plist"
PLIST_DST="$HOME/Library/LaunchAgents/$PLIST_NAME.plist"
PID_FILE="$PULSE_DIR/state/pulse.pid"
STATE_FILE="$PULSE_DIR/state/state.json"

# Resolve bun's actual location for the launchd job. The public plist
# template ships with `__BUN_PATH__` so the job works for both brew users
# (/opt/homebrew/bin/bun) and curl-installer users (~/.bun/bin/bun).
#
# Order matters. `command -v bun` can resolve to a temporary helper shim
# inside `/private/tmp/bun-node-*/bun` when this script runs inside `bun
# install` (the child shell has its own PATH). That path is ephemeral and
# the launchd job would fail on next boot. Prefer the canonical install
# locations and fall back to `command -v bun` only if neither exists.
if [ -x "$HOME/.bun/bin/bun" ]; then
  BUN_PATH="$HOME/.bun/bin/bun"
elif [ -x "/opt/homebrew/bin/bun" ]; then
  BUN_PATH="/opt/homebrew/bin/bun"
elif [ -x "/usr/local/bin/bun" ]; then
  BUN_PATH="/usr/local/bin/bun"
else
  BUN_PATH="$(command -v bun || echo "$HOME/.bun/bin/bun")"
fi

# OS detection — Linux uses systemd --user, macOS uses launchctl.
OS=$(uname -s)
SERVICE_SRC="$PULSE_DIR/$PLIST_NAME.service"
SYSTEMD_SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_DST="$SYSTEMD_SERVICE_DIR/$PLIST_NAME.service"

require_template() {
  if [ ! -f "$1" ] || [ ! -r "$1" ]; then
    printf 'ERROR: template missing at %s\n' "$1" >&2
    exit 1
  fi
}

# ISC-2.2: Pulse counts as started only when /healthz answers 200, which it does only when the dashboard can
# actually be served (ISC-2.1). A read-only GET: the old probe POSTed an empty /notify, which spoke a line.
PULSE_HEALTH_URL="http://127.0.0.1:${PULSE_PORT:-31337}/healthz"
wait_healthy() {
  local body
  for _ in $(seq 1 "${PULSE_HEALTH_TRIES:-60}"); do
    sleep 0.5
    if curl -sf --max-time 2 -o /dev/null "$PULSE_HEALTH_URL" 2>/dev/null; then return 0; fi
  done
  body=$(curl -s --max-time 2 "$PULSE_HEALTH_URL" 2>/dev/null | head -c 600)
  if [ -n "$body" ]; then printf '  /healthz answered: %s\n' "$body" >&2; else printf '  nothing answered at %s\n' "$PULSE_HEALTH_URL" >&2; fi
  printf '  Check: tail -50 %s/logs/pulse-stderr.log\n' "$PULSE_DIR" >&2
  return 1
}

sed_replacement() {
  local value
  value=$(printf '%s_' "$1" | sed 's/[\\&|]/\\&/g')
  value=${value%_}
  printf '%s' "${value//$'\n'/$'\\\n'}"
}

plist_replacement() {
  sed_replacement "$(printf '%s' "$1" | sed -e 's/\&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g')"
}

render_plist() {
  local root home bun
  local env_sed=()
  root=$(plist_replacement "$CONFIG_ROOT")
  home=$(plist_replacement "$HOME")
  bun=$(plist_replacement "$BUN_PATH")
  if [ "$CONFIG_ROOT" != "$HOME/.claude" ]; then
    env_sed=(-e "s|<key>HOME</key>|<key>CLAUDE_CONFIG_DIR</key><string>$root</string><key>HOME</key>|")
  fi
  sed ${env_sed[@]+"${env_sed[@]}"} -e "s|__HOME__/\.claude|$root|g" -e "s|__HOME__|$home|g" -e "s|__BUN_PATH__|$bun|g"
}

unit_literal() {
  local value=${1//%/%%}
  value=${value//$'\n'/\\n}
  printf '%s' "${value//$'\r'/\\r}"
}

unit_word() {
  local value=$1
  case "$value" in
    *[[:space:]\"\'\\]*)
      value=${value//\\/\\\\}
      value=${value//\"/\\\"}
      printf '"%s"' "$value"
      ;;
    *) printf '%s' "$value" ;;
  esac
}

render_service() {
  local root home bun home_env path_env root_env
  local env_sed=()
  root=$(sed_replacement "$(unit_literal "$CONFIG_ROOT")")
  home=$(sed_replacement "$(unit_literal "$HOME")")
  bun=$(unit_literal "$BUN_PATH")
  bun=$(sed_replacement "$(unit_word "${bun//\$/\$\$}")")
  home_env=$(sed_replacement "$(unit_word "HOME=$(unit_literal "$HOME")")")
  path_env=$(sed_replacement "$(unit_word "PATH=$(unit_literal "$HOME")/.bun/bin:/usr/local/bin:/usr/bin:/bin:/run/current-system/sw/bin")")
  if [ "$CONFIG_ROOT" != "$HOME/.claude" ]; then
    root_env=$(sed_replacement "$(unit_word "CLAUDE_CONFIG_DIR=$(unit_literal "$CONFIG_ROOT")")")
    env_sed=(-e "/^Environment=\"\\{0,1\\}HOME=/s|^|Environment=$root_env\\
|")
  fi
  sed -e "s|^Environment=HOME=__HOME__\$|Environment=$home_env|" \
      -e "s|^Environment=PATH=__HOME__/\.bun/bin:/usr/local/bin:/usr/bin:/bin:/run/current-system/sw/bin\$|Environment=$path_env|" \
      ${env_sed[@]+"${env_sed[@]}"} -e "s|__HOME__/\.claude|$root|g" -e "s|__HOME__|$home|g" -e "s|__BUN_PATH__|$bun|g"
}

case "$1" in
  start)
    if [ "$OS" = "Linux" ]; then
      if ! systemctl --user start "$PLIST_NAME"; then
        echo "ERROR: systemctl --user start $PLIST_NAME failed — Pulse was not started." >&2
        exit 1
      fi
    else
      if [ ! -f "$PLIST_DST" ]; then
        require_template "$PLIST_SRC"
        mkdir -p "$(dirname "$PLIST_DST")"
        # Substitute __HOME__ + __BUN_PATH__ placeholders (public template);
        # no-op on plists that already have literal paths.
        render_plist < "$PLIST_SRC" > "$PLIST_DST" || exit 1
      fi
      launchctl load "$PLIST_DST" 2>/dev/null
      # If launchd still has the agent registered, load can succeed without starting it.
      # Check registration and state directly because the port can stay closed during a healthy startup.
      sleep 1
      if ! launchctl print "gui/$(id -u)/$PLIST_NAME" 2>/dev/null | grep -q "state = running"; then
        launchctl kickstart -k "gui/$(id -u)/$PLIST_NAME" 2>/dev/null
      fi
    fi
    if ! wait_healthy; then
      echo "ERROR: LifeOS Pulse did not come up healthy within 30s." >&2
      exit 1
    fi
    echo "LifeOS Pulse started"
    ;;

  stop)
    if [ "$OS" = "Linux" ]; then
      systemctl --user stop "$PLIST_NAME" 2>/dev/null
    else
      launchctl unload "$PLIST_DST" 2>/dev/null
    fi
    if [ -f "$PID_FILE" ]; then
      PID=$(cat "$PID_FILE")
      kill "$PID" 2>/dev/null
      echo "LifeOS Pulse stopped (PID $PID)"
    else
      echo "LifeOS Pulse stopped"
    fi
    ;;

  restart)
    # Use the resolved script path, not bare "$0" — when invoked as `bash manage.sh
    # restart` (no leading path) "$0" is just `manage.sh` and the self-reinvoke fails
    # with "command not found".
    bash "$PULSE_DIR/manage.sh" stop
    sleep 2
    bash "$PULSE_DIR/manage.sh" start
    ;;

  status)
    if [ "$OS" = "Linux" ]; then
      systemctl --user status "$PLIST_NAME"
    else
      if [ -f "$PID_FILE" ]; then
        PID=$(cat "$PID_FILE")
        if ps -p "$PID" > /dev/null 2>&1; then
          UPTIME=$(ps -p "$PID" -o etime= | xargs)
          echo "LifeOS Pulse: RUNNING (PID $PID, uptime $UPTIME)"
        else
          echo "LifeOS Pulse: DEAD (stale PID $PID)"
        fi
      else
        echo "LifeOS Pulse: NOT RUNNING (no PID file)"
      fi
    fi

    if [ -f "$STATE_FILE" ]; then
      echo ""
      echo "Last job runs:"
      bun -e '
        const state = JSON.parse(require("fs").readFileSync(process.argv[1], "utf-8"));
        for (const [name, info] of Object.entries(state.jobs)) {
          const ago = Math.round((Date.now() - info.lastRun) / 60000);
          const status = info.consecutiveFailures > 0 ? " [FAILING x" + info.consecutiveFailures + "]" : "";
          console.log("  " + name + ": " + ago + " min ago (" + info.lastResult + ")" + status);
        }
      ' "$STATE_FILE" 2>/dev/null
    fi
    ;;

  install)
    mkdir -p "$PULSE_DIR/state" "$PULSE_DIR/logs"

    if [ "$OS" = "Linux" ]; then
      require_template "$SERVICE_SRC"
      mkdir -p "$SYSTEMD_SERVICE_DIR"
      # Kill any prior pulse before installing fresh — prevents the stale-PID
      # / unbound-port half-dead state where a previous service-managed pulse
      # is alive with open fds but never bound :31337.
      systemctl --user stop "$PLIST_NAME" 2>/dev/null || true
      pkill -9 -f "bun.*pulse.ts" 2>/dev/null || true
      sleep 1
      # Substitute __HOME__ + __BUN_PATH__ placeholders (public template);
      # no-op on service files that already have literal paths.
      render_service < "$SERVICE_SRC" > "$SERVICE_DST" || exit 1
      # Ensure user services survive logout/reboot (no-op if already enabled)
      loginctl enable-linger "$USER" 2>/dev/null || true
      systemctl --user daemon-reload
      systemctl --user enable "$PLIST_NAME"
      systemctl --user start "$PLIST_NAME"
    else
      require_template "$PLIST_SRC"
      # Cleanup any prior pulse before installing fresh — prevents the stale-PID
      # / unbound-port half-dead state where a previous launchd-managed pulse is
      # alive with open fds but never bound :31337.
      if [ -f "$PLIST_DST" ]; then
        launchctl unload "$PLIST_DST" 2>/dev/null || true
      fi
      pkill -9 -f "bun.*pulse.ts" 2>/dev/null || true
      sleep 1

      # Substitute __HOME__ + __BUN_PATH__ placeholders (public template);
      # no-op on plists that already have literal paths.
      mkdir -p "$(dirname "$PLIST_DST")"
      render_plist < "$PLIST_SRC" > "$PLIST_DST" || exit 1
      # A failed load must not fall through to the port poll below: it reported
      # "did not bind" and pointed at a stderr log that never existed
      # (public issue #2256, @coygeek). Legacy `launchctl load` exits 0 on failure
      # (verified: a missing plist prints "Load failed: 5" and returns 0), so the
      # output is checked as well as the status.
      LOAD_RC=0
      LOAD_ERR=$(launchctl load "$PLIST_DST" 2>&1) || LOAD_RC=$?
      if [ "$LOAD_RC" -ne 0 ] || printf '%s' "$LOAD_ERR" | grep -q "Load failed"; then
        echo "ERROR: launchctl load failed for $PLIST_DST — Pulse was not started." >&2
        [ -n "$LOAD_ERR" ] && echo "  $LOAD_ERR" >&2
        exit 1
      fi
    fi

    # Verify Pulse is up AND its dashboard can be served (ISC-2.2). Fail loud if not.
    if wait_healthy; then
      echo "LifeOS Pulse installed and verified healthy at $PULSE_HEALTH_URL (bun: $BUN_PATH)"
      exit 0
    fi
    echo "ERROR: LifeOS Pulse installed but did not come up healthy within 30s." >&2
    exit 1
    ;;

  uninstall)
    if [ "$OS" = "Linux" ]; then
      systemctl --user disable --now "$PLIST_NAME" 2>/dev/null
      rm -f "$SERVICE_DST"
    else
      launchctl unload "$PLIST_DST" 2>/dev/null
      rm -f "$PLIST_DST"
    fi
    echo "LifeOS Pulse uninstalled"
    ;;

  *)
    echo "Usage: $0 {start|stop|restart|status|install|uninstall}"
    exit 1
    ;;
esac

#!/usr/bin/env bash
# manage-deriver.sh — install / control the proactive deriver loop launchd agent.
#
# The deriver runs nightly via LearningPatternSynthesis.ts --hypothesize,
# scanning recent Errata (replacement since 2026-09-20) and WORK/*/ISA.md for emergent patterns
# and emitting up to 3 hypothesis notes per run to
# MEMORY/WISDOM/FRAMES/_hypotheses/. The Pulse /hypotheses tab renders them
# for review (graduate / reject / age out at 30d).
#
# This script mirrors manage.sh's __HOME__/__BUN_PATH__ substitution pattern.
# It is intentionally separate from manage.sh: the deriver is a sibling
# launchd agent, not part of the Pulse runtime.

set -euo pipefail

# Public issue #2492, @sabo961: the root comes from where this script sits (<config root>/LIFEOS/PULSE), not a
# hard-coded ~/.claude. A ~/.claude install resolves to exactly "$HOME/.claude", as before.
PULSE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_ROOT="$(dirname "$(dirname "$PULSE_DIR")")"
if [ -d "$HOME/.claude" ] && [ "$(cd "$CONFIG_ROOT" && pwd -P)" = "$(cd "$HOME/.claude" && pwd -P)" ]; then
  CONFIG_ROOT="$HOME/.claude"
  PULSE_DIR="$CONFIG_ROOT/LIFEOS/PULSE"
fi
# Another root also hands the job CLAUDE_CONFIG_DIR so the deriver resolves this install; ~/.claude adds nothing.
ROOT_ENV=()
if [ "$CONFIG_ROOT" != "$HOME/.claude" ]; then
  ROOT_ENV=("CLAUDE_CONFIG_DIR=$CONFIG_ROOT")
fi
PLIST_NAME="com.lifeos.deriver"
PLIST_SRC="$PULSE_DIR/$PLIST_NAME.plist"
PLIST_DST="$HOME/Library/LaunchAgents/$PLIST_NAME.plist"
OBSERVABILITY_DIR="$CONFIG_ROOT/LIFEOS/MEMORY/OBSERVABILITY"

if [ -x "$HOME/.bun/bin/bun" ]; then
  BUN_PATH="$HOME/.bun/bin/bun"
elif [ -x "/opt/homebrew/bin/bun" ]; then
  BUN_PATH="/opt/homebrew/bin/bun"
elif [ -x "/usr/local/bin/bun" ]; then
  BUN_PATH="/usr/local/bin/bun"
else
  BUN_PATH="$(command -v bun || echo "$HOME/.bun/bin/bun")"
fi

plist_replacement() {
  local value
  value=$(printf '%s_' "$1" | sed -e 's/\&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/[\\&|]/\\&/g')
  value=${value%_}
  printf '%s' "${value//$'\n'/$'\\\n'}"
}

OS=$(uname -s)

# Off macOS the same nightly job is a systemd --user timer, written by InstallDeriverSystemd.ts (daily 03:00).
# Before this, install/uninstall/status printed "macOS only. Skipping" and exited 0, so a Linux install never
# scheduled the deriver. run-now and the usage error are handled below.
# public PR #2815, @Heretic-tripto
if [ "$OS" != "Darwin" ]; then
  INSTALLER="$CONFIG_ROOT/LIFEOS/TOOLS/InstallDeriverSystemd.ts"
  case "${1:-}" in
    install) exec env ${ROOT_ENV[@]+"${ROOT_ENV[@]}"} "$BUN_PATH" "$INSTALLER" ;;
    uninstall|status) exec env ${ROOT_ENV[@]+"${ROOT_ENV[@]}"} "$BUN_PATH" "$INSTALLER" "--$1" ;;
  esac
fi

case "${1:-}" in
  install)
    if [ ! -f "$PLIST_SRC" ] || [ ! -r "$PLIST_SRC" ]; then
      echo "ERROR: plist template missing at $PLIST_SRC" >&2
      exit 1
    fi
    mkdir -p "$OBSERVABILITY_DIR"
    if [ -f "$PLIST_DST" ]; then
      launchctl unload "$PLIST_DST" 2>/dev/null || true
    fi
    mkdir -p "$(dirname "$PLIST_DST")"
    root=$(plist_replacement "$CONFIG_ROOT")
    home=$(plist_replacement "$HOME")
    bun=$(plist_replacement "$BUN_PATH")
    env_sed=()
    if [ "$CONFIG_ROOT" != "$HOME/.claude" ]; then
      env_sed=(-e "s|<key>HOME</key>|<key>CLAUDE_CONFIG_DIR</key><string>$root</string><key>HOME</key>|")
    fi
    sed ${env_sed[@]+"${env_sed[@]}"} -e "s|__HOME__/\.claude|$root|g" -e "s|__HOME__|$home|g" -e "s|__BUN_PATH__|$bun|g" < "$PLIST_SRC" > "$PLIST_DST"
    launchctl load "$PLIST_DST"
    echo "LifeOS deriver installed (bun: $BUN_PATH, schedule: daily 03:00)"
    ;;

  uninstall)
    if [ -f "$PLIST_DST" ]; then
      launchctl unload "$PLIST_DST" 2>/dev/null || true
      rm -f "$PLIST_DST"
    fi
    echo "LifeOS deriver uninstalled"
    ;;

  status)
    if launchctl list | grep -q "$PLIST_NAME"; then
      echo "LifeOS deriver: REGISTERED"
      launchctl list | grep "$PLIST_NAME"
    else
      echo "LifeOS deriver: NOT REGISTERED"
    fi
    ;;

  run-now)
    # One-shot manual invocation for testing / first-run priming.
    exec env ${ROOT_ENV[@]+"${ROOT_ENV[@]}"} "$BUN_PATH" run "$CONFIG_ROOT/LIFEOS/TOOLS/LearningPatternSynthesis.ts" --hypothesize
    ;;

  *)
    echo "Usage: $0 {install|uninstall|status|run-now}"
    exit 1
    ;;
esac

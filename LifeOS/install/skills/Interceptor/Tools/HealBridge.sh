#!/usr/bin/env bash
# HealBridge.sh — make sure exactly one Interceptor bridge runs, and that it is the
# one launchd manages. Used by macOS computer-use (macos_*) paths and before every
# update (Intents/Update.md step 3); browser screenshots do NOT need the bridge.
#
# Two failures it repairs:
#
#   1. Loaded but dead. launchctl can show the agent loaded while the process is
#      dead. Probe the actual process via `interceptor status` (the bridge: block),
#      not `launchctl list`, then kickstart the agent once.
#
#   2. Stray copy. A bridge started outside launchd (by LaunchServices or by hand)
#      takes the instance lock, so launchd's own copy exits 1 on every respawn and
#      loops every ThrottleInterval (5s). The stray also cannot get the admin
#      prompt Sparkle needs to open the installer. Stop the stray by PID (never pkill) and let launchd's copy take the lock.
#
# The agent runs /Applications/interceptor-bridge.app/Contents/MacOS/interceptor-bridge
# under /Library/LaunchAgents/com.interceptor.bridge.plist (signed package install).
#
# Exit codes: 0 one launchd-managed bridge running (already, or after repair);
# 1 repair attempted but the bridge is still not healthy; 2 unsupported OS /
# interceptor missing.
# Test seam: HEALBRIDGE_WAIT_TRIES (default 20) bounds each wait loop.

set -euo pipefail

if [ "$(uname -s)" != "Darwin" ]; then
    echo "HealBridge.sh: bridge is macOS-only ($(uname -s) unsupported)" >&2
    exit 2
fi

if ! command -v interceptor >/dev/null 2>&1; then
    echo "HealBridge.sh: interceptor not found on PATH" >&2
    exit 2
fi

LABEL="com.interceptor.bridge"
UID_NUM="$(id -u)"
TRIES="${HEALBRIDGE_WAIT_TRIES:-20}"

# pid of the bridge the CLI talks to (the `bridge:` block of `interceptor status`), or empty.
status_pid() {
    interceptor status 2>&1 \
        | awk '/^bridge:/{inblk=1; next} inblk && /^[^ \t]/{exit} inblk && /pid:/{print $2; exit}'
}

# pid launchd holds for the agent, or empty when it is not running (exited, spawn scheduled).
launchd_pid() {
    launchctl print "gui/$UID_NUM/$LABEL" 2>/dev/null \
        | awk '/^\tpid = /{print $3; exit}'
}

healthy() {
    local s l
    s="$(status_pid)"; l="$(launchd_pid)"
    [ -n "$s" ] && [ "$s" = "$l" ]
}

wait_healthy() {
    local n=0
    while [ "$n" -lt "$TRIES" ]; do
        healthy && return 0
        n=$((n + 1))
        sleep 0.5
    done
    return 1
}

if healthy; then
    echo "[HealBridge] bridge running under launchd (pid $(status_pid))" >&2
    exit 0
fi

stray="$(status_pid)"
if [ -n "$stray" ] && [ "$stray" != "$(launchd_pid)" ]; then
    # Only ever stop a process that is the bridge binary itself.
    comm="$(ps -o comm= -p "$stray" 2>/dev/null || true)"
    case "$comm" in
        *interceptor-bridge*)
            echo "[HealBridge] stray bridge pid $stray runs outside launchd; stopping it so launchd's copy takes over" >&2
            kill "$stray" 2>/dev/null || true
            ;;
        *)
            echo "[HealBridge] FAIL: status names bridge pid $stray, but that process is '${comm:-gone}', not the bridge; not touching it" >&2
            exit 1
            ;;
    esac
    if wait_healthy; then
        echo "[HealBridge] bridge running under launchd (pid $(status_pid))" >&2
        exit 0
    fi
fi

if ! healthy; then
    echo "[HealBridge] bridge not running under launchd; kickstart -k gui/$UID_NUM/$LABEL" >&2
    launchctl kickstart -k "gui/$UID_NUM/$LABEL" 2>/dev/null || true
    if wait_healthy; then
        echo "[HealBridge] bridge running after kickstart (pid $(status_pid))" >&2
        exit 0
    fi
fi

cat >&2 <<EOF
[HealBridge] FAIL: no healthy launchd-managed bridge after repair.
  status pid:  $(status_pid || true)
  launchd pid: $(launchd_pid || true)

REMEDIATION (References/UpdateRecovery.md § Bridge troubleshooting):
  - launchctl print "gui/$UID_NUM/$LABEL" | grep -E 'state|program|pid|last exit'
  - tail "\$TMPDIR/interceptor-bridge.log" for why each respawn exits
  - A restart loop with a crash on launch: re-run the Full package to restore
    the signed bundle at /Applications/interceptor-bridge.app.
EOF
exit 1

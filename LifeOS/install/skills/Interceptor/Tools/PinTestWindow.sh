#!/usr/bin/env bash
# PinTestWindow.sh — snap the Interceptor test-profile window back to its home bounds.
#
# WHY: LaunchTestProfile.sh opens the test profile with --new-window and no position, so
# Chrome drops each new window wherever the last-active window was, and nothing ever put it
# back. Test window placement helps distinguish it from working profiles. This script
# makes the placement idempotent: every time the test context is confirmed READY, any normal
# window of that context that is not at its home bounds is moved there.
#
# SAFETY: only windows of the PINNED context (INTERCEPTOR_TEST_CONTEXT_ID) are listed or
# moved, via the extension's own window API (`interceptor window list|resize --context`).
# The operator's working profiles are never enumerated, and no osascript is involved.
# Unset bounds = no-op (the public skill ships generic; bounds are per-machine).
#
# Config (preferences.env):
#   INTERCEPTOR_TEST_WINDOW_BOUNDS="left,top,width,height"
#     Screen coordinates as chrome.windows reports them: origin at the primary display's
#     top-left, y down, displays left of the primary are negative x. Read the current value
#     from `interceptor window list --context "$INTERCEPTOR_TEST_CONTEXT_ID"` once the window
#     is where you want it, and paste it here. Chrome clamps `top` under the menu bar, so
#     record the clamped value (e.g. 30, not 0) or the script will re-issue a no-op move.
#
# Usage:  bash Tools/PinTestWindow.sh          # exit 0 always unless bounds are malformed
#   Test seams: INTERCEPTOR_PIN_PREFS (prefs file), PATH (a fake `interceptor`).

set -uo pipefail

PREFS="${INTERCEPTOR_PIN_PREFS:-${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env}"
# shellcheck disable=SC1090
[ -f "$PREFS" ] && . "$PREFS"

BOUNDS="${INTERCEPTOR_TEST_WINDOW_BOUNDS:-}"
CTX="${INTERCEPTOR_TEST_CONTEXT_ID:-}"

log() { echo "[PinTestWindow] $*" >&2; }

# A Viewport.ts run measures widths against the test window's size while it holds this lock; moving or
# resizing the window under the run would break them. Hands off unless the holder is the caller itself (Viewport sets
# INTERCEPTOR_PIN_LOCK_OWNER to its pid before its own preflight).
VP_LOCK="${INTERCEPTOR_PIN_VIEWPORT_LOCK:-${HOME}/.local/share/interceptor/viewport-locks/test-window.lock}"
if [ -f "$VP_LOCK" ]; then
    HOLDER="$(cat "$VP_LOCK" 2>/dev/null || true)"
    if [[ "$HOLDER" =~ ^[0-9]+$ ]] && [ "$HOLDER" != "${INTERCEPTOR_PIN_LOCK_OWNER:-}" ] && kill -0 "$HOLDER" 2>/dev/null; then
        log "Viewport run $HOLDER is using the test window; not moving it"
        exit 0
    fi
fi

# ONE WINDOW. The test profile is one
# window. When it has more (a launch, a `window new`, a sign-in, an agent run), every managed tab
# of the extra windows moves into one keeper window and Chrome closes each emptied window itself;
# new `tab new` tabs then land in the keeper too (verified 2026-11-04). Interceptor refuses to move
# a tab it did not open, so the keeper is the window holding the operator's own (unmanaged) tabs,
# else the one with the most managed tabs. A second window with operator tabs in it is reported,
# never touched. Tabs keep their ids, pages and sign-ins; nothing is closed. A second window covering the first also stops the covered one from
# laying out, which broke Viewport.ts widths (2026-11-04). Runs before the bounds check so it works
# with bounds unset; skipped for --ax, which runs before the context connects. Opt out for a single
# call with INTERCEPTOR_PIN_NO_MERGE=1.
if [ -n "$CTX" ] && [ "${1:-}" != "--ax" ] && [ -z "${INTERCEPTOR_PIN_NO_MERGE:-}" ] && command -v interceptor >/dev/null 2>&1; then
    CTX="$CTX" bun -e '
const ctx = process.env.CTX!;
const ic = (a: string[]) => {
  const p = Bun.spawnSync(["interceptor", ...a, "--context", ctx, "--json"], { stdout: "pipe", stderr: "pipe" });
  const o = p.stdout.toString();
  try { return JSON.parse(o.slice(o.indexOf("{"))); } catch { return null; }
};
const wins: any[] = (ic(["window", "list"])?.data ?? []).filter((w: any) => Number.isInteger(w?.id) && (w.type ?? "normal") === "normal");
if (wins.length > 1) {
  const tabs: any[] = ic(["tabs"])?.data ?? [];
  if (tabs.length) {
    const managed = (id: number) => tabs.filter((t) => t.windowId === id && t.managed).length;
    const own = (id: number) => tabs.filter((t) => t.windowId === id && !t.managed).length;
    const keep = [...wins].sort((a, b) => own(b.id) - own(a.id) || managed(b.id) - managed(a.id))[0];
    for (const w of wins) {
      if (w.id === keep.id) continue;
      const ids = tabs.filter((t) => t.windowId === w.id && t.managed).map((t) => t.id);
      let moved = 0;
      for (const id of ids) if (ic(["raw", JSON.stringify({ type: "tab_move", tabId: id, windowId: keep.id, index: -1 })])?.success === true) moved++;
      const left = own(w.id);
      console.log(`window ${w.id}: moved ${moved} of ${ids.length} managed tab(s) into ${keep.id}` +
        (left ? `; ${left} operator tab(s) stay, so this window remains (Interceptor never moves those)` : ", so the test profile is one window"));
    }
  }
}' 2>&1 | while IFS= read -r line; do [ -n "$line" ] && log "$line"; done
fi

[ -n "$BOUNDS" ] || exit 0

IFS=, read -r L T W H <<EOF
$BOUNDS
EOF
for v in "$L" "$T" "$W" "$H"; do
    if ! [[ "$v" =~ ^-?[0-9]+$ ]]; then
        log "malformed INTERCEPTOR_TEST_WINDOW_BOUNDS=\"$BOUNDS\" (want left,top,width,height)"; exit 2
    fi
done
command -v interceptor >/dev/null 2>&1 || exit 0

# --ax: right after a launch, before the extension connects. The context-scoped window API
# below cannot see the new window yet, so it would sit beside the operator's last active
# window (their main display) until READY. Chrome titles every window
# "<page> - <Browser> - <Profile display name>", so the window whose title ENDS with the test
# profile's suffix is the test window; that whole-suffix match is the same identity
# EnsureTestProfile.sh trusts, and no other window is touched. Moved through the bridge's AX
# verbs (never osascript). Polls until one window is home or INTERCEPTOR_PIN_AX_WAIT_S passes.
if [ "${1:-}" = "--ax" ]; then
    BROWSER="${INTERCEPTOR_TEST_BROWSER:-Google Chrome}"
    PROFILE_NAME="${INTERCEPTOR_TEST_CHROME_PROFILE_NAME:-}"
    [ -n "$PROFILE_NAME" ] || { log "INTERCEPTOR_TEST_CHROME_PROFILE_NAME unset — no AX placement (never guess a window)."; exit 0; }
    SUFFIX=" - ${BROWSER} - ${PROFILE_NAME}"
    WAIT_S="${INTERCEPTOR_PIN_AX_WAIT_S:-8}"
    ax_rows() {
        interceptor macos windows --app "$BROWSER" 2>/dev/null | SUFFIX="$SUFFIX" bun -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  // The CLI may prefix a "[<reqid>] → macos_windows" line; the payload is the array that starts a line.
  const i = s.search(/^\[(?:\s|\{|\])/m); if (i < 0) return;
  let wins; try { wins = JSON.parse(s.slice(i)); } catch { return; }
  for (const w of wins) if (w && typeof w.title === "string" && w.title.endsWith(process.env.SUFFIX) && w.ref && w.frame)
    console.log(w.ref, w.frame.x, w.frame.y, w.frame.width, w.frame.height);
});' 2>/dev/null
    }
    end=$(( $(date +%s) + WAIT_S ))
    while [ "$(date +%s)" -le "$end" ]; do
        ROWS="$(ax_rows)"
        if [ -n "$ROWS" ]; then
            placed=0
            while read -r ref x y w h; do
                [ -n "${ref:-}" ] || continue
                if [ "$x" = "$L" ] && [ "$y" = "$T" ] && [ "$w" = "$W" ] && [ "$h" = "$H" ]; then placed=1; continue; fi
                # Move first so the resize happens on the home display, then refresh refs for the resize.
                interceptor macos move "$ref" --x "$L" --y "$T" --app "$BROWSER" >/dev/null 2>&1 \
                    && ax_rows >/dev/null \
                    && interceptor macos resize "$ref" --width "$W" --height "$H" --app "$BROWSER" >/dev/null 2>&1 \
                    && { log "AX: test window moved from ${x},${y} ${w}x${h} to ${L},${T} ${W}x${H}"; placed=1; } \
                    || log "AX: move of $ref failed — the READY pin will retry"
            done <<EOF
$ROWS
EOF
            [ "$placed" -eq 1 ] && exit 0
        fi
        sleep 0.2
    done
    exit 0
fi

[ -n "$CTX" ] || { log "INTERCEPTOR_TEST_CONTEXT_ID unset — not pinning (never move an unpinned window)."; exit 0; }

# One line per normal window: "<id> <left> <top> <width> <height>".
LIST="$(interceptor window list --context "$CTX" 2>/dev/null)" || exit 0
ROWS="$(printf '%s' "$LIST" | bun -e '
let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
  // The CLI prefixes a "[<reqid>] → window_list" line; the payload is the array that starts a line.
  const m = /^\[(?:\s|\{|\])/m.exec(s); if (!m) return;
  const i = m.index;
  let wins; try { wins = JSON.parse(s.slice(i)); } catch { return; }
  for (const w of wins) if (w && w.type === "normal" && w.state !== "minimized" && Number.isInteger(w.id))
    console.log(w.id, w.left, w.top, w.width, w.height);
});' 2>/dev/null)" || exit 0

moved=0
while read -r id left top width height; do
    [ -n "${id:-}" ] || continue
    if [ "$left" = "$L" ] && [ "$top" = "$T" ] && [ "$width" = "$W" ] && [ "$height" = "$H" ]; then
        continue
    fi
    if interceptor window resize "$id" --left "$L" --top "$T" --width "$W" --height "$H" --context "$CTX" >/dev/null 2>&1; then
        log "window $id moved from ${left},${top} ${width}x${height} to ${L},${T} ${W}x${H}"
        moved=$((moved + 1))
    else
        log "window $id: resize failed — leaving it where it is"
    fi
done <<EOF
$ROWS
EOF
exit 0

#!/usr/bin/env bash
# PreflightIsolation.sh — hard gate before any browser command lands in Chrome.
#
# Guarantees, enforced in code, that an interceptor browser verb cannot route to
# the operator's Default Chrome window or any working/monitoring profile:
#
#   1. Binary present + version >= MIN_VERSION. Older builds silently ignore
#      --context, so the daemon falls back to whatever Chrome it can find. Hard fail.
#
#   2. Pinned test context is connected — exact whole-field match on the UUID
#      (or friendly name) from preferences.env. A substring/header collision can't
#      false-pass. Hard fail if absent.
#
#   3. Target-deny: the resolved target is NOT Default and NOT in the
#      INTERCEPTOR_WORKING_PROFILE_IDS deny-list, and its name does not match a
#      Default/working pattern. This is the new guarantee — "connected" was the
#      old check; "target is provably not a working profile" is the contract now.
#
#   4. Extension version (advisory): the pinned context reports the version of the
#      extension Chrome actually loaded; a difference from the CLI warns, never fails.
#
# There is NO fallback path. A missing/stale pinned context is a hard stop with
# remediation, never an auto-route to Default. The old "fall back to the first
# available / Default context" behavior is DELETED and must never be re-derived.
#
# Every browser intent's first step. Source from an intent:
#
#   if ! bash ~/.claude/skills/Interceptor/Tools/PreflightIsolation.sh; then
#     exit 1   # surface to operator; do NOT fall back
#   fi
#
# Exit codes: 0 cleared; 2 binary missing; 3 version-parse fail; 4 version too low;
# 5 no contexts connected; 6 pinned context not connected (UUID rot); 7 target is a Default/working profile
# (deny); 8 test-context unset in preferences. (9, "no pinned Extension", retired
# 2026-11-03 with the pinned copy.)

set -euo pipefail

# Source per-machine USER customizations if present (Chrome profile dir name,
# pinned context ID, working-profile deny-list). Lives outside the public skill
# body so the skill stays generic.
USER_PREFS="${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env"
if [ -f "$USER_PREFS" ]; then
    # shellcheck disable=SC1090
    . "$USER_PREFS"
fi

MIN_VERSION="0.23.16"

# The pinned test context. No friendly default — an unset value is a hard stop,
# never a fall-through to a default name that might resolve to the wrong profile.
REQUIRED_CONTEXT="${INTERCEPTOR_TEST_CONTEXT_ID:-}"

if [ -z "$REQUIRED_CONTEXT" ]; then
    cat >&2 <<EOF
[PreflightIsolation] FAIL: INTERCEPTOR_TEST_CONTEXT_ID is not set.

REMEDIATION:
  Set INTERCEPTOR_TEST_CONTEXT_ID in
    ~/.claude/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env
  to the pinned Interceptor test context (a raw UUID, or the friendly name
  "interceptor-test" set once in the extension popup — same storage key, same
  durability; the name can simply be re-typed after a Remove + Load Unpacked
  wipes it — public issue #2010, @dsather). There is
  no default — running without an explicit pinned context could route a tab to
  the operator's working profile.
EOF
    exit 8
fi

# Comma-separated Default/working-profile context IDs to hard-deny. Machine-specific,
# kept in preferences.env. "Default" is always denied regardless of this list.
WORKING_PROFILE_IDS="${INTERCEPTOR_WORKING_PROFILE_IDS:-}"

# --- 1. Binary present + version >= MIN_VERSION ---

if ! command -v interceptor >/dev/null 2>&1; then
    cat >&2 <<EOF
[PreflightIsolation] FAIL: interceptor not found on PATH.

REMEDIATION:
  Build and install per Intents/Update.md, then verify with:
    interceptor --version
EOF
    exit 2
fi

raw_version="$(interceptor --version 2>&1 | head -1)"
# Expected shape: "interceptor 0.16.9 (sha, date)"
current_version="$(printf '%s\n' "$raw_version" | awk '{print $2}')"

if [ -z "$current_version" ]; then
    cat >&2 <<EOF
[PreflightIsolation] FAIL: could not parse interceptor version.
  raw output: $raw_version

REMEDIATION:
  Run \`interceptor --version\` manually and confirm output shape
  matches "interceptor X.Y.Z (sha, date)". If not, rebuild per Intents/Update.md.
EOF
    exit 3
fi

# Compare semver-style (major.minor.patch) by sorting.
lowest="$(printf '%s\n%s\n' "$current_version" "$MIN_VERSION" | sort -V | head -1)"
if [ "$lowest" != "$MIN_VERSION" ] && [ "$current_version" != "$MIN_VERSION" ]; then
    cat >&2 <<EOF
[PreflightIsolation] FAIL: interceptor $current_version is below required $MIN_VERSION.

WHY THIS MATTERS:
  Builds before $MIN_VERSION silently ignore the --context flag. The daemon
  then falls back to whatever Chrome connection it can find — which is
  usually the operator's Default profile. A tab opens in the wrong window.

REMEDIATION:
  Upgrade via Intents/Update.md, then:
    interceptor --version          # confirm >= $MIN_VERSION
EOF
    exit 4
fi

# --- 2. Pinned test context is connected (exact whole-field match) ---

# `interceptor contexts` exits 0 even when no contexts are connected, emitting
# "no browser contexts connected" to stdout. Capture and inspect.
contexts_output="$(interceptor contexts 2>&1 || true)"

if printf '%s\n' "$contexts_output" | grep -qi "no browser contexts connected"; then
    cat >&2 <<EOF
[PreflightIsolation] FAIL: no browser contexts connected.

WHY THIS MATTERS:
  The Interceptor extension is not currently loaded in any Chrome profile, or
  the daemon was restarted after Chrome (so the extension hasn't re-handshaked).
  Without a connection, browser commands fail or hang.

REMEDIATION (operator action — no auto-launch):
  1. Open the dedicated Interceptor test profile window.
  2. In that profile, open chrome://extensions/. If the Interceptor card is
     missing, add it from the Chrome Web Store:
       https://chromewebstore.google.com/detail/interceptor/gomcpnagjjlhehnkoobkjgnkbleiooed
     If it is there but off or erroring, turn it on or click its reload arrow.
  3. Click the Interceptor toolbar icon, set Context ID to the friendly name
     "interceptor-test", Save. Name and UUID share one storage key — both
     survive Reload, both are wiped by removing and re-adding the extension, after which the
     name is simply re-typed (public issue #2010, @dsather).
  4. Set INTERCEPTOR_TEST_CONTEXT_ID in preferences.env to match, then re-run.
EOF
    exit 5
fi

# Whole-field exact match: strip the "[id] → contexts" header line, trim each row,
# and require an exact equality against REQUIRED_CONTEXT. A substring match (old
# behavior) could false-pass on a header or a partial-UUID collision.
if ! printf '%s\n' "$contexts_output" \
    | grep -v '→ contexts' \
    | awk -v want="$REQUIRED_CONTEXT" '
        { gsub(/^[ \t]+|[ \t]+$/, "", $0) }
        $0 == want { found = 1 }
        END { exit(found ? 0 : 1) }
    '; then
    cat >&2 <<EOF
[PreflightIsolation] FAIL: required context "$REQUIRED_CONTEXT" is not connected.

CURRENT CONTEXTS:
$(printf '%s\n' "$contexts_output" | sed 's/^/  /')

WHY THIS MATTERS:
  The whole point of the pinned test context is to give browser commands a known
  target that is NEVER the operator's working window. Without it connected, a
  command could land in the wrong profile or fail ambiguously. There is no
  fallback — this is a hard stop.

LIKELY CAUSE: UUID rotation. When Chrome's Interceptor extension reloads
(manifest version bump, "Load Unpacked" again, fresh profile), the auto-assigned
UUID changes and preferences.env still holds the OLD one. The live context in
CURRENT CONTEXTS above is the NEW one.

REMEDIATION (UUID rot — most common):
  1. Compare the UUID(s) above against INTERCEPTOR_TEST_CONTEXT_ID in
       ~/.claude/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env
  2. If the live UUID is the same test profile under a new value, copy it into
     preferences.env and re-run this preflight.

RE-PIN BY HAND (there is no auto-rebind — public issue #2010, @dsather):
  Set the friendly name "interceptor-test" in the extension popup and pin that
  string in preferences.env. A name and a UUID share one storage key and are
  wiped together by Remove + Load Unpacked; the name's advantage is that you
  can re-type it, whereas a minted UUID cannot be restored.
EOF
    exit 6
fi

# --- 3. Target-deny: pinned target must NOT be Default or a working profile ---

# Defense in depth. REQUIRED_CONTEXT is what every command will target; refuse if
# it is, or resolves to, a Default/working profile. "Default" is always denied.
deny_hit=""
if printf '%s\n' "$REQUIRED_CONTEXT" | grep -qiE '(^|[^a-z])default([^a-z]|$)'; then
    deny_hit="name matches Default"
fi
if [ -z "$deny_hit" ] && [ -n "$WORKING_PROFILE_IDS" ]; then
    # Comma is the documented separator, but a whitespace-separated value must not
    # fail open here (it arrives as one token), and a single entry that itself
    # contains spaces must still match whole. Test the whole value and both splits:
    # a superset of the comma-only parse, so this can only add a refusal.
    # public issue #1802, @catchingknives
    # [[:space:]]: BSD sed reads a backslash-t inside brackets as two literal chars, so a
    # trailing "t" was trimmed off an id and the deny-list failed open.
    # GHSA-89c2-rpfv-mhc4, @Steffen025
    _deny_raw="$(printf '%s' "$WORKING_PROFILE_IDS" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [ "$_deny_raw" = "$REQUIRED_CONTEXT" ] && deny_hit="matches working-profile deny-list entry ($_deny_raw)"
    for _sep in ',' $', \t'; do
        [ -n "$deny_hit" ] && break
        IFS="$_sep" read -ra _deny_ids <<< "$_deny_raw"
        for _id in "${_deny_ids[@]:-}"; do
            # POSIX class, BSD-sed safe (GHSA-89c2-rpfv-mhc4, @Steffen025)
            _id="$(printf '%s' "$_id" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
            [ -z "$_id" ] && continue
            if [ "$_id" = "$REQUIRED_CONTEXT" ]; then
                deny_hit="matches working-profile deny-list entry ($_id)"
                break
            fi
        done
    done
fi

if [ -n "$deny_hit" ]; then
    cat >&2 <<EOF
[PreflightIsolation] FAIL: pinned target "$REQUIRED_CONTEXT" is a denied profile ($deny_hit).

WHY THIS MATTERS:
  The pinned test context must never be the operator's Default or any
  working/monitoring profile. This is the isolation contract — a denied target
  is a hard stop, never a "proceed anyway."

REMEDIATION:
  Repin INTERCEPTOR_TEST_CONTEXT_ID in preferences.env to the dedicated
  Interceptor test context, and confirm INTERCEPTOR_WORKING_PROFILE_IDS lists
  every Default/working-profile context ID to keep them denied.
EOF
    exit 7
fi

# --- 4. Extension version, read from the live connection ---

# The extension is whatever copy Chrome has loaded: normally the Chrome Web Store
# install (it updates itself), or an unpacked build on a development machine. Either
# way the connected context reports its own version, so the check reads that instead
# of a folder on disk (the old pinned Extension/ copy and Pin.sh retired 2026-11-03).
# `contexts --verbose` row: "<id>  extension  <version>  <store|unpacked>  <ext id>  <transport>".
ctx_row="$(interceptor contexts --verbose 2>/dev/null \
    | awk -v want="$REQUIRED_CONTEXT" '{ gsub(/^[ \t]+/, "", $0) } $1 == want { print; exit }' || true)"
ext_version="$(printf '%s\n' "$ctx_row" | awk '{ for (i = 2; i <= NF; i++) if ($i ~ /^[0-9]+\.[0-9]+(\.[0-9]+)?$/) { print $i; exit } }')"
ext_source="$(printf '%s\n' "$ctx_row" | awk '{ for (i = 2; i <= NF; i++) if ($i == "store" || $i == "unpacked" || $i == "development" || $i == "policy") { print $i; exit } }')"

if [ -z "$ext_version" ]; then
    printf '[PreflightIsolation] WARN: context "%s" did not report an extension version; skipping the version check.\n' \
        "$REQUIRED_CONTEXT" >&2
elif [ "$ext_version" != "$current_version" ]; then
    # Advisory only. The CLI and extension update independently, so a version gap is not proof of breakage;
    # it is named so a failure that follows can be traced to it.
    if [ "$(printf "%s\n%s\n" "$ext_version" "$current_version" | sort -V | head -1)" = "$current_version" ]; then
        _fix="update the CLI (Update intent)"
    else
        _fix="the Web Store copy updates itself; to force it, chrome://extensions -> Developer mode -> Update"
    fi
    printf "[PreflightIsolation] WARN: extension %s (%s) differs from interceptor %s; proceeding. Fix: %s.\n" \
        "$ext_version" "${ext_source:-unknown source}" "$current_version" "$_fix" >&2
fi

# Chrome can pin every saved tab group, and closing its tabs leaves the group behind.
# Disable auto-pinning to keep managed session and viewport groups off the bar.
# The test profile's Preferences must carry "auto_pin_new_tab_groups":false. Chrome rewrites
# that file while the profile is open, so this gate can only report; the fix is to close the
# test profile's windows, set the key, and relaunch. Advisory: never fails the gate.
# INTERCEPTOR_PREFLIGHT_CHROME_PREFS overrides the path (test seam).
_chrome_prefs="${INTERCEPTOR_PREFLIGHT_CHROME_PREFS:-}"
if [ -z "$_chrome_prefs" ] && [ -n "${INTERCEPTOR_TEST_CHROME_PROFILE:-}" ]; then
    _chrome_prefs="${HOME}/Library/Application Support/Google/Chrome/${INTERCEPTOR_TEST_CHROME_PROFILE}/Preferences"
fi
if [ -n "$_chrome_prefs" ] && [ -f "$_chrome_prefs" ] && \
   ! grep -q '"auto_pin_new_tab_groups":[[:space:]]*false' "$_chrome_prefs"; then
    printf '[PreflightIsolation] WARN: test profile pins every new tab group to the bar ' >&2
    printf '(auto_pin_new_tab_groups is not false in %s); dead interceptor groups will pile up. ' "$_chrome_prefs" >&2
    printf 'Close the test windows, set it to false, relaunch.\n' >&2
fi

# --- All checks passed ---
# Placement: the verified test context is about to be driven, so snap its window back to
# INTERCEPTOR_TEST_WINDOW_BOUNDS if it drifted (Tools/PinTestWindow.sh; no-op when unset).
# Advisory — a pin failure never fails the gate. Runs here, not only in EnsureTestProfile.sh,
# because most intents call this gate directly. INTERCEPTOR_PREFLIGHT_NO_PIN=1 skips it.
if [ -z "${INTERCEPTOR_PREFLIGHT_NO_PIN:-}" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/PinTestWindow.sh" ]; then
    INTERCEPTOR_PIN_PREFS="$USER_PREFS" bash "$(dirname "${BASH_SOURCE[0]}")/PinTestWindow.sh" || true
fi
printf '[PreflightIsolation] OK — interceptor %s, pinned context "%s" connected and not denied.\n' \
    "$current_version" "$REQUIRED_CONTEXT"
exit 0

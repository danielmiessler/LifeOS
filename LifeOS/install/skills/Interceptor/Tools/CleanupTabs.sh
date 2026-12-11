#!/usr/bin/env bash
# CleanupTabs.sh — post-run tab hygiene for the pinned Interceptor test context.
#
# Closes leftover tabs that Interceptor opened in the TEST profile so the
# operator never looks over at a window with 50 stale tabs. Safety mirrors
# Tools/Capture.sh:
#   - Operates ONLY on INTERCEPTOR_TEST_CONTEXT_ID from preferences.env.
#     Never falls back to Default, never touches INTERCEPTOR_WORKING_PROFILE_IDS.
#   - Every command carries --context explicitly.
#   - Closes ONLY Interceptor-managed tabs (the extension's tab_list `managed`
#     flag: the Interceptor group or a named/session group). The operator's own
#     ungrouped tabs are never candidates. Reads `interceptor tabs --json`; if
#     that output is missing or unparseable it closes nothing.
#     public issue #2264, @MatiasBarboza
#   - Always keeps the active tab (also keeps the window alive) and pinned tabs.
#
# Usage:
#   CleanupTabs.sh                       Close managed non-active, non-pinned tabs in the test context
#   CleanupTabs.sh --group <label>       Only managed tabs in the named group (your `open --group` label)
#   CleanupTabs.sh --dry-run             Show what would close, close nothing
#   CleanupTabs.sh --keep-url <substr>   Also keep tabs whose URL contains <substr> (repeatable)
#   CleanupTabs.sh --threshold <n>       Only clean when managed tab count exceeds <n> (default 1 = always clean)
#
# Exit codes: 0 cleaned or nothing to do (incl. context not connected — post-run
# hygiene must never fail the run); 2 usage; 7 pinned target is a working/Default
# profile; 8 test context unset.

set -euo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Preferences live in USER customizations, same as every sibling tool (Capture.sh,
# PreflightIsolation.sh, EnsureTestProfile.sh, LaunchTestProfile.sh). Reading the
# skill-local copy first meant this script could see a different pinned context
# than the gate that authorizes it — and on a stock install, where the skill ships
# only preferences.env.example, no context at all (exit 8 on every run).
# public issue #1802, @catchingknives
PREFS="${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/LIFEOS/USER/CUSTOMIZATIONS/SKILLS/Interceptor/preferences.env"
[[ -f "$PREFS" ]] || PREFS="$SKILL_DIR/preferences.env"

DRY_RUN=0
THRESHOLD=1
GROUP=""
KEEP_URLS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --group) GROUP="${2:?--group needs a label}"; shift 2 ;;
    --keep-url) KEEP_URLS+=("${2:?--keep-url needs a value}"); shift 2 ;;
    --threshold) THRESHOLD="${2:?--threshold needs a number}"; shift 2 ;;
    -h|--help) sed -n '2,26p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "CleanupTabs.sh: unknown arg '$1'" >&2; exit 2 ;;
  esac
done

# --- 1. resolve pinned test context (never Default) ---
[[ -f "$PREFS" ]] && source "$PREFS"
CTX="${INTERCEPTOR_TEST_CONTEXT_ID:-}"
if [[ -z "$CTX" ]]; then
  echo "CleanupTabs.sh: INTERCEPTOR_TEST_CONTEXT_ID unset in $PREFS — refusing (no default-to-Default)." >&2
  exit 8
fi
# The deny-list is documented comma-separated (preferences.env.example) and parsed
# that way by PreflightIsolation.sh and Capture.sh, but was split here on whitespace
# only: the documented value arrived as a single token, never matched, and this
# guard — the only one on this path, since CleanupTabs does not call the preflight —
# failed open. Test the whole value and both splits, a superset of either earlier
# parse, so this can only ever add a refusal. The Default name check mirrors the
# siblings and the exit-7 contract in this script's own header.
# public issue #1802, @catchingknives
deny_hit=""
if printf '%s\n' "$CTX" | grep -qiE '(^|[^a-z])default([^a-z]|$)'; then
  deny_hit="name matches Default"
fi
deny_raw="$(printf '%s' "${INTERCEPTOR_WORKING_PROFILE_IDS:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
if [[ -z "$deny_hit" && -n "$deny_raw" ]]; then
  [[ "$deny_raw" == "$CTX" ]] && deny_hit="matches deny-list entry ($deny_raw)"
  for sep in ',' $', \t'; do
    [[ -n "$deny_hit" ]] && break
    IFS="$sep" read -ra deny_ids <<< "$deny_raw"
    for deny in "${deny_ids[@]:-}"; do
      deny="$(printf '%s' "$deny" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
      [[ -z "$deny" ]] && continue
      if [[ "$CTX" == "$deny" ]]; then
        deny_hit="matches deny-list entry ($deny)"
        break
      fi
    done
  done
fi
if [[ -n "$deny_hit" ]]; then
  echo "CleanupTabs.sh: pinned context $CTX is a denied Default/working profile ($deny_hit) — refusing." >&2
  exit 7
fi

# --- 2. confirm the pinned context is live; if not, nothing to clean ---
contexts_now="$(interceptor contexts 2>&1 || true)"
if ! printf '%s\n' "$contexts_now" | grep -v '→ contexts' | grep -qxF "$CTX"; then
  echo "CleanupTabs.sh: test context not connected — nothing to clean."
  exit 0
fi

# --- 3. list tabs in the test context only, as JSON ---
# Candidates are Interceptor-managed tabs only (managed === true), narrowed to
# --group <label> when given. Anything else in the window belongs to the operator.
# The reader accepts a bare array or {data:[...]} and tolerates the CLI's
# "[id] → tab_list" trace lines. Unparseable or empty output closes nothing.
# public issue #2264, @MatiasBarboza
tabs_json="$(interceptor tabs --context "$CTX" --json 2>/dev/null || true)"
set +e
tabs_rows="$(printf '%s' "$tabs_json" | CT_GROUP="$GROUP" bun -e '
const raw = await Bun.stdin.text();
const text = raw.split("\n").filter((l) => !/^\[[0-9a-f]+\] →/.test(l)).join("\n");
let parsed: unknown;
try { parsed = JSON.parse(text); } catch { process.exit(3); }
const list = Array.isArray(parsed) ? parsed : (parsed as { data?: unknown })?.data;
if (!Array.isArray(list)) process.exit(3);
const group = process.env.CT_GROUP ?? "";
for (const t of list as Record<string, unknown>[]) {
  if (!t || t.managed !== true) continue;
  if (group && t.group !== group) continue;
  const id = Number(t.id);
  if (!Number.isInteger(id) || id < 0) continue;
  const url = String(t.url ?? "").replace(/[\t\r\n]/g, " ");
  console.log([id, t.active === true ? 1 : 0, t.pinned === true ? 1 : 0, url].join("\t"));
}
' 2>/dev/null)"
parse_rc=$?
set -e
if [[ "$parse_rc" -ne 0 ]]; then
  echo "CleanupTabs.sh: could not read tab list as JSON — closing nothing."
  exit 0
fi
total=0
[[ -n "$tabs_rows" ]] && total="$(printf '%s\n' "$tabs_rows" | grep -c . || true)"
if [[ "$total" -le "$THRESHOLD" ]]; then
  echo "CleanupTabs.sh: $total managed tab(s) open (threshold $THRESHOLD) — nothing to clean."
  exit 0
fi

# --- 4. decide keep/close: keep active tab, pinned tabs and any --keep-url match ---
closed=0 kept=0
while IFS=$'\t' read -r tab_id active pinned url; do
  [[ "$tab_id" =~ ^[0-9]+$ ]] || continue

  keep=$active
  [[ "$pinned" == "1" ]] && keep=1
  for pat in "${KEEP_URLS[@]:-}"; do
    [[ -n "$pat" && "$url" == *"$pat"* ]] && keep=1
  done

  if [[ "$keep" -eq 1 ]]; then
    kept=$((kept + 1))
    continue
  fi

  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "would close: $tab_id  $url"
    closed=$((closed + 1))
  else
    if interceptor tab close "$tab_id" --context "$CTX" >/dev/null 2>&1; then
      closed=$((closed + 1))
    else
      echo "CleanupTabs.sh: failed to close tab $tab_id ($url) — skipping." >&2
    fi
  fi
done <<< "$tabs_rows"

verb="closed"; [[ "$DRY_RUN" -eq 1 ]] && verb="would close"
echo "CleanupTabs.sh: $verb $closed tab(s), kept $kept (context $CTX)."
exit 0

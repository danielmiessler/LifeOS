#!/bin/zsh
# One Pulse build at a time across sessions and agents: sync the source to a fleet Mac, build there, copy out/ back.
# Falls back to a local, niced build only when the ship cannot be reached. Prints the last lines of the build.
# ship-outside.txt lists the files outside Observability/ the build imports; a build that fails on a missing
# import means that list needs the file added. A line ending in / is a whole folder (the sample bodies: a new one
# needs no line of its own, after two were added without theirs and the build broke on 2026-12-11).
set -u
OBS=${0:A:h:h}
ROOT=${OBS:h:h:h}
LIST=$OBS/scripts/ship-outside.txt
STATE=$HOME/.local/state/lifeos/pulse
mkdir -p "$STATE"
LOCK=$STATE/ship-build.lock
# The build Mac and its work folder come from USER config (one line: "<ssh host> <folder under ~>"); none means a local build.
CONF=$ROOT/LIFEOS/USER/CONFIG/pulse-ship.txt
SHIP=""; CR=""
[ -f "$CONF" ] && read -r SHIP CR < "$CONF"
SHIP=${PULSE_SHIP:-$SHIP}
CR=${CR:-pulse-build}
until mkdir "$LOCK" 2>/dev/null; do sleep 5; done
trap 'rmdir "$LOCK" 2>/dev/null' EXIT INT TERM
if [ -n "$SHIP" ] && ssh -o ConnectTimeout=6 -o BatchMode=yes $SHIP true 2>/dev/null; then
  nice -n 15 rsync -a --delete --exclude /.next --exclude /out --exclude /node_modules "$OBS/" "$SHIP:$CR/LIFEOS/PULSE/Observability/" || exit 3
  (cd "$ROOT" && nice -n 15 rsync -a -r --files-from="$LIST" ./ "$SHIP:$CR/") || exit 3
  ssh -o BatchMode=yes $SHIP "cd ~/$CR/LIFEOS/PULSE/Observability && export PATH=/opt/homebrew/bin:\$HOME/.bun/bin:\$PATH && bun run build 2>&1 | tail -25" > "$LOCK.out" 2>&1
  cat "$LOCK.out"
  grep -q "prerendered as static content" "$LOCK.out" || { echo "BUILD FAILED on $SHIP"; exit 1; }
  nice -n 15 rsync -a --delete-after "$SHIP:$CR/LIFEOS/PULSE/Observability/out/" "$OBS/out/" || exit 3
  echo "BUILT on $SHIP and copied into out/"
else
  (cd "$OBS" && nice -n 15 bun run build 2>&1 | tail -25) > "$LOCK.out" 2>&1
  cat "$LOCK.out"
  grep -q "prerendered as static content" "$LOCK.out" || { echo "BUILD FAILED locally"; exit 1; }
  echo "BUILT locally (ship unreachable)"
fi

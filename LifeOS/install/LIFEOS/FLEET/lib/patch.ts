/**
 * Daily updates for every Fleet machine (ISA F8, ISC-33..36). One shell script runs on each machine over the same key-only
 * SSH the check uses and prints `FLEET_*` lines; this file parses them and writes one Replay row per machine.
 *
 * What gets updated, per machine, with the access the Fleet login already has (Fleet never adds a credential):
 *   - macOS: Homebrew (`brew update` then `brew upgrade`, as the login, which is how brew must run), then every macOS
 *     update that needs no restart (`sudo -n softwareupdate --install <label>`) where sudo is passwordless.
 *   - Linux: `apt-get upgrade` where sudo is passwordless; otherwise the count waiting and whether the OS's own
 *     unattended-upgrades is on.
 * Nothing here ever restarts a machine (ISC-36): a FileVault Mac that reboots sits at the unlock screen until the
 * principal types the password. Updates that need a restart are reported as pending instead.
 */
import { type InstallOutcome, shortfalls } from "./install";
import { loadRoster, runOn, sshTransport } from "./roster";
import type { Sink } from "./sink";
import type { Machine, Transport } from "./types";

export type PatchManager = "brew" | "macos" | "apt" | "harness" | "install";
export type PatchStatus = "ok" | "fail" | "blocked" | "none";
export interface PatchStep { manager: PatchManager; status: PatchStatus; count: number; detail?: string }
export interface PatchResult {
  name: string;
  reachable: boolean;
  error?: string;
  sudo: boolean;
  steps: PatchStep[];
  /** Updates that wait on a restart Fleet will not do (macOS restart items, Linux reboot-required). */
  restartPending: number;
  /** Linux only: whether the OS installs its own security updates (unattended-upgrades). */
  autoUpdates: boolean | null;
  /** The official install run after the updates (ISC-232), when one ran. */
  install?: InstallOutcome;
}

/**
 * The official install's share of a patch as one step (ISC-232): fail when a piece failed; blocked, with the count, when
 * an auto piece is still short without a failure (waiting on a prereq, say); ok, with the count brought current, when every
 * auto piece is current. Named prereq steps (a sign-in, a root step with no passwordless sudo) ride in the detail and
 * never fail the step: the machine is blocked on a person, not behind.
 */
export function installStep(out: InstallOutcome): PatchStep {
  const installed = out.pieces.filter((p) => p.outcome === "installed").length;
  const detail = [...shortfalls(out), ...(out.error ? [out.error] : [])].join("; ");
  if (!out.reachable || (out.error && !out.pieces.length)) return { manager: "install", status: "fail", count: 0, detail: out.error ?? "unreachable" };
  if (out.pieces.some((p) => p.outcome === "failed") || out.error) return { manager: "install", status: "fail", count: installed, ...(detail ? { detail } : {}) };
  if (!out.complete) return { manager: "install", status: "blocked", count: out.pieces.filter((p) => p.tier === "auto" && p.status !== "ok").length, ...(detail ? { detail } : {}) };
  return { manager: "install", status: "ok", count: installed, ...(detail ? { detail } : {}) };
}

/** The script each machine runs. POSIX sh; temp files come from mktemp and are removed on exit, so nothing stays behind. */
export const PATCH_SCRIPT = String.raw`
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.bun/bin" NONINTERACTIVE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 HOMEBREW_NO_ENV_HINTS=1 DEBIAN_FRONTEND=noninteractive
T=$(mktemp -d 2>/dev/null || mktemp -d -t fleetpatch) || exit 3
trap 'rm -rf "$T"' EXIT
trap 'rm -rf "$T"; exit 129' HUP INT TERM
if sudo -n true >/dev/null 2>&1; then S=1; echo "FLEET_SUDO yes"; else S=0; echo "FLEET_SUDO no"; fi
# A command under the macOS step's one time limit (ISC-1132): a stuck softwareupdate once held every nightly patch of a
# Mac open for good, so nothing after it ever ran. Past the limit it and its children are stopped, as root where the
# login can, and 124 comes back. The end is read from a file, since a login cannot signal-test a root process.
under() { for k in $(pgrep -P "$1"); do echo "$k"; under "$k"; done; }
stop() { if [ "$S" = 1 ]; then sudo -n kill "$1" $(under "$w"); else kill "$1" $(under "$w"); fi >/dev/null 2>&1; }
bounded() {
  [ "$(date +%s)" -lt "$E" ] || return 124
  rm -f "$T/rc"
  ( "$@"; echo $? >"$T/rc" ) &
  w=$!
  while [ ! -s "$T/rc" ] && [ "$(date +%s)" -lt "$E" ]; do sleep 1; done
  if [ -s "$T/rc" ]; then return "$(cat "$T/rc")"; fi
  stop -TERM; i=0
  while [ ! -s "$T/rc" ] && [ "$i" -lt 10 ]; do sleep 1; i=$((i+1)); done
  [ -s "$T/rc" ] || stop -KILL
  return 124
}
case "$(uname -s)" in
Darwin)
  if command -v brew >/dev/null 2>&1; then
    if brew update >"$T/bu" 2>&1; then
      n=$(brew outdated --quiet 2>/dev/null | wc -l | tr -d ' ')
      if brew upgrade >"$T/bg" 2>&1; then echo "FLEET_PKG brew ok $n"; else echo "FLEET_PKG brew fail $n brew upgrade failed"; fi
    else echo "FLEET_PKG brew fail 0 brew update failed"; fi
  else echo "FLEET_PKG brew none 0"; fi
  L="$FLEET_MACOS_LIMIT"; [ -n "$L" ] || L=900
  E=$(($(date +%s)+L))
  bounded softwareupdate --list </dev/null >"$T/sl" 2>&1; c=$?
  if [ "$c" = 124 ]; then echo "FLEET_PKG macos fail 0 softwareupdate --list timed out"
  elif [ "$c" != 0 ]; then echo "FLEET_PKG macos fail 0 softwareupdate --list failed"
  else
  # Any item with an Action (restart, shut down) waits for the principal; only action-free items install.
  awk '/^\* Label: /{ if (l != "") print (r ? "R" : "N") "\t" l; l = substr($0, 10); r = 0; next } /Action: [A-Za-z]/ && !/Action: none/{ r = 1 } END { if (l != "") print (r ? "R" : "N") "\t" l }' "$T/sl" >"$T/items"
  nr=$(grep -c '^R' "$T/items"); nn=$(grep -c '^N' "$T/items")
  echo "FLEET_RESTART $nr"
  if [ "$nn" = 0 ]; then echo "FLEET_PKG macos ok 0"
  elif [ "$S" = 1 ]; then
    grep '^N' "$T/items" | cut -f2- | while IFS= read -r label; do
      bounded sudo -n softwareupdate --install "$label" --agree-to-license </dev/null >"$T/si" 2>&1; c=$?
      if [ "$c" = 124 ]; then touch "$T/slow"; elif [ "$c" != 0 ]; then touch "$T/bad"; fi
    done
    if [ -f "$T/slow" ]; then echo "FLEET_PKG macos fail $nn softwareupdate --install timed out"
    elif [ -f "$T/bad" ]; then echo "FLEET_PKG macos fail $nn softwareupdate --install failed"; else echo "FLEET_PKG macos ok $nn"; fi
  else echo "FLEET_PKG macos blocked $nn no passwordless sudo for this login"; fi
  fi
  ;;
Linux)
  F="$FLEET_REBOOT_FLAG"; [ -n "$F" ] || F=/var/run/reboot-required
  if [ -f "$F" ]; then echo "FLEET_RESTART 1"; else echo "FLEET_RESTART 0"; fi
  if apt-config dump APT::Periodic::Unattended-Upgrade 2>/dev/null | grep -q '"1"'; then echo "FLEET_AUTO yes"; else echo "FLEET_AUTO no"; fi
  if ! command -v apt-get >/dev/null 2>&1; then echo "FLEET_PKG apt none 0"
  elif [ "$S" = 1 ]; then
    if sudo -n apt-get update -q >"$T/au" 2>&1; then
      n=$(apt list --upgradable 2>/dev/null | grep -c upgradable)
      # needrestart in list-only mode, so no service (ollama, docker) is bounced; wait out unattended-upgrades' lock.
      if sudo -n env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l NEEDRESTART_SUSPEND=1 apt-get -y -q -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade >"$T/ag" 2>&1; then echo "FLEET_PKG apt ok $n"; else echo "FLEET_PKG apt fail $n apt-get upgrade failed"; fi
    else echo "FLEET_PKG apt fail 0 apt-get update failed"; fi
  else
    n=$(apt list --upgradable 2>/dev/null | grep -c upgradable)
    echo "FLEET_PKG apt blocked $n no passwordless sudo for this login"
  fi
  ;;
*) echo "FLEET_PKG apt none 0" ;;
esac
# The harness CLIs installed in bun's global store here (ISC-110): each to the newest release a day old, whatever this
# machine's bunfig excludes. The version is picked here and named, never left to @latest: under an age gate bun also
# steps back past releases published close together, which once held codex two minor versions behind and would have
# moved a current machine back (ISC-1131). bun still holds the named version to the same 24 hours. It runs after the OS
# updates, so a stalled registry cannot hold them up. A harness counts as this machine's own only when the manifest lists it in a group bun installs (read by bun itself, so no other key
# and no stray folder counts) and its package is in the store. bun add also fills in anything those groups list, so a
# harness listed but missing fails the step rather than being installed (ISC-111). The store is bun's own: the
# directory BUN_INSTALL_GLOBAL_DIR names when this login sets one, else the default.
G="$BUN_INSTALL_GLOBAL_DIR"; [ -n "$G" ] || G="$HOME/.bun/install/global"
if command -v bun >/dev/null 2>&1 && [ -f "$G/package.json" ]; then
  R="$FLEET_REGISTRY"; [ -n "$R" ] || R=https://registry.npmjs.org
  # Prints pkg@version when a newer day-old stable release exists, nothing when this machine is current; fails unread.
  pick() { bun -e 'const [r,p,h]=process.argv.slice(1);const m=await (await fetch(r+"/"+p)).json();const l=m["dist-tags"].latest,o=Bun.semver.order,c=Date.now()-86400000;const v=Object.keys(m.versions).filter(x=>Date.parse(m.time[x])<=c&&o(x,l)<=0&&(l.includes("-")||!x.includes("-"))&&!m.versions[x].deprecated).sort(o).pop();if(!v)process.exit(1);if(!h||o(v,h)>0)console.log(p+"@"+v)' "$R" "$1" "$(hver "$1")" 2>/dev/null; }
  hver() { bun -e 'console.log(require(process.argv[1]).version||"")' "$G/node_modules/$1/package.json" 2>/dev/null; }
  if ! deps=$(bun -e 'const m=require(process.argv[1]);const d={...m.dependencies,...m.devDependencies,...m.optionalDependencies};for(const p of ["@anthropic-ai/claude-code","@openai/codex"])if(d[p])console.log(p)' "$G/package.json" 2>/dev/null); then
    echo "FLEET_PKG harness fail 0 bun's global manifest could not be read; nothing was updated"
  else
    set --
    miss=""; unread=""
    for p in @anthropic-ai/claude-code @openai/codex; do
      case "$deps" in *"$p"*)
        if [ -f "$G/node_modules/$p/package.json" ]; then
          if v=$(pick "$p"); then [ -z "$v" ] || set -- "$@" "$v"; else unread=1; fi
        else miss="$miss $p"; fi ;;
      esac
    done
    if [ -n "$miss" ]; then echo "FLEET_PKG harness fail 0 listed in bun's global manifest but not installed:$miss; nothing was updated"
    elif [ -n "$unread" ]; then echo "FLEET_PKG harness fail 0 no day-old release could be read from the registry; nothing was updated"
    elif [ "$#" = 0 ]; then [ -z "$deps" ] || echo "FLEET_PKG harness ok 0"
    else
      c0=$(hver @anthropic-ai/claude-code); x0=$(hver @openai/codex)
      if bun add -g --minimum-release-age=86400 --minimum-release-age-excludes=@fleet/none "$@" </dev/null >"$T/bh" 2>&1; then
        n=0
        if [ "$(hver @anthropic-ai/claude-code)" != "$c0" ]; then n=$((n+1)); fi
        if [ "$(hver @openai/codex)" != "$x0" ]; then n=$((n+1)); fi
        echo "FLEET_PKG harness ok $n"
      else echo "FLEET_PKG harness fail 0 bun add failed"; fi
    fi
  fi
fi
echo "FLEET_DONE"
`;

const MANAGERS = new Set<string>(["brew", "macos", "apt", "harness"]);
const STATUSES = new Set<string>(["ok", "fail", "blocked", "none"]);

/** Parses one machine's `FLEET_*` lines. Unknown lines are ignored. */
export function parsePatch(name: string, out: string): PatchResult {
  const r: PatchResult = { name, reachable: true, sudo: false, steps: [], restartPending: 0, autoUpdates: null };
  for (const raw of out.split("\n")) {
    const [tag, ...rest] = raw.trim().split(" ");
    if (tag === "FLEET_SUDO") r.sudo = rest[0] === "yes";
    else if (tag === "FLEET_RESTART") r.restartPending += Number(rest[0]) || 0;
    else if (tag === "FLEET_AUTO") r.autoUpdates = rest[0] === "yes";
    else if (tag === "FLEET_PKG" && MANAGERS.has(rest[0]!) && STATUSES.has(rest[1]!)) {
      const detail = rest.slice(3).join(" ").trim();
      r.steps.push({ manager: rest[0] as PatchManager, status: rest[1] as PatchStatus, count: Number(rest[2]) || 0, ...(detail ? { detail } : {}) });
    }
  }
  return r;
}

export async function patchMachine(m: Pick<Machine, "name" | "ssh">, transport: Transport = sshTransport, timeoutMs = 30 * 60_000): Promise<PatchResult> {
  const res = await runOn(transport, m, PATCH_SCRIPT, timeoutMs).catch((e) => ({ code: 255, out: "", err: String(e) }));
  if (!res.out.includes("FLEET_")) {
    const why = res.err.trim().split("\n").at(-1)?.slice(0, 200) || `exit ${res.code}`;
    return { name: m.name, reachable: res.code !== 255, error: res.code === 255 ? why : `the update script printed no result (${why})`, sudo: false, steps: [], restartPending: 0, autoUpdates: null };
  }
  const r = parsePatch(m.name, res.out);
  // No FLEET_DONE means the run was cut off (timeout, dropped link): the steps it did report are kept, but the row is a failure.
  if (!r.steps.length || !/^FLEET_DONE$/m.test(res.out)) r.error = `the update script stopped before it finished (exit ${res.code})`;
  return r;
}

/** One plain sentence per machine, for the CLI and the Replay row. */
export function describePatch(r: PatchResult): string {
  if (!r.reachable) return `${r.name}: unreachable (${r.error})`;
  if (r.error) return `${r.name}: ${r.error}`;
  const parts = r.steps.filter((s) => s.status !== "none").map((s) => {
    const what = s.manager === "macos" ? "macOS updates" : s.manager === "harness" ? "harness CLIs" : s.manager === "install" ? `Fleet install ${r.install?.version ?? ""}`.trim() : s.manager;
    if (s.manager === "install") {
      const head = s.status === "ok" ? (s.count ? `${s.count} brought current` : "current") : s.status === "blocked" ? `${s.count} auto piece${s.count === 1 ? "" : "s"} not current` : "failed";
      return `${what}: ${head}${s.detail ? ` (${s.detail})` : ""}`;
    }
    if (s.status === "ok") return s.count ? `${what}: ${s.count} updated` : `${what}: current`;
    if (s.status === "blocked") return s.count ? `${what}: ${s.count} waiting, ${s.detail ?? "blocked"}` : `${what}: current`;
    return `${what}: failed${s.detail ? ` (${s.detail})` : ""}`;
  });
  if (r.autoUpdates !== null) parts.push(`unattended-upgrades ${r.autoUpdates ? "on" : "off"}`);
  if (r.restartPending) parts.push(`${r.restartPending} waiting on a restart Fleet will not do`);
  return `${r.name}: ${parts.join("; ") || "nothing to update"}`;
}

/** medium when an update failed, the machine was unreachable or a restart is owed; low when blocked; info when clean. */
export function severityOf(r: PatchResult): "info" | "low" | "medium" {
  if (!r.reachable || r.error || r.steps.some((s) => s.status === "fail") || r.restartPending > 0) return "medium";
  if (r.steps.some((s) => s.status === "blocked" && s.count > 0)) return "low";
  return "info";
}

/** Updates every enrolled machine (or one) in parallel and writes one Replay row per machine (ISC-34). */
export async function patchAll(o: { transport?: Transport; sink?: Sink; roster?: string; only?: string; timeoutMs?: number;
  /** Brings each machine that answered to the official install after its updates (lib/install.ts, "patch" mode,
   *  ISC-232). `fleet patch` always passes it; tests pass their own, since the real one installs software. */
  install?: (m: Machine) => Promise<InstallOutcome> } = {}): Promise<{ at: string; machines: PatchResult[] }> {
  const at = new Date().toISOString();
  // The coordinator is excluded from automatic patching so its operator can decide when to update it (ISC-56).
  const targets = loadRoster(o.roster).machines.filter((m) => !m.self && (!o.only || m.name === o.only));
  const machines = await Promise.all(targets.map(async (m) => {
    const r = await patchMachine(m, o.transport, o.timeoutMs);
    if (!o.install || !r.reachable) return r;
    const install = await o.install(m);
    return { ...r, install, steps: [...r.steps, installStep(install)] };
  }));
  for (const r of machines) {
    const sev = severityOf(r);
    o.sink?.write({
      what: "patch", severity: sev, title: `Fleet update: ${r.name}`, summary: describePatch(r),
      // Clean and blocked days share one key per machine so Vigil folds the repeats; a medium row keys on the day.
      dedupKey: sev === "medium" ? `fleet-patch:${r.name}:${at.slice(0, 10)}` : `fleet-patch:${r.name}:${sev}`,
      meta: {
        machine: r.name, reachable: r.reachable, sudo: r.sudo, restartPending: r.restartPending, autoUpdates: r.autoUpdates,
        updated: r.steps.filter((s) => s.status === "ok").reduce((a, s) => a + s.count, 0),
        failed: r.steps.filter((s) => s.status === "fail").map((s) => s.manager).join(",") || null,
        blocked: r.steps.filter((s) => s.status === "blocked" && s.count > 0).map((s) => `${s.manager}:${s.count}`).join(",") || null,
        installVersion: r.install?.version ?? null, installComplete: r.install?.complete ?? null,
      },
    });
  }
  return { at, machines };
}

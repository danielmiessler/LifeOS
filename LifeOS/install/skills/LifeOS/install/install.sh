#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════
#   LifeOS — One-Line Bootstrap Installer
#   curl -fsSL https://ourlifeos.ai/install.sh | bash   (the host your distribution serves this file from)
#
#   Unlike a whole-harness install, this does NOT clobber your setup.
#   It drops the LifeOS skill into your existing harness, then hands a fresh
#   install on your terminal to the first run (skills/LifeOS/Tools/FirstRun.ts),
#   which asks what to call you, what to call the assistant and what you want
#   done first, installs LifeOS Core, and opens your first session. TELOS and
#   importing an earlier install are available when you ask.
#
#   What this script does (the bootstrap only):
#     0. Asks you to confirm you are responsible for your own system's security,
#        and stops unless you answer yes (LIFEOS_ACCEPT_RESPONSIBILITY=yes when scripted)
#     1. Verifies prerequisites (curl, bash, tar; offers to install bun)
#     2. Detects your harness + any existing LifeOS install (no clobber)
#     3. Fetches the latest LifeOS release (or uses $LIFEOS_SRC locally; a release candidate's
#        copy installs the candidate it sits in, never an older published release)
#     4. Places the LifeOS skill additively into your skills dir
#     5. Migrates stale pre-7.x launch aliases (`pai` → the 7.x launcher)
#     6. Prints the next command, then hands off with stdin on the terminal: the first
#        run (fresh), `/LifeOS update` (an existing install), or `/LifeOS setup`
#        (an agentic setup to resume, or no terminal to run the first run on)
#
#   Local/offline install (no network):
#     LIFEOS_SRC=/path/to/LIFEOS_RELEASES/<version> bash install.sh
#
#   Supply-chain handling — best-effort, and honest about where it stops
#   (public issue #1726, @rpriven; fallback tag: #1694):
#     • COMMIT-PINNED DOWNLOAD. Resolving a tag and then downloading
#       archive/refs/tags/<tag>.tar.gz are two separate requests, and a tag can
#       be force-moved in between (that is exactly how this repo publishes, see
#       CreateRelease). So we resolve the tag to its commit SHA and download
#       archive/<sha>.tar.gz — what was resolved is what is fetched. If SHA
#       resolution fails we fall back to the tag tarball and SAY SO out loud.
#     • TRUSTED DIGEST, FAIL CLOSED (RC 9.3.403.0 two-vendor review). Every
#       release publishes one record on the install host, NOT on GitHub:
#         https://ourlifeos.ai/releases/<tag>.sha256  =  "<sha256> <commit>"
#       written at publish time by skills/_LIFEOS/Release/digest.ts (CreateRelease).
#       The installer reads that record, downloads archive/<commit>.tar.gz, and
#       refuses to extract or run anything unless the download's sha256 matches.
#       A tag force-moved or an archive swapped on GitHub alone therefore fails
#       closed. LIFEOS_EXPECTED_SHA256=<hex> pins a digest you obtained yourself
#       instead. With neither, the install stops; there is no unverified mode (a
#       fork serves its own records through LIFEOS_DIGEST_URL or pins
#       LIFEOS_EXPECTED_SHA256). Caveat: GitHub does not
#       promise its generated archives stay byte-stable forever; if it changes
#       compression, the digest stops matching and installs stop until the record
#       is republished. That fails closed, never open.
# ═══════════════════════════════════════════════════════════════════
set -euo pipefail

# ─── Argument contract ─────────────────────────────────────────────
# No argument installs; --help prints usage; anything else refuses with exit 2 before a
# single download or file placement. Configuration is by environment (LIFEOS_VERSION,
# LIFEOS_TAG, LIFEOS_SRC), never by flag, so the one-liner stays a one-liner.
usage() {
  echo "Usage: curl -fsSL https://ourlifeos.ai/install.sh | bash      # install the LifeOS skill"
  echo "       bash install.sh --help                                # this text"
  echo "Env:   LIFEOS_VERSION=x.y.z  LIFEOS_TAG=vx.y.z  LIFEOS_SRC=<dir>"
  echo "       LIFEOS_SKILLS_DIR=<dir>  CLAUDE_CONFIG_DIR=<dir>  LIFEOS_SKIP_ALIAS=1  LIFEOS_NO_LAUNCH=1"
  echo "       LIFEOS_DECLINE=<names>  (comma list of services or defaults from the consent to leave out)"
  echo "       DRY_RUN=1  LIFEOS_TTY=<path>  (terminal the questions and hand-off read; default /dev/tty)"
  echo "       LIFEOS_ACCEPT_RESPONSIBILITY=yes  (scripted installs: you accept responsibility for your system's security)"
  echo "       LIFEOS_REPO=<owner/repo>  LIFEOS_RELEASE_SUBPATH=<dir>  LIFEOS_TARBALL_URL=<url>  LIFEOS_AUTO_INSTALL_BUN=1"
  echo "       LIFEOS_DIGEST_URL=<https base serving <tag>.sha256>  LIFEOS_EXPECTED_SHA256=<hex>  (a digest you trust)"
}
if [ "${#}" -gt 0 ]; then
  case "$1" in
    -h|--help) usage; exit 0 ;;
    *) echo "install.sh: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
fi

# Target skills dir (auto-detected below; override to force).
LIFEOS_SKILLS_DIR="${LIFEOS_SKILLS_DIR:-}"
DRY_RUN="${DRY_RUN:-0}"

# ─── Colors / helpers ────────────────────────────────────────────
if [ -t 1 ]; then
  BLUE='\033[38;2;59;130;246m'; LIGHT_BLUE='\033[38;2;147;197;253m'
  DARK_BLUE='\033[38;2;29;78;216m'; GREEN='\033[38;2;34;197;94m'; YELLOW='\033[38;2;234;179;8m'
  RED='\033[38;2;239;68;68m'; DIM='\033[38;2;71;85;105m'; RESET='\033[0m'; BOLD='\033[1m'
else
  BLUE='' LIGHT_BLUE='' DARK_BLUE='' GREEN='' YELLOW='' RED='' DIM='' RESET='' BOLD=''
fi
info()    { printf "  ${BLUE}ℹ${RESET} %b\n" "$1"; }
success() { printf "  ${GREEN}✓${RESET} %b\n" "$1"; }
warn()    { printf "  ${YELLOW}⚠${RESET} %b\n" "$1"; }
error()   { printf "  ${RED}✗${RESET} %b\n" "$1" >&2; }
step()    { printf "\n${BOLD}${LIGHT_BLUE}▸ %s${RESET}\n" "$1"; }
run()     { if [ "$DRY_RUN" = "1" ]; then echo "  [DRY-RUN] $*"; else "$@"; fi; }
# sha256 of a file using whatever the platform ships — macOS has shasum, most
# Linux distros have sha256sum, and some have both. Prints the bare hex digest,
# or nothing at all when neither exists (callers must handle the empty string).
sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  fi
}
# True when $1 is exactly $2 lowercase hex characters.
is_hex() { [ "${#1}" -eq "$2" ] && case "$1" in *[!0-9a-f]*) return 1 ;; *) return 0 ;; esac; }

# Questions and the hand-off read the terminal, never stdin: under `curl | bash` stdin is the script
# pipe. LIFEOS_TTY is a test seam; for everyone else it is the controlling terminal.
# Name that terminal's own device (/dev/ttys003, /dev/pts/3), not the generic /dev/tty: on macOS Bun cannot
# register /dev/tty with kqueue, so `exec claude < /dev/tty` dies with "EINVAL: invalid argument, kqueue"
# (public issue #2977). Prints /dev/tty when there is no controlling terminal or its device cannot be opened.
resolve_tty_dev() {
  local name dev
  name="$(ps -o tty= -p "$$" 2>/dev/null | tr -d '[:space:]')"
  case "$name" in
    "" | "?" | "??" | "-") echo /dev/tty; return 0 ;;
  esac
  dev="/dev/$name"
  if [ -c "$dev" ] && ( : < "$dev" ) 2>/dev/null; then echo "$dev"; else echo /dev/tty; fi
}
TTY_DEV="${LIFEOS_TTY:-$(resolve_tty_dev)}"
has_terminal() { ( : < "$TTY_DEV" ) 2>/dev/null; }

# >>> LIFEOS CONSENT: generated from Intents/Setup.md by Tools/ConsentSync.ts --write; do not edit by hand >>>
LIFEOS_CONSENT_SHA256="201b5ca99b4c207081260526d1a4a913d99c607cab018c6272f9b2752be98ff2"
print_consent() {
  cat <<'LIFEOS_CONSENT_TEXT'
No warranty. LifeOS is free and open source, provided as is, without warranty of any kind. It runs with access to your files, shell and accounts, so securing the machine it runs on is your responsibility.

Installing LifeOS Core puts files under ~/.claude and its data folder ~/.config/LIFEOS/USER, adds the shell command, font and background services named below, and starts those services on this machine. This is all of it.

Background services Core starts (macOS launchd; on Linux the ones with a systemd unit):
- Pulse dashboard server (com.lifeos.pulse): serves the dashboard on 127.0.0.1:31337, reachable only from this machine, and stays running. Its usage page reads your Claude login, and your Codex login if you have one, to show plan usage from api.anthropic.com and chatgpt.com.
- Pulse menu-bar app (com.lifeos.pulse-menubar), macOS only. The icon shows status and opens the dashboard. It builds with swiftc from Xcode Command Line Tools (xcode-select --install).
- Model sync (com.lifeos.modelsync): daily at 05:10, downloads Anthropic's public model list and price table, which needs no key. About once a month it also runs one short Claude Code session on your own login to confirm which model a subagent really runs on.

Optional services you can turn on individually. All three are off by default.
- Pulse deriver (com.lifeos.deriver): once a day around 03:00 and at login, summarizes your local learning records with one inference call on your own model login.
- Conduit (com.lifeos.conduit): every 120 seconds, records what you are working on. What it records is listed next.
- Conduit insight builder (com.lifeos.conduit.insight): hourly, sends a short summary of what Conduit recorded to your model login and stores a one-paragraph read. It skips the call when nothing is new.

What Conduit records. It stores everything on this machine under LIFEOS/USER/CONDUIT/, and keeps raw event logs for 30 days.
- App focus: the name of the frontmost app at each poll. No window titles, no screen contents, no keystrokes.
- Git commits: the subject line and time of new commits in the git repos you list. No repos are listed by default.
- LifeOS sessions: the project name of each LifeOS work session, read from the local work log.
- GitHub activity: your commits and pull request titles, read through your gh login. Off by default.

The hourly read sends only app names with minutes, session names, commit subjects and pull request titles. It never sends file contents. The hourly Conduit read and daily deriver call go to Anthropic (Claude login) or OpenAI (Codex login), whichever CLI you signed in with. Conduit contacts api.github.com through gh only if you turn on its GitHub source. Turn off any source, or all of Conduit, in LIFEOS/USER/CONDUIT/config.json (enabled: false).

An earlier install. If the installer finds an earlier LifeOS install, or a backup of one you point it at, it copies that install's own files (your profile, goals, notes and memory) into this one on this machine. Its key file comes across only when this install has none yet; otherwise the installer names each key the old install had and this one lacks, for you to enter. It fills in what is missing and replaces only files this install has never changed; a file edited in both is left as it is and named for you to settle.

Also installed by default. Each can be left out by name.
- Hooks: scripts Claude Code runs on this machine at session start and around prompts and tool calls (memory, nudges, voice when you add a voice key). A few send text to the model login you already use: session naming sends the start of your prompts, and session-end hooks send a short account of what the session changed, with excerpts of the changed code and of the docs that name it. One session-end hook reads your Claude login to fetch your plan usage from api.anthropic.com, and voice hooks send notifications to Pulse on 127.0.0.1:31337. Hooks contact nothing else unless you turn on a check that names its host (live deploy checks look up your own domains through cloudflare-dns.com).
- Statusline, tips, spinner verbs, agents, commands and workflows: files and settings.json keys.
- Statusline refresher (statusline-refresh, on the Workflows dispatcher): every minute, refreshes what the statusline shows. It reads your Claude login, and your Codex login if you have one, to show plan usage from api.anthropic.com and chatgpt.com, and fetches tides from api.tidesandcurrents.noaa.gov. /statusline off stops it.
- Statusline weather: sends your IP address to ipinfo.io and the resulting location to open-meteo.com. Setting location turns off the ipinfo.io call; preferences.statusline.weather: false turns off both.
- A lifeos command in your shell startup file (~/.zshrc, ~/.bashrc or fish config), backed up first. It launches Claude Code with LifeOS loaded; plain claude stays as it was.
- Hack Nerd Font, from Homebrew or github.com/ryanoasis/nerd-fonts, so the statusline icons draw.
- Derived-file sync (com.lifeos.derivedsync; on macOS a Workflow on the Workflows dispatcher, com.lifeos.workflows-dispatcher): rebuilds summary files from your own files, every five minutes on macOS and when one of them changes on Linux. Local only.
- Work sweep (com.lifeos.worksweep): hourly, files and closes issues in your private GitHub work repository through your gh login. It does nothing until you set a work repository up.

Network endpoints Core contacts.
- github.com, api.github.com: fetching the release at install and at update.
- registry.npmjs.org: the open-source packages a few tools need, installed by bun install at install and at update.
- ourlifeos.ai: the release's published sha256, which the download must match before anything in it is unpacked.
- bun.sh: only if bun is missing. A yes to this text on the terminal installs it; nothing asks again.
- platform.claude.com: the daily model sync.
- localhost:31337: Pulse, nothing beyond this machine.

Core contacts nothing else on its own. A service that needs a key (voice, mail, calendar, Cloudflare) is named when you pick it.

Commands Core pre-approves. Shell commands run inside Claude Code's sandbox. There they can write only in the folder you are working in, your temp folder and your LifeOS data, never in LifeOS code, settings, your configuration, skill customizations or git metadata; they cannot read credential files, and cannot reach an internet host you have not allowed. Inside the sandbox, commands run without a prompt. Outside it, Core pre-approves only routine read and file commands and local git commands, listed under permissions.allow in settings.json; bunx, bun run, bun on a script (LifeOS tools included), git rm, git fetch, git pull, git push, ssh, scp, rsync, curl, launchctl start and launchctl stop, and any command that names a credential file, ask before they run outside it, and anything that needs the network, such as a push, has to leave it. On Linux the sandbox needs bubblewrap and socat (the installer says so if they are missing); without them, commands follow the permission rules alone. Claude's own web fetch and web search run without asking. Edits through Claude's edit tool are pre-approved only in your own data (LIFEOS/USER and LIFEOS/MEMORY), except your identity and preference files, your configuration folder, skill customizations and workflow definitions, which ask; an edit to LifeOS code, hooks, skills or settings asks first, and credential files such as ~/.netrc and ~/.ssh keys are never read.

To leave any service or default out, answer no and re-run with LIFEOS_DECLINE=<names> (for example LIFEOS_DECLINE=pulse-menubar,statusline), or tell your assistant after the install. Declining Pulse means no dashboard and no voice notifications. No hook asks Pulse for permission decisions, so declining it turns off no permission check.
LIFEOS_CONSENT_TEXT
}
# <<< LIFEOS CONSENT <<<

# ─── The one consent — before anything is checked, fetched or written (installer ISC-88) ───
# The whole Core consent text, with the no-warranty terms, prints here and one yes covers it, bun included when it is
# missing; the agent's Setup reads LIFEOS_CONSENT_ACK and does not ask again. Typed on the terminal, or
# LIFEOS_ACCEPT_RESPONSIBILITY=yes for a scripted install with no terminal (which then still needs LIFEOS_AUTO_INSTALL_BUN=1
# to install bun).
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]'; }
printf "  ${BOLD}${YELLOW}Your security is your responsibility.${RESET}\n"
printf "\n"
print_consent | sed 's/^/  /'
printf "\n"
ACK_ANSWER="$(lower "${LIFEOS_ACCEPT_RESPONSIBILITY:-}")"
ACK_FROM_TERMINAL=0
if [ -z "$ACK_ANSWER" ]; then
  if has_terminal; then
    printf "  ${BOLD}Do you understand that LifeOS comes with no warranty and that securing your system is your responsibility? Answering yes installs LifeOS as described above. [yes/no]:${RESET} "
    IFS= read -r ACK_ANSWER < "$TTY_DEV" || ACK_ANSWER=""
    ACK_ANSWER="$(lower "$ACK_ANSWER")"
    ACK_FROM_TERMINAL=1
  else
    error "No terminal to ask on (cannot open ${TTY_DEV})."
    error "For a scripted install, set LIFEOS_ACCEPT_RESPONSIBILITY=yes to confirm you accept responsibility for your system's security."
    exit 1
  fi
fi
case "$ACK_ANSWER" in
  yes|y) success "Understood: you are responsible for the security of your own system." ;;
  *) error "LifeOS was not installed. It installs only after you confirm you are responsible for your own system's security."; exit 1 ;;
esac
# A yes typed on the terminal covered installing bun too; the scripted yes leaves bun to LIFEOS_AUTO_INSTALL_BUN.
if [ "$ACK_FROM_TERMINAL" = "1" ] && [ -z "${LIFEOS_AUTO_INSTALL_BUN:-}" ]; then LIFEOS_AUTO_INSTALL_BUN=1; fi
# The agentic setup reads these and does not ask a second time: the consent hash says which text the yes covered.
export LIFEOS_RESPONSIBILITY_ACK="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export LIFEOS_CONSENT_ACK="${LIFEOS_RESPONSIBILITY_ACK} sha256:${LIFEOS_CONSENT_SHA256}"

# Resolve a selected root or a shell startup file, including a final symlink.
canonical_path() {
  local path="$1" depth="$2" parent name link
  [ "$depth" -lt 40 ] || return 1
  case "$path" in /*) ;; *) path="$PWD/$path" ;; esac
  [ "$path" != / ] || { printf '/'; return; }
  path="${path%/}"
  if [ -d "$path" ]; then
    (cd -P -- "$path" && pwd -P)
    return
  fi
  parent="$(canonical_path "$(dirname -- "$path")" "$((depth+1))")" || return 1
  name="${path##*/}"
  path="${parent%/}/$name"
  if [ -L "$path" ]; then
    link="$(readlink "$path")" || return 1
    case "$link" in /*) ;; *) link="${parent%/}/$link" ;; esac
    canonical_path "$link" "$((depth+1))"
  else
    case "$name" in
      .) printf '%s' "$parent" ;;
      ..) dirname -- "$parent" ;;
      *) printf '%s' "$path" ;;
    esac
  fi
}
refuse_link() {
  if [ -L "$1" ]; then printf 'Refusing installer write through a symlink: %s\n' "$1" >&2; exit 1; fi
}
refuse_dev_tree() {
  local root="$1"
  while [ "$root" != / ]; do
    # The root system definition and its ISA belong to the source checkout.
    if [ -f "$root/bunker.config.ts" ] && [ -f "$root/ISA.md" ]; then
      printf 'Refusing to install into the LifeOS source tree: %s\n' "$root" >&2; exit 1
    fi
    root="$(dirname -- "$root")"
  done
}

if [ -n "$LIFEOS_SKILLS_DIR" ]; then
  LIFEOS_SKILLS_DIR="${LIFEOS_SKILLS_DIR%/}"
  if [ "${LIFEOS_SKILLS_DIR##*/}" != skills ]; then
    error "LIFEOS_SKILLS_DIR must name the Claude config root's skills directory."; exit 1
  fi
  CONFIG_ROOT="$(dirname -- "$LIFEOS_SKILLS_DIR")"
  if [ -n "${CLAUDE_CONFIG_DIR:-}" ] && [ "$(canonical_path "$CONFIG_ROOT" 0)" != "$(canonical_path "$CLAUDE_CONFIG_DIR" 0)" ]; then
    error "LIFEOS_SKILLS_DIR must match CLAUDE_CONFIG_DIR/skills."; exit 1
  fi
elif [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then CONFIG_ROOT="$CLAUDE_CONFIG_DIR"
elif [ -d "$HOME/.claude" ]; then CONFIG_ROOT="$HOME/.claude"
elif [ -d "$HOME/.config/claude" ]; then CONFIG_ROOT="$HOME/.config/claude"
else CONFIG_ROOT="$HOME/.claude"; fi
# The root as the user named it, for the launch they see; every check and write uses the canonical form below.
CONFIG_ROOT_GIVEN="${CONFIG_ROOT%/}"
CONFIG_ROOT="$(canonical_path "$CONFIG_ROOT" 0)" || { error "Cannot resolve the Claude config root."; exit 1; }
[ "$CONFIG_ROOT" != / ] || { error "Cannot install into the filesystem root."; exit 1; }
CANONICAL_HOME="$(canonical_path "$HOME" 0)" || { error "Cannot resolve the home directory."; exit 1; }
case "$CANONICAL_HOME/" in
  "$CONFIG_ROOT/"*) error "Cannot install into the home directory or an ancestor of home."; exit 1 ;;
esac
LIFEOS_SKILLS_DIR="$CONFIG_ROOT/skills"
TARGET="$LIFEOS_SKILLS_DIR/LifeOS"
SKILL_BACKUP_DIR="$CONFIG_ROOT/.lifeos-skill-backups"
GITIGNORE_TARGET="$CONFIG_ROOT/.gitignore"
refuse_dev_tree "$CONFIG_ROOT"
for dest in "$LIFEOS_SKILLS_DIR" "$TARGET" "$SKILL_BACKUP_DIR" "$GITIGNORE_TARGET"; do refuse_link "$dest"; done

if [ "$DRY_RUN" != 1 ] && [ -z "${CLAUDECODE:-}" ] && [ "${LIFEOS_NO_LAUNCH:-}" != 1 ] && ! command -v claude >/dev/null 2>&1; then
  error "Claude Code is required. Follow code.claude.com/docs/en/setup to install it, then re-run this command."
  exit 1
fi

# Carry the consent choices into the direct command and either Claude handoff.
DECLINE_SERVICES=""
DECLINE_HOOKS=0
if [ -n "${LIFEOS_DECLINE:-}" ]; then
  raw_declines="$(lower "$LIFEOS_DECLINE")"
  case "$raw_declines" in ""|,*|*,|*,,*) error "LIFEOS_DECLINE needs a comma-separated list of names."; exit 1 ;; esac
  IFS=, read -r -a declines <<< "$raw_declines"
  normalized=""
  for name in "${declines[@]}"; do
    name="${name#com.lifeos.}"
    case "$name" in
      hooks) DECLINE_HOOKS=1 ;;
      nerdfont) name=nerd-font ;;
      shellalias) name=shell-alias ;;
      statuslineweather) name=statusline-weather ;;
      pulse|pulse-menubar|modelsync|people)
        case ",$DECLINE_SERVICES," in *",$name,"*) ;; *) DECLINE_SERVICES="${DECLINE_SERVICES:+$DECLINE_SERVICES,}$name" ;; esac ;;
      statusline|tooltips|spinnerverbs|agents|commands|workflows|worksweep|derivedsync|conduit|conduit.insight|deriver|nerd-font|shell-alias|statusline-weather|statusline-refresh) ;;
      *) error "LIFEOS_DECLINE contains an unknown name. Use the component and service names from the consent."; exit 1 ;;
    esac
    normalized="${normalized:+$normalized,}$name"
  done
  export LIFEOS_DECLINE="$normalized"
fi

# ─── Release resolution — always the latest published release ─────
# No pin: this resolves the newest GitHub Release at run time, so every new
# release reaches every installer with zero edits here. Override with
# LIFEOS_VERSION=x.y.z (or LIFEOS_TAG=vx.y.z) to force a specific version.
# Resolution order: (1) the releases/latest HTML redirect — NOT subject to the
# anonymous API rate limit (60/hr/IP) that made the old API-only path fail on
# shared IPs; (2) the GitHub API; (3) a stamped fallback tag, WITH a warning.
# LIFEOS_FALLBACK_TAG is stamped to the release version by the release export at export
# time — never edit it by hand, and never trust it silently.
# The value in SOURCE still has to name a real release: the release export only rewrites
# it on the export path, and it had drifted to v7.3.2, a tag that was never
# published — so any source-run install that reached the fallback 404'd
# (public issue #1694). Corrected to the newest published release.
# Repo owner/name is parameterized: the release cut stamps the default as
# github.com/<owner>/<name>, never hard-coded here. Any form reduces to owner/name.
LIFEOS_REPO="${LIFEOS_REPO:-github.com/danielmiessler/LifeOS}"
LIFEOS_REPO="${LIFEOS_REPO#https://}"; LIFEOS_REPO="${LIFEOS_REPO#http://}"
LIFEOS_REPO="${LIFEOS_REPO#github.com/}"; LIFEOS_REPO="${LIFEOS_REPO%.git}"
LIFEOS_FALLBACK_TAG="v10.0.311.1"
# A release named by LIFEOS_VERSION or LIFEOS_TAG is installed as named, whatever is published.
LIFEOS_TAG_FORCED=0
LIFEOS_TAG_FALLBACK=0
if [ -n "${LIFEOS_VERSION:-}${LIFEOS_TAG:-}" ]; then LIFEOS_TAG_FORCED=1; fi
if [ -n "${LIFEOS_VERSION:-}" ]; then
  LIFEOS_TAG="v${LIFEOS_VERSION}"
elif [ -z "${LIFEOS_TAG:-}" ] && [ -n "${LIFEOS_SRC:-}" ]; then
  # A local payload names its own version; an offline install never asks GitHub.
  LOCAL_VERSION_FILE="${LIFEOS_SRC}/${LIFEOS_RELEASE_SUBPATH:-LifeOS}/install/LIFEOS/VERSION"
  LIFEOS_TAG="v"
  if [ -f "$LOCAL_VERSION_FILE" ]; then LIFEOS_TAG="v$(tr -d '[:space:]' < "$LOCAL_VERSION_FILE")"; fi
  [ "$LIFEOS_TAG" = "v" ] && LIFEOS_TAG="$LIFEOS_FALLBACK_TAG"
elif [ -z "${LIFEOS_TAG:-}" ]; then
  # 1) Redirect probe: github.com/<repo>/releases/latest 302s to .../releases/tag/vX.Y.Z
  LIFEOS_TAG="$(curl -fsSLI --connect-timeout 10 --max-time 30 -o /dev/null -w '%{url_effective}' \
    "https://github.com/${LIFEOS_REPO}/releases/latest" 2>/dev/null \
    | sed -n 's|.*/releases/tag/||p' || true)"
  # 2) API fallback (rate-limited for anonymous callers, so it's second)
  if [ -z "$LIFEOS_TAG" ]; then
    LIFEOS_TAG="$(curl -fsSL --connect-timeout 10 --max-time 30 "https://api.github.com/repos/${LIFEOS_REPO}/releases/latest" 2>/dev/null \
      | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1 || true)"
  fi
  # 3) Stamped fallback — loud, never silent
  if [ -z "$LIFEOS_TAG" ]; then
    LIFEOS_TAG="$LIFEOS_FALLBACK_TAG"
    LIFEOS_TAG_FALLBACK=1
    echo "WARNING: could not resolve the latest release from GitHub (network/rate limit)." >&2
    echo "WARNING: installing pinned fallback ${LIFEOS_FALLBACK_TAG} — a newer release may exist." >&2
    echo "WARNING: re-run later, or force one with LIFEOS_VERSION=x.y.z" >&2
  fi
fi
# Harden the resolved tag before it is used ANYWHERE: it flows into a download
# URL below and, in migrate_rc, into rc-file content the user later sources. A
# hostile release name or env override (e.g. $'v1\nalias pwn=...\n#') must never
# reach either sink, so allow only GitHub's tag charset and reject empty. Runs
# before the first interpolation on purpose.
case "$LIFEOS_TAG" in
  ""|*[!A-Za-z0-9._-]*)
    printf 'FATAL: LIFEOS_TAG is empty or contains disallowed characters; refusing to continue: %s\n' \
      "$(printf '%s' "$LIFEOS_TAG" | tr -d '\n\r' | cut -c1-80)" >&2
    exit 1 ;;
esac
LIFEOS_VERSION="${LIFEOS_TAG#v}"
# Only an explicit override is honoured here — the default URL is built in Step
# 3, after the tag has been pinned to the commit SHA it resolved to.
LIFEOS_TARBALL_URL="${LIFEOS_TARBALL_URL:-}"
# Where each release's trusted digest record is published: the install host, a channel apart from
# GitHub. The release export stamps the real host over the placeholder; an unstamped copy has no
# trusted channel and fails closed (see fetch_digest_record).
LIFEOS_DIGEST_URL="${LIFEOS_DIGEST_URL:-https://ourlifeos.ai/releases}"
# Where the LifeOS skill dir lives inside the release tree:
LIFEOS_RELEASE_SUBPATH="${LIFEOS_RELEASE_SUBPATH:-LifeOS}"
# Local source override — point at a LIFEOS_RELEASES/<version> dir to install offline.
LIFEOS_SRC="${LIFEOS_SRC:-}"

# ─── A release that is not published yet installs itself ───────────
# LIFEOS_FALLBACK_TAG is this script's own release, stamped at export. When the newest PUBLISHED
# release is older than that, this script comes from a release candidate, and "the latest release" is
# not the release it belongs to (2026-12-02: the v10.0.0.0 candidate's installer, run bare, went for
# v8.761.0, the release before it). It then installs the payload it sits in, or stops. It never
# installs an older release in the candidate's place; LIFEOS_VERSION=x.y.z still does that on purpose.
# Both tags passed the charset check above, and the comparison also requires digits and dots only, so
# nothing else ever reaches the arithmetic. A three-part version M.F.P reads as M.0.F.P (the releases
# before four-part versions).
version_lt() {
  local a="$1" b="$2" i x y
  local dotted='^[0-9]+([.][0-9]+)*$'
  [[ "$a" =~ $dotted ]] || return 1
  [[ "$b" =~ $dotted ]] || return 1
  local IFS=.
  local -a av=($a) bv=($b)
  if [ "${#av[@]}" -eq 3 ]; then av=("${av[0]}" 0 "${av[1]}" "${av[2]}"); fi
  if [ "${#bv[@]}" -eq 3 ]; then bv=("${bv[0]}" 0 "${bv[1]}" "${bv[2]}"); fi
  for ((i = 0; i < ${#av[@]} || i < ${#bv[@]}; i++)); do
    x="${av[i]:-0}"; y="${bv[i]:-0}"
    if ((10#$x < 10#$y)); then return 0; fi
    if ((10#$x > 10#$y)); then return 1; fi
  done
  return 1
}
# The release directory this script sits in (<root>/<subpath>/install/install.sh) when that payload is
# this script's own release; empty under `curl | bash`, where there is no file, and for any other copy.
self_payload_root() {
  local src="${BASH_SOURCE[0]:-}" dir root vfile
  [ -n "$src" ] || return 0
  [ -f "$src" ] || return 0
  dir="$(cd "$(dirname "$src")" 2>/dev/null && pwd -P)" || return 0
  case "$dir" in
    */"$LIFEOS_RELEASE_SUBPATH"/install) root="${dir%/"$LIFEOS_RELEASE_SUBPATH"/install}" ;;
    *) return 0 ;;
  esac
  vfile="$root/$LIFEOS_RELEASE_SUBPATH/install/LIFEOS/VERSION"
  [ -f "$vfile" ] || return 0
  [ "v$(tr -d '[:space:]' < "$vfile")" = "$LIFEOS_FALLBACK_TAG" ] || return 0
  printf '%s' "$root"
}
LIFEOS_SELF_SRC=""
LIFEOS_PUBLISHED_TAG=""
if [ "$LIFEOS_TAG_FORCED" = "0" ] && [ -z "$LIFEOS_SRC" ]; then
  if version_lt "${LIFEOS_TAG#v}" "${LIFEOS_FALLBACK_TAG#v}"; then
    LIFEOS_PUBLISHED_TAG="$LIFEOS_TAG"
    LIFEOS_SELF_SRC="$(self_payload_root)"
    if [ -z "$LIFEOS_SELF_SRC" ]; then
      {
        printf 'FATAL: this installer belongs to LifeOS %s, which is not published yet. The newest published release is %s.\n' "$LIFEOS_FALLBACK_TAG" "$LIFEOS_PUBLISHED_TAG"
        printf 'It will not install an older release in its place. Nothing was downloaded or changed.\n'
        printf 'To install %s, run the copy inside its release directory:  bash <release dir>/%s/install/install.sh\n' "$LIFEOS_FALLBACK_TAG" "$LIFEOS_RELEASE_SUBPATH"
        printf 'To install %s on purpose:  LIFEOS_VERSION=%s\n' "$LIFEOS_PUBLISHED_TAG" "${LIFEOS_PUBLISHED_TAG#v}"
      } >&2
      exit 1
    fi
  elif [ "$LIFEOS_TAG_FALLBACK" = "1" ]; then
    # GitHub could not be asked, so the fallback is this script's own release: the copy beside it is that release.
    LIFEOS_SELF_SRC="$(self_payload_root)"
  fi
  if [ -n "$LIFEOS_SELF_SRC" ]; then
    LIFEOS_SRC="$LIFEOS_SELF_SRC"
    LIFEOS_TAG="$LIFEOS_FALLBACK_TAG"
    LIFEOS_VERSION="${LIFEOS_TAG#v}"
  fi
fi

printf "\n  ${BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}\n"
printf "  ${BOLD}${DARK_BLUE}Life${BLUE}O${LIGHT_BLUE}S${RESET}   ${BOLD}the Life Operating System${RESET}      ${DIM}current state ${BLUE}→${DIM} ideal state${RESET}   ${DIM}·${RESET}   ${LIGHT_BLUE}v%s bootstrap${RESET}\n" "$LIFEOS_VERSION"
printf "  ${LIGHT_BLUE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}\n\n"
[ "$DRY_RUN" = "1" ] && warn "DRY-RUN mode — no changes will be made."

# ─── Step 1: Prereqs ─────────────────────────────────────────────
step "1/6  Checking prerequisites"
OS="$(uname -s)"
case "$OS" in
  Darwin) info "Platform: macOS" ;;
  Linux)  info "Platform: Linux" ;;
  *)      warn "Unrecognized OS: $OS — proceeding; the setup will adapt." ;;
esac

if [ "$OS" = "Linux" ] && { ! command -v bwrap >/dev/null 2>&1 || ! command -v socat >/dev/null 2>&1; }; then
  sandbox_install='sudo apt-get install bubblewrap socat or sudo dnf install bubblewrap socat'
  if command -v apt-get >/dev/null 2>&1; then sandbox_install='sudo apt-get install bubblewrap socat';
  elif command -v dnf >/dev/null 2>&1; then sandbox_install='sudo dnf install bubblewrap socat'; fi
  printf "  Shell commands will run without Claude Code's sandbox until bubblewrap and socat are installed (%s).\n" "$sandbox_install"
fi

need() { command -v "$1" >/dev/null 2>&1 && success "$1 ($(command -v "$1"))" || { error "Required: $1"; return 1; }; }
FAIL=0
need curl || FAIL=1
need bash || FAIL=1
need tar  || FAIL=1
[ $FAIL -ne 0 ] && { error "Install the missing prerequisites and re-run."; exit 1; }

# Bun 1.4 introduced lockfileVersion 2, which the shipped bun.lock uses.
# So we require bun AND a modern-enough bun — auto-installing (which pulls the
# latest) via the same official installer whether bun is absent OR too old.
BUN_MIN_MAJOR=1
BUN_MIN_MINOR=4
bun_too_old() {
  # returns 0 (true) when the installed bun is older than $BUN_MIN_MAJOR.$BUN_MIN_MINOR
  local v major minor
  v="$("${1:-bun}" --version 2>/dev/null | head -n1 | tr -d '[:space:]' || true)"
  [ -z "$v" ] && return 0
  major="${v%%.*}"; minor="${v#*.}"; minor="${minor%%.*}"
  case "$major" in ''|*[!0-9]*) return 0 ;; esac
  case "$minor" in ''|*[!0-9]*) minor=0 ;; esac
  [ "$major" -gt "$BUN_MIN_MAJOR" ] && return 1
  [ "$major" -lt "$BUN_MIN_MAJOR" ] && return 0
  [ "$minor" -lt "$BUN_MIN_MINOR" ] && return 0 || return 1
}
install_bun() {
  if [ -n "$LIFEOS_SRC" ]; then
    error "Offline install with LIFEOS_SRC requires a local Bun ≥ ${BUN_MIN_MAJOR}.${BUN_MIN_MINOR}. Install or upgrade Bun, then re-run."
    exit 1
  fi
  # Dry-run must simulate end-to-end: the run wrapper suppresses the install,
  # so skip the postcondition for a simulated install.
  if [ "$DRY_RUN" = "1" ]; then info "[DRY-RUN] Would install bun (curl -fsSL https://bun.sh/install | bash)"; return 0; fi
  local answer="" prompt="  Install bun? [yes/no]: "
  # An explicit LIFEOS_AUTO_INSTALL_BUN=1 is the scripted yes, in CI too (the install canary runs on hosted
  # runners, which set CI). Otherwise ask on the terminal, never in CI and never with LIFEOS_AUTO_INSTALL_BUN=0.
  if [ "${LIFEOS_AUTO_INSTALL_BUN:-}" = "1" ]; then
    answer=yes
  elif [ -z "${CI:-}" ] && [ "${LIFEOS_AUTO_INSTALL_BUN:-1}" = "1" ] && has_terminal; then
    if [ -c "$TTY_DEV" ]; then printf '%s' "$prompt" > "$TTY_DEV"; else printf '%s' "$prompt"; fi
    IFS= read -r answer < "$TTY_DEV" || answer=""
  fi
  answer="$(lower "$answer")"
  if [ "$answer" = "yes" ] || [ "$answer" = "y" ]; then
    if ! command -v unzip >/dev/null 2>&1; then
      error "unzip is required by the Bun installer."
      case "$OS" in
        Linux)
          if command -v apt-get >/dev/null 2>&1; then info "Run sudo apt-get install unzip, then re-run."
          elif command -v dnf >/dev/null 2>&1; then info "Run sudo dnf install unzip, then re-run."
          elif command -v apk >/dev/null 2>&1; then info "Run sudo apk add unzip, then re-run."
          elif command -v pacman >/dev/null 2>&1; then info "Run sudo pacman -S unzip, then re-run."
          else info "Install unzip with your Linux package manager, then re-run."; fi ;;
        Darwin) info "Restore /usr/bin/unzip or install it with brew install unzip, then re-run." ;;
        *) info "Install unzip on PATH, then re-run." ;;
      esac
      exit 1
    fi
    local bun_bin="${BUN_INSTALL:-$HOME/.bun}/bin"
    info "Installing bun..."
    # public issue #2868, @drpaulobernardy: every curl here has a connect timeout.
    if ! run bash -c "set -o pipefail; curl -fsSL --connect-timeout 10 https://bun.sh/install | bash"; then
      error "bun install failed"; exit 1
    fi
    if [ ! -x "$bun_bin/bun" ] || bun_too_old "$bun_bin/bun"; then
      error "Bun installer did not produce a compatible executable at $bun_bin/bun."; exit 1
    fi
    export PATH="$bun_bin:$PATH"
    hash -r
    success "bun installed"
  else
    error "Install bun ≥ ${BUN_MIN_MAJOR}.${BUN_MIN_MINOR} first:  ${BOLD}curl -fsSL https://bun.sh/install | bash${RESET}"; exit 1
  fi
}

if [ -x "${BUN_INSTALL:-$HOME/.bun}/bin/bun" ] && ! bun_too_old "${BUN_INSTALL:-$HOME/.bun}/bin/bun" && bun_too_old; then
  export PATH="${BUN_INSTALL:-$HOME/.bun}/bin:$PATH"
  hash -r
fi
if ! command -v bun >/dev/null 2>&1; then
  warn "bun not found — LifeOS tools need it."
  install_bun
elif bun_too_old; then
  warn "bun $(bun --version 2>/dev/null) is too old — LifeOS needs bun ≥ ${BUN_MIN_MAJOR}.${BUN_MIN_MINOR} (bun.lock format 2)."
  install_bun
fi
if [ "$DRY_RUN" != "1" ] && bun_too_old; then
  error "bun is still older than ${BUN_MIN_MAJOR}.${BUN_MIN_MINOR} ($(bun --version 2>/dev/null)). Upgrade with ${BOLD}bun upgrade${RESET} and re-run."; exit 1
fi
# public issue #2151, @corobis: a dry run with no bun has no bun to report.
if command -v bun >/dev/null 2>&1; then success "bun ($(command -v bun), v$(bun --version 2>/dev/null))"; fi

# ─── Step 2: Detect harness (no clobber) ─────────────────────────
step "2/6  Detecting your harness"
info "Skills dir: ${BOLD}${LIFEOS_SKILLS_DIR/#$HOME/~}${RESET}"
EXISTING_INSTALL=0
if [ -e "$CONFIG_ROOT/LIFEOS/VERSION" ] && [ -e "$CONFIG_ROOT/settings.json" ] && [ -e "$CONFIG_ROOT/LIFEOS/USER" ]; then
  EXISTING_INSTALL=1
fi
SETUP_STATE="$CONFIG_ROOT/.lifeos-setup.json"
refuse_link "$SETUP_STATE"
if [ -f "$SETUP_STATE" ]; then
  if [ "$DRY_RUN" = 1 ] && ! command -v bun >/dev/null 2>&1; then
    info "[DRY-RUN] Would inspect the setup state with bun."
    EXISTING_INSTALL=0
  else
    SETUP_STATUS="$(bun --no-env-file -e 'const state = await Bun.file(process.argv[1]).json(); if (!["installing", "complete"].includes(state.status)) process.exit(1); console.log(state.status)' "$SETUP_STATE")" \
      || { error "Invalid setup state; check $SETUP_STATE before re-running."; exit 1; }
    # InstallAll marks the mechanical chain complete before the first interview.
    if [ "$SETUP_STATUS" = installing ] || [ ! -f "$CONFIG_ROOT/LIFEOS/USER/CONFIG/onboarding.json" ]; then EXISTING_INSTALL=0; fi
  fi
fi
if [ -e "$TARGET" ]; then
  info "Existing LifeOS skill found — it will be backed up AFTER the new release is fetched."
else
  success "No existing LifeOS skill — clean drop-in."
fi

# ─── Step 3: Fetch the LifeOS release ────────────────────────────
step "3/6  Fetching LifeOS ${LIFEOS_TAG}"
TMP_DIR="$(mktemp -d -t lifeos-install-XXXXXX)"
# Restore the backed-up skill on exit until placement succeeds, including on SIGINT or SIGTERM.
PLACEMENT_BACKUP=""
PLACEMENT_DONE=0
restore_on_abort() {
  rm -rf "$TMP_DIR"
  if [ -n "$PLACEMENT_BACKUP" ] && [ "$PLACEMENT_DONE" = "0" ] && [ -d "$PLACEMENT_BACKUP" ]; then
    rm -rf "$TARGET" 2>/dev/null || true
    mv "$PLACEMENT_BACKUP" "$TARGET" 2>/dev/null || true
    echo "Aborted mid-placement — previous LifeOS skill restored from backup." >&2
  fi
}
# Signals must EXIT (which fires the EXIT trap above) — a handler that merely
# restores would let bash resume the script afterward and reinstall over the
# restored backup (bash defers traps until the foreground child returns).
trap restore_on_abort EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Read this release's digest record from the install host into EXPECTED_SHA256 and LIFEOS_COMMIT.
# On any failure both stay empty and DIGEST_PROBLEM says why; the caller stops unless the user opted
# out. The record is exactly one line, "<64 hex sha256> <40 hex commit>"; anything else is refused.
EXPECTED_SHA256=""
DIGEST_SOURCE=""
DIGEST_PROBLEM=""
# Where GitHub says the tag points, as a bare 40-char SHA, or nothing when GitHub cannot say.
resolve_tag_commit() {
  local c LS_REMOTE
  # 1) API — the vnd.github.sha media type answers with the bare 40-char SHA.
  #    Bounded like the tag lookups, so a server that never answers cannot hang
  #    the install (public issue #2868, @drpaulobernardy).
  c="$(curl -fsSL --connect-timeout 10 --max-time 30 -H 'Accept: application/vnd.github.sha' \
    "https://api.github.com/repos/${LIFEOS_REPO}/commits/${LIFEOS_TAG}" 2>/dev/null \
    | tr -d '[:space:]' || true)"
  # 2) git ls-remote — no anonymous API rate limit. An annotated tag resolves
  #    to the tag OBJECT on refs/tags/<tag>, so prefer the ^{} peeled line.
  #    git's own low-speed limit drops a stalled transfer; `timeout` is not used
  #    because macOS does not ship it (public issue #2868, @drpaulobernardy).
  if ! printf '%s' "$c" | grep -qE '^[0-9a-f]{40}$'; then
    if command -v git >/dev/null 2>&1; then
      LS_REMOTE="$(GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20 \
        ls-remote "https://github.com/${LIFEOS_REPO}.git" \
        "refs/tags/${LIFEOS_TAG}" "refs/tags/${LIFEOS_TAG}^{}" 2>/dev/null || true)"
      # `|| true` on both: a non-matching grep is a normal outcome here, and
      # under `set -o pipefail` its exit 1 would abort the whole install.
      c="$(printf '%s\n' "$LS_REMOTE" | grep '\^{}$' | head -n 1 | cut -f1 || true)"
      [ -n "$c" ] || c="$(printf '%s\n' "$LS_REMOTE" | head -n 1 | cut -f1 || true)"
      c="$(printf '%s' "$c" | tr -d '[:space:]')"
    fi
  fi
  printf '%s' "$c" | grep -qE '^[0-9a-f]{40}$' && printf '%s' "$c" || true
}
fetch_digest_record() {
  local base url record sha commit
  base="${LIFEOS_DIGEST_URL%/}"
  case "$base" in
    *'<'*|*'>'*)
      DIGEST_PROBLEM="this copy of install.sh was never stamped with its release's install host, so it has no trusted place to read the digest from (set LIFEOS_DIGEST_URL)"
      return 0 ;;
    https://?*) ;;
    *) DIGEST_PROBLEM="LIFEOS_DIGEST_URL must be an https:// URL"; return 0 ;;
  esac
  url="${base}/${LIFEOS_TAG}.sha256"
  if ! record="$(curl -fsSL --proto '=https' --connect-timeout 10 --max-time 30 --max-filesize 4096 "$url" 2>/dev/null)"; then
    DIGEST_PROBLEM="could not fetch ${url}"
    return 0
  fi
  case "$record" in
    *" "*) sha="${record%% *}"; commit="${record#* }" ;;
    *) sha=""; commit="" ;;
  esac
  if ! is_hex "$sha" 64 || ! is_hex "$commit" 40; then
    DIGEST_PROBLEM="${url} is not a digest record (expected one line: <sha256> <commit>)"
    return 0
  fi
  EXPECTED_SHA256="$sha"
  LIFEOS_COMMIT="$commit"
  DIGEST_SOURCE="the digest record at ${url}"
}
REUSE_SKILL=0
if [ -n "$LIFEOS_SRC" ]; then
  info "Local source: ${LIFEOS_SRC/#$HOME/~}"
  SRC_SKILL="$LIFEOS_SRC/$LIFEOS_RELEASE_SUBPATH"
  [ -d "$SRC_SKILL" ] || { error "LifeOS skill not found at $SRC_SKILL"; exit 1; }
  if [ -n "$LIFEOS_SELF_SRC" ]; then
    if [ -d "$TARGET" ] && [ "$(cd "$SRC_SKILL" && pwd -P)" = "$(cd "$TARGET" && pwd -P)" ]; then
      if [ -n "$LIFEOS_PUBLISHED_TAG" ]; then
        success "This install is LifeOS ${LIFEOS_TAG}, newer than the newest published release (${LIFEOS_PUBLISHED_TAG}). Nothing to update."
      else
        success "GitHub could not be asked for a newer release, and this install is already LifeOS ${LIFEOS_TAG}. Nothing changed."
      fi
      if [ "$EXISTING_INSTALL" = 1 ]; then exit 0; fi
      info "Resuming incomplete LifeOS setup with this skill."
      REUSE_SKILL=1
    elif [ -n "$LIFEOS_PUBLISHED_TAG" ]; then
      info "This installer is from LifeOS ${LIFEOS_TAG}, which is not published yet (newest published: ${LIFEOS_PUBLISHED_TAG}). Installing the release it sits in."
    else
      info "GitHub could not be asked for the newest release. Installing the release this installer sits in (${LIFEOS_TAG})."
    fi
  fi
else
  info "Downloading ${LIFEOS_TAG} (HTTPS, no auth)..."
  if [ "$LIFEOS_REPO" = "OWNER/REPO" ]; then
    error "Network install needs LIFEOS_REPO set (owner/name), or use LIFEOS_SRC for a local install."; exit 1
  fi
  # The trusted digest is settled BEFORE anything is downloaded, and nothing is extracted or run
  # without it. Reading it is read-only, so it runs in dry-run too: a dry run that would refuse says so.
  LIFEOS_COMMIT=""
  if [ -n "${LIFEOS_EXPECTED_SHA256:-}" ]; then
    EXPECTED_SHA256="$(printf '%s' "$LIFEOS_EXPECTED_SHA256" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
    is_hex "$EXPECTED_SHA256" 64 || { error "LIFEOS_EXPECTED_SHA256 is not a 64-character hex sha256 — refusing to install."; exit 1; }
    DIGEST_SOURCE="LIFEOS_EXPECTED_SHA256"
  elif [ -n "$LIFEOS_TARBALL_URL" ]; then
    DIGEST_PROBLEM="LIFEOS_TARBALL_URL replaces the release archive, and the published digest covers only that archive (set LIFEOS_EXPECTED_SHA256)"
  else
    fetch_digest_record
  fi
  if [ -z "$EXPECTED_SHA256" ]; then
    error "No trusted digest for ${LIFEOS_TAG}: ${DIGEST_PROBLEM}."
    error "Refusing to install code that cannot be verified. Nothing was downloaded or changed."
    error "Re-run in a few minutes (a release's digest can trail its tag briefly), or set LIFEOS_EXPECTED_SHA256=<sha256> from a source you trust."
    exit 1
  fi
  # Pin the download to a commit. A digest record names its commit, and GitHub's tag must name the same
  # one before anything downloads. Otherwise pin to the commit the tag pointed at AT RESOLUTION TIME: the
  # tag→tarball gap is a real window, because releases force-move tags and the two requests could
  # disagree. Resolution is read-only, so it runs in dry-run too.
  if [ -n "$LIFEOS_COMMIT" ]; then
    # The record and GitHub tag must agree on the commit. The record commits to
    # the archive digest, and GitHub must independently serve the tagged commit.
    TAG_COMMIT="$(resolve_tag_commit)"
    if [ -z "$TAG_COMMIT" ]; then
      error "Could not confirm with GitHub that ${LIFEOS_TAG} is commit ${LIFEOS_COMMIT}. Nothing was downloaded or changed."; exit 1
    elif [ "$TAG_COMMIT" != "$LIFEOS_COMMIT" ]; then
      error "The digest record names commit ${LIFEOS_COMMIT}, but GitHub's ${LIFEOS_TAG} points at ${TAG_COMMIT}."
      error "Refusing to install: the two must agree. Nothing was downloaded or changed."; exit 1
    fi
    LIFEOS_TARBALL_URL="https://github.com/${LIFEOS_REPO}/archive/${LIFEOS_COMMIT}.tar.gz"
    info "Pinned ${LIFEOS_TAG} to commit ${LIFEOS_COMMIT} (named by the digest record, confirmed by GitHub's tag)"
  elif [ -z "$LIFEOS_TARBALL_URL" ]; then
    LIFEOS_COMMIT="$(resolve_tag_commit)"
    if printf '%s' "$LIFEOS_COMMIT" | grep -qE '^[0-9a-f]{40}$'; then
      LIFEOS_TARBALL_URL="https://github.com/${LIFEOS_REPO}/archive/${LIFEOS_COMMIT}.tar.gz"
      info "Pinned ${LIFEOS_TAG} to commit ${LIFEOS_COMMIT}"
    else
      LIFEOS_COMMIT=""
      LIFEOS_TARBALL_URL="https://github.com/${LIFEOS_REPO}/archive/refs/tags/${LIFEOS_TAG}.tar.gz"
      warn "Could not resolve ${LIFEOS_TAG} to a commit SHA — downloading the TAG tarball instead."
      warn "That tag can move between now and the download; check the printed sha256 if that matters to you."
    fi
  else
    info "Using LIFEOS_TARBALL_URL override — no commit pinning."
  fi

  archive_url_label() {
    local url="$1" scheme rest authority path
    url="${url%%[#?]*}"
    scheme="${url%%://*}"
    case "$scheme" in http|https) ;; *) printf '%s' 'archive URL override'; return ;; esac
    rest="${url#*://}"; authority="${rest%%/*}"; path="${rest#"$authority"}"
    printf '%s://%s%s' "$scheme" "${authority##*@}" "$path"
  }
  TARBALL_LABEL="$(archive_url_label "$LIFEOS_TARBALL_URL")"
  TARBALL="$TMP_DIR/lifeos-${LIFEOS_TAG}.tar.gz"
  if [ "$DRY_RUN" = "1" ]; then
    # The download is suppressed in dry-run. Simulate the resolved path so the
    # installer can report later steps without checking a nonexistent archive.
    printf '  [DRY-RUN] Would download %s, check its sha256 against %s, then extract it\n' "$TARBALL_LABEL" "$DIGEST_SOURCE"
    SRC_SKILL="$TMP_DIR/[dry-run-extracted]/$LIFEOS_RELEASE_SUBPATH"
    info "[DRY-RUN] Would extract the tarball and resolve the skill at .../$LIFEOS_RELEASE_SUBPATH"
  else
    # Download to a FILE, hash it, THEN extract — never `curl | tar`, which
    # extracts bytes nobody ever looked at and leaves nothing to compare.
    # Stall detection, not a total cap: a slow link that keeps moving still finishes, and
    # one that sends under 1 KB/s for 30 s fails (public issue #2868, @drpaulobernardy).
    curl -fsSL --connect-timeout 10 --speed-limit 1024 --speed-time 30 -o "$TARBALL" -- "$LIFEOS_TARBALL_URL" 2>/dev/null \
      || { printf 'Download failed: %s\n' "$TARBALL_LABEL" >&2; exit 1; }
    TARBALL_SHA256="$(sha256_of "$TARBALL")"
    if [ -n "$TARBALL_SHA256" ]; then
      printf "\n  ${BOLD}sha256 of the downloaded tarball${RESET}\n  ${BOLD}${LIGHT_BLUE}%s${RESET}\n" "$TARBALL_SHA256"
      printf "  ${DIM}%s${RESET}\n\n" "$TARBALL_LABEL"
    else
      warn "Neither shasum nor sha256sum is installed — cannot hash the download."
    fi
    if [ -n "$EXPECTED_SHA256" ]; then
      if [ -z "$TARBALL_SHA256" ]; then
        error "Neither shasum nor sha256sum is installed, so the download cannot be verified — refusing to install."; exit 1
      fi
      if [ "$EXPECTED_SHA256" != "$TARBALL_SHA256" ]; then
        error "sha256 MISMATCH — refusing to install. Nothing was extracted or changed."
        error "  expected: $EXPECTED_SHA256  (${DIGEST_SOURCE})"
        error "  actual:   $TARBALL_SHA256"
        exit 1
      fi
      success "sha256 verified against ${DIGEST_SOURCE}"
    fi
    # Check entry types and exact names before extracting. -P keeps tar from
    # disguising an absolute name by stripping its leading slash.
    (
      unset TAR_OPTIONS
      export LC_ALL=C
      tar -tzvf "$TARBALL" -P > "$TMP_DIR/archive-types" &&
        tar -tzf "$TARBALL" -P > "$TMP_DIR/archive-paths" &&
        awk 'substr($0, 1, 1) !~ /^[-d]$/ { bad = 1 } END { exit (bad || NR == 0) }' "$TMP_DIR/archive-types" &&
        awk 'FNR == NR { count++; next }
          /^\/|^[A-Za-z]:|(^|\/)\.\.(\/|$)|[\\[:cntrl:]]|^$/ { bad = 1 }
          END { exit (bad || FNR != count || NR == count) }' "$TMP_DIR/archive-types" "$TMP_DIR/archive-paths"
    ) 2>/dev/null || { error "Unsafe archive: expected only regular files and directories with safe relative paths."; exit 1; }
    (unset TAR_OPTIONS; tar -xzf "$TARBALL" -C "$TMP_DIR") \
      || { error "Extraction failed — the download may be truncated or corrupt."; exit 1; }
    rm -f "$TARBALL"
    EXTRACTED="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
    SRC_SKILL="$EXTRACTED/$LIFEOS_RELEASE_SUBPATH"
    [ -d "$SRC_SKILL" ] || { error "LifeOS skill not in tarball at $LIFEOS_RELEASE_SUBPATH"; exit 1; }
  fi
fi
if [ -n "${LIFEOS_COMMIT:-}" ]; then success "Fetched ${LIFEOS_TAG} (commit ${LIFEOS_COMMIT})"; else success "Fetched ${LIFEOS_TAG}"; fi

# Back up the existing skill ONLY now that a usable source is in hand. Doing this
# in Step 2 meant any Step 3 failure — an unset LIFEOS_REPO, a missing local
# source, a network error — left the user with no active LifeOS skill and a
# backup directory they had to find themselves.
# Two upgrades in the same second would reuse a backup name, and mv would then nest the
# install INSIDE the older backup; a free name is picked instead.
unique_backup_path() {
  local candidate="$1" n=0
  while [ -e "$candidate" ] || [ -L "$candidate" ]; do n=$((n+1)); candidate="$1-$n"; done
  printf '%s' "$candidate"
}
# Keep backups outside skills/ so the harness does not load them as duplicate skills.
BACKUP_PATH=""
if [ "$REUSE_SKILL" = 0 ]; then
  refuse_link "$SRC_SKILL"
  if [ -e "$TARGET" ]; then
    TS="$(date +%Y%m%d-%H%M%S)"
    run mkdir -p "$SKILL_BACKUP_DIR"
    BACKUP_PATH="$(unique_backup_path "$SKILL_BACKUP_DIR/LifeOS.backup-$TS")"
    warn "Existing LifeOS skill — backing up ONLY it to .lifeos-skill-backups/$(basename "$BACKUP_PATH") (your other files are untouched)."
    # Recorded before the move so a signal landing right after mv still restores it.
    [ "$DRY_RUN" = "1" ] || PLACEMENT_BACKUP="$BACKUP_PATH"
    run mv "$TARGET" "$BACKUP_PATH"
  fi
  # Backups an earlier release left beside the live skill are the same duplicate-skill hazard: move them out too.
  for legacy in "$LIFEOS_SKILLS_DIR"/LifeOS.backup-*; do
    [ -d "$legacy" ] || continue
    refuse_link "$legacy"
    run mkdir -p "$SKILL_BACKUP_DIR"
    moved_to="$(unique_backup_path "$SKILL_BACKUP_DIR/$(basename "$legacy")")"
    run mv "$legacy" "$moved_to" && info "Moved an old skill backup out of skills/: $(basename "$legacy")"
  done

  # ─── Step 4: Place the skill (additive) ──────────────────────────
  step "4/6  Installing the LifeOS skill (additive — nothing else touched)"
  run mkdir -p "$LIFEOS_SKILLS_DIR"
  # Restore the backup if placement fails or is interrupted.
  if [ "$DRY_RUN" = "1" ]; then
    run cp -R "$SRC_SKILL" "$TARGET"
  else
    if ! cp -R "$SRC_SKILL" "$TARGET"; then
      if [ -n "$BACKUP_PATH" ] && [ -d "$BACKUP_PATH" ]; then
        rm -rf "$TARGET" 2>/dev/null || true
        mv "$BACKUP_PATH" "$TARGET"
        error "Skill copy failed — previous installation RESTORED from backup. Fix the underlying error (disk space? permissions?) and re-run."
      else
        error "Skill copy failed and no backup exists — re-run the installer after fixing the underlying error."
      fi
      exit 1
    fi
    # Pass the exact pre-bootstrap skill to the overlay's retirement pass. Carry
    # pending backups forward if bootstrap is rerun before that pass completes.
    if [ -n "$BACKUP_PATH" ] && [ -d "$TARGET/install" ]; then
      BACKUP_RECORD=".lifeos-bootstrap-backups"
      old_record="$BACKUP_PATH/install/$BACKUP_RECORD"
      [ ! -L "$TARGET" ] && [ ! -L "$TARGET/install" ] && [ ! -L "$TARGET/install/$BACKUP_RECORD" ] \
        || { error "Cannot record the previous LifeOS skill through a symlink."; exit 1; }
      (
        set -C
        {
          printf '%s\n' "$(basename "$BACKUP_PATH")"
          if [ ! -L "$BACKUP_PATH" ] && [ ! -L "$BACKUP_PATH/install" ] && [ ! -L "$old_record" ] && [ -f "$old_record" ]; then
            # Carry forward only backups that still exist, so a removed one never sticks across reruns.
            while IFS= read -r prior || [ -n "$prior" ]; do
              if [[ "$prior" =~ ^LifeOS\.backup-[0-9]{8}-[0-9]{6}(-[0-9]+)?$ ]] && [ ! -L "$SKILL_BACKUP_DIR/$prior" ] && [ -d "$SKILL_BACKUP_DIR/$prior" ]; then
                printf '%s\n' "$prior"
              fi
            done < "$old_record"
          fi
        } > "$TARGET/install/$BACKUP_RECORD"
      )
    fi
    if [ -n "${LIFEOS_COMMIT:-}" ] && [ -n "$EXPECTED_SHA256" ] && [ -d "$TARGET/install" ]; then
      refuse_link "$TARGET/install"
      (umask 077; set -C; printf '%s %s %s %s\n' "$LIFEOS_REPO" "$LIFEOS_TAG" "$EXPECTED_SHA256" "$LIFEOS_COMMIT" > "$TARGET/install/.lifeos-release-pin")
    fi
  fi
  PLACEMENT_DONE=1
  success "LifeOS skill placed at ${TARGET/#$HOME/~}"
fi

# Interceptor verification captures must never ride into a user's backup commit
# (public issue #1566, @xmasyx): keeping the config root under git with a private
# remote is common, and captures can contain authenticated pages. Name-anchored,
# NOT extension-anchored — both .png and .jpg captures have been observed, and a
# format change must not silently reopen the hole. Idempotent append.
# Prepare a whole replacement in an exclusive sibling directory and
# preserve the original mode when there is an existing file.
replace_file() (
  local dest="$1" writer="$2" work
  shift 2
  work="$(mktemp -d "$dest.lifeos-write.XXXXXX")" || exit 1
  trap 'rm -rf "$work"' EXIT
  if [ -f "$dest" ]; then cp -p "$dest" "$work/file" || exit 1
  else (umask 077; : > "$work/file") || exit 1; fi
  "$writer" "$dest" "$@" > "$work/file" || exit 1
  mv -f "$work/file" "$dest"
)
gitignore_with_rules() {
  local path="$1"
  shift
  if [ -f "$path" ]; then
    cat "$path" || return 1
    if [ -s "$path" ] && [ -n "$(tail -c1 "$path")" ]; then printf '\n'; fi
  fi
  printf '%s\n' "$@"
}
missing_rules=()
for capture_rule in 'interceptor-screenshot-*' 'interceptor-capture-*' 'interceptor-macos-screenshot-*' '.retired-*/' '.lifeos-overlay-backups/' '*.lifeos-backup-*' 'LifeOS.backup-*/' '.lifeos-skill-backups/'; do
  if ! grep -qxF "$capture_rule" "$GITIGNORE_TARGET" 2>/dev/null; then
    missing_rules+=("$capture_rule")
  fi
done
if [ -n "${missing_rules[0]:-}" ]; then
  if ! grep -q '# Interceptor verification captures' "$GITIGNORE_TARGET" 2>/dev/null; then
    missing_rules=("" '# Interceptor verification captures — never commit (name-anchored, capture format varies)' "${missing_rules[@]}")
  fi
  refuse_link "$GITIGNORE_TARGET"
  run replace_file "$GITIGNORE_TARGET" gitignore_with_rules "${missing_rules[@]}"
  success "Backup-safety gitignore rules for Interceptor captures in place"
fi

# ─── Step 5: Migrate stale pre-7.x launch aliases (upgrade path) ──
# Pre-7.x installs wired a `pai` launch alias — either `cd ~/.claude && claude`
# or `bun ~/.claude/PAI/ACTIONS/pai.ts` (pre-7). 7.x renamed PAI/ → LIFEOS/ and made the
# launch constitutional (`lifeos.ts -s CONSTITUTION.md`), so an old alias
# either dies on the missing PAI/ path or silently launches WITHOUT the
# constitution. Repoint stale aliases in place — SAME alias name, so the user's
# muscle-memory invocation keeps working — and add the canonical `lifeos` alias.
# Detection is deliberately tight (only the two documented historical forms:
# a /PAI/ path, or a bare `&& claude` launch). The current alias contains
# CONSTITUTION and falls outside both patterns. The rc is backed up
# first; the rewrite is idempotent (commented lines no longer match). Skip
# entirely with LIFEOS_SKIP_ALIAS=1. Fish users: migrate the funcsaved alias
# by hand (see Intents/Setup.md step 8).
step "5/6  Migrating launch aliases (pre-7.x upgrades)"
LAUNCHER="$CONFIG_ROOT/LIFEOS/TOOLS/lifeos.ts"
SYS_PROMPT="$CONFIG_ROOT/LIFEOS/CONSTITUTION.md"
# Single-quote a value for safe embedding in shell source. A literal `'` is
# closed, backslash-escaped and reopened (it's → 'it'\''s'). Needed because the
# alias body is re-parsed by the shell: an unquoted $HOME with a space breaks the
# launcher, and one with a quote corrupts the rc file — and by this point the old
# working alias is already commented out, so the user is left with no alias.
# Ported from public PR #1739, @elhoim.
shq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
migrated_rc() {
  local rc="$1" names="$2" n alias_body
  awk -v tag="$LIFEOS_TAG" '
    /^[[:space:]]*alias[[:space:]]+(pai|lifeos)=/ && !/CONSTITUTION/ && (/\/PAI\// || /&&[[:space:]]*claude/) {
      print "# [migrated to LifeOS " tag " — see .lifeos-backup] " $0; next
    }
    { print }
  ' "$rc" || return 1
  alias_body="bun $(shq "$LAUNCHER") -s $(shq "$SYS_PROMPT")"
  printf '\n# LifeOS %s launch aliases (repointed from pre-7.x by install.sh)\n' "$LIFEOS_TAG"
  for n in $names; do printf 'alias %s=%s\n' "$n" "$(shq "$alias_body")"; done
  if ! printf '%s\n' "$names" | grep -qx lifeos &&
    ! grep -E '^[[:space:]]*alias[[:space:]]+lifeos=' "$rc" | grep -q 'CONSTITUTION'; then
    printf 'alias lifeos=%s\n' "$(shq "$alias_body")"
  fi
}
migrate_rc() {
  local rc="$1" stale names backup
  [ -f "$rc" ] || return 0
  rc="$(canonical_path "$rc" 0)" || { error "Cannot resolve shell startup file."; exit 1; }
  if [ ! -f "$rc" ] || [ ! -O "$rc" ]; then error "Shell startup target must be an owned regular file."; exit 1; fi
  stale="$(grep -E '^[[:space:]]*alias[[:space:]]+(pai|lifeos)=' "$rc" 2>/dev/null \
    | grep -v 'CONSTITUTION' \
    | grep -E '/PAI/|&&[[:space:]]*claude' || true)"
  [ -z "$stale" ] && return 0
  warn "Stale pre-7.x launch alias in ${rc/#$HOME/~}:"
  printf '%s\n' "$stale" | sed 's/^/      /'
  # Never disable a working alias before its replacement exists: the bootstrap places only the
  # skill, so the launcher may not be there yet. Leave the rc untouched; /LifeOS setup repoints it.
  if [ ! -f "$LAUNCHER" ] || [ ! -f "$SYS_PROMPT" ]; then
    warn "Left as is until the LifeOS launcher is placed — /LifeOS setup will repoint it."
    return 0
  fi
  if [ "$DRY_RUN" = "1" ]; then echo "  [DRY-RUN] Would back up ${rc/#$HOME/~}, comment the line(s) out, and repoint to the 7.x launcher."; return 0; fi
  refuse_dev_tree "$(dirname "$rc")"
  backup="$(mktemp "$rc.lifeos-backup-$(date +%Y%m%d-%H%M%S)-XXXXXX")" || return 1
  if ! cp -p "$rc" "$backup"; then rm -f "$backup"; return 1; fi
  names="$(printf '%s\n' "$stale" | sed -E 's/^[[:space:]]*alias[[:space:]]+([A-Za-z_][A-Za-z0-9_]*)=.*/\1/' | sort -u)"
  replace_file "$rc" migrated_rc "$names"
  success "Repointed the legacy launch aliases (backup: $(basename "$backup"))"
}
if [ "${LIFEOS_SKIP_ALIAS:-0}" = "1" ] || [[ ",${LIFEOS_DECLINE:-}," == *,shell-alias,* ]]; then
  info "Skipping alias migration."
else
  FOUND_STALE=0
  for RC in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"; do
    if [ -f "$RC" ] && grep -E '^[[:space:]]*alias[[:space:]]+(pai|lifeos)=' "$RC" 2>/dev/null | grep -v 'CONSTITUTION' | grep -qE '/PAI/|&&[[:space:]]*claude'; then FOUND_STALE=1; fi
    migrate_rc "$RC"
  done
  [ "$FOUND_STALE" = "0" ] && success "No stale pre-7.x launch aliases found."
fi

# ─── Step 6: Hand off to the agentic setup ───────────────────────
step "6/6  Onboarding"
# The launched harness must read the root the skill was placed in; the default root needs no override.
LAUNCH_CONFIG_DIR=""
EXPECTED_CONFIG_ROOT="$(canonical_path "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" 0 2>/dev/null || printf '%s' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}")"
if [ "${CONFIG_ROOT%/}" != "${EXPECTED_CONFIG_ROOT%/}" ]; then LAUNCH_CONFIG_DIR="$CONFIG_ROOT_GIVEN"; fi
# The next command is printed on every path, launched or not, so an agent that ran this script and
# never sees a launched session still knows exactly what to run. A fresh install goes to the agentic
# Setup. An existing install goes to the update chain: the release fetch above is its first leg, and
# InstallAll then runs the rest, with Doctor after it (Intents/Update.md).
# A fresh install on a terminal goes to the first run (installer ISC-93): Tools/FirstRun.ts asks the three questions,
# installs Core and opens the first session. An agentic setup that stopped part-way (its setup state is on disk and no
# first-run answers are saved) resumes in /LifeOS setup, and so does an install with no terminal to hand over or one an
# agent runs (LIFEOS_NO_LAUNCH=1, or inside Claude Code), where the agent carries Setup on in its own session.
FIRST_RUN_ANSWERS="$CONFIG_ROOT/LIFEOS/MEMORY/STATE/first-run-answers.json"
will_launch() { command -v claude >/dev/null 2>&1 && [ -z "${CLAUDECODE:-}" ] && [ "${LIFEOS_NO_LAUNCH:-}" != "1" ] && has_terminal; }
FIRST_RUN=0
if [ "$EXISTING_INSTALL" != "1" ] && will_launch && { [ ! -f "$SETUP_STATE" ] || [ -f "$FIRST_RUN_ANSWERS" ]; }; then FIRST_RUN=1; fi
if [ "$EXISTING_INSTALL" = "1" ]; then
  NEXT_INTENT="/LifeOS update"
  NEXT_CMD="bun $(shq "$TARGET/Tools/InstallAll.ts") --yes --json --config-root $(shq "$CONFIG_ROOT")"
  if [ -n "${LIFEOS_DECLINE:-}" ]; then
    # Upgrade already skips fresh enhancements. Keep them skipped while
    # applying the service and hook choices to the update chain.
    NEXT_CMD="$NEXT_CMD --components ''"
    if [ -n "$DECLINE_SERVICES" ]; then NEXT_CMD="$NEXT_CMD --decline-services $(shq "$DECLINE_SERVICES")"; fi
    if [ "$DECLINE_HOOKS" = 1 ]; then NEXT_CMD="$NEXT_CMD --no-hooks"; fi
  fi
  AFTER_CMD="bun $(shq "$CONFIG_ROOT/LIFEOS/TOOLS/Doctor.ts")"
elif [ "$FIRST_RUN" = "1" ]; then
  NEXT_INTENT="the first run"
  NEXT_CMD="LIFEOS_CONSENT_ACK=sha256:$LIFEOS_CONSENT_SHA256"
  if [ -n "${LIFEOS_DECLINE:-}" ]; then NEXT_CMD="$NEXT_CMD LIFEOS_DECLINE=$(shq "$LIFEOS_DECLINE")"; fi
  NEXT_CMD="$NEXT_CMD bun --no-env-file $(shq "$TARGET/Tools/FirstRun.ts") --config-root $(shq "$CONFIG_ROOT")"
  AFTER_CMD=""
else
  NEXT_INTENT="/LifeOS setup"
  NEXT_CMD="$NEXT_INTENT"
  if [ -n "${LIFEOS_DECLINE:-}" ]; then
    NEXT_CMD="LIFEOS_DECLINE=$(shq "$LIFEOS_DECLINE") CLAUDE_CONFIG_DIR=$(shq "$CONFIG_ROOT") claude $(shq "$NEXT_INTENT")"
  fi
  AFTER_CMD=""
fi
if [ "$DRY_RUN" = "1" ]; then info "[DRY-RUN] Would print the next command (${NEXT_CMD}) and launch ${NEXT_INTENT}${LAUNCH_CONFIG_DIR:+ with CLAUDE_CONFIG_DIR=$LAUNCH_CONFIG_DIR}"; exit 0; fi
echo
if [ "$EXISTING_INSTALL" = "1" ]; then
  success "LifeOS ${LIFEOS_TAG} is fetched. The update runs the chain next; your data is not touched."
elif [ "$FIRST_RUN" = "1" ]; then
  success "The LifeOS skill is ready for its first run."
  info "It asks three questions here: what to call you, what to call the assistant, and what you want done first."
  info "Then it installs LifeOS Core and opens your first session. TELOS and importing an earlier install wait until you ask."
else
  success "The LifeOS skill is ready for setup."
  info "Setup detects conflicts and wires hooks, then asks three questions."
  info "It asks what to call you, what to call the assistant, and what you want done first."
  info "TELOS and importing an earlier install are available when you ask."
fi
echo
printf "  ${BOLD}Next command:${RESET}  ${LIGHT_BLUE}%s${RESET}\n" "$NEXT_CMD"
if [ -n "$AFTER_CMD" ]; then printf "  ${BOLD}Then check it:${RESET}  ${LIGHT_BLUE}%s${RESET}\n" "$AFTER_CMD"; fi
echo
# Attach the interactive session to the terminal. Under `curl | bash`, stdin
# still carries the installer script. The responsibility prompt sets TTY_DEV and has_terminal.
# LIFEOS_NO_LAUNCH=1 stops the hand-off for scripted installs (the release boot test).
if [ "$FIRST_RUN" = "1" ]; then
  info "Starting the first run..."
  if [ -n "${TMP_DIR:-}" ]; then rm -rf "$TMP_DIR"; fi
  # FirstRun reads LIFEOS_CONSENT_ACK and LIFEOS_DECLINE from this environment, so the yes above is not asked again.
  exec bun --no-env-file "$TARGET/Tools/FirstRun.ts" --config-root "$CONFIG_ROOT" < "$TTY_DEV"
fi
if command -v claude >/dev/null 2>&1 && [ -z "${CLAUDECODE:-}" ] && [ "${LIFEOS_NO_LAUNCH:-}" != "1" ]; then
  if has_terminal; then
    HANDOFF_PROMPT="$NEXT_INTENT"
    if [ "$EXISTING_INSTALL" = 1 ] && [ -n "${LIFEOS_DECLINE:-}" ]; then
      HANDOFF_PROMPT="$NEXT_INTENT. The user already gave LIFEOS_DECLINE=$LIFEOS_DECLINE. For the update chain use: $NEXT_CMD"
    fi
    info "Launching ${NEXT_INTENT}..."
    if [ -n "$LAUNCH_CONFIG_DIR" ]; then export CLAUDE_CONFIG_DIR="$LAUNCH_CONFIG_DIR"; fi
    if [ -n "${TMP_DIR:-}" ]; then rm -rf "$TMP_DIR"; fi
    exec claude "$HANDOFF_PROMPT" < "$TTY_DEV"
  fi
  warn "No terminal to hand the session to (cannot open ${TTY_DEV}) — not launching Claude."
fi
if [ -n "$LAUNCH_CONFIG_DIR" ]; then printf "  Launch it with ${BOLD}CLAUDE_CONFIG_DIR=%s${RESET} so it reads the root LifeOS was placed in.\n" "$LAUNCH_CONFIG_DIR"; fi
if [ -n "${LIFEOS_DECLINE:-}" ]; then
  if [ "$EXISTING_INSTALL" = 0 ]; then
    printf '  To open Claude Code with your declines, run: %s\n\n' "$NEXT_CMD"
  fi
else
  printf "  ${BOLD}Open your harness and run:${RESET}  ${LIGHT_BLUE}%s${RESET}\n\n" "$NEXT_INTENT"
fi

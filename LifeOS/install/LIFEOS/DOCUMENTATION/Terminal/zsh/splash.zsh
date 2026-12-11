# Helm splash — the LifeOS launch card, printed by every new interactive shell.
# Sourced by zsh/lifeos.zsh (kitty/splash.zsh is a shim to this file). Works in Ghostty and
# kitty, inside herdr panes or bare. The card itself is LIFEOS/TOOLS/HelmSplash.ts.
# Doc: LIFEOS/DOCUMENTATION/Terminal/Helm.md § Splash. Set HELM_SPLASH=0 to turn it off.
() {
  [[ -o interactive && -t 1 ]] || return 0
  [[ -z $ZSH_EXECUTION_STRING ]] || return 0   # `zsh -lic '… exec herdr'`: herdr's screen would hide it
  [[ ${HELM_SPLASH:-1} != 0 ]] || return 0
  (( $+commands[bun] )) || return 0
  # Once per shell: an rc that sources both this file and the kitty shim prints one card.
  # Not exported, so a shell started from this one prints its own.
  (( ${+_helm_splash_shown} )) && return 0
  typeset -g _helm_splash_shown=1

  bun "${LIFEOS_DIR:-$HOME/.claude/LIFEOS}/TOOLS/HelmSplash.ts" 2>/dev/null
}

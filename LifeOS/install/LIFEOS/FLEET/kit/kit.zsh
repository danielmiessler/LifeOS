# Our zsh kit for machines that are not the main Mac (every Fleet ship).
# A machine's ~/.zshrc sources this file first; lines that belong to one machine stay in that ~/.zshrc.
# Source of truth: LIFEOS/FLEET/kit/kit.zsh, a piece of the official Fleet install (Fleet ISA F18). Fleet's
# installer pushes it to a machine; it is never edited there.
# Replaces oh-my-zsh: the same vi keys, completion, suggestions, highlighting, prompt and aliases as the
# main Mac's ~/.zshrc, with every tool guarded so a missing one only drops its own aliases.

export XDG_CONFIG_HOME="$HOME/.config"
# Tools installed in the home folder (a machine with no sudo) live in ~/.local/bin. A login can reach zsh
# before the system login files add it, so it goes on PATH here, once.
[[ -d "$HOME/.local/bin" ]] && path=("$HOME/.local/bin" ${path:#$HOME/.local/bin})
[[ -o interactive ]] || return 0

# Vi mode, jk leaves insert mode
bindkey -v
bindkey -M viins 'jk' vi-cmd-mode
bindkey "^?" backward-delete-char

# History
export HISTFILE="$HOME/.zsh_history"
export SAVEHIST=1000000
export HISTSIZE=1000000
setopt INC_APPEND_HISTORY SHARE_HISTORY HIST_EXPIRE_DUPS_FIRST HIST_IGNORE_DUPS HIST_IGNORE_SPACE HIST_REDUCE_BLANKS

# Completion
autoload -Uz compinit
compinit -d "$HOME/.zcompdump"
setopt AUTO_LIST AUTO_MENU COMPLETE_IN_WORD ALWAYS_TO_END
zstyle ':completion:*' list-colors 'ma=48;5;97;38;5;255'
zstyle ':completion:*' matcher-list 'm:{a-zA-Z}={A-Za-z}'
zstyle ':completion:*' menu select
zmodload zsh/complist
bindkey -M viins '^I' expand-or-complete
bindkey -M viins '^[[Z' reverse-menu-complete
bindkey -M menuselect '^M' .accept-line
bindkey -M menuselect '^[[27;5;13~' .accept-line

# Suggestions and highlighting: a copy under ~/.config/zsh/plugins wins, else the system package
() {
  local p d
  for p in zsh-autosuggestions zsh-syntax-highlighting; do
    for d in "$HOME/.config/zsh/plugins/$p" "/usr/share/$p"; do
      if [[ -r "$d/$p.zsh" ]]; then source "$d/$p.zsh"; break; fi
    done
  done
}
bindkey '^[[27;5;13~' autosuggest-accept

# Tools. Debian and Ubuntu install bat as batcat and fd as fdfind.
(( $+commands[bat] )) || { (( $+commands[batcat] )) && alias bat="batcat"; }
(( $+commands[fd] )) || { (( $+commands[fdfind] )) && alias fd="fdfind"; }
(( $+commands[bat] || $+commands[batcat] )) && alias cat="bat"
if (( $+commands[eza] )); then
  export EZA_COLORS="*.ts=38;5;198:*.tsx=38;5;199:*.md=38;5;141:*.mdx=38;5;135:ln=38;5;51"
  alias ls="eza --icons --group-directories-first"
  alias ll="eza -la --icons --group-directories-first --git --header --time-style=long-iso"
  alias l="ll"
  alias lt="eza --tree --icons --group-directories-first --level=2"
  alias lta="eza --tree --icons --group-directories-first --all --level=2"
fi
(( $+commands[rg] )) && alias g="rg"
if (( $+commands[nvim] )); then
  export EDITOR="nvim" VISUAL="nvim"
  alias v="nvim"
fi
alias z="${EDITOR:-vi} ~/.zshrc"
alias zc="z"
alias shup="source ~/.zshrc"

# fzf: Ctrl-R history, Ctrl-T files (fzf --zsh needs 0.48; older packages ship the scripts)
if (( $+commands[fzf] )); then
  if fzf --zsh >/dev/null 2>&1; then
    eval "$(fzf --zsh)"
  else
    [[ -r /usr/share/doc/fzf/examples/key-bindings.zsh ]] && source /usr/share/doc/fzf/examples/key-bindings.zsh
    [[ -r /usr/share/doc/fzf/examples/completion.zsh ]] && source /usr/share/doc/fzf/examples/completion.zsh
  fi
fi

# Prompt
if (( $+commands[starship] )); then
  export STARSHIP_CONFIG="$HOME/.config/starship/starship.toml"
  eval "$(starship init zsh)"
fi

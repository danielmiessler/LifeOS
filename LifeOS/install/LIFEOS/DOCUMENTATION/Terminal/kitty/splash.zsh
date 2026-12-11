# Helm splash — moved to zsh/splash.zsh so Ghostty gets it too. This shim keeps an existing
# `source ~/.config/kitty/splash.zsh` line in ~/.zshrc working; a shell that sources both
# still prints the card once.
source "${${(%):-%x}:A:h}/../zsh/splash.zsh"

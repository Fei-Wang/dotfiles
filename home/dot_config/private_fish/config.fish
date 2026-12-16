for brew_bin in /opt/homebrew/bin/brew /usr/local/bin/brew /home/linuxbrew/.linuxbrew/bin/brew $HOME/.linuxbrew/bin/brew
    test -x "$brew_bin"; or continue
    $brew_bin shellenv fish | source
    break
end

if status is-interactive
    set -g fish_key_bindings fish_hybrid_key_bindings
    starship init fish | source
end

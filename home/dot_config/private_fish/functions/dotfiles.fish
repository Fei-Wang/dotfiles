function dotfiles --wraps 'chezmoi update' --description "Update and apply my dotfiles"
    chezmoi update $argv
end

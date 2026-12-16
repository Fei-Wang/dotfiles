# dotfiles

My personal dotfiles.

## Bootstrap (first time)

Use a trusted machine: bootstrap restores your SSH private key.
Have the age backup passphrase ready. On macOS, sign in to the App Store first
so Homebrew Bundle can install the App Store apps.

The initial clone uses HTTPS so it does not depend on the SSH key in this repo.
For a private repo, authenticate first and run a trusted copy of the script.
Set `DOTFILES_REPO` to override the clone URL.

Run once on a new machine:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Fei-Wang/dotfiles/main/bootstrap.sh)"
```

Open a new Fish shell after bootstrap. Pi and MCP credentials are not synced.
In Pi, run `/login company` to sign in to the company provider.

## Update (later)

The Fish function forwards arguments to `chezmoi update`, which pulls and applies changes:

```fish
dotfiles
```

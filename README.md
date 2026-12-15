# Nix configuration

Nix manages the development environment with minimal root access. The host runs Fedora Silverblue on `x86_64-linux` or macOS on `aarch64-darwin`.

## Binary caches

Only trusted users can use the flake's binary caches. Before the first switch, add this line to `/etc/nix/nix.conf`. Replace `$USER` with your login name.

```bash
trusted-users = root $USER
```

On macOS, the installer sets this up. `darwin/default.nix` manages the file after the first switch.

## Silverblue

Install [haoxiangliew/silverblue](https://github.com/haoxiangliew/silverblue) first.

### Home Manager

First switch:

```bash
nix run home-manager/release-26.11 -- switch --flake .#$USER@$HOSTNAME
```

For later switches, run `home-manager switch --flake .#$USER@$HOSTNAME`.

### Captive portals

DNS over TLS can prevent the portal from redirecting you to its sign-in page. Run `captive-portal` and follow the prompts. It disables DNS over TLS on one link and asks NetworkManager to check connectivity. Sign in when GNOME prompts you.

On exit, including Ctrl+C, the script restores the link settings and flushes the DNS cache.

```bash
captive-portal          # Use the active Wi-Fi link.
captive-portal wlp1s0   # Choose a link.
```

To do this manually, replace `wlp1s0` with your interface:

```bash
resolvectl dnsovertls wlp1s0 no
nmcli networking connectivity check
# Sign in when GNOME prompts you.
```

Restore the link settings after sign-in:

```bash
resolvectl revert wlp1s0
resolvectl flush-caches
```

### 1Password

Use the nightly build on Silverblue. The [stable release fails on rpm-ostree](https://www.1password.community/1password-at-home-31/update-to-fedora-silverblue-fails-25075).

Set [Yama's ptrace scope](https://support.1password.com/linux-ptrace-scope-issue/#if-yama-is-loaded) before importing or exporting files:

```bash
sudo sysctl -w kernel.yama.ptrace_scope=1 | sudo tee -a /etc/sysctl.conf
```

## macOS

Install [Determinate Nix](https://docs.determinate.systems/determinate-nix/#getting-started) and [Homebrew](https://brew.sh/).

### nix-darwin

First switch:

```bash
sudo -H nix run github:LnL7/nix-darwin/nix-darwin-26.11#darwin-rebuild -- switch --flake .#$USER@$HOSTNAME
```

For later switches, run `sudo darwin-rebuild switch --flake .#$USER@$HOSTNAME`.

## Fish as the login shell

```bash
echo "$HOME/.nix-profile/bin/fish" | sudo tee -a /etc/shells
chsh -s "$HOME/.nix-profile/bin/fish"
```

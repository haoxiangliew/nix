# Nix configuration

This flake supports Fedora Silverblue on `x86_64-linux` and macOS on `aarch64-darwin`.

## Silverblue

Install [haoxiangliew/silverblue](https://github.com/haoxiangliew/silverblue). Before the first switch, enable the flake's binary caches in `/etc/nix/nix.conf`. Replace `$USER` with your login name.

```text
trusted-users = root $USER
```

### Home Manager

First switch:

```bash
nix run home-manager/release-26.11 -- switch --flake .#$USER@$HOSTNAME
```

For later switches, run `home-manager switch --flake .#$USER@$HOSTNAME`.

### Captive portals

If the sign-in page fails to load, run `captive-portal` for the active Wi-Fi link or `captive-portal wlp1s0` for a specific interface. Sign in when GNOME prompts you. The script restores DNS over TLS and flushes the DNS cache on exit, even after Ctrl+C.

To disable DNS over TLS manually on `wlp1s0`:

```bash
resolvectl dnsovertls wlp1s0 no
nmcli networking connectivity check
```

After signing in, restore the link settings:

```bash
resolvectl revert wlp1s0
resolvectl flush-caches
```

### 1Password

Use the nightly build. The [stable release fails on rpm-ostree](https://www.1password.community/1password-at-home-31/update-to-fedora-silverblue-fails-25075).

Set [Yama's ptrace scope](https://support.1password.com/linux-ptrace-scope-issue/#if-yama-is-loaded) before importing or exporting files:

```bash
sudo sysctl -w kernel.yama.ptrace_scope=1 | sudo tee -a /etc/sysctl.conf
```

## macOS

Install [Determinate Nix](https://docs.determinate.systems/determinate-nix/#getting-started) and [Homebrew](https://brew.sh/).

The installer sets `trusted-users` for binary caches. After the first switch, `darwin/default.nix` manages `/etc/nix/nix.conf`.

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

# Nix configuration

Flake for Fedora Silverblue on `x86_64-linux` and macOS on `aarch64-darwin`.

## Silverblue

Install [haoxiangliew/silverblue](https://github.com/haoxiangliew/silverblue).

Before the first switch, enable the flake's binary caches in `/etc/nix/nix.conf`. Replace `$USER` with your login name:

```text
trusted-users = root $USER
```

### Home Manager

First switch:

```bash
nix run home-manager/release-26.11 -- switch --flake .#$USER@$HOSTNAME
```

Later switches:

```bash
home-manager switch --flake .#$USER@$HOSTNAME
```

### Captive portals

```bash
captive-portal [interface]
```

Use this when a sign-in page fails to load. `interface` defaults to the active Wi-Fi link. Sign in when GNOME prompts. On exit, including Ctrl+C, the script restores DNS over TLS and flushes the DNS cache.

To disable DNS over TLS manually on `wlp1s0`:

```bash
resolvectl dnsovertls wlp1s0 no
nmcli networking connectivity check
# sign in
resolvectl revert wlp1s0
resolvectl flush-caches
```

### 1Password

These steps follow the [1Password Fedora instructions](https://support.1password.com/install-linux/#fedora-or-red-hat-enterprise-linux), with `rpm-ostree` in place of `dnf`.

As root, create `/etc/yum.repos.d/1password.repo`:

```ini
[1password]
name=1Password Stable Channel
baseurl=https://downloads.1password.com/linux/rpm/stable/$basearch
enabled=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=https://downloads.1password.com/linux/keys/1password.asc
```

Install, then reboot:

```bash
rpm-ostree install 1password
```

The signing key is `3FEF9748469ADBE15DA7CA80AC2D62742012EA22`.

Importing and exporting files requires [Yama ptrace scope 1](https://support.1password.com/linux-ptrace-scope-issue/#if-yama-is-loaded):

```bash
sudo sysctl -w kernel.yama.ptrace_scope=1 | sudo tee -a /etc/sysctl.conf
```

## macOS

Install [Determinate Nix](https://docs.determinate.systems/determinate-nix/#getting-started) and [Homebrew](https://brew.sh/).

Determinate Nix sets `trusted-users`. After the first switch, `darwin/default.nix` manages `/etc/nix/nix.conf`.

### nix-darwin

First switch:

```bash
sudo -H nix run github:LnL7/nix-darwin/nix-darwin-26.11#darwin-rebuild -- switch --flake .#$USER@$HOSTNAME
```

Later switches:

```bash
sudo darwin-rebuild switch --flake .#$USER@$HOSTNAME
```

## Fish login shell

```bash
echo "$HOME/.nix-profile/bin/fish" | sudo tee -a /etc/shells
chsh -s "$HOME/.nix-profile/bin/fish"
```

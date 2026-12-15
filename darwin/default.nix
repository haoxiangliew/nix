{ config, lib, ... }:

{
  # Determinate Nix manages Nix on macOS.
  determinateNix = {
    enable = true;
    customSettings = {
      trusted-users = [ "root" ] ++ lib.attrNames config.home-manager.users;
      auto-optimise-store = true;
    };
  };

  documentation.enable = false;

  programs.fish.enable = true;

  security.pam.services.sudo_local.touchIdAuth = true;
}

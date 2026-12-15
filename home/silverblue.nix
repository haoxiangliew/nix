{ config, pkgs, ... }:

{
  home = {
    # OSTree mounts /var/home at /home. Home Manager checks the path against $HOME.
    homeDirectory = "/var/home/${config.home.username}";

    packages = with pkgs; [
      unstable.podman-tui
    ];
  };

  nix.gc = {
    automatic = true;
    randomizedDelaySec = "45min";
    options = "--delete-older-than 30d";
  };

  # The host manages Ghostty. This session has no systemd user service.
  programs.ghostty = {
    package = null;
    systemd.enable = false;
    settings.font-size = 9;
  };

  # XDG_DATA_DIRS excludes this profile, so applications cannot use its MIME database.
  xdg.mime.enable = false;

  hx.onePassword.agentSocket = "${config.home.homeDirectory}/.1password/agent.sock";
}

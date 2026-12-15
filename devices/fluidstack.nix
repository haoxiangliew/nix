{ lib, ... }:

{
  system = {
    primaryUser = "hao";
    stateVersion = 7;
  };
  users.users.hao.home = "/Users/hao";

  # During Nessus scans, endpoint security slows link and rename calls enough to stall store optimisation.
  determinateNix.customSettings.auto-optimise-store = lib.mkForce false;
  home-manager.users.hao.home.stateVersion = "26.05";

  homebrew.casks =
    map
      (name: {
        inherit name;
        greedy = true;
      })
      [
        "granola"
        "slack"
        "tailscale-app"
      ];
}

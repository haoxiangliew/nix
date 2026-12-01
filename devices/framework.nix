{ lib, ... }:

{
  home = {
    username = "haoxiangliew";
    stateVersion = "26.05";
    activation.rexLingerNotice = lib.mkForce (lib.hm.dag.entryAnywhere "");
  };
  services.tailscale-user.hostname = "hx-framework-user";
  services.rex.enable = true;
}

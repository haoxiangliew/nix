{ lib, ... }:

{
  home = {
    username = "haoxiangliew";
    stateVersion = "26.05";
    activation.rexLingerNotice = lib.mkForce (lib.hm.dag.entryAnywhere "");
  };
  services = {
    rex = {
      enable = true;
      tailscale = {
        enable = true;
        hostname = "hx-framework-rex";
      };
    };
    tailscale-user.hostname = "hx-framework-user";
  };
}

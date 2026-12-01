{ ... }:

{
  home = {
    username = "haoxiangliew";
    stateVersion = "26.05";
  };
  services.tailscale-user.hostname = "hx-framework-user";

  # Clients reach it over Tailscale SSH: ssh://haoxiangliew@hx-framework-user
  services.rex.enable = true;
}

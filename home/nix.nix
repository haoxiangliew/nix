{
  config,
  lib,
  pkgs,
  ...
}:

let
  # Flake updates can exceed GitHub's limit of 60 anonymous requests per hour.
  # Write the token at activation to keep it out of the Nix store.
  accessTokens = "${config.xdg.configHome}/nix/access-tokens.conf";

  writeAccessTokens = pkgs.writeShellScript "write-nix-access-tokens" ''
    set -euo pipefail

    target=${lib.escapeShellArg accessTokens}

    # A revoked token breaks all GitHub requests.
    if ! token="$(${lib.getExe config.programs.gh.package} auth token --hostname github.com)" \
      || [[ -z "$token" ]]; then
      ${pkgs.coreutils}/bin/rm -f "$target"
      echo "warning: gh is not logged in to github.com, so Nix has no GitHub access token" >&2
      exit 0
    fi

    ${pkgs.coreutils}/bin/mkdir -p "$(${pkgs.coreutils}/bin/dirname "$target")"

    output="$(${pkgs.coreutils}/bin/mktemp "$target.XXXXXX")"
    trap '${pkgs.coreutils}/bin/rm -f "$output"' EXIT

    ${pkgs.coreutils}/bin/chmod 600 "$output"
    printf 'access-tokens = github.com=%s\n' "$token" > "$output"
    ${pkgs.coreutils}/bin/mv -f "$output" "$target"
  '';
in
{
  # Determinate Nix leaves nix.package unset, so Home Manager cannot set nix.extraOptions.
  # Nix ignores a missing !include file.
  xdg.configFile."nix/nix.conf".text = ''
    !include ${accessTokens}
  '';

  home.activation.nixAccessTokens = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run ${writeAccessTokens}
  '';
}

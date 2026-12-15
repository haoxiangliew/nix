{
  config,
  lib,
  pkgs,
  ...
}:

let
  inherit (config.hx.onePassword) agentSocket;
  signingPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKEjsLY81zHifM54Cpr+VMiTqQssGB7C1iDWgW0maUWf";
  allowedSigners = pkgs.writeText "git-allowed-signers" ''
    haoxiangliew@gmail.com ${signingPublicKey}
  '';

  # Rex forwards this socket to 1Password on another machine.
  rexAgentPath = ".ssh/rex-agent.sock";
  rexAgent = "${config.home.homeDirectory}/${rexAgentPath}";
  rexForward = pkgs.writeShellScriptBin "rex-forward" ''
    server=''${1:?usage: rex-forward SERVER}
    # All sessions share the socket, but only one owns the forward.
    sessions=$(rex -S "$server" ls -q --short=false) || exit
    [[ -n $sessions ]] || {
      echo "rex-forward: $server has no sessions" >&2
      exit 1
    }
    # Rex expands ~ on the server.
    exec rex -S "$server" forward new -s "''${sessions%%$'\n'*}" \
      -R ${lib.escapeShellArg "~/${rexAgentPath}:${agentSocket}"}
  '';

  # Exit 0 if nobody can approve a prompt, 1 if someone can, or 2 on error.
  # On macOS, awake locks the screen when the lid closes.
  nobodyAtConsole =
    if pkgs.stdenv.hostPlatform.isDarwin then
      ''
        users=$(/usr/sbin/ioreg -n Root -d1 -a | /usr/bin/plutil -extract IOConsoleUsers json -o - -) || {
          echo "ssh-agent-choice: couldn't read the console users from ioreg" >&2
          exit 2
        }
        ${lib.getExe pkgs.jq} -e --arg user ${lib.escapeShellArg config.home.username} \
          'any(.[]; .kCGSSessionUserNameKey == $user and .kCGSSessionOnConsoleKey and .CGSSessionScreenIsLocked != true) | not' \
          <<<"$users" >/dev/null
      ''
    else
      ''
        session=$(/usr/bin/loginctl show-user ${lib.escapeShellArg config.home.username} -p Display --value) || exit 2
        [[ -n $session ]] || exit 0
        props=$(/usr/bin/loginctl show-session "$session" -p Type -p Active -p LockedHint) || exit 2
        declare -A prop
        while IFS='=' read -r key value; do
          prop[$key]=$value
        done <<<"$props"
        [[ ''${prop[Type]-} == wayland || ''${prop[Type]-} == x11 ]] || exit 0
        for key in Active LockedHint; do
          [[ ''${prop[$key]-} == yes || ''${prop[$key]-} == no ]] || {
            echo "ssh-agent-choice: unexpected $key ''${prop[$key]-}" >&2
            exit 2
          }
        done
        [[ ''${prop[Active]} == no || ''${prop[LockedHint]} == yes ]] && exit 0
        lid=$(/usr/bin/busctl get-property org.freedesktop.login1 /org/freedesktop/login1 \
          org.freedesktop.login1.Manager LidClosed Docked) || exit 2
        [[ $lid == $'b true\nb false' ]] && exit 0
        exit 1
      '';

  # Rex may use the server agent instead of the forwarded agent.
  # Check for the signing key before selecting either one.
  agentChoice = pkgs.writeShellScript "ssh-agent-choice" ''
    set -o pipefail
    choice=local socket=${lib.escapeShellArg agentSocket}
    lists_key() {
      [[ -S $1 ]] &&
        listed=$(SSH_AUTH_SOCK=$1 ${lib.getExe' pkgs.coreutils "timeout"} 2 ${lib.getExe' pkgs.openssh "ssh-add"} -L 2>/dev/null) &&
        [[ $listed == *${lib.escapeShellArg signingPublicKey}* ]]
    }
    is_local() {
      [[ $1 -ef ${lib.escapeShellArg agentSocket} ]]
    }
    if [[ -n ''${REX_BLOCK-} ]]; then
      (
        ${nobodyAtConsole}
      )
      case $? in
        0)
          # SSH uses the first matching agent. Check each agent separately and in order.
          if [[ ''${1-terminal} == terminal ]] && ! is_local "''${SSH_AUTH_SOCK-}" && lists_key "''${SSH_AUTH_SOCK-}"; then
            choice=terminal socket=$SSH_AUTH_SOCK
          elif [[ ''${1-forwarded} == forwarded ]] && lists_key ${lib.escapeShellArg rexAgent}; then
            choice=forwarded socket=${lib.escapeShellArg rexAgent}
          fi
          ;;
        1) ;;
        *) choice=error ;;
      esac
    fi
    if (($#)); then
      [[ $1 == "$choice" ]]
    elif [[ $choice == error ]]; then
      exit 2
    else
      printf '%s\n' "$socket"
    fi
  '';

  # op-ssh-sign ignores SSH_AUTH_SOCK and uses local 1Password.
  agentSigner = pkgs.writeShellScript "ssh-keygen-agent" ''
    socket=$(${agentChoice}) || exit
    SSH_AUTH_SOCK=$socket exec ${lib.getExe' pkgs.openssh "ssh-keygen"} "$@"
  '';
in
{
  options.hx.onePassword.agentSocket = lib.mkOption {
    type = lib.types.str;
    example = "\${config.home.homeDirectory}/.1password/agent.sock";
    description = "Path to the 1Password SSH agent socket.";
  };

  config = {
    home.packages = lib.optional pkgs.stdenv.hostPlatform.isDarwin rexForward;

    # Rex sets SSH_AUTH_SOCK for forwarded agents.
    home.sessionVariablesExtra = ''
      if [ -z "''${REX_BLOCK:-}" ]; then
        export SSH_AUTH_SOCK=${lib.escapeShellArg agentSocket}
      fi
    '';

    programs = {
      ssh = {
        enableDefaultConfig = false;
        settings = {
          terminal-agent = lib.hm.dag.entryBefore [ "forwarded-agent" ] {
            header = "Match exec \"${agentChoice} terminal\"";
            IdentityAgent = "SSH_AUTH_SOCK";
            Tag = "terminal-agent-selected";
          };
          forwarded-agent = lib.hm.dag.entryBefore [ "local-agent" ] {
            header = "Match !tagged terminal-agent-selected exec \"${agentChoice} forwarded\"";
            IdentityAgent = "\"${rexAgent}\"";
          };
          local-agent = {
            header = "Match exec \"${agentChoice} local\"";
            IdentityAgent = "\"${agentSocket}\"";
          };
          # Do not select an unverified agent.
          "*".IdentityAgent = "none";
        };
      };
      git = {
        signing = {
          format = "ssh";
          key = signingPublicKey;
          signer = "${agentSigner}";
        };
        settings = {
          gpg.ssh.allowedSignersFile = "${allowedSigners}";
        };
      };
    };
  };
}

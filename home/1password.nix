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

  # Another machine's rex-forward connects this socket to its 1Password.
  rexAgentPath = ".ssh/rex-agent.sock";
  rexAgent = "${config.home.homeDirectory}/${rexAgentPath}";
  rexForward = pkgs.writeShellScriptBin "rex-forward" ''
    server=''${1:?usage: rex-forward SERVER}
    # Rex keeps a forward in one session. Every session can use its socket.
    sessions=$(rex -S "$server" ls -q --short=false) || exit
    [[ -n $sessions ]] || {
      echo "rex-forward: $server has no sessions" >&2
      exit 1
    }
    # The server expands ~ to its own home.
    exec rex -S "$server" forward new -s "''${sessions%%$'\n'*}" \
      -R ${lib.escapeShellArg "~/${rexAgentPath}:${agentSocket}"}
  '';

  # Exits 0 if nobody here can approve a prompt, 1 if someone can, and 2 on
  # error. On macOS, awake turns the display off when the lid closes, which
  # locks the screen, so there is no lid check.
  nobodyAtConsole =
    if pkgs.stdenv.isDarwin then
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

  # A Rex pane's SSH_AUTH_SOCK leads to the agent that `rex forward ssh-agent`
  # forwards, or else to the Rex server's own agent. When nobody is here, a Rex
  # pane uses that agent or rexAgent, whichever lists `key` first. "" matches
  # any key. A local terminal, unlike a Rex pane, means someone is here.
  # REX_BLOCK comes first because a Rex server started over SSH passes
  # SSH_CONNECTION to its panes.
  agentChoiceFor =
    key:
    pkgs.writeShellScript "ssh-agent-choice" ''
      set -o pipefail
      choice=local socket=${lib.escapeShellArg agentSocket}
      # A killed forward doesn't answer, and ssh-add fails when the agent has
      # no keys.
      lists_key() {
        [[ -S $1 ]] &&
          listed=$(SSH_AUTH_SOCK=$1 ${lib.getExe' pkgs.coreutils "timeout"} 2 ${lib.getExe' pkgs.openssh "ssh-add"} -L 2>/dev/null) &&
          [[ $listed == *${lib.escapeShellArg key}* ]]
      }
      if [[ -n ''${REX_BLOCK-} ]]; then
        (
          ${nobodyAtConsole}
        )
        case $? in
          0)
            # ssh asks about each agent in Match order and keeps the first it
            # gets, so a question checks only its own agent. Without an
            # argument, both are checked.
            if [[ ''${1-terminal} == terminal ]] && lists_key "''${SSH_AUTH_SOCK-}"; then
              choice=terminal socket=$SSH_AUTH_SOCK
            elif [[ ''${1-forwarded} == forwarded ]] && lists_key ${lib.escapeShellArg rexAgent}; then
              choice=forwarded socket=${lib.escapeShellArg rexAgent}
            fi
            ;;
          1) ;;
          *) choice=error ;;
        esac
      elif [[ -n ''${SSH_CONNECTION-} && -S ''${SSH_AUTH_SOCK-} ]]; then
        choice=terminal socket=$SSH_AUTH_SOCK
      fi
      if (($#)); then
        [[ $1 == "$choice" ]]
      elif [[ $choice == error ]]; then
        exit 2
      else
        printf '%s\n' "$socket"
      fi
    '';
  agentChoice = agentChoiceFor "";

  # op-ssh-sign ignores SSH_AUTH_SOCK and always asks the local 1Password.
  agentSigner = pkgs.writeShellScript "ssh-keygen-agent" ''
    socket=$(${agentChoiceFor signingPublicKey}) || exit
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
    home.packages = lib.optional pkgs.stdenv.isDarwin rexForward;

    # `rex forward ssh-agent` reaches a pane through the SSH_AUTH_SOCK Rex gives
    # it, so a Rex pane keeps that socket.
    home.sessionVariablesExtra = ''
      if [ -z "''${SSH_CONNECTION:-}" ] && [ -z "''${REX_BLOCK:-}" ]; then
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
          # A failed check leaves ssh with no agent instead of the wrong one.
          "*".IdentityAgent = "none";
          # Forward 1Password itself, not a forwarded agent, so two machines
          # can't send requests back and forth.
          tailscale-user.ForwardAgent = "\"${agentSocket}\"";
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

{ writeShellApplication, coreutils }:

# In Rex, copy through OSC 52, which Rex forwards to the device running the Rex app.
writeShellApplication {
  name = "clip";
  runtimeInputs = [ coreutils ];
  text = ''
    in_rex() { [ "''${TERM_PROGRAM:-}" = rex ]; }

    # Helix runs clipboard commands in a new session, without /dev/tty.
    terminal() {
      local pid=$$ tty
      while [ "$pid" -gt 1 ]; do
        tty=$(ps -o tty= -p "$pid" | tr -d ' ')
        case "$tty" in
          "" | "?" | "??") ;;
          *)
            echo "/dev/$tty"
            return
            ;;
        esac
        pid=$(ps -o ppid= -p "$pid" | tr -d ' ')
      done
      return 1
    }

    case "''${1:-}" in
      copy)
        if ! in_rex; then
          command -v pbcopy >/dev/null && exec pbcopy
          [ -n "''${WAYLAND_DISPLAY:-}" ] && command -v wl-copy >/dev/null && exec wl-copy --type text/plain
        fi
        tty=$(terminal)
        printf '\033]52;c;%s\a' "$(base64 | tr -d '\n')" >"$tty"
        ;;
      paste)
        # OSC 52 can't read the device's clipboard, and wl-paste hangs while GNOME is locked.
        command -v pbpaste >/dev/null && exec pbpaste
        if ! in_rex && [ -n "''${WAYLAND_DISPLAY:-}" ] && command -v wl-paste >/dev/null; then
          exec wl-paste --no-newline
        fi
        echo "clip: no readable clipboard here" >&2
        exit 1
        ;;
      *)
        echo "usage: clip copy|paste" >&2
        exit 2
        ;;
    esac
  '';
}

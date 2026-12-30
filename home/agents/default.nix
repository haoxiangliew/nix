{
  pkgs,
  lib,
  config,
  inputs,
  ...
}:

let
  pkgsOf =
    packages: name: path:
    lib.listToAttrs (
      map (p: lib.nameValuePair name (path p)) (lib.filter (p: lib.getName p == name) packages)
    );

  # Home Manager cannot check cross-platform skill directories with pathIsDirectory.
  skills = lib.mkMerge [
    (pkgsOf config.home.packages "herdr" (p: "${p.src}/skills/herdr"))
    sharedSkills
    { prose-unslop = proseUnslop; }
  ];

  piSkills = lib.mkMerge [
    sharedSkills
    { prose-unslop = pkgs.writeTextDir "SKILL.md" proseUnslop; }
  ];

  proseUnslop =
    builtins.replaceStrings
      [ "references/unslop.md" ]
      [ "${inputs.pstack}/pstack/skills/unslop/SKILL.md" ]
      (builtins.readFile ./skills/prose-unslop/SKILL.md);

  sharedSkills = lib.mkMerge [
    (pkgsOf config.programs.gh.extensions "gh-stack" (p: "${p.src}/skills/gh-stack"))
    {
      unslop = "${inputs.pstack}/pstack/skills/unslop";
      technical-writing = "${inputs.pstack}/pstack/skills/technical-writing";
      frontend-design = "${inputs.anthropic-skills}/skills/frontend-design";
      review-check = ./skills/review-check;
      ts-antislop = ./skills/ts-antislop;
      draft-pr-review = ./skills/draft-pr-review;
    }
  ];

  integrations =
    pkgsOf config.home.packages "herdr" lib.id // pkgsOf config.home.packages "rex" lib.id;

  # nix-darwin replaces the PATH set by Rex.
  rex = pkgs.writeShellScriptBin "rex" ''
    exec "''${REX_BIN_DIR:-$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS}/rex" "$@"
  '';

  installIntegration = {
    herdr = exe: target: "run ${exe} integration install ${target}";
    rex = exe: target: ''
      run ${exe} --autostart=false skill setup --agent ${target} --session-naming \
        || warnEcho "Couldn't set up Rex for ${target}"
    '';
  };

  # builtins.fromJSON rejects trailing commas in bun.lock.
  bunLock = builtins.fromJSON (
    lib.concatMapStrings (part: if builtins.isList part then builtins.head part else part) (
      builtins.split ",([[:space:]]*[]}])" (builtins.readFile ./pi/bun.lock)
    )
  );

  npmPackage =
    name:
    let
      entry = bunLock.packages.${name};
      version = lib.removePrefix "${name}@" (builtins.elemAt entry 0);
      tarball = pkgs.fetchurl {
        url = "https://registry.npmjs.org/${name}/-/${baseNameOf name}-${version}.tgz";
        hash = builtins.elemAt entry 3;
      };
    in
    pkgs.runCommand "${baseNameOf name}-${version}" { } ''
      mkdir $out
      tar -xzf ${tarball} -C $out --strip-components=1
    '';

  lockDependencies =
    name: builtins.attrNames ((builtins.elemAt bunLock.packages.${name} 2).dependencies or { });

  # Linux hosts use glibc.
  hostPlatform = pkgs.stdenv.hostPlatform;

  lockSupported =
    name:
    let
      meta = builtins.elemAt bunLock.packages.${name} 2;
      allows =
        field: value:
        let
          allowed = meta.${field} or null;
        in
        allowed == null || (if builtins.isList allowed then lib.elem value allowed else allowed == value);
    in
    allows "os" (if hostPlatform.isDarwin then "darwin" else "linux")
    && allows "cpu" (if hostPlatform.isAarch64 then "arm64" else "x64")
    && allows "libc" "glibc";

  lockOptionalDependencies =
    name:
    lib.filter lockSupported (
      builtins.attrNames ((builtins.elemAt bunLock.packages.${name} 2).optionalDependencies or { })
    );

  nodeModules =
    {
      packages,
      overrides ? { },
      shallow ? [ ],
      # Packages whose optionalDependencies for this host to include.
      optional ? [ ],
    }:
    let
      closure = builtins.genericClosure {
        startSet = map (key: { inherit key; }) packages;
        operator =
          { key }:
          map
            (
              dependency:
              if bunLock.packages ? "${key}/${dependency}" then
                throw "${key} needs its own version of ${dependency}, which a flat node_modules can't hold"
              else
                { key = dependency; }
            )
            (
              (if lib.elem key shallow then [ ] else lockDependencies key)
              ++ lib.optionals (lib.elem key optional) (lockOptionalDependencies key)
            );
      };
    in
    pkgs.linkFarm "node_modules" (
      map (
        { key }:
        {
          name = key;
          path = overrides.${key} or (npmPackage key);
        }
      ) closure
    );

  # Keep node_modules reachable after Home Manager resolves symlinks.
  piExtensions = pkgs.runCommand "pi-extensions" { } ''
    mkdir -p "$out"
    ${lib.concatMapAttrsStringSep "\n" (name: source: ''
      cp -rL ${lib.escapeShellArg "${source}"} "$out"/${lib.escapeShellArg name}
    '') config.programs.pi-coding-agent.extensions}
  '';

  # process.execPath points to pi, not Bun.
  backgroundTasks = pkgs.runCommand "pi-better-background-tasks" { } ''
    cp -r ${npmPackage "pi-better-background-tasks"} $out
    chmod -R u+w $out
    substituteInPlace \
      $out/src/supervisor/invocation.ts \
      $out/src/delivery-observer.ts \
      $out/src/shared-sandbox-core.ts \
      --replace-fail 'process.execPath' '"${lib.getExe pkgs.unstable.bun}"'
    # npm's config loader needs Node.
    substituteInPlace $out/runtime-client/src/startup/stage-local.mjs \
      --replace-fail 'process.execPath' '"${lib.getExe pkgs.nodejs}"'
    # A watch launch replies after its first check, which can take 15 seconds.
    substituteInPlace $out/src/shared-work-client.mjs \
      --replace-fail 'subagentLaunch ? 120_000 : 5000' 'subagentLaunch ? 120_000 : trackLaunchOutcome ? 20_000 : 5000'
    cp -rL ${
      nodeModules {
        packages = lockDependencies "pi-better-background-tasks";
        shallow = [ "pi-better-server" ];
      }
    } $out/node_modules
  '';

  review =
    let
      upstream = pkgs.applyPatches {
        name = "pi-review";
        src = inputs.pi-review;
        patches = [ ./pi/patches/pi-review.patch ];
      };
    in
    pkgs.linkFarm "pi-review-loop" {
      "index.ts" = "${upstream}/review.ts";
      "loop.ts" = ./pi/src/review/index.ts;
      "picker.ts" = ./pi/src/review/picker.ts;
      "round.ts" = ./pi/src/review/round.ts;
      "state.ts" = ./pi/src/review/state.ts;
    };

  # Codex removed this prompt in https://github.com/openai/codex/pull/48621.
  codexPromptSuggestion = pkgs.fetchurl {
    url = "https://raw.githubusercontent.com/openai/codex/6743672ad7be1956e7875b22111eeeb8c05f2802/codex-rs/tui/assets/prompt_suggestion.txt";
    hash = "sha256-NyiHA5Po2XdvmD2wCxtL6glLVB1WR4gH0gT35lAjL04=";
  };

  codexPrompts = pkgs.applyPatches {
    name = "codex-prompts";
    src = pkgs.runCommand "codex-prompts-source" { nativeBuildInputs = [ pkgs.jq ]; } ''
      mkdir $out
      cd ${inputs.codex}/codex-rs
      cp prompts/templates/guardian/{policy,policy_template}.md $out
      cp ext/web-search/web_run{,_compact}_description.md $out
      sed -n '/^const PROMPT_PREFIX: /,/^"#;$/p' context-fragments/src/recap_prompt.rs \
        | sed '1s/^.*r#"//; $d' > $out/recap.md
      # The patch needs a final newline.
      { cat ${codexPromptSuggestion}; echo; } > $out/prompt_suggestion.md
      # The search service rejects literature searches with HTTP 403 and image searches with HTTP 429.
      sed '1,/^---$/d' core/tests/suite/snapshots/all__suite__scenarios__web_search__literature_search_web_run_schema.snap \
        | jq -e 'del(.properties.literature_search_query, .properties.image_query)' > $out/web_run_schema.json
      sed -n '/^const STANDARD_PROMPT_MODELS: /,/^];/p' ext/web-search/src/description.rs \
        | grep -o '"[^"]*"' | jq -s . > $out/web_run_standard_models.json
    '';
    patches = [ ./pi/patches/codex-prompts.patch ];
    postPatch = ''
      substituteInPlace policy_template.md \
        --replace-fail '{{ tenant_policy_config }}' "$(cat policy.md)" \
        --replace-fail '{{ extra_policy }}' '{{ trusted_destinations }}'
      rm policy.md
    '';
  };

  # Pi doesn't export these prompts.
  piPrompts = pkgs.applyPatches {
    name = "pi-prompts";
    src = pkgs.runCommand "pi-prompts-source" { } ''
      mkdir $out
      cd ${pkgs.llm-agents.pi.src}/dist/core/compaction
      extract() {
        sed -n "/^const $2 = \`/,/\`;$/p" "$1" | sed "1s/^const $2 = \`//; \$s/\`;$//" > "$out/$3.md"
        [ -s "$out/$3.md" ]
      }
      extract compaction.js SUMMARIZATION_PROMPT summarization
      extract branch-summarization.js BRANCH_SUMMARY_PROMPT branch_summary
      extract branch-summarization.js BRANCH_SUMMARY_PREAMBLE branch_summary_preamble
    '';
    patches = [ ./pi/patches/pi-prompts.patch ];
  };

  extensionLib = pkgs.runCommand "pi-extension-lib" { } ''
    cp -r ${./pi/src/lib} $out
    chmod -R u+w $out
    cp ${codexPrompts}/*.{md,json} $out/codex
    cp ${piPrompts}/*.md $out/pi
  '';

  subagents = pkgs.applyPatches {
    name = "pi-subagents";
    src = npmPackage "@gotgenes/pi-subagents";
    patches = [ ./pi/patches/pi-subagents.patch ];
  };

  permissionSystem = pkgs.runCommand "pi-permission-system" { } ''
    cp -r ${
      pkgs.applyPatches {
        name = "pi-permission-system-patched";
        src = npmPackage "@gotgenes/pi-permission-system";
        patches = [ ./pi/patches/pi-permission-system.patch ];
      }
    } $out
    chmod -R u+w $out
    cp -rL ${
      nodeModules { packages = lockDependencies "@gotgenes/pi-permission-system"; }
    } $out/node_modules
  '';

  piPackage = pkgs.llm-agents.pi.overrideAttrs (old: {
    # Runs before the binary embeds these files.
    preInstall = ''
      patch -p1 < ${./pi/patches/mcp-groups.patch}
      patch -p1 < ${./pi/patches/clipboard-osc52.patch}
      transport=$(grep -rlF 'MCP JSON response exceeds' node_modules/@earendil-works/pi-mcp/dist --include='*.js')
      substituteInPlace "$transport" \
        --replace-fail \
          'await readBodyText(response, maxBytes);' \
          'await readBodyOrSpill(response, maxBytes, signal);' \
        --replace-fail \
          'async function readBodyText(' \
          "$(cat ${./pi/patches/mcp-spill.js})
      async function readBodyText("
    ''
    + (old.preInstall or "");
  });

  # Use a stable path so failed activations cannot leave stale store paths in settings.json.
  piLocalPackages = {
    "pi-subagents" = subagents;
    "pi-better-background-tasks" = backgroundTasks;
    "pi-permission-system" = permissionSystem;
    "prompt-sections.ts" = ./pi/src/prompt-sections.ts;
  };

  # Pi resolves relative paths against settings.json.
  piLocal = lib.mapAttrs (name: _: "packages/${name}") piLocalPackages;

  piDeclaredPackages = pkgs.writeText "pi-declared-packages.json" (
    builtins.toJSON config.programs.pi-coding-agent.settings.packages
  );

  piDeclaredPackagesFile = "${config.programs.pi-coding-agent.configDir}/declared-packages.json";

  # Home Manager preserves old entries. Remove packages dropped since the previous generation.
  # Append declared packages in order so prompt-sections.ts runs last.
  # $2 is empty on first activation.
  orderPiPackages = pkgs.writeShellScript "order-pi-packages" ''
    set -euo pipefail

    settings="$1"
    declared="$(<${piDeclaredPackages})"
    previous='[]'
    previous_file="$2"/home-files/${
      lib.escapeShellArg config.home.file.${piDeclaredPackagesFile}.target
    }

    if [[ -n $2 && -e $previous_file ]]; then
      previous="$(<"$previous_file")"
    fi

    output="$(mktemp "$settings.XXXXXX")"
    trap 'rm -f "$output"' EXIT

    ${lib.getExe pkgs.jq} --argjson declared "$declared" --argjson previous "$previous" '
      .packages |= (map(select((.source? // .)
        | IN(($declared + $previous)[] | .source? // .) | not)) + $declared)
    ' "$settings" > "$output"

    mv -f "$output" "$settings"
    trap - EXIT
  '';

  prunePiServerReleases = pkgs.writeShellApplication {
    name = "prune-pi-server-releases";
    runtimeInputs = [
      pkgs.gzip
      pkgs.unixtools.ps
    ];
    text = ''
      keep="$(gzip -dc ${backgroundTasks}/node_modules/pi-better-server/runtime-artifacts/*.build.gz && ps -axww -o command=)"
      for release in "$1"/managed-runtime/releases/*; do
        [[ -d $release && $keep != *"''${release##*/}"* ]] || continue
        chmod -R u+w "$release"
        rm -rf "$release"
      done
    '';
  };

  talkPrompt = "Suggest changes without making them. You may read files and run commands that change nothing, locally or remotely.";

  integrationAgents = {
    claude-code = {
      target = "claude";
      after = [ "claudeCodeSettings" ];
    };
    codex = {
      target = "codex";
      after = [ "codexMutableSettings" ];
    };
    pi-coding-agent = {
      target = "pi";
      after = [ "orderPiPackages" ];
    };
  };

in

{
  options.programs =
    lib.recursiveUpdate
      (lib.genAttrs (lib.attrNames integrationAgents) (
        lib.const {
          integrations = lib.genAttrs (lib.attrNames installIntegration) (
            name:
            lib.mkOption {
              type = lib.types.nullOr lib.types.package;
              default = null;
              description = "Package that supplies the ${name} integration at activation.";
            }
          );
        }
      ))
      {
        pi-coding-agent = {
          skills = lib.mkOption {
            type = lib.types.attrsOf lib.types.path;
            default = { };
            description = "Skill directories to link into pi's skills directory.";
          };
          extensions = lib.mkOption {
            type = lib.types.attrsOf lib.types.path;
            default = { };
            description = "Files and directories to link into pi's extensions directory.";
          };
          themes = lib.mkOption {
            type = lib.types.attrsOf lib.types.path;
            default = { };
            description = "JSON files to link into pi's themes directory, keyed by theme name.";
          };
        };
      };

  config = {
    home = lib.mkMerge [
      {
        sessionVariables = {
          # https://code.claude.com/docs/en/memory#enable-or-disable-auto-memory
          CLAUDE_CODE_DISABLE_AUTO_MEMORY = true;
          # https://code.claude.com/docs/en/agent-teams
          CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = true;
          # https://pi.dev/docs/latest/environment-variables
          PI_CACHE_RETENTION = "long";
        };
        packages = lib.optional pkgs.stdenv.hostPlatform.isDarwin rex;
      }
      {
        # The installer upgrades the running server after its tasks finish.
        # A stopped server can't start a new build until the installer activates it.
        # Without a running server or activation.json, the upgrade never completes and blocks startup.
        # Task runners need ps from /bin.
        activation.upgradePiBetterServer =
          let
            agentDir = config.programs.pi-coding-agent.configDir;
            target = config.home.file."${agentDir}/${piLocal.pi-better-background-tasks}".target;
            installer = "${backgroundTasks}/node_modules/pi-better-server/scripts/install-local.mjs";
            tools = lib.makeBinPath [
              pkgs.gnutar
              pkgs.gzip
            ];
          in
          lib.hm.dag.entryAfter [ "linkGeneration" "orderPiPackages" ] ''
            if [[ -S ${lib.escapeShellArg agentDir}/server/pi-server.sock || -e ${lib.escapeShellArg agentDir}/server/activation.json ]] \
              && [[ -z ''${oldGenPath-} || ! "$oldGenPath"/home-files/${lib.escapeShellArg target} -ef ${backgroundTasks} ]]; then
              run env PI_CODING_AGENT_DIR=${lib.escapeShellArg agentDir} \
                PATH="${tools}:$PATH:/usr/bin:/bin" \
                ${lib.getExe pkgs.nodejs} ${installer} \
                || warnEcho "Couldn't upgrade pi-better-server"
            fi
          '';
        activation.prunePiServerReleases = lib.hm.dag.entryAfter [ "upgradePiBetterServer" ] ''
          run ${lib.getExe prunePiServerReleases} ${lib.escapeShellArg config.programs.pi-coding-agent.configDir} \
            || warnEcho "Couldn't remove old pi-better-server releases"
        '';
        activation.orderPiPackages = lib.hm.dag.entryAfter [ "piCodingAgentMutableSettings" ] ''
          run ${orderPiPackages} ${lib.escapeShellArg "${config.programs.pi-coding-agent.configDir}/settings.json"} "''${oldGenPath-}"
        '';
        file.${piDeclaredPackagesFile}.source = piDeclaredPackages;
      }
      {
        file = lib.concatMapAttrs (name: source: {
          "${config.programs.pi-coding-agent.configDir}/${piLocal.${name}}".source = source;
        }) piLocalPackages;
      }
      {
        file."${config.programs.pi-coding-agent.configDir}/skills".source =
          pkgs.linkFarm "pi-skills" config.programs.pi-coding-agent.skills;
      }
      {
        file = lib.listToAttrs (
          map (
            name:
            lib.nameValuePair "${config.programs.pi-coding-agent.configDir}/extensions/${name}" {
              source = "${piExtensions}/${name}";
            }
          ) (lib.attrNames config.programs.pi-coding-agent.extensions)
        );
      }
      {
        file = lib.concatMapAttrs (name: source: {
          "${config.programs.pi-coding-agent.configDir}/themes/${name}.json".source = source;
        }) config.programs.pi-coding-agent.themes;
      }
      {
        file."${config.programs.pi-coding-agent.configDir}/extensions/pi-permission-system/config.json".source =
          (pkgs.formats.json { }).generate "pi-permission-system.json" {
            shellTools =
              lib.genAttrs
                [
                  "bg_task"
                  "bg_task_spawn"
                  "bg_task_watch"
                  "herdr_run"
                  "rex_run"
                ]
                (
                  lib.const {
                    commandArgument = "command";
                    workdirArgument = "cwd";
                  }
                );
            authorizerChain = [ "auto-mode" ];
            # The reviewer handles requests outside these rules.
            permission = {
              read = "allow";
              grep = "allow";
              find = "allow";
              ls = "allow";
              bg_task_list = "allow";
              bg_task_status = "allow";
              bg_task_log = "allow";
              bg_task_wait_list = "allow";
              bg_task_wait_cancel = "allow";
              wait_for_operations = "allow";
              acknowledge_operation_result = "allow";
              get_subagent_result = "allow";
              subagent = "allow";
              steer_subagent = "allow";
              rex_agents = "allow";
              rex_read = "allow";
              ask_user_question = "allow";
              skill = "allow";
              review_report = "allow";
              review_scope = "allow";
              review_verdict = "allow";
              review_fixes = "allow";

              edit = "allow";
              write = "allow";

              # Exclude interpreters and package scripts from read-only commands.
              bash = {
                "git status*" = "allow";
                "git diff*" = "allow";
                "git log*" = "allow";
                "git show*" = "allow";
                "cd *" = "allow";
                "ls" = "allow";
                "ls *" = "allow";
                "pwd" = "allow";
                "rg *" = "allow";
                "grep *" = "allow";
                "cat *" = "allow";
                "head *" = "allow";
                "tail *" = "allow";
                "wc *" = "allow";
                "rg *--pre*" = "ask";
              };

              external_directory = {
                "/tmp/*" = "allow";
                "/private/tmp/*" = "allow";
                "/var/folders/*" = "allow";
                "/private/var/folders/*" = "allow";
                "*/.herdr/worktrees/*" = "allow";
                "*/.rex/worktrees/*" = "allow";
                "/nix/store/*" = "allow";
              };
              external_directory_read."*" = "allow";

              # The patch checks only write rules for written paths. Read rules must be no stricter.
              path = {
                "*" = "allow";
                "*.env" = "ask";
                "*.env.*" = "ask";
                "*.env.example" = "allow";
                "*.pem" = "ask";
                "*.key" = "ask";
                "~/.ssh/*" = "ask";
                "~/.aws/*" = "ask";
                "~/.kube/*" = "ask";
                "~/.gnupg/*" = "ask";
                "~/.docker/config.json" = "ask";
                "~/.config/gh/hosts.yml" = "ask";
                "${config.programs.pi-coding-agent.configDir}/auth.json" = "ask";
              };
            };
          };
      }
      {
        # pi-subagents cannot resume an agent that ends its turn to wait for a background task.
        file."${config.programs.pi-coding-agent.configDir}/subagents.json".source =
          (pkgs.formats.json { }).generate "subagents.json"
            {
              excludedExtensionPackages = [ piLocal.pi-better-background-tasks ];
            };
      }
      (lib.mkIf (integrations ? rex) {
        activation.reloadRexConfig = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
          reloadRexConfig() {
            local output status=0
            output=$(run ${lib.getExe integrations.rex} --autostart=false config reload 2>&1) || status=$?

            # Exit code 4 also covers other connection failures.
            if [[ $status -eq 4 &&
              $output == "Error: no Rex server is running at "*", and autostart is disabled" &&
              $output != *$'\n'* ]]; then
              return 0
            fi

            if [[ -n $output ]]; then
              if [[ $status -eq 0 ]]; then
                printf '%s\n' "$output"
              else
                printf '%s\n' "$output" >&2
              fi
            fi
            return "$status"
          }
          reloadRexConfig || warnEcho "Couldn't reload Rex's configuration"
        '';
      })
      {
        activation = lib.concatMapAttrs (
          name: agent:
          let
            cfg = config.programs.${name};
          in
          lib.concatMapAttrs (
            integration: install:
            let
              package = cfg.integrations.${integration};
            in
            lib.optionalAttrs (cfg.enable && package != null) {
              "install${lib.toSentenceCase integration}Integration-${name}" = lib.hm.dag.entryAfter (
                [ "linkGeneration" ] ++ agent.after
              ) (install (lib.getExe package) agent.target);
            }
          ) installIntegration
        ) integrationAgents;
      }
    ];

    xdg.configFile."rex" = lib.mkIf (integrations ? rex) {
      source = ./rex;
      recursive = true;
    };
    xdg.configFile."rex/worktree.json" = lib.mkIf (integrations ? rex) {
      source = (pkgs.formats.json { }).generate "rex-worktree.json" {
        directory = "~/Developer/.rex/worktrees";
        # Rex's PATH includes only the system Git.
        git = lib.getExe config.programs.git.package;
      };
    };

    programs.herdr.settings = {
      onboarding = false;
      theme.name = "dracula";
      worktrees.directory = "~/Developer/.herdr/worktrees";
      ui = {
        toast.delivery = "terminal";
        sound.enabled = false;
        show_agent_labels_on_pane_borders = true;
      };
      update.version_check = false;
      keys = {
        move_tab_previous = "prefix+shift+h";
        move_tab_next = "prefix+shift+l";
        command = [
          {
            key = "prefix+t";
            type = "shell";
            description = "Move pane to a new tab";
            command = ''herdr pane move "$HERDR_ACTIVE_PANE_ID" --new-tab --focus'';
          }
          {
            key = "prefix+m";
            type = "shell";
            description = "Merge tab into the previous tab";
            command = ''
              w=$HERDR_ACTIVE_WORKSPACE_ID t=$HERDR_ACTIVE_TAB_ID
              to=$(herdr tab list --workspace "$w" | ${lib.getExe pkgs.jq} -r --arg t "$t" '.result.tabs | sort_by(.number) | .[(map(.tab_id) | index($t)) - 1].tab_id')
              [ "$to" = "$t" ] && exit
              herdr pane list --workspace "$w" | ${lib.getExe pkgs.jq} -r --arg t "$t" '.result.panes[] | select(.tab_id == $t) | .pane_id' |
                while read -r p; do herdr pane move "$p" --tab "$to" --split right --no-focus; done
              herdr tab focus "$to"
            '';
          }
        ];
      };
    };

    programs = {
      mcp.enable = true;
      herdr = {
        enable = true;
        package = pkgs.llm-agents.herdr;
      };
      claude-code = {
        enable = true;
        mutableSettings = true;
        enableMcpIntegration = true;
        package = pkgs.llm-agents.claude-code;
        settings = {
          theme = "auto";
          tui = "default";
          permissions.defaultMode = "auto";
          outputStyle = "Concise";
          showThinkingSummaries = true;
          promptSuggestionEnabled = true;
          attribution = {
            commit = "";
            pr = "";
            sessionUrl = false;
          };
        };
        inherit skills integrations;
      };
      codex = {
        enable = true;
        mutableSettings = true;
        enableMcpIntegration = true;
        package = pkgs.llm-agents.codex;
        settings = {
          approvals_reviewer = "auto_review";
          features.daemon_auto_start = false;
          model_context_window = 872000;
          tui = {
            alternate_screen = "never";
            status_line = [
              "model-with-reasoning"
              "current-dir"
              "context-window-size"
              "used-tokens"
              "context-used"
              "pull-request-number"
            ];
            status_line_use_colors = true;
          };
        };
        inherit skills integrations;
      };
      pi-coding-agent = {
        enable = true;
        mutableSettings = true;
        package = piPackage;
        settings = {
          theme = "light/dracula-pro";
          terminal.showTerminalProgress = true;
          showHardwareCursor = true;
          tuiMode = "fullscreen";
          # Pi runs `npm view`. Bun calls it `bun info`.
          npmCommand = [
            (lib.getExe (
              pkgs.writeShellScriptBin "bun" ''
                if [ "$1" = view ]; then
                  shift
                  tmp=$(mktemp -d)
                  trap 'rm -rf "$tmp"' EXIT
                  cd "$tmp"
                  echo '{}' > package.json
                  ${lib.getExe pkgs.unstable.bun} info "$@"
                else
                  exec ${lib.getExe pkgs.unstable.bun} "$@"
                fi
              ''
            ))
          ];
          warnings.anthropicExtraUsage = false;
          notices = {
            cacheMisses = true;
            cacheWarming = true;
            compactionCosts = true;
            reasoningDrops = true;
          };
          talk.prompt = talkPrompt;
          mcpAncestors.roots = [ "~/Developer" ];
          rewind.silentCheckpoints = true;
          webSearch.mode = "live";
          # Codex also installs the Rex skill in ~/.agents/skills.
          skills = [ "-${config.home.homeDirectory}/.agents/skills/rex" ];
          packages = [
            piLocal.pi-subagents
            piLocal.pi-better-background-tasks
            piLocal.pi-permission-system
            "npm:pi-pigment"
            "npm:@juicesharp/rpiv-ask-user-question"
            "npm:@narumitw/pi-btw"
            "npm:pi-rewind-hook"
            "npm:pi-context-view"
            piLocal."prompt-sections.ts"
          ];
        };
        models.providers = {
          openai-codex.modelOverrides = lib.genAttrs [
            "gpt-6-luna"
            "gpt-6.3-astra"
            "gpt-6.2-sol"
          ] (lib.const { contextWindow = 872000; });
          ollama = {
            baseUrl = "http://localhost:11434/v1";
            api = "openai-completions";
            apiKey = "ollama";
            models = [
              {
                id = "qwen4:35b-a3b";
                reasoning = true;
                thinkingLevelMap = {
                  off = "none";
                  minimal = null;
                  xhigh = "xhigh";
                  max = "max";
                };
                input = [
                  "text"
                  "image"
                ];
                contextWindow = 524288;
                maxTokens = 65536;
              }
            ];
          };
        };
        keybindings = {
          "app.thinking.cycle" = "ctrl+t";
          "app.thinking.toggle" = "ctrl+shift+t";
        };
        themes.dracula-pro = ./pi/src/themes/dracula-pro.json;
        extensions = {
          "lib" = extensionLib;
          "talk.ts" = ./pi/src/talk.ts;
          "fast" = ./pi/src/fast;
          "openai" = ./pi/src/openai;
          "anthropic" = ./pi/src/anthropic;
          "fluidctl" = ./pi/src/fluidctl;
          "statusline.ts" = ./pi/src/statusline.ts;
          "skill-mention.ts" = ./pi/src/skill-mention.ts;
          "editor.ts" = ./pi/src/editor.ts;
          "attention.ts" = ./pi/src/attention.ts;
          "herdr" = ./pi/src/herdr;
          "rex" = ./pi/src/rex;
          "auto-mode.ts" = ./pi/src/auto-mode.ts;
          "compaction.ts" = ./pi/src/compaction.ts;
          "recap.ts" = ./pi/src/recap.ts;
          "prompt-suggestion.ts" = ./pi/src/prompt-suggestion.ts;
          "mcp-servers" = ./pi/src/mcp-servers;
          "review" = review;
          "node_modules" = nodeModules {
            packages = lib.attrNames (lib.importJSON ./pi/package.json).dependencies;
            overrides."@gotgenes/pi-subagents" = subagents;
            # The service getters need no other dependencies.
            shallow = [
              "@gotgenes/pi-permission-system"
              "@gotgenes/pi-subagents"
            ];
            # anthropic/ runs the SDK's native claude binary.
            optional = [ "@anthropic-ai/claude-agent-sdk" ];
          };
        };
        integrations = removeAttrs integrations [ "rex" ];
        skills = piSkills;
      };
    };
  };
}

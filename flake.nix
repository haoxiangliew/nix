{
  description = "haoxiangliew's nix configurations";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    nixpkgs-darwin.url = "github:NixOS/nixpkgs/nixpkgs-26.05-darwin";
    nixpkgs-unstable.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

    home-manager = {
      url = "github:nix-community/home-manager/release-26.05";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # TODO: remove once the home-manager release branch includes programs.pi-coding-agent
    home-manager-master = {
      url = "github:nix-community/home-manager";
      flake = false;
    };
    darwin = {
      url = "github:LnL7/nix-darwin/nix-darwin-26.05";
      inputs.nixpkgs.follows = "nixpkgs-darwin";
    };
    determinate = {
      url = "https://flakehub.com/f/DeterminateSystems/determinate/3";
      inputs.nixpkgs.follows = "nixpkgs-darwin";
      inputs.nix.inputs.nixpkgs-23-11.follows = "nixpkgs";
      inputs.nix.inputs.nixpkgs-regression.follows = "nixpkgs";
    };

    awake = {
      url = "github:haoxiangliew/awake";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
      inputs.treefmt-nix.follows = "treefmt-nix";
    };
    helix.url = "github:helix-editor/helix";
    rex = {
      url = "https://pkgs.superlogical.com/rex/nix/preview.tar.gz";
      inputs.nixpkgs.follows = "nixpkgs-unstable";
    };
    llm-agents.url = "github:numtide/llm-agents.nix";
    nix-index-database = {
      url = "github:nix-community/nix-index-database";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    pstack = {
      url = "github:cursor/plugins";
      flake = false;
    };
    pi-review = {
      url = "github:earendil-works/pi-review";
      flake = false;
    };
    anthropic-skills = {
      url = "github:anthropics/skills";
      flake = false;
    };

    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  nixConfig = {
    extra-substituters = [
      "https://nix-community.cachix.org"
      "https://cache.numtide.com"
      "https://helix.cachix.org"
    ];
    extra-trusted-public-keys = [
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
      "niks3.numtide.com-1:DTx8wZduET09hRmMtKdQDxNNthLQETkc/yaX7M4qK0g="
      "helix.cachix.org-1:ejp9KQpR1FBI2onstMQ34yogDm4OgU2ru6lIwPvuCVs="
    ];
  };

  outputs =
    inputs@{
      self,
      nixpkgs,
      nixpkgs-darwin,
      home-manager,
      darwin,
      treefmt-nix,
      ...
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      forEachSystem = nixpkgs.lib.genAttrs systems;

      overlays = import ./overlays.nix inputs;

      pkgsFor =
        system:
        import (if nixpkgs.lib.hasSuffix "-darwin" system then nixpkgs-darwin else nixpkgs) {
          inherit system;
          config.allowUnfree = true;
          overlays = builtins.attrValues overlays;
        };

      treefmtFor =
        system:
        let
          pkgs = pkgsFor system;

          piScript =
            name: script:
            pkgs.lib.getExe (
              pkgs.writeShellApplication {
                name = "pi-${name}";
                runtimeInputs = [
                  pkgs.flock
                  pkgs.unstable.bun
                ];
                text = ''
                  paths=()
                  for path in "$@"; do
                    paths+=("$PWD/$path")
                  done
                  cd home/agents/pi
                  flock bun.lock bun install --frozen-lockfile --silent
                  bun run ${script} "''${paths[@]}"
                '';
              }
            );
        in
        treefmt-nix.lib.evalModule pkgs {
          projectRootFile = "flake.nix";
          programs = {
            nixfmt.enable = true;
            shellcheck.enable = true;
            shfmt.enable = true;
            stylua = {
              enable = true;
              settings = {
                indent_type = "Spaces";
                indent_width = 2;
              };
            };
          };
          settings.formatter = {
            pi-lint = {
              command = piScript "lint" "lint:fix";
              includes = [ "home/agents/pi/**/*.ts" ];
              priority = 1;
            };
            pi-format = {
              command = piScript "format" "format";
              includes = [
                "home/agents/pi/**"
                "*.md"
              ];
              priority = 2;
            };
            shellcheck.excludes = [ "*.envrc" ];
          };
        };
    in
    {
      inherit overlays;

      formatter = forEachSystem (system: (treefmtFor system).config.build.wrapper);

      checks = {
        aarch64-darwin.fluidstack = self.darwinConfigurations."hao@fluidstack".system;
        aarch64-darwin.fluidstack-shell = self.devShells.aarch64-darwin.fluidstack;
        aarch64-darwin.macbookPro = self.darwinConfigurations."haoxiangliew@macbookPro".system;
        x86_64-linux.hx-framework = self.homeConfigurations."haoxiangliew@hx-framework".activationPackage;
      };

      devShells = forEachSystem (
        system:
        let
          pkgs = pkgsFor system;

          flake = ''(builtins.getFlake "@flakePath@")'';

          languages = (pkgs.formats.toml { }).generate "languages.toml" {
            language = [
              {
                name = "nix";
                auto-format = true;
                language-servers = [ "nixd" ];
              }
            ];
            language-server = {
              nixd = {
                config.nixd = {
                  nixpkgs.expr =
                    if pkgs.stdenv.hostPlatform.isDarwin then
                      "import ${flake}.inputs.nixpkgs-darwin { }"
                    else
                      "import ${flake}.inputs.nixpkgs { }";
                  options = {
                    darwin.expr = ''${flake}.darwinConfigurations."haoxiangliew@macbookPro".options'';
                    home-manager.expr =
                      if pkgs.stdenv.hostPlatform.isDarwin then
                        ''${flake}.darwinConfigurations."haoxiangliew@macbookPro".options.home-manager.users.type.getSubOptions [ ]''
                      else
                        ''${flake}.homeConfigurations."haoxiangliew@hx-framework".options'';
                  };
                };
              };
            };
          };
        in
        {
          default = pkgs.mkShell {
            packages = [
              pkgs.bashInteractive
              pkgs.nixd
              pkgs.nixfmt
              pkgs.unstable.bun
            ];
            shellHook = ''
              mkdir -p .helix
              rm -f .helix/languages.toml
              substitute ${languages} .helix/languages.toml \
                --replace-fail '@flakePath@' "$PWD"
            '';
          };

          # Every fluidstack repo shares this shell. Projects opt in with
          #   use flake "$HOME/Developer/nix#fluidstack"
          # in their .envrc.
          fluidstack = pkgs.unstable.mkShell {
            packages =
              with pkgs.unstable;
              [
                bashInteractive

                # toolchain bootstrap
                proto

                # go
                gopls
                delve

                # typescript
                vtsls

                # python
                ruff
                ty

                # protobuf
                protols

                # terraform
                terraform-ls

                # aws / cluster access
                awscli2
                granted
                kubectl
              ]
              ++ [
                pkgs.teleport.client
              ];

            shellHook = ''
              if [ -f .prototools ]; then
                # Install first, because proto activate only exports directories for installed tools.
                proto use
                eval "$(proto activate bash --export)"
              fi
            '';
          };
        }
      );

      darwinConfigurations."haoxiangliew@macbookPro" = darwin.lib.darwinSystem {
        pkgs = pkgsFor "aarch64-darwin";
        modules = [
          inputs.determinate.darwinModules.default
          home-manager.darwinModules.home-manager
          ./devices/macbookPro.nix
          ./darwin
          ./darwin/brew.nix
          {
            home-manager = {
              useGlobalPkgs = true;
              extraSpecialArgs = { inherit inputs; };
              users.haoxiangliew.imports = [
                inputs.nix-index-database.homeModules.default
                ./home
                ./home/darwin.nix
                ./home/helix.nix
                ./home/agents
                ./home/1password.nix
              ];
            };
          }
        ];
      };

      darwinConfigurations."hao@fluidstack" = darwin.lib.darwinSystem {
        pkgs = pkgsFor "aarch64-darwin";
        modules = [
          inputs.determinate.darwinModules.default
          home-manager.darwinModules.home-manager
          ./devices/fluidstack.nix
          ./darwin
          ./darwin/brew.nix
          {
            home-manager = {
              useGlobalPkgs = true;
              extraSpecialArgs = { inherit inputs; };
              users.hao.imports = [
                inputs.nix-index-database.homeModules.default
                ./home
                ./home/darwin.nix
                ./home/fluidstack.nix
                ./home/helix.nix
                ./home/agents
                ./home/1password.nix
              ];
            };
          }
        ];
      };

      homeConfigurations."haoxiangliew@hx-framework" = home-manager.lib.homeManagerConfiguration {
        pkgs = pkgsFor "x86_64-linux";
        extraSpecialArgs = { inherit inputs; };
        modules = [
          inputs.nix-index-database.homeModules.default
          inputs.rex.homeManagerModules.default
          ./devices/framework.nix
          ./home
          ./home/silverblue.nix
          ./home/gnome.nix
          ./home/captive-portal
          ./home/helix.nix
          ./home/agents
          ./home/1password.nix
        ];
      };
    };
}

{
  description = "gh-lookout: receive GitHub webhooks once and wake the agents waiting for CI";
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    flake-parts.url = "github:hercules-ci/flake-parts";
    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    leankeel = {
      url = "github:conao3/rust-leankeel/a5815bf6a1432902444e14514e26b9421ea0a1f0";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.leanfran.follows = "leanfran";
    };
    leanfran = {
      url = "github:conao3/lean-leanfran/1bb464c6d419da8037698053f52dd23476a042d9";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };
  outputs =
    inputs:
    inputs.flake-parts.lib.mkFlake { inherit inputs; } {
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      imports = [ inputs.treefmt-nix.flakeModule ];
      perSystem =
        { pkgs, system, ... }:
        let
          leanfran = inputs.leanfran.packages.${system}.typescript;
          nodejs = pkgs.nodejs_26;
          pnpm = pkgs.pnpm.override { nodejs-slim = pkgs.nodejs-slim_26; };
          vp = pkgs.writeShellApplication {
            name = "vp";
            runtimeInputs = [
              nodejs
              pnpm
            ]
            ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [
              pkgs.coreutils
              pkgs.patchelf
            ];
            text = ''
              workspace_root="$PWD"
              while [[ "$workspace_root" != / && ! -f "$workspace_root/pnpm-workspace.yaml" ]]; do
                workspace_root="$(dirname "$workspace_root")"
              done
              if [[ ! -f "$workspace_root/pnpm-workspace.yaml" ]]; then
                printf '%s\n' "vp must run inside relay/" >&2
                exit 1
              fi
              if [[ "''${1:-}" == install ]]; then
                shift
                exec pnpm install "$@"
              fi
              vp_cli="$workspace_root/node_modules/vite-plus/bin/vp"
              if [[ ! -f "$vp_cli" ]]; then
                printf '%s\n' "The local Vite+ CLI is missing; run 'vp install' first" >&2
                exit 1
              fi
              export PATH="${nodejs}/bin:$workspace_root/node_modules/.bin:$PATH"
            ''
            + pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
              tsrs_static="$workspace_root/node_modules/.pnpm/node_modules/@tsrs/linux-${
                if pkgs.stdenv.hostPlatform.isAarch64 then "arm64" else "x64"
              }-musl/tsrs"
              if [[ -z "''${TSRS_BINARY:-}" && -x "$tsrs_static" ]]; then
                export TSRS_BINARY="$tsrs_static"
              fi
              workerd_pkg="@cloudflare/workerd-linux-${
                if pkgs.stdenv.hostPlatform.isAarch64 then "arm64" else "64"
              }"
              workerd_bin="$workspace_root/node_modules/.pnpm/node_modules/$workerd_pkg/bin/workerd"
              if [[ ! -x "$workerd_bin" ]]; then
                for candidate in "$workspace_root"/node_modules/.pnpm/@cloudflare+workerd-linux-*/node_modules/"$workerd_pkg"/bin/workerd; do
                  if [[ -x "$candidate" ]]; then
                    workerd_bin="$candidate"
                    break
                  fi
                done
              fi
              if [[ -z "''${MINIFLARE_WORKERD_PATH:-}" && -x "$workerd_bin" ]] && ! "$workerd_bin" --version >/dev/null 2>&1; then
                cache_dir="''${XDG_CACHE_HOME:-$HOME/.cache}/gh-lookout"
                mkdir -p "$cache_dir"
                workerd_real="$(readlink -f "$workerd_bin")"
                stat_sig="$(stat -c '%Y:%s' "$workerd_real")"
                linker="${pkgs.stdenv.cc.bintools.dynamicLinker}"
                key="$(printf '%s\n%s\n%s\n' "$workerd_real" "$stat_sig" "$linker" | sha256sum | cut -d' ' -f1)"
                patched="$cache_dir/workerd-$key"
                if [[ ! -x "$patched" ]]; then
                  tmp_workerd="$(mktemp "$cache_dir/.workerd.XXXXXX")"
                  cp "$workerd_real" "$tmp_workerd"
                  chmod 0755 "$tmp_workerd"
                  patchelf --set-interpreter "$linker" "$tmp_workerd"
                  mv -f "$tmp_workerd" "$patched"
                fi
                export MINIFLARE_WORKERD_PATH="$patched"
              fi
            ''
            + ''
              exec ${nodejs}/bin/node "$vp_cli" "$@"
            '';
          };
        in
        {
          treefmt = {
            projectRootFile = "flake.nix";
            programs.nixfmt.enable = true;
            programs.rustfmt.enable = true;
          };
          devShells.default = pkgs.mkShell {
            packages = [
              pkgs.cargo
              pkgs.rustc
              pkgs.clippy
              pkgs.rustfmt
              pkgs.rust-analyzer
              pkgs.lean4
              pkgs.gnumake
              pkgs.git
              nodejs
              pnpm
              vp
              leanfran
              inputs.leankeel.packages.${system}.default
            ];
          };
          packages.default = pkgs.rustPlatform.buildRustPackage {
            pname = "gh-lookout";
            version = (builtins.fromTOML (builtins.readFile ./Cargo.toml)).package.version;
            src = ./.;
            cargoLock.lockFile = ./Cargo.lock;
            nativeCheckInputs = [ pkgs.git ];
            dontCargoUseSystemLibs = true;
            SSL_CERT_FILE = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
            meta = {
              mainProgram = "gh-lookout";
              license = pkgs.lib.licenses.asl20;
            };
          };
        };
    };
}

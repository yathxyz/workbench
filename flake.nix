{
  description = "Workbench: a browser canvas over PTYs and ACP agents";

  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
  # Edwin supplies the local board command runtime and the packaged test daemon. Editing hosts
  # still serve their own daemon-matched edwin-web through services.workbench.edit.
  inputs.edwin = {
    url = "github:yathxyz/edwin";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      edwin,
    }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      inherit (pkgs.callPackage ./nix/edwin.nix { inherit edwin system; }) edwind edwin-web;
      workbench = pkgs.callPackage ./nix/package.nix { inherit edwind; };
      vendor = pkgs.callPackage ./nix/vendor.nix { };
      workbench-web = pkgs.callPackage ./nix/web.nix {
        inherit vendor edwin-web;
        edwinLicense = "${edwin}/LICENSE";
      };
      workbench-local = pkgs.runCommandCC "workbench-local" {
        nativeBuildInputs = [ pkgs.makeWrapper ];
        meta.mainProgram = "workbench-local";
      } ''
        lib=$out/share/workbench
        mkdir -p "$lib" "$out/bin"
        $CC -std=c11 -O2 -Wall -Wextra -Werror ${./nix/local-supervisor.c} -o "$lib/wb-local-supervisor"
        cp ${./nix/local.py} "$lib/local.py"
        cp ${./nix/local_dirs.py} "$lib/local_dirs.py"
        makeWrapper ${pkgs.python3}/bin/python3 "$out/bin/workbench-local" \
          --add-flags "-I $lib/local.py" \
          --prefix PATH : ${pkgs.lib.makeBinPath [ workbench edwind pkgs.bashInteractive ]} \
          --suffix PATH : ${pkgs.xdg-utils}/bin \
          --set WB_WEB_ROOT ${workbench-web} --set WB_EDWIN_WEB_ROOT ${edwin-web}
      '';
      # What a release profile holds (N-12): the binaries, the web root and the commit they came from.
      release = pkgs.runCommand "workbench-release" { } ''
        mkdir $out
        ln -s ${workbench}/bin $out/bin
        ln -s ${workbench-web} $out/web
        echo ${self.rev or self.dirtyRev or "unknown"} > $out/rev
        echo ${toString self.lastModified} > $out/lastModified
      '';
    in
    {
      apps.${system}.default = {
        type = "app";
        program = "${workbench-local}/bin/workbench-local";
      };

      packages.${system} = {
        default = workbench;
        inherit
          edwin-web
          edwind
          workbench
          workbench-local
          workbench-web
          vendor
          release
          ;
        # The scripted ACP agent the VM, ui and conformance checks register as `stub`.
        fake-acp = workbench.fake;
      };

      # lib.adapterCheck { pkgs, agents }: a check that runs real ACP adapters against a real
      # wb-hub, offline and initialize-only (nix/adapter-check.nix). For the consumer's flake.
      lib.adapterCheck = args: import ./nix/adapter-check.nix ({ inherit edwind; } // args);

      nixosModules.workbench = import ./nix/module.nix self;
      nixosModules.default = self.nixosModules.workbench;

      checks.${system} = import ./nix/checks.nix {
        inherit
          pkgs
          self
          edwin
          edwind
          edwin-web
          workbench
          workbench-local
          workbench-web
          ;
      };

      # edwind on PATH and edwin-web as WB_EDWIN_WEB_ROOT for tests/harness.py, and WB_EDWIND_MAIN for
      # wb-cli's tests. Against a local edwin checkout: nix develop --override-input edwin git+file:///path/to/edwin.
      devShells.${system}.default = pkgs.mkShell {
        inputsFrom = [ workbench ];
        WB_EDWIND_MAIN = "${edwind}/share/edwin/server/launch.mts";
        WB_EDWIN_WEB_ROOT = "${edwin-web}";
        packages = with pkgs; [
          edwind
          clippy
          rustfmt
          rust-analyzer
          esbuild
          nodejs
          python3
          caddy
        ];
      };
    };
}

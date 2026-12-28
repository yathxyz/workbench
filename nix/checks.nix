# `package` tests the workspace in release; `debug-tests` also exercises the hub's debug-only hooks.
# The harness registers wb-fake-acp (the package's `fake` output) as its `stub` agent, so every check that
# starts it has that output on PATH; edwin-web also supplies the mounted Workbench console.
{
  pkgs,
  self,
  edwin,
  edwind,
  edwin-web,
  workbench,
  workbench-local,
  workbench-web,
}:
let
  inherit (pkgs) lib;
  tests = lib.fileset.toSource {
    root = ../tests;
    fileset = ../tests;
  };
  # The address suite lifts the page's address functions and TextDoc into its generated-board VM.
  addressTree = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../tests/address.test.mts
      ../tests/address-seeds.json
      ../web/pages/address.ts
      ../web/pages/text-doc.ts
    ];
  };
  # Everything tsc reads (the typecheck check).
  typed = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      (lib.fileset.difference ../web (lib.fileset.maybeMissing ../web/vendor))
      ../tests
      ../tools/vendor-entry.js
      ../tools/strip.mts
      ../docs/DESIGN.md
      ../crates/wb-proto/tests/fixtures/design-policies.json
      ../crates/wb-web/src/number/said.json
    ];
  };
  # fast-check for the address properties and the TypeScript tools: dev dependencies pinned in
  # tools/package-lock.json (R15.1), installed from the lock with no scripts, as nix/vendor.nix does.
  devDeps = pkgs.stdenv.mkDerivation {
    pname = "workbench-dev-deps";
    version = (lib.importJSON ../tools/package.json).version;
    src = lib.fileset.toSource {
      root = ../tools;
      fileset = lib.fileset.unions [
        ../tools/package.json
        ../tools/package-lock.json
      ];
    };
    npmDeps = pkgs.callPackage ./npm-deps.nix { };
    npmFlags = [ "--ignore-scripts" ];
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.importNpmLock.npmConfigHook
    ];
    dontBuild = true;
    installPhase = ''
      mkdir -p $out
      cp -r node_modules $out/
    '';
  };
  chromiumEnv = {
    WB_PLAYWRIGHT = "${pkgs.playwright-driver}/index.mjs";
    # Chromium and its headless shell; the default launch uses the headless shell.
    PLAYWRIGHT_BROWSERS_PATH = pkgs.playwright-driver.browsers.override {
      withFirefox = false;
      withWebkit = false;
    };
    PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
    # Fallback fonts only: the page must render with the fonts wb-web serves.
    FONTCONFIG_FILE = pkgs.makeFontsConf { fontDirectories = [ pkgs.liberation_ttf ]; };
  };
  uiCheck =
    name: sections: prefix:
    pkgs.runCommand name
      (chromiumEnv // {
        # The sections have time limits, which a slow or busy remote builder misses.
        requiredSystemFeatures = [ "benchmark" ];
        nativeBuildInputs = [
          pkgs.nodejs
          pkgs.python3
          pkgs.bashInteractive
          pkgs.coreutils
          pkgs.caddy
          workbench
          workbench.fake
          edwind
        ];
        WB_HARNESS = "${tests}/harness.py";
        WB_WEB_ROOT = "${workbench-web}";
        WB_EDWIN_WEB_ROOT = "${edwin-web}";
        WB_UI_PREFIX = if prefix then "1" else "0";
      })
      ''
        export HOME=$TMPDIR BASH=${pkgs.bashInteractive}/bin/bash WB_UI_SHOTS="$out"
        mkdir -p "$WB_UI_SHOTS"
        node ${tests}/ui.mts "$WB_WEB_ROOT" ${lib.escapeShellArgs sections}
      '';
in
{
  package = workbench;

  debug-tests = workbench.overrideAttrs (_: {
    pname = "workbench-debug-tests";
    outputs = [ "out" ];
    dontBuild = true;
    cargoCheckType = "debug";
    cargoTestFlags = [ "--package=wb-hub" ];
    preCheck = "export BASH";
    installPhase = "touch $out";
    postInstall = "";
  });

  clippy = workbench.overrideAttrs (old: {
    pname = "workbench-clippy";
    outputs = [ "out" ];
    nativeBuildInputs = old.nativeBuildInputs ++ [ pkgs.clippy ];
    buildPhase = ''
      runHook preBuild
      cargo clippy --workspace --all-targets --offline -- -D warnings
      runHook postBuild
    '';
    doCheck = false;
    requiredSystemFeatures = [ ];
    installPhase = "touch $out";
    postInstall = "";
  });

  fmt =
    pkgs.runCommand "workbench-fmt"
      {
        nativeBuildInputs = [
          pkgs.cargo
          pkgs.rustfmt
        ];
      }
      ''
        cp -r ${workbench.src} src
        chmod -R u+w src
        cd src
        HOME=$TMPDIR cargo fmt --all --check
        touch $out
      '';

  # Keyboard scenarios against the shipped maps, runtime, browser focus and real UI commands.
  web-keys = uiCheck "workbench-web-keys" [
    "2020"
    "5300"
    "6441"
    "6463"
    "6501"
    "6502"
    "6503"
    "6504"
    "6505"
    "6506"
    "6507"
    "6508"
    "6509"
    "6510"
    "6511"
    "6512"
    "6513"
    "6514"
    "6515"
    "6516"
    "6517"
    "6520"
    "6521"
    "6522"
    "6523"
    "6524"
    "6525"
    "6526"
    "6527"
    "6528"
    "6529"
    "6530"
    "6532"
    "6550"
  ] false;

  # tsc --strict over the TypeScript: the page (web/tsconfig.json and tsconfig.sw.json) and the suites
  # (tests/tsconfig.json). Node and tools/strip.mts only strip the types; this checks them. The page's library
  # types come from the vendored packages (tools/vendor-entry.js).
  # Policy examples agree with the crate fixture here, without making Rust depend on docs.
  typecheck = pkgs.runCommand "workbench-typecheck" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
    cp -r ${typed} src && chmod -R u+w src && cd src
    ln -s ${devDeps}/node_modules tools/node_modules
    for p in web web/tsconfig.sw.json tests; do node tools/node_modules/typescript/bin/tsc -p $p; done
    node --test tests/design-policies.test.mts tests/number.test.mts tests/prompt-state.test.mts
    touch $out
  '';

  # The page's address module against Edwin's scm/address.scm over generated cases.
  edit-address = pkgs.runCommand "workbench-edit-address" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
    export NODE_PATH=${devDeps}/node_modules WB_EDWIN=${edwin}
    node --test ${addressTree}/tests/address.test.mts
    touch $out
  '';

  # tests/test_daemon.py over the harness: real wb-hub, wb-web and Caddy, as in `security`.
  conformance =
    pkgs.runCommand "workbench-conformance"
      {
        requiredSystemFeatures = [ "benchmark" ];
        nativeBuildInputs = [
          pkgs.python3
          pkgs.bashInteractive
          pkgs.coreutils
          pkgs.git
          pkgs.caddy
          workbench
          workbench.fake
          edwind
        ];
        WB_EDWIN_WEB_ROOT = "${edwin-web}";
      }
      ''
        export HOME=$TMPDIR BASH=${pkgs.bashInteractive}/bin/bash
        python3 -I ${tests}/test_daemon.py --web-root ${workbench-web}
        touch $out
      '';

  # Real wb-hub and wb-web behind a real Caddy on loopback; sockets stay under $TMPDIR (/build).
  security =
    pkgs.runCommand "workbench-security"
      {
        requiredSystemFeatures = [ "benchmark" ];
        nativeBuildInputs = [
          pkgs.python3
          pkgs.bashInteractive
          pkgs.coreutils
          pkgs.caddy
          workbench
          workbench.fake
          edwind
        ];
        WB_EDWIN_WEB_ROOT = "${edwin-web}";
      }
      ''
        export HOME=$TMPDIR BASH=${pkgs.bashInteractive}/bin/bash
        python3 -I ${tests}/test_security.py --web-root ${workbench-web}
        touch $out
      '';

  # tests/ui.mts (the frontend's) in headless Chromium from nixpkgs. It starts the harness from
  # WB_HARNESS and imports Playwright from WB_PLAYWRIGHT. The browser reaches the harness's Caddy
  # through ui.mts's forwarder at the harness's publicOrigin, which accepts only this build's uid.
  # Read-only pages run without an edit socket; editing checks use Edwin frames and edwind from PATH.
  ui = uiCheck "workbench-ui" [ ] false;

  # A separate, focused pass exercises the same UI behind a path-stripping reverse proxy.
  ui-prefix = uiCheck "workbench-ui-prefix" [ ] true;

  # A fresh user launches the exported app in the sandbox. Capture desktop opens without invoking a real desktop.
  local =
    let
      system = pkgs.stdenv.hostPlatform.system;
      python = "${pkgs.python3}/bin/python3";
      localTools = "${workbench-local}/share/workbench";
      opener = pkgs.writeShellScriptBin "xdg-open" ''
        set -eu
        test "$#" -eq 1
        printf '%s\n' "$1" > "$HOME/.opened-url.next"
        mv "$HOME/.opened-url.next" "$HOME/.opened-url"
      '';
      check = pkgs.writeShellScript "check-local-workbench" ''
        set -eu
        export HOME="$TMPDIR/home"
        unset XDG_STATE_HOME
        mkdir -m 700 "$HOME"
        cd "$HOME"
        ${python} -I ${../tests/local_dirs.py} ${localTools}
        ${python} -I ${../tests/local_startup.py} ${localTools}
        ${python} -I ${../tests/local_lifetime.py} ${python} -I ${localTools}/local.py
        ${python} -I ${../tests/local_settings.py} ${localTools} ${self.apps.${system}.default.program}
        export PATH="${opener}/bin:$PATH"
        exec ${pkgs.nodejs}/bin/node ${../tests/ui/local.mts} ${self.apps.${system}.default.program}
      '';
    in
    pkgs.runCommand "workbench-local-check" (chromiumEnv // { requiredSystemFeatures = [ "benchmark" ]; }) ''
      # The Nix sandbox's / may belong to an unmapped UID. Give the fixture a real
      # user-owned root instead of exempting build directories from launcher checks.
      timeout --kill-after=3s 115s ${pkgs.bubblewrap}/bin/bwrap --unshare-user \
        --ro-bind /nix/store /nix/store --ro-bind /etc /etc --ro-bind /bin /bin \
        --ro-bind /proc /proc --dev /dev --perms 01777 --tmpfs /tmp \
        --bind "$TMPDIR" /build --setenv TMPDIR /build --chdir /build ${check}
      touch "$out"
    '';

  # lib.adapterCheck against the stub, so the probe and its plumbing run here too; the real
  # adapters run in the consumer's flake.
  adapters = self.lib.adapterCheck {
    inherit pkgs;
    agents.stub = {
      label = "Stub";
      package = workbench.fake;
      exe = "bin/wb-fake-acp";
    };
  };

  vm = pkgs.testers.runNixOSTest (import ./vm.nix { inherit self; });

  worker-launcher =
    let
      src = lib.fileset.toSource {
        root = ../.;
        fileset = lib.fileset.unions [
          ./worker.py
          ./worker_checkout.py
          ../tests/worker_launcher.py
        ];
      };
    in
    pkgs.runCommand "workbench-worker-launcher" { nativeBuildInputs = [ pkgs.python3 ]; } ''
      python3 -I ${src}/tests/worker_launcher.py
      touch $out
    '';

  # Fail a bad config at evaluation rather than the next hub restart, and check what the unit
  # actually receives in /etc/workbench/hub.json.
  module =
    let
      evaluate =
        extra:
        pkgs.nixos {
          imports = [
            self.nixosModules.workbench
            extra
          ];
          system.stateVersion = lib.trivial.release;
          users.users.alice.isNormalUser = true;
          services.workbench = {
            enable = true;
            user = "alice";
            listenAddress = "192.0.2.2";
            trustedProxy = "192.0.2.1";
            publicOrigin = "https://wb.example.org";
            proxySecretFile = "/run/secrets/workbench-proxy-secret";
            firewall.interface = "wg0";
          };
        };
      badRoot = [ "services.workbench.worktreeRoot must be an absolute path" ];
      badWorker = [ "services.workbench.agentUser must differ" ];
      oauthClient = {
        scope = "workbench.access";
        users = [ "Alice Smith@id.example" ];
        scopes = [ "read" ];
      };
      oidc = {
        introspectionUrl = "https://id.example/oauth2/token/introspect";
        edgeHeader = "X-Workbench-Edge";
        clients."Workbench.CLI" = oauthClient;
      };
      badOidcUrl = [ "services.workbench.api.oidc.introspectionUrl" ];
      edwindFront = workbench: {
        imports = [ edwin.nixosModules.edwind ];
        services.edwind = {
          enable = true;
          user = "alice";
          notesDir = "/home/alice/notes";
          front = {
            enable = true;
            address = "192.0.2.2";
            publicOrigin = "https://edwin.example.org";
            trustedProxy = "192.0.2.1";
            proxySecretFile = "/run/secrets/edwin-proxy-secret";
          };
        };
        services.workbench = lib.recursiveUpdate workbench {
          api.clients.owner = {
            tokenFile = "/run/secrets/workbench-api-owner";
            scopes = [ "read" ];
          };
        };
      };
      expect = {
        valid = [ ];
        ipv6Upstream = [ ];
        configuredRoot = [ ];
        worker = [ ];
        workerIsOwner = badWorker;
        workerIsRoot = badWorker;
        overlappingHomes = [ "services.workbench.agentUser requires its own unprivileged" ];
        workerPrivileges = [
          "services.workbench.agentUser requires gitPackage"
          "services.workbench.agentUser requires its own unprivileged"
          "services.workbench.agentUser must not be a trusted Nix user"
        ];
        relativeRoot = badRoot;
        dotRoot = badRoot;
        parentRoot = badRoot;
        gitDirRoot = badRoot;
        shellName = [ "services.workbench.shells: names" ];
        environmentName = [ "services.workbench.environment and agents" ];
        agentEnvName = [ "services.workbench.environment and agents" ];
        fixedName = [ "services.workbench.environment must not set" ];
        editWebRoot = [ "services.workbench.edit.webRoot is required" ];
        hostName = [ "services.workbench.hosts: names" ];
        hostArgv = [ "services.workbench.hosts.<name>" ];
        readCommands = [ ];
        readName = [ "services.workbench.readCommands: names" ];
        readArgv = [ "services.workbench.readCommands.<name>" ];
        api = [ ];
        apiEventsHost = [ "services.workbench.api.clients.*: the events scope" ];
        apiListen = [ "services.workbench.api must not listen" ];
        oidcOnly = [ ];
        oidcMixed = [ ];
        oidcSameBind = [ "services.workbench.api must not listen" ];
        edwindFrontClash = [ "services.workbench.api.port must differ from services.edwind.front.port" ];
        edwindFrontApart = [ ];
        edwindFrontWildcard = [ ];
        oidcWildcard = [ "services.workbench.api.listenAddress" ];
        oidcNoClients = [ "services.workbench.api.oidc.clients must contain" ];
        oidcInvalid = [
          "services.workbench.api.oidc.introspectionUrl"
          "services.workbench.api.oidc.clients must contain"
          "services.workbench.api.oidc.clients.*.scope"
          "services.workbench.api.oidc.edgeHeader"
        ];
        oidcHttpPrefix = badOidcUrl;
        oidcUserinfo = badOidcUrl;
        oidcFragment = badOidcUrl;
        brain = [ ];
        brainMissingToken = [ "services.workbench.brain.url and brain.tokenFile must be set together" ];
        brainBadOrigin = [ "services.workbench.brain.url must be an absolute HTTP(S) base URL" ];
        brainRelativeToken = [ "services.workbench.brain.tokenFile must be an absolute path string" ];
        brainCardsAlone = [ "services.workbench.brain.cardsUrl needs brain.url" ];
        brainCardsBadOrigin = [ "services.workbench.brain.cardsUrl must be an absolute HTTP(S) base URL" ];
        brainAcknowledge = [ ];
        brainAcknowledgeAlone = [ "services.workbench.brain.acknowledgeTokenFile must be" ];
      };
      systems = lib.mapAttrs (_: evaluate) {
        valid = { };
        ipv6Upstream.services.workbench = {
          listenAddress = lib.mkForce "::1";
          firewall.enable = false;
        };
        configuredRoot.services.workbench.worktreeRoot = "/srv/.worktrees/";
        worker.services.workbench = {
          agentUser = "wb-agent";
          acpJournalBytes = 64 * 1024 * 1024;
          environment.EDITOR = "vi";
          agents.stub = {
            label = "Stub";
            package = workbench.fake;
            exe = "bin/wb-fake-acp";
            args = [ "acp" ];
            env.STUB = "1";
          };
        };
        workerIsOwner.services.workbench.agentUser = "alice";
        workerIsRoot.services.workbench.agentUser = "root";
        overlappingHomes = {
          services.workbench.agentUser = "wb-agent";
          users.users.alice.home = "/var/lib/wb-agent/owner";
        };
        workerPrivileges = {
          services.workbench = {
            agentUser = "wb-agent";
            gitPackage = null;
          };
          users.groups.wheel.members = [ "wb-agent" ];
          nix.settings.trusted-users = [ "@wb-agent" ];
        };
        relativeRoot.services.workbench.worktreeRoot = "worktrees";
        dotRoot.services.workbench.worktreeRoot = "/srv/./wt";
        parentRoot.services.workbench.worktreeRoot = "/srv/wt/..";
        gitDirRoot.services.workbench.worktreeRoot = "/srv/repo/.git/worktrees";
        shellName.services.workbench.shells = {
          bash.paths = [ "/run/current-system/sw/bin/bash" ];
          my_sh.paths = [ "/run/current-system/sw/bin/sh" ];
        };
        environmentName.services.workbench.environment."FOO-BAR" = "x";
        agentEnvName.services.workbench.agents.x = {
          label = "X";
          exe = "/run/current-system/sw/bin/true";
          env."1X" = "x";
        };
        fixedName.services.workbench.environment.SHELL = "/bin/sh";
        editWebRoot.services.workbench.edit.socket = "/run/edwind/edit.sock";
        hostName.services.workbench.hosts."-laptop".argv = [ "/run/current-system/sw/bin/ssh" ];
        hostArgv.services.workbench.hosts.laptop = {
          argv = [ "ssh" ];
          agents.claude.label = "Claude";
        };
        readCommands.services.workbench.readCommands.laptop = [
          "/run/current-system/sw/bin/ssh"
          "laptop"
        ];
        readName.services.workbench.readCommands."-laptop" = [ "/run/current-system/sw/bin/ssh" ];
        readArgv.services.workbench.readCommands.laptop = [ "ssh" ];
        api.services.workbench.api = {
          openFirewall = true;
          clients.owner = {
            tokenFile = "/run/secrets/workbench-api-owner";
            scopes = [
              "read"
              "control"
            ];
          };
          clients.laptop-agents = {
            tokenFile = "/run/secrets/workbench-api-laptop";
            scopes = [ "events" ];
            host = "laptop";
            address = "192.0.2.7";
          };
        };
        apiEventsHost.services.workbench.api.clients.laptop-agents = {
          tokenFile = "/run/secrets/workbench-api-laptop";
          scopes = [ "events" ];
        };
        apiListen.services.workbench = {
          port = 8092;
          api.clients.owner = {
            tokenFile = "/run/secrets/workbench-api-owner";
            scopes = [ "read" ];
          };
        };
        oidcOnly.services.workbench.api = {
          inherit oidc;
          openFirewall = true;
        };
        oidcMixed.services.workbench.api = {
          oidc = (removeAttrs oidc [ "edgeHeader" ]) // {
            introspectionUrl = "http://localhost:9000/introspect";
          };
          clients.reporter = {
            tokenFile = "/run/secrets/workbench-api-reporter";
            scopes = [ "events" ];
            host = "laptop";
          };
        };
        oidcSameBind.services.workbench.api = {
          oidc = oidc // { introspectionUrl = "http://127.0.0.1:8000/introspect"; };
          port = 8090;
        };
        # Edwin's front defaults to 8091; the API's default no longer collides with it.
        edwindFrontClash = edwindFront { api.port = 8091; };
        edwindFrontApart = edwindFront { };
        # Only identical address strings are compared: a wildcard front is not flagged.
        edwindFrontWildcard = lib.recursiveUpdate (edwindFront { api.port = 8091; }) {
          services.edwind.front.address = "0.0.0.0";
        };
        oidcWildcard.services.workbench.api = {
          oidc = oidc // { introspectionUrl = "https://[2001:db8::1]:8443/introspect"; };
          listenAddress = "0.0.0.0";
        };
        oidcNoClients.services.workbench.api.oidc = oidc // { clients = { }; };
        oidcInvalid.services.workbench.api.oidc = oidc // {
          introspectionUrl = "https://[12345::1]/introspect";
          edgeHeader = "Not:A:Header";
          clients."" = oauthClient // { scope = "two words"; };
        };
        oidcHttpPrefix.services.workbench.api.oidc = oidc // { introspectionUrl = "http://localhost.example/introspect"; };
        oidcUserinfo.services.workbench.api.oidc = oidc // { introspectionUrl = "https://user@id.example/introspect"; };
        oidcFragment.services.workbench.api.oidc = oidc // { introspectionUrl = "https://id.example/introspect#fragment"; };
        brain.services.workbench.brain = {
          url = "https://brain.example.org/services/brain/";
          cardsUrl = "http://127.0.0.1:7679";
          tokenFile = "/run/secrets/workbench-brain";
        };
        brainMissingToken.services.workbench.brain.url = "https://brain.example.org";
        brainBadOrigin.services.workbench.brain = {
          url = "https://brain.example.org/v1?query=x";
          tokenFile = "/run/secrets/workbench-brain";
        };
        brainRelativeToken.services.workbench.brain = {
          url = "https://brain.example.org";
          tokenFile = "secrets/workbench-brain";
        };
        brainCardsAlone.services.workbench.brain.cardsUrl = "http://127.0.0.1:7679";
        brainCardsBadOrigin.services.workbench.brain = {
          url = "https://brain.example.org";
          cardsUrl = "127.0.0.1:7679";
          tokenFile = "/run/secrets/workbench-brain";
        };
        brainAcknowledge.services.workbench = {
          projectsDir = "/home/dev/projects";
          coordinator = "Ada";
          coordinatorUnit = "ada-session.service";
          brain = {
            url = "https://brain.example.org";
            tokenFile = "/run/secrets/workbench-brain";
            acknowledgeTokenFile = "/run/secrets/workbench-brain-acknowledge";
          };
        };
        brainAcknowledgeAlone.services.workbench.brain.acknowledgeTokenFile = "/run/secrets/workbench-brain-acknowledge";
      };
      got = lib.mapAttrs (
        _: sys:
        map (a: a.message) (
          lib.filter (a: !a.assertion && lib.hasPrefix "services.workbench" a.message) sys.config.assertions
        )
      ) systems;
      hubJson = sys: sys.config.environment.etc."workbench/hub.json".source;
      webJson = sys: sys.config.environment.etc."workbench/web.json".source;
      off = systems.valid.config;
      on = systems.worker.config;
      account = on.users.users.wb-agent;
      socket = on.systemd.sockets.workbench-worker.socketConfig;
      service = on.systemd.services."workbench-worker@".serviceConfig;
      # Invalid option types raise evaluation errors rather than NixOS assertion messages.
      rejectsClient =
        overrides:
        let
          sys = evaluate {
            services.workbench.api.oidc = oidc // { clients.test = oauthClient // overrides; };
          };
        in
        !(builtins.tryEval (builtins.deepSeq sys.config.services.workbench.api.oidc.clients.test true)).success;
      matches = lib.mapAttrs (
        case: prefixes:
        lib.length got.${case} == lib.length prefixes
        && lib.all (p: lib.any (lib.hasPrefix p) got.${case}) prefixes
      ) expect;
    in
    assert !(off.systemd.sockets ? workbench-worker);
    assert !(off.systemd.services ? "workbench-worker@");
    assert !(off.environment.etc ? "workbench/worker.json");
    assert account.isSystemUser && account.group == "wb-agent" && account.extraGroups == [ ];
    assert account.createHome && account.home == "/var/lib/wb-agent" && account.homeMode == "700";
    assert on.users.users.alice.extraGroups == off.users.users.alice.extraGroups;
    assert socket.Accept && socket.SocketUser == "alice" && socket.SocketMode == "0600";
    assert socket.ListenStream == "/run/workbench-worker/agent.sock";
    assert service.User == "wb-agent" && service.Group == "wb-agent" && service.NoNewPrivileges;
    assert service.ProtectHome && service.ProtectSystem == "strict" && service.PrivateTmp && service.PrivatePIDs;
    assert service.ReadWritePaths == [ account.home ];
    assert service.KillMode == "control-group" && service.TimeoutStopSec == 2;
    # The web reads the files of the worker's sessions over the socket only.
    assert lib.elem account.home (lib.toList on.systemd.services.workbench-web.serviceConfig.InaccessiblePaths);
    # A deploy ends no session.
    assert !on.systemd.services."workbench-worker@".restartIfChanged;
    assert !on.systemd.services.workbench-hub.restartIfChanged;
    assert !(lib.any (lib.hasPrefix "brain-token:") off.systemd.services.workbench-web.serviceConfig.LoadCredential);
    assert
      lib.elem "brain-token:/run/secrets/workbench-brain"
        systems.brain.config.systemd.services.workbench-web.serviceConfig.LoadCredential;
    assert lib.all rejectsClient [
      { users = [ ]; }
      { users = [ "" ]; }
      { scopes = [ ]; }
      { scopes = [ "events" ]; }
    ];
    assert systems.oidcOnly.config.systemd.services.workbench-web.serviceConfig.LoadCredential
      == off.systemd.services.workbench-web.serviceConfig.LoadCredential;
    assert lib.hasInfix "--dport 8092 -j nixos-fw-accept" systems.oidcOnly.config.networking.firewall.extraCommands;
    assert !(lib.hasInfix "--dport 8092 " systems.oidcMixed.config.networking.firewall.extraCommands);
    pkgs.runCommand "workbench-module" { nativeBuildInputs = [ pkgs.jq ]; } (
      if lib.all lib.id (lib.attrValues matches) then
        ''
          jq -e 'has("worktreeRoot") or has("agentWorker") | not' ${hubJson systems.valid}
          jq -e '.worktreeRoot == "/srv/.worktrees/"' ${hubJson systems.configuredRoot}
          jq -e '.agentWorker == {root: "/var/lib/wb-agent/work", socket: "/run/workbench-worker/agent.sock"}' ${hubJson systems.worker}
          jq -e '.acpJournalBytes == 67108864' ${hubJson systems.worker}
          jq -e 'has("workerSocket") | not' ${webJson systems.valid}
          jq -e '.workerSocket == "/run/workbench-worker/agent.sock"' ${webJson systems.worker}
          jq -e '.listen == "[::1]:8090"' ${webJson systems.ipv6Upstream}
          jq -e 'has("readCommands") | not' ${webJson systems.valid}
          jq -e '.readCommands == {laptop: ["/run/current-system/sw/bin/ssh", "laptop"]}' ${webJson systems.readCommands}
          jq -e 'has("brain") | not' ${webJson systems.valid}
          jq -e '.brain == {url:"https://brain.example.org/services/brain/", cardsUrl:"http://127.0.0.1:7679", tokenFile:"/run/credentials/workbench-web.service/brain-token"}' ${webJson systems.brain}
          jq -e 'has("api") | not' ${webJson systems.valid}
          jq -e '(.api | has("oidc") | not) and (.api.clients.owner.tokenFile == "/run/credentials/workbench-web.service/api-owner")' ${webJson systems.api}
          jq -e --argjson oidc ${lib.escapeShellArg (builtins.toJSON oidc)} '.api == {listen:"192.0.2.2:8092", clients:{}, oidc:$oidc}' ${webJson systems.oidcOnly}
          jq -e '(.api.oidc | has("edgeHeader") | not) and .api.clients.reporter.host == "laptop"' ${webJson systems.oidcMixed}
          jq -e '
            .root == "/var/lib/wb-agent/work" and .git == "/etc/workbench/bin/git"
            and .shell == "/run/current-system/sw/bin/bash"
            and (.web | startswith("/nix/store/") and endswith("/bin/wb-web"))
            and .agents.stub == {argv:["/etc/workbench/agents/stub/bin/wb-fake-acp", "acp"], env:{STUB:"1"}}
            and .env.EDITOR == "vi"
            and (.env.PATH | contains("/var/lib/wb-agent/.nix-profile/bin") and (contains("alice") | not))
          ' ${on.environment.etc."workbench/worker.json".source}
          touch $out
        ''
      else
        ''
          echo ${lib.escapeShellArg (builtins.toJSON got)}
          exit 1
        ''
    );
}

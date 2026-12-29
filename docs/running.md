# Running Workbench

The flake builds for `x86_64-linux`; the hub, web server and Edwin are ordinary user processes, not clients of systemd.
The hub owns shells and agents; restarting only `wb-web` preserves those sessions.

## Single-user machine

From a checkout with Nix flakes enabled:

```sh
nix run .                         # opens the board in the default browser
nix run . -- --state-dir "$HOME/my-board" --no-open  # print the one-time link only
```

The launcher prints a one-time sign-in URL and asks the desktop to open it; use `--no-open` to open the link yourself.
`nix run .#workbench-local` runs the same launcher; `nix run .#workbench` runs the `wb` client.
No install, unit, proxy or identity provider is required. The link grants a shell as you: do not share it, capture stdout in public logs, or forward the listener.
The first successful exchange redirects to `/`; all later requests, including WebSocket upgrades, require that launch’s HttpOnly, SameSite=Strict, host-only session cookie.
An unused link and a signed-in browser stop working when the launch ends. Restart to issue a new link.

| Local option | Effect |
|---|---|
| `--state-dir DIR` | Owner-only directory (0700), created if absent; default `${XDG_STATE_HOME:-$HOME/.local/state}/workbench-local`. It holds `boards/<host>.json` and its scope, `notes`, daemon state in `hub`, `web`, `edit`, and Edwin’s `edwin-config`. Reuse it across starts. |
| `--listen-address IP`, `--port N` | Use `127.0.0.1` (default) or `::1` as the primary address. Both supported loopback families must reserve the same port before the launcher prints a link. Omit the port or use `0` for a kernel-assigned port; request a nonzero port only if needed. |
| `--no-open` | Skip the desktop opener; stdout still receives the one-time URL. Use this on headless machines. |
| `--host NAME` | Logical host / board file stem, default machine hostname; use a stable name when moving a board. |
| `--agents FILE` | Optional JSON object in `hub.json`'s `agents` format (`label`, absolute `argv`, optional non-secret `env` per name); default no adapters. |
| `--brain-url URL`, `--brain-token-file FILE`, `--brain-cards-url URL`, `--brain-allow-http` | Optional, the first two together: second-brain behind Tasks, Records and Agents, and its helper `cards` behind Review, as `brain.{url,tokenFile,cardsUrl}` does for a served Workbench. The URL is an HTTP(S) base URL with a host and without credentials, query or fragment. Plain HTTP is accepted to a loopback host; to any other host only with `--brain-allow-http`, which prints a warning because the token travels in clear. (The served module accepts plain HTTP to any host without such a flag.) Without them the second-brain views report second-brain as not configured. |
| `--agent-hub-url URL`, `--agent-hub-token-file FILE`, `--agent-hub-steer` | Optional, together: edwind's `agentHub`, the Workbench API that Edwin's agent-session views read (edwind's token rule: 64 lowercase hex characters). HTTPS, or plain HTTP only to a loopback host. `--agent-hub-steer` lets Edwin steer those sessions, including answering permission requests. |

A token is given only as a file path, never as a value. The launcher refuses to start unless the path is absolute, without a trailing slash or empty component, and names a regular file (not a symlink) that you own, with no group or other read or write bits (`chmod 600`), in a directory that others cannot write to unless it is sticky.
The daemons reopen the path later, so this check guards against mistakes; it is not a guarantee about the file they read.
The launcher checks only the file's metadata and writes the path into the generated config; wb-web reads the second-brain token and edwind the agent-hub token, each time they need it. The second-brain token file is also added to edwind's refused paths, and edwind protects its own agent-hub token file.

Each launch uses a new random `wb-….localhost` hostname, **even at a fixed port**: cookies belong to hosts, not ports, and tabs on one origin share cookies. Use the hostname as printed.
Board files and notes persist; browser-origin preferences do not carry over to the new host.
The launcher atomically writes independent random sign-in and session secrets to `local-secret` (0600) inside the locked state directory; `wb-web` atomically empties that file before serving.
The desktop opener receives a private local HTML file, never the secret in its command line.
Sockets, the handoff and generated JSON live in a 0700 runtime directory under `XDG_RUNTIME_DIR` or `${TMPDIR:-/tmp}`; keep this parent path short for Unix sockets.
State/runtime paths cannot traverse symlinks or directories another user can replace. Ancestors must belong to you or root; a trusted sticky temp parent such as `/tmp` is allowed.
The launcher supplies packaged Bash, `wb`, `WB_SOCKET`, `WB_EDIT_SOCK` and the matching Edwin runtime. Startup probes have a 3-second deadline each and a 45-second total startup budget.
The local front forbids service-worker installation and sends `no-store`; a disconnected browser cannot get an offline copy of the shell from this launch.
Ctrl-C stops daemons and live sessions but preserves saved state; per-daemon Linux guardians also stop and reap detached session children if the launcher dies.
Shells run as the invoking UID with its `HOME`, without the NixOS unit restrictions; edwind permits file editing in that home and in `notes`, excluding the protected paths below.
Low-level `wb-web --config PATH --local` requires explicit `socket`, `hubSocket`, loopback `listen`, a matching launch hostname and port in `publicOrigin`, and an owner-only 0600 `localSecretFile` containing two fresh 64-character lowercase hex lines (sign-in key, then session value).
A second start with that file fails until it is provisioned with a fresh pair.
It refuses served proxy settings and a separate `api` listener. The peer, request target, Host and Origin checks apply before sign-in or cookie admission.
There is no unauthenticated non-loopback override.
The older `tests/harness.py --dogfood` uses private temporary state and a secret-injecting Caddy on a Unix socket with SSH forwarding; it is not the local launcher.

## Served behind sign-in

Import `workbench.nixosModules.workbench` into the serving machine’s NixOS configuration and set `services.workbench` as in [README → Deploy](../README.md#deploy).
Set `enable`, an existing `user`, non-wildcard IP `listenAddress`, `trustedProxy` (the proxy’s actual upstream source IP), `publicOrigin` (browser scheme and authority only), and `proxySecretFile` (absolute file path, 64 lowercase hex characters, e.g. from `openssl rand -hex 32`).
Use an existing private secret file outside the Nix store, readable by root; give the proxy the same value independently.
`port` defaults to 8090; `firewall.enable` defaults to true and requires `firewall.interface` and IPv4 iptables.
For IPv6 or nftables disable the module firewall and restrict upstream access yourself.
Run `sudo nixos-rebuild switch` with that configuration; `workbench-hub.service` and `workbench-web.service` are wanted at boot.
After changing hub settings, explicitly restart `workbench-hub` at a session boundary; deployment intentionally does not restart it.

For editable pages, run the matching `edwind` as the same user, set `edit.socket` to its private edit socket and `edit.webRoot` to the matching `edwin-web` package; without these pages are read-only.
Give edwind the same `notesDir`, host, `hubSocket` and `webSocket` as Workbench; `edit.setEditor` (default true) exports `EDITOR`, `VISUAL` and `WB_EDIT_SOCK` inside interactive cards.
On NixOS import `workbench.inputs.edwin.nixosModules.edwind` alongside the Workbench module and add, with `config` and `pkgs` in scope:

```nix
services.edwind = {
  enable = true;
  inherit (config.services.workbench) user notesDir host;
  package = workbench.packages.${pkgs.stdenv.hostPlatform.system}.edwind;
  hubSocket = "/run/workbench-hub/hub.sock";
  readOnlyPaths = [ "-${config.services.workbench.boardsDir}" ];
};
services.workbench.edit = {
  inherit (config.services.edwind) socket;
  webRoot = workbench.packages.${pkgs.stdenv.hostPlatform.system}.edwin-web;
};
```

Create the notes directory and edwind state directory owned by the configured user before starting the units (see the tmpfiles example in [`nix/vm.nix`](../nix/vm.nix)).
`host` defaults to `networking.hostName` and names the board (`[A-Za-z0-9][A-Za-z0-9._-]*`); it is not the public DNS name.
Set `boardsDir` and `notesDir` for other board and note locations (defaults below); keep writable directories within the unit’s writable mount or configure its `ReadWritePaths`.

Put authentication **before** the upstream, including assets and WebSocket handshakes; never rely on the secret header to authenticate the human.
Example Caddy site (replace the hostname, upstream address and mount; supply `WB_PASSWORD_HASH` from `caddy hash-password` and `WB_PROXY_SECRET` to Caddy’s environment):

```caddyfile
board.example.org {
    basic_auth {
        owner {$WB_PASSWORD_HASH}
    }
    redir /desk /desk/ 308
    handle_path /desk/* {
        reverse_proxy 192.0.2.2:8090 {
            header_up -Authorization
            header_up X-Workbench-Proxy-Secret {env.WB_PROXY_SECRET}
        }
    }
}
```

Open `https://board.example.org/desk/`; for `/` remove `redir` and replace `handle_path /desk/*` with `handle`.
An existing OIDC sign-in gate can replace `basic_auth`; preserve `Host` and `Origin`, overwrite (do not append) the secret, and strip only the chosen prefix on a whole path boundary for both HTTP and upgrades.
Do not put the prefix or a default `:80`/`:443` in `publicOrigin`.
Serve only mutually trusted applications on the same origin: a mount is not a browser security boundary.

## Deployment assumptions and knobs

- **NixOS module** (`nix/module.nix`): `users.users.<user>.home` and group, not `/home/<user>`; state under `<home>/.local/state/workbench/{hub,web}`, boards `<home>/work/boards/<host>.json`, notes `<home>/work/roam`.
- Units use `workbench.slice`, `/etc/workbench/{hub,web}.json`, `/run/workbench-hub/hub.sock`, `/run/workbench-web/web.sock` and `/run/credentials/workbench-web.service/{proxy-secret,api-*,brain-token}`; credentials are loaded by systemd, not built into the app.
- `package`, `webPackage` or optional `releaseProfile` select binaries/assets; `workbench-release-profile.service` runs only for that profile. `logLevel` sets `RUST_LOG`.
- `shells` searches `/etc/profiles/per-user/<user>/bin` and `/run/current-system/sw/bin` for bash (default), fish, nu and zsh; `defaultShell`, `environment`, `agents` and `hosts` configure child commands. Packaged agents and Git use stable links in `/etc/workbench/{agents,bin}`.
- Module child paths assume Nix profiles (`~/.nix-profile`, `~/.local/state/nix/profile`, `/nix/var/nix/profiles/default`, system and per-user profiles), `/run/wrappers/bin`, `/etc/{xdg,zoneinfo}`, system locale and terminfo. Its units hide `/run/user` from shells and protect `~/.ssh`, `~/.config/systemd` and `~/.local/share/systemd`.
- `gitPackage`, `worktreeRoot` and `acpJournalBytes` control optional worktrees and journal retention. Only `agentUser` creates a worker account at `/var/lib/<agentUser>` with clones under `work`, `/run/workbench-worker/agent.sock`, `workbench-worker.socket` and `workbench-worker@.service`; not required for serving the UI.
- Worker tracking in `wb-hub/src/acp/worker_unit.rs` expects `/sys/fs/cgroup/workbench.slice/workbench-worker@*.service`; the worker uses `/etc/workbench/worker.json` and the system Bash. These paths do not apply to ordinary local agent children.
- `api.{listenAddress,port,openFirewall,clients,oidc}` configures the separate private `/v1` listener (default port 8092, off without clients or OIDC; evaluation fails if it shares an address and port with an enabled `services.edwind.front`, whose default is 8091). Introspection allows HTTP only for `localhost`/`127.0.0.1`. `attachCommand`, `readCommands` and `brain.{url,tokenFile}` are optional; no agent, second-brain or identity provider address is built in.
- **Standalone binaries:** `wb-hub --config PATH` and `wb-web --config PATH` read JSON once; all state, asset, board, note and Unix socket paths are configurable. `wb` defaults to the module web socket (`WB_SOCKET`) and `/run/edwind/edit.sock` (`WB_EDIT_SOCK`). Unix socket pathnames must fit in 107 bytes; the hub uses `HOME`, `USER` and `LOGNAME`, Linux PTYs and `/proc`. Host metrics read `/proc`; the optional unit listing calls `systemctl`, not a requirement for the board.
- **Browser:** [`host-audit.md`](host-audit.md) inventories the URL producers by file: document-relative assets and API/WS, scoped manifest/service worker/storage, matched Edwin console, explicit folder URLs, artifact/CDN and user-opened links. SVG/HTML namespaces and package download URLs are not deployment hosts. Secure-context features need HTTPS or trusted loopback.
- **Fixtures, not defaults:** `tests/harness.py`, `tests/caddy/`, `nix/{checks,vm}.nix`, Rust test modules and README/design examples contain loopback, documentation addresses, sample users/homes/units and ports. `module` checks generated configuration, `security` exercises the proxy floor and Unix sockets, `ui` and `ui-prefix` exercise root and stripped-prefix browser deployments.

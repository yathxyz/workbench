# Workbench

A browser canvas of terminal and agent cards for one user on one host.

- **wb-hub** owns the PTYs and the ACP agent processes. It runs as the user, holds no secrets
  and is never restarted by a deploy, so sessions outlive the web front.
- **wb-web** serves the single-page app and relays browser WebSockets to the hub. In a served
  deployment it checks the proxy's address and secret, Host and Origin. The optional `/v1` API
  has its own listener. Restarting wb-web never ends a session.
- **wb** is the CLI that agents inside cards use to drive the board.

On a trusted single-user Linux machine, **`nix run .`** starts the complete application on loopback.
It opens the board and prints a one-time sign-in link. `--no-open` skips the desktop opener. No system service or reverse proxy is needed. Never share the link or forward the listener.
For a served installation, the proxy authenticates the human and wb-web authenticates the proxy.
See [Running Workbench](docs/running.md) for state directories, ports, sign-in, an optional second-brain or agent hub for the local launcher, and path-prefix deployment.

[docs/DESIGN.md](docs/DESIGN.md) is the full design: protocol, threat model, units and tests.

Pages are [Edwin](https://github.com/yathxyz/edwin) frames: edwind, Edwin's text daemon, owns every text buffer, and
the page serves Edwin's frame runtime at `/edwin/`. Edwin is the flake input `edwin`; a path written `edwin/…` in
this repository's documents and comments is a path in that repository.

## Build

Requires Nix with flakes, on x86_64-linux.

```sh
nix build .#workbench       # wb-hub, wb-web and the wb client
nix build .#workbench-web   # the web root (SPA, the vendored terminal bundle and Edwin's frame runtime)
nix develop                 # cargo, clippy, rustfmt, esbuild, python3, caddy, edwind (and WB_EDWIND_MAIN)
nix flake update edwin      # move to Edwin's newest commit
```

Against a local Edwin checkout, add `--override-input edwin git+file:///path/to/edwin` to any of these.

## Test

```sh
cargo test --workspace      # in nix develop: wb-cli's tests start the edwind of WB_EDWIND_MAIN
nix flake check -L          # package, debug-tests (hub), clippy, fmt, security (end to end), vm (needs KVM), and Edwin's own checks
```

The JavaScript is TypeScript (erasable syntax only, `tsc --strict`, the flake check `typecheck`). Node 24 runs the
`.mts` suites as they are. Both builds bundle `web/app.ts` into the classic `app.js` with the esbuild pinned in `tools/package-lock.json`.
The adjacent `app.js.map` links browser stack locations back to the original TypeScript, including its source text.
`bridge.js` and `sw.js` stay separate, with types stripped and source positions preserved. In `nix develop`, `WB_EDWIN_WEB_ROOT` points to the Edwin runtime copied into the web build. To build directly from a checkout:

```sh
(cd tools && npm ci --ignore-scripts)
for p in web web/tsconfig.sw.json tests; do tools/node_modules/.bin/tsc -p $p; done
node tools/strip.mts --web web /tmp/web-root
```

`tests/harness.py` starts wb-hub, edwind, wb-web and a test Caddy with temporary configuration and
prints their addresses as one JSON line. Pass `--no-edit` to omit the edit socket and see pages read-only:

```sh
python3 -I tests/harness.py --bin-dir target/debug --web-root "$(nix build --no-link --print-out-paths .#workbench-web)"
```

`tests/perf.mts` walks the app end to end in headless Chromium against the same harness (load, pan and zoom,
drag, type into a shell and a page, flood a shell, the palette, the views, a board of 140 cards) and prints, per
scenario, the JavaScript and browser time, the slowest input events with their handler time, long animation frames
with the scripts in them, and the functions with the most self time. It also checks the behaviour it walks through;
timings never fail it. `--profiles DIR` keeps each scenario's CPU profile for DevTools:

```sh
WB_PLAYWRIGHT=<playwright>/index.mjs WB_HARNESS=tests/harness.py node tests/perf.mts "$(nix build --no-link --print-out-paths .#workbench-web)"
```

The test Caddy adds the proxy secret to every request it forwards, so it listens only on a unix
socket in the harness's private temporary directory (`caddySocket` in the JSON line), never on
TCP. For shells in your real home directory, add `--dogfood`. On a trusted single-user browser
machine, run the SSH forwarding command printed by the harness, then open the printed `caddy` URL.
`kill -HUP <harness pid>` restarts wb-web while the shells keep running.

## Deploy

**Before upgrading from a version with media cards:** Remove `services.workbench.media.providers` from your NixOS configuration, even if it is set to `{}`. The option no longer exists, so leaving it defined prevents evaluation. If you maintain `/etc/workbench/web.json` yourself, remove the entire top-level `media` key before restarting wb-web. Even `"media": null` is an unknown field and prevents startup.

The flake exports `nixosModules.workbench`. A minimal configuration:

```nix
{
  imports = [ workbench.nixosModules.workbench ];
  services.workbench = {
    enable = true;
    user = "alice";
    listenAddress = "192.0.2.2";              # the interface the proxy reaches
    trustedProxy = "192.0.2.1";               # the only accepted source address
    publicOrigin = "https://wb.example.org";  # what the browser sees
    proxySecretFile = "/run/secrets/workbench-proxy-secret";  # 64 lowercase hex characters
    firewall.interface = "wg0";
  };
}
```

The proxy must set (not append) the header `X-Workbench-Proxy-Secret` on every upstream
request. With Caddy, read the value from the process environment at request time:

```
reverse_proxy 192.0.2.2:8090 {
	header_up X-Workbench-Proxy-Secret {env.CADDY_UPSTREAM_SECRET_WORKBENCH}
}
```

Terminal cards are interactive non-login shells of the configured user. They run with
`NoNewPrivileges`, without access to `/run/user`, and with `~/.ssh` and the user's systemd unit
directories read-only. These are guard-rails, not a sandbox: a card can do what the user can.

### Let a phone app or CLI use the agents API

The optional `/v1` listener accepts static tokens for mesh clients and can also accept [Kanidm](https://kanidm.github.io/kanidm/stable/integrations/oauth2.html) access tokens.
Add this to the configuration above, replacing the provider, OAuth client ID and username:

```nix
services.workbench.api = {
  listenAddress = "192.0.2.2";
  openFirewall = true; # only on firewall.interface (wg0 above)
  oidc = {
    introspectionUrl = "https://idm.example.org/oauth2/token/introspect";
    edgeHeader = "X-Workbench-Edge";
    clients.workbench-cli = {
      scope = "workbench_access";
      users = [ "alice@example.org" ];
      scopes = [ "read" ];
    };
  };
};
```

In Kanidm, map `workbench_access` to the authorized group for `workbench-cli` and have the app request that scope.
Send the resulting **access token** as `Authorization: Bearer <token>`; both the token's group-granted scope and an exact `username` match are required.
`read` lets this app inspect sessions but not steer them; grant `control` separately if needed.

Keep the API port (default 8092) private: **the only public path to it must be through a TLS reverse proxy that sets the marker on every upstream request, overwriting any value supplied by the caller**.
For example, route a separate public API hostname with Caddy:

```
api.example.org {
    reverse_proxy 192.0.2.2:8092 {
        header_up X-Workbench-Edge 1
    }
}
```

The marker is not a secret: its presence disables static tokens, even if a caller knows one.
Direct requests on the private network without the marker can use either configured method; leave existing `api.clients` in place for mesh reporters.
See [API authentication](docs/DESIGN.md#381-the-api-listener-wb-web) for caller identity, caching, revocation and failure responses.

### Agent session history

The hub limits each `acp/<sid>.jsonl` journal to 32 MiB by default.
Set `services.workbench.acpJournalBytes` to change it; restart the hub at a session boundary to apply the limit, including to existing oversized journals.
If an oversized journal cannot be compacted safely, the hub preserves it for reading rather than dropping a pending question; raise the limit and restart, or forget the session.
Compaction keeps session state, pending questions and recent history, not a complete transcript.
`GET /v1/sessions/{sid}/events?since=N` resumes by sequence number; if history before the retained tail was dropped, the response reports `truncated: true` and `from`.
Leave room for the temporary copy during compaction. The limit is per session, not a fleet quota.

On the agents API, `DELETE /v1/sessions/{sid}` forgets the session and removes its journal.
Use `?forget=false` to stop the agent but keep it listed with its history, or use `/v1/sessions/{sid}/epochs/{createdAt}` to guard against deleting a replacement session.
Forget does not remove a managed checkout or invalidate a keyed prompt receipt; forgetting a stopped agent can discard an accepted prompt it never dispatched.

### Run local agents as a separate user

Set `services.workbench.agentUser = "wb-agent";` and restart `workbench-hub` at a session boundary: a deploy intentionally does not restart it.
The default is `null`. With it set, the module creates a system user with a private home at `/var/lib/wb-agent`.
When upgrading a host already using worker sessions, drain its old `workbench-worker@` instances first: older hubs did not record which service owned each checkout.
Every new local ACP session starts in a separate clone of the requested Git checkout; terminals and SSH launches still run as before.
Give the worker its own provider login and Git author identity, not access to the owner's home, credential sockets or `.git`.
Configure adapters at paths the worker can execute, for example with `services.workbench.agents.<name>.package`.

Pass `"worktree": {"branch": "feature/x", "base": "main"}` in the session's spawn request to name the branch and its starting revision.
Without it, the base is the requested checkout's `HEAD` and the branch is `workbench/<sid>-<createdAt>`.
Only committed history is copied, not the owner's dirty files or repository configuration.
Use a standalone owner clone with a private directory (mode `0700`) at or above its root.
The source may have linked worktrees of its own, but must be the main checkout: the transfer refuses linked or nested repositories, shared or redirected Git metadata, and local config outside a small set of clone, tracking and author settings; use a clean owner clone if your usual checkout needs includes, hooks or helpers.
Shallow sources are refused before the hub reserves a branch.
If seeding fails, the hub releases its reservation only if the branch is still at the original commit and not checked out.
To import the session's commits, run this as the hub user **before forgetting the session**:

```sh
wb-hub --config /etc/workbench/hub.json fetch-worker SID
```

The hub validates the full pack and its advertised commit in an empty quarantine before fast-forwarding the recorded branch.
That branch must still exist and must not be checked out in an owner worktree.
An interrupted import's `.workbench-import-*` scratch directory is removed by the next import into that repository once it is older than the Git timeout.
Review the changes before merging or running them.
Do not fetch directly from the worker's directory or add it to `safe.directory`.
Workbench does not recursively remove a worker clone: it may contain uncommitted work or other refs.
After import, remove the clone as the worker and retry **Remove worktree** to clear its record.
This protects the owner from agents, not agents from each other: every session runs as the same worker and can modify another session's checkout, including during its creation.
The worker cannot see the owner's home or host `/run/secrets` and `/run/credentials`, even if those trees appear after launch.
World-readable owner files outside the hidden trees remain readable.
The worker shares the host network namespace: host abstract Unix sockets remain connectable and have no filesystem permissions to protect them.
Services on loopback and the host's other network addresses are reachable from the worker and must authenticate their clients.
Keep owner integrations on pathname sockets in private directories, not abstract sockets.
The module does not grant trusted Nix access; decide separately whether the worker should be allowed to submit builds to the host's Nix daemon.

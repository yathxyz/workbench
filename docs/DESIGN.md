# Workbench: design (v1)

Status: v1 design, 2026-10-11. Workbench runs terminal and AI-agent sessions on a server and presents them as cards on a browser canvas. A long-lived hub process owns the sessions. A restartable web process serves the UI and the API. This document is the binding design for v1: the wire contracts (§3), the component designs (§4-§7), the security model (§8), the test strategy (§9) and the build plan (§10). Where a detail is stated in §3, §3 wins.

References to "the prototype" mean the earlier Python daemon and its single-page frontend, which this design ports and replaces.

Edwin (edwind, its frame runtime and "the edwind spec") lives in its own repository, [github.com/yathxyz/edwin](https://github.com/yathxyz/edwin), which this one takes as the flake input `edwin` (since 2026-10-19). A path written `edwin/…` here is a path in that repository, whose root is the former `edwin/` directory.

**Identifier conventions.**

| Prefix | Meaning |
|---|---|
| `H-n`, `W-n` | Hub (§4) and web (§5) design points |
| `F-An` | Frontend amendments (§6.1) |
| `N-n` | Nix and deploy design points (§7) |
| `T-Sn` | Security regression cases (§9.3) |
| `Nn` | Frontend UI suite checks, run by `tests/ui.mts`. N1-N26 are the baseline checks of that suite; new checks are documented as described in §9.5. |
| `Mn-X` | Build-plan work packages of v1 (§10; the list is in git history) |

---

## 1. Goal and non-goals

**Goal.** Run one Workbench instance on a server that is good enough to use every day with many agent sessions and shells running at once.
- It answers "which session needs me now?" at a glance, including when the tab is not in front of the user.
- Sessions survive restarts of the web daemon without tmux.

**Quality bar:** performance and robustness.
- **Robustness:** no single bad input, slow viewer, full disk, panic or corrupt file takes down more than one session. The hub is never killed by the OOM killer while a child is available instead.
- **Performance:** the backend never sits between the user and their keystrokes:
  - the PTY reader never waits for viewers;
  - replay is bounded;
  - same-page reconnects are lossless and cheap (the byte ring).

  The biggest frontend performance lever is xterm.js level-of-detail rendering. It is out of v1 scope because the frontend is kept as is.

**In scope (v1):**
- hub-owned PTYs and ACP (Agent Client Protocol) agents (claude-agent-acp, codex-acp, omp acp) with elicitation;
- revive after a reboot;
- the existing SPA with its fix list (§6);
- a public origin behind an authenticating reverse proxy;
- the `wb` CLI over a peer-credential socket;
- notes, `sample` and srcdoc artifacts, ported from the prototype, and flashcard review over Brain's cards and reviews;
- nix packaging, a NixOS module and a VM test.

**Non-goals (v1):**
- multi-host and federation (the protocol stays host-aware). **Reversed in stages from 2026-11-17 (§3.8):** there is still one hub, on one host, and it now serves a mesh of hosts: every host reports its agent sessions to it, clients on the mesh steer it over an HTTP API, and it starts agents on the other hosts;
- tmux adoption;
- `/mcp`;
- hub hot-upgrade through the systemd fd store;
- mutating `systemctl` and `sudo`;
- the second artifact origin;
- the full node model (markdown-it, FTS5, event log);
- JSON Canvas boards;
- Web Push to a phone in a pocket;
- per-session cgroups.

---

## 2. Architecture

```
 Browser: desktop tab or phone PWA (Chromium)
   │  https/wss, session cookie issued by the authenticating proxy (SameSite=Lax)
   ▼
 Reverse proxy host ─ Caddy :443 "wb.example.org" ──forward_auth──► OIDC auth proxy ──► OIDC provider
   │       reverse_proxy 198.51.100.2:8090 {
   │         header_up X-Workbench-Proxy-Secret {env.CADDY_UPSTREAM_SECRET_WORKBENCH}                   # sets, overwrites client value
   │         stream_close_delay 5m }                                                   # WebSockets survive Caddy reloads
   │  private link 198.51.100.0/24: 198.51.100.1 ──► 198.51.100.2
   ▼
 Workbench host ─ firewall (iptables nixos-fw): -s 198.51.100.1 -d 198.51.100.2 -p tcp --dport 8090 -j nixos-fw-accept
 ┌──────────────────────────── workbench.slice  MemoryMax=20G CPUWeight=100 TasksMax=8192 ─────────────────────────────┐
 │ workbench-web.service  (User=alice, restarts freely)        workbench-hub.service (User=alice, restartIfChanged=false)│
 │  wb-web: auth floor → static SPA (in memory)                wb-hub: PTY masters + vt100 + byte ring,                 │
 │          /api (board, fs, notes, sample, artifacts)          agent stdio + ACP client, journals,                     │
 │          /pty /acp /rpc relays ── one hub conn per socket ─►  pending requests (first answer wins)                  │
 │          derive(state), attention feed, leader election      hub.sock 0600 + SO_PEERCRED                             │
 │          web.sock 0600 + SO_PEERCRED ◄── wb CLI              children (oom_score_adj 800, NoNewPrivileges):          │
 │          LoadCredential: proxy-secret                        shell -i, claude-agent-acp, codex-acp, omp acp          │
 └──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
 Disk (uid alice): ~/.local/state/workbench/hub/{pty,acp}/…   ~/.local/state/workbench/web/{artifacts,…}
                   ~/work/boards/<host>.json, ~/work/notes
```

**Responsibilities.**
- **The hub holds only what must outlive the web**, and it holds facts, never policy:
  - PTY masters, VT state, snapshots and the byte ring;
  - agent stdio, the ACP client, journals and pending requests;
  - session facts.
- **Everything that changes often lives in the web**, which deploys without ending sessions:
  - auth;
  - HTTP;
  - the board, notes, `sample` and artifacts;
  - the derived display state;
  - the attention feed;
  - leader election.
- **Version skew runs one way.** After a deploy the web is newer than the hub, so every hub protocol change is additive. `hub.stale` tells the user when a hub restart, which ends every session, would pick up hub changes.

**Data flow, one ACP turn.**
1. The browser's `/acp` socket sends `prompt`.
2. wb-web relays `acp.prompt` over that socket's own hub connection.
3. The hub journals `prompt`, then writes `session/prompt` to the agent's stdin.
4. Each `session/update` is appended to the journal, folded into the facts, fanned out as `acp.ev` to every attached connection, and published as `session` to watchers.
5. wb-web derives `state` and pushes `session{…state}` on every `/rpc` socket. That is the attention feed.
6. A `session/request_permission` is journaled and held, and appears in every tab and on the status chip. When the tab is hidden, the service worker shows a notification. The first answer from any tab wins.

---

## 3. Contracts

This section is binding for every work package.

**Conventions.**
- JSON field names are camelCase.
- Message discriminators use the key `t`; enum values are snake_case strings.
- Times are integer milliseconds since the Unix epoch.
- MUST and SHOULD carry their RFC 2119 meaning.

### 3.1 Workspace, crates, toolchain

**Repo layout:**

```
Cargo.toml        [workspace] resolver="3", members=["crates/*"]; [workspace.package] version, edition="2024", rust-version="1.98"
Cargo.lock        committed; nix uses cargoLock.lockFile
crates/wb-proto/  lib: wire types, NDJSON helpers, limits, derive()        deps: serde, serde_json only
crates/wb-hub/    bin wb-hub; [[bin]] wb-fake-acp (src/bin/wb-fake-acp.rs, test-only, never installed to $out/bin)
crates/wb-web/    bin wb-web
crates/wb-cli/    bin wb (std + wb-proto only)
web/              index.html app.ts bridge.ts sw.ts style.css manifest.webmanifest icon.svg, globals.d.ts board.d.ts page.d.ts tsconfig.json tsconfig.sw.json   (app.js bundles the board modules; bridge.js and sw.js are independent scripts; vendor/ and the fonts are generated by nix)
tools/            package.json package-lock.json vendor-entry.js strip.mts
tests/            harness.py wbctl.py test_daemon.py test_security.py ui.mts perf.mts address.test.mts number.test.mts prompt-state.test.mts page-modules.mts tsconfig.json adapter_probe.py address-seeds.json caddy/{live,expired,loginpage}.Caddyfile
nix/              package.nix vendor.nix web.nix module.nix checks.nix vm.nix adapter-check.nix
flake.nix flake.lock   (inputs: nixpkgs, edwin = github:yathxyz/edwin)
```

**wb-proto modules.** Every binary imports these exact names.

| Module | Contents |
|---|---|
| `line` | `encode<T: Serialize>(&T) -> Vec<u8>` (compact JSON + `\n`), `MAX_LINE`, blocking `read_line_capped` for the CLI |
| `hub` | `HubRequest`, `HubMessage`, `SpawnPty`, `SpawnAcp`, `ConfigValue`, `ConfigOption`, `ConfigError`, `AcpOpenReply`, `Resume`, `Summary`, `PtyFacts`, `AcpFacts`, `Fault`, `Exit`, `Pending`, `Last`, `AcpSessionInfo`, `PROTO` |
| `journal` | `JournalEvent { seq, ts, body: EventBody }`, with `EventBody` tagged by `e` |
| `state` | `enum State`, `pub fn derive(&Summary) -> State`, and the table tests that define it |
| `websock` | `WbRequest`, `WbMessage` |
| `limits` | every constant in §3.2.9 |

**Serde rules (all wire types).**
- `#[serde(tag = "t")]`, an explicit `rename` per variant, and `rename_all_fields = "camelCase"`.
- Every tagged receiving enum ends with `#[serde(other)] Unknown`. `ConfigValue` is an untagged string-or-boolean enum.
- **Never** `deny_unknown_fields` on wire types. Config structs may use it.
- ACP payloads are carried as `serde_json::Value` and never re-shaped.

**Dependencies.** Versions verified on crates.io on 2026-10-11, none yanked. Use caret requirements at the minor shown; `Cargo.lock` pins exact versions.

| Crate | Version | Used by | Features / notes |
|---|---|---|---|
| tokio | 1.53.2 | hub, web | `rt-multi-thread, macros, net, io-util, process, signal, time, fs, sync` |
| tokio-util | 0.7.20 | web | `codec`: `LinesCodec::new_with_max_length(MAX_LINE)` for the web's hub connections and web.sock. The hub does not use it: it reads hub.sock and agent stdout with its own tolerant, hand-rolled `read_line_capped`, because a `FramedRead` stream ends after one decoder error. |
| serde / serde_json | 1.0.229 / 1.0.152 | all | `derive` |
| rustix | 1.1.5 | hub, web | hub: `pty, termios, process, fs` (`openpt`, `ioctl_tiocgptpeer`, `ioctl_tiocsctty`, `tcsetwinsize`, `tcgetpgrp`, `kill_process_group`). web: `fs, param, process` (`renameat_with` + `RenameFlags::NOREPLACE`, `statvfs`, `geteuid`) |
| vt100 | 0.16.2, a patched copy (`vendor/README.md`) | hub | VT state, snapshots, capture |
| axum | 0.8.9 | web | `ws, http1, json, query, tokio`, default features off. Path syntax `/{id}`. |
| subtle | 2.6.1 | web | `ConstantTimeEq` |
| reqwest | 0.13.5 | web | `default-features=false, features=["rustls","json","stream"]`. aws-lc-sys 0.45.0 uses its cc builder, so no cmake is needed. |
| futures-util | 0.3.34 | web | |
| regex | 1.13.1 | web | notes parsers |
| uuid | 1.28.0 | web | `v5` only, for bit-exact node ids |
| sha2 | 0.11.0 | web | static ETags, artifact versions |
| tracing / tracing-subscriber | 0.1.44 / 0.3.23 | hub, web | `fmt` to stderr (journald) |
| anyhow | 1.0.104 | bins | binary edges only |
| libc | 0.2.190 | hub | restore `SIGCHLD` to `SIG_DFL` before starting Tokio |
| agent-client-protocol-schema | =1.11.0 | hub dev-dep | `default-features=false`, round-trip conformance |
| tokio-tungstenite, tempfile | 0.29, latest | web dev-deps | test clients |

**Not used:**
- `tower-http`: its mtime-based ETags break on nix store mtime 1;
- `rusqlite`/sqlite: the notes index is in memory;
- `clap`, `cmake`, `hyper`/`tungstenite` directly;
- the `agent-client-protocol` SDK 3.3.0, `portable-pty`, `alacritty_terminal`, `avt`;
- `sd-notify`, `chrono`, `rand`, `nix`, `bytes`.

**Toolchain.**
- Nixpkgs `e7439b6b14ad`, with rustc/cargo 1.98.1. The highest MSRV in the tree is 1.89 (uuid).
- Release profile: `panic="unwind"`, `lto="thin"`.
- Unsafe code is confined to `pty/spawn.rs`: startup signal setup and the `pre_exec` closures, which make only async-signal-safe raw syscalls.

### 3.2 Hub protocol (`hub.sock`; the same framing is used by `web.sock`)

#### 3.2.1 Transport and authentication
- **Socket:** AF_UNIX stream at config `socket`, default `/run/workbench-hub/hub.sock`. Its directory is `RuntimeDirectory=workbench-hub`, mode 0700.
- **Binding:** the hub binds under umask 0077, then `chmod 0600`. It refuses to start if the path is 108 bytes or longer.
- **Single instance:** `flock(LOCK_EX|LOCK_NB)` on `<stateDir>/hub.lock` before binding. If the lock is held, exit 1. With the lock held, a stale socket path is unlinked.
- **Peer check:** on every accept, `peer_cred()`. If `uid ∉ {geteuid(), 0}`, the connection is closed **without writing a byte**.

#### 3.2.2 Framing
- NDJSON: one compact UTF-8 JSON object per line.
- `MAX_LINE` = 16 MiB. The hub closes any connection that sends a longer line.
- Text only. PTY bytes are decoded into strings by the hub (§3.4.3).

#### 3.2.3 Handshake and versioning
1. The hub sends first:
   `{"t":"hello","proto":1,"server":"wb-hub","version":"0.1.0","build":"<WB_HUB_BUILD>","host":"devbox","pid":1234,"startedAt":…,"acpConfig":true,"acpTask":true,"agents":[{"name":"claude","label":"Claude"},…],"shells":["bash","nu"],"defaultShell":"bash"}`
   - `build` comes from `option_env!("WB_HUB_BUILD")`. It is absent in local cargo builds.
   - `shells` lists the names of the configured shells that have an existing, executable path when the connection opens (the hub re-checks at each spawn). `defaultShell` is the configured default (§3.7.2).
   - `acpConfig:true` advertises ordered startup configuration and live configuration requests. Missing or false means unsupported; clients must not infer support from the version or build. Older hubs ignore an unknown `SpawnAcp.config`, so the web refuses a non-empty batch unless the connected hub advertises support.
   - `acpWorktree:true` advertises local ACP worktree management and is sent only when `git` is configured (§3.7.2); absent or false means unsupported.
   - `acpTask:true` advertises support for both `SpawnAcp.task` and `acp.set_task`; absent or false means unsupported.
   - `acpFork:true` advertises `SpawnAcp.fork`; absent or false means unsupported.
   - `sessionActionEpoch:true` advertises the action preconditions in §3.2.7; do not send them to a hub that omits it or reports false, since older hubs ignore unknown fields.
   - `acpIncarnationActions:true` extends epoch enforcement to `acp.revive` and `acp.authenticate`; `sessionActionEpoch` alone does not cover them.
2. The client answers within `HELLO_TIMEOUT` with `{"t":"hello","proto":1,"client":"wb-web/0.1.0"}`, or it is closed.
3. A `proto` mismatch gives `err{code:"proto"}`, then close.
4. **Additive rule:** `proto` stays 1 while changes are additive. Receivers ignore unknown fields and unknown events. An unknown request gets `err{code:"unknown_type"}` and the connection stays open.
5. **Staleness, computed by the web:** if both sides have a `build`, `stale = hub.build != web.build`. Otherwise `stale = hub.version != web.version`.

#### 3.2.4 Envelope and error codes
- A request carries `rid` (u64, nonzero, unique per connection) and gets exactly one reply: `{"t":"ok","rid":N,…}` or `{"t":"err","rid":N,"code":…,"message":…}`.
- A `list` or `watch` request with `stream:true` may also receive `sessions.page{rid,sessions}` before its one terminal reply.
- `pty.input` and `pty.resize` have no `rid` and get no reply.
- Events never carry `rid`. An asynchronous error is `{"t":"err","sid":…,"code":…,"message":…}`.

The error codes are a closed set:

| code | meaning |
|---|---|
| `bad_request` | malformed request or a limit exceeded |
| `not_found` | sid unknown, or a `*.open` without spawn fields for an unknown sid |
| `kind_mismatch` | sid exists with the other kind |
| `not_alive` | needs a live process |
| `busy` | an ACP turn or the session's initial configuration batch is outstanding |
| `conflict` | the requested worktree path or branch is in use, or the worktree cannot be removed safely |
| `already_resolved` | permission or elicitation already answered |
| `bad_option` | `optionId`, `modeId`, `methodId` or `configId` not offered, or a config value not offered for that option |
| `not_revivable` | revive impossible |
| `spawn_failed` | spawn or exec failed |
| `agent_error` | the agent returned a JSON-RPC error |
| `timeout` | the agent did not answer `set_mode` or `set_config_option` within 30 s; it may still make the change, and is then believed (§3.4.5). (`authenticate` has no separate timer: it runs under the setup idle timeout, §3.2.9.) |
| `unknown_agent` | agent name not in the table |
| `input_overflow` | PTY input queue full |
| `stale` | **new**: `epoch` does not match the session's current incarnation |
| `faulted` | **new**: the session has a `fault` (§3.4.4) and refuses this action |
| `proto` | protocol version mismatch |
| `unknown_type` | unknown request type |
| `internal` | hub-side failure, including "session reloaded" after a panic |

#### 3.2.5 Connection model and ordering
- Attachments are scoped to the connection. `*.open` attaches; `*.detach` or close detaches.
- The web uses one hub connection per browser `/pty` or `/acp` socket, plus one control connection for `watch`, `list` and `pty.capture`.
- **Ordering** per connection and sid: the `ok` of `*.open` comes before any event for that sid. Replay and live subscription are atomic: no gap, no duplicate.
- At most 8 requests in flight per connection. Further lines are read when one completes.

#### 3.2.6 Shared types

```jsonc
// Summary: the hub's facts about one session (list / watch / *.open replies). The hub never sends `state`; the web adds it.
{
  "sid": "n_k3m9x2",                 // ^[A-Za-z0-9_-]{1,64}$ (the board node id)
  "kind": "pty",                     // "pty" | "acp"
  "host": "devbox",
  "createdAt": 1791460000000,        // ALSO the incarnation id: every field named `epoch` carries this value
  "updatedAt": 1791460123000,        // last Summary change (not last output byte)
  "alive": true,
  "viewers": 2,
  "cwd": "/home/alice/proj/x",
  "fault": null,                     // null | {"code": "load_failed"|"journal_write", "message": "…"} (§3.4.4)
  "pty": {                           // iff kind == "pty"
    "argv": ["/run/current-system/sw/bin/bash"],   // argv[0] is the resolved path of the shell that ran
    "pid": 4242,                     // absent when !alive
    "fg": {"comm": "nvim", "pgid": 4301, "leader": false},   // absent when !alive
    "exit": {"code": 0, "signal": null, "reason": "exited", "at": 1791460123000}  // absent while alive
  },
  "acp": {                           // iff kind == "acp"
    "agent": "claude",
    "agentSessionId": "c0ffee…",     // null until session/new|resume|load succeeded
    "revivable": true,               // see §3.4.6
    "activity": "turn",              // "none" | "setup" | "turn"
    "pending": [{"req": 812, "kind": "permission", "title": "Run `rm -rf build`", "ts": 1791460120000}],
    "last": {"seq": 790, "ts": 1791460100000, "outcome": "end_turn", "error": null},
    "headSeq": 815, "seenSeq": 790,
    "title": "Fix flaky test",
    "brief": "The login test fails one time in ten",   // optional: the first line of its first prompt
    "modeId": "default",
    "task": "issue 44",               // optional; absent when there is no task
    "configOptions": null             // null until offered; otherwise the agent's full config option list
  }
}
```

- **`Exit.reason`:** `"exited"`, `"killed"`, `"hub_restart"` or `"spawn_failed"`. `code` and `signal` are null when unknown.
- **`Pending`:**
  - `kind` is `"permission"` or `"elicitation"`;
  - `req` is the seq of the immutable journal event that announced the question, not the agent's JSON-RPC id;
  - on storage that has not reported a write error, `(sid, epoch, req)` identifies exactly one human-answerable question published after its journal sync barrier, even after a crash loses the unsynced tail: answering or cancelling consumes it, and another question gets a fresh seq even if the agent reuses its id;
  - `title` is the permission's `toolCall.title` or the elicitation's `message`, cut to 200 characters for both kinds. It is `""` when the request has none.
- **`AcpSessionInfo`:** `{protocolVersion, agentInfo, agentCapabilities, promptCapabilities, authMethods, modes, configOptions, availableCommands, plan, usage}`. It holds the latest materialised values; absent optional values are omitted. `Summary.acp.configOptions` is always present, with `null` when absent.
- Snapshots and watch events publish live and restored summaries unchanged, including the full option list, whenever they fit in a single-summary page with the longest request ID.
  Only on overflow does the hub shorten the wire summary; it leaves the journal and session records unchanged.
- **`Summary.acp.managedWorktree`** is present only for a recorded worktree: `{path, branch, mainRoot}`, with both paths absolute.
  For owner sessions this record is independent of the web's best-effort top-level Git metadata (`repo`, `worktree`, `branch`).
  `Summary.acp.workerClone` reports whether the session runs in a worker clone, even after `managedWorktree` has been removed.
- **`Summary.acp.policy`:** the session's non-empty `Policy` (§3.4.5), omitted when none. It is a hub fact, not an agent config option. Optional rule `programs` is an ordinary policy field, preserved along with roots and command regexes through validation, installation, journaling and replay.
- **Incarnation:** a sid can be forgotten and recreated, and `createdAt` distinguishes the incarnations.
  - It is persisted in `<kind>/<sid>.json` and survives hub restarts, revive and PTY respawn.
  - A new value is assigned only when a session is created.
  - Across both kinds the allocator takes the larger of the wall clock in milliseconds and one past its durable high-water mark.
    It commits the mark before exposing an epoch, so a failed creation may leave a gap, but forget, restart and clock rollback cannot reuse an issued value.
    After the clock steps backwards, the mark runs ahead of wall time; `createdAt` and `updatedAt` can look future-dated until the clock catches up.

#### 3.2.7 Requests (client to hub)

Every row except `pty.input` and `pty.resize` carries a `rid`.

| t | Fields | ok reply | Semantics |
|---|---|---|---|
| `list` | `stream?: bool` | `{sessions: Summary[]}` | snapshot of every known session, in sid order; see below |
| `watch` | `stream?: bool` | `{sessions: Summary[]}` | snapshot and subscription; then `session` on every Summary change and `gone` on forget |
| `session.kill` | `sid, epoch, forget` | `{}` | End the matching incarnation, whether PTY or ACP; the hub selects its kind and checks `createdAt` in the same registry lookup. `forget` has the same semantics as the corresponding kind-specific kill below. |
| `pty.open` | `sid, cols, rows, spawn?: SpawnPty, resume?: {stream, out}, expectedEpoch?: u64` | `{new, pid?, cwd, exit?, epoch, stream, out, resumed, replay?}` | rules below |
| `pty.detach` | `sid` | `{}` | |
| `pty.input` | `sid, d, epoch?` | – | `d` ≤ 1 MiB. Written completely and in order. If queued input would exceed 8 MiB, the whole message is dropped and the connection gets `err{sid, code:"input_overflow"}`. Input to a dead session is dropped silently. |
| `pty.resize` | `sid, cols, rows, epoch?` | – | `TIOCSWINSZ` plus the VT resize (§3.4.3). Clamped to cols 2..=1000 and rows 1..=500. Last writer wins. |
| `pty.kill` | `sid, forget, epoch?` | `{}` | SIGHUP to the captured members of the PTY's session, SIGKILL survivors from that set after 3 s, close the master. **`forget:false`:** ok when the kill starts. **`forget:true`:** ok only after the exit, the file deletion and the registry removal. If a file cannot be deleted, `internal`, and the session stays registered with its exit. Every attached connection, and every watcher, gets `gone`. |
| `pty.capture` | `sid, lines?` (default 200, max 1000) | `{text}` | plain text from the VT state, each row right-trimmed and blank rows after the last text left out; works on dead sessions |
| `acp.open` | `sid, since, epoch?, spawn?: SpawnAcp` | `{new, summary, session, head, from, reset, configErrors?: ConfigError[]}` | then the replay as `acp.ev`, then `acp.replayed`, then live events. With a non-empty spawn config, the initiating reply waits for the hub-owned batch or its termination. Rules below. |
| `acp.detach` | `sid` | `{}` | |
| `acp.prompt` | `sid, prompt: ContentBlock[], epoch?` | `{}` once queued | needs `alive` (`not_alive`), `activity=="none"` (`busy`) and no fault (`faulted`). Blocks non-empty, ≤ `PROMPT_MAX`. `image`, `audio` and `resource` need the matching `promptCapabilities`. Journals `prompt`, sets `seenSeq=headSeq`. |
| `acp.cancel` | `sid, epoch?` | `{}` | sends the `session/cancel` notification when a turn is running, answers every pending request with cancelled (`by:"cancel"`), sets `seenSeq=headSeq`. Later permissions in that same turn bypass policy and ask through the ordinary manual path. An accepted prompt that is not sent yet is dropped (§3.8.2, F-A67): `prompt`, a `notice` that it was not sent and `turn_end{stopReason:"cancelled"}` are journaled. With no turn and nothing pending it only sets `seenSeq`. |
| `acp.permission` | `sid, req, epoch, outcome` | `{}` | `epoch` mismatch → `stale`. First answer wins; later answers get `already_resolved`. An unknown `optionId` gets `bad_option`. |
| `acp.elicitation` | `sid, req, epoch, response` | `{}` | `epoch` mismatch → `stale`. First answer wins. `content` must be an object of string, number, boolean or string[]. |
| `acp.set_mode` | `sid, modeId, epoch?` | `{}` after the agent answers (30 s) | `modeId` must be in `availableModes`. Journals `mode{modeId}`. |
| `acp.set_config_option` | `sid, epoch, checkEpochFirst?: bool, configId, value: string\|boolean` | `{}` after the agent answers and the result is journaled (30 s) | `configId` must be offered in `configOptions`. A select value must be offered (including within grouped options); a boolean option requires a JSON boolean. Sends `session/set_config_option`; journals `config{configOptions}` from the agent's result. The result is authoritative, not a local patch of the requested value. |
| `acp.set_task` | `sid, task: string\|null` | `{}` after journaling | Replace the reference, or clear it with null or an empty trimmed string. This changes hub metadata, not the agent's configuration. |
| `acp.set_policy` | `sid, epoch, policy: Policy` | `{}` after journaling and `fdatasync` | replace the whole permission policy; `{rules:[]}` removes it. Existing pending requests are unchanged. |
| `acp.seen` | `sid, seq` | `{}` | `seenSeq = max(seenSeq, min(seq, headSeq))`, persisted |
| `acp.revive` | `sid, epoch?` | `{}` once started | only the specified incarnation, when `!alive && revivable && fault == null`, else `stale`, `not_revivable` or `faulted`; if the saved local `cwd` is no longer a directory, `not_revivable` before spawn. §3.4.5. |
| `acp.authenticate` | `sid, methodId, epoch?` | `{}` after the agent answers | only the specified incarnation during a failed setup, agent-handled methods only (`type:"terminal"` → `bad_option`) |
| `acp.kill` | `sid, forget, idle?, epoch?` | `{}` | Teardown stages in §3.4.5. **`idle:true`:** `busy`, and nothing ends, while a turn runs or an accepted prompt waits. A hub from before F-A59 ignores it. **`forget:false`:** ok when the kill starts; the record stays, even if the agent was already dead. **`forget:true`:** ok only after exit, transcript and session-file deletion, and registry removal. `gone` goes to attachments and watchers. Keyed prompt receipts (§3.8) and managed checkouts are not transcripts. |
| `acp.remove_worktree` | `sid` | `{}` | Verify `workbench-session` in the recorded checkout's private git directory, remove without force, then persist and publish the cleared record; an absent record is `not_found`, a running agent or dirty worktree is `conflict`. A missing checkout, missing marker or different sid clears the record without deletion and returns `not_found`: “session worktree already gone; record cleared; nothing deleted”. |

**`list` and `watch` snapshots.**
- With `stream:true`, concatenate the `sessions` arrays from any `sessions.page{rid,sessions}` lines and the final `ok{rid,sessions}`.
  Each line fits `MAX_LINE` (newline excluded), independent of session count; each summary is whole.
  The last summary uses the final `ok` line's budget.
  If a summary cannot fit its envelope even on a line of its own, the hub sends `err{rid,sid,code:"internal"}` and closes the connection if it was a `watch` request.
- A `watch` captures the snapshot and subscribes atomically.
  All live `session` and `gone` events from that subscription follow the snapshot, including changes made while it is being sent.
  If a live or legacy catch-up `session` event cannot fit `MAX_LINE`, the hub closes the watch connection.
  A `list` on a watching connection is ordered with any live events at the moment its snapshot is captured.
- Without `stream:true`, the hub sends the original single `ok` reply when it fits.
  If it does not fit, `list` returns `bad_request` directing the caller to `stream:true`; `watch` sends a bounded `ok` with a prefix of the snapshot, then ordinary `session` events for the rest, before any live changes.
  This lets older web fronts retain all summaries and options using their existing upsert path.
- Older hubs ignore `stream:true` and respond with their original single-line snapshot.
  The web accepts that reply without requiring a page, but the old hub's snapshot is still subject to `MAX_LINE`.

**Caller-supplied action precondition.**
On prompt, cancel, set_mode and the kind-specific kills, an optional `epoch` binds the action to that session's `createdAt`; the kind-independent `session.kill` always requires it.
On set_config_option the wire epoch has always been required; `checkEpochFirst:true` selects the same precondition semantics instead of the legacy check order below.
For these guarded actions, an unknown sid gives `not_found`; an existing sid with a different epoch gives `stale` before kind or actor-state checks, with no action on the replacement.
This holds even if a command was queued as the old session was being forgotten.

A successful enqueue means the agent's stdin queue accepted the message, not that the agent read it.
If the queue rejects a journaled prompt, the hub records `turn_error{agent_error}` and returns `internal`; if it cannot record that error, it returns `faulted`.
Cancel and question answers also report `internal` on enqueue failure; for an answer the error says the input was not queued but the answer was recorded and is final, so retrying returns `already_resolved`.

Once the actor observes child exit, stdout EOF or that the agent closed its input, it drains the remaining output or waits for the exit status before publishing the final `exit`.
During that interval it refuses prompt, mode, config, cancel, answers to still-pending questions and an otherwise eligible authenticate with `not_alive`, without queuing agent input, journaling the action or advancing `seenSeq`.
Epoch preconditions, answer lookup (`bad_request` or `already_resolved`) and existing journal faults retain their usual precedence.

**Check order.** Outside that drain interval, while a non-empty initial configuration batch is active (including its preceding setup), `acp.prompt`, `acp.cancel`, `acp.set_mode` and `acp.set_config_option` fail with `busy` before their normal actor checks.
The batch also blocks `acp.revive` and `acp.authenticate` with `busy` until it ends.
These actions are rejected, never queued for a future turn.
Permission and elicitation answers, `acp.seen` and `acp.kill` are not blocked by the batch.
Otherwise, when a request fails several checks, the first in this list applies:
- `acp.prompt`: `faulted`, `not_alive`, `bad_request` (no ACP session yet), `busy`, then the content rules.
- `acp.set_config_option`: `faulted`, `not_alive`, `bad_request` (no ACP session yet), `stale` (epoch differs from `createdAt`), then `bad_option` (unknown id, unsupported option type or wrong/unoffered value). Registry errors `not_found` and `kind_mismatch` apply before these actor checks.
- `acp.set_policy`: registry `not_found`/`kind_mismatch`, then `stale`, `faulted`, `bad_request` (invalid policy). It is usable during setup, an initial config batch, a turn, or while dead.
- `acp.permission`, `acp.elicitation`: `stale`; an unknown `req` is `bad_request` (`already_resolved` when that request was announced and has been answered); then `bad_option` or the shape rules.
- `acp.authenticate`: `bad_option` (a method that is not offered, or one with a `type`), `faulted`, `bad_request` unless the process is waiting after a failed setup, then `not_alive` if exit or EOF was observed.
- `acp.revive`: `faulted`, then `not_revivable`.

**`SpawnPty`** = `{argv: string[1..=256] (≤256 KiB in total), shell?: string, cwd?: absolute path, cwdFrom?: sid, env?: {KEY: value}}`.
- **Program.** The hub never runs a path from a client. The program is always one of its configured shells, chosen by name:
  - `shell` is a name from `hello.shells`. When absent, a respawn uses the shell the session last ran on, and any other spawn uses `defaultShell`. An explicit `shell` wins over the session's last shell on a respawn and is persisted.
  - An unknown or unavailable name gives `err{code:"bad_request", message:"shell <name> not available"}`. A fresh sid is abandoned, leaving no registry entry and no files. A corpse is left unchanged.
  - The hub runs the first existing executable among the shell's configured paths, re-checked at every spawn.
- **argv.** The hub replaces `argv[0]` with that resolved path. `argv[0]` is never executed or looked up, and clients send the shell name there. `argv[1..]` pass unchanged (`["-c", cmd]`). A single-item `argv` is an interactive start: the hub appends the shell's configured `args` (§3.7.2). So `cmd` cannot name an arbitrary binary through this request.
- Cwd precedence: the cwd of a live `cwdFrom`, then `cwd`, then `$HOME`. A missing or non-directory cwd falls back to `$HOME`.
- `env`: at most 32 entries. Keys match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, values are ≤ 4096 bytes, and keys the hub sets cannot be overridden.

**`SpawnAcp`** = `{agent, cwd: absolute existing directory, config?: ConfigOption[], task?: string, policy?: Policy, worktree?: {branch: string, base?: string}, fork?: {session: string, cursor: string}, firstPromptMode?: string}` (remote `host` rules in §3.8.5).
- **`ConfigValue`** is a JSON string or boolean, never a number, null, array or object. **`ConfigOption`** = `{id: string, value: ConfigValue}`. The optional `config` array is ordered: at most 16 entries, with distinct ids. The hub rejects an invalid batch with `bad_request` before spawning. Absent or empty `config` preserves the old asynchronous open behaviour; serializers omit the empty array.
- **`ConfigError`** = `{id: string, value: ConfigValue, code: ErrorCode, error: string}`. `AcpOpenReply.configErrors` reports failed entries in input order, retaining their requested values and a required hub error code. It is omitted when empty and defaults to an empty array when absent. These errors belong only to the initiating open reply, not to the session facts or later attaches.
- **`fork`** starts the agent's session from a place in another one: the hub sends ACP `session/fork {sessionId: session, cursorId: cursor, cwd, mcpServers: []}` in place of `session/new`, then applies `config` as for a new session.
  `session` and `cursor` are the agent's own names, 1 to 256 bytes, and local only.
  An agent that does not advertise `sessionCapabilities.fork`, or refuses the cursor, ends the setup with `setup_error`; nothing is started in its place.
  The journal's `session` record says `via: "fork"`, after a notice that names the place.
  A hub that runs its agents as another user refuses it and says `acpFork: false`: the directory comes from a transcript, which such an agent could write, and the hub would copy that repository for it.
- **`firstPromptMode`** is the mode that the session's first prompt needs.
  The hub refuses that prompt with `conflict` while the session reports another mode or none, a change of its settings is not answered yet, however long ago it was asked for, or an answer left open which mode the agent is in: two changes of the mode were answered in the wrong order, or a change of an option succeeded without a valid list.
  It holds back one it accepted before, also after a restart and a revive, and says so once in a `notice` when no answer can come in time any more.
  An agent that never answers is released by ending and reviving the session; in the other cases the mode is set again, or the answer to a change of an option lists the mode (`id` or `category` is `mode`); a request sent before the unclear answer does not count for that.
  It is kept in the session's record until the first prompt was sent.
  The agent can still change its mode between its last report and the prompt; ACP has no way to send both as one.
- **Managed worktree (F-A52, default local identity).** A request with `worktree` requires a local agent and an absolute `cwd` inside a non-bare git checkout, including a subdirectory of a linked worktree, but not a submodule.
  The same rule applies to `branch` and `base`: 1–255 ASCII bytes in `[A-Za-z0-9._/-]`, not `HEAD`, no initial `-`, no `..`, and no empty slash-separated component or component starting with `.` or ending with `.lock`.
  Invalid names are `bad_request` before git runs.
  For git's resolved main worktree root `R` and branch `B` with each `/` replaced by `-`, the default destination is `R-wt/B`.
  If `worktreeRoot` is set, the hub starts at that directory, appends the normal path components of `R` after its leading `/`, then appends `B`; main checkouts with the same basename but different full paths therefore do not collide.
  Before creating any directories, the hub rejects a destination inside the repository's common git directory with 400 `bad_request`, resolving symlinks and accounting for separate git directories.
  From a linked checkout with a separate main git directory, git must identify the main checkout (for example via `core.worktree`); if it reports only its metadata directory, the hub refuses rather than guessing a destination.
  The hub creates missing parent directories and leaves them in place, even after rollback or removal; it atomically reserves the final directory and never adopts an existing destination, even if empty.
  A local branch is checked out unchanged; otherwise the hub creates it from the commit id resolved from `base`, defaulting to the `HEAD` of the checkout containing `cwd`, without configuring an upstream or fetching.
  An occupied destination, a destination still registered with git, or a branch listed as checked out elsewhere by `git worktree list --porcelain -z` is `conflict`.
  Any other failure of `git worktree add`, including a checkout race after the list or a failed required filter, is `internal` with git's bounded first error line, control characters removed.
  The agent's actual `cwd` is the new root, and its managed-worktree record survives restart and revive.
  A change to `worktreeRoot`, including unsetting it, affects new creations only: removal uses the path in the record and verifies the ownership marker, never recomputing the path from today's configuration.
  If creation is refused after checkout, the hub attempts a non-forced removal before abandoning the session, keeps the branch, and reports the path if rollback leaves the worktree.
  An accepted dead session following an exec or setup failure (§3.2.7) is not an abandoned creation and keeps its record.
  Git runs outside the actor, without blocking other sessions on the connection or delaying shutdown.
  During unpublished worktree creation, including rollback, all `acp.open` requests (with or without `spawn`) and all ACP actions except the first `acp.kill` get `conflict` immediately; `acp.detach` is handled normally.
  The first `acp.kill`, whether `forget` is true or false, requests cancellation and waits for cleanup; if creation fails independently, the opener receives its original error and the kill succeeds unless a leftover is reported.
  During explicit removal, only `acp.open` with `spawn.worktree`, `acp.remove_worktree`, `acp.revive` and `acp.kill` (either `forget` value) get `conflict` because of the removal; everything else, including attach, detach, `acp.prompt` and `acp.seen`, follows the normal session rules.
  A session without a journal writer refuses `acp.remove_worktree` with `faulted` and leaves its checkout alone.
  Once a session is accepted, killing or forgetting it never removes the checkout.
  Only a timed-out or cancelled `worktree add` permits forced cleanup: the hub verifies the reserved directory's device and inode before it unlocks and force-removes the incomplete checkout; no agent has run in it.
  If the hub itself stops before creation completes, an incomplete, locked worktree can remain without a session record; inspect the path and recover it manually as described in F-A52.
  A panic in the git creation task can likewise skip rollback and leave a marked checkout without a record; use the same manual recovery in F-A52.
- **Separate local agent identity (§3.7.2).** Every new local session, with or without `worktree`, takes its starting history from a Git checkout and runs in a worker-owned clone.
  The requested `base` defaults to that checkout's `HEAD`; the requested branch must be new and defaults to `workbench/<sid>-<createdAt>`.
  The clone has its own objects and refs, not a gitfile pointing into the owner's `.git`; the owner does not grant the worker filesystem access to the source.
  The source must be a standalone owner checkout with a private ancestor (or private root), no untrusted writable path components and only owner-controlled ordinary files and directories in `.git`.
  The hub rejects linked or nested repositories, redirected object stores, local config includes, hook registrations and settings outside the basic repository, remote/tracking and author fields it accepts.
  It checks local config without expanding includes before running Git in the repository; system and global config are disabled for the transfer.
  `managedWorktree` records the worker path, the owner's repository and the import branch.
  The persisted `workerClone` flag survives worktree removal and identity changes; the web front takes worker repository and branch metadata only from the hub's record, never by reading the recorded `cwd`.
  Changing the local agent identity cannot revive an old worker session as the owner or silently convert an owner session.
  As the hub user, `wb-hub --config /etc/workbench/hub.json fetch-worker SID` imports the session branch before the record is forgotten.
  Only bundle bytes cross the socket: the exporting Git runs as the repository's owner on each side, so the hub never starts Git in the worker's clone, reads its config as instructions, runs its hooks, or needs a `safe.directory` exception.
  The owner validates the full pack in quarantine, requires the advertised tip to be a commit in that pack and verifies ancestry before publishing any objects or changing the branch.
  Import does not check out a tree, update tags, force a branch backward or merge it for the owner.
  Transfers carry one full branch bundle (at most 2 GiB) and time out after 120 seconds.
  A shallow source is refused before reserving a branch.
  A failed or cancelled seed removes the reservation only if the branch is still at its original commit and not checked out; an incomplete clone may need manual cleanup.
  The hub never recursively removes a worker clone: import the commits to keep and remove the clone as the worker before retrying `acp.remove_worktree`.
  Committed code is still untrusted; review imported changes before running them.
- **`task`** is a free-text reference (F-A51): reject Unicode control characters, line and paragraph separators (U+2028 and U+2029), and bidirectional controls (U+061C, U+200E, U+200F, U+202A–U+202E and U+2066–U+2069) anywhere in the input.
  Trim surrounding whitespace, then reject more than `TASK_MAX` UTF-8 bytes; an empty result means no task.
  Invalid input returns `bad_request`, never a truncated value.
  A spawn task applies only to a new session; failure to journal it leaves no session or files and the sid can be reused.
- The hub validates the entire optional policy before registering or starting a session. Existing-sid opens validate but ignore spawn policy, as they ignore spawn config; an attach cannot replace either.
  With a managed worktree, the hub compiles the policy against the new session `cwd`, not the original checkout.
  A refusal while journaling initial events rolls the worktree back before releasing the sid; that holds for a policy without a task as well (F-A61).

**`pty.open` rules.** Principle: **a request without `spawn` never starts a process**.
- **Borrowed open (`expectedEpoch`):** cannot be combined with `spawn`. Requires the matching session incarnation (`stale` if the sid was reused); does not apply the requested size or nudge a live full-screen process. Input and resize with `epoch` are dropped unless the connection is attached to that incarnation.
- **Alive:** attach, whether or not `spawn` is present. An alive session is never respawned.
  - With `resume` matching the current `stream`, and the ring still holding `out`: reply `resumed:true`, with `replay` = the ring bytes after `out`.
  - Otherwise: `resumed:false`, with `replay` = the vt100 snapshot.
  - The requested size is applied only when this connection is the session's **only** viewer (§3.4.3).
- **Unknown sid:** with `spawn`, spawn and reply `new:true`. Without `spawn`: `not_found`.
- **Dead:** with `spawn`, spawn again (a respawn: same sid, same `createdAt`, the ring continues, the output decoder is reset) and reply `new:true`.
  - Without `spawn`: attach to the corpse. Reply `new:false`, with `replay` = the last snapshot (possibly `""`) and `exit`.
  - The corpse parser is resized to the request first. Nothing runs.
- **Exec failure** (fresh sid or respawn): the session stays as a corpse with `exit{reason:"spawn_failed"}`. The corpse is persisted and published before the reply `err{code:"spawn_failed"}`, and the next `pty.open` with `spawn` tries again.
- A `pty.fg` event follows the `ok` for live sessions.

**`acp.open` rules.**
- **Unknown sid:** with `spawn`, create it (`new:true`). Absent or empty spawn config replies immediately with `activity:"setup"` while setup runs asynchronously. Non-empty config waits for setup and the initial configuration batch (§3.4.5) to finish or terminate, then replies with the resulting Summary and `AcpSessionInfo`. Without `spawn`: `not_found`.
  - If the agent cannot be executed, the reply is still `ok`. The journal gets `setup_error{spawn_failed}`, with no `spawn` or `exit` line, and the session stays dead; non-empty config also records unapplied-entry failures as described in §3.4.5. A failed `acp.revive` spawn writes the same setup-error line and replies `err{code:"spawn_failed"}`.
  - Configuration failures do not undo an accepted creation or turn the open into an `err`. They are returned as `configErrors`; setup failure accounts for every unapplied entry and releases the open reply.
- **Existing sid:** attach, whether alive or dead. Nothing runs, and spawn config is not applied to it.
- **Reset:** `reset:true`, with a replay from seq 1, when `since > headSeq` **or** `epoch` is present and differs from `createdAt`.

#### 3.2.8 Events (hub to client)

| t | Fields | Sent to |
|---|---|---|
| `pty.out` | `sid, d, out` | Attached connections. `d` is decoded text (§3.4.3). `out` is the stream's byte offset after `d`. |
| `pty.fg` | `sid, comm, cwd` | Attached connections, after open and on change (2 s poll) |
| `pty.exit` | `sid, code, signal, reason` | Attached connections |
| `acp.ev` | `sid, ev: JournalEvent` | Attached connections (replay, then live) |
| `acp.replayed` | `sid, head, truncated` | Attached connections, once per `acp.open` |
| `acp.info` | `sid, summary, session` | Attached connections, on change. A change that touches only `headSeq` is published at once if at least 500 ms have passed since the last publish, otherwise at that publish + 500 ms with the latest state (at most one per 500 ms). Any other change publishes at once. |
| `session` | `session: Summary` | Watchers, same coalescing rule |
| `gone` | `sid, epoch` | Watchers **and** connections attached to the sid, after a forget. The hub then detaches those connections. |
| `err` | `sid?, code, message` | Asynchronous errors. `err{sid, code:"internal", message:"session reloaded"}` goes to the attached connections when a session actor panicked and is reloaded from disk; the attachment is dropped and the client must re-open. A request that was in flight at the panic gets the same message as its reply. A journal fault sends no `err`: the Summary's `fault` is the signal. |

#### 3.2.9 Limits (`wb_proto::limits`)

| Constant | Value | Overflow action |
|---|---|---|
| `MAX_LINE` | 16 MiB | close the connection. The web refuses a browser request that would exceed it after re-encoding (§3.5.2). |
| `PTY_INPUT_FRAME` | 1 MiB | `bad_request` (the web splits larger browser input) |
| `PTY_INPUT_QUEUE` | 8 MiB | drop the message, `input_overflow` |
| `PTY_RING` | 1 MiB per PTY session | the oldest bytes fall out; resume falls back to the snapshot |
| `CONN_QUEUE` | 4 MiB of queued events per connection | close the connection. An event is admitted whatever its size when no other is queued. Replies are always admitted and do not count. |
| `ACP_REPLAY_MAX` | 4 MiB | truncate the oldest events (`truncated:true`); also the largest merged chunk event (§3.4.4) |
| `PROMPT_MAX` | 8 MiB | `bad_request` |
| `ACP_CONFIG_MAX` | 16 initial configuration entries, with distinct ids | hub `bad_request`; API 400 "bad body", before spawn |
| `ACP_CONFIG_OPTIONS_MAX` | 64 options in an agent's full offering | a larger list is malformed |
| `ACP_CONFIG_OPTIONS_BYTES` | 64 KiB of compact serialized UTF-8 JSON for the full offering | a larger list is malformed; oversized legacy journal offerings fold to none (§3.4.5) |
| `GIT_NAME_MAX` | 255 bytes per requested branch or base | `bad_request` |
| `GIT_TIMEOUT` / `GIT_WORKTREE_TIMEOUT` | 30 s for git queries and branch/lock updates; 120 s for `worktree add` and `worktree remove` | kill the owned git helper and its original process group, then fail the request |
| `TASK_MAX` | 512 UTF-8 bytes after trimming | ACP: hub `bad_request`, API 400; harness report: ignore the field, keep the stored task |
| `POLICY_MAX` | 256 KiB serialized JSON per policy | hub `bad_request`; API 400 "bad body", before spawn; invalid journal replacements clear policy until a later valid event |
| `POLICY_RULES_MAX` / `POLICY_PATTERNS_MAX` / `POLICY_PATTERN_MAX` | 64 rules / 128 command patterns across all rules / 4096 bytes per pattern | hub `bad_request`; API 400 "bad body", before spawn |
| `POLICY_SELECTORS_MAX` / `POLICY_KIND_MAX` / `POLICY_PROGRAM_MAX` | 64 roots, kinds or programs per rule / 64 bytes per kind / 256 UTF-8 bytes per program | same; program entries require 1..=256 bytes, with no whitespace or NUL |
| `POLICY_REGEX_SIZE_MAX` / `POLICY_ROOT_MAX` | 64 KiB compiled regex size per pattern / 4096 UTF-8 bytes per root | hub `bad_request`; API 400 "bad body", before spawn; Unicode classes are large: use ASCII classes (`[A-Za-z0-9_]`, `[ \t]`) or scoped `(?-u:…)` |
| `POLICY_COMMAND_MAX` / `POLICY_COMMAND_WORDS_MAX` | 64 KiB raw command / 1024 shell words including redirection targets | request asks; limits are independent of framing |
| `POLICY_REGEX_COMMAND_MAX` / `POLICY_DECISION_TIMEOUT` | 8 KiB raw command for regex evaluation / 100 ms decision deadline checked before every pattern search | at a reached rule requiring regex evaluation, the whole decision asks; no fallthrough |
| `POLICY_FRAGMENTS_MAX` / `POLICY_FRAGMENT_BYTES_MAX` | 2048 candidate fragments / 256 KiB aggregate fragment bytes per request | request asks; charge count and string bytes before every set insertion attempt, including duplicates, independently of normalization work |
| `POLICY_PATHS_MAX` / `POLICY_PATH_BYTES_MAX` | 2048 candidate resolutions (locations included) / 256 KiB aggregate bytes normalized, including cwd bytes for relative candidates | request asks; independent of the fragment count/byte budget |
| `POLICY_PATH_CHECKS_MAX` / `POLICY_CWDS_MAX` | 65536 path/root comparisons across all rules / 32 possible working directories | request asks; normalized paths are deduplicated and checked at most once per rule |
| `VT_SCROLLBACK` | 1000 lines | |
| `SNAPSHOT_MAX` | 4 MiB | halve the scrollback budget until it fits |
| `ESC_HOLDBACK_MAX` | 4 KiB | flush the held tail as is |
| `CAPTURE_MAX` | 1000 lines | clamp |
| `SNAPSHOT_EVERY` | 30 s while dirty, or while a PTY session's files could not be written | |
| `FG_POLL` | 2 s | |
| `HELLO_TIMEOUT` | 5 s | close |
| `SETUP_IDLE_TIMEOUT` | 30 s without an agent message (paused while a request is pending) | `setup_error{timeout}` |
| `REQS_IN_FLIGHT` | 8 per connection | stop reading until one completes |
| `CMD_TIMEOUT_DEFAULT` / `_MAX` | 60 s / 300 s | `timeout` |
| `WS_MAX_PTY` / `WS_MAX_ACP` / `WS_MAX_RPC` | 2 MiB / 9 MiB / 32 MiB per browser message | close 1009 |
| `CARD_OPEN_DEADLINE` | 30 s from upgrade to `open` | close 1008 |
| `WS_PING` / `WS_DEAD` | 25 s / 60 s of silence | close |

**Slow-consumer policy:**
- The PTY reader never waits for viewers.
- Live events are queued per connection without awaiting. If one would take the queued events past `CONN_QUEUE`, the hub closes that connection. The web closes the matching browser socket, and the frontend reconnects:
  - a PTY resumes from the ring or gets a snapshot;
  - an ACP card resumes from `since`.
- Replies are always admitted. The hub takes no further request from a connection while its whole queue, replies and events together, is at the cap, so replies are bounded too: at most `REQS_IN_FLIGHT` + 1 of them can still come on top.
- Replay is paced: each replayed event, and `acp.replayed`, waits until the whole queue has room.
- Live events that arrive during a replay wait in a per-connection backlog with its own `CONN_QUEUE` cap (an empty backlog admits one event of any size). Overflowing the backlog closes the connection. The backlog is released only after the writer has drained the replay from the queue. The backlog comes on top of what the queue may hold.
- The hub writer may send consecutive queued lines together; a blocked write keeps all but its current line charged to the queue.
- On `/acp` and `/pty`, the web may flush already available output frames together, without changing frame boundaries or waiting for another message.

#### 3.2.10 Hub availability as seen from the web
- The control connection reconnects with backoff: 250 ms doubling to 5 s, with jitter.
- The web treats an incomplete or undecodable initial watch as a lost connection and discards its staged summaries.
- Readiness and the session map change together; the web reports the hub up only after the final watch reply.
- While the hub is down:
  - `/api/info.hub.status="down"`;
  - new card sockets are accepted, then closed with 1013;
  - `/api/sessions` returns 503;
  - `/rpc` gets `hub{status:"down"}`.
- When a hub connection drops under a live browser socket, the web closes that socket with 1011.

### 3.3 `web.sock` (the `wb` CLI to wb-web)
- **Socket:** config `socket`, default `/run/workbench-web/web.sock`. Directory 0700, socket 0600, SO_PEERCRED `uid ∈ {geteuid(), 0}`. Same framing and `MAX_LINE` as hub.sock.
- **Handshake:** the server sends `{"t":"hello","proto":1,"server":"wb-web","version":…}`; the client answers `{"t":"hello","proto":1,"client":"wb/0.1.0"}`.
- **Request:** `{"t":"cmd","rid":1,"tool":"read_node","input":{…},"timeout":60}`.
- **Reply:** `{"t":"ok","rid":1,"result":"…"}` or `{"t":"err","rid":1,"code":C,"message":…}`, where C is `no_page | timeout | page_gone | tool | bad_request`.
- **Leader policy (fix 4):**
  - Each `/rpc` client has `lastActive`. It is the server receive time of its latest `active{ago}` message minus `ago`, and starts at "never".
  - The leader is the client with the greatest `lastActive`. Clients that never sent `active` rank below all that did. Ties go to the most recent connection.
  - A `cmd` goes to the leader only, and only the leader's `cmd_result` with the same `id` is accepted.
  - If the leader disconnects first, the call fails with `page_gone`. It is never re-sent to another tab.
- **Authority, stated explicitly:** any process running as the service user that can reach web.sock gets the full board tool set (`run_in_shell`, `publish_artifact`, `create_node`, …) through the leader tab. That is the authority such a process already holds.

### 3.3.1 `edit.sock` (the `wb` CLI and frames to edwind)
- **Socket:** in a served deployment, `/run/edwind/edit.sock` in the `RuntimeDirectory` of the host's `edwind.service` (Edwin's `services.edwind`); the local launcher starts the packaged edwind on a private runtime socket. Directory 0700, socket 0600, no `SO_PEERCRED` (Node has none): the file permissions admit the same peers, `uid ∈ {geteuid(), 0}`, and edwind refuses to start unless the directory and socket are its own with those modes. NDJSON with the same `MAX_LINE` as hub.sock and web.sock; the messages are those of the edwind spec §7 (`hello`/`welcome`, `open`, `edit`/`ack`/`edits`, `save`, `call`/`result`, `image?`/`image`/`var`, and since E2 `ask`/`answer`, `interrupt`, `display`, `notes`, and the `sample` family wb-web forwards). Every `call` runs on a thread of the server image (edwind spec §4.8): a `call{form}` or a `(:where 'server)` command may block, ask its frame for input, time out (2 s for frames, 30 s for `wb`) or stop in the debugger; `edwin/README.md` Step E2 has the scheduler's rules.
- **Authority, stated explicitly:** any process running as the service user that can reach edit.sock runs arbitrary code as the service user: `call` with a `form` and `wb eval` evaluate Scheme on the server image, which can open, edit and save any file the unit can write. That is the authority such a process already holds.
- **Frames (`/edit`, edwind spec R9.16, R9.17):** each browser tab opens one WebSocket to `/edit`, behind the same floor as `/pty`, and wb-web (`relay_edit.rs`) opens one `edit.sock` connection for it. The relay parses nothing: a text frame is a line and a line is a text frame, so the browser sends `hello` with `kind: "frame"` itself. A binary frame or a text frame holding a newline closes 1003; a frame or line over `MAX_LINE` closes 1009; no `editSocket` or a failed connect closes 1013; edwind closing its end closes 1011; wb-web stopping closes 1012. The frame runtime is served under `/edwin/` (§3.5.5).

### 3.4 Session model

#### 3.4.1 Identity and the nothing-auto-runs rule
- **sid:**
  - The sid is the board node id, sanitised by the web to `[A-Za-z0-9_-]`, max 64 characters. An id that is empty after sanitising is rejected.
  - pty and acp share one namespace; a clash gives `kind_mismatch`.
  - Each ACP card has one agent process. No process is shared between cards.
- **Nothing auto-runs.** A process starts only on an explicit user action:
  - creating a card in this page;
  - pressing Enter on an ended or missing terminal;
  - **Start new session** or **Revive** on an ACP card;
  - a `wb create_node` tool call, which is an agent acting as the service user.

  On the wire that means a request without spawn fields never starts anything (§3.2.7). There is no "unknown sid + page load spawns" exception, for either kind. Wiping the hub `stateDir` and reloading therefore shows every card as "No session: press Enter / Start new session".

#### 3.4.2 On-disk layout
**Hub `stateDir`:** the module passes `/home/alice/.local/state/workbench/hub`. Directories are 0700 and files 0600.
```
hub.lock                                  flock, single instance
last-created                              decimal high-water mark for allocated session epochs
pty/<sid>.json                            {sid, shell (name), argv (argv[0] = the resolved shell path), cwd, env (client-supplied only), createdAt, cols, rows, exit|null}
pty/<sid>.snap                            last VT snapshot (on exit, on SIGTERM, every 30 s while dirty)
acp/<sid>.json                            {sid, agent, cwd, createdAt, agentSessionId|null, init|null, seenSeq, managedWorktree?}
acp/<sid>.worker-unit                     owner-only worker admission receipt: cgroup and inode
acp/<sid>.jsonl                           journal (§3.4.4)
acp/<sid>.stderr.log[.1]                  agent stderr, rotated at 1 MiB (one generation kept)
<kind>/<sid>.quarantine-<ms>.<ext>        files of a session that failed to load (kept for inspection, never loaded)
```
- The loader considers only `<sid>.json` files whose stem matches the sid regex. Quarantined names contain a dot, so they never match.
- `.json` and `.snap` are written atomically: tmp, fsync, rename, fsync the directory.
- Of a PTY session, each of the two is written whether or not the other could be. What failed stays in memory and is tried again every `SNAPSHOT_EVERY`, until it is on disk or a newer write replaces it. A hub stop tries it once more and waits for that try, not for a later one.
- Forgetting a PTY session deletes the temporary files first, then the `.snap`, and the `.json` last.
- `last-created` uses the same atomic write and is never deleted by forget.
  On upgrade, the hub seeds the mark from the maximum epoch in valid PTY and ACP metadata, including ACP records shadowed by a PTY or paired with an unreadable journal. The mark is durable before any such metadata is quarantined, any faulted record gets a new epoch, or clients are accepted.
  This ordering guarantee cannot cover a session forgotten before the upgrade: its epoch is no longer on disk.
  On the first start without a mark, recovery continues past unreadable metadata; its epoch cannot seed the mark and may be issued again.
  Before trusting an existing mark, startup fsyncs the state directory even if the recovered maximum equals the mark.
  This validation happens under `hub.lock`, before creating session directories or removing their temporary files.
  An unreadable or malformed mark is an error, not a reset.
  An orderly stop waits for outstanding mark writes before releasing `hub.lock`.
  It releases the lock only by ending its process, so a journal write that still waits for the disk cannot take back what the next hub has written (F-A61).
  Each writer of a mark also retains the same flocked open file description through its write, so unwinding without an orderly stop cannot hand the lock to a successor too early.
- On the ordinary append path the hub issues one `pwrite(2)` per event at the tracked end, never with `O_APPEND`.
- On load, the hub validates the journal, truncates any torn tail, syncs the file with `fdatasync`, then syncs its directory.
- A human-answerable `permission` or `elicitation` waits for `fdatasync` before publication, without a deadline; a stalled disk delays that session's shutdown as well as the question.
- A `policy` waits for `fdatasync` in the same way before it is folded, published or answered as set, at creation too: a policy that is said to be set outlives a crash, and one that could not be made safe is answered `faulted`, stops the agent and is taken back (F-A61).
  If the disk refuses to take it back as well, its line can still be there at the next start and then comes into force, though its owner was told `faulted`.
- A policy decision (`permission_auto`) never offers a question to clients and adds no sync barrier.
- Lifecycle events retain their background syncs; SIGTERM also syncs the journal.
- A dead session needs no open journal descriptor between operations unless an unpublished append still needs durable rollback; a replay holds its own file only while scanning, not while sending events to a slow client.

**Web `stateDir`** (`…/workbench/web`): `web.lock`, `artifacts/<node>/…`, artifact `db.json`. **There is no `index.db`**: the notes index lives in memory.

**Board:** `<boardsDir>/<host>.json` (`~/work/boards/devbox.json`). **Notes:** `notesDir` (`~/work/notes`). Flashcards, decks and reviews are Brain's (§3.5.5); nothing of them is kept on this host.

#### 3.4.3 PTY sessions
- **Spawn:**
  - `openpt(O_RDWR|O_NOCTTY|O_CLOEXEC)`, `grantpt`, `unlockpt`, slave via `ioctl_tiocgptpeer`;
  - `std::process::Command` with stdio = slave, `env_clear()` + §3.7.3, and cwd;
  - `pre_exec`: restore the child umask, write `800` to `/proc/self/oom_score_adj`, `setsid()`, `TIOCSCTTY`;
  - argv is the request's `argv` with `argv[0]` replaced by the chosen shell's resolved path (§3.2.7): a single-item `argv` also gets the shell's configured `args` (an interactive, non-login start), and `[shell, "-c", cmd]` runs `cmd`;
  - the shell name is persisted in `pty/<sid>.json`. A respawn without `shell` uses it. A `shell` that names another shell wins and is persisted;
  - before starting Tokio the hub restores the default `SIGCHLD` disposition and unblocks it, so the hub can collect exit status and receive child-exit notifications.
    Normally `waitid` with `WNOWAIT` observes exit without reaping until the actor has drained output and recorded the exit.
    For both terminals and agents, pidfd readability triggers that observation; only a successful probe with no exit clears readiness, and `waitid` errors reach the actor.
    `ECHILD` ends the wait with unknown code and signal; cleanup may use previously captured handles, never the released pid.
    On other wait errors the actor keeps the child until its owned child handle confirms exit; where reaping releases the leader early, pre-reap handles protect panic cleanup.
    One reaper thread per hub polls PTY, agent and git helper children that could not be reaped immediately, without waiting on any one child.
- **Kill:** while the leader is still unreaped, the hub opens `/proc/<pid>` handles and checks session membership (stat field 6) through those handles.
  Both SIGHUP and the delayed SIGKILL use those same handles, so a survivor is still targeted after the leader exits, but a reused pid or session id is not.
  A process forked after the snapshot is not killed by this escalation; covering later forks would require containment at spawn.
  The hub warns with the session id on capture or signal-delivery errors other than a vanished process; a kill request fails if SIGHUP could not be delivered to a still-live leader.
  A failed hangup leaves the live leader owed: a retry or teardown targets only the owned leader, without taking another snapshot.
- **Output path:**
  1. read ≤ 64 KiB;
  2. **OutStream** holds back an incomplete UTF-8 tail (≤ 3 bytes) and an unterminated ESC/CSI/OSC/DCS tail (≤ `ESC_HOLDBACK_MAX`, counted from the sequence's ESC). The next read releases both. After 20 ms without output only the escape tail is released, as is: an incomplete character cannot be shown and waits for the next read, which completes it or turns it into U+FFFD. A respawn resets the decoder;
  3. the released text chunk `d` is fed to `vt100` (`process()` under `catch_unwind`; a parser panic resets only that parser);
  4. it is appended to the **ring**;
  5. it is fanned out as `pty.out{d, out}`.
  - `out` counts bytes of the UTF-8 encoding of the emitted `d`, so an invalid input byte counts as the 3 bytes of U+FFFD.
- **Stream and ring:**
  - `stream` is the ms timestamp at which this PTY actor instance started: a spawn, a load at hub start, or a reload after a panic.
  - Offsets and the ring (`PTY_RING`) restart with each actor instance. A respawn inside the same instance continues the stream, matching what the viewer's xterm already holds.
  - `resume{stream, out}` is honoured only if `stream` matches and `ringStart ≤ out ≤ ringEnd`.
- **Snapshot** (`replay` when not resumed). Written into a freshly reset xterm.js of the same size, it reproduces:
  - primary scrollback (≤ `VT_SCROLLBACK`) and the primary screen with SGR;
  - when the alt screen is active, `\x1b[?1049h` and then the alt screen. The primary screen is recovered from a cloned `Screen` after `\x1b[?47l`;
  - cursor position and visibility, the SGR pen, DECCKM, DECKPAM, bracketed paste 2004, mouse 9/1000/1002/1003/1005/1006, and focus reporting 1004 (tracked through `Callbacks::unhandled_csi`).

  It is capped at `SNAPSHOT_MAX`: the scrollback budget halves, down to none, until it fits. Corpse parsers are loaded lazily from `.snap`.
- **Size policy:**
  - `pty.resize` is last-writer-wins. The frontend sends it only from a visible, focused tab for the active card (§3.5.1).
  - A normal `pty.open` applies its size only when the opener is the session's sole viewer. A borrowed open has no geometry effects.
  - **VT shrink rule:** before reducing rows, when the cursor row is at or below the new row count, feed the parser (not the PTY) `CSI n S` then `CSI n A`, with n = cursor_row − new_rows + 1. The top rows then move to scrollback, as xterm.js does. After that, `set_size`.
  - Known residual: vt100 clears soft-wrap flags on every `set_size`.
- **Resize nudge** (normal alt-screen attaches only): `TIOCSWINSZ` rows−1, then after 50 ms the *currently desired* size. A `pty.resize` that arrives during the nudge cancels the restore.
- **Liveness:**
  - `alive` runs from spawn to `wait()`.
  - `fg` comes from `tcgetpgrp(master)` every 2 s, with `leader = (pgid == child pid)`.
  - For `bash -c CMD` the CMD is the leader, so it shows as idle. The frontend keeps its own `#agent` tagging from `fg.comm`.
- **Hub restart:** every `pty/*.json` without `exit` gets `exit{reason:"hub_restart", code:null}`, with `at` taken from the snapshot file's mtime (now if there is none). The record is rewritten on a best-effort basis: a failed write is logged and does not quarantine the session.
- **Load failure and panics:** a session whose files fail to load is quarantined (§3.4.4). It is registered as a dead session with `fault{load_failed}` and a `hub_restart` exit, so a card attaches to it as a corpse, and a respawn clears the fault. A panicking PTY actor hangs up its child and is reloaded through the same startup path.

#### 3.4.4 ACP journal (`acp/<sid>.jsonl`), replay, fail-closed

Each event line is `{"seq":N,"ts":…,"e":KIND,…}`.
- Event sequence numbers start at 1 and increase by exactly 1; dropping a prefix neither renumbers events nor resets the epoch.
- Readers skip unknown `e` values.
- ACP payloads are verbatim.

**Disk retention.** `acpJournalBytes` limits the bytes in one session's `.jsonl` (default 32 MiB).
Before an append would cross the limit, the hub folds an old prefix and keeps a contiguous tail of complete event lines, aiming to free half the budget.
The first line of the replacement file is a disk-only `checkpoint`: its `seq` is the last folded sequence, and it stores the prefix's facts and outstanding question announcements.
On restart the hub applies the tail to those facts, without replaying checkpoint state as new client events.
On load, the new byte limit applies to the replacement, not to the size of an existing checkpoint the hub must read first.
If migration cannot safely fit a checkpoint, the original stays available for replay and forget, read-only with a `journal_write` fault.
A legacy journal can need a larger migration budget even when its final state is small: compaction bounds the question bodies it keeps while folding.
Replacement needs temporary space for the new file: the hub syncs it before renaming it over the original and syncs the directory.
A replay already in progress reads its original inode up to the head it captured.
If an append and its necessary recovery state cannot fit, the write fails closed rather than exceeding the budget.
Question publication does not reserve space for a later cancellation or shutdown; if either write fails for lack of room, raise the limit and restart, or forget the session.
This is not a quota on the number of sessions or their total storage.

| e | Payload | Written when |
|---|---|---|
| `spawn` | `pid, via: "new"\|"revive"` | the agent process started |
| `session` | `via: "new"\|"fork"\|"resume"\|"load", sessionId, modes?, configOptions?` | setup succeeded |
| `setup_error` | `code: auth_required\|agent_error\|timeout\|revive_failed\|spawn_failed\|agent_exited\|interrupted, message, rpc?` | setup failed or was cut. An exec failure writes this with no `spawn`/`exit`. |
| `authenticate` | `methodId` | an accepted `acp.authenticate`; activity re-enters `setup` |
| `prompt` | `prompt` | a prompt was accepted for enqueue |
| `update` | `update`, plus `sessionId` only when it differs from `agentSessionId` | every `session/update`, unknown variants included |
| `turn_end` | `stopReason` | the `session/prompt` response arrived |
| `turn_error` | `code: agent_error\|agent_exited\|interrupted, message, rpc?` | the prompt failed, or the agent died or was killed mid-turn |
| `permission` | `toolCall, options` | `session/request_permission` arrived; `req` = this seq |
| `permission_resolved` | `req, outcome, by: "user"\|"cancel"\|"hub"\|"agent"` | the question was resolved; `agent` = the agent's own `$/cancel_request` |
| `permission_auto` | `toolCall, options, outcome, policy:{rule, action}` | one atomic request-and-answer event for policy; zero-based rule index, `allow` or `reject`, selected once-only option. No `permission` or `permission_resolved` event is written for it. Its seq identifies the resolved request. |
| `elicitation` | `request` (verbatim params) | `elicitation/create` arrived; `req` = seq |
| `elicitation_resolved` | `req, response, by` | the question was resolved |
| `elicitation_complete` | `elicitationId` | `elicitation/complete` arrived (url mode) |
| `mode` | `modeId` | `session/set_mode` succeeded |
| `config` | `configOptions` (full list) | `session/set_config_option` succeeded; written before its hub reply |
| `task` | `task: string\|null` | task reference set on creation, replaced or cleared; the latest event determines `Summary.acp.task` across revive and restart |
| `policy` | `policy: Policy` | supplied spawn policy, before starting the agent, or accepted replacement/removal before replying; an empty rule array explicitly removes the policy |
| `notice` | `level, text` | hub notes: initial configuration entry failures, the revive method, `agent stderr: <last line>` (≤ 500 characters) for an unclean exit, "agent stopped after failed setup", the fault probe's `warn`, a first prompt that is held back, a mode answered in the wrong order, and an agent ended because it closed its input |
| `exit` | `code, signal, reason: "exited"\|"killed"\|"hub_restart"` | `code` or `signal` gives the agent's observed exit status, including on a graceful stop. Both are null when the status is unavailable, as on `ECHILD` or startup normalisation. |

**Death invariant (pure fold).** When an agent dies, the hub writes, in order:
1. one `*_resolved{by:"hub"}` per pending request;
2. `turn_error` if `activity=="turn"`, or `setup_error` if `"setup"`, with code `agent_exited`, or `interrupted` for a kill or SIGTERM;
3. during live finalisation, if the agent did not report exit code zero and the last stderr line is non-empty, `notice{error, "agent stderr: …"}` (≤ 500 characters);
4. `exit`.

For the live death notice, the hub includes stderr bytes already in the pipe without waiting for descendants to close it.

At startup, a journal whose last `spawn` has no `exit` gets these lines with `reason:"hub_restart"` and `code:"interrupted"`. `Facts::apply` is the single fold used both live and at startup.

**Write rule, fail-closed.** For each event:
1. assign `seq = head+1`;
2. write the full line at the tracked end;
3. for `permission`, `elicitation` and `policy`, wait for `fdatasync` of that line and everything before it;
4. only after success advance head, fold, fan out and publish.

On a short write, write error or required sync failure:
- `ftruncate` back to the last good length and sync the shrink; if either operation fails, keep the rollback pending and retry it before any later append;
- rollback and its retries on ordinary append and probe paths run on runtime workers; a storage fault can therefore stall other sessions' actors as well;
- set `fault = {code:"journal_write"}`;
- record nothing more;
- fail every unapplied initial configuration entry with `faulted`, release the batch gate and answer the creating open, even if spawning failed before an agent process existed;
- tear the agent down (§3.4.5) without journaling;
- answer the agent's pending requests with cancelled, unjournaled.

While faulted:
- `prompt` and `revive` get `faulted`. No `err` event is sent: the Summary's `fault` is the signal.
- The agent's `exit`, once it has happened, is held back until the fault clears.
- On `acp.revive`, on `acp.kill`, and every 60 s, the hub probes the journal.
- If rollback is complete and no sync error is latched, the probe appends the outstanding death-invariant lines, including the held-back `exit`, or a `notice{warn}` if there are none.
- On success the fault clears and the session is an ordinary dead session; a triggering `acp.revive` then proceeds under the normal rules.
- All syncs for the journal share one gate, including background syncs and the question barrier.
- Once `fdatasync` fails, the hub publishes no further question on that journal for the life of the process; even a successful sync of a rollback does not clear the fault.
- Revive checks the journal before starting a child; failure to record `spawn` returns `faulted` without sending `initialize` to that child.

A crash may lose or reuse a seq from an unsynced tail, including ordinary updates and automatically decided permissions.
The no-reuse guarantee covers only human-answerable questions published through the sync barrier; upgrading cannot protect a number an older hub published and then lost.
It assumes storage that has not reported a write error.
After a hub restart without a reboot, the hub does not try to detect pages an earlier process failed to write: Linux reports such an error once, and a later sync can succeed without writing those pages.
If both the question sync and the following truncate fail, a crash loses the in-memory rollback boundary and may leave a complete, never-offered question in history.
That phantom event is not reuse of a published request number.

**Load and quarantine.**
- Every session (both kinds) loads in its own task under `catch_unwind` plus error handling.
- A torn journal tail is the bytes after the last `\n`. They are truncated away and logged. A failed truncation is a load failure.
- On any ACP recovery I/O failure (including lack of space), keep the session's filenames intact and register the dead `load_failed` Summary below without opening it for appends.
- Restore never creates a missing journal: metadata left behind by an interrupted forget cannot restart at sequence 1 in the old epoch.
- Sessions whose journal is missing at a start share one line of the log, with their count; each other load failure has its own.
- A later start retries recovery unless the caller explicitly requests `kill{forget:true}`.
- Forget deletes the session's files and releases its id only after deletion succeeds; on a deletion error the caller gets `internal` and can retry on the same registration.
- For invalid contents, including a complete line that does not parse or nonconsecutive event sequences after the checkpoint (or from 1 without one), quarantine the session's files as `<sid>.quarantine-<ms>.<ext>` and register a dead Summary with:
  - `fault={code:"load_failed", message}`;
  - `createdAt=now`;
  - `revivable:false`;
  - defaulted kind-specific fields.

  Startup continues.
- A panicking session actor is reloaded by its supervisor through this same path, never on the main task. Its attachments get `err{internal,"session reloaded"}` and are dropped.
- An explicit ACP `kill{forget:true}` also removes this sid's quarantined session files.

**Replay (`acp.open` with `since`).**
1. Take retained events with `seq > since` (a `since` above `headSeq` counts as 0), skipping unknown kinds.
2. The announcing events of **currently pending** requests above `since` are pinned, even when their original lines were folded into a checkpoint.
3. Coalesce runs of text `agent_message_chunk`, `agent_thought_chunk` or `user_message_chunk` updates with the same variant, `messageId` (null counts as absent) and session. The merged event takes the run's last seq and ts. A pinned event ends a run, and so does a merged text that would exceed `ACP_REPLAY_MAX`. Live events are never merged.
4. The other events get the budget `ACP_REPLAY_MAX` minus the bytes of the pinned events. If they exceed it, drop the oldest until they fit; the newest is always kept. Disk or replay truncation sets `truncated:true`. With replay-budget trimming, `from` is the first kept non-pinned event's first seq. With only disk truncation it is the checkpoint seq plus one; otherwise it is `since + 1`. An older pinned question can precede `from`.
5. Send everything as **one stream in ascending seq order**, then `acp.replayed{head, truncated}`.

A pinned event appears at its own seq position, never ahead of a lower seq. Clients use `seq` as a strictly increasing cursor; gaps are allowed.

#### 3.4.5 ACP lifecycle and teardown
- **Spawn:**
  - argv and env from the agent table, cwd = session cwd, piped stdio;
  - `process_group(0)`, never combined with `setsid`;
  - `env_clear()` + §3.7.3. The fixed variables are applied last and win over `agents.<name>.env`. The agent's `SHELL` is the resolved path of the configured shell named `bash`; if none is configured, the spawn fails with `setup_error{spawn_failed}`;
  - `pre_exec`: umask and `oom_score_adj` 800.
- **stdout:** read with the tolerant `read_line_capped`:
  - over-long lines are discarded up to the next `\n`;
  - a trailing `\r` is stripped;
  - lines that are not JSON objects go to `stderr.log`.
- **initialize:**
  ```json
  {"protocolVersion":1,"clientInfo":{"name":"workbench","version":"0.1.0"},
   "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"elicitation":{"form":{},"url":{}},"session":{"configOptions":{"boolean":{}}}}}
  ```
  The response must have `protocolVersion == 1`, else `setup_error{agent_error}`.
- **Setup steps:** `session/new {cwd, mcpServers:[]}`. Each step runs under `SETUP_IDLE_TIMEOUT`.
  - A failed setup ends with `auth_required` and at least one agent-handled auth method (one without a `type`): the agent is kept and waits for `acp.authenticate`.
  - Any other failed setup journals `notice{warn, "agent stopped after failed setup"}` and kills the agent.
  - A setup response that arrives once teardown has started is ignored.
  - During exit/EOF drain, a buffered final response still determines the result of the RPC already sent, but cannot start a new setup RPC, a resume-to-load fallback or the next initial option.
  - Unattempted initial options in that state fail with `not_alive`; an already-applied option remains in the journal and is not reported as failed.
  - A malformed `configOptions` list in a successful `session/new`, `session/resume` or `session/load` result is omitted from the `session` event, not a setup failure. Setup continues; an initial batch without an offering fails each entry with `bad_option`. This does not change the resume-error fallback to load.
- **Initial configuration batch (non-empty `SpawnAcp.config`):**
  1. The hub owns the batch from creation, including the setup interval. It blocks the live actions listed in §3.2.7 for every client, not only the opener. No prompt is sent implicitly.
  2. After a successful `session/new` is journaled as `session`, apply the ordered array one entry at a time with the ordinary `session/set_config_option` RPC and 30 s timeout. Validate each entry against the latest full offering, including changes from earlier results.
  3. A successful result must be journaled as a full-list `config` event before proceeding. A bad id/value gives `bad_option`; an agent error or malformed result gives `agent_error`; a timeout gives `timeout`. Append the entry's `configErrors` result and journal a failure `notice` before starting the next RPC, and continue with later entries while the session remains usable. A success that comes after the timeout is still journaled as `config`; the entry stays in `configErrors`.
  4. A setup failure fails every unapplied entry (`spawn_failed` for spawn failure, `timeout` for setup timeout, otherwise `agent_error`). Death or kill fails the outstanding and remaining entries with `not_alive`; a journal failure uses `faulted`. Every entry must be either successfully journaled or accounted for in `configErrors`; termination also journals a failure `notice` for each unapplied entry while the journal remains writable.
  5. End the gate and release the initiating `acp.open` reply on batch completion or termination, preserving the normal reply-before-replay/live-event ordering. The reply carries the final materialised options and opener-only errors; the hub does not need a web client to sequence configuration. Empty or absent config adds no gate or wait.
- **Revive:**
  1. `spawn{via:"revive"}` and initialize.
  2. `session/resume` if `sessionCapabilities.resume` is advertised.
  3. Otherwise, or if resume fails, `session/load` when `loadSession` is set. During a load the history-replay variants (`user_message_chunk`, `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`) are not journaled. State variants are.
  4. Success journals `session{via}` and a `notice`. If both fail: `setup_error{revive_failed}` and a kill.
  5. `seenSeq = headSeq` at the start.
- **Agent-to-client:**
  - `session/request_permission` first consults the hub's policy below. Requests left to ask, and every `elicitation/create`, are held with no timeout until answered by any viewer, by cancel, by the agent's `$/cancel_request` (`by:"agent"`), or by the hub at death.
  - Any other method gets −32601. Unknown notifications are logged and dropped.
- **Session configuration:** `session/set_config_option` carries `{sessionId, configId, value}` for a select string, with no `type` member; a boolean carries `{sessionId, configId, type:"boolean", value:true|false}`. The agent's successful response must carry a valid full `configOptions` list. The hub journals that list as `config` before answering `{}` or advancing an initial batch; an agent error, malformed list, timeout or journal fault is not success for the caller. Malformed results leave the previous full list unchanged and produce no successful `config` event; `[]` is a valid result that clears the offering. This does not change `acp.set_mode`.
- **A change answered late (F-A66):** the caller of `acp.set_mode` or `acp.set_config_option` gets `timeout` after 30 s and no second answer, but the hub goes on waiting for the agent's.
  A success that comes then is journaled as `mode` or `config`; a refusal is only logged.
  A `config` holds the agent's full list, so the last to arrive counts.
  A mode answer names no mode: when the agent answers an earlier request after a later one, no `mode` is journaled, a `notice` says that the mode should be set again, and the later one stays shown.
- **Session permission policy (F-A50):** `Policy = {rules: Rule[]}`; `Rule = {action: "allow"|"reject"|"ask", kinds?: string[], roots?: string[], programs?: string[], command?: {matches?: string[], notMatches?: string[]}}`. Policy, rule and command objects refuse unknown fields. Optional conditions may be absent, but explicit `null` is invalid; supplied conditions must have their declared types. Omitted conditions impose no restriction; empty `kinds` or `roots` matches nothing, and empty `programs` matches no execute command. Rules run in order; all supplied applicable conditions must hold. A failed roots, programs or regex condition continues to the next rule. The first match wins, including `ask`; no match means `ask`. No policy is installed by default.
  - This is a convenience for supervising **cooperative agents, not a sandbox**. The bounded shell-word subset below narrows mistakes, not a hostile agent's capabilities. Symlinks, what a program does with its arguments, a script's contents, and adapter truthfulness are not seen; the hub does not enforce filesystem/network access or run a shell to inspect commands. The lexical model assumes **noninteractive POSIX `sh` or bash with default options**, no inherited aliases or functions, `CDPATH` unset, and a trusted initial environment and startup state. A harness that changes those assumptions voids the lexical guarantee.
  - **omp keeps one shell per session.** Functions, aliases and shell options set by a command a person approved stay in force for later commands, which policy may then allow: after a manually approved `git() { … }`, an allowed `git status` runs the function. Policy never allows a command that defines them, but cannot inspect or reset prior manually approved shell state.
  - The matcher judges the command text and `rawInput.cwd` **as the agent sent them**, not the eventual expanded command. Forms an agent is known to rewrite ask as specified below; adapter truthfulness and other rewrites remain outside the lexical guarantee.
  - Every automatic decision requires a well-formed tool call with non-empty string `toolCallId`, `title`, `kind`, a `locations` array whose entries each have a non-empty string `path`, and valid permission options. **An execute request may have empty `locations`; every other kind requires at least one location.** Command evidence is **`rawInput.command`**, a non-empty string required for `execute`; a non-`execute` kind carrying any `rawInput.command` member asks. Execute `rawInput` must be an object: apart from `command` and `cwd`, only **`timeout`, `async`, `pty`, `description`, `run_in_background`** are inert members, checked by name, not value (`INERT_EXECUTE_INPUT_MEMBERS`); any other member asks. `rawInput.cwd`, when present, must be a non-empty **plain path**: it asks if it starts with `~` or `@`, contains **`:` anywhere**, or contains any non-ASCII or control character. These refusals include embedded internal URLs such as `sub/local://notes`, which omp can route outside the literal directory. A plain cwd is resolved lexically against the session cwd, becomes the starting command directory, and is itself checked against any rule roots. `title` is checked for envelope validity only and is never matched, parsed or treated as command evidence. Missing, malformed or unsupported evidence, a wrong/missing request `sessionId`, missing required locations, or no suitable once-only option asks without falling through to a permissive rule. Cooperative adapters must report truthful kinds and the actual command in this field.
  - `kinds` matches the reported tool-call kind exactly (`read`, `edit`, `execute`, `fetch`, and future strings). `roots` requires **every** reported location, starting/possible working directory, and command path candidate to lie in at least one listed root. Roots are absolute paths or exactly `"$cwd"` (always the session cwd, not a command override); each root is at most 4096 UTF-8 bytes. Empty/NUL roots and kinds are refused.
  - `programs` and `command` are **execute-only conditions**: a rule containing either does not match read/edit or any other request without command evidence, even without `kinds` or with an empty condition. Use separate read/edit and execute rules to share roots. `programs` has at most 64 entries per rule; each is 1..=256 UTF-8 bytes and contains no whitespace or NUL. Every simple command's actual command word, after POSIX assignment prefixes, must match, including each pipeline/conditional command and `cd`. A listed name without `/` matches only an exactly identical bare command word: `git` does not match `./git` or `/usr/bin/git`, and there is no basename or `PATH` lookup. Entries containing `/` are lexically normalized against the **session cwd at installation**, not a command override or subsequent tracked cwd. A command word containing `/` is normalized against every possible tracked cwd, and every resulting path must equal a listed normalized program path. The original entries remain ordinary persisted policy fields; installation/replay derives their normalized comparisons from the session cwd. If directory changes are wanted, list `cd` explicitly as well as permitting its modeled destination.
  - For `execute`, the hub tokenizes literal shell words: single/double quotes are removed and adjacent quoted/unquoted fragments join into one word. Simple commands split at `;`, `&&`, `||`, `|` and unquoted newlines; `<`, `>` and `>>` have literal word targets. A whole word containing `/`, or equal to `.` or `..`, is a path candidate. In addition, both sides of **each** `=`, `:` and `,`, and each segment split on those delimiters, are independently considered by that same predicate; checking pieces never replaces checking the whole word. Redirection targets and command names are included. Bare names without `/` are not path candidates: they are relative to a tracked directory that must itself be inside any required roots. Fragment generation charges its aggregate count and string-byte budget **before every set insertion attempt**, including duplicates; this budget is separate from subsequent path-resolution/normalization limits (§3.2.9).
  - The tracked directory starts at **plain `rawInput.cwd` resolved against the session cwd**, or the session cwd when absent, and changes only for **`cd WORD`**, with exactly one non-empty literal operand and no assignment prefix, options or glob metacharacters. A dequoted `cd` operand starting with **`@`**, containing **`:` anywhere**, or containing non-ASCII asks, including omp's hoisted leading `cd X &&` / `cd X;` forms. This refuses colon-prefix rewrites and file URLs whose percent-decoded dot segments differ from lexical normalization, including quoted or concatenated spellings; tilde forms are also refused. The destination itself must be inside the roots, even if it is a bare name. Failed `cd`/redirections leave the old directory possible; `&&`/`||` retain both success/failure branches, and `;`/newline merge their possible directories. Pipelines share their incoming directory; `cd` in a pipeline asks because its subshell behavior is not modeled. **`chdir` always asks**, including with no operand; its shell-specific directory semantics are not modeled.
  - **Only omp is known to reset the working directory for every command.** The hub derives that fact from the session's persisted configured agent key (`omp`), not the sid or agent-supplied permission fields, and passes it when compiling the policy. **For every other agent, policy never answers an execute request:** it always takes the ordinary pending path, regardless of rule action or whether the command contains `cd`. Other kinds are unaffected. The matcher keeps no directory state between requests; a person-approved `cd` in a persistent shell would invalidate its starting-directory assumption for every later command. Other agents' request shapes and cwd behavior have not been examined.
  - **These ask:** `$` anywhere (variables, `${…}`, `$(…)`, arithmetic expansion), backticks, `{` or `}` (including brace expansion), `(` or `)` (subshells and process substitution), backslash escapes outside single quotes, words or delimiter fragments starting with `~`, non-ASCII bytes and control characters other than unquoted newline. Unbalanced quotes and quoted newlines ask. Also unsupported: here-documents/here-strings; redirections other than `<`, `>` and `>>` (including descriptor prefixes/duplication); background `&`; unquoted comments beginning a word; malformed/empty commands or missing operands; and assignment-only or redirection-only commands at any command boundary.
  - Before a command word, a word containing `=` must be a POSIX assignment prefix: `NAME=value`, where `NAME` matches `[A-Za-z_][A-Za-z0-9_]*` and both the name and separating `=` are unquoted in the source token; the value may contain quoted fragments. Assignment eligibility is preserved before quote removal: an apparent prefix with quotes in its name or around its `=` asks instead of hiding the actual command word. Prefixes assigning **`CDPATH`, `PATH`, `IFS`, `ENV`, `BASH_ENV`, `HOME`, `PWD`, `OLDPWD`, `SHELLOPTS`, `BASHOPTS`, `GLOBIGNORE`, `LD_PRELOAD`, `LD_LIBRARY_PATH` or `LD_AUDIT`** ask even when their value is empty. Other literal assignment values remain subject to ordinary path/syntax checks.
  - An assignment-shaped word (`NAME=…`) following a redirection **before the command word** asks, even with valid assignment provenance. omp's embedded shell can execute that word as the command instead of treating it as another assignment prefix; assignments wholly before redirections and arguments after the actual command word retain the ordinary rules.
  - **Builtin/keyword classification is complete, not a partial denylist:** one shared table covers all POSIX/bash builtins and reserved words. Every reserved word and every builtin is refused in command position except the ordinary builtin allowlist **`echo`, `printf`, `true`, `false`, `test`, `[`, `pwd`**, exactly. Classification never bypasses other guards: the command-word glob guard below still refuses literal `[`. A `printf` format accepts each `%` sequence only as `%%` or `%[-+ #0']*([0-9]+|\*)?(\.([0-9]+|\*)?)?[diouxXeEfFgGaAcsbq]`: known flags, optional numeric/star width, optional precision, and a known printing conversion. All other sequences ask, including `n` with any flags (such as `%'n`), `(…)T`, length modifiers and a trailing lone `%`; `%%n` remains literal output. A missing format, a `printf` first operand starting with `-v`, and `test` with any `-v` operand also ask: Bash's variable-writing forms can change shell resolution state directly or through array-index arithmetic. **`cd` is separate**, permitted only by its exact modeled form above; `cd -` and all other forms ask. This refusal includes dispatch/state-changing builtins such as `eval`, `exec`, `source`/`.`, `command`, `builtin`, `enable`, `set`, `shopt`, `trap`, `export`, `readonly`, `unset`, `read`, `pushd` and `popd`, without limiting refusal to those examples.
  - As an additional **convenience refusal by command-word basename**, invoking common shells (`sh`, `bash`, `dash`, `zsh`, `ksh`, `fish`) or dispatchers **`env`, `nice`, `nohup`, `timeout`, `time`, `xargs`, `busybox`, `sudo`, `doas`, `su`, `watch`, `stdbuf`, `setsid`, `chroot`, `unshare`, `nsenter`, `flock`, `strace`, `ltrace`, `parallel`, `ssh`, `script`** asks, including invocation by a path. A new policy whose `programs` names one of these, a builtin that always asks, or a word with `*`, `?`, `[` or `=` is refused with 400 and the name, as that entry could never match; a policy that a session already has stays as it is. This is not complete dispatcher detection or a program-semantics guarantee; nested shell programs are not parsed.
  - A command word containing **`*`, `?` or `[` anywhere** asks. In an ordinary argument or redirection target, any path component that both contains one of those metacharacters and starts with **`.` or `[`** asks. Other ordinary-argument/redirection globs remain lexical candidates, not expanded: under the assumed default shell behavior they cannot match `/`, `.` or `..`, while the refused leading-dot/bracket forms could obscure traversal or hidden components. These syntax/evidence, assignment, builtin, dispatcher and glob guards apply to **every automatic execute decision**, including rules without `roots` or `programs`.
  - Paths are normalised **lexically** once per candidate: remove `.` and resolve `..` before component-wise containment, clamping `..` at `/`. Relative locations resolve against the starting command directory for execute and the session cwd for other kinds; relative command candidates resolve against every possible tracked cwd. `/home/u/proj-other` is not under `/home/u/proj`. No filesystem lookup or symlink resolution occurs: a symlink named inside a root counts as inside even if its target is outside. This also works for remote session paths without inspecting the hub filesystem. Bounds in §3.2.9 cap command bytes/words, aggregate fragment count/bytes before insertion, candidates/normalization work (including an explicit command cwd), possible directories and total root comparisons; excess asks. Repeated normalized paths are checked once per rule, not once per occurrence.
  - **Command-word checks are not program interpretation.** Without `programs`, roots constrain visible command words/path candidates, not which external program runs or what it does. With `programs`, the policy author chooses named programs and conventions to trust; the matcher still does not interpret arguments, dispatch, or script bodies. In particular, `git`/`make`/`tar -C` can change a program's own directory semantics without changing the tracked shell cwd; joined options such as `-o/etc/x`, response files such as `@file`, and interpreter/script arguments can name resources the lexical path checks do not correctly interpret. No program allowlist makes those semantics, symlinks or adapter truthfulness enforceable here.
  - `command` regexes inspect **both raw `rawInput.command` and a canonical rendering of the modeled command**. Canonical rendering removes word quotes/concatenation. For each simple command it writes the dequoted words first, in order, then that command's redirections in their original order with their targets; words/tokens are joined by single spaces. Original separator spellings (`;`, newline, `&&`, `||`, `|`) and redirection spellings (`<`, `>`, `>>`) are retained, but redirection positions among arguments are not: `git >/tmp/o push` becomes `git push > /tmp/o`. It is regex input, not a command to execute. For an **allow** rule, each `matches` pattern must match **both** texts, and no `notMatches` pattern may match **either**. For a **reject or ask** rule, each `matches` pattern must match **either** text, and a `notMatches` pattern excludes only when it matches **both**. Thus disagreement always resolves away from allow. A rule carrying `command` does not match a request without command evidence. Patterns use the Rust `regex` crate syntax, without backtracking, compiled with `RegexBuilder::size_limit(64 * 1024)` per pattern. **Unicode classes are large:** oversized-pattern errors recommend ASCII classes (`[A-Za-z0-9_]`, `[ \t]`) or a scoped `(?-u:…)`; the compiled-size limit is not relaxed. Policy bounds, program-entry validation and regex compilation are checked before any agent starts; oversized compiled patterns are validation errors, and invalid installation requests leave an existing session and its journal unchanged.
  - A raw command longer than **8 KiB** is not tested against regex patterns. Each decision starts a **100 ms** deadline, checked before each raw or canonical pattern search; a search already in progress is not preempted. When evaluation reaches a rule whose patterns would need evaluation and either limit is exceeded, the **whole decision asks**, never skips that rule or falls through to a later allow. Earlier decisions without patterns stand, and rules already excluded by kinds/programs/roots need no pattern evaluation. An empty `command` condition has no patterns to evaluate.
  - `allow` selects only an option whose ACP `kind` is `allow_once`, never `allow_always`; `reject` selects only `reject_once`, never `reject_always`. Missing required once-only options ask without consulting later rules. `ask` leaves the ordinary client-answer path unchanged. Elicitations never enter the matcher.
  - A policy answer is written as **one `permission_auto` event before sending the agent response**, never as a pending announcement. Thus neither live clients nor a replay can briefly expose it as pending; older clients skip the new event. A failed journal write sends only cancellation and tears the agent down under the existing fail-closed rule. Manual permissions retain their old journal shape; old journals load without a policy.
  - Policy answers permissions **only while a prompt turn is in progress and has not been cancelled**. A permission arriving after `acp.cancel`, or outside a turn (including after the cancelled turn's prompt response), asks even if policy would allow or reject it. It is journaled and held on the ordinary manual path, not `permission_auto`; clients may answer it or cancel again. The cancellation guard resets for the next accepted prompt.
  - A supplied spawn policy is journaled before spawn. Replacement/removal writes `policy` before success, waiting for its `fdatasync` (F-A61), and affects **future requests only**: requests already pending remain manually answerable, even if a replacement would allow or reject them. The journal is authoritative on restart and revive. The policy belongs to the sid's persisted `createdAt` incarnation; forget deletes it, creation never inherits it, and replacements carry `epoch`. Policy decisions do not mark events seen on a user's behalf.
  - The complete serialized policy is at most **256 KiB**, including JSON escaping and UTF-8 bytes. Validation counts output bytes without allocating an unbounded serialized copy. Journal folding also validates replacements: an oversized or otherwise invalid policy event **clears policy**, so every request takes the ordinary pending path until a later valid policy event. It never restores the policy that the invalid event replaced. A valid empty policy also removes it.
  - When the last replayed policy event is invalid, the hub emits one session `notice` of level `warn` per load, explaining that requests ask unless a later valid policy is set. A later valid or empty policy event suppresses the warning. The warning is journaled for replay; an existing warning following the invalid events suppresses another, so repeated restarts do not accumulate notices. A later newly invalid policy event can produce a new warning.

  Example: an explicitly installed outside supervisor's rule set, not a default policy; every non-match asks. Read/edit have their own roots-only rule, because command-conditioned rules cannot match them. The execute rule does not permit `cd`; add it to `programs` explicitly if modeled directory changes are desired. **Subcommand exclusions are best-effort**, even with canonical matching: `git -C . push` does not match `git\s+(push|...)`. Program argument conventions are not parsed; the real control against authenticated operations is **not giving the agent the credential**, not this regex:
  ```json
  {"rules":[
    {"action":"allow","kinds":["read","edit"],"roots":["$cwd","/nix/store","/tmp"]},
    {"action":"allow","kinds":["execute"],"roots":["$cwd","/nix/store","/tmp"],
    "programs":["cargo","nix","git","ls","cat","grep","rg","sed","head","tail","wc","node"],
    "command":{"notMatches":["sudo","git\\s+(push|tag|remote|config|reset|clean|checkout|switch|branch|rebase|merge|stash|worktree)","gh ","systemctl","ssh","scp","curl","wget","nc","kill","pkill","secrets","sops","~/","\\$HOME"]}}]}
  ```
- **Facts:**
  - `activity`: in the journal fold, `setup` from `spawn`/`authenticate` to `session`/`setup_error`; `turn` from `prompt` to `turn_end`/`turn_error`; otherwise `none`. Published snapshots additionally report `setup` for the entire active initial configuration batch, including after its `session` line, until its gate ends.
  - `pending` = unresolved requests.
  - `last` comes from `turn_end`, `turn_error` and `setup_error`.
  - An `update` that names another ACP session (`sessionId`) changes none of these: mode and options never, title, plan, usage and commands not once a `session` event has named this one.
  - `title` from `session_info_update`; `brief` is the first line of the first `prompt`, cut to 200 characters; `modeId` from `session`, `current_mode_update` and `mode`.
  - `configOptions` from `session.configOptions`, `update{sessionUpdate:"config_option_update", configOptions}` and `config.configOptions`. Each valid supplied list replaces the previous list whole in both the Summary and `AcpSessionInfo`, including an empty list; it is never merged by id. A valid list contains at most `ACP_CONFIG_OPTIONS_MAX` (64) options and serializes to at most `ACP_CONFIG_OPTIONS_BYTES` (64 KiB), with every member a supported option object. Malformed `session/set_config_option` results and `config_option_update` lists are rejected before journaling and keep the previous offering, but malformed setup or revive lists leave it empty because the `session` event carries none. Valid options survive a hub restart; an oversized offering in a legacy journal folds to none, including when a valid offering preceded it. A `session` without `configOptions` clears the previous offering.
    The page applies `config.configOptions` during journal replay too, without waiting for another `info` snapshot.
  - `modeId` can be an old mode: `codex-acp` tells a change only among its options.
    The page therefore shows the current value of the option with the id or category `mode`, for every agent that has one, and `modeId` only for the others.
    A client of the API should do the same.
  - `policy` comes only from `policy` events, with empty rules materialised as absent. `permission_auto` never adds a pending request.
  - User actions set `seenSeq = headSeq`: prompt, cancel, permission, elicitation, revive, authenticate.
  - An answer (permission, elicitation, cancel, or the agent's own cancel) is journaled **before** the response goes to the agent. If that write faults, the agent receives only the cancel marker, so it never acts on an answer the journal lacks.
- **Teardown.** One routine serves user kill, failed setup, fault, crash and shutdown.
  - **Stages for a deliberate kill:**
    1. `session/close`, only when the agent has a session and advertised `sessionCapabilities.close`; wait ≤ 2 s.
    2. Close stdin; wait ≤ 3 s.
    3. SIGTERM the original process group; wait ≤ 3 s.
    4. SIGKILL the original process group and the still-owned direct child.

    A hub stop skips step 1 and waits 5 s after closing stdin and 1 s after SIGTERM, so SIGKILL comes 6 s in.
    Every agent SIGKILL targets both, even on shutdown or panic; if the direct child changed groups, the hub never signals its new group.
  - **After agent exit, crash included:** the hub observes the exit with `waitid(WNOWAIT)` and drains stdout for ≤ 1 s.
    If stdout reaches EOF first, the agent has 3 s to exit before the process group is killed.
    If a write to the agent fails, it closed its input: the hub queues nothing more for it (`not_alive`), and when it has not exited after 3 s, journals a `notice{error}` and goes on with the stages above from SIGTERM.
    The hub sends SIGTERM to the group at finalisation and schedules SIGKILL after 2 s, without delaying the death record or viewer notifications.
    The escalation owns the unreaped leader through SIGKILL, so its group number cannot be reused even if no live members remain.
    Only then is the leader reaped.
    An actor panic transfers the same ownership to a 3 s escalation; `ECHILD` instead discards the number without signalling.
    Other observation errors switch to watching SIGCHLD and probing the owned child, retrying on a timer if waiting fails.
    These probes still prefer `waitid(WNOWAIT)`; if only the reaping wait can collect the status, cleanup no longer signals the released group number.
  - **Then finalise:**
    - write the death-invariant lines and `exit`, then `fdatasync`;
    - after a **user** `acp.kill`, set `seenSeq = headSeq` **after** finalising. Other kills (a failed setup, a fault, a hub stop) leave `seenSeq` alone.
  - **Not touched:** descendants that left the group with `setsid`/`setpgid` survive, like processes after an ssh logout.
- **SIGTERM shutdown** (`TimeoutStopSec=15` is systemd's external limit). Accepting has stopped first.
  1. Every session actor refuses later requests with `err{internal, "hub stopping"}`.
  2. PTY actors snapshot their screens and SIGHUP their sessions. Agent actors close stdin and, if the agent is still there, send SIGTERM to its group at 5 s and SIGKILL at 6 s, measured from the start of actor teardown, not the shutdown mailbox send.
  3. The shared 5 s `HANGUP_WAIT` starts only after the hub has fenced in-flight epoch writes and awaited every shutdown mailbox send.
     A stalled mark write or a full mailbox delays the start of this deadline.
     Each exit is recorded with `reason:"hub_restart"` and the observed `code`/`signal`, both null if the child was already reaped.
  4. As soon as all acknowledgement channels resolve or close, or the shared 5 s grace expires, the hub sends SIGKILL through all pending PTY handles and to all pending owned agent groups, including those of sessions already forgotten.
     This can shorten the ordinary grace; later escalations fire immediately.
     After sending KILL, the hub waits up to 3 s more (`KILL_WAIT`) for any outstanding exit records.
  5. Exit 0.

  `KillMode=mixed` reaps the rest, and the next start completes any record the stop did not finish.

#### 3.4.6 Derived state: `wb_proto::state::derive(&Summary) -> State`

`State` is one of: `idle`, `running`, `waiting_permission`, `waiting_input`, `done`, `error`, `exited`, `detached`, and `background`, which `derive` never gives: only an observed session has it (§3.8.3). Only the web calls `derive`; the function is pure, and its table tests are normative.

```
Both kinds:
  0. fault != null                           -> error
PTY:
  !alive                                     -> exited
  fg.leader == false                         -> running
  otherwise                                  -> idle
ACP (a = summary.acp), first match wins:
  1. a.pending has a "permission"            -> waiting_permission
  2. a.pending non-empty                     -> waiting_input
  3. a.last && a.last.seq > a.seenSeq && a.last.outcome in {error, refusal, max_tokens, max_turn_requests} -> error
  4. alive && a.activity != "none"           -> running
  5. !alive && a.revivable                   -> detached
  6. !alive                                  -> exited
  7. a.last && a.last.seq > a.seenSeq && a.last.outcome != "cancelled" -> done
  8. otherwise                               -> idle
```

- **`revivable`**, computed by the fold, holds when all of these are true:
  - `agentSessionId != null`;
  - the last initialize advertised `loadSession` or `sessionCapabilities.resume`;
  - no `setup_error{revive_failed}` since the last `session` event.

  A session that never got an `agentSessionId` (for example a logged-out claude) is not revivable, and the card offers **Start new session**.
- **A fault clears** on PTY respawn, on a successful journal probe, or on forget.

**Attention mapping:**

| Level | States |
|---|---|
| `bad` | `waiting_permission`, `waiting_input`, `error` |
| `normal` | `done`, and the frontend's aggregate line "N agents detached" |
| none | `idle`, `running`, a single `detached`, PTY `exited` with `reason:"hub_restart"` |
| the existing "ended" item | other PTY `exited` |

#### 3.4.7 What survives what

| Event | Processes | Pending requests | ACP transcript | PTY screen | Board, notes |
|---|---|---|---|---|---|
| Web restart or crash, browser reload, network blip | all survive | survive, re-shown, first answer wins | full | **lossless resume** from the ring on the same page; exact snapshot on a new page | on disk |
| Reverse-proxy reload | survive; sockets stay open (`stream_close_delay 5m`) | same | same | same | same |
| Hub restart (manual or crash) | all end | resolved `by:"hub"` | full; turn marked interrupted | last snapshot (≤ 30 s stale on a crash, exact on a clean stop) | on disk |
| Reboot | same as a clean hub stop | same | same | exact snapshot | on disk |
| Disk full | survive (PTYs); the affected agent is stopped with `fault` | cancelled | intact up to the fault | what cannot be written (snapshot, exit) is kept in memory and tried again until it is on disk (§3.4.2); lost if the hub stops first | – |

### 3.5 Browser contract (wb-web)

#### 3.5.1 `/pty`, kept wire-compatible with the prototype plus additive fields

Client to server. Frames that are not JSON objects, and unknown `t`, are ignored.

| t | Fields | Notes |
|---|---|---|
| `open` | `id, cmd, parent, cwd, cols, rows, env, shell?, attach?, spawn: bool, resume?: {stream, out}, expectedEpoch?: u64` | Only the JSON value `true` spawns: `false`, `null`, `"true"`, `1` and an absent `spawn` only attach (M0 treats absent as true, §10). The web ignores `cmd`/`env`/`cwd`/`parent`/`shell`/`attach` unless `spawn` is true. With `spawn:true`, `attach` names an observed record and excludes `cmd` (§3.8.3). `tmux` is ignored. A malformed `resume` is dropped. `cols` and `rows` default to 80 and 24. |
| `in` | `d` | split by the web at 1 MiB char boundaries |
| `resize` | `cols, rows` | sent only when the page is visible and focused and the card is active or the visible terminal has focus |
| `kill` | `session: true\|false\|absent, epoch?: u64` | `forget = (session === undefined)`; an attached owner kills only the epoch acknowledged by its open. |

Server to client:

| t | Fields |
|---|---|
| `hello` | `new, resumed, replay?, stream, out, epoch, cwd?` |
| `out` | `d, out` |
| `fg` | `comm, cwd` |
| `exit` | `code, signal, reason` (sent right after `hello` when the reply carried `exit`) |
| `gone` | `epoch`, then close 1000 |
| `error` | `error, code?`. `code:"not_found"` makes the card show "No session: press Enter to start {cmd or a shell}". |

**Web mapping:**
- `open` with `spawn:true` becomes `pty.open{…, spawn:{argv, shell?, cwd, cwdFrom: parent, env:{CANVAS_NODE, …env}}}`:
  - a non-empty browser `shell` becomes `SpawnPty.shell` and also `argv[0]`. With no `shell`, `SpawnPty.shell` is absent and `argv[0]` is the `defaultShell` from that socket's hub `hello`;
  - `argv` is `[name]` when `cmd` is empty, else `[name, "-c", cmd]`;
  - the web does not validate the name. An unknown one gets `bad_request` from the hub, which reaches the browser as `error` and a close 1000 (see Failed open);
  - with `spawn` false, the `spawn` field is omitted.
- `resume` passes through.
- `expectedEpoch` requests a guarded attachment. Its acknowledged epoch guards the socket's input and resize, and the web ignores `kill` on that attachment.
- A second `open` on the same socket first detaches the previous sid.
- `input_overflow` becomes a local `out` notice, never `error`. An `internal` error ("session reloaded") for the attached sid closes the socket with 1011. Any other asynchronous hub error is logged and not shown.

**Frontend spawn rule.** `spawn:true` is sent only:
- on the first open of a card created in this page by a user action or a `wb create_node` call;
- on Enter on an ended or not-found card without a guarded session attachment.

Every page-load open and every reconnect sends `spawn:false` with `resume`. The frontend clears its spawn flag as soon as an open is sent, so a reconnect never spawns: a card whose first open meets 1013 or a lost hub reconnects with `spawn:false`, gets `not_found`, and asks for Enter again.

**Failed open.** A failed open sends `error{error, code}` and then closes 1000 (§3.5.4). The frontend does not auto-reconnect after a 1000 close. An ordinary card shows ended or not found, and Enter re-opens with `spawn: true`.

**Card removal and undo.** Removing a card detaches its socket. Undo attaches only to the card's known host and session epoch (`expectedEpoch`), without spawning. If that identity is unknown or no longer available, the card stays disconnected; opening a new shell is a separate action. The guard survives a page reload. End the process of a guarded attachment separately via the session CLI or API.

**Explicit routed reattachment.** Even after Undo is gone, Attention lists recently removed routed shells that this device verified on this board. Selecting an entry adds a guarded shell card for that route and epoch; Workbench uses the current credentials for that configured route, never a serving session with the same ID. If the route is no longer configured the entry cannot open; if the session has ended or been replaced, the card stays disconnected.

#### 3.5.2 `/acp`, one socket per `acp` card

Client to server. An optional `rid` (any non-null JSON value) is echoed verbatim on `error`. `open` MUST be first and appear only once.

| t | Fields | Becomes |
|---|---|---|
| `open` | `id, since, epoch?, agent?, cwd?, config?: ConfigOption[], policy?: Policy` | `acp.open{sid, since, epoch, spawn: agent && cwd ? {agent, cwd, config, policy} : absent}`. `config` is the same ordered string-or-boolean array as `SpawnAcp.config`, not the API's object. Policy is validated before forwarding the spawning open. |
| `prompt` | `blocks` | `acp.prompt` |
| `cancel` | `epoch?` | `acp.cancel`; the Workbench viewer supplies the displayed incarnation |
| `permission` | `req, epoch, outcome` | `acp.permission` |
| `elicitation` | `req, epoch, response` | `acp.elicitation` |
| `set_mode` | `modeId, epoch?` | `acp.set_mode`; the Workbench viewer supplies the reviewed incarnation |
| `set_config_option` | `epoch, configId, value: string\|boolean` | `acp.set_config_option` |
| `seen` | `seq` | `acp.seen` |
| `revive` | `epoch?` | `acp.revive`; reader revive requires a guarded request |
| `authenticate` | `methodId, epoch?` | `acp.authenticate`; native login uses the guarded form when supported |
| `kill` | `forget, idle?, epoch?` | `acp.kill` with the supplied epoch and `idle`. With `forget`, the web closes 1000 after the (late) `ok`. |

Server to client:

| t | Fields |
|---|---|
| `hello` | `status: "new"\|"attached", acpIncarnationActions: boolean, info: AcpInfo, head, from, reset, configErrors?: ConfigError[]`. Opener-only errors are top-level, omitted when empty, not part of `info`. |
| `ev` | `ev: JournalEvent` |
| `replayed` | `head, truncated` |
| `info` | `info: AcpInfo`. `info.session` is **omitted when unchanged** since the last one sent on this socket. |
| `error` | `error, code, rid?` |
| `gone` | `epoch`, then close 1000 |

`AcpInfo = Summary + {state, session?}`.

The relay carries config options in `info` and journal `ev` messages and accepts `set_config_option` for a future page. A configured open receives its `hello` only after the hub's initial batch ends or terminates; its `info` already contains the resulting full option list. F-A49 adds no page controls or other `web/` changes.

A non-empty `open.config` requires the connected hub's `acpConfig:true`. Otherwise the relay sends `error{code:"bad_request", message:"hub does not support session configuration"}` and closes 1008 without forwarding the open. Missing or empty config remains usable with an older hub.

**Mixed releases.** The relay checks the hello from **the hub connection that will carry the request**. A guarded `revive` or `authenticate` needs `acpIncarnationActions:true`; the earlier `sessionActionEpoch` bit covers guarded prompt, cancel, mode and kill, not these two operations. With an unsupported guard the relay returns `bad_request` with the browser’s `rid`, forwards nothing, and keeps the socket open.

The browser enables draft recovery, queues and reader controls for stop, settings and revive only after its own `/acp` hello confirms incarnation support. An older relay omits that confirmation; a new relay with the pre-change hub reports false. Neither a version string nor `/rpc` supplies it. With that hub ordinary keyed Send and confirmed Start new session keep their existing epoch checks. Explicit card revive, native login, Stop and mode selection remain available as legacy SID-only operations, not as guarded reader actions.

**Errors and closes:**
- **Before `open`:** a malformed message, a message that is not `open`, or an id that sanitises to empty gets `error{code:"bad_request"}`, then close 1008. No `open` within `CARD_OPEN_DEADLINE` also closes 1008.
- **After `open`:** a malformed message gets `error{code:"bad_request"}` and is not relayed; a second `open` gets `error` "open was already sent". In both cases the socket stays.
- **Commands are relayed as soon as `open` is sent**, without waiting for its `ok`. The hub rejects blocked actions with `busy` throughout a non-empty initial batch, rather than retaining them for later. The web closes 1011 if the hub has not answered an ordinary open within 10 s; for a non-empty config array the outer reply wait is `40 s × (1 + number of options)`, covering setup and each sequential option with grace. This is a web reply deadline, not a replacement for the hub's setup idle timeout.
- **A failed open** sends `error` with the `rid` echoed, then closes 1000.
- **`kill` with `forget`:** on `ok` the web closes 1000, with no message before it; on `err` it sends `error` and the socket stays.
- **`gone`** is sent as `{t:"gone", epoch}`, then close 1000.
- **A hub `err` for this sid with code `internal`** ("session reloaded") closes 1011, so the card reconnects and opens again from its cursor. Any other asynchronous error for this sid is sent as `error` without a `rid`. Errors for other sids are only logged.
- **Journal events of an unknown kind** are not relayed. Events are re-serialised from typed journal events with their payloads verbatim.
- **An oversized request** is refused locally. The web encodes each hub request once. Re-encoding can make a request longer than the browser's message (a number such as `1e15` is written as `1000000000000000.0`), so if the line would exceed `MAX_LINE` + 1 bytes the web answers `error{error:"message too large", code:"bad_request", rid}`, forwards nothing, and keeps the socket. The hub connection is never ended by a browser message.

**Card rules:**
- **Cursor:** skip an `ev` with `seq <= this.seq`, otherwise apply it and set `this.seq = ev.seq`.
- **Reset:** `hello.reset:true` clears the transcript, the pending map **and `this.seq = 0`** before the replay.
- **Epoch:** the card's epoch is `info.createdAt` from `hello`. It is sent on `open` (reconnects), `permission`, `elicitation` and `kill`.
- **Spawn fields:** `agent`/`cwd` are sent only for a card created in this page, or after **Start new session**. On a page load the card opens without them. On an ordinary card, `not_found` shows "No session" with Start new session.
- **Start new session:**
  1. Confirm replacing the session in a native dialog, then send `kill{forget:true, epoch}` and show "ending…". If no session exists, start a new one directly.
  2. On close 1000 after `ok`, open a new socket with `since:0, agent, cwd`.
  3. The `gone` for the old epoch is ignored.
- **Duck typing:**
  - `dead = !info.alive`;
  - `input(d)` with a trailing `\r` → `prompt`;
  - closing a card detaches without stopping or forgetting the process;
  - explicit, confirmed `end()` → `kill{forget:false, epoch}`.
- **Undo removal:** restore the original host and epoch (retained on reload), attach without spawn, and recover the local draft without sending it. An unknown or unavailable attachment stays disconnected.

#### 3.5.3 `/rpc`
**Kept:** `sample`, `limits`, `tool_result`, `tool_error`, `cancel`, `cmd_result`, and on the server side `text`, `tool`, `done`, `error`, `ok`, `cmd`. wb-web does not run `sample` itself: it forwards `sample`, `tool_result`, `tool_error` and `cancel` to edwind over its `edit.sock` connection as `sample{sid, tab, …}` and the like, with `sid` a stream id unique in the web process and `tab` the socket's id, and maps edwind's `sample.text`, `sample.tool`, `sample.done` and `sample.error` back to the tab's `id` (edwind spec §12.2). `limits` is `call sample-limits`. A `sample` while edwind is down or reports no model backend is answered `error{id, code: "sampling_disabled"}`, and `limits` with `value: null`. When a socket closes with streams open, wb-web sends `cancel{sid}` for each (R12.8).

**Changed:** `cmd` goes to the leader only (§3.3).

**New, client to server:** `active{ago}`, where `ago` is ms since this tab was last visible and focused (0 when it is now). It is sent on the serving `/rpc` connection on every (re)open, on `focus`, and on `visibilitychange` to visible. Only that connection can dispatch board commands; routing a terminal or file listing to another daemon does not delegate control of the board.

**New, server to client:**
- `hub{status: "up"|"down"|"incompatible", version?, build?, startedAt?, stale?}`. Only an `up` hub adds the other fields. The first message of a connection also has `webBuild`, the name of the web build served, when the web root has a `build.txt`; a page of another build then offers to reload (F-A67);
- `sessions{sessions}` on connect while the hub is up, and again each time the hub comes up;
- `session{session}`;
- `gone{sid, epoch}`;
- `board{etag}` on connect, with the board's current tag (`"empty"` when there is none) right after `hub`, and after every successful board PUT, to all clients. The connect one covers a save between a tab's `GET /api/board` and its subscription, and one made while the tab was disconnected; the frontend handles both alike (F-A7);
- `notes{gen}` whenever edwind reports an index change (edwind spec R11.7), to all clients;
- with `api` in `web.json` (§3.8): `observed{sessions}` last on connect, with every record of the registry as `GET /v1/observed` lists them (§3.8.3), then `observed_put{session}` and `observed_gone{oid, key}` as records change (`oid` is the record's `id`: a top-level `id` on this socket names a call's reply), at most every `OBS_PUSH_EVERY`. A client that fell behind gets the connect messages again. Without `api` none of the three is sent.

**Frontend rules:**
- `OBS[id]` is replaced whole by `observed`, upserted by `observed_put` and deleted by `observed_gone{oid}` (F-A47).
- `SESS[sid]` is upserted from `/rpc` and `/acp`.
- `gone{sid, epoch}` deletes `SESS[sid]` only when `epoch` equals the entry's `createdAt`, and records a tombstone `(sid, epoch)`.
- Later upserts carrying a tombstoned `(sid, createdAt)` are ignored.
- An upsert with an earlier `createdAt` than the entry's is ignored: it is of the session before (F-A61).
- `sessions` replaces `SESS` as it is, also by an earlier `createdAt`: a session whose journal can be read again after a fault comes back under its own.
  It also takes away a session known only from its card, until its next message on `/acp`.
- An upsert of a `(sid, createdAt)` that `/rpc` has listed and that its newest `sessions` leaves out is ignored until `/rpc` tells of it again (F-A61).

#### 3.5.4 WebSocket close codes

| Code | Meaning | Frontend |
|---|---|---|
| 1000 | Final: failed open (`error` sent), kill-forget done, or `gone` | no reconnect; keep the card's state |
| 1001 | No frame from the browser for `WS_DEAD` (the web pings every `WS_PING`) | reconnect with backoff |
| 1003 | `/edit` only: a binary frame, or a text frame holding a newline (edwind spec R9.17) | no reconnect; show the error |
| 1008 | Protocol violation (a bad first message or id) or open deadline | no reconnect; show the error |
| 1009 | Message too big | no reconnect; show the error |
| 1011 | Hub connection lost, no hub reply to `open` within 10 s, or "session reloaded"; on `/edit`, edwind closed its end | reconnect with backoff |
| 1012 | wb-web restarting | reconnect with backoff |
| 1013 | Hub unavailable; on `/edit`, no `editSocket` configured or edwind not accepting | wait for `/rpc` `hub{up}`, then reconnect; on `/edit`, the frame runtime's own backoff (edwind spec R7.16) |
| other / abnormal | network | reconnect with backoff: 500 ms doubling to 30 s, equal jitter |

#### 3.5.5 `/api` endpoints (v1)

**Behaviour that applies to every endpoint:**
- Every `/api` response has `Cache-Control: no-store` and is JSON unless noted below. Errors are `{"error":…}`, except the artifact 409 and board 412.
- Body cap: 32 MiB for board, artifact and db PUT and for `POST /api/blob`, 1 MiB elsewhere.
- No mutation uses GET.
- `?token=` and `X-Token` are accepted and ignored.

| Endpoint | Contract |
|---|---|
| `GET /api/info` | `{host, board, home, edit, mesh, brain, editUp, sample, models, notes, notesExists, state, dist, tmux:false, artifactOrigin:null, agents:[{name,label}], shells:[name], defaultShell, hub:{status, version, build, proto, startedAt, stale}}`. `board` is the configured board file (§3.5.5); device settings belong to that board, not the host name (F-A22). `edit` is `true` when `web.json` has an `editSocket` (edwind spec R9.20: app.js then renders pages through Edwin frames over `/edit`); `editUp` is whether wb-web's own edwind connection is up right now (not cached). `mesh` is `true` when `web.json` has `api` (§3.8): `/rpc` then carries the observed sessions and the page shows them (F-A47). `brain` is `true` when `web.json` has `brain`. `shells` and `defaultShell` come from the hub's `hello`. While the hub is not up, `agents` and `shells` are `[]`, `defaultShell` is `null` (as it is when the hub reports an empty one), and `hub` carries `status` alone, plus `proto` for an incompatible hub (`version`, `build`, `startedAt` and `stale` are `null`). `sample`, `models` and `notesExists` come from edwind's `status` command (cached for 5 s); while edwind is not configured or not up they are `false`, `{}` and `false`. `dist` is `null` until the build artefact arrives. Drops `port`, `artifactPort`, `bind`. |
| `GET /api/sessions` | `{host, sessions: Summary+state}`; 503 when the hub is down or incompatible |
| `GET /api/status` | `{host, time, load, mem:{total, available}, uptime, disk:{total, free}, sessions:{alive, tmux:0, byState}, units, edit}`. Each host figure is `null` if it cannot be read, and `sessions` is all `null` while the hub is not up. `units` counts the cached systemd listing (`total`, `active`, `failed`, `failedNames` and `error`). `edit` is `{up:true, version, build, clients, buffers, journalBytes, imageGen, loopLagP95Ms, ackP95Ms}` from edwind's `status` command, and `null` while edwind is not configured or not up (edwind spec R15.11). |
| `GET /api/pty/{id}/capture?lines=` | `{id, tmux:false, text}`. `lines` defaults to 200 and is clamped to 1..=1000; a non-integer gives 400 "bad query", and an id that sanitises to empty gives 400 "bad id". Hub `not_found` or `kind_mismatch` → 404; hub down → 503; no hub reply within 10 s → 504; any other hub error → 502. |
| `GET /api/board` | body is the board or `null`. `ETag: "<size>-<mtime_ns>-<ino>"`, or `"empty"` when no file exists. |
| `PUT /api/board` | A body that is not valid JSON → 400 `{error:"invalid JSON: …"}`, before any `If-Match` check. `If-Match` required:<br>- missing → 428 `{error:"If-Match required"}`;<br>- anything but exactly one value equal to the current tag → 412 `{error:"board changed elsewhere", etag}`, with the current tag in the body only. Weak tags, `*`, comma lists and repeated headers are compared as plain strings and never match;<br>- `"empty"` with no file → 204;<br>- `"empty"` with a file → 412.<br>On success: 204 with the new ETag, an atomic write, and `board{etag}` on `/rpc`. Check and write happen under one mutex.<br>**Migration guard (edwind spec R8.20), under the same mutex, whatever the flags say:** when the body is an object whose `nodes` is an object keyed by id, every incoming node whose stored version has `buf` keeps that `buf`, and `text` and `anchors` are stripped from every node that ends up with `buf`; the amended body is what is written and what GET returns. Any other body shape (`{"v":0}`, `null`, an array `nodes`) is written as sent. **First `buf` (R8.19):** when a PUT brings `buf` to a node whose stored version had none and `<boardsDir>/<host>.pre-edwind.json` does not exist, the stored board is copied there (0600) before the write; the copy is never overwritten. |
| `GET /api/ls`, `GET /api/stat` | same shapes. A path is `~`, `~/…` or absolute (anything else is 400), with `.` and `..` resolved lexically. `ls` lists directories first, then by lowercased name, at most 2000 entries: `{path, host, entries:[{name, dir, size, mtime, dev, ino, nlink?, mount?, link?}]}`. |
| `GET /api/cat` | `{path, text, size}`. `limit` default 64000, clamped to 1..=8 MiB. Regular files only, opened non-blocking (a FIFO is refused); a NUL in the first 4000 bytes gives `"(binary file)"` as the text. |
| `GET /api/raw?path=` | PDF cards (F-A40). The bytes of a regular file (same path rules and non-blocking open as `cat`) whose first bytes are `%PDF-`; anything else is 400 `{error:"only PDF files are served raw"}`. `application/pdf`, `Accept-Ranges: bytes`, `Content-Disposition: attachment`, `Content-Security-Policy: default-src 'none'; sandbox`; one `Range: bytes=a-b` (or `a-`, `-n`) answers 206 with `Content-Range`, a range past the end 416 with `Content-Range: bytes */size`, several ranges or a malformed header the whole file. Streamed in 64 KiB chunks, no size cap. |
| `POST /api/mv` | `{src, dst}`, both absolute or `~/…`. No-clobber via `renameat2(NOREPLACE)`; `src` is not resolved, and a `dst` that is an existing directory receives the source's base name. **Refuses** with 400 a `dst` in, on or above each entry of `web.json`'s `refusePaths` (the list Nix also writes into `edit.json`, edwind spec R14.8), or without that key `~/.ssh`, `~/.config/systemd` and `~/.local/share/systemd`, as written and with symlinks resolved. The check runs on the path and again on the real path of an `O_PATH` descriptor of the destination's parent, and the rename is made relative to that descriptor, so swapping a path component for a symlink cannot redirect it. Success: `{ok:true, src, dst}`. An existing `dst` → 400 "destination exists"; any other failure (`EROFS`, `EXDEV`, …) → 400 with the OS message. With `editSocket` set the move is edwind's `rename-file` instead (edwind spec R4.49, R6.1), with the paths expanded as above: both ends must be inside edwind's writable paths and out of the refusal list (a source in or above it is refused too), edwind's own directories never move, no-clobber holds by claiming the destination before the rename, and the buffers visiting the file follow it. Success then adds `from` and `to`, the buffer ids of both ends (and `dir: true` for a directory). Refusals stay 400; while edwind is down the answer is 503 and nothing moves. |
| `GET /api/nodes?limit=`, `/api/links`, `POST /api/journal` (`day` required), `POST /api/notes/append` (`path` and `text` required; `by` defaults to `{kind:"web"}`) | prototype shapes, produced by edwind: each is a `call` over `edit.sock` (`notes-nodes [{limit}]`, `notes-links []`, `notes-journal [{day}]`, `notes-append [{path, text, by}]`) whose `value` is the body. A `result.error` or `error` from edwind maps by code: `bad_request` 400, `no_buffer` 404, `refused_path` 403, anything else 502, with edwind's message; no answer in 10 s is 504. Every one of them is 503 `{error:"edwind is not running"}` while edwind is unreachable (edwind spec R11.8). Without `editSocket` in `web.json` the routes also return 503. |
| `GET /api/cards`, `GET /api/decks`, `GET /api/reviews?after=&limit=`, `POST /api/reviews` | Brain's flashcards, decks and reviews (brain API §14) through edwind, for the Review view: `brain-cards []` answers `{cards:[{id, title, props, tags, decks}], truncated}` (every page, edwind stops before its reply passes one protocol line); `brain-decks []` answers `{decks:[{id, kind, title, tags, cards}]}`; `brain-reviews [{after?, limit?}]` answers one page `{reviews:[{cursor, id, card, grade, reviewed_at, duration_ms, mode, created_by, created_by_title, received_at}], cursor}` in the order Brain received them (`after` digits, `limit` 1–200, else 400 here); `brain-reviews-add [{reviews}]` takes 1 to 500 reviews `{id, card, grade, reviewed_at, duration_ms?, mode?}` (400 here unless each is an object with a string `id`, `card` and `reviewed_at` and an integer `grade`), all or none, and answers `{reviews}`, a resent id as stored with `existing:true`. edwind gets 120 s for the cards and 30 s for the others, past its own 15 s wait on Brain. A Brain condition answers `{error, condition, status?, review?, unknownOutcome?}`: `brain-unavailable` 503, `brain-refused` with Brain's status when it is 400, 403, 404, 409, 413, 422 or 429 (a 401 is 403 here, as wb-web's own 401 means signed out) and 502 otherwise, `wrong-type-argument` 400. `review` is the 1-based index of the refused review, always a number. Other edwind errors and the 503 without edwind are as for the notes routes. |
| `GET /api/brain/tasks?state=&tag=&q=&limit=&offset=` | Brain task list, `{tasks:[…]}`, with only the task fields used by the view; `q` is brain's search expression. |
| `POST /api/brain/tasks`, `PATCH /api/brain/tasks/{id}` | Add or edit one brain task and return its stored result. Writes are size-limited and accept only title, body, state, priority, scheduled and deadline (`due`), plus `tags` on create or `add_tags` and `remove_tags` on edit. Edits require `expect_revision` and a full node id. Brain's JSON refusals retain their status and message, except that the credential is redacted. |
| `GET /api/brain/agenda?from=&days=&tag=` | Brain's overdue, dated and undated next tasks, `{overdue, dated, next}`, with stored dates only. `dated` maps each date that has tasks to its rows; a task due and scheduled on the same day is one row, its `why` `due+scheduled`. The view intersects text and state matches from the task list; it does not reinterpret brain's search language. |
| `GET /api/brain/journal?date=&to=&tz=` | Brain's journal entries of one day, or of `date` to `to` inclusive: `{entries:[{id, date, occurred_at, title, body, truncated}], truncated}`, at most 50 in time order. `tz` only sets the zone `occurred_at` is shown in. Brain lists a 240-character excerpt, so only an entry that fills it costs one more read (four at a time, all within the request's time limit); an entry that has gone meanwhile is left out. `body` is cut at 16,000 characters, and the entry's `truncated` says so. |
| `GET /api/brain/due?limit=&tz=` | Brain's flashcards to review now (Brain 0.22 or later): `{counts:{due, new, learning, reviewed_today, total}, cards:[{id, front, back, decks:[{id, title}], state, due_at}]}`. `limit` is Brain's, 1 to 100, else 20; `tz` sets when the day begins. The counts are of everything due, whatever the limit. |
| `POST /api/observed/{id}/message`, `GET /api/observed/{id}/messages` | The page's door to the `/v1` endpoints of the same names (§3.8.2), with the same bodies and answers. |
| `GET /api/finished` | The closing records in Brain that the owner has not read (F-A57): `{records: [{id, at, number, name, summary, result, needs, open, text, apart}], cursor}`. `summary` holds the items of the part "Result" as `{label, text}`, the labels being Goal, Done, Proof, Not done and Your step; it is empty when an item has no such label, and `result` holds the part then. `result`, `needs` and `open` are at most three sentences each, empty when there is nothing; `text` is the whole record. `apart` says that the text came from the project's own folder, since Brain has only that the session finished. |
| `POST /api/finished/{id}` | The owner has read it: `{cursor, text?}` for a record, with the `cursor` of the list that showed it, and `{text?}` for a session that ended without one, by its observed id. `text` (at most 8 KiB) also opens the session again with it. With `text` the session is opened first, so a text is never lost with the record. 409 with the reason in `error` when the record was written to since, when no token may acknowledge, or when the session cannot be opened: it is open, another session has led the project since, or `projectsDir` is not set. |
| `GET /api/brain/artifacts` | The pages, films and builds that agents made (F-A69), Brain's `/v1/artifacts` in Brain's order, read in at most ten parts because Brain ends an answer at a size of its own: `{artifacts: [{id, title, about, type, state, question, why, remark, replaces: [{title}], project, version, open: {url, host, path, held}, changed_at, news}], more, cursor}`. 404 with a Brain that has no such list. |
| `POST /api/brain/artifacts/{id}` | `{cursor, answer?}`, with the `cursor` of the list that showed it. Without `answer` the owner has seen its news; `"answered"` or `"not needed"` says that its question no longer waits. 409 when it was written to since or no token may acknowledge, 404 when it does not wait. |
| `GET /api/brain/changes` | Same-origin `text/event-stream` with `tasks` events (`ready`, `changed`, `unavailable`), not task data. One brain task-feed long poll serves every tab; the view re-reads snapshots on invalidation and periodically because tasks that become hidden leave no final feed event. |
| `GET /api/brain/records?q=` | Brain search (`/v1/search`), accepting the service's query syntax including `kind:` and `tag:`. Blank means recent. At most 200 characters of query and 50 results. Returns `{records, truncated}`; rows include title, kind, tags, trust, and any matching snippet. |
| `GET /api/brain/records/{id}`, `GET /api/brain/records/by-org-id?value=`, `GET /api/brain/records/by-markdown-id?value=` | One record by full node UUID or by an exact Brain identifier in the named scheme. A Markdown ID is 1–200 ASCII letters, digits, underscores or hyphens. Returns its text, revision, whether it is held, links (`forward: false` for backlinks), up to 20 previous revisions' metadata (`history: null` if unavailable), and `page`, true for a note whose text Brain reads from an HTML page and will not have edited (F-A64). Hidden, deleted and unknown records all answer 404. |
| `GET /api/brain/held-notes` | `{records, truncated}`. Checks up to 50 non-file candidates among the latest 200 titled notes. The list excludes notes projected from files and says when a scan limit may have left results out. |
| `PATCH /api/brain/held-notes/{id}` | With the same configured credential, checks that the full UUID still names a visible note held in Brain and submits only the text `body` and integer `expect_revision`. Returns the saved record (`history: null`) or 409 `brain_note_conflict` without the competing text; re-read the record to compare it. A note that is an HTML page is refused here with 400. There is no general record write or access to client-chosen upstream URLs. |
| `GET/PUT /api/db/{node}` | The page's document store (M5-W3), `<stateDir>/artifacts/<node>/db.json`. GET is the stored object, `{}` for a node that never wrote one. PUT takes a JSON object (else 400) and answers 204; the frontend PUTs `{docs}` 400 ms after a write and also keeps it in the board node, and a node whose board copy has no docs takes the server's on mount. A `node` that is not `[A-Za-z0-9_-]{1,64}` is 400 "bad id". |
| `GET/PUT /api/artifact/{node}` | Stored versions (M5-W3) live in `<stateDir>/artifacts/<node>/`: `meta.json` holds `{head, versions:[{sha, at}], capabilities}` and `v/<sha>.json` holds `{kind:"page", html}` or `{kind:"files", files:{path:{text}}}`, optionally with `dependencies` mapping each SRI digest to `{mime, data}` (base64 bytes). `sha` is the full SHA-256 of the content JSON; `at` is UTC `YYYY-MM-DDTHH:MM:SS`. GET returns `{meta, content, url:null}` for the head or `?v=SHA` (unknown → 404); no artifact is `{meta:{head:null, versions:[], capabilities:{}}, content:null, url:null}`. PUT accepts `{html?, files?, dependencies?, capabilities?, ifMatch?}`: `html` replaces the page; `files` patches the head (a page counts as `index.html`; a string or `{text}` sets a file, `null` or `{delete:true}` removes it; a relative path has no empty, `.` or `..` segments and is at most 256 bytes). Capabilities alone need a head and do not change its version. A supplied `ifMatch` (`null` meaning none) not matching the full head returns 409 `{error:{code:'conflict', message, head}}`; omission is unconditional. Equal content returns `changed:false`; publishing a previous version moves it to the end of the 30-entry history. Check and write happen under one lock. Success: 200 `{version, changed, meta, url:null}`. There is no public artifact URL. The host prepares an opaque document using the [artifact security rules](ARTIFACT-SECURITY.md). |
| `POST /api/blob` | Images (F-A32) and PDFs (F-A40) on the canvas. The body is the raw bytes of one image or PDF; its first bytes must say PNG, JPEG, GIF, WebP, AVIF or `%PDF-` (the request's `Content-Type` is not read), else 415 `{error:"not an image or a PDF: PNG, JPEG, GIF, WebP, AVIF or PDF"}`; an empty body is 400. The bytes are written once (0600, atomic) to `<stateDir>/blobs/<sha256 hex>`; the same bytes again write nothing. 200 `{hash, type, size}`. |
| `/api/tmux*`, `/api/hosts`, `POST /api/cmd`, `/api/backlinks`, `POST /api/index/rescan`, `DELETE /api/artifact/{n}`, `GET /api/journal`, `/mcp` | 404 |
| `OPTIONS`, wrong methods | 405, no CORS headers |

**Without edwind:** the notes, card, deck and review endpoints answer 503 `{error}` when `web.json` has no `editSocket`, as they do while edwind is down, and `/api/info` reports `notesExists:false, sample:false`. (Until 2026-11-11 they answered the shapes of an empty `notesDir` then; every deploy runs edwind.)

**Review data path.** The Review view reads every card and deck on load and every page of reviews from cursor `0`, then only the reviews after the last cursor on a reload (`r`). The reviews are read even when the cards or decks fail; when they cannot be read to the end (an error, or a non-empty page whose cursor does not move on), the view says so and offers nothing to grade. Cursors compare as numbers. A card is one Brain record with one schedule: a reverse card is shown as basic, `type` and `pen` only set the default answer mode, and a cloze card asks `props.cloze` or, without it, every deletion. Only cards whose `props.status` is `active` or missing are shown. Decks are Brain's: the picker lists each by title (a short id added when titles collide or a title is `all decks` or `no deck`), and the built-in filters `:all` (every card) and `:none` (cards in no deck), whose values are never deck ids; a card in several decks is under each. A deck command or `list_due` takes a deck id, title or label; `:all` and `:none` always mean the built-ins, and `all`, `all decks`, `none` and `no deck` do when no deck has that title or label. The log is taken in the order Brain received it (by cursor), then this browser's waiting reviews in the order made, each id once. In that order an undo (grade 0) takes back the one event of its card before it, a grade, a suspend (−1) or a bury (−2); the scheduler (FSRS-6) then reads the remaining events by the time they were made (`reviewed_at`, but not after `received_at` nor before 1970), ties in that order, and says when a card is due by Brain's rule (its `API.md` section 14, "What is due"; F-A64): ten minutes after a grade of 1, else after at least one whole day, where a day begins at 04:00 in the browser's zone; a later grade ends a suspend, and a bury ends with its day. The undo button takes back this tab's last grade, suspend or bury, only while that is still the newest event of its card. With no card on the screen, the next one appears when it comes due; the card on the screen stays until it is answered, also when the retention slider makes it not due. A review whose `reviewed_at` does not parse is left out of the schedule, with one console warning. A grade, undo, suspend or bury is shown at once, gets a `crypto.randomUUID()` id and a `toISOString()` time, and waits in its own `localStorage` entry (`wb-review-outbox:<app path><id>`), so that tabs never write over each other; one the browser cannot store is kept in the page and the waiting line says it is not saved on this device. An undo made here records the review it takes back, here only, so that when Brain refuses that review the undo is dropped with it, and that an undo which no longer fits can be told. Just before an undo is sent, the log is read to its end: an undo whose review is no longer the newest event of its card is then dropped with a message; when the log cannot be read, the undo and what was made after it wait like a failed send. The waiting reviews are sent in batches of at most 500 when made, on load and on the browser's `online` event, and after a failure (no answer, Brain unavailable, 502, 503, 504, or a 200 that does not name them) once more at one retry time, 2 s doubling to 5 min; reviews made meanwhile wait for it, while a load or `online` sends at once. A review leaves the outbox only when Brain's answer names its id (`existing` included) or Brain's log has it; a refusal naming `review N` drops that review, says so once and sends the rest; a refusal naming none keeps the outbox and shows the reason until the next grade, load or `online` event. "Open record" opens the card in Records (`{kind:'brain', id}`). The notes directory's `.reviews` logs are not read or migrated.

**Brain task numbers:** all task responses expose `number` as text, either the UTC creation timestamp (`YYYYMMDD-HHMMSS`) sent by brain 0.15 or the decimal spelling of an integer from older brain versions.

**Without brain:** the brain routes answer 503 with `code:"brain_not_configured"`. Tasks shows the configuration state and a retry action; if brain is configured but unreachable, it shows the connection error and a retry action.

**Images:** `GET /blob/{hash}` (outside `/api`) serves `<stateDir>/blobs/{hash}` when `hash` is 64 lowercase hex digits and the file's first bytes are one of the five image types or a PDF (then with `Content-Disposition: attachment`), with that type, `Cache-Control: private, max-age=31536000, immutable`, `ETag: "<hash>"` and `Content-Security-Policy: default-src 'none'; sandbox`; anything else is 404. Nothing deletes a blob: an image card removed, cut or undone may still be named by another board, a copy on the clipboard or a backup, so the files stay (a sweep against every board is future work).

**Static files:** `/`, `index.html`, `app.js`, `style.css`, `bridge.js`, `sw.js`, `manifest.webmanifest`, `icon.svg`, `vendor/*`, `fonts/*`, and the Edwin console and frame runtime under `edwin/` (`edwin/index.html`, `edwin/src/*.js`, `edwin/scm/*.scm`, copied by `nix/web.nix`; edwind spec R9.19).
- `build.txt` holds the name of the web build, a hash of its files that `app.js` carries too; `nix/web.nix` writes both.
- They sit behind the same floor and are served from memory with sha256 ETags and `Cache-Control: no-cache`.
- Every directory that holds an `index.html` is served at `<dir>/` as well (`/` and `/edwin/`); `<dir>` without the slash and a directory without an index are 404.
- MIME types include `woff2 → font/woff2`, `woff → font/woff`, `ttf → font/ttf`, `otf → font/otf` and `scm → text/plain` (the frame runtime fetches the Scheme sources).

**Security headers on every response:** `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and on HTML `Content-Security-Policy: object-src 'none'; base-uri 'none'`.

### 3.6 Auth floor (wb-web TCP listener; every request and upgrade, static files and 404s included)

The middleware is added last, so it wraps every route and the fallback. In a served deployment checks run in this order, and any failure is 403 `{"error":"forbidden"}` with the reason logged:
1. **Source:** the TCP peer IP (`to_canonical()`) equals `trustedProxy`. `X-Forwarded-For` is never read.
2. **Target:** the request target is origin-form.
3. **Secret:** there is exactly one `X-Workbench-Proxy-Secret` header, it is 64 lowercase hex characters, and it matches by `subtle::ConstantTimeEq`.
4. **Host:** exactly one `Host`, equal to the authority of `publicOrigin`.
5. **Origin:**
   - required on any request with an `Upgrade` header and on every method other than GET/HEAD, and must equal `publicOrigin`;
   - optional on GET/HEAD, but must match when present.

Only after the floor passes can a request get 404 (unknown upgrade path; only `/pty`, `/acp`, `/rpc` and `/edit` upgrade) or 405.

**Secret file:** `proxySecretFile`, 0400, delivered through `LoadCredential`, read once at startup. A missing file or bad format, or a missing `trustedProxy`/`publicOrigin`/`listen`, makes the web exit non-zero before listening.

**Caddy:** `header_up X-Workbench-Proxy-Secret {env.CADDY_UPSTREAM_SECRET_WORKBENCH}` sets the header, overwriting any client value. Never use `{$VAR}`, which is adapt-time and leaks into `GET /config/`.

**No test bypass.** Tests run Caddy as the proxy with `trustedProxy=127.0.0.1`.

**Single-user local mode:** `wb-web --config PATH --local` admits only loopback peers on the configured, per-launch `wb-<32 hex digits>.localhost` browser authority.
The launcher generates independent random sign-in and session values in an owner-only state file.
One successful sign-in exchanges the link's key for a host-only HttpOnly, SameSite=Strict session cookie and redirects to a clean `/`.
Every other browser request, including static assets and WebSocket upgrades, requires the current session cookie; absent or invalid credentials get 401.
The target, Host and Origin checks still apply; neither an incoming header nor a loopback address selects local mode.
Rotating the hostname matters even on an ephemeral port: cookies are not isolated by port.
See [Running Workbench](running.md) for the foreground launcher.

### 3.7 Configuration, child environment, `wb` discovery

#### 3.7.1 `/etc/workbench/web.json` (`deny_unknown_fields`)
```json
{
  "listen": "198.51.100.2:8090",
  "publicOrigin": "https://wb.example.org",
  "trustedProxy": "198.51.100.1",
  "proxySecretFile": "/run/credentials/workbench-web.service/proxy-secret",
  "socket": "/run/workbench-web/web.sock",
  "hubSocket": "/run/workbench-hub/hub.sock",
  "stateDir": "/home/alice/.local/state/workbench/web",
  "webRoot": "/nix/store/…-workbench-web",
  "boardsDir": "/home/alice/work/boards",
  "notesDir": "/home/alice/work/notes",
  "host": "devbox",
  "attachCommand": "/run/current-system/sw/bin/attach-agent",
  "editSocket": "/run/edwind/edit.sock",
  "edwinWebRoot": "/nix/store/…-edwin-web",
  "refusePaths": ["/home/alice/.ssh", "/home/alice/.config/systemd", "/home/alice/.local/share/systemd"]
}
```
- `listen`, `publicOrigin`, `stateDir`, `webRoot`, `boardsDir`, `notesDir` and `host` are required. Served mode requires `trustedProxy` and `proxySecretFile` and defaults `socket` and `hubSocket` to the values shown. Explicit `--local` (§3.6) refuses both proxy settings and `api`; it requires `socket`, `hubSocket` and `localSecretFile`.
- **Validation** refuses to start the web when:
  - any path is not absolute, or `socket` or `hubSocket` is 108 bytes or longer;
  - `host` does not match `[A-Za-z0-9][A-Za-z0-9._-]*` (it names the board file);
  - `publicOrigin` is not `scheme://host[:port]` with an http or https scheme, no path, query or user, and no default port (browsers never send it);
  - `editSocket` is present and not absolute, or 108 bytes or longer;
  - `edwinWebRoot` is present and not absolute, or it is present and `webRoot` has an `edwin/` of its own;
  - a `refusePaths` entry is neither absolute nor `~` or `~/…`;
  - `attachCommand` is present, non-null and does not match `^/[A-Za-z0-9._/+-]+$`;
  - a name in `readCommands` does not match the pattern of `host` or is `host`, or its list is empty, does not begin with an absolute path or contains NUL.
- `editSocket` absent or `null` means no edwind: the notes endpoints return 503, `sample` stays off and `/edit` closes with 1013 (edwind spec R15.5). With it, wb-web keeps one connection to edwind open (`kind: "web"`, reconnecting with backoff) for the notes endpoints, `sample`, `/api/status`'s `edit` block and `/api/info`'s `editUp`, and opens one more per `/edit` WebSocket (§3.3.1).
- `edwinWebRoot` (optional; Nix writes `services.workbench.edit.webRoot`) is edwin-web, loaded like `webRoot` and served under `/edwin/`: the console page, the frame runtime and its Scheme. It is the edwin-web of the Edwin whose edwind is on `editSocket`, so frames and daemon come from one build; `workbench-web` carries no Edwin of its own.
- There is no `frames` key (gone with F-A39, edwind spec R9.21), and an old `web.json` that has one is refused as an unknown key: `/api/info` reports `edit: true` whenever `editSocket` is set, and `/edit` relays whenever it is set.
- `api` (optional; Nix writes `services.workbench.api`) configures the mesh API's listener, static clients (token files via `LoadCredential`) and optional `oidc` introspection policy (§3.8.1).
  Deploy a wb-web that understands the key before enabling it.
- `brain` (optional) is `{url, tokenFile}`: an HTTP(S) base URL and an absolute path to a file holding the bearer token, both set together. Nix writes it from `services.workbench.brain.url` and `services.workbench.brain.tokenFile`, loading the file as a systemd credential. The web reads it per request and does not follow upstream redirects. Use HTTPS or a trusted private transport such as WireGuard. The token needs task read/write access and access to `/v1/changes`; brain 0.14's `tasks = true` token cannot read the feed. Give the credential only the clearance that every signed-in Workbench user should have.
  A second token, `acknowledgeTokenFile` (optional, `services.workbench.brain.acknowledgeTokenFile`), is used only for what the owner alone may say: that they have read a closing record (F-A57), or have seen or answered a page or build (F-A69). Its client in Brain acts as the owner and may acknowledge.
- `projectsDir` (optional, absolute) has one folder per project that a session leads (F-A57). `PROJECT/SESSION` starts with the id of the session to open again, `PROJECT/CLOSING-RECORD.md` is its record, and `open-again.sh PROJECT TEXT owner` opens it with a text from the owner; the web runs that program as its own user, for a signed-in owner alone, and gives it 20 s.
- `coordinator` (optional, a name) is the session that coordinates the others and passes on what the owner said to it (F-A57). Without it only what the owner typed in a session counts as theirs.
- `coordinatorUnit` (optional) is the systemd unit that only this session runs in, where it is told of stalled agents (F-A60). Without it nobody is told.
- `attachCommand` (optional, absent or `null` disables it; Nix writes `services.workbench.attachCommand`, a null-or-path option) opens an observed agent's existing terminal (§3.8.3). `/api/info` exposes only `attach: boolean`, never the command path.
- `readCommands` (optional; Nix writes `services.workbench.readCommands` when it is not empty) has for other hosts, by name, the argument list of the command that sends a session's files from there (§3.8.3).
  Deploy a wb-web that understands the key before enabling it.
- `workerSocket` (optional, absolute, and none of the other sockets; Nix writes it when `services.workbench.agentUser` is set) is the socket of the worker launcher (§3.7.2).
  Over it the web reads the history of the sessions whose agents run as that user (§3.8.3).
- `refusePaths` is the destination list `POST /api/mv` refuses, written by Nix from the list edwind refuses too (edwind spec R14.8); absent means the built-in three.
- There is no `sample` key: the model backend and its key file are edwind's (`services.edwind.models`, edwind spec R15.6). A config that still carries `sample` fails to load, as any unknown key does.
- For the unit counts in `/api/status`, the web runs `systemctl list-units --output=json --no-pager --plain`. It inherits the web service's environment, overriding `SYSTEMD_COLORS` with `0` and `SYSTEMD_PAGER` with the empty string.
- The web spawns no long-lived children, except the commands of `readCommands` while somebody reads a session (§3.8.3).
  In the same way it holds connections to `workerSocket`.
- There is **no `tmuxSocket`**.

#### 3.7.2 `/etc/workbench/hub.json` (read at startup only; the hub never re-reads it)
```json
{
  "socket": "/run/workbench-hub/hub.sock",
  "stateDir": "/home/alice/.local/state/workbench/hub",
  "host": "devbox",
  "shells": [
    {"name": "bash", "paths": ["/etc/profiles/per-user/alice/bin/bash", "/run/current-system/sw/bin/bash"], "args": ["-i"]},
    {"name": "fish", "paths": ["/etc/profiles/per-user/alice/bin/fish", "/run/current-system/sw/bin/fish"], "args": ["-i"]},
    {"name": "nu",   "paths": ["/etc/profiles/per-user/alice/bin/nu",   "/run/current-system/sw/bin/nu"],   "args": ["-i"]},
    {"name": "zsh",  "paths": ["/etc/profiles/per-user/alice/bin/zsh",  "/run/current-system/sw/bin/zsh"],  "args": ["-i"]}
  ],
  "defaultShell": "bash",
  "child": {
    "passEnv": ["EDITOR","LANG","PAGER"],
    "setEnv": {
      "__NIXOS_SET_ENVIRONMENT_DONE": "1",
      "PATH": "/run/wrappers/bin:/home/alice/.nix-profile/bin:/home/alice/.local/state/nix/profile/bin:/etc/profiles/per-user/alice/bin:/nix/var/nix/profiles/default/bin:/run/current-system/sw/bin",
      "NIX_PROFILES": "/run/current-system/sw /nix/var/nix/profiles/default /etc/profiles/per-user/alice /home/alice/.local/state/nix/profile /home/alice/.nix-profile",
      "TERMINFO_DIRS": "/home/alice/.nix-profile/share/terminfo:/home/alice/.local/state/nix/profile/share/terminfo:/etc/profiles/per-user/alice/share/terminfo:/nix/var/nix/profiles/default/share/terminfo:/run/current-system/sw/share/terminfo",
      "XDG_CONFIG_DIRS": "/etc/xdg:/home/alice/.nix-profile/etc/xdg:/home/alice/.local/state/nix/profile/etc/xdg:/etc/profiles/per-user/alice/etc/xdg:/nix/var/nix/profiles/default/etc/xdg:/run/current-system/sw/etc/xdg",
      "XDG_DATA_DIRS": "/home/alice/.nix-profile/share:/home/alice/.local/state/nix/profile/share:/etc/profiles/per-user/alice/share:/nix/var/nix/profiles/default/share:/run/current-system/sw/share",
      "LOCALE_ARCHIVE": "/run/current-system/sw/lib/locale/locale-archive",
      "TZDIR": "/etc/zoneinfo",
      "NIX_PATH": "nixpkgs=/nix/var/nix/profiles/per-user/root/channels/nixos",
      "WB_SOCKET": "/run/workbench-web/web.sock"
    }
  },
  "agents": {
    "claude": {"label": "Claude",   "argv": ["/etc/workbench/agents/claude/bin/claude-agent-acp"], "env": {}},
    "codex":  {"label": "Codex",    "argv": ["/etc/workbench/agents/codex/bin/codex-acp"], "env": {"RUST_LOG": "error"}},
    "omp":    {"label": "oh-my-pi", "argv": ["/etc/profiles/per-user/alice/bin/omp", "acp"], "env": {}}
  }
}
```
- **Shells.** `shells` is an ordered list of `{name, paths, args}`, and `defaultShell` names the default (`"bash"`). For each spawn the hub uses the first entry of `paths` that is an executable regular file, re-checked at every spawn. `args` start the shell interactive when a spawn's `argv` has a single item (§3.2.7). There is no single-shell key.
- **Stable paths only.** No `/nix/store` path for anything the hub execs, shells included. The module writes `/etc/workbench/agents/<name>` → package. It links `/etc/workbench/bin/wb` and appends that directory to `PATH` once `wb` ships (M4).
- **Every shell is interactive and non-login.** The env scrub of §3.7.3 plus `__NIXOS_SET_ENVIRONMENT_DONE=1` applies unchanged to all of them. NixOS's `/etc/profile` and zshenv honour that guard, and plain nushell never reads set-environment.
- **`XDG_RUNTIME_DIR` is not set.** `/run/user` is inaccessible to the hub unit.
- **Hub unit environment:** the unit sets `LANG` (the system's default locale) and every variable of the module's `environment` option by value, and `child.passEnv` names exactly these. Everything else a login would provide is literal in `child.setEnv`, built from stable paths (`LOCALE_ARCHIVE=/run/current-system/sw/lib/locale/locale-archive`, `TZDIR=/etc/zoneinfo`, the profile lists). The unit never sources `/etc/set-environment` or `/etc/profile`.
- **Required keys:** `stateDir`, `host`, `shells`, `defaultShell` and `child`. `socket` defaults to the value shown, and `agents` to empty. Unknown keys are refused at every level (`deny_unknown_fields`).
- **Validation** refuses to start the hub when:
  - `socket` is not absolute or is 108 bytes or longer, or `stateDir` is not absolute;
  - `worktreeRoot`, when set, is not absolute, contains NUL, or has a component named `.`, `..` or `.git`;
  - a shell name does not match `^[a-z0-9-]{1,32}$` or is listed twice, a shell's `paths` is empty or holds a relative path, or its `args` contain NUL;
  - `defaultShell` is not in `shells`;
  - an environment variable name (in `passEnv`, `setEnv` or an agent's `env`) does not match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`;
  - `passEnv` or `setEnv` names a variable the hub sets itself: `HOME`, `USER`, `LOGNAME`, `SHELL`, `WB_SESSION`, `TERM` or `COLORTERM`;
  - an agent name does not match `^[a-z0-9-]{1,32}$`, or an agent's `argv[0]` is not absolute.

  The hub also refuses to start without `HOME`, `USER` and `LOGNAME` in its environment.
- **`acpJournalBytes`** (positive integer, default `33554432`) is the per-session ACP journal limit (§3.4.4); set it with `services.workbench.acpJournalBytes`.
- **`hosts`** (optional; Nix writes `services.workbench.hosts`) names the other hosts the hub starts agents on: §3.8.5. Absent, `hub.json` is byte for byte what it was.
- **`git`** (optional) is the absolute path to the executable used for local ACP worktrees and worker clone transfers.
  `services.workbench.gitPackage` defaults to `pkgs.git`; the module links its executable at `/etc/workbench/bin/git` and writes that stable path in `hub.json`.
  Set the option to `null` to omit `git` and disable the capability.
  The hub executes argv directly with no stdin, disables hooks with `-c core.hooksPath=/dev/null`, uses an end-of-options marker before request-derived operands, and bounds command output and runtime.
  Its cleared git environment carries only the hub's own `HOME`, `XDG_CONFIG_HOME` and `PATH` if set, plus `GIT_TERMINAL_PROMPT=0` and `LC_ALL=C`.
  With the default local identity this is not confinement: the agent retains its ordinary filesystem access, and git uses repository and user configuration, including filters that run on checkout.
  A checkout filter must be resolvable on that `PATH` or named by absolute path; a required filter that cannot run fails the request.
- **`worktreeRoot`** (optional) sets the directory under which the hub mirrors each main checkout's absolute path for new managed worktrees (§3.2.7).
  `services.workbench.worktreeRoot` defaults to `null`, so the module omits the key and the hub keeps the sibling layout.
  The hub user needs write access; a root inside a checkout is allowed, but the destination must be outside the repository's common git directory.
  With `worktreeRoot` set to `/`, the worktree is placed directly in the main checkout at `<main-root>/<flattened-branch>`; an occupied name returns 409.
  Use a root outside any checkout or ignore it in the containing checkout to keep it out of `git status`.
- **`agentWorker`** (optional) gives the worker socket and checkout root as absolute paths.
  `services.workbench.agentUser` defaults to `null`, which omits the key and keeps local ACP agents on the existing three pipes.
  Setting it creates a separate system account and requires Git.
  The hub connects to a Unix socket owned by the hub user, mode `0600`; systemd accepts one connection per `workbench-worker@.service` instance.
  For an agent connection the hub sends one bounded JSON line with the configured agent name, checkout path, session id and environment **names**; it never sends an executable, shell command or environment values.
  The worker launcher validates and pins the checkout below its root, selects argv and non-secret environment from the module configuration, and sets the identity variables from the worker account.
  Before forking the agent, the supervisor identifies its systemd service cgroup to the hub and waits for admission.
  The hub durably records that identity before granting the launch; teardown is complete only when the kernel reports that cgroup empty or gone, not when the adapter half-closes its ACP output.
  Revive checks the previous admission even after a hub restart.
  After admission and launch acknowledgement, the remaining stream carries ACP stdin and stdout; agent stderr goes to the service journal.
  The reported agent PID is local to the unit's PID namespace; the hub neither signals it nor infers an exit status from EOF.
  The launcher monitors the peer independently of the adapter; disconnect, including a hub crash, ends the service and its descendants without a cross-user signal from the hub.
  The web, which runs as the same user as the hub, sends another line, `{"op":"send","harness","session"}`: the instance then runs `wb-web send HARNESS SESSION` as the worker, and the connection is its standard input and output (§3.8.3).
  The launcher takes only `claude`, `omp` and `codex` and an ID without a separator, starts only the program that the module names in `worker.json`, and gives it only the home and the harness's own directory; such an instance starts no agent and writes no file.
  The worker home and checkouts are writable, the system is read-only, the owner's home is hidden, and temporary files are private to the unit.
  A private read-only `/run` exposes the system profile and permits name resolution but not host secrets or credentials, including trees created or replaced after launch.
  World-readable owner files outside the hidden trees remain readable.
  The worker has no additional groups, capabilities or trusted Nix privileges.
  It shares the host network namespace: host abstract Unix sockets remain connectable without filesystem permission checks.
  Services on loopback and the host's other network addresses remain reachable and must authenticate their clients.
  All worker sessions share one UID and can interfere with each other's checkouts, including replacing a directory between `mkdir` and `open` during creation.
  This boundary protects the owner from agents, not agents from each other.
  Owner terminals and remote (SSH) ACP commands keep their original identity, environment and launch path.
- **Test configs:** take the shell path from `$BASH`, because the sandbox has no `/run/current-system`. The harness also configures `sh` as a second shell (§7, N-6).

#### 3.7.3 Child environment (built from scratch)
The list below describes children of the hub; `agentWorker` uses the same configured environment names with worker-local values (§3.7.2).
1. **Fixed:**
   - `HOME`, `USER`, `LOGNAME` from the hub's environment;
   - `SHELL`: for PTYs, the chosen shell's resolved path; for ACP agents, the resolved path of the configured shell named `bash`, because agent tool runners expect a POSIX shell;
   - `WB_SESSION=<sid>`;
   - PTYs also get `TERM=xterm-256color` and `COLORTERM=truecolor`.
2. `child.passEnv`, copied from the hub's own environment.
3. `child.setEnv`, which overrides step 2.
4. ACP only: `agents.<name>.env`, which overrides steps 2 and 3.
5. PTY only: the client `env` from `SpawnPty`. It cannot override anything the hub sets, and it is only ever present on an explicit spawn.

The fixed variables always win. The config refuses them in `passEnv` and `setEnv`, and for an ACP agent they are applied last, over `agents.<name>.env`. A client `env` never replaces any variable the hub has set.

Nothing else is inherited: no `NOTIFY_SOCKET`, `INVOCATION_ID`, `JOURNAL_STREAM`, `CREDENTIALS_DIRECTORY`, `LISTEN_*` or `XDG_RUNTIME_DIR`. The hub unit holds no secrets.

**Host caveat (NixOS).** `/etc/set-environment` can export secrets, such as API keys, to every shell that sources it. NixOS's `/etc/bashrc` sources `/etc/profile` even for non-login shells, so the protection is `__NIXOS_SET_ENVIRONMENT_DONE=1` in `child.setEnv`, which makes `/etc/profile` skip set-environment (VM step 5 proves it). Child shells still run the rest of the system's profile init (`environment.shellInit`, `interactiveShellInit`, `programs.bash.*`); only set-environment is skipped. The module's option description documents this. Shells stay interactive non-login.

#### 3.7.4 `wb` discovery
- **Socket:** `--socket`, then `$WB_SOCKET`, then `/run/workbench-web/web.sock`.
- **Protocol:** one `hello` and one `cmd` per invocation. `--url` and `--token` are usage errors.
- **Exit codes:** 0 ok, 1 err, 2 usage, 7 no page (`no_page`; edwind spec §13.1).
- **Messages:** `wb: cannot reach wb-web at <path> (<errno>)` and `wb: no Workbench page is open`.
- **Commands:** `wb` does not offer `list_hosts`, `host_folder`, `host_status`, `list_tmux` or `adopt_tmux`, and `create_node` does not accept `kind=agent`.
- **Open a file** (F-A27, F-A39): `open_file {file, line?}` opens a host file as an Edwin page card in the leader tab, or focuses its existing card. `file` is absolute or uses `~` for the home directory. An explicit `line` is a positive integer, clamped to the last line; omitting it leaves point where a click would. The result is `{file, line}` with the supplied path and the effective line. The tool uses the click opener and returns its refusals as tool errors. Call it with `wb open_file --json '{"file":"~/notes.md","line":12}'`.

### 3.8 The mesh: API, observed sessions, remote hosts

**Decisions (the owner, 2026-11-16 and 2026-11-17).**
- Workbench is the place to see and steer every coding-agent session on a private mesh of hosts. There is one hub, on one host.
- Every agent on every host is configured to report to that hub while it works, however it was started.
- The hub's capability is offered as an HTTP API on the mesh, so that other interfaces (an orchestrating agent, an editor, a script) can be built on it. Which client may do what is a matter of its token.
- The hub can start agents on the other hosts of the mesh.

Three parts follow from that, and each stands alone: the API listener (§3.8.1, §3.8.2), the registry of observed sessions that the reports feed (§3.8.3, §3.8.4), and remote hosts in the hub (§3.8.5).

**In the page** (F-A47, F-A48). Agents is an always-available main view, next to Canvas, with one list and a detail pane for the hub's sessions and, when `api` is configured, the observed sessions. It shares the existing ACP and PTY backends without creating canvas cards: hub agents can be prompted here; reachable terminals can be viewed and typed into. An observed session outside the hub is read-only unless its validated `attach` capability and the server's `attachCommand` allow opening its existing terminal (§3.8.3). Otherwise the pane explains why it is read-only and how to enable attachment. Attachable or not, a Claude Code or omp session with `owner-steer`, and each of its sub-agents, can be sent a message from its detail (§3.8.3, Messages to an observed agent). The status line, Attention list and graph retain the mesh overview. Merely viewing, deselecting or closing a session this page did not start never kills it; an explicit kill is a separate, confirmed action.

**Not yet, in the canvas.** It knows nothing of remote hosts: it starts agents on the hub's host only, and a card adopted for a session on another host shows and steers that session, but "Start new session" and a branch from it send `agent` and `cwd` without a host, so they start a local agent, or fail when that agent or directory is not on the hub's host. Until the canvas carries the host, sessions on other hosts are started, and started again, through the API.

#### 3.8.1 The API listener (wb-web)

`web.json` takes an optional `api` object. Without it nothing of §3.8.1 to §3.8.4 exists: no listener, no registry.

```json
"api": {
  "listen": "198.51.100.2:8092",
  "clients": {
    "devbox-agents": {"tokenFile": "/run/credentials/workbench-web.service/api-devbox-agents", "scopes": ["events"], "host": "devbox", "address": "198.51.100.2"},
    "laptop-agents": {"tokenFile": "/run/credentials/workbench-web.service/api-laptop-agents", "scopes": ["events"], "host": "laptop", "address": "198.51.100.7"},
    "owner":         {"tokenFile": "/run/credentials/workbench-web.service/api-owner", "scopes": ["read", "control"]}
  }
}
```

- **The listener** is a second TCP listener of wb-web, apart from the browser's: the auth floor of §3.6 does not apply to it, and it serves nothing but `/v1`. It speaks plain HTTP/1.1 and is meant for an address on the mesh interface, whose transport encrypts and authenticates the peer's address. It holds at most `API_CONNS_MAX` connections, an event stream being one; a further connection waits to be accepted. So a peer that leaves connections idle can hold up the API, and not the browser's listener or the hub connections.
- **A static client** has a name, a token, a set of scopes, and optionally a `host` and an `address`.
  - `scopes` is a non-empty subset of `events` (send session events and usage readings), `read` (read endpoints) and `control` (start, prompt, read prompt receipts, configure, answer and end sessions).
  - `host` is the host name this client's events are filed under. It is required with the `events` scope and comes from nowhere else: a host named inside a request is ignored.
  - `address`, when present, is the only peer address the token is accepted from.
  - The token file holds 64 lowercase hex characters; trailing whitespace is ignored. It is read at startup.
- **Validation** refuses to start the web when `api.listen` is a wildcard address or equals `listen`, or when there are neither static clients nor an `oidc` policy.
  For static clients it also refuses names outside `^[a-z0-9-]{1,32}$`, non-absolute, unreadable or malformed token files, shared tokens, empty or unknown scopes, `events` without `host`, or a `host` that fails the top-level `host` rule.
  Errors never include a token.
- **Every request** must present exactly one `Authorization: Bearer <token>` header before routing.
  On a direct private request, wb-web compares the token with every static client's in constant time without stopping at a match.
  A matched client's pinned `address`, if set, must equal the peer's address (an IPv4-mapped one as IPv4); `X-Forwarded-For` is never read.
  If no static client matches and `api.oidc` is configured, only a bearer shaped like a three-segment base64url JWT is considered for introspection.
  If the configured `edgeHeader` is present, regardless of value, only the provider-token method is available.
- **Authentication failures** are 401 `{"error":"unauthorized"}` with `WWW-Authenticate: Bearer`, whether the static token, peer address or provider-token policy failed.
  An unavailable provider is distinct: see below.
  Once authenticated, a client lacking the route's API scope gets 403 `{"error":"forbidden"}`; an unknown path is 404 and a wrong method 405.
- A refusal is logged with the peer's address, the method and the path without its query; no header value is logged. After `REFUSALS_LOGGED` in one minute, one line says that the rest of that minute's are not logged.
- Every response is JSON with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`, except the event stream (`text/event-stream`). There are no CORS headers. A request body is at most `API_BODY_MAX`; a larger one is 413.
- Errors are `{"error": message}`. An error the hub gave also carries the hub's `code`: `{"error": message, "code": "busy"}`.

**Provider access tokens (Kanidm 1.12).**
A person signs in to an OAuth client and presents its access token, not an ID token or a browser cookie.
Workbench does not decode the JWT to authorize it or verify its signature: the provider verifies the signature and reports whether the session is active.
The [Nix deployment example](../README.md#let-a-phone-app-or-cli-use-the-agents-api) configures this equivalent `web.json` field under `api`:

```json
"oidc": {
  "introspectionUrl": "https://idm.example.org/oauth2/token/introspect",
  "edgeHeader": "X-Workbench-Edge",
  "clients": {
    "workbench-cli": {"scope": "workbench_access", "users": ["alice@example.org"], "scopes": ["read"]}
  }
}
```

wb-web POSTs the form field `token` to `introspectionUrl` without client credentials, redirects or environment proxies.
Use HTTPS, except that HTTP to `localhost` or `127.0.0.1` is allowed for tests; userinfo and fragments are not allowed.
The response must report `active: true`, a configured `client_id`, a future `exp` and, if present, a `token_type` of `access_token` or `bearer` (case-insensitive).
The configured provider `scope` must be a whole token in the response's space-separated scope list **and** the response's `username` must be in `users` for that same client.
Map that scope to the authorized group in Kanidm: group membership alone and a listed username alone are both insufficient.
The API attributes actions to `oidc:<client_id>`, not to the username, with that client's configured `read` and/or `control` grants, no pinned address and no `events` grant.

The provider's 15-minute token lifetime is not the revocation window: wb-web caches an acceptance for at most 60 seconds from the start of introspection and never past `exp`.
A revoked session can therefore still authorize new requests until that cached acceptance expires.
Refusals are cached for 60 seconds; the cache holds at most 1024 entries keyed by token SHA-256, not raw tokens.
An unreachable or slow provider (5-second timeout), a malformed answer, or a response larger than 64 KiB gives 503, not 401, and is not cached.

**Public ingress:** keep the listener on a private address and make it publicly reachable **only** through a TLS proxy that sets the configured `edgeHeader` on every forwarded request, overwriting all client-supplied values.
The marker is a restriction, not proof of identity: if the proxy can be bypassed, someone can omit it and use a static token directly.
With no marker on a private request, both configured methods remain available; a deployment may also omit static clients entirely.

**Hub errors as statuses:** `bad_request`, `bad_option`, `unknown_agent` → 400; `not_found` → 404; `kind_mismatch`, `busy`, `conflict`, `not_alive`, `already_resolved`, `stale`, `not_revivable`, `faulted` → 409; `timeout` → 504; anything else → 502.
The hub down or incompatible is 503; no reply within 10 s (40 s for `mode` and `config`, which wait for the agent) is 504.
A create with non-empty config instead allows `40 s × (1 + number of options)` for its delayed hub open reply (§3.8.2); worktree creation and removal also allow for the applicable git deadlines.

#### 3.8.2 `/v1` endpoints

A sid in a path that does not match `^[A-Za-z0-9_-]{1,64}$` is 400 "bad id". Requests that reach the hub use a hub connection of their own for the one request, except those the control connection already answers.

| Endpoint | Scope | Contract |
|---|---|---|
| `GET /v1/info` | read | `{host, version, clones, hub:{status, version, build, proto, startedAt, stale}, agents:[{name,label}], hosts:[{name, agents:[{name,label}]}]}`. `clones` is always there, `true` or `false`, and speaks only of the host that the hub runs on, not of `hosts`: with `true`, a session started there works in a clone of the project's last commit, as another user (§3.7.2), and what is not committed is not in it. `hub` as in `/api/info`; `agents` and `hosts` are `[]` while the hub is not up. Adds top-level `promptDelivery:"idempotency-key-v1"` when the connected hub supports keyed prompt receipts. |
| `GET /v1/sessions` | read | `{host, sessions:[Summary+state]}`, the hub's sessions as in `/api/sessions`; 503 when the hub is down or incompatible. |
| `GET /v1/sessions/{sid}` | read | One `Summary+state`; 404 for a sid the hub does not know. |
| `GET /v1/sessions/{sid}/events?since=N` | read | An ACP session's journal after seq `N` (default 0): `{sid, epoch, head, from, reset, truncated, events:[JournalEvent]}`. It is `acp.open` without `spawn`, read up to `acp.replayed`, then the connection is closed; nothing runs. An event of a kind this version does not know is left out, as `/acp` leaves it out. `since` that is not an integer is 400 "bad query". |
| `GET /v1/sessions/{sid}/capture?lines=N` | read | A PTY session's text, `{sid, text}`: the last `N` lines (default 200, clamped to 1..=`CAPTURE_MAX`). A sid that is not a PTY is the hub's error under the status map of §3.8.1. |
| `GET /v1/observed` | read | `{sessions:[ObservedSession]}` (§3.8.3), live first, then by `lastAt`, newest first. |
| `GET /v1/observed/{id}` | read | One `ObservedSession` by its `id`; 404. |
| `GET /v1/observed/{id}/tree` | read | A page, change set, body or context from this observed session's history (§3.8.3), also by its number. For a session whose agent runs as another user, `id` is its sid. 404 for an unknown observation. |
| `POST /v1/observed/{id}/fork` | control | Body `{node, revision, text, key, worktree?}`: a new session from an entry of this one, with its first prompt (§3.8.3). 201 with `{sid, observed, session, configErrors}`. |
| `POST /v1/observed/{id}/message` | control | Body `{text, key}`: the owner's message to one observed session or sub-agent (§3.8.3). `text` is 1 to 8,192 bytes, not blank, and taken literally; `key` is 1 to 128 bytes. 200 with the receipt. The same key and text for the same record is the same message, as long as its receipt is held, and answers that; the key with another text is 409. 409 "cannot be steered: …" when the record has ended or no mod asks for its session's messages; 429 when 16 messages of the session wait for their agent; 404. |
| `GET /v1/observed/{id}/messages` | read | `{steerable, reason, messages:[Receipt]}`, oldest first (§3.8.3); 404. |
| `GET /v1/stream` | read | Server-sent events (§3.8.4). |
| `POST /v1/mcp` | read | A read-only MCP server for a gateway, rules below. One JSON-RPC message per request, answered with JSON and no event stream; `GET` is 405. |
| `POST /v1/sessions` | control | Starts an ACP agent. Body `{agent, cwd, host?, sid?, config?: {optionId: string\|boolean}, task?: string, policy?: Policy, worktree?: {branch, base?}, text?, key?}`. `text` is the first prompt and `key` names the request; "First prompt on create" below changes the ID and the answers for such a request. `sid` defaults to `api_` and 16 random hex digits. `host` absent, or the hub's own, starts it on the hub's host; another name must be one of the hub's `hosts` as its hello lists them, else 400 "no host H" (so a hub that predates §3.8.5 is never asked). 201 `{sid, session: Summary+state, configErrors:[{id, value, code, error}]}`; configuration and worktree rules below. A sid that an agent session has is 409 "session exists", and one that a shell has is 409 with the hub's `kind_mismatch`; that session is left as it is. Policy validation, including all regex compilation and limits, precedes spawn; invalid policy is 400 "bad body". |
| `POST /v1/sessions/{sid}/prompt` | control | Body `{text, epoch?, submissionId?}` or `{blocks:[ContentBlock], epoch?, submissionId?}`, exactly one of `text` and `blocks`; `text` becomes one text block. Without `submissionId` this is `acp.prompt`. With it, this is `acp.submit_prompt`, `epoch` is required, and `text` must not be empty. 200 `{}`. |
| `GET /v1/sessions/{sid}/epochs/{epoch}/prompt_receipts/{submissionId}` | control | `{accepted:true}` for accepted submissions, `{accepted:false}` for authoritative absence, or non-2xx when the history or dispatch outcome is unavailable. Uses the same token scope as submitting a prompt, even for a retired incarnation. |
| `POST /v1/sessions/{sid}/cancel` | control | `acp.cancel` without an incarnation precondition. 200 `{}`. |
| `POST /v1/sessions/{sid}/epochs/{epoch}/cancel` | control | `acp.cancel` only for the named incarnation. 200 `{}`. |
| `POST /v1/sessions/{sid}/permission` | control | Body `{req, epoch, outcome}`: `acp.permission`. 200 `{}`. |
| `POST /v1/sessions/{sid}/elicitation` | control | Body `{req, epoch, response}`: `acp.elicitation`. 200 `{}`. |
| `POST /v1/sessions/{sid}/mode` | control | Body `{modeId, epoch?}`: `acp.set_mode`. 200 `{}`. |
| `POST /v1/sessions/{sid}/config` | control | Body `{id, value: string\|boolean, epoch?}`: `acp.set_config_option` with the supplied epoch, or the current cached `Summary.createdAt` if omitted. 200 `{}` only after the agent result is journaled; hub timeout 30 s, API reply wait 40 s. |
| `POST /v1/sessions/{sid}/task` | control | Body `{"task": string\|null}`, with the member required. Sends `acp.set_task`; 200 `{}` after the replacement or clear is journaled. |
| `POST /v1/sessions/{sid}/policy` | control | Body `{policy: Policy}`: `acp.set_policy{sid, epoch: current Summary.createdAt, policy}`. No request-body epoch is accepted. 200 `{}` after journaling and `fdatasync`; `{policy:{rules:[]}}` removes it. Strict unknown-field/shape/limit/regex validation gives 400 "bad body". Read via session details' `acp.policy`; pending requests remain unchanged. |
| `POST /v1/sessions/{sid}/revive` | control | `acp.revive`. 200 `{}`. |
| `DELETE /v1/sessions/{sid}?forget=true\|false` | control | `acp.kill` or `pty.kill` by kind, without an incarnation precondition. Default `forget=true`: 200 `{}` after forget, 404 for an unknown sid. Explicit `?forget=false` only stops the process; 200 on an already dead session intentionally retains the record and history. |
| `DELETE /v1/sessions/{sid}/epochs/{epoch}?forget=true\|false` | control | Same forget default and stop-only opt-out, via `session.kill` only for the named incarnation, independent of the web's watch cache. |
| `DELETE /v1/sessions/{sid}/worktree` | control | `acp.remove_worktree`; 200 `{}` after deletion, 409 while the agent runs, a worktree operation is in progress or git refuses non-forced removal, 404 for an unknown sid or absent record. A missing or replaced checkout gives a distinct 404 after clearing the record (§3.2.7). |
| `POST /v1/events` | events | One session event (§3.8.3). 204. |
| `POST /v1/declare` | events | What a session says of itself (§3.8.3): `{harness, sessionId, at?, says?, text?, agent?, task?}` → `{status}`; 400 for a bad body, 409 with the reason in plain words when it cannot be. |
| `POST /v1/declare/stop` | events | A stop as `POST /v1/events` takes it, which is not filed → `{asks, again}`: whether the session is to be asked how things stand, and whether it said something before that could still hold; 400 for a session that is not known. |
| `POST /v1/finish` | events | Whether a session on the server's own host may finish (§3.8.3): `{harness, sessionId, record, pid?, note?}` → `{folders}`, where it worked, or `{answered: true}`; 409 with all that stands in the way. With `note`, the record's id in Brain, it is filed as finished → `{status}`. |
| `POST /v1/steer` | events | `owner-steer` asks for one Claude Code or omp session of the client's own host: `{harness?, sessionId, held:[{id, agent, parent?}], kinds?}`, where `harness` is `claude` (the default) or `omp`, answers `{messages:[{id, kind, agentId, text}]}`, where `kind` is `owner` or, only when `kinds` is true, `workbench` (§3.8.3). |
| `POST /v1/usage` | events | What is used of the model providers' subscriptions, for the MCP tool `usage`. Body `{providers:[{provider, measuredAt?, windows?:[{window, minutes?, usedPercent, resetsAt?}], error?}]}`, times in ms; `measuredAt` and a non-empty `windows` go together, and a reading without them needs `error`. `provider`, `window` and `error` match `^[a-z0-9-]{1,32}$`, so no account, address or key fits. 204; anything else is 400 and changes nothing. |

A body that is not the JSON the endpoint takes, an unknown key included, is 400 "bad body".
A sid the control connection has not heard of is 404 "no session S" for `GET /v1/sessions/{sid}`, `POST /v1/sessions/{sid}/config` without a caller-supplied epoch, and `POST /v1/sessions/{sid}/policy`; DELETE asks the hub because a sid may have a creation in progress before its first Summary.
The other endpoints ask the hub and answer with its error.
The API starts no PTY and sends no PTY input: a shell on the mesh is what ssh is for.

**The MCP endpoint.**
It answers `initialize` (echoing a `protocolVersion` among `2025-06-18`, `2025-03-26` and `2024-11-05`, else the first, with `instructions`), `ping`, `tools/list` and `tools/call`, statelessly; the gateway forwards these with a bearer token as it does to brain's `POST /mcp`.
A message without `id` is a notification: 202 with an empty body.
Every other answer is HTTP 200 with a JSON-RPC result or error: `-32601` for an unknown method, `-32600` for a message that is not one object with a string `method`, `-32602` for an unknown tool or bad arguments; a body that is not JSON is 400 with `-32700`.
A request with an `Origin` header is 403 "origin not allowed", since no browser is a client.
There are three tools, all annotated `readOnlyHint: true`, each answering one text block that holds one JSON document with `generated_at` (RFC 3339 UTC); those of `agents` and `agent` also have `hub` (the hub's status):
- `agents {include_ended?: boolean}`: the ACP sessions of the hub (`kind: "hub"`) and the observed sessions (`kind: "observed"`), live first, then in the order of `status` (§3.8.3), then by last activity, newest first; a session stands as high and counts as active as those below it, and stands before them; terminals are left out. Ended ones (hub: not alive; observed: `endedAt` set) are counted in `ended_not_listed` unless `include_ended` is true. `total` counts the sessions that match; at most 200 are listed. When they do not fit into 64 KiB, the last ones first lose `last_prompt` and `last_message`, and only then are left out; `cut` says so.
- `agent {id}`: one session by its id, the hub's sids looked up before the observed ids, or by its number as written or spoken (§3.8.3), with `recent`, up to 20 lines `"<time> <kind>: <text>"`, oldest first. For a hub session they come from its last 400 journal events, read as `GET /v1/sessions/{sid}/events` reads them (attached as a viewer until `acp.replayed`), with one streamed message's chunks joined; its `last_message` comes from there too. An id or number that names nothing is a tool error, never a near match (`isError: true`).
- `usage {}`: the last reading of each provider sent to `POST /v1/usage`, `{reported_at?, providers:[{provider, measured_at?, age_seconds?, error?, windows:[{window, used_percent, minutes?, resets_at?}]}]}`. It asks no provider. Readings are in memory only, at most 16 providers; one older than the reading kept is ignored, and an `error` leaves the last numbers beside it.

A session carries only the fields known of it: `id`, `kind`, `number`, `spoken`, `title`, `host`, `harness`, `model` (observed only), `subagent_type` and `parent`, `hub_session` (the `wbSession` an observed session runs in), `state`, `status`, `waits`, `activity`, `pending: {kind: "permission"|"question", summary}`, `current_tool`, `doing`, `task`, `repo`, `branch`, `worktree`, `works_in` (the name of `worksIn`, §3.8.3), `cwd`, `started_at`, `background`, `last_activity_at` (for a hub session in `agents`, the Summary's `updatedAt`, which a viewer attaching also moves; in `agent`, the time of its newest journal event), `ended_at`, `last_prompt`, `last_message` and `last_error` (the hub's fault, else the last turn's error).
`title` and `subagent_type` follow "What a session is called" (§3.8.3); an id is never a title.
`doing` is what a session at work does now, as in the observed record; a hub session takes it from the record of the same agent.
`state` is §3.4.6's in plain words: `running` "working", `idle` "idle", `waiting_permission` "waiting for permission", `waiting_input` "waiting for an answer", `done` "finished its turn", `error` "failed", `detached` "stopped", `exited` "ended", `background` "waiting on a process", or "waiting on another agent" when all of the work is subagents or workflows.
In that last state, `background: {as_of, tasks: [{type, description, first_seen}], cut?}` says what the session waits on as of its last stop; the work may have ended since.
A hub session that is `done` or `idle` takes the state and `background` of the top-level observed session on its host that names it as `wbSession`, the one with the latest `lastAt` if there are several, when that one is in `background`.
A session that is `done` or `idle`, or "waiting on another agent", says "waiting for N helpers" while N of the sessions directly below it are not done; one with such sessions below it counts as not done itself.
`status: {state, since, reason?, for?, place?}` is the one state of §3.8.3, "Status", with `since` as RFC 3339 UTC; `state` stays beside it for readers of the older words.
A hub session has the status of the record it is joined with, unless the hub itself says that it waits, failed or ended; `needs_you` of the record stands over a failure the hub saw. Without a record the hub's state gives it: waiting is `needs_you`, `error` is `stalled`, `running` is `working`, `done` and `idle` are `turn_ended`, or `idle` when no turn of it has ended.
`status` is the one state of a session and `waits` the full list of what it waits for; both come from the same look at the host.
`waits: [{kind, for, since?, text?}]` says what a session waits for, beside its `state`; `for` holds the ids of the sessions it waits for, which may be empty. It is left out when nothing is known to be waited for.
- `owner`: a permission or a question of its own is open.
- `queue`: a command of it waits for a place in the queue of this host's heavy commands; `for` are the sessions whose jobs run in the same lane, and `text` names the lane.
- `helper`: `for` are the sessions counted in "waiting for N helpers", in the same cases.

The queue is read from `jobsDir` in `web.json` at each look (§3.8.3): one file per job, named by the process id, `{pid, session, lane, state: "waiting"|"running", since}` with `session` the harness's session id and `since` in seconds; a file whose process is gone or started after the file was written, or with a time that is still to come, is ignored.
Only sessions of the server's own host are looked for.
A job names its session, not which of its agents gave it, so a waiting job is that of the agent of the session whose shell command was open when the job came, the newest such command if there are several.
A waiting job that no open command explains runs in the background: the session itself waits for it once its turn is over, and until then nobody is said to wait.
That goes by whole seconds, so of two commands started in the same one the later is taken.
The jobs that the same session runs are left out of `for`, also when a helper of it waits: which of its agents gave them is not known.
`activity: {kind, tool?, label?, since?, calls?}` says what a session in `running` does. `kind` is that of its newest open call: `command` for a shell, `helpers` for a call that gives work to another agent, else `tool`; between two calls it is `unknown`, since the end of the last one.
Calls are told apart by `tool_use_id`, so that of calls that run together each ends by itself; a prompt, the end of the turn or session, or another process leaves none open.
`calls` counts the calls started in each of the last ten minutes, oldest first, with fewer entries when less is known.
All of this is kept in memory: after a restart of wb-web nothing is known of a session until its next event, and what is not known is left out or `unknown`, never zero.
Texts are put on one line and cut at a character boundary with `…`: messages and prompts to 400 bytes, activity lines to 300, the rest to 200. A document longer than 64 KiB once escaped as the text of the answer loses its last sessions or oldest activity lines, and `cut` says how many remain.

**Binding an action to the session the client saw.**
Pass the observed `createdAt` as `epoch` (unsigned integer); a mismatch is HTTP 409 with `code:"stale"`, and nothing is sent to or changed in the replacement session.
If a guarded action's own connection to the hub does not advertise `sessionActionEpoch:true`, the API returns 400 without forwarding the request.
Omission retains the old behavior and does not require a hub upgrade.
For guarded cancel and DELETE, use the `/epochs/{epoch}` paths: a previous web router returns 404 rather than matching the unguarded route.
Never pass `?epoch=` on the unguarded paths: this web rejects it, but older web versions can ignore it and perform the action.
For permission and elicitation answers, the already-required `epoch` and `req` identify the published question.
A later answer for a resolved or withdrawn question whose announcement is still in that incarnation's retained history is HTTP 409 `already_resolved`, even if there is a new pending question of the same kind.
An unrecognized question older than the retained history is not answerable (`bad_request`).

**Keyed prompt delivery.**
Use the session's `createdAt` (a nonnegative JavaScript safe integer) as the epoch and a client-generated `submissionId` matching `[A-Za-z0-9_-]{1,64}`.
The session actor serializes the epoch-guarded submissions and commits the ID and prompt together before acknowledging with 200 `{}`.
An identical repeat does not dispatch again; a different body under the same ID is 409 `id_conflict`.
The active ledger `stateDir/acp/<sid>.<epoch>.prompt-receipts.jsonl` has a committed byte watermark `.head`.
On forget, a valid current ledger is reduced to receipt IDs and outcomes in `.head` and the payload log is unlinked; an unverifiable ledger is preserved rather than guessing an outcome.
Missing or truncated anchored history does not authorize another send.
After a restart the hub attempts to revive a session with an undispatched accepted prompt and sends it when that ACP session is ready.
An explicit forget can discard an undispatched prompt once the agent has stopped; its receipt still records acceptance, not delivery.
A cancel drops an undispatched prompt for good, also across a restart; its receipt still records acceptance, and an identical repeat is answered 200 and not sent.
The hub persists a dispatch marker before sending to ACP and records delivery on the agent's JSON-RPC response.
ACP does not supply a durable agent-side idempotency key: if dispatch is interrupted after the marker and before confirmed delivery, the hub returns 503 `receipt_unavailable` rather than risking a second send.

**Configuration on create.** `config`, when present, is a JSON object with at most **16 distinct option ids**, each value a string or boolean. A non-object, another value type, duplicate id or a seventeenth option is 400 "bad body", before any spawn. The web retains the input object's member order and passes it as the hub's ordered `SpawnAcp.config` array `[{id, value}]`; it does not wait for setup events and issue its own configuration RPCs. With no config or `{}`, create keeps its immediate post-open behaviour and does not wait for ACP setup. With non-empty config, the hub delays the initiating `acp.open` reply until setup and the ordered batch end or terminate (§3.4.5), blocking prompts and the other listed live actions from every client in the meantime. The API waits up to `40 s × (1 + number of options)` for that reply, then returns its resulting session and opener `configErrors` verbatim. This outer HTTP wait is not a total setup timeout: the hub still uses `SETUP_IDLE_TIMEOUT`, which can be extended by agent messages or paused for pending requests. Individual configuration failures and setup failure do not turn accepted creation into a failed start: the response remains 201, with every unapplied option accounted for and `configErrors:[]` when all succeeded. Later option validation uses the latest authoritative full list. Create sends no prompt unless it brings one (below).

Non-empty `config` requires `acpConfig:true` in the connected hub's hello. Otherwise creation is 400 "hub does not support session configuration", before any open or spawn is sent; a missing capability on an older hub is not success. Missing config or `{}` keeps the old behaviour.

**Worktree on create.** `worktree` accepts only a required `branch` string and an optional `base` string (§3.2.7); there is no path argument.
The hub chooses the destination at creation: for main checkout `/home/u/proj/app` and branch `feat/x`, the default is `/home/u/proj/app-wt/feat-x`; with `worktreeRoot` set to `/srv/wt` it is `/srv/wt/home/u/proj/app/feat-x`.
A remote `host`, an invalid name, a `cwd` outside a checkout, in a bare repository or in a submodule, or a hub that does not advertise `acpWorktree:true` is 400.
On success the returned session has the new `cwd` and `acp.managedWorktree`.
Changing or unsetting the hub's root does not move existing worktrees or change which checkout a session's removal request can delete.
Removal refuses modified files and non-ignored untracked files, but deletes **everything git ignores**, including local configuration such as `.env` and ignored nested repositories with their unpushed commits.
A killed removal can leave tracked files partially deleted; the record stays, and retrying may refuse until the operator inspects and restores the checkout.
The branch is never deleted.
Killing or forgetting an accepted session never removes its worktree: forgetting discards the record and leaves the checkout on disk.
Revive uses the recorded local `cwd`, even after removal; it now refuses with 409 `not_revivable` if that directory no longer exists, rather than attempting to start the agent there.

**First prompt on create.**
With `text` and `key` the session starts with `text` as its first prompt, for every agent alike, as if somebody had typed it.
`text` is 1 to 65,536 bytes and not blank, and `key` 1 to 128 bytes, as for a fork (§3.8.3), whose code this shares.
One without the other is 400, and so is a `sid` beside them, since the key names the session.
All other fields keep their meaning and can be combined with them.

- The answer is 201 with `{sid, session, configErrors}`, as soon as the hub has accepted the prompt; it does not wait for the agent's answer.
  It does wait for the agent's setup, up to 80 s, and for the options and the worktree, so give the call some minutes.
- The prompt goes out only to a session that is as the request asks.
  An option that was not set is a failure here, with the hub's reason and `code`: 400 for `bad_option`, else 502.
  So `configErrors` is always empty in a good answer.
  A `mode` that was asked for must also be what the session names after the last option, since a later option can change it; else 409.
  The same is so for an option that is on or off.
  Another value is not compared, since an agent may name it differently from the request, as a model by its full name.
  The mode is read from the options only and not from `modeId`, since `codex-acp` tells a change only there and the two can differ.
  Without a `mode` in `config` the agent starts in the mode of its own settings, as it does without a prompt.
- A failure is an answer with the reason, and the new session is removed: 502 when the agent did not start, ended or took too long, else what the hub said.
  A session with a new worktree is only ended, so that `DELETE /v1/sessions/{sid}/worktree` still knows it; the reason names it.
  The same is so where the hub makes a checkout for every session (`agentWorker`).
- The same request again is the same session: the answer is 200, no agent starts and the prompt is not sent again.
  A request that asks for something else under the same `key` is 409 `id_conflict`, also one with another order of `config`.
  What means the same is the same request: `host` left out and the hub's own name, or a `task` with and without spaces around it.
  The session's ID holds a digest of the key and one of the key with the rest, so the hub's own list says what became of a request, and wb-web saves nothing.
  Whoever does not know the key learns nothing about the text from the ID.
  A key is thus remembered as long as its session is in the hub's list, through restarts of wb-web and of the hub.
  Once that session is forgotten the same request starts a new one and says so with 201.
  Keys are not kept apart by client, so take random ones.
- A request is carried out to its end also when whoever asked has gone, and an equal one waits for it.
  So after a 503, a 504 or no answer, send the same again.
- When the time runs out or the connection to the hub is lost before the prompt was sent, wb-web looks for its new session once more, over another connection, and removes it as after any other failure.
  A checkout that the hub still makes for it is stopped and undone.
  The answer is still 503 or 504, and the same request again starts anew; where the ended session stays for its worktree, that is 502 and names it, and another key is needed.
  Once the prompt may have been accepted the session stays as it is.
  When the hub itself cannot be reached, nothing is removed: an agent that still runs then stays without a prompt until the same request comes again and goes on with it.
- While the hub still makes the checkout of an equal request that wb-web no longer waits for, the answer is 409 `busy` and says to send it again.
- When wb-web itself ended between the start and the prompt, the same request goes on with that session.
  It compares every option with what the session has now, and is 409 when one differs, or 502 when the agent has ended.
  It never removes such a session, and the reason names it: end it, or take another key.
- The hub is not told to hold the prompt for a mode, as it is for a fork: `codex-acp` names a changed mode only among its options, and the hub would refuse every prompt there.
  Between the last look at the mode and the prompt an agent could still change it by itself.
- A hub without prompt receipts is 400.

**Task reference.** Both endpoints validate the reference as for `SpawnAcp.task` (§3.2.7). Creating with a non-empty normalized task, or setting or clearing a task later, requires `acpTask:true` on the connection that would send the request; otherwise the API returns 400 without forwarding it. The task, when present, is returned in `session.acp.task` on create and in `acp.task` in session summaries.

**Policy on create and replacement.** Both endpoints use the same `Policy` from §3.4.5, including roots and optional execute-only `programs`/`command` conditions; rules carrying either do not match read/edit, so use separate rules. Regexes compare raw and canonical command texts with action-dependent conservative precedence; canonical words precede each simple command's redirections. Absent conditions are unrestricted; explicit `null`, invalid entries, unknown fields, policies over 256 KiB serialized, roots over 4096 bytes and regexes exceeding the 64 KiB compiled-size limit are rejected before installation/spawn. Oversized-pattern errors recommend ASCII classes or scoped `(?-u:…)` instead of large Unicode classes. Program paths and `"$cwd"` roots are anchored to the session cwd at installation; an execute request's optional plain `rawInput.cwd` changes its starting directory, not those anchors. Known agent-expanded cwd spellings ask, including any cwd or dequoted `cd` operand containing `:`. Only configured agent `omp` is known to reset cwd per command; every other agent's execute requests always take the ordinary pending path, while other kinds are unaffected. Empty execute locations are valid; other kinds still require locations. At a reached regex rule, raw commands over 8 KiB or a passed 100 ms decision deadline make the whole decision ask without fallthrough. Policy only answers during active uncancelled prompt turns. The ordinary policy fields survive journaling/replay; invalid journal replacements clear policy until a later valid event. Replacement changes only future requests, never existing pending requests. Omitting a create policy installs no default.

**Who answers permission requests.** `control` includes `permission`, `elicitation` and `policy`: a client that holds it can approve what an agent asks or set a hub-owned permission policy (§3.4.5). Policy applies with any client or none connected. Every request left to ask appears pending in Workbench; automatic decisions instead appear in the journal as `permission_auto`. Elicitations always require an ordinary answer.

#### 3.8.3 Observed sessions

An observed session is what the harnesses report about one agent session: a record in wb-web's memory, built from the events the hosts send, for sessions the hub does not own as much as for those it does.

**The event** (`POST /v1/events`):

```json
{
  "harness": "claude",
  "at": 1763300000123,
  "wbSession": "n_k3m9x2",
  "parent": { "harness": "omp", "session_id": "launcher-1" },
  "attach": { "kind": "claude", "id": "deadbeef" },
  "pid": 4242, "pidStart": 98765432,
  "projectRoot": "/home/alice/proj/x",
  "repoRoot": "/home/alice/proj/x", "repo": "alice/x",
  "worktree": null, "branch": "main",
  "payload": { }
}
```

- `harness` matches `^[a-z0-9-]{1,32}$`. Every other field but `payload` is optional and may be `null`; unknown fields are ignored.
- `at` is the sender's wall clock in ms; absent, or later than the server's, it is the server's.
- `wbSession` is the sender's `$WB_SESSION`, kept only when it is a sid (`^[A-Za-z0-9_-]{1,64}$`): the agent runs under the hub as that session.
- `parent` names the session that started this one: `{harness, session_id, agent_id?, host?}` in the envelope, with the same harness and ID rules as the event itself.
  `agent_id` names a helper of that session as the one that started it; when no record of that helper exists, the session stands for it.
  An omitted `host` means the reporting client's host; an explicit host must equal that same host, even if another host is known to Workbench.
  For a top-level session, the first report with a valid parent fixes its observed ID on the record, even if that parent has not been reported, has ended or has been removed.
  Later reports cannot change it; malformed references, self-parenting and references that would close a cycle through records already in the registry are ignored without refusing the event.
  In a report with `agent_id`, `parent` can only name the reporting session itself, or with its own `agent_id` another helper of it; anything else is ignored.
- A helper's parent is the agent that started it, at any depth, by the first of these that is known, and stays then:
  1. the `parent` of a report; for a Claude Code session of its own host wb-web fills it in from `parentAgentId` in `agent-ID.meta.json` when the report has none;
  2. the result of an `Agent` call, of the session or of any helper in it, that names the helper;
  3. provisionally, the running `Agent` calls it can come from, by description or type, when one agent made them all;
  4. provisionally, the session.

  A provisional parent is replaced when 1 or 2 become known, also for records from before this rule.
- `task` is an optional task reference with the same validation as `SpawnAcp.task` and the envelope's 2,048-byte string limit before trimming.
  A valid string replaces the previous task; an empty trimmed string clears it.
  An absent, null or invalid value leaves the task unchanged; the rest of the report is processed.
- `attach` is `{kind:"claude", id}` with `id` matching `^[0-9a-f]{8}$`, or `{kind:"tmux", socket, pane}` with `socket` matching `^/[A-Za-z0-9._/-]{1,200}$`, containing no `..`, and integer `pane` in `0..999999`. No extra fields. Malformed values count as absent; like `wbSession`, an absent, null or malformed value leaves the previous valid value intact, and a later valid value replaces it. For example, `{"kind":"tmux","socket":"/tmp/tmux-1000/default","pane":7}`.
- `pid` and `pidStart` name the harness process: its pid and field 22 of its `/proc/<pid>/stat`. `projectRoot` is the nearest directory at or above the session's cwd that holds `.git`.
- `repoRoot`, `repo`, `worktree` and `branch` are optional strings or `null`, derived by the reporter **on the session's host** by the rule below, never typed by the user. The four fields are one replacement set: an event containing **any** of these keys, with any value including `null`, MUST replace all four stored fields. A string of at most 2,048 UTF-8 bytes is stored; a null, absent, wrong-type or oversized value becomes null. An event containing **none** of these keys MUST leave all four unchanged, so reporters that have not been updated retain the old behavior. `projectRoot` keeps its existing retain-when-absent semantics. They are display metadata, not paths for the server to open or addresses from which to fetch.
- `payload` is an object with a `session_id` matching `^[A-Za-z0-9._:-]{1,128}$`:
  - for `claude` and `codex`, the JSON their hook wrote to its stdin, unchanged;
  - for any other harness, a **neutral event**: `{session_id, kind, cwd?, transcript_path?, model?, permission_mode?, agent_id?, agent_type?, text?, tool?: {name, input?}, reason?}`, with `kind` an `ObsKind`. `text` is the prompt of a `prompt`, the last assistant message of a `turn_end`, and the message of a `permission`, `question` or `note`. That is the whole contract a new harness has to meet: an extension that posts neutral events.
- **Refused with 400**, the registry unchanged: a body that is not such an object, a bad `harness`, `session_id` or `agent_id`, an unknown `kind` in a neutral event.
- The host is the client's `host` (§3.8.1).

`GET /v1/observed` and MCP `agents` still list live sessions first and the most recently active first.
For ties, a top-level record sorts immediately before its same-session subagents; a reported parent does not override the activity order.

```ts
type ObsKind = 'start'|'prompt'|'tool_start'|'tool_end'|'tool_fail'|'permission'|'permission_done'
             |'question'|'turn_end'|'subagent_start'|'subagent_end'|'note'|'end';
interface ObservedSession {
  id: string;            // "o_" + the first 16 hex digits of sha256(key)
  key: string;           // `${host}/${harness}/${sessionId}`, or `…/${sessionId}/${agentId}` for a subagent
  host: string; harness: string; sessionId: string;
  parent: string|null;   // the observed id of the session that started this one, if known
  agentType: string|null;
  wbSession: string|null; pid: number|null; transcriptPath: string|null;
  attach: null|{kind:'claude'; id:string}|{kind:'tmux'; socket:string; pane:number};
  cwd: string|null; projectRoot: string|null;
  repoRoot: string|null; repo: string|null; worktree: string|null; branch: string|null;
  task?: string;         // persisted task reference; absent when not set
  project: string;       // basename(projectRoot ?? cwd), else "(no cwd)"
  model: string|null; permissionMode: string|null;
  number?: string; spoken?: string;   // "12a1", "12 Alpha 1"; see "The number of a session"
  title: string;         // ≤ 120 bytes; see "What a session is called"
  state: State;          // the vocabulary of §3.4.6
  startedAt: number; lastAt: number; endedAt: number|null;
  endReason: null|'session_end'|'process_gone'|'silent'|'replaced'|'parent_ended';
  tool: {name: string; input: string|null}|null;
  doing?: string;        // while a turn runs, what its newest call is for: its description, else its headline as in the tree
  pending: {kind: 'permission'|'question'; tool: string|null; input: string|null; message: string|null; at: number}|null;
  background: {at: number; agentsOnly: boolean; total: number;   // the work its last stop, at `at`, left running; total counts all of it
    tasks: {type: string; description: string|null; since: number}[]}|null;   // at most OBS_BACKGROUND; since: the first stop that named the task
  lastPrompt: string|null; lastMessage: string|null;
  counts: {events: number; prompts: number; tools: number; toolFailures: number; subagents: number};
  tail: {at: number; kind: ObsKind; text: string}[];   // newest last, at most OBS_TAIL
  status: {state: 'needs_you'|'stalled'|'unsaid'|'turn_ended'|'queued'|'working'|'waiting'|'done'|'idle'|'ended';   // see "Status"
    since: number; reason?: string; for?: string[]; place?: number;
    left?: boolean}|null;   // beside unsaid, turn_ended, done and idle: something it left still runs
}
```

Agents determines observed attach eligibility from the registry's validated `attach` and `endedAt`, not the joined row's liveness (a joined ACP session may still be running). It uses `harness` and `attach.kind` to identify Claude Code (F-A48).

Texts are excerpts: cut to `OBS_TEXT_MAX` (a tail line to 240 bytes) at a character boundary, with `…`. A tool's `input` is the first present of `command`, `file_path`, `path`, `pattern`, `url`, `description` of the tool input, else its compact JSON.

Codex reports a tool for other agents with its namespace before its name (`collaborationwait_agent`); `doing` is what the tree says of such a call.
The report does not mark a message that is encrypted, so one without any space is left out.

**Repository derivation (normative).**
A reporter derives these facts from the session's files on its host, without executing `git`.
`wb-web` must not inspect a local path on behalf of another host.
For a local worker session, or an ACP summary from a hub that does not report `workerClone`, the web front uses only recorded metadata, never filesystem discovery or cached results for that `cwd`.
For local owner sessions, `wb-web` derives the same facts as a reporter using the rules below.
Hub summaries exposed by wb-web, including `/rpc`, carry the four nullable repository fields.
For a hub-only owner session, first find `projectRoot`, the nearest directory at or above its absolute cwd holding `.git`; its existing project fallback remains available when derivation fails.

1. When `projectRoot/.git` is a directory, that is the git directory and `projectRoot` is the repository root.
2. Otherwise `.git` MUST be a file containing `gitdir: PATH`. Resolve a relative PATH against `projectRoot` to obtain the worktree's git directory. Its `commondir` file, when present, names the common git directory (relative to the worktree's git directory); without that file, use the worktree's git directory itself. If the common directory is named `.git`, the repository root is its parent; otherwise the common directory itself is the repository root (a bare repository). Resolve relative path components before comparing roots.
3. `repoRoot` is that repository root. Read only the common directory's `config` for remote `origin`. For `https://host/owner/name`, `ssh://git@host/owner/name` and `user@host:owner/name` (any non-empty user without `/`, `@` or `:`, and a non-empty host without `/` or `:`), take the last two non-empty path segments and strip the final `.git` to obtain `owner/name`. Without an origin, `repo` is the basename of the repository root. `repo` is only a display name and grouping key: nothing is fetched from it.
4. `worktree` is the basename of `projectRoot` if that root differs from `repoRoot`, otherwise `null`.
5. Read `HEAD` in the **worktree's** git directory. `ref: refs/heads/X` gives branch `X`; otherwise a hexadecimal value gives its first seven characters, and anything else gives `null`.

All files are untrusted UTF-8 text. Each read MUST be bounded to 256 KiB (a `config` has a section for each branch) and limited to the `.git`, `commondir`, `config` and `HEAD` files; special files MUST NOT be read. There is no index, object, include-file or directory-tree scan. An I/O, size, encoding or malformed-path failure leaves all four repository fields null and the session grouped as before. Missing optional `commondir` and `config` are not failures. A malformed/non-branch HEAD yields a null branch as specified above. wb-web request paths MUST only read the cwd cache and MUST NOT perform filesystem I/O for repository derivation. Before a cwd's first result, summaries have all four repository fields null and use the prior project fallback. A process-wide refresh derives facts with `spawn_blocking`, without holding the cache mutex during I/O; each cwd has at most one derivation in flight, even if it hangs. The cache holds at most 256 entries, including in-flight entries, which MUST NOT be evicted. Completed successes and failures are refreshed after three seconds; the old result remains readable during refresh. Completion publishes the session update for the first non-null facts as well as later changes; an initial failed derivation with no facts does not resend an identical null-metadata summary, so `/rpc` shows new facts and branch changes within a few seconds without hub activity.

These hand-written filesystem fixtures are normative (paths are absolute unless shown as relative):

| Fixture | Small files | `repoRoot`, `repo`, `worktree`, `branch` |
|---|---|---|
| Plain checkout | `/r/x/.git/` directory; `HEAD` = `ref: refs/heads/main`; origin = `https://host/alice/x.git` | `/r/x`, `alice/x`, null, `main` |
| Linked worktree outside repository | `/r/x-wt/topic/.git` = `gitdir: /r/x/.git/worktrees/topic`; that git directory's `commondir` = `../..`, `HEAD` = `ref: refs/heads/topic`; common origin as above | `/r/x`, `alice/x`, `topic`, `topic` |
| Worktree under `.claude/worktrees` | `/r/x/.claude/worktrees/task/.git` = `gitdir: ../../../.git/worktrees/task`; `commondir` = `../..`, `HEAD` = `ref: refs/heads/fix/task` | `/r/x`, `alice/x`, `task`, `fix/task` |
| Detached HEAD | Plain checkout with `HEAD` = `0123456789abcdef0123456789abcdef01234567` | `/r/x`, `alice/x`, null, `0123456` |
| No origin | Plain checkout with no config, or config with no origin | `/r/x`, `x`, null, `main` |
| HTTPS origin | origin = `https://host/team/x.git` | `/r/x`, `team/x`, null, `main` |
| SSH URL origin | origin = `ssh://git@host/team/x.git` | `/r/x`, `team/x`, null, `main` |
| SCP-style origin | origin = `git@host:team/x.git` | `/r/x`, `team/x`, null, `main` |
| SCP-style origin with another user | origin = `alice@example.org:team/app.git` | `/r/x`, `team/app`, null, `main` |
| Bare repository's worktree | `/r/checkout/.git` = `gitdir: /r/bare/worktrees/checkout`; `commondir` = `../..`, `HEAD` = `ref: refs/heads/main`; `/r/bare/config` has no origin | `/r/bare`, `bare`, `checkout`, `main` |
| Unreadable `.git` | `.git` cannot be opened (or is malformed, oversized or a special file) | null, null, null, null; existing project grouping |

**The fold.** Each event becomes one `ObsKind` and changes the record so:

| Kind | claude `hook_event_name` | codex `hook_event_name` | Change |
|---|---|---|---|
| `start` | `SessionStart` | `SessionStart` | `model`; the record is live again |
| `prompt` | `UserPromptSubmit` | `UserPromptSubmit` | in a turn; `lastPrompt`; `title` if none |
| `tool_start` | `PreToolUse` | `PreToolUse` | `tool`; in a turn |
| `tool_end` / `tool_fail` | `PostToolUse` / `PostToolUseFailure` | `PostToolUse` | `tool` cleared; counts; answers the permission of that call |
| `permission` | `PermissionRequest`; `Notification` of type `permission_prompt` when nothing is pending | `PermissionRequest` | `pending` |
| `permission_done` | `PermissionDenied` | – | answers the permission of that call |
| `question` | `Notification` of type `elicitation_dialog` or `elicitation_url_dialog` | – | `pending{question}` |
| `turn_end` | `Stop`; `StopFailure` (the tail line names the error) | `Stop` | the turn is over; `lastMessage`; `background` from the `background_tasks` of a claude `Stop` |
| `subagent_start` / `subagent_end` | `SubagentStart` / `SubagentStop` | `SubagentStart` / `SubagentStop` | the subagent's record |
| `note` | `PreCompact`, other `Notification`s, any other name | `PreCompact`, `PostCompact`, any other name | the tail only |
| `end` | `SessionEnd` | `SessionEnd` | ended `session_end` |

The names in the codex column are those of the codex release the fixtures were taken from; the fixtures are normative, and each one names the source it was taken from. Every event also sets `lastAt`, adds to `counts.events` and to the tail, and takes `cwd`, `transcriptPath`, `model`, `permissionMode`, `wbSession`, `attach`, `pid` and `projectRoot` when it carries valid values. The four repository fields follow the replacement-set rule above. An event with an `agent_id` goes to the subagent's record, keyed `sessionId/agentId` with `parent` set, and also sets the parent's `lastAt`.

**What answers a permission** (F-A61).
Calls run side by side, so a session can wait for its owner on one while others start and end.
Each `permission` is kept with the calls it can be of: the `tool_use_id` it names, else the open calls of the same tool that do the same, and without a tool every open call.
It is answered when all of these have ended, failed or been denied.
When none is known, because the harness gives no ids or the call began before the server did, it is answered by the end of a call of the same tool with the same input, and one of which only one side tells the input is not the same; a `permission_done` that names nothing answers the only one there is.
A `prompt`, a `turn_end`, or a start or end of the session or subagent answers all.
Nothing else does: in doubt it stays, so that a session that waits never reads as working.
A refusal that the harness does not report is therefore shown until the turn is over.
`pending` is the newest one still open, of at most 16; they are saved with the record.
A `question` stands before them, also before a later `permission`, until any other event of the record except `note`.

**A hand-back.**
A claude subagent whose `SubagentHandback` call succeeded has given its report, so that `tool_end` ends its record and its message becomes `lastMessage`.
A subagent in the foreground sends no `SubagentStop` after it; one in the background does, which changes nothing more.
New work makes the record live again.

**Where a subagent works.**
A harness reports a subagent in the folder of the session that started it, so `worksIn {repo, repoRoot}` goes by the folders its calls name.
Each claude `PreToolUse` of a subagent on the server's own host names one: the first absolute folder its command changes to, else the folder of its file, else its `cwd`; one under `/tmp` is ignored.
The server finds that folder's repository as it does for a hub session, a worktree counting as its main repository, after the request is answered.
The repository named most often is `worksIn`, from three calls on; at a tie the current one stays.
When more than 60 calls are counted, all counts are halved, so that a subagent can move on.
The field is absent when nothing is known, and always for other hosts.

**State**, first match wins; the table tests are normative. `error` and `detached` are never produced.

```
1. ended                      -> exited
2. pending.kind = permission  -> waiting_permission
3. pending.kind = question    -> waiting_input
4. in a turn                  -> running
5. the turn ended, background -> background
6. the turn ended             -> done     (until the next prompt)
7. otherwise                  -> idle
```

**Background work.** Claude Code's `Stop` lists the work still in flight in `background_tasks`.
The record keeps each task's type (64 bytes), its description (240 bytes) and the time of the first stop that named its id, never the `command`, and no description that contains it.
It knows that time for the first 256 tasks of a stop, though it shows `OBS_BACKGROUND`; a task whose id is longer than 128 bytes is ignored.
The field is read from claude only.
`agentsOnly` holds when every task is a `subagent` or a `workflow`.
`background` is null when the list is empty or absent; a new turn, the end of the session and the session going on in another process clear it.
No hook tells when a task ends, so it is what was true at `at`, and every reader is told so.
`StopFailure` carries no list, so the `state` of a turn that failed is `done` whatever it left running; its `status` says that it failed.

**Status.** The one state a list says of a session, worked out by fixed rules from what was reported and from what the host shows; no model is asked, and what is not known is said to be unknown.
The first rule that matches wins; the unit tests of `observed/status.rs` are normative.

1. It ended: `ended`.
2. A permission or a question of its own is open: `needs_you`. The reason names the tool or is the question, never what a permission is for, which can hold a command.
3. Its turn runs and a command of it waits in the queue of heavy commands: `queued`, with `place`, and in `for` the sessions whose jobs run in that lane.
4. Its turn runs: `working`, unless it is silent: no event and no write to its transcript for 10 minutes, or, where the server cannot see its transcript, no event for 60 minutes. A silent one still counts as working while a helper of it is not done, the process of its open command lives (after a restart of wb-web, until its next event, any command of it) or a heavy command of it runs; else it is `stalled` since its last sign.
   Claude Code and Codex report nothing when their owner stops a turn: on the server's own host the turn, and what it asked, is over once the end of its transcript says so and no event is newer.
5. Its turn is over and it said in it that it needs its owner: `needs_you`, with its question as the reason.
6. Its turn is over and a process it left does work, a heavy command of it runs, or a helper of it works: `working`, with those helpers in `for`.
7. A job of it waits in the queue: `queued`.
8. Its last turn failed: `stalled`, with the error as the reason.
9. A helper of it is not done: `waiting`, with those helpers in `for`. Here and in rule 6, one that ended stands for those below it: at work when one of them works, else not done.
10. It said in this turn what it waits for: `waiting`, or `stalled` when that cannot come; see "What an agent says".
11. It said in this turn that it is done: `done`, with its words.
12. A process it left only waits, for less than 60 minutes: `waiting`.
13. No turn of it is known: `idle`.
14. It was asked how things stand and did not say: `unsaid`, with the reason of rule 15.
15. Otherwise `turn_ended`, which does not say that its work is finished. The reason names an older waiting process with its age or a server left running, else it is the first words of the message that turn ended with.

`since` starts again when the state changes, and for `needs_you`, `stalled` and `waiting` also when what it is about changes; another wording of the reason does not start it again.
Several things waited for count as the oldest of them. A record is saved for a new state or a new matter, and sent when anything of its status changes, not for every look.
A list has the order needs you, stalled, did not say, turn ended, in the queue and working, waiting, done, idle, ended; a reader shows a state it does not know as its own word.
The page and `agents` place a session as high as the highest below it.

**What an agent says.** No program can see whether an agent is done, what it asks its owner in its last message, or what it waits for without a process, so the agent says it with `POST /v1/declare`: `says` is `done`, `needs_owner` or `waits`, and `text` at most 200 characters, put on one line.
Without `says`, what it said last still holds; that keeps its time and is refused when it said nothing yet.
It counts for the turn it was said in, by the clock of the agent's host, and is saved with the record.
Its words are the agent's: data for whoever reads them, never an instruction.
A session that is not known or has ended is refused, not created, and so is a word older than its last.
The commands of a helper name the session it belongs to and nothing tells them apart, so only sessions are told of the words.

`agent` with `waits` is the number of the session waited for, resolved to its id when it is said.
An unknown number, that of the session itself and that of one that says it is done are refused; the last is told to look and go on.
The one that waits is then `waiting`, with that id in `for`, while the other works, waits, stands in the queue or needs its owner, and also while nothing is known of it: no turn, no record, or an end that only its silence told.
It is `stalled` when the other has ended, says it is done, ended its turn without saying so, or when all that it waits for, over any number of others, comes back to this one.
One that ended with its closing record is done.

`task` with `waits` is a task in Brain, by its id, a short one or the time it was made at (`20260102-030405`).
One that Workbench cannot see, that repeats, and that is done or cancelled is refused.
Brain is asked every 10 s how each such task stands, and the last answer is saved with the word; the wait is `stalled` once the task is done, cancelled or deleted.

**What wakes an agent (F-A60).** When what a session said in its last turn that it waits for is done, the agent or the task, Workbench tells it so and it goes on.
There is no queue: it is decided when the session's `owner-steer` mod asks, and the row must then be `stalled` for this very reason.
So nothing is told to a session that has begun a turn, needs its owner, waits for its own helpers or runs work of its own, and nothing when the other has gone on to something else.
A message of the owner to the session goes first.
That it was told is saved in `observed.json` before the answer; if that fails, or if it no longer holds once it is saved, nothing is handed over.
It is offered once, unlike a message of the owner: should the answer get lost, so is the message, and the row still says `stalled`.
A new `waits` can be told again, but a session is told something at most three times in an hour, reports of stalls included.
A task is looked at every ten seconds for as long as a session waits for it, so one that was taken up again wakes nobody.
The text is fixed: the number of the other or "the task", that it is done, and what the session itself said that it waits for.
Nothing but `done` wakes, so two that wait for each other wake nobody.

The one live session of the server's own host whose process runs in `coordinatorUnit`, by `/proc/<pid>/cgroup`, is told of the others that have been `stalled` for ten minutes, once no turn of its own runs: each stall once, at most 20 in one message, which has their numbers and fixed words but none of an agent's.
Its own stalls and those of its helpers are left out.
It is told even while it waits for its owner, who may be away for long.
A process counts only when the start time that its session reported is still its own.
With no such session, or more than one, nobody is told.

`POST /v1/declare/stop` tells a `Stop` hook whether to hold the turn back once and ask: when the row would say `turn_ended` by the same rules, with what this stop reports as left running.
So it does not ask while work, a helper, a job in the queue or a loop younger than an hour goes on, but a watch without a process does not excuse it.
One whose last word was that it needs its owner is asked in any case: the work it left can begin turn after turn, and its question, which counts for the turn it was said in, would be lost under `working`.
Asking changes nothing.
That a session was asked is read from the report of the next stop, whose `stop_hook_active` says that a hook held the turn back: without a word it is then `unsaid`, and it is not asked in the turn after.

**How a session finishes (F-A57).** A program that the session runs asks `POST /v1/finish` with its closing record.
The server refuses with a list while anything of the session runs or waits in the queue, or while the record lacks one of the headings it must have; `pid` is the command that asks, which is left out.
What the record quotes under "What the owner asked" must be typed by the owner in that session, unless the same item names the `coordinator`.
The first message does not count, as it is that of whoever started the session, and neither does one that begins with "From", the name of the `coordinator` and a colon.
It answers `answered` when the owner typed a message in the session less than 15 minutes before: the row says so, and nothing is to be saved.
Else it names the folders the session worked in, so that the program can look for work without a commit.
The program then saves the record in Brain and names the note, and the session is `done`.
At the next stop `POST /v1/declare/stop` answers `ends: true` when it has such a note, nothing of it runs and the owner has not written meanwhile; the hook then ends the session.
The hook names the project that the session leads as `project`, and sends each prompt there too, so that this is known in the first turn; such a session is `lost` in `GET /v1/observed` when its process goes or is stopped and it has no note, until its owner has seen it.

**A look at the host.** Every `OBS_SWEEP`, at a call of `agents` or `agent`, after a stop that left work behind, and once before the first answer, the server looks at its own host.
- A command of Claude Code writes to `…/tasks/<id>.output`, and `<id>` is the one `background_tasks` names; the children of a session's process with such an output are its commands.
- Below such a command, a program that is not a shell, a sleep or a filter does work; one that listens on a TCP port serves; when all are shells, sleeps and filters, it waits. In a loop that was seen to sleep, a program counts as work only once it has run for 10 seconds.
- Looks run one at a time, and one that was asked for before the last one began is left out.
- A task of the last stop for which nothing runs has ended, or is a watch without a process, and is not work.
- Only the names, parents, start times, output paths and sockets of processes are read, never a command line.
- A helper whose own file says that it finished, not earlier than 5 seconds before its last event, ends `session_end` at that time. A missing or unreadable file says nothing.

**Ending.** A sweep runs every `OBS_SWEEP`:
- on the registry's own host, a record with a `pid` whose `/proc/<pid>/stat` is gone or has another start time ends `process_gone`;
- a record silent for `OBS_SILENT_END` ends `silent`, unless it is a top-level one of the registry's own host whose process lives;
- a `start` from the same host, harness, pid and start time as another live top-level record ends that one `replaced`, except for `codex`: its app runs all threads in one process, and its terminal can too, and nothing in a `start` tells a thread beside the others from one in place of the last. Codex reports the end of each thread itself: when the app closes, and about a minute after a thread at rest was left, as with `/new` and `/clear`;
- a top-level `codex` record that ends without ever having had a `transcriptPath`, a tool call or a subagent is dropped at once: Codex keeps no file of a temporary thread, and its app starts such threads for small jobs of its own;
- ending a top-level record ends its same-session subagents `parent_ended`, not any separate sessions that named it as their parent;
- any event other than `end` makes an ended record live again;
- the result of a Claude Code `TaskStop` call ends the helper it names, for which no hook comes; the helpers below that one run on, and so do their records;
- the answer of an `Agent` call with the status `completed` ends the helper it names, for Claude Code reports neither the start nor the end of some helpers, such as `web-fetch`; the answer to a call that only launched one ends nobody;
- a `subagent_end` without an agent type for a helper without a record is ignored: Claude Code sends one, and nothing before it, for steps it takes by itself, such as shortening a conversation;
- an ended record is dropped `OBS_ENDED_KEEP` after `endedAt`. A host has at most `OBS_SESSIONS_MAX` records: at that many, its oldest ended one goes first, else its live one with the oldest `lastAt`. An ended record with a live one below it, at any depth, is not dropped for its age, and for room only after the other ended ones. A host never makes room among another's records, so one that sends a flood of sessions loses only its own.

**Persistence.** `<stateDir>/observed.json` (0600, atomic), `{"v":1,"sessions":[…]}`, written at most every `OBS_SAVE_EVERY` while something changed, when a shutdown begins, and once more after the last request has ended; that last save is missed when connections outlive the shutdown grace. So prompt excerpts are on disk. A file that does not parse, or has another `v`, is renamed `observed.json.bad-<ms>` with a warning, and the registry starts empty. A sweep runs right after loading.
The parent ID is saved with each record. Old stored records without `parent`, `attach` or the four repository fields load missing fields as null; responses always serialize them. Events without repository fields and old records group by `project`, unchanged.

**Opening the existing terminal.** A spawning browser `/pty` `open` can name `attach:<ObservedSession.id>` instead of `cmd`; the presence of both fields, even `cmd:""` or `cmd:null`, is refused. The web looks the record up; it refuses an unset `attachCommand`, an unknown or ended record, a record without `attach`, and any unsafe address. It revalidates the command path, attach fields and host (`^[A-Za-z0-9.-]{1,64}$`, containing no `..`) at the command boundary, including records loaded from disk. The hub's default shell runs `<attachCommand> <host>:claude:<id>` or `<attachCommand> <host>:tmux:<pane>:<socket>`; a browser shell override is ignored for attachment. For example, `/run/current-system/sw/bin/attach-agent devbox:claude:deadbeef` or `/run/current-system/sw/bin/attach-agent devbox:tmux:7:/tmp/tmux-1000/default`. Every address matches `^[A-Za-z0-9.-]+:[a-z]+:[A-Za-z0-9._/:-]+$` and contains no `..`; the latter prevents nushell's multi-dot path expansion. Both shell words are unquoted and contain no shell syntax. The command receives exactly **one argument**, the address, and carries the terminal over **stdio**; it chooses how to reach that host. Closing the terminal detaches the viewer and must leave the agent running. Without `spawn:true`, `attach` is ignored and the existing no-spawn rule holds.
An implementation can run `claude attach ID` or `tmux -S SOCKET attach-session -t %PANE`, locally or over ssh to HOST. It must detach on close rather than end that underlying session.

**Messages to an observed agent.**
The owner can write to one running Claude Code or omp session, or to one of its sub-agents at any depth, without asking the agent that started it.
wb-web cannot reach into a session, so the `owner-steer` mod inside Claude Code (the computer flake's `portable/dot_claude/mods/owner-steer`) asks for the messages of its session every 3 s with `POST /v1/steer`, using its host's `events` token, and appends each to the loop of the one agent it is for.
The host is the token's, so a host can neither fetch another's messages nor report on them.
The mod polls and does not hold a request open: Claude Code neither takes the next prompt of a headless run nor exits while a mod's request is under way.
For omp the same is done by an extension, `home/omp-extensions/owner-steer.ts` of the computer flake; what follows holds for both, and "mod" means either.

- A record can be steered while it has not ended and a mod has asked for its session within `STEER_SILENT`. Otherwise the endpoint and the page say why not.
- A message is offered until the mod lists it under `held`, so an answer lost on the way loses nothing. The mod then repeats it with its fate, `agent` and `parent`, until an answer confirms that report.
- `Receipt` is `{id, key, text, at, takenAt, agent: {state, at}, parent: {state, at} | null}`. `state` is `queued`; `handed`, once the agent has gone on from a request to its model that carried the message (for the session itself, once the prompt entered a turn); `missed`, when the agent ended before that; or `unknown`. `handed` and `missed` are final.
- `unknown` is what wb-web says of a fetched message when its mod falls silent or no longer lists it, and of one that was offered but never listed when its session ends; a later report from the mod corrects it. A message never offered is `missed` once its session has ended, also when that session is resumed later, and stays queued while the host is only out of reach.
- A message enters a busy session after the tool calls under way and starts a turn in an idle one. It reaches a sub-agent with its next request. A sub-agent that is about to end is held back, once for each message, to read it and give its final answer again.
- In omp a message goes in as a `custom_message` of the type `workbench-message`, which the tree shows as a note of the kind `context`, not as the owner's typed words. It is `handed` once the agent has answered a request that carried it, and `unknown` when omp moves to another session or ends before that but after the message entered the conversation. omp takes back a prompt that was interrupted before anything came of it, with all that followed; a message that had entered there goes in again at the next turn and stays `queued` until then. One that waits when omp leaves the session is `missed`, and no message goes in while omp moves from one session to another.
- omp run over ACP starts no turn of its own, so there a message to a session at rest goes along with the next prompt.
- omp's extension does not send `kinds`, so Workbench itself says nothing to omp sessions (F-A60).
- `parent` is a notice to the agent that started the reader, or to the session when that agent is not known, as for the agents of a workflow. It quotes the message, says that it was not meant for the reader, and asks it to go on with its own work and not to redirect, cancel or redo that agent's but to wait for its real result. It is sent only after the message was handed over, and does not wake an idle session. A session itself has none, even when another session started it.
- Everything is held in memory: at most 16 messages a session that wait for their agent and 512 in all, the oldest one whose agent's part is settled making room. A record that the registry drops takes its messages along, and a restart of wb-web drops them all. The page then says of an unsettled message it has seen that its fate is unknown.

What this does not protect against: the frame "Message from the owner, sent directly through Workbench:" is not proof of who wrote the text.
Any process that runs as the owner's own user, an agent's shell command included, can read the same token files and send or fetch such messages.
Claude Code itself presents the text as a plugin's note, not as the user's words, so it approves nothing on the owner's behalf: a tool that needs a permission is still refused.
What Workbench writes by itself has the kind `workbench` and gets the heading "From Workbench, automatic, not from the owner; it approves nothing:" from the mod.
The kind alone decides that, and no request can set it: a message of the page or the API is always of the kind `owner`.
Only a mod that sends `kinds: true` is given the other kind, as an older one calls every message one of the owner.
There is on purpose no confirmation with a passkey and no exclusive takeover: the agent that started the reader can still write to it or stop it.

**What a session is called.**
wb-web decides every title, so the page, its finder, the API and the connector agree.
Prompts give no more than their first line, and a worker's prompt gives nothing.
- A subagent is called what it was started for: the `description` in `agent-ID.meta.json` beside its transcript, which wb-web reads for its own host's sessions when an event arrives and again for some seconds after its first, as the file may come later.
  On another host the parent's `Agent` call gives it: exactly from the call's result, which names the worker, and before that only when a single running call fits.
  Its type is only a stand-in for a title, and stays in `agentType`.
- A reporter may send the description in the place of `agent_type`; the type from the file or the call then replaces it in `agentType`, and later events do not undo that.
- A main session takes the title in its transcript: for Claude Code `custom-title` (`/rename`), then `agent-name`, then `ai-title`, from the last 256 KiB; for omp its first record.
  Without one it takes the first line of its first prompt, else `${harness} · ${project}`.
- A session of the hub, in `title` beside the four repository fields of its summary, takes the first there is of: the title of its task in Brain (`task:N`, `task:UUID` or a bare UUID), its task when that is words; `acp.title`; the title of the observed record that runs in it; `acp.brief`; `${agent} · ${folder}`.
  Task titles are asked for in the background and kept for five minutes, so no list waits for Brain.
  A terminal has no `title`.

**The number of a session.**
A session has a short permanent number, as in a slip box: a main session a whole number (`12`), its workers letters (`12a` to `12z`, then `12aa`), their workers numbers (`12a1`), and so on in turn.
`number` gives it as written and `spoken` as one says it (`12 Alpha 1`), in the hub's summaries, the observed records, the connector and the `agent` of a tree.
- wb-web gives a number once, in the order in which it learns of the sessions, and never changes it or gives it again.
  The hub's agent sessions and the observed ones share the numbers; a terminal has none, nor has a worker that is only known from a transcript.
  A session that an observed record joins (`wbSession`) is one agent with one number, whichever is known first; a second main session in the same place gets its own.
  An agent that runs in a terminal joins nothing: it has a number of its own, also when an agent session had the terminal's sid before or gets it later.
  A new session under an old sid (another `createdAt`) is another session.
  A session that the hub cannot read (`fault{load_failed}`) gets another `createdAt` at every start of the hub and keeps the number last given under its sid; no line is written for that.
- A worker is numbered below the parent that is known at its first report; that parent gets a number too when it never reported.
  A parent that becomes known later moves the row and leaves the number.
- At the first start without the file, all sessions known then are numbered by the time they started, parents before workers.
  This waits up to 10 s for the hub; sessions that come meanwhile take part.
- `<stateDir>/numbers.jsonl` (0600) holds a line `{"id":…,"number":[12,1],"in"?:"HOST/SID"}` for each session, `id` being the observed id or `SID@createdAt`, and is only ever appended to.
  `in` joins a session of the hub and the record in it, also over a restart between the two.
  A number counts once its line is on disk: a last line cut short is dropped, and a session whose line cannot be written has no number.
  A whole line that is damaged, or contradicts an earlier one, is not used; the counts then go on above its place in the file, which no number given until then can have passed.
  Losing the file starts the numbers again at 1.
- Accepted limits:
  - Two servers on one state directory would give the same numbers.
  - The directory is not synced, so a power cut just after the very first number can lose the file.
  - The 18,279th child of one session (`1aaaa`) is shown but not found, as more than three plain letters are read as words.
  - Every number ever given stays in memory, about 100 bytes each.
  - An id of the hub that looks like a number goes before the number in the connector, and behind it on the page.
  - A late report that names a sid of the hub is taken for the session that has that sid now.
- Where a number is taken (the finder, `agent {id}`, the tree's path and address), it may be written or spoken; case, spaces and hyphens do not count.
  Spoken are the phonetic alphabet, with Alfa/Alpha, Juliett/Juliet and X-ray/Xray, and the words one to twenty: `12 alpha`, `12 bravo 3 charlie`, `twelve alpha alpha` for `12aa`.
  Two numbers in a row, a leading zero and any other word name nothing.
  Only an exact match counts: a number that nothing has is "no such session".
  `Number::read` and its twin in `web/core/number.ts` are both tested against `crates/wb-web/src/number/said.json`.

**Limits** (wb-web, `api` and `observed`): `API_CONNS_MAX` 256, `REFUSALS_LOGGED` 60, `API_BODY_MAX` 1 MiB, `OBS_SESSIONS_MAX` 256 a host, `OBS_TEXT_MAX` 2 KiB, `OBS_TAIL` 20, `OBS_BACKGROUND` 20, `OBS_SWEEP` 10 s, `OBS_SAVE_EVERY` 5 s, `OBS_SILENT_END` 12 h, `OBS_ENDED_KEEP` 6 h, `OBS_PUSH_EVERY` 500 ms, `STEER_TEXT_MAX` 8 KiB, `STEER_WAITING_MAX` 16 a session, `STEER_MESSAGES_MAX` 512, `STEER_SILENT` 20 s.

**Reading a reported session.**
`GET /v1/observed/{id}/tree` takes the observed `id` (not a path or harness session ID).
The authenticated board serves the same query at `GET /api/observed/{id}/tree`.
Only Claude Code, omp and Codex sessions can supply history: those of this host with a registered transcript in the harness's session directory, those of a host in `readCommands`, and those whose agent runs as another user.
The default roots are `$HOME/.claude/projects`, `$HOME/.omp/agent/sessions` and `$HOME/.codex/sessions` of wb-web; `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR` and `CODEX_HOME` override their respective parent directories.
The root filename must match the registration; child IDs select only files of that session, including Claude Workflow workers.
Links, special files, ambiguous child names and escapes from the directory are refused.
Missing and unreadable histories give the observed tail with a `notice`, never a different agent's history, and so do those of a host without a command in `readCommands`.
A caller can read command lines and output here; neither MCP tool gains access to this reader.
This is a reader, not attach, resume or rewind; `POST …/fork` below starts another session.

**A session of another host.**
For a session of a host in `readCommands` the web runs that command with the harness (`claude`, `omp` or `codex`) and the session's ID added, without a shell, and reads what it sends into a cache.
The command must run `wb-web send HARNESS SESSION` on the other host.
That program serves nothing: it finds the session by its ID below the harness's own directory, sends its files on standard output, then looks once a second for what was added.
It ends when its standard input closes.
- No path goes to the other host.
  The ID must match the pattern of session IDs, may not begin with `-`, and must name one transcript; an ID that two project directories have is refused.
- The sender sends the transcript first, then only what the reader reads: transcripts of the session's workers, for Claude Code also their `.meta.json` and the `journal.jsonl` of a workflow.
  Of omp's directory for a session it leaves out `changes.jsonl`, which is no transcript.
  A Codex helper is a thread in a file of its own: the sender takes those whose first record names this session or a thread of it, which began after the session and at most a day after its last record.
  Before it sends from such a file it reads that record again from the open file, and sends nothing when it says something else than before.
  Each must be a regular file with one name, on the file system of its directory, owned by the user that the sender runs as, and reached without a link.
- The web first writes one line, an object that has for each path in the cache its length, time and the SHA-256 of its first 4 KiB and last 64 KiB.
  The sender writes frames, each one line of JSON (at most 16 KiB): `{"part":{path,offset,length,modified,anew}}` with `length` bytes after it (at most 1 MiB), `{"gone":PATH}`, `"ready"` when all that was there has been sent, `"alive"` every 10 s, and `"missing"`.
  It sends only what follows the length that the cache has.
  A file that is another one, is shorter, or differs in those parts starts again; of an omp transcript whose first record was rewritten in place, only the first 4 KiB are sent again.
  A change in the middle of a file that grew at the same time is not noticed.
- The web takes what comes as from an enemy.
  A path must be one that a transcript of this session, or a file beside it, can have (for Codex that of any thread: the reader asks the file whose it is), no component on the way may be a link, and a part must not leave a hole.
  A session may have 16384 files and directories; the cache holds at most 2 GiB, and the sessions that were not read for longest leave it whole, never one that is being read.
  Anything else that comes ends the connection.
- The cache is `stateDir/afar/HOST/HARNESS/SESSION`, with mode 0700 and files of mode 0600.
  At its start the web removes what it has of hosts that are not in `readCommands`.
- There is one connection for a session, however many read it, and at most four; the one that nobody asked about for longest, and for at least 10 s, makes room.
  It ends a minute after the last question, or after 40 s without a word from the other side.
  To end it the web closes the command's standard input, and after 2 s signals its process group.
  A connection that was lost is tried again after 10 s, one that was refused after a minute, only while somebody asks.
- A question waits at most 1.5 s, and only for a session of which nothing is here.
  `notice` says that the history is on its way, that the machine cannot be reached, or that the history cannot be read whole; the last two show what was read before, if anything was.
- Such a session cannot be forked from its history here.

**A session whose agent runs as another user.**
With `agentUser` (§3.7.2) the agents of this host's sessions run as the worker, whose home the web cannot open.
They report nothing, because the token for reports is the owner's, so no record in `/v1/observed` exists for them and none is made up.
The hub's own record says which sessions these are, by `acp.workerClone` in `GET /v1/sessions`; nothing that the worker says makes a session one of them.
Such a session is read by its sid, or its number: `GET /v1/observed/{sid}/tree`.
- An `id` of the form `o_` and 16 hexadecimal digits is only ever that of a record.
  Any other is first that of a record, then the sid of such a session; one that could mean two sessions opens none.
- The files come over `workerSocket` from `wb-web send`, run as the worker, and all that is said above of another host's session holds: what is sent, the distrust, the limits, the four connections in all, and when one ends.
  The cache is `stateDir/afar/@worker/HARNESS/SESSION`, a name that no host can have.
  With a launcher that does not know the request, or a socket that takes no connection, `notice` says that the files cannot be reached.
- `agent.observed` and the `observed` in `trail` are the sid.
  Its workers open with `agent`, and their rows have no `observed`.
- `state` comes from the hub, and `doing` from the files.
- `can.message` is `true` only while the session would take a prompt; else it says that a turn is running, that it has not started yet, that it has a fault or that it has ended.
  Its messages go to `POST /v1/sessions/{sid}/prompt`, not to `/v1/observed`; its workers take none.
  `can` is the state at that moment, and the route has the last word: the hub can still refuse, with its reason.
- `can.fork` says that its agent runs as another user.

**How Codex's files are read.** The tree has the same form for every harness; this is what Codex writes otherwise.
Tried with Codex 0.179.0; the forms that older versions wrote are read too, and rows and record types were counted over real sessions of 0.137 to 0.162.
- The file of a thread is `sessions/YYYY/MM/DD/rollout-TIME-ID.jsonl` below Codex's folder, or in `archived_sessions` once the thread was archived.
  The reported path must have this form; without one, or when nothing lies there any more, the file is looked for by its ID, on the day that the ID names and those beside it.
  A `.jsonl.zst` is not read.
- A helper is a thread with a file of its own, and is accepted only when its first record leads up to the session.
  Its name is the last part of its `agent_path`, else its nickname, and its type is its role.
  Its file begins with a copy of its parent's history, which has no rows.
- The records have no parents, so the order of the file is the order of the history, and there are no branches.
- Codex runs its tools from code in JavaScript, in a call named `exec`.
  Each tool that the code calls by name is a call of its own, there from the moment that the code is written; nothing runs the code to find them.
  Code that calls none by name is one call `exec`.
  What Codex then tells of a command or an edit is the result of the first open call with the same words, and else a call with its result.
- One thing stands in the file several times, for the model and for a program that shows it, and has one row.
- A command fails by its exit code, as Codex says of the code around it that it was completed.
- Codex does not mark that it refused a call to another agent, for example a second helper of the same name.
  A start, a message, a task or a stop has failed when its answer is words that are not JSON and Codex did not tell that it was done.
  Of `wait_agent` and `list_agents` a refusal is not known, unless its words are among those that Codex begins every such answer with.
- A command that ran on after an interruption stays `stopped`, whatever is told of its end later.
- Codex marks no steps: one starts with the first thing that the agent says or calls after a result or a prompt.
- The summary of a compaction is saved in readable words only when it was not made by OpenAI's own servers; else the row has no more text than "Compacted".
- The task of a helper and the messages to it can be saved only for the model; then the name of the task is what is shown, and never the encrypted text.
  `lacks` names the task, in the history of the helper and in that of the one who started it.
- Of `?context=` only `tokens` is there for Codex; what the model had in front of it is not worked out, and `unknown` and `fork` say so.
  A `token_count` names no response: it is of what the agent said and did since the one before it, and of nothing when a prompt, a new turn or a compaction stands between.
  It counts only when the total of the thread grew by just as much, so what is told again or is of another request is left out.
  In a turn whose first number stands before anything that the agent did, none is given: there the numbers may stand before their responses.
  An entry has the numbers of its own response, a prompt those of the last one before it, and none where they are not sure.

- With no query, open at the end. `?around=42` centers on a node, and `?node=KEY` on the one with that `key`; `target` is null and the page is the end when there is none. `?children=42&after=59` lists direct children with IDs greater than 59; omit `after` for the first page and use `children=0` for roots.
- `?jump=first`, `?jump=last` and `?jump=message` select the beginning, end and last conversational message. `?jump=question&direction=next&from=42` finds the next owner prompt, excluding the starting node. Substitute `error` or `edit`, or `direction=prev` to go backwards. Without `from`, start outside the corresponding end.
- `?find=TEXT` searches the whole history, not just a page, and answers `{revision,total,hits,more}`.
  Each word of TEXT (at most 200 bytes, 8 words) must match, in any order; a word matches when its letters occur in order, close together and not all strewn singly, so `wgtest` finds "WireGuard test".
  Letters in a row, at the start of a word and at the start of the text score higher, by the weights of the Ctrl-K palette.
  It searches what a row shows (`text`, else `summary`, with the name of a tool or a worker's type before it), not outputs beyond their summary.
  `hits` holds at most 64, best first and among equals the newest first; `more` says that there were others.
  A hit is `{node,line,marks,turn?}`: `node` is a row as on a page, `line` the text that matched, cut to start shortly before the first match, `marks` the matched positions in `line` in UTF-16 units, and `turn` the `{id,key,summary}` of the entry that heads it.
  `&kind=you`, `agent`, `error` or `edit` looks only at the owner's prompts, workers, failures or edits.
  An empty TEXT lists the newest first: those of `kind`, or without it the owner's prompts.
  To show a hit in its place, ask for `?around=` its `node.id`.
- `?find=TEXT&in=all` searches in every word of the history, also those that no row shows: all that `?entry=` gives of an entry, but for `does`, `how` and the numbers.
  Each word of TEXT (at most 200 bytes, 8 words) must be there as it is written, in any order; large and small letters are the same, also outside ASCII.
  A letter beyond ASCII is found also where the file has it as an escape (`\u00e9`), once or within a text that is JSON itself.
  Not found are an ASCII letter written as an escape (`\u004b`), and a word that Codex's code puts together from pieces (`"pine" + "cone"`), unless the row shows it.
  `-word` must not be there; a `-` before a sign is meant as it is.
  A call and its results are one hit, the row of the call, and the words can be spread over both.
  What the harness encrypted, the other fields of a record, and records without a row are not searched, nor is the history of a worker: ask for that with `agent`.
  Paths count as they are shown, from the session's directory.
  The answer has the same form, in the order of the history, a worker behind its call, with at most `limit` hits (1 to 1,024, default 64); `&kind=` looks only at such rows, for a call also at its results, and an empty TEXT lists them.
  `line` is the line in which the words stand, that of the row where it has them all, else the one with the most of them.
  When `more` is true, `next` goes into `&after=` for the rest.
  Give the `revision` with it to get 409 when the file was replaced; `revision` and `total` are those that were searched.
  A result or a worker that comes later for a call which was already passed is not found by going on; a new search finds it.
  `cut:true` says that the search ended because it took longer than two seconds: `hits` has what was found until then, and `next` goes on from there.
  `until` says how far it came: the time of the last entry that it judged, in milliseconds like `at`, and is absent when none up to there has one.
  A call that was not read to its end then is left for the next search, which reads its first entry to the end however long that takes.
  The file is scanned for the rarest word, by a look at a few parts of it, and only the records with it are decoded; when TEXT is made of ASCII signs alone, all are.
  Two such searches run at a time, the others wait, and one ends when its request is given up.
  A file that was replaced meanwhile is 409.
- `?ids=1,2,3` answers a page of just these rows, at most 256, with their ancestors.
- `&limit=N` (1 to 1,024, default 64) sets how many rows a page may hold, or a search up to its 64 and with `in=all` up to 1,024.
- A page is `{revision,total,target,nodes,ancestors,agent,reset,notice?}`.
  `revision` is an opaque string, `total` the number of records, `target` the selected numeric ID or null when no match, `nodes` at most `limit` rows in source order.
  `ancestors` supplies the turn, call and fork context outside the window, and the workers of the calls on the page: up to 64 of each call, the rest through `?children=`.
  Keep a client-side selection and folds by ID, not array offset.
- Workers are not records, because their files appear at any time and wherever their call stands.
  They have IDs above every record's, do not count in `total`, and never are the `target` of `last`, so the end of the page is the newest record.
  `?around=`, `?node=`, `?children=` and `from` accept them.
  A history lists 8192 at most, however often its calls name the same ones; a `gap` below the first call without room says so.
- `agent` in a page says whose history it is: `{observed,name,number?,spoken?,type?,state?,doing?,trail,harness,can,lacks,did?}`.
  `observed` is the ID of the session read, also when the request named it by its number.
  `doing` is the last thing it did, `{label,does?,summary,at?,done}`, with `done:false` while a call has no result.
  `trail` lists the agents above it from the session down, each `{name,observed,agent?}` with the ID and the `agent` value that open it.
  `can` is `{message,fork,raw,live}`: each `true`, or the reason why not in words, the same words for the same reason in every harness.
  `can.fork` speaks of the session as a whole; `?context=` says it of one entry.
  Both give the reason too while the hub is one that starts no fork.
  `lacks` lists what this history cannot show, as `{what,why}`, with the same words in every harness.
  `thinking` is there once the agent has thought and none of its words are saved.
  `task` and `compaction` are there once the task of a helper, or the summary of a compaction, is saved only encrypted, also when others can be read; today only Codex does that.
  `did` is there for a worker: what came of its task, with the fields below.
- Each row is `{id,key,parent,step?,kind,note?,does?,label,summary,text?,size,body,files?,lines?,tokens?,did?,children,errors,open,question,edit,error,at?,took?,state?,doing?,branch?,agent?,observed?}`. IDs are positions, start at 1 and hold for one indexed generation, the part of `revision` before `:`. `key` is opaque and names the same entry in every generation: use it for links and to find a place again after a reset. Give the page's `revision` with an ID to get 409 instead of another entry when the generation changed. `parent` is null at the top. `kind` is `turn`, `message`, `tool`, `result`, `agent`, `error`, `note` or `gap`. `turn` is the owner's own words; what the harness or another agent wrote as a user message is a `note`, labelled `Notice`, `Agent message`, `Task from the parent agent` or `Context`. `children` counts direct children; `errors` and `open` count failures and unanswered questions including descendants. The three flags `question`, `edit` and `error` are jump markers. `branch` names the predecessor at a fork. Results and workers belong to their initiating call even if another tool completed first. A Claude worker appears under its call while it still runs, from the `toolUseId` in its `agent-ID.meta.json`. A worker's `observed` opens its own `/observed/{id}/tree`; otherwise keep the current ID and set `agent` to the worker's opaque `agent` value on **every** query for that worker.
- `kind` is `turn`, `message`, `thought`, `tool`, `result`, `agent`, `error`, `note` or `gap`.
  A `turn` is what the owner typed, and a `thought` is thinking whose words are saved; thinking without words has no row.
  `label` of a call is the plain name of its tool, without that of its MCP server.
- `note` says which `note` row it is: `compaction`, `interruption`, `notice`, `agent`, `task`, `context`, `owner` or `command`.
  A compaction is one row, "Compacted", with `tokens` as `[before,after]`, each null where it is not known.
  An interruption is one row, "Interrupted".
- `summary` is one line that says what the row is.
  For a call that is its stated purpose (`description`, omp's `i`), else the path, pattern, address or other main field; for a notice its `<summary>`; for a message between agents the sender and the first line.
  A command stands there without its shell wrapper and a leading `cd DIR &&`, and paths below the session's directory are relative to it.
  `size` is the number of characters of the entry, for a call with those of its results.
  `files` are the paths of a `read` or an `edit`, at most 16, and are absent for a shell command; `lines` is `[added,removed]` of an edit, where known.
  `text` is present where the owner or the agent says more than fits in `summary`: up to 700 bytes with their lines.
  `at` is when it was written and `took` how long a call or worker took, both in milliseconds.
- `did` on a `turn` says what came of the prompt: `{calls,runs,reads,edits,searches,webs,messages,helpers,others,files,failed,ended?,answer?}`.
  It counts everything below the prompt, but not what its workers did; `files` are the different files that were changed, and `failed` the failed calls and the errors.
  `ended` is when the agent stopped, in milliseconds, and is absent while it works.
  `answer` is `{id,text}`, the last thing the agent said with no call after it, up to 300 bytes.
  A prompt that was left by going back keeps its counts.
- `state` of a call is `done`, `failed` or `stopped`, and absent until its result.
  `stopped` means that an interruption cut the call or that the owner refused it: this is no error and counts in neither `errors` nor `failed`.
  A worker is `done` by its metadata, its workflow's journal or omp's stop reason, else `running` while its file was written in the last hour; it is absent when neither is known, as nothing records that a worker was killed.
  A message can set a worker that was `done` to `running` again.
  A worker's `summary` is its description, else that of the call when it started no other, else the start of its task (for omp after its ID), else its ID; `label` is its type and `doing` is as above.
- `?since=REV` returns new rows, updated ancestor summaries, and in `ancestors` the workers that changed, empty if unchanged. On `reset:true` the response is a fresh end page instead; discard stale IDs and cached bodies. A replacement, index eviction or gap larger than one page can require this. Percent-encode all parameter values.
- `body:true` means that `summary` is not the whole text; for a call the whole is its command, or its input as `name: value` lines. `?body=42&revision=REV` returns `{text,next}` with at most 16 KiB of text. Repeat with `&offset=NEXT` (a UTF-8 byte position) until `next` is null. A stale body revision gives 409; request a fresh page. Invalid query combinations give 400.
- `?entry=42&revision=REV` returns every word of an entry in fields, without what the harness wrapped around them; a stale revision is 409.
  Of a call with several results no more is joined once their output is over 16 MiB; it then ends with a line `…`, and `?raw=` has the rest.
  A `turn`, `message`, `thought`, `note` or `error` is `{text}`.
  A call is `{does,tool,purpose?,output?}` and what its kind has; the ID of its result gives the same, and that of a worker gives the call that started it.
  `run` has `command` and `directory?`; `read` has `path`, `from?` and `to?`; `search` has `query` and `path?`; `web` has `url` or `query`; `message` has `recipient` and `text`.
  `edit` has `changes`, a list of `{path,how,was?,diff}`, where `how` is `new`, `changed`, `deleted` or `moved`, and each line of `diff` begins with `+`, `-` or a blank; a line ` …` stands for lines that are left out.
  `helper` has `task`, `type?` and `workers`, the rows of the workers it started.
  Everything else that a call was given is in `args`, a list of `[name,value]`, but for what is empty.
  `output` is `{text,exit?,seconds?}`, and is absent without a result or when the result has only words for the agent.
  A text ends at 64 KiB with `next` beside it, which in `args` is the third value.
  `&field=NAME&offset=NEXT` goes on with it as `{text,next}`, where NAME is `text`, `command`, `task`, `query`, `output`, `changes.N` or `args.N`, with N counted from 0.
- `?raw=42&revision=REV` returns the stored JSON behind a row in the same `{text,next}`, with the same bound, paging and 409 as `body`.
  The text is JSONL, byte for byte as in the transcript: the record's line, and for a call the lines of its results after it.
  What the harness encrypted is in it as it is stored.
  A worker gives the lines of the call that started it.
  Rows that share a record give the same line; a gap, a skipped record and the observed tail give an empty text.
  A line can hold metadata that no row shows.
- `?context=42&revision=REV` says what the model had in front of it at an entry: `{revision,before,last,total,nodes,next,tokens?,attached,compacted?,unknown?,draft?,fork}`.
  At one of the owner's own messages that is what was there before it, `before` is true, and `draft` is its text as typed: `{text,cut,files}`, at most 64 KiB, with the number of files or pictures that it leaves out.
  At any other entry it is everything up to the end of its round, with the results of all calls made at once.
  `last` is the last entry that counts, null before the first message.
  `nodes` holds the entries that count, oldest first, `limit` at a time: only its branch, and after a compaction only the summary and what that kept.
  `total` is their number, and `next` goes into `&after=` for the next page.
  `tokens` is `{input,output,node}` as the last model response there recorded them, `input` with everything read from or written to the cache.
  It is absent when no response since the compaction has them; nothing is estimated.
  `attached` is `{total,items}` with at most 64 `{kind,path}`, newest first, where `kind` is `instructions`, `skill` or `file`: what Claude Code records as attached, not the files that a tool read, nor the system prompt and the tools.
  `compacted` is `{node,at?,entries?,trigger?,tokensBefore?,tokensAfter?}`: the last compaction before that point and how many entries it took away, not counting those that an earlier one took.
  `unknown` says why nothing is known of an entry, with everything else empty, except `tokens` for Codex: a call of its round has no result yet or, on two paths, two, it was added to a running turn, a record that counts is missing or not readable in the transcript, a compaction kept only a part of a response, or the history is not on this host.
  `fork` is `{possible,reason?,cwd?}`, with the directory that a fork from there runs in.
- `step` says which rows belong to one round of the agent's loop: what the agent said and the calls it made in one model response.
  Each `message`, `tool` or `error` row of the agent has it, and its value is the ID of the first such row of that response, so a row with `step == id` begins a step.
  Results and workers have none; they belong to the step of their call (`parent`).
  A step has no text when the agent only made calls.
- `does` is what a call does: `read`, `search`, `edit`, `run`, `web`, `message`, `helper` or `other`.
  Use it to sum up a finished step, so that every client counts alike.
  A shell command counts as `read` or `search` only when it certainly does nothing else; every other command is `run`.
  It comes from the response's `message.id` in Claude Code, which stores one response as several records, is one record in omp, and is told from the order in Codex.
- Only newline-terminated records count. A record over 16 MiB or malformed JSON is a visible gap. Only message records, prompts queued during a turn and compactions are shown; Claude Code's log of its API requests in the same file is not. History is indexed incrementally; replacing or shortening the file starts a new index. A branch is evidence from the stored predecessor links, not a claim about a harness's in-memory active leaf.

**Forking a reported session at a point: what each harness can do.**
Tried in December 2026 with throwaway sessions; the original's file was compared by hash before and after.
A fork copies the conversation up to an entry into a new session; no harness puts files back.

- *Claude Code* (2.1.348, through `claude-agent-acp` 0.118.0, which the hub already runs): yes, and without a model call.
  ACP `session/fork {sessionId,cursorId,cwd,mcpServers}` with `cursorId:"after:<record uuid>"` starts a live session that knows exactly the records up to that one, and leaves the original byte for byte as it was.
  So the hub needs no second program: the fork is an ordinary hub session from its first moment, with the same prompts, permissions and revive.
  `claude --resume-session-at` does the same on the command line, but then the hub would have to load the result.
  A cursor must be a user or assistant record on the conversation's current branch; a compaction's own record, an attachment and an entry on an abandoned branch are refused.
  An entry from before a compaction works, and gives back the whole context of that time.
  A cut between a call and its result is accepted and leaves a call without an answer, so the hub's caller must cut after the last result of the round.
  The fork takes the permission mode that the original last recorded, `bypassPermissions` too, and the model of the settings, not the original's; both can be set before the first prompt.
  Remote Control connects by itself where the settings ask for it.
- *omp* (19.6.1): not through the hub as it is.
  Its ACP `session/fork` copies the whole session and takes no entry.
  Its RPC mode has `fork {entryId}`, but the process must first open the session (`switch_session`), and that appends a `session_activation` record to the original, which must not change.
  It would take a copy of the file, a second program in the hub and a load of the result.
- *Codex* (`codex-acp` 2.16.0): its `session/fork` cuts at the end of a turn only (read in its source, not tried).
  So an entry of Workbench's tree names no place where it could cut, except at the end of a turn.
- *A helper's transcript*: a subagent has no session of its own, so nothing can resume or fork it.
  What can be forked is the session that started it, at the call that did; `trail` and `parent` lead there.

**Forking a reported session.**
`POST /v1/observed/{id}/fork` (scope `control`), and the page's `POST /api/observed/{id}/fork` with the same body and answers, starts a new hub session from an entry and sends its first prompt.

- The body is `{node,revision,text,key,worktree?}` and nothing else.
  `node` is the entry's `key`, not its position, and `revision` that of the page or context it was read from.
  `text` is 1 to 65,536 bytes and not blank; `key` is 1 to 128 bytes and names the request.
  `worktree` is as in `POST /v1/sessions`; the page offers its `branch`.
- 409 when the history is no longer the one that `revision` counts in, or the entry is not in it: read again.
  More entries at the end change nothing about an earlier one, so they are no reason to refuse, unless they belong to the round that the fork would end with.
  409 "cannot be forked: …" gives the `reason` of `?context=`: a subagent, another harness, an entry whose history is on a branch that the session has left, a call without its result, a history that is not on this host.
- The fork keeps what `?context=` shows: at the owner's message everything before it, else everything to the end of the round.
  Before the first message there is nothing to keep, and the session starts empty.
- It runs the hub's agent `claude` in the directory where the original started, or in the new worktree.
  It never takes over how the original ran: the hub sets the mode `default`, in which Claude Code asks before it acts, and holds the first prompt until the session reports that mode and no change of it is under way (`firstPromptMode`).
  A new session that fails there is removed, with 502 and the reason; one with a new worktree is only stopped, so that `DELETE /v1/sessions/{sid}/worktree` still knows it.
  It gets the model that spoke last at that point, found among the agent's choices by value or by name (`claude-haiku-4-5` is "Haiku 4.5"); if that fails, `configErrors` says so and the settings' model answers.
  Only when the agent has not answered that change by then, after 30 s, or answers success without a valid list, does the fork fail, with 409 and the reason: its first prompt could meet a mode that is not known.
  Remote Control and everything else come from Claude Code's own settings.
- No file is put back, and the page says so before the prompt is sent.
- The answer is 201 with `{sid,observed,session,configErrors}`: the hub session, the ID of its record here and its `Summary`.
  The same `node` and `key` are the same fork: the answer is 200, and the prompt is not sent again.
  Another `text` under them is 409.
  A fork is made to its end, or taken away again, also when whoever asked has gone, and one is made at a time.
  So after a 503, a 504 or no answer, send the same again.
  After a restart of wb-web that is 409, as for every old `revision`, and so it is when the original has left that branch since; the fork, if it was made, is in the list.
- The new record has `forkedFrom: {observed,node,summary}`, the original's ID with the entry's key and line, kept with the record.
  It is not a `parent`: the fork does not end with the original.
  The Agents view shows it below the original while that is live, and its details lead back to the entry.
- A hub without `acpFork`, `acpConfig` or prompt receipts is 400: restart it on this version.

#### 3.8.4 `GET /v1/stream`

Server-sent events, each `event: <name>` with one line of JSON as `data`:

| Event | Data | When |
|---|---|---|
| `hub` | `{status}` | first, and on every change. A client drops the hub sessions it holds when one arrives |
| `session` | `Summary+state` | one per session after every `hub` whose status is `up`, then on every change |
| `gone` | `{sid, epoch}` | the hub forgot a session |
| `observed` | `ObservedSession` | one per record after the sessions, then on every change, at most one per record per `OBS_PUSH_EVERY` |
| `observed_gone` | `{id, key}` | a record was dropped that a stream or a listing had shown |
| `ready` | `{}` | once, after the snapshot |

A comment line goes out every 15 s.
A client that falls so far behind that events were lost is disconnected and takes a new snapshot when it reconnects.
On an `up` notification, the stream takes the current hub status and snapshot and starts a new subscription at the same point, dropping any queued hub deltas that the snapshot supersedes.
An observed-session change that lands between the subscription and the initial snapshot may be sent twice.
The stream ends when wb-web shuts down.

#### 3.8.5 Remote hosts (hub)

`hub.json` takes an optional `hosts` object:

```json
"hosts": {
  "laptop": {
    "argv": ["/run/current-system/sw/bin/ssh", "-T", "-oBatchMode=yes", "alice@198.51.100.7", "workbench-agent"],
    "agents": {"claude": {"label": "Claude"}, "pi": {"label": "pi"}}
  }
}
```

- **A host** is a name, the command that reaches its launcher, and the agents the launcher knows. The hub knows nothing of ssh: `argv` is any command whose standard input and output are an agent's.
- **Starting agent `A` of host `H`** for session `S` in directory `C`: the hub runs `hosts.H.argv` followed by three more arguments, `A`, the lowercase hex of `C`'s bytes, and `S`. All three match `^[A-Za-z0-9_-]+$`, so no shell between the hub and the launcher can read them as anything else. The process runs in the hub's `$HOME`, with the environment of §3.7.3 steps 1 to 3 (`agents.<name>.env` is for local agents).
- **The launcher** is the remote host's own: it maps `A` to a command, changes to `C`, sets `WB_SESSION=S` and runs it, and exits non-zero with one line on stderr when it cannot. It is not in this repository's binaries; a host is free in how it provides one.
- **`SpawnAcp`** gains `host?`. Absent, or the hub's own `host`, means local, as before. Otherwise: an unknown host is `bad_request` "no host H"; an agent not in that host's table is `unknown_agent`; `cwd` must be an absolute path without NUL of at most 4096 bytes, and is not looked up on the hub's host.
- **The session** remembers its host (`acp/<sid>.json`, absent meaning local), so a revive goes the same way, and its `Summary.host` is that host's name.
- **`hello`** gains `hosts: [{name, agents:[{name,label}]}]`, empty from a hub without `hosts`.
- **Ending** is as for a local agent: the signals go to the local process group of the command. The launcher's side ends when its standard input closes.
- **Validation** refuses to start the hub when a host name does not match `[A-Za-z0-9][A-Za-z0-9._-]*` or equals `host`; `argv` is empty, `argv[0]` is not absolute or an argument holds NUL; or an agent name does not match `^[a-z0-9-]{1,32}$`.
- ACP gives the hub no file or terminal duties (`clientCapabilities` has none, §3.4.5), so an agent on another host reads, writes and runs there.

---

## 4. Hub (`crates/wb-hub`)

**Module tree.** `main`, `config`, `env`, `procfs`, `store`, `outq`, `conn`, `registry`, `shutdown`; `pty/{mod,spawn,io,vt,out}`; `acp/{mod,rpc,lines,agent,journal,facts,replay}`.
- `pty/out.rs` holds `OutStream`, the UTF-8 and escape-tail holdback, and `Ring`, the `PTY_RING` byte ring with `stream`/`out` offsets.

`wb-fake-acp` is the `[[bin]]` `crates/wb-hub/src/bin/wb-fake-acp.rs`.

**Size budget:** about 4,300 lines including unit tests. An ACP actor above 1,000 lines is a review flag.

| # | Design point | Where |
|---|---|---|
| H-1 | A request without `spawn` never starts a process. A dead PTY respawns only on `pty.open` with `spawn`. | `registry.rs`, `pty/mod.rs`, `acp/mod.rs` |
| H-2 | `createdAt` is persisted per session and serves as `epoch`. `stale` on a mismatched `acp.permission`/`acp.elicitation`. `acp.open{epoch}` mismatch means reset. `gone{sid, epoch}` goes to watchers **and** attached connections, which are then detached. | `registry.rs`, `acp/mod.rs`, `pty/mod.rs` |
| H-3 | `kill{forget:true}` replies `ok` only after the exit, the file deletion and the registry removal, so an immediate re-open with `spawn` creates a fresh incarnation. `forget:false` replies at the start. | `pty/mod.rs`, `acp/mod.rs`, `registry.rs` |
| H-4 | Byte ring plus `stream`/`out` offsets, `resume` on `pty.open`. A resumed attach sends the ring tail instead of a snapshot. | `pty/out.rs`, `pty/mod.rs` |
| H-5 | VT shrink rule (§3.4.3) applied before `set_size`. | `pty/vt.rs` |
| H-6 | Escape-tail holdback ≤ 4 KiB. The next read releases it; after 20 ms idle it is released as is, while an incomplete UTF-8 character waits for the next read. Parser, ring and fan-out see identical chunks. | `pty/out.rs` |
| H-7 | The nudge restores the *currently desired* size, and a `pty.resize` during the nudge cancels the restore. Attach size is applied only for a sole viewer. | `pty/mod.rs` |
| H-8 | Replay is pinned ∪ kept in **one ascending-seq stream** (§3.4.4). | `acp/replay.rs` |
| H-9 | Journal is fail-closed: write first (one `pwrite` at the tracked end), then fold. On a short write: ftruncate, `fault{journal_write}`, teardown, `faulted`, and a recovery probe. | `acp/journal.rs`, `acp/mod.rs`, `acp/facts.rs` |
| H-10 | Per-session load under `catch_unwind` plus error handling. Failed loads publish a dead `fault{load_failed}` Summary. ACP recovery I/O errors leave files in place for the next start; invalid contents are quarantined. A quarantined PTY also carries a `hub_restart` exit, so its card attaches as a corpse and a respawn clears the fault. A supervisor reload uses the same path, never on the main task. | `registry.rs`, `main.rs` |
| H-11 | After agent exit, TERM and the delayed KILL target the group while its unreaped leader still pins the number. `setsid` descendants survive. `seenSeq = headSeq` after finalising a user kill only. | `acp/agent.rs`, `acp/mod.rs`, `escalation.rs` |
| H-12 | `revivable` is false after `setup_error{revive_failed}` until the next `session`. | `acp/facts.rs` |
| H-13 | Every `std::sync::Mutex` uses `lock().unwrap_or_else(PoisonError::into_inner)`, with panic-free critical sections. A session-actor panic is reloaded and attached connections get `err{internal,"session reloaded"}`. | all |
| H-14 | `hello.build = option_env!("WB_HUB_BUILD")`, set by nix to the hub fileset hash. | `conn.rs` |
| H-15 | The `mode` event, `permission_resolved.by:"agent"` and `update.sessionId` (only when it differs) are journaled. | `acp/mod.rs`, `wb-proto` |
| H-16 | Test fixtures take the shell from `$BASH`. | `tests/common/mod.rs` |
| H-17 | ACP conformance is a round trip: build → deserialize into the `=1.11.0` schema type → serialize → compare. Only schema defaults may differ: a key whose value is `null`, `false`, an empty array, or a non-empty object made only of those may be missing from the result. An empty object is **not** a default, because `{}` means "supported" in ACP capabilities. It also asserts that `clientCapabilities.elicitation.{form,url}` is present. | `acp/rpc.rs` tests |
| H-18 | `config.rs` parses the full §3.7.2 from M0 on, including `agents`, which is unused before M3, so that the module's config never changes shape. | `config.rs` |
| H-19 | Exec failure. ACP: `setup_error{spawn_failed}` with no `spawn` or `exit` line; the session stays dead, and `acp.open` still replies `ok` while a failed `acp.revive` replies `spawn_failed`. PTY: a corpse with `exit{reason:"spawn_failed"}`, persisted and published before the `spawn_failed` reply, for a fresh sid as well; the next `pty.open` with `spawn` retries. | `acp/agent.rs`, `pty/spawn.rs`, `pty/mod.rs` |

**Hub test inventory** (cargo, real binary where noted).
- **Unit tests** per module, including:
  - `out.rs`: holdback across reads, ring wrap, offsets of U+FFFD;
  - `vt.rs`: shrink keeps the newest rows in scrollback; the snapshot of a held escape tail never splits a sequence;
  - `facts.rs`: `revive_failed` makes revivable false; a fault folds;
  - `replay.rs`: ascending order with a pinned event below the truncation point.
- **`tests/pty.rs`:**
  - spawn/echo/exit;
  - no spawn without `spawn` (unknown → `not_found`, dead → corpse attach, nothing runs);
  - resume from the ring; a resume after `stream` changed gets a snapshot;
  - kill-forget `ok` after deletion, then an immediate spawn gets a new `createdAt`;
  - `gone` reaches a second attached connection;
  - resize while two viewers are attached;
  - nudge cancel;
  - `hub_restart` exit on reload;
  - quarantine of a corrupt `pty/x.json` while a healthy session loads;
  - peer-cred reject via `unshare -U` (skipped when unavailable);
  - env scrub canaries;
  - spawn with `shell:"sh"` (a test entry): `echo $0` shows it; an unknown name gives `bad_request`; `SHELL` in the child equals the resolved path; a respawn keeps the shell.
- **`tests/acp.rs`** (against `wb-fake-acp`):
  - every scenario of §9.2, including replay ordering with a pending request at seq 120 of 200;
  - `stale` epoch;
  - kill-forget `ok` after about 6 s on the `kill-stubborn` scenario, then an immediate spawn;
  - group kill after `crash-leave-child`;
  - `setsid` survivor;
  - `revive_failed` makes the session not revivable;
  - journal fault injection: `WB_HUB_TEST_FAIL_WRITE_AT=N`, a `cfg(debug_assertions)`-only hook, gives `faulted`, a successful probe clears it, and no seq is reused.
    The hook affects only the first journal the process opens, writes half a line at seq N and fires once.
    The `debug-tests` check exercises this hook; the release `package` check does not.
  - quarantine of a garbage `.jsonl`: the garbage must include a complete line, because a torn tail is truncated rather than quarantined.

---

## 5. Web front (`crates/wb-web`, `crates/wb-cli`)

**Module tree.** `main`, `config`, `auth`, `static_files`, `http`, `util`, `routes`, `hub`, `info`, `git_metadata` (bounded local repository derivation and cwd cache), `relay_pty`, `relay_acp`, `rpc`, `board`, `fsapi`, `host`, `artifacts`, `sample`, `notes/`, and for the mesh (§3.8) `api/` (the gate, `sessions`, `observed`, `stream`), `observed/` (the registry) and `number` (permanent session numbers).
- `routes.rs` is the one place that merges each module's `pub fn routes() -> Router<AppState>`;
- `info.rs` holds `/api/info`, `/api/sessions`, `/api/status` and capture;
- there is no tmux module.

| # | Design point | Where |
|---|---|---|
| W-1 | `routes.rs` merges each module's `routes()`. M0 creates stubs for every module, so parallel work packages never edit a shared router file. `AppState.feed: broadcast::Sender<FeedMsg>` (Hub, Session, Gone, Board) is the only cross-module channel. | `routes.rs`, `main.rs` |
| W-2 | `/pty`: the `spawn` flag gates `cmd`/`env`/`cwd`/`parent`. Only the JSON value `true` spawns; absent means false from M1 on, and in M0 absent means true. `resume` is passed through, `out` offsets are relayed, and `gone{epoch}` → close 1000. | `relay_pty.rs` |
| W-3 | `/acp`: spawn fields only when both `agent` and `cwd` are non-empty. `epoch` is passed through. `info.session` is omitted when unchanged per socket. Close codes: 1000 after a kill-forget `ok`, a failed open and `gone`; 1008 for a bad first message or id; 1011 for a lost hub connection and "session reloaded"; 1012 on wb-web shutdown; 1001 for a dead keepalive. The full rules are in §3.5.2. | `relay_acp.rs` |
| W-4 | Leader = max `lastActive` from `active{ago}`; clients that never sent `active` rank last; ties go to the newest connection (§3.3). | `rpc.rs` |
| W-5 | `PUT /api/board` broadcasts `board{etag}`. The proxy site never compresses responses, and T-S23 asserts that the ETag round-trips through Caddy unchanged. | `board.rs`, `rpc.rs` |
| W-6 | `/api/mv` destination denylist: in, on or above `~/.ssh`, `~/.config/systemd` or `~/.local/share/systemd`, as written and symlink-resolved, checked on the normalised path and again on the real path of an `O_PATH` descriptor of the parent, with the rename made relative to that descriptor. `EROFS`/`EXDEV` → 400. This complements the unit's `ReadOnlyPaths` (§7). With `editSocket` set the move is edwind's `rename-file`, which checks the same list on both ends (edwind R16.14). | `fsapi.rs` |
| W-7 | `/api/info` adds `home`, `agents`, `shells`, `defaultShell` and `hub{status, version, build, proto, startedAt, stale}`; `tmux` is always false. While the hub is down, `agents` and `shells` are `[]` and `defaultShell` is `null`. | `info.rs` |
| W-8 | There is no tmux code and no `tmuxSocket` option. The tmux endpoints return 404. | – |
| W-9 | Per-route WebSocket caps: `/pty` 2 MiB, `/acp` 9 MiB, `/rpc` 32 MiB; close 1009. Re-encoding can make an `/acp` request longer than the browser's message, so the web measures the hub line and refuses one longer than `MAX_LINE` + 1 with `error{"message too large", bad_request}`; the socket stays and the hub connection is never ended by a browser message. | `relay_*.rs`, `rpc.rs` |
| W-11 | Fixtures take the shell from `$BASH`; the harness falls back to `/run/current-system/sw/bin/bash` if that exists, then to `PATH`. The harness env names are `WB_HARNESS` and `WB_PLAYWRIGHT`. | tests |
| W-12 | Without `editSocket` the notes routes are 503, as while edwind is down, with `notesExists:false` (the empty-shape stubs went 2026-11-11). | `notes/mod.rs` |
| W-13 | `/rpc` sends `hub{…}` with `webBuild`, `board{etag}` and `sessions` on connect, then `session`, `gone{sid, epoch}`, `hub{…}` and `board{etag}`. With `api`, connect ends with `observed{sessions}`, and `observed_put` and `observed_gone` follow (§3.5.3). | `rpc.rs`, `hub.rs` |
| W-14 | `wb` omits the host and tmux board tools (§3.7.4) and refuses `create_node kind=agent`. | `wb-cli` |
| W-15 | Shutdown: axum stops tracking a connection once it is upgraded, so each WebSocket holds a guard (`App::socket()`) and `run()` waits for the count to reach 0 inside a 5 s grace. That is what lets the 1012 close frames go out. | `main.rs` |

**Web test inventory.**
- **Unit tests** per module, including:
  - the leader table with `ago`;
  - ETag strings;
  - the `mv` denylist: a symlinked parent into `~/.ssh` is refused;
  - spawn-flag mapping for `/pty` and `/acp`;
  - `info.session` omission.
- **Integration (fake hub):**
  - `board{etag}` broadcast to two `/rpc` clients;
  - close 1000 after a kill-forget `ok`;
  - 1009 per route;
  - a reconnect without `spawn` produces no `SpawnPty`;
  - `shell` passes through on an explicit spawn only, and `/api/info.shells` comes from the hub.
- **Black box:** `tests/test_daemon.py` and `tests/test_security.py` (§9.3).

---

## 6. Frontend (`web/`)

The board is served by wb-web. An empty store or Reset Board opens the seed board; a server without an edit socket displays pages read-only. The camera, the perspective, focus tabs, recent places and the scratch overlay remain per-device state.

The view switcher lists peer presentations of the same data, including each stored HTML artifact by name.
Switching presentations does not copy the target to the canvas.
The covered canvas stays mounted but cannot receive keyboard or pointer input. Switching views moves focus into the visible destination without taking focus away from a control the target itself opens. A delayed jump cannot take focus back after the user switches views or chooses a new target.
The selected view and view-specific preferences are local to the device; a board update from another window does not switch views.
A page's browser Edwin runtime provides `wb-open-view`, for example `(wb-open-view "tasks" '((kind . "brain") (id . "…")))` or `(wb-open-view "graph")`.
Use `eval-in-frame` for frame-local Scheme; this procedure does not choose a browser for a daemon command.
`(wb-views)` returns an association list of registered view IDs and titles, including artifacts; `(cdr (assoc "graph" (wb-views)))` returns `"Graph"`.
Both names are available before the Workbench runtime evaluates user init; guard shared init code with `bound?` because the standalone Edwin console and daemon do not define them.
`(wb-show-mail-html HTML INFO)` shows one HTML mail part, at most 2,097,152 code units, in a transient Editor layout tab with its links listed beside it; INFO is an alist of `subject`, `from`, `date` and `message-id` strings.
It is also frame-local; see [Artifact security](ARTIFACT-SECURITY.md#mail-frames).
Without the focus in an Edwin frame, or with a dialog open, the mail is offered in a notice instead (F-A65).
`M-x wb-open-view` completes those IDs, including on surfaces without a text frame.
Malformed target alists signal `user-error`: only strings, finite numbers, booleans, lists and alists cross, with at most 16 nested levels, 512 list entries and 16,384 UTF-16 code units of text.
Opening an artifact from Scheme does not grant capabilities or answer a pending prompt.
Targets are data descriptors, not Scheme forms to evaluate: an editor file uses `path`, a page or buffer uses `id`, and a hub session uses `sid` with optional source and incarnation (`epoch`).
Tasks accepts a full Brain task ID, an agenda arrangement and date range, or selected text with a file/page source position; the exact targets are specified in [F-A54](amendments/F-A54.md).
An exact task lookup must succeed under the serving Workbench Brain identity before the originating view is left.
Opening the active view delivers the new target to its existing mount; an unknown destination or unsupported target reports an error.
Editor layout (`editor-layout`) opens a file from its Files sidebar in an Edwin frame, without creating a canvas card.
File links use the originating text view when it displays files and otherwise open in Editor layout; adding a file to the canvas is a separate action.
Sidebar visibility and width belong to this board on this device, not to the shared board file.
Editor layout tabs hold either an Edwin frame or an artifact pane; choosing an already-open target selects its tab in the current group.
The device remembers tab order, selection and text positions, not buffer contents; open windows do not adopt one another's layout changes.
Inside a layout text frame, `C-x t 2` opens a scratch tab, `C-x t 0` closes the tab, and `C-x t o` and `C-x t O` select the next and previous tabs.
`C-c l s` toggles Files; these are Edwin bindings in `wb-editor-layout-map`, not browser shortcuts.
`C-c l 3` and `C-c l 2` show the current tab in a second group beside or below the first; `C-c l o` visits the next group and `C-c l 0` closes the current group.
Inside a frame, `C-x 2`, `C-x 3`, `C-x o` and `C-x 0` operate on Edwin windows, not layout groups.
Split size adjusts the active group's nearest divider; each group's point and viewport are independent even when its text is shared.
`C-c l p` toggles Sessions, a bottom panel for existing hub terminals and agent sessions; it never creates a shell or starts an agent.
The panel remembers its height and selected session incarnation on this device; when that session ends or is replaced, the tab becomes unavailable rather than following the reused name.
Hiding a viewer disconnects user input, not the process; a live terminal can still answer protocol queries, while hidden viewers cannot resize a terminal or mark output read.
Editor remains the page-oriented view for Today, page search, and linked and unlinked references; these are not tools in Editor layout.
A full-size artifact uses the same opaque sandbox and grants as its card.
See [Artifact security](ARTIFACT-SECURITY.md) for the bridge's authority, consent, navigation and storage rules and their known limits.
A permission decision covers one artifact id, content revision and capability; replacing the content requires a new decision.
An artifact request enables **Permissions** in the host toolbar without moving focus; the owner opens that control to allow or deny it, and dismissing the dialog denies the request.
The host card's permission control can later revoke a grant; denial covers calls and subscriptions in both presentations.
An artifact's document store accepts only bounded JSON objects: at most 64 KiB per document and 256 documents or 256 KiB for the store.
Rejected writes leave the previous document and the rest of the board savable.
When several artifacts share a name, `publish_artifact` requires the destination's `id`.
To request navigation, an artifact declares `open`, obtains `const open = await wb.use("open")`, and calls, for example, `await open("editor", {kind: "file", path})`; an undeclared capability returns `null`, and a denied call rejects.
An artifact declares its capabilities in its HTML: `<meta name="wb-capabilities" content="brain db">` is the exact set it may ask for, whichever way the owner publishes it (from a file, from HTML or the clipboard, from a page, with `publish_artifact`), and an unknown name stops the publication. Without the tag a new artifact gets `sample`, `artifact` and `db`, or the `capabilities` given to `publish_artifact`, and an existing one keeps what it had. A card torn out of a page always has `sample` and `db`.
`brain` reads the owner's Brain, and nothing in it writes. `const brain = await wb.use("brain")` is `null` when the artifact does not declare it or the server has no Brain; otherwise it has three methods, which answer as the `/api/brain` routes do (§3.5.5): `brain.agenda({from, days})` (a `YYYY-MM-DD` date and 1 to 366 days), `brain.journal({date, to})` (`to` optional) and `brain.due({limit})` (optional, 1 to 100). The host adds this device's time zone to the last two.
Only Graph can be shown directly by an artifact with an `open` grant.
Other destinations, including the artifact's own full-size presentation and other artifact views, require a **View request**. The target does not open or start running until the owner reviews and confirms it.
An authorized submission receives a receipt, not the result of looking up a target, whether a review is waiting, or what the owner decides.
A pending review expires and is cleared by replacing the requesting content or withdrawing its grant. After dismissal the same artifact must wait briefly before it can request another review.
The card's **Open as view** action and the `asView: true` option on `publish_artifact` select the same presentation as `(wb-open-view "artifact" '((kind . "artifact") (id . "…")))`.

When the browser loads a board or takes another device's changes, it drops retired cards, references to them and their edges. Surviving cards, ink, shapes and layouts remain on the board; the next edit saves the cleaned board. The store's Edwin migration guard still applies (§3.5.5).

**Fixes.**
1. the `acp` node kind;
2. expired login;
3. reconnect, backoff and hub restarts;
4. the leader tab;
5. no token;
6. srcdoc artifacts and self-hosted fonts.

### 6.1 Amendments

Each binding amendment has its own file in [docs/amendments/](amendments/).
The file is named by its amendment number.

- New UI checks are documented as described in §9.5.

### 6.2 Look and typography

The look is modelled on an Emacs setup: Modus tinted themes, a monospaced default face, a proportional face only for prose, and flat chrome.

1. **Palettes.** Light is **Modus Operandi Tinted** and dark is **Modus Vivendi Tinted** (Protesilaos Stavrou's modus-themes), using the exact named colours from the upstream source (`modus-operandi-tinted-theme.el` and `modus-vivendi-tinted-theme.el`; the light `bg-main` is `#fbf7f0`). Every existing CSS token is mapped semantically, following Modus's own semantic mappings, for example:
   - `--panel` = `bg-main`; `--bg` and `--panel-2` = `bg-dim`; `--fg` = `fg-main`; `--muted` = `fg-dim`; `--line` = `border`;
   - `--modeline-*` = `bg-mode-line-active` / `fg-mode-line-active` / `border-mode-line-active`;
   - `--active-line` = `bg-hl-line`; `--sel` = `bg-region`; `--link` = the colour of Modus `fg-link`; `--accent` = the `blue-warmer` family, used as the prompt and accent colour;
   - status colours (attention, card state, errors) use the Modus semantic colours (`err` red, `warning` yellow-warmer, `info`/running blue or cyan, `success` green) and their `bg-*-subtle` backgrounds for chips.

   The light/dark mechanism is `prefers-color-scheme` plus the `data-theme` override. There are no other themes.
2. **Terminals and editors.** The xterm.js theme uses `bg-main` and `fg-main`, `cursor`, `bg-region` for selection, and Modus's terminal colours for the 16 ANSI slots. Page text is drawn by Edwin frames (F-A39), whose faces come from Edwin's own light and dark palettes (`edwin/src/display.ts`), overridable with `set-face-color!`.
3. **Geometry.**
   - `--radius: 0` is used for every `border-radius`. Only real circles keep `50%`: status dots and round handles.
   - There are no soft drop shadows. Chrome uses 1px `border` lines. Floating layers (menus, popovers, dialogs, toasts) get a 1px `border` and at most a hard 1px offset, never a blur.
   - Layouts are not restructured.
4. **Typography.**
   - `--mono: "JetBrainsMono Nerd Font Mono", "JetBrains Mono", ui-monospace, monospace` is the default face for chrome (toolbar, status line, card titles, labels, buttons, menus), terminals and editors. The Nerd Font is there so that prompt and TUI glyphs render in terminal cards.
   - `--ui: "Noto Sans", system-ui, sans-serif` is used only for prose: rendered notes and markdown, agent message bodies, help text. `--hand` is an alias of `var(--ui)`.
   - The base size is 13px. Paddings and margins are reduced wherever they are already tokenised, so the result is dense.
   - Fonts are self-hosted. The nix build converts them to woff2 from nixpkgs (`nerd-fonts.jetbrains-mono`: Regular and Bold; `noto-fonts`: Noto Sans, a variable font with weights 100-900, in normal and italic) and writes them into the web output together with a generated `fonts.css` (N-3). No font binaries are committed to the repo. The service worker caches every file `fonts.css` names, and `index.html` preloads the Regular mono face.
5. **Tests.** N43-N47 (§9.5) check radius, background, xterm theme, fonts and shadows in both schemes.

### 6.3 Shell choice

Shells are always explicit (never taken from `$SHELL`). The user picks one from the allow-list configured in the hub (§3.7.2).
- The new-terminal action offers the available shells (`/api/info.shells`). The default is the last one picked on this device (`localStorage`, guarded by try/catch), falling back to `defaultShell`.
- The shell name (never a path) is stored on the board node and shown in the card header. A stored value that is not a valid shell name (`^[a-z0-9-]{1,32}$`) is ignored, as if the node named no shell.
- Respawn ("press Enter") reuses the node's shell. If that shell is no longer available, the card says so and offers the default.
- `wb` commands that type text into a shell (`cd`, `run_in_shell`) are unchanged.

### 6.4 Keys

Decided by the user on 2026-10-14 from the exploration page "Keyboard navigation and keybinding conflicts" (https://claude.ai/artifact/E2GwAfkNZrrM4pPE9nfWTX). The rule is the user's: one key may mean different things in different contexts, never two things in one context, and everything is reachable from the keyboard.

**Layers.** A key walks the active layers from the top and stops at the first one that answers:

| Layer | What it is | Keymap |
|---|---|---|
| leader | after the leader (Ctrl-Space by default; Ctrl-Alt-Space or F1) | `leader`, prefixes such as `leader-v` |
| transient | the palette, a dialog, hints, arrange mode | `palette`, `dialog`, `hints`, `arrange`; hints and arrange swallow every key they do not bind |
| interior | the card or field that has the keyboard: `term`, `page`, `text`, `control` (a focused button), `frame` (web card, artifact), `edwin` (an Edwin frame, `.edwin-frame`, in frames mode: F-A24) | none: an interior declares the keys it needs, and those end the walk there |
| view | the visible peer view | Named Edwin maps, including `wb-canvas-map`, `wb-ranger-map`, `wb-tasks-map`, `wb-review-map`, `wb-graph-map`, `wb-agents-map` and `wb-editor-layout-map` |
| place | board, focus tab | `board`, `tab` (empty) |
| global | everywhere | `global` |

**Rules.** The `web-keys` flake check exercises the dispatched bindings in the browser against the shipped runtime.
- **K1.** A keymap binds a key once. Behaviour that depends on state is one command that branches (`esc` steps out of the tool, the selection, the scratch overlay, the focus tab, the tag filter, in that order).
- **K2.** A key an interior needs never reaches an outer layer, and a key a shell, page or text field gives up is bound in `global` (else the card lost it for nothing).
- **K3.** Leader Esc is bound to `leave`: one way out of every card. It extends the edwind spec's R9.7 ("Leader then Esc … leaves the card") from Edwin frames to every card.
- No keymap binds a leader choice, and none binds a key the browser keeps (C-w C-t C-n C-S-w C-S-t C-S-n C-TAB C-S-TAB C-<prior> C-<next> C-q and the s- forms).
- Every command binding resolves to an Edwin command; changing a binding changes dispatch and help without a synchronization step.

A fourth rule is a convention, not checked: **K4**, reuse a key across layers when the meanings rhyme (h j k l select a neighbour on the canvas and in the graph, move in arrange mode; `.` is "actions of this" on a card and a graph node).

**Notation.** Edwin uses `C-`, `M-` and `C-S-p` for a shifted Ctrl letter; `RET TAB SPC ESC DEL <left> <f1>`.
A shifted digit with a modifier is its symbol (`M-%` is Alt-Shift-5); `M-B` is Alt-Shift-B.
The host represents Cmd/Super as named Edwin events such as `<super-k>` so that these bindings are distinct from an unmodified letter.

**Where keys live.** Views register commands and default bindings through `ViewContext.commands` before user init; outside text frames a DOM focus adapter consults the live Edwin maps.
Leader `V` exposes view destinations and leader `:` followed by the command name without `wb-`, then Return, reaches named host actions without a shorter mnemonic.
The leader menu, palette shortcuts and view switcher read Edwin's bindings, not a second list.
See [the surface inventory](key-system.md) for focus ownership and host exceptions.

**Tasks (Alt-6).** `j` / `k` or Down / Up select, and Enter opens the selected task.
`a` switches between Columns and Agenda, `o` shows open tasks by state, Left and Right move by agenda day, and `r` refreshes the view.
`t` / `T` cycle forward / back through the four columns, and `e` edits the full keyword, title, body, priority, scheduled date, deadline and tag changes.
`n` focuses one-line capture; `N` opens capture fields; `/` filters by brain's search expression, tag and state.
Capture parses only an explicit ` -- ` suffix made up of `#tag`, `due:YYYY-MM-DD` and `scheduled:YYYY-MM-DD`; a malformed suffix opens the fields without writing.
Escape closes task dialogs or leaves quick capture.

Agents is reached by Alt-8 or the palette's Agents view command. Its list keys apply only while the keyboard is outside a composer, terminal or Edwin frame: Enter focuses the selected live control, the composer for ACP. Shift-Tab from the composer (past any request controls) can reach the transcript frame in the browser's tab order. Escape from the composer returns to the list; leader then Escape leaves the transcript frame for the list, while plain `j`/`k`, Enter and Escape inside the frame belong to Edwin. When Edwin is ready, the composer button or `C-c C-e` in either the composer or transcript frame opens a local unsaved prompt buffer; `C-c C-c` sends and `C-c C-k` restores its current text unsent, without a page file or canvas card.
The Agents transcript projects semantic journal items as literal text: one heading per submitted turn, labelled message blocks, tool headings with their evidence underneath, compact plan/settings status, and request headings updated by sequence.
Replay yields between batches, streamed text patches its own item, and a reader parked away from the tail by motion, wheel or touch keeps its place and focus.
The transcript-local `C-c n`/`C-c p` jump between turns, `C-c ]`/`C-c [` between tools, `C-c TAB` toggles the section at point, `C-c a` toggles all folds, and `C-c f` resumes following the tail.
Phone actions invoke the same commands without a keyboard.
With owner-supplied Edwin folds, thoughts and tool details start collapsed; transcript-local `za`/Tab toggle at point, `zc` closes, `zo`/`zO` open, and `zM`/`zR` close or open all.
A tool jump opens its enclosing turn and lands on the tool header; fold-all and unfold-all apply to all items received so far, including those still queued for paint.
Fold choices survive appends, reset replay and reattaching to the same journal incarnation, but a different prompt at a reused sequence does not inherit a choice (F-A53).
A replay starting inside a thought resets that thought's fold because its first journal record is missing.
In the Agents list, `g` toggles grouping of root rows between repository (default) and task, keeping descendants with their parent and roots without a task in one last group in task mode (F-A51).
In task groups, each root row shows its repository, and a nested row shows its repository when it differs from its parent's.
Like the Details disclosure, grouping is local to this page and resets on reload.

A row shows the title, with a worker's type as a small detail, and while it works one line with what it does now.
Titles wrap.

On a reported row `T` or the Tree button opens the read-only session tree (§3.8.3).
The board link `#agent-tree=OBSERVED_ID&node=KEY` selects the node with that `key`, also after a restart, and the page says so when it is gone; omit `node` to start at the end, and include `&agent=WORKER` for an in-session worker without its own observation.
The page shows turns, the agent's steps in them and the calls of each step.
A finished step's calls are one line that sums them up by `does`, with the time taken; finished steps without words that follow one another share it.
The thinking before those calls is part of that line and shows when it is opened; thinking before a message, or before a single call, keeps its own row.
A failed call stays visible under that line.
The newest step, and a step with a helper, an open question or a call without a result, stays unfolded.
Folds, the selected row and the scroll position hang on `key` and survive new records; the newest step closes only for a reader who follows.
The page holds at most 2,000 records and loads more as the reader nears either end.
`j`/`k` move, `h`/`l` close or open and move to parent or child, Tab folds or opens a call's input and output, Enter also enters a helper, and `b` returns.
`J`, or the `{ }` button of the selected row, shows the stored records.
`g g` and `G` go to the ends; `]` or `[` followed by `q`, `e` or `d` jumps forward or back to an owner prompt, error or edit; `m` after either prefix finds the last message.
`/` or the search field finds entries in the whole session, also in closed folds.
Up and Down, or `C-k` and `C-j` as in the palette (the browser keeps `C-n`), show each hit in its place with only what hides it open; Enter stays there and Escape returns to the earlier place.
In the Agents list `/` finds an agent at any depth by number, name, type, task, project, host or state, those at work first; the palette finds them too.
A search that is a number, such as `12a` or `12 alpha`, gives that agent or none.
The number stands before the title in the list, in the finder and at the head of a session, and `#agent-tree=12a` opens that session.
At the end the page follows new activity; moving away stops that, and then new records are only counted until `f` or `G`.

---

## 7. Nix and deploy

The flake builds the workspace with `buildRustPackage` (`cargoLock.lockFile`), builds the JavaScript vendor bundle with `importNpmLock`, and ships a NixOS module with hub and web services.
The optional local agent identity adds a socket and a service template (§3.7.2).

The public entry point can be `/`, a mounted directory ending in `/`, or that directory's `index.html`.
For a prefix deployment, redirect the bare mount to its directory form and strip the prefix on the proxy before forwarding **all** requests, including WebSocket upgrades.
Keep `publicOrigin` an origin (scheme, host and optional port, no path), preserve the browser's Host and Origin, and set the proxy secret at the trusted proxy as at the root.
The proxy owns sign-in, session cookies and their path; it must authenticate the entire mount.
Mount paths separate app routing, not mutually untrusted applications: use distinct origins for different security principals.
An explicitly bound folder uses its own configured HTTP(S) base including its own prefix; it never becomes the source of board authority.

| # | Design point | File |
|---|---|---|
| N-1 | Slice: `MemoryMax=20G`, `CPUWeight=100`, `TasksMax=8192`, all `mkDefault` so a host overrides them with a plain value, and **no `MemoryHigh`**. The VM test sets `MemoryMax` to a plain `"400M"` (a plain value beats the module's default) and its specialisation uses `mkForce "500M"`; `mkForce` on both is rejected by the unit option type. It also sets `vm.panic_on_oom = 0`, because the test instrumentation's default of 2 would panic the VM at the cgroup OOM step. | `nix/module.nix`, `nix/vm.nix` |
| N-2 | Both units seal `~/.ssh`, `~/.config/systemd` and `~/.local/share/systemd` with `ReadOnlyPaths`, **without** the `-` prefix, so a unit whose sealed path is missing fails to start instead of running unsealed. The module's tmpfiles rules create the three directories (mode 0700) and make sure their writable parents `~/.config`, `~/.local` and `~/.local/share` exist (mode `-`, so an existing mode is kept). Both units also `BindPaths` each of those parents onto itself: a mount point cannot be renamed (EBUSY), so a card cannot move `~/.config` aside and create a fresh `~/.config/systemd`. This assumes the parents are real directories, not symlinks. Paths are derived from the user's home, never hard-coded. | `nix/module.nix` |
| N-3 | `web.nix` converts the fonts of §6.2 to woff2 at build time from nixpkgs (`nerd-fonts.jetbrains-mono` Regular and Bold; `noto-fonts` Noto Sans, variable, normal and italic) into the web output, with a generated `fonts.css`. No font binaries are committed. The MIME table covers `woff2`, `woff`, `ttf` and `otf`. | `nix/web.nix`, `web/fonts/fonts.css` |
| N-4 | `package.nix`: `outputs = ["out" "fake"]`, and `postInstall` moves `wb-fake-acp` to `$fake/bin`. The flake exposes `packages.fake-acp = workbench.fake`. `WB_HUB_BUILD` = the hash part of the store path of the hub's source fileset (`lib.fileset` over `crates/wb-hub`, `crates/wb-proto`, `vendor/vt100`, `Cargo.lock`), so a web-only change does not mark the hub stale. | `nix/package.nix`, `flake.nix` |
| N-5 | There is no `tests/fake_acp.py`: the VM, ui and conformance checks use `wb-fake-acp`; the agent key is `stub`. Scenarios = the hub scenarios and the prompt keywords of §9.2. | `nix/vm.nix`, `nix/checks.nix` |
| N-6 | `harness.py` prints one JSON line: `{web, caddy, caddySocket, caddyConfigDir, hubSocket, webSocket, caddyAdmin, stateDir, boardsDir, notesDir}`. `stateDir` is the hub's. `caddy` is the run's loopback `publicOrigin`, but the test Caddy listens **only** on `caddySocket`, a 0600 unix socket in the harness's 0700 temporary directory (`bind unix/caddy.sock\|0600`), because a TCP listener would hand the injected secret to every local user. The Caddyfiles use relative `admin unix/caddy-admin.sock` and `bind` paths, and Caddy runs with the temporary directory as its working directory. `tests/caddy/{live,expired,loginpage}.Caddyfile` are rendered with the run's addresses and swapped with `caddy reload --address unix/<caddyAdmin> --config <caddyConfigDir>/<mode>.Caddyfile --adapter caddyfile`. The `expired` and `loginpage` modes gate only `/api/*`, `/pty`, `/acp` and `/rpc`; `/oauth2/*` and the static files work in every mode. All three modes set `stream_close_delay 5m`. `WB_HARNESS_TCP=1` also forwards the reported `caddy` address to `caddySocket` for a browser in the same network namespace, and the harness refuses unless `/proc/net/dev` lists only `lo`. In test mode the harness reads the stdin lines `stop hub` and `start hub` (acknowledged on stderr), restarts wb-web only on SIGHUP, and stops everything on stdin EOF. Test mode registers the agents `stub`, `stuck` (`wb-fake-acp --scenario kill-stubborn`) and `reconnect` (`--scenario permission-reconnect`) and refuses to start without `wb-fake-acp`; `--dogfood` registers no agent. The harness resolves bash from `$BASH`, then `/run/current-system/sw/bin/bash` when it exists, then `PATH`, and also configures `sh` as a second shell for tests. | `tests/harness.py`, `tests/caddy/*` |
| N-7 | There is no `tmuxSocket` option. `XDG_RUNTIME_DIR` is not set. Agent paths are `/etc/workbench/agents/<name>/<exe>`, omp via `/etc/profiles/per-user/<user>/bin/omp acp`. Stable `LOCALE_ARCHIVE`/`TZDIR`. | `nix/module.nix` |
| N-8 | VM test additions:<br>- peer-cred chmods the socket to 0666 as well as the directory;<br>- T-S7 asserts `list` filtered by `kind=="pty"` is empty;<br>- the module-owned tmpfiles and `BindPaths` rules show in `mountinfo` of both units: the three sealed paths read-only, the three parents writable;<br>- `/api/mv` into `~/.ssh` gives 400;<br>- kill-forget then an immediate reopen spawns. | `nix/vm.nix` |
| N-9 | `lib.adapterCheck { pkgs, agents }` (a `runCommand` running `tests/adapter_probe.py` against a real `wb-hub` with the given agents, initialize-only and offline) is exported for downstream deployments and lives in `nix/adapter-check.nix`. `agents` has the shape of `services.workbench.agents`, `{label, package, exe, args ? [], env ? {}}`, except that `package` is required, because the build sandbox has no `/etc/profiles`. The probe's `hub.json` has bash from `$BASH` as its only shell, `passEnv = ["PATH"]` and `setEnv = {NO_BROWSER = "1"}`; the sandbox exports `HOME`, `USER=nixbld` and `LOGNAME=nixbld`, since `wb-hub` refuses to start without them. For each agent the probe passes when setup ends in `session`, or in `setup_error` with `auth_required` or `agent_error` (a logged-out agent offline); the initialize result has `protocolVersion == 1`; `loadSession` or `sessionCapabilities.resume` is advertised, and `revivable` holds when setup reached `session`; `stderr.log` has no `[stdout]` line; `acp.kill{forget}` succeeds; and the hub is still running without a panic. `checks.adapters` runs it against the stub, so the probe and its plumbing are tested here; the real adapters run in the consumer's flake. The workbench flake stays nixpkgs-only. | `nix/adapter-check.nix`, `nix/checks.nix`, `flake.nix`, `tests/adapter_probe.py` |
| N-10 | Shell choice: `services.workbench.shells` is an attrset `name -> { paths; args ? [ "-i" ]; }`, plus `services.workbench.defaultShell` (default `"bash"`). The default offers `bash`, `fish`, `nu` and `zsh`, each with `paths = [ "/etc/profiles/per-user/<user>/bin/<x>" "/run/current-system/sw/bin/<x>" ]`. The `hub.json` list is rendered in attrset (alphabetical) order. Stable paths only, never `/nix/store`. The option description documents that child shells still run the system's profile init (§3.7.3). | `nix/module.nix` |
| N-11 | The module's assertions refuse invalid service configuration before deployment:<br>- `listenAddress` is a non-wildcard IP literal; with `firewall.enable`, the listen address and `trustedProxy` must be IPv4, a `firewall.interface` is required and `networking.nftables` must be disabled (the managed rules use iptables `extraCommands`);<br>- shell and agent names match `^[a-z0-9-]{1,32}$`, and variable names in `environment` and `agents.<name>.env` match `^[A-Za-z_][A-Za-z0-9_]{0,63}$`;<br>- an agent's `exe` is absolute when its `package` is null;<br>- the child environment is literal (no `/nix/store`, no `$`), `defaultShell` is in `shells`, and shell paths are absolute and stable;<br>- `environment` names none of the module's own `setEnv` keys and none of the seven variables the hub sets itself.<br>`checks.module` evaluates valid and invalid configurations. Other options: `host` (default: the system host name), `boardsDir`, `notesDir`, `environment` (non-secret variables set on the hub unit and passed to every child) and `logLevel` (`RUST_LOG` for both units, never passed to children). | `nix/module.nix`, `nix/checks.nix` |
| N-12 | Release profile: `packages.release` links the package's `bin` and the web output as `web`, and records the source `rev` and `lastModified`. With `services.workbench.releaseProfile` set, wb-web and edwind run from `<profile>/bin` and serve `<profile>/web`; the hub keeps running `package`. A release then reaches the front by switching the profile and restarting those two units, and no session ends. `workbench-release-profile` (oneshot, ordered before both) resets the profile to the flake's own release whenever the profile's `lastModified` is older, so after a reboot the web is never older than the hub. Building, gating and switching releases is the deployment's job, not the module's. | `flake.nix`, `nix/module.nix` |

**Unit summary** (with N-1 and N-2):
- **Hub:**
  - `Type=exec`, `restartIfChanged=false`, `KillMode=mixed`, `OOMPolicy=continue`, `OOMScoreAdjust=100`, `Restart=on-failure`, `NoNewPrivileges=yes`;
  - no `ProtectSystem`: cards need the filesystem view an ssh shell has. `InaccessiblePaths=-/run/user`;
  - `ReadOnlyPaths` for `~/.ssh`, `~/.config/systemd` and `~/.local/share/systemd`, and `BindPaths` for their writable parents (N-2);
  - the kernel and cgroup `Protect*` settings, `RestrictSUIDSGID`, `CapabilityBoundingSet=""`;
  - `RuntimeDirectory=workbench-hub` (0700), `TimeoutStopSec=15`;
  - `Slice=workbench.slice`;
  - no `PrivateDevices`, `ProtectClock` or device policy, because PTYs need `/dev/ptmx`;
  - the environment per §3.7.2.
- **Web:**
  - `Type=exec`, `Restart=always`, `stopIfChanged=false`, no start rate limit, `UMask=0077`, `OOMScoreAdjust=100`, `Wants`/`After` the hub;
  - `Wants` and `After` `network-online.target`, which only makes a first-boot failure on a missing listen address less likely: `Restart=always` with no start limit is the guarantee;
  - `ProtectSystem=strict`, `PrivateDevices`, `MemoryDenyWriteExecute`, `SystemCallFilter=@system-service`;
  - `LoadCredential=proxy-secret:…`; `sample` needs none of wb-web's: the model backend and its key are edwind's (`services.edwind.models`);
  - `RuntimeDirectory=workbench-web` (0700);
  - `ReadWritePaths = [ home ]` (boards, notes, state, `/api/mv`), with the deeper N-2 `ReadOnlyPaths` taking precedence inside it, and the same `BindPaths` as the hub.
- **Firewall:** only the trusted proxy's address is admitted to the browser port (iptables-nft `extraCommands`).
  Separately, `api.openFirewall` admits the `/v1` port on `firewall.interface` when static clients or OIDC enable that listener; this must remain a private interface (§3.8.1).

**Reverse proxy.** The reference proxy is Caddy, with an authenticating `forward_auth` in front of the upstream:
- `header_up X-Workbench-Proxy-Secret {env.CADDY_UPSTREAM_SECRET_WORKBENCH}` sets the shared secret on every upstream request (§3.6);
- `stream_close_delay 5m` keeps WebSockets open across proxy reloads;
- the site never compresses responses, so that the board ETag round-trips unchanged.

**Runbook.**
- **After every deploy:** check `hub.stale` in `/api/info`.
  - If the bump contained a **hub security fix** (the changelog of `crates/wb-hub` or `crates/wb-proto` says so), restart the hub now.
  - Otherwise restart it at a convenient moment.

  The stale banner text says: "hub restart pending: ends all sessions; do it now if this deploy fixed a hub security issue".

---

## 8. Security model

### 8.1 Assets and boundary
- Workbench is a **shell-equivalent surface for the service user on the host**. Every authenticated browser, and every process running as the service user, can run anything that user can.
- The following controls describe a served NixOS deployment, not the explicitly trusted single-user machine in §3.6.
- The served deployment protects three things:
  1. **the edge:** only users authenticated by the reverse proxy reach wb-web;
  2. **escalation out of the service user's shell:** cards run under `NoNewPrivileges` and cannot reach the user manager;
  3. **availability and integrity** of sessions and of the host's other workloads.

### 8.2 Controls

| Threat | Control |
|---|---|
| Internet → browser listener | An authenticating reverse proxy (OIDC) sits in front and sets a shared secret header, which wb-web compares in constant time (`subtle`). The source IP must be the proxy's address. Host and Origin checks. The host firewall admits only the proxy's address to the browser port (§3.6). |
| Internet → `/v1` | No public route to the private API listener except through a TLS proxy that always overwrites the edge header; marked requests require a provider access token (§3.8.1). |
| Other local users → browser listener and sockets | The source-IP check (loopback is rejected) plus the secret. hub.sock and web.sock are 0600 with SO_PEERCRED. |
| Cross-site → public origin | `SameSite=Lax` cookie; Origin required on upgrades and mutations; no CORS |
| Stored XSS from board, notes or agents | F-A8 sinks fixed; `web` nodes restricted to http(s) and lose `allow-same-origin`; artifacts are opaque-origin `srcdoc` frames with a restrictive CSP. The main page keeps no `script-src` (inline handlers), so F-A8 and N31-N33 are the regression guard. |
| Synced board → command execution | Nothing auto-runs (§3.4.1): `cmd`/`env` are honoured only on explicit spawn actions in this page (T-S17, N30) |
| Card → root | `NoNewPrivileges` (sudo and setuid wrappers fail); `/run/user` inaccessible (no `systemctl --user` or D-Bus escapes); `~/.ssh` and the systemd user-unit dirs read-only in both units |
| Card → other sessions or workloads | Child `oom_score_adj` 800; slice `MemoryMax=20G` without `MemoryHigh`; `OOMPolicy=continue`; group kill on agent exit |
| Secrets | The hub env holds no secrets, and the child env is built from scratch (§3.7.3, T-S14). The web's secrets come from `LoadCredential`. The proxy secret is a per-request `{env.*}`, never an adapt-time `{$VAR}`. |
| Malformed peers (agents, browsers, hub clients) | Line caps, tolerant agent reader, per-route WebSocket caps, byte-capped queues, per-session panic isolation, quarantine, fail-closed journal |

---

## 9. Test strategy and acceptance criteria

### 9.1 Layers

| Layer | Runs in | Owner (file) | Gate |
|---|---|---|---|
| Rust unit tests, including the `derive` table, the floor `check()` table, VT fixtures, fold/replay/journal, parsers (golden files from the Python prototype) | `nix flake check` → `package` | each crate's work package | every merge |
| Hub integration (`crates/wb-hub/tests/{pty,acp,worktree}.rs`, real binary, `wb-fake-acp`) | `package` (release), `debug-tests` (includes fault injection) | hub work packages | every merge |
| Web integration (`crates/wb-web/tests/*`, real binary, fake hub) | `package` | web work packages | every merge |
| `clippy -D warnings`, `fmt --check` | `clippy`, `fmt` | – | every merge |
| Black-box conformance (`tests/test_daemon.py`, real hub + web via `harness.py`) | `conformance` | web work packages | every merge |
| Security regressions (`tests/test_security.py`, Caddy in the loop) | `security` | nix/test work packages | every merge |
| Frontend (`tests/ui.mts`, headless Chromium, stub agent) | `ui` | frontend work packages | every merge from M1 |
| Module assertions (one valid and four bad configurations, N-11) | `module` | nix work packages | every merge |
| NixOS VM (`nix/vm.nix`) | `vm` (needs kvm) | nix work packages | deploying host's release gate |
| Adapter probe against the stub (`lib.adapterCheck`, N-9) | `adapters` | M3-N | every merge |
| Real adapters, offline (`lib.adapterCheck`) | a downstream flake check | M3-N | every adapter or workbench bump |
| Credentialed adapter smoke | manual on the deployment host, `#[ignore]` | operator | M3 deploy and each adapter bump |

**Rules.**
- The VM check passes on a fresh home and belongs in a deploying host's explicit list of gated checks.
- No sleeps in tests except the `hang` scenario and the 20 ms holdback; wait on events.
- Sockets live under `$TMPDIR`, and shells come from `$BASH`.
- Tests never hard-code `/run/current-system`.
- Conformance's `session_config` uses the real `/acp` relay, hub and explicit `config` fake-agent scenario: no-config initial options in both info forms, stale-before-bad-option checks, rejected values, grouped/dependent selects, booleans, authoritative whole-list results, hub list and journal replay. `configured_open` proves the initial hello is already configured, dependent options follow input order, opener errors do not fail accepted creation or prevent later entries, and no implicit prompt is journaled.

### 9.2 `wb-fake-acp` scenarios (one Rust stub for every layer, registered as agent `stub`)
- **Hub scenarios** (`basic`, `noise`, `permission`, `permission-reconnect`, `agent-cancels`, `elicitation`, `cancel`, `crash-midturn`, `auth`, `auth-terminal`, `revive-resume`, `revive-load`, `unknown`, `version`, `hang`, `set-mode`, `kill-stubborn`, `replay-large`):
  - `replay-large` and `permission-reconnect` assert **ascending seq order**: the pending event appears at its seq position, followed by every later event.
  - `replay-large` is generated live, not pre-seeded, because its pending request has to be answerable: 200 messages of 20 chunks of 5 KiB (about 20 MiB), a permission after the tenth message, then a thought chunk every 50 ms until it is answered. `permission-reconnect` streams 116 chunks, asks, then streams 80 more, so a fresh session has the request at seq 120 of 200.
  - `auth-terminal`: `session/new` always needs authentication and the only method is `type:"terminal"`, so `acp.authenticate` answers `bad_option` (§3.2.7).
  - `crash-leave-child`: the fake forks `sleep 1000` into its process group and exits. The group is empty after 2 s.
  - `setsid-child`: the fake starts `sleep 1000` in a process group of its own, with no stdio, and exits. That process survives, because the hub kills by process group. The test reaps it.
  - `revive-fail`: both resume and load fail. The result is `setup_error{revive_failed}` and `revivable:false`.
  - Configuration scenarios: `config` handles prompt keywords and sends a `config_option_update` and the full result; `config-result` sends the result alone; `config-error`, `config-malformed`, `config-hang` and `config-exit` exercise agent error, malformed result, timeout and exit handling.
  - These configuration scenarios offer grouped `model` choices `small`/`large`, `effort` choices `low`/`high` (`max` additionally with `large`), and boolean `thinking`. Model changes reset effort to `low`; requesting effort `high` returns `low`, so callers must use the authoritative result.
- **Prompt keywords for ui and VM**, checked in this order: `ask-permission` (permission, then `PONG`), `perm`, `form`, `url`, `tool`, `slow`, `stream`; anything else echoes. Two modes, `loadSession`, `sessionCapabilities.resume`. The first prompt also titles the session (its first line, up to 60 characters), and `session/set_mode` is followed by a `current_mode_update` (the `set-mode` scenario omits it, so the hub's journalling of the mode from the RPC result alone is tested).
  - Policy probe keywords precede the ordinary keywords and send execute requests with empty locations and omp's `{command, timeout, pty, async}` input. `omp-permission cwd` supplies a relative cwd; `omp-permission cd` changes directory, while `omp-permission same-cwd` uses a lexical no-op. `omp-after-cancel` waits for `session/cancel` before asking. `omp-outside-turn` sends its permission after the prompt response; `omp-after-cancel outside` does so after a cancelled prompt response. These provide deterministic in-turn, post-cancel and outside-turn coverage.
  - Default session metadata stays `model: "stub-model"` and select `thinking: "high"` with category `thinking`, as consumed by N78.
- **Harness agents:** `stub` (keyword mode), `omp` (the same fake under the configured key required for execute-policy conformance), `stuck` (`--scenario kill-stubborn`, which ignores SIGTERM and EOF and whose prompts never end), `reconnect` (`--scenario permission-reconnect`) and `config` (`--scenario config`). `stuck` has its own name so that the picker's fuzzy filter still picks `stub`.
- **Mode selection:** `--scenario` comes from argv for cargo tests. Without it, the fake dispatches on prompt keywords. `--record` stays optional.

### 9.3 Security regression list (`tests/test_security.py` unless noted)

| Case | Expectation |
|---|---|
| T-S1-T-S6, T-S8-T-S15 | The baseline regression cases of `tests/test_security.py` (auth floor, peer-cred, env scrub and related cases) |
| T-S7 | An unauthenticated command-execution request → 403; no `pwned` file; hub `list` filtered `kind=="pty"` is empty |
| T-S16 | `POST /api/mv` with dst `~/.ssh/authorized_keys`, `~/.config/systemd/user/x.service` or `~/.local/share/systemd/x`, directly and via a symlinked parent → 400 and no file. VM: the web's `/proc/<pid>/mountinfo` shows `~/.ssh` read-only. |
| T-S17 | `/pty open{id:"ghost", cmd:"touch $TMPDIR/pwned2", env:{BASH_ENV:"$TMPDIR/x"}}` with `spawn` absent or false → `error{code:"not_found"}` with no `hello`, then close 1000; no file; hub `list` has no `ghost`. `/acp open{id:"ghost2", since:0}` without `agent`/`cwd` → exactly one `error{code:"not_found"}`, no `hello`, close 1000; no session in `list`. Both halves also assert that no new child process of the hub exists (read from `/proc`); the control is that T-S22's live agent does show up as a hub child. |
| T-S18 | ui N31: a heading containing `<img src=x onerror=…>` in a notes file renders as text; no script runs |
| T-S19 | ui N32: a `web` node with `javascript:` or `data:` is refused; an http node's iframe has no `allow-same-origin` |
| T-S20 | ui N33: artifact frames are opaque-origin (`origin === 'null'`) and cannot read `document.cookie` of the parent |
| T-S21 | ui N30: a board containing a node with `cmd` and `env`, loaded in a fresh page, spawns nothing (hub `list` unchanged) |
| T-S22 | Incarnation 1 of a session is created and killed with forget; incarnation 2 prompts `ask-permission`. An answer carrying the old epoch → `error{code:"stale"}`. The request is still pending in the hub's `list` (the hub resolves and sends in one step, so this shows the agent got nothing), and only one `permission_resolved` ever appears. The answer with the current epoch ends the turn with `PONG` and exactly one `permission_resolved`, `by:"user"`. |
| T-S23 | Through Caddy: the `ETag` of `GET /api/board` equals the one wb-web sends directly, and a PUT with it gives 204 |
| T-S24 | Direct to wb-web with the floor headers: an `/acp` first message (a valid `open` padded past 9 MiB) and an `/rpc` message past 32 MiB → close 1009, or a reset or EOF as T-S12 accepts, within 15 s (an HTTP status or a still-open socket fails). wb-hub and wb-web keep running, `/api/info` gives 200 and the hub `list` works. |

### 9.4 VM restart-survival test (`nix/vm.nix`)

The test runs numbered steps. The steps this design pins down:
- **Agent:** `stub` from `packages.fake-acp`.
- **Fresh home:** The VM's tmpfiles rules declare the user-owned `~/.local/state/edwin` parent until the Edwin input includes [yathxyz/edwin#9](https://github.com/yathxyz/edwin/pull/9). Without an explicit rule, tmpfiles creates the parent as root and rejects the unsafe ownership transition before creating `edwind/`; an existing user-owned parent on a deployed host masks the bug. The VM provisions its notes tree because it is host data, and checks that edwind starts at boot, both state directories belong to the test user, and the daemon's state directory has mode `0700`.
- **Memory limit:** the base configuration sets `MemoryMax = "400M"` as a plain value (a plain value beats the module's `mkDefault`), and the specialisation uses `mkForce "500M"`; `mkForce` on both is rejected by the unit option type. There is no `MemoryHigh`. The node sets `vm.panic_on_oom = 0`, because the test instrumentation's default of 2 would panic the whole VM at the cgroup OOM step.
- **Step 3:** `wbctl pty-open s1 --spawn`; `wbctl acp-new a1 --agent stub` sends `ask-permission` and waits for the pending permission, recording its `req` and `createdAt`.
- **Step 4 (web restart):** the shell PID is unchanged, and `wbctl pty-attach s1 --resume <stream,out>` gets `resumed:true` and a ring tail without the snapshot prefix. `acp-attach a1` shows the same `createdAt` and exactly the same pending `req`; answering it ends the turn with `PONG` and leaves nothing pending.
- **Step 5 (confinement and environment):** `sudo -n true` fails with "no new privileges", and `systemd-run --user` and `ls /run/user` fail. The web and hub units' mountinfo shows `~/.ssh`, `~/.config/systemd` and `~/.local/share/systemd` with `ro` and `~/.config`, `~/.local` and `~/.local/share` with `rw`; the three writable parents cannot be moved aside (`mv` gives "busy"). The card's environment has none of the canaries (set-environment exports and a variable set only on the hub unit), `CREDENTIALS_DIRECTORY`, `NOTIFY_SOCKET`, `INVOCATION_ID`, `JOURNAL_STREAM` or `XDG_RUNTIME_DIR`. The controls: a login shell as the service user does see the set-environment canaries, and the hub's `/proc/<pid>/environ` holds its own. `oom_score_adj` is 800 for the shell and 100 for the hub. `wbctl api-mv /home/alice/mv-key /home/alice/.ssh/authorized_keys` gives 400 and the source stays put (T-S16).
- **Step 5b (nothing auto-runs):** `wbctl pty-open ghost --cmd …` without `--spawn` gives `not_found` with no `hello` and close 1000, `list` has no `ghost`, and the command did not run.
- **Step 5c (kill-forget, then reopen):**
  - PTY: after `pty-kill k1`, an immediate `pty-open k1 --spawn` gets `new:true` and a different `epoch`.
  - ACP: `wbctl acp-new a2 --agent stub` and one prompt; then `wbctl acp-kill a2 --forget` returns only after the session is gone (no entry in `list`, no `a2.*` files), and an immediate `acp-new a2` gets `status:"new"`, a new `createdAt` and no `prompt` event in its transcript.
- **Step 5d (shell choice):** with `nushell` installed in the VM, `hello.shells` is `["bash","nu"]` with `defaultShell:"bash"`. A card spawned with `shell:"nu"` has `SHELL` set to the resolved nushell path and `WB_SESSION`, and its environment lacks the canaries and `CREDENTIALS_DIRECTORY`.
- **Step 6 (switch to a specialisation):** the hub PID is unchanged. The hub unit now says `RUST_LOG=debug` while the running hub keeps `info` (a switch skips it), and the web was restarted and runs with `debug`. `memory.max` of the slice reads 524288000. The shell is alive, `a1` still answers a permission with the same `createdAt`, and the web's `/api/info` reports `hub.stale:false`, because the specialisation does not change the hub build.
- **Step 7 (OOM):** a card that allocates 1 GiB is killed (`exit.signal == 9`) while the hub stays active with `NRestarts` 0 and the same PID.
- **Step 8 (peer-cred):** chmod the directory to 0755 **and** the socket to 0666; a different user gets zero bytes and the service user gets a hello; restore.
- **Step 9 (hub stop/start):** a third session, `a3`, is left mid-turn with a pending permission. After the stop the unit cgroup is empty and the shell PID is gone. `a1` was idle, so its journal ends with `exit{reason:"hub_restart"}`; `a3`'s last three lines are `permission_resolved{by:"hub"}`, `turn_error{code:"interrupted"}` and `exit{reason:"hub_restart"}`. After the start, a PTY corpse attach shows `MARK1` with `exit.reason=="hub_restart"`, `/api/sessions` shows `a1` as `detached` and `a3` as `error` (until seen), and `a1` revives via `session/resume`.

**Pass criterion for "sessions survive":** steps 4, 6 and 9 all pass in one run. The hub PID is unchanged across 4 and 6, and revive succeeds in 9.

### 9.5 UI checks

Each documented UI check has its own file in [docs/ui-checks/](ui-checks/), named by its check number.
N1-N26 are the baseline checks of the UI suite run by `tests/ui.mts`.
N12-N15 were written anew for M5-F.

### 9.6 v1 acceptance
1. `nix flake check` is green on a kvm-capable host: package, debug-tests, clippy, fmt, conformance, security, ui, adapters, module, worker-launcher and vm.
2. The offline adapter check (`lib.adapterCheck`) is green for the configured agents.
3. A deployed instance behind the reverse proxy passes its smoke checks, including:
   - a web restart keeps the shell PID;
   - a Caddy reload keeps the cards connected (`stream_close_delay`);
   - `sudo -n true` fails in a card.
4. The credentialed smoke test on the deployed instance passes for claude, codex and omp, including the claude form elicitation and revive after `systemctl restart workbench-hub`.
5. **Performance budgets**, recorded. The first two are measured on the target host with `wbctl bench` (M1-N), which reaches the instance through the harness's Caddy (`--unix <caddySocket>`) or directly with `--secret-file`; it carries no browser login cookie, so it cannot go through an OIDC-authenticating proxy, and the echo budget needs `--ssh-rtt-ms`:
   - keystroke echo through Caddy is p50 below 1.5× the ssh round-trip time;
   - `yes | head -c 200M` in one card does not raise another card's echo latency above 50 ms p99;
   - opening a board with 30 cards (20 PTY, 10 ACP) reaches all-connected in under 3 s;
   - hub RSS with 30 idle sessions is below 150 MiB.

---

## 10. Build plan

v1 was built in milestones M0 to M5 between 2026-10-11 and 2026-10-19. Their work packages (`Mn-X` in this document: file ownership, interfaces, exit criteria) are history now; they are in `git show 03cad1e:docs/DESIGN.md`, §10.1 to §10.7. The dogfood period that M5's exit started was dropped on 2026-10-16. §10.8 and §10.9 keep their numbers.

### 10.8 Places on the canvas (frontend only)
**Goal:** one Board, and a few ways to look at it from the keyboard that never move its cards.
The number is kept; until 2026-12-23 this section described desks, and an entered folder was a workspace.
Both were removed (N58 and N60 cover what stays), and the old text is in `git show ca1fb6e:docs/DESIGN.md`.

- **Folders** arrange cards: free, stack, pack or tile. Return, or a double-click on a folder's icon, fits the folder in the view.
- **The overview** (leader `g`) draws the Board's folders and cards small. Letters search the names, Backspace takes a letter back, Return goes to the first match, a click goes to that item, Esc stays.
- **Recent places** (leader `w`) is a ring of perspectives (the Board is the manual one), focus tabs and views, most recent first.
- **The scratch overlay** holds cards off the Board. Leader `m x` puts the selected cards in or takes them out, and leader `x` shows them over the screen and hides them. A save always writes the cards' own Board positions.
- **A perspective** (leader `v`) builds its folders only while it is shown, keeps its own camera, and gives the Board back exactly.
- **Leader `!`** (F-A15) goes to the next card that needs a look. On the canvas `!` stays "fit everything", which is a different context.
- The perspective and its cameras, the ring and the overlay's cards are per device (F-A22's storage).
- A saved board's `desks`, `sticky` and `ws` fields are ignored, and the next save drops them.
- The scratch overlay does not take ``Ctrl-` ``: that key is the dock, and the only key a shell gives up (K2), so it must stay one toggle that works inside a terminal.

### 10.9 Keys: one context per key (frontend only)
**Goal:** every place reachable from the keyboard, and no key with two meanings in one context (§6.4). Decided by the user on 2026-10-14: the leader stays Ctrl-Space; C-k and C-j go to the program in a shell; hints on `f` on the board and leader `;` anywhere.

| Phase | Content |
|---|---|
| K0 | The measured bugs: board keys taken from a shell (C-k, C-j, C-S-p) or fired twice (Alt-B, Alt-V, Alt-digits, Alt-arrows reached the PTY and the board); the palette's C-j/C-k toggling the dock instead of moving; no key leaving a shell or a page; the leader twice sending nothing to a shell |
| K1 | Context-sensitive keymaps; the palette and which-key read the bindings the board dispatches |
| K2 | The `web-keys` flake check exercises those bindings and focus ownership |
| K3 | Coverage: hints (`f`, leader `;`, with the selected card's buttons, and a pipe mode), card actions (`.`), arrange mode (`m`), pan and zoom keys, h j k l and Enter in the graph, the leader through artifacts (N52-N55) |
| K4 | After E2: the board keymaps become Edwin keymaps, so a user's Scheme can rebind them and Edwin frames take the leader the same way (edwind spec R9.7) |

K0-K3 are one pull request. K4 waits for E2 and does not reorder the E phases. K4 is built: F-A37 (N69).

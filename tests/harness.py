#!/usr/bin/env python3
"""Start wb-hub, edwind, wb-web and a test Caddy on loopback with temporary configs.

  python3 -I tests/harness.py --web-root DIR [--bin-dir DIR] [--dogfood] [--board FILE] [--api] [--no-edit]

Prints one JSON line on stdout once everything listens:
  {web, caddy, caddySocket, caddyConfigDir, hubSocket, webSocket, editSocket, caddyAdmin, stateDir, boardsDir, notesDir, host, boardFile}
and, with --api, {api, apiTokenFiles: {near, far}, apiHosts: {near, far}}: the mesh API's address, token files and host identities.
The far host is the folder `far` beside the token files: wb-web reads its agents' histories below `far/home` with this
build's `wb-web send`, unless the file `far/away` exists. `far/sender` has the process ID of the last sender.

wb-web listens on a temporary loopback port and trusts only loopback's IPv4 address. Caddy
injects the proxy secret and listens only on caddySocket, a 0600 unix socket in the 0700
temporary directory: a public TCP listener would hand the secret to every local user. `caddy`
is the publicOrigin for this run. From a trusted single-user browser machine, forward the
printed host and port to caddySocket over SSH. SIGHUP restarts wb-web only, so shells keep
running in the hub. SIGTERM or SIGINT stops everything and deletes the temporary directory.

Caddy modes: tests/caddy/{live,expired,loginpage}.Caddyfile are rendered with the run's
addresses in caddyConfigDir. Caddy starts in live mode; swap with
  caddy reload --address unix/<caddyAdmin> --config <caddyConfigDir>/<mode>.Caddyfile --adapter caddyfile
from any directory and with no extra environment (Harness.caddy_mode does this).

WB_HARNESS_TCP=1 also forwards the printed loopback address to caddySocket, so a browser
in the same network namespace can open `caddy`. It is refused unless the network namespace has no
interface but lo (the nix build sandbox, `unshare -rn`), where no other user can connect.

WB_HARNESS_LOOPBACK can select another IPv4 loopback address. With --forwarder, stdout
first names that address as {"loopback": ...}; the browser runner listens there on port 0
and sends its bound port on stdin before the harness configures the public origin.
With --prefix, the runner also reserves a second port on that address and sends both
ports, serving /checks/workbench/ and the independent folder daemon at /checks/folder/.
The info line keeps caddy as the origin and separately reports mount and folder.

Shells: bash from $BASH, else /run/current-system/sw/bin/bash when it exists, else PATH; and
sh (/bin/sh) as a second shell for tests.

Agents: `stub` runs wb-fake-acp (the scripted test agent, the package's `fake` output) from
--bin-dir, else PATH, without --scenario, so it acts on prompt keywords. `stuck` runs it with
--scenario kill-stubborn (it ignores stdin EOF and SIGTERM, and its prompts never end), for the
ui check N39. `reconnect` runs it with --scenario permission-reconnect (a prompt streams 116
chunks, asks a permission and streams 80 more), for the ui check N27. `config` runs it with
--scenario config for mutable configuration checks. `config-result` returns configuration only in
the RPC result, for the journal replay check. `config-revive-malformed` returns an invalid offering
on revive, for the Agents metadata reset check. Test mode refuses to start without the fake agent;
--dogfood registers no agent.

Test mode (the default) gives the hub a temporary HOME and environment canaries, and exits
when stdin closes. Control lines on stdin, one per line, each acknowledged with one JSON line on
stdout once done, {"event": ..., "what": ...}:
  "stop hub" / "start hub"          SIGTERM wb-hub and wait for it; start it again
                                    (events "stopped"/"started", what "hub"; the stderr lines
                                    "harness: wb-hub stopped" / "harness: wb-hub started" stay)
  "stop edit" / "start edit"        the same for edwind (what "edit"); while it is stopped the
                                    harness does not treat its exit as a failure
  "restart edit"                    stop edit then start edit, one event "restarted"
  "board FILE"                      copy FILE over <boardsDir>/<host>.json and delete
                                    <boardsDir>/<host>.pre-edwind.json (event "board", what the
                                    board file's path): a board prepared outside the browser, as a
                                    deploy would find it (R8.17 migration checks)
  "brain {\"url\": \"…\", \"tokenFile\": \"…\"}" / "brain off"
                                    enable or remove brain in web.json, then restart only wb-web
                                    (event "restarted", what "brain"); acknowledgeTokenFile is
                                    optional
An unknown line is answered with {"event": "error", "what": <the line>}. --dogfood uses the real
HOME, no canaries, ignores stdin, and still uses a temporary state directory and a fresh, empty
boards directory. --board FILE seeds <boardsDir>/<host>.json from FILE before anything starts.

Binaries come from --bin-dir, else from PATH. The web root comes from --web-root or
$WB_WEB_ROOT (for example the output of `nix build .#workbench-web`). Edwin's web root
(edwin-web: the console page and the frame runtime, served at /edwin/) comes from
$WB_EDWIN_WEB_ROOT as web.json's edwinWebRoot, as the module passes the host's edwin-web.

edwind (the editing server, from the edwin input) runs beside wb-web with an edit.json: its socket
in a 0700 directory under the temporary root, the harness's notesDir and boardsDir, the hub and web
sockets, the home as its writable path and the module's refusal list (so POST /api/mv, which wb-web
forwards to edwind, has the authority it has in production), and the same host as web.json, whose
editSocket points at it. `edwind` comes from --bin-dir
or PATH when present (`nix develop` puts it there); otherwise the harness runs $EDWIND_MAIN (edwind's
server/launch.mts) with node and the flags of the package wrapper. With editSocket set, the
board's pages are Edwin frames (edwind spec R9.21). --no-edit omits the socket and does not start
edwind, for a served board with read-only pages.
"""

import argparse
import errno
import ipaddress
import json
import os
import pwd
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from string import Template

CADDY_DIR = Path(__file__).resolve().parent / "caddy"
APP_MOUNT = "/checks/workbench"
APP_MOUNT_ALIAS = "/checks/workbench-copy"
FOLDER_MOUNT = "/checks/folder"
SYSTEM_BASH = "/run/current-system/sw/bin/bash"

# Copied by value into the hub's environment when set, and listed in child.passEnv.
PASS_ENV = ["PATH", "LANG", "LOCALE_ARCHIVE", "TZDIR", "TERMINFO_DIRS", "NIX_PATH", "NIX_PROFILES",
            "XDG_CONFIG_DIRS", "XDG_DATA_DIRS", "EDITOR", "PAGER"]
# Set on wb-hub in test mode; none of them may reach a card (T-S14).
CANARIES = {"ANTHROPIC_API_KEY": "leak-canary", "NOTIFY_SOCKET": "/x", "CREDENTIALS_DIRECTORY": "/y"}


def wait_until(check, what, proc, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"{what}: process exited with {proc.returncode}")
        if check():
            return
        time.sleep(0.05)
    raise RuntimeError(f"{what}: not ready after {timeout:.0f} s")


def loopback():
    addr = ipaddress.IPv4Address(os.environ.get("WB_HARNESS_LOOPBACK", socket.INADDR_LOOPBACK))
    if not addr.is_loopback:
        raise ValueError(f"harness address is not IPv4 loopback: {addr}")
    return str(addr)


def reserve_loopback(ip):
    """Reserve a kernel-assigned port without accepting TCP connections."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind((ip, 0))
    except OSError:
        sock.close()
        raise
    return sock


def resolve_bash():
    """$BASH, else the NixOS system bash when it exists, else bash from PATH (DELTA-1 C.4)."""
    bash = os.environ.get("BASH") or (SYSTEM_BASH if os.path.exists(SYSTEM_BASH) else shutil.which("bash"))
    if not bash or not os.path.isabs(bash):
        raise RuntimeError("no absolute bash: set $BASH")
    return bash


def private_netns():
    """True when this network namespace has no interface but lo."""
    with open("/proc/net/dev") as f:
        names = [line.split(":", 1)[0].strip() for line in f.readlines()[2:]]
    return names == ["lo"]


def relay(client, path):
    """Copy bytes both ways between a TCP client and the unix socket at `path`."""
    with client, socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
        try:
            upstream.connect(path)
        except OSError:
            return

        def copy(src, dst):
            try:
                while data := src.recv(1 << 16):
                    dst.sendall(data)
            except OSError:
                pass
            try:
                dst.shutdown(socket.SHUT_WR)
            except OSError:
                pass

        back = threading.Thread(target=copy, args=(upstream, client), daemon=True)
        back.start()
        copy(client, upstream)
        back.join()


def can_connect_unix(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(0.5)
        s.connect(path)
        return True
    except OSError:
        return False
    finally:
        s.close()


# In place of ssh: wb-web adds the harness and the session to the folder and the program.
FAR_READ = """\
cd "$1" || exit
if test -e away; then echo "no route to the far host" >&2; exit 255; fi
echo $$ > sender
HOME="$1/home" exec "$2" send "$3" "$4"
"""


class Harness:
    def __init__(self, web_root, bin_dir=None, dogfood=False, tcp=False, board=None, api=False, edit=True,
                 forwarded_port=None, forwarded_folder_port=None):
        ip = loopback()
        self.web_root = str(Path(web_root).resolve())
        self.bin_dir = bin_dir
        self.dogfood = dogfood
        self.tcp = tcp
        self.bash = resolve_bash()
        self.agents = {}
        if not dogfood:
            fake = self.bin("wb-fake-acp")
            self.agents = {
                "stub": {"label": "Stub", "argv": [fake], "env": {}},
                "claude": {"label": "Claude Code fixture", "argv": [fake], "env": {}},
                "omp": {"label": "OMP policy fixture", "argv": [fake], "env": {}},
                "stuck": {"label": "Stuck", "argv": [fake, "--scenario", "kill-stubborn"], "env": {}},
                "reconnect": {"label": "Reconnect", "argv": [fake, "--scenario", "permission-reconnect"], "env": {}},
                "config": {"label": "Config", "argv": [fake, "--scenario", "config"], "env": {}},
                "config-result": {"label": "Config result", "argv": [fake, "--scenario", "config-result"], "env": {}},
                "config-revive-malformed": {"label": "Config revive", "argv": [fake, "--scenario", "config-revive-malformed"], "env": {}},
            }
        self.root = Path(tempfile.mkdtemp(prefix="wb-"))
        self.secret = secrets.token_hex(32)
        self.secret_file = self.root / "proxy-secret"
        self.hub_sock = str(self.root / "run" / "hub" / "hub.sock")
        self.web_sock = str(self.root / "run" / "web" / "web.sock")
        self.edit_sock = str(self.root / "run" / "edit" / "edit.sock")
        self.caddy_admin = str(self.root / "caddy-admin.sock")
        self.caddy_sock = str(self.root / "caddy.sock")
        self.boards_dir = self.root / "boards"
        self.notes_dir = self.root / "notes"
        self.home = Path(pwd.getpwuid(os.getuid()).pw_dir) if dogfood else self.root / "home"
        self.hub = self.edit = self.web = self.caddy = None
        # Retain both web sockets across restarts: neither Caddy's upstream nor an API
        # client's destination can be taken by another process while wb-web is down.
        self.web_bind = reserve_loopback(ip)
        self.web_addr = self.web_bind.getsockname()
        self.api_bind = reserve_loopback(ip) if api else None
        self.api_addr = self.api_bind.getsockname() if api else None
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
            route.connect(self.web_addr)  # kernel-selected source for Caddy's connection, no packet sent
            proxy_source = route.getsockname()[0]
        self.caddy_bind = reserve_loopback(ip) if forwarded_port is None else None
        self.caddy_addr = self.caddy_bind.getsockname() if self.caddy_bind else (self.web_addr[0], forwarded_port)
        self.public_origin = "http://%s:%d" % self.caddy_addr
        self.mount = APP_MOUNT if forwarded_folder_port is not None else ""
        self.mount_alias = APP_MOUNT_ALIAS if self.mount else ""
        self.caddy_config_dir = self.root / "caddy"

        for d in ("run/hub", "run/web", "run/edit", "state", "caddy", "config/edwin"):
            (self.root / d).mkdir(mode=0o700, parents=True)
        for d in (self.boards_dir, self.notes_dir) + (() if dogfood else (self.home,)):
            d.mkdir(mode=0o700)
        # A real PTY child: print the resolved address, then echo input, except for the failure fixture.
        attach = self.root / "attach"
        attach.write_text("#!/bin/sh\nprintf '%s\\n' \"$1\"\ncase \"$1\" in *:claude:badc0ffe) exit 23;; esac\nexec cat\n")
        attach.chmod(0o700)
        fd = os.open(self.secret_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
        with os.fdopen(fd, "w") as f:
            f.write(self.secret + "\n")

        # Test identities need no particular machine name and must be valid in attach addresses.
        host = self.host = os.uname().nodename if dogfood else f"hub-{self.web_addr[1]}"
        self.board_file = self.boards_dir / f"{host}.json"
        if board:
            self.seed_board(board)
        self.hub_config = {
            "socket": self.hub_sock,
            "stateDir": str(self.root / "state" / "hub"),
            "host": host,
            "shells": [
                {"name": "bash", "paths": [self.bash], "args": ["-i"]},
                {"name": "sh", "paths": ["/bin/sh"], "args": ["-i"]},
            ],
            "defaultShell": "bash",
            "child": {
                "passEnv": PASS_ENV,
                "setEnv": {"__NIXOS_SET_ENVIRONMENT_DONE": "1", "WB_SOCKET": self.web_sock},
            },
            "agents": self.agents,
        }
        self.web_config = {
            "listen": "%s:%d" % self.web_addr,
            "publicOrigin": self.public_origin,
            "trustedProxy": proxy_source,
            "proxySecretFile": str(self.secret_file),
            "socket": self.web_sock,
            "hubSocket": self.hub_sock,
            "stateDir": str(self.root / "state" / "web"),
            "webRoot": self.web_root,
            "boardsDir": str(self.boards_dir),
            "notesDir": str(self.notes_dir),
            "host": host,
            "attachCommand": str(attach),
        }
        if edit:
            self.web_config["editSocket"] = self.edit_sock
        if os.environ.get("WB_EDWIN_WEB_ROOT"):
            self.web_config["edwinWebRoot"] = str(Path(os.environ["WB_EDWIN_WEB_ROOT"]).resolve())
        # Edwin's server/main.mts loadConfig: unknown fields are refused, notesDir is required, the socket's
        # directory must be 0700 and owned by this user. configDir is private to the run: the user's own
        # init.scm never reaches a test.
        self.edit_config = {
            "socket": self.edit_sock,
            "hubSocket": self.hub_sock,
            "webSocket": self.web_sock,
            "stateDir": str(self.root / "state" / "edit"),
            "notesDir": str(self.notes_dir),
            "configDir": str(self.root / "config" / "edwin"),
            "writablePaths": [str(self.home)],
            "refusePaths": [str(self.home / d) for d in (".ssh", ".config/systemd", ".local/share/systemd")],
            "host": host,
            "logLevel": "info",
        }
        self.api_tokens = {}
        if api:
            # The local UI checks also create sessions outside a card; the peer only reports events.
            self.api_hosts = {"near": host, "far": f"peer-{self.api_addr[1]}"}
            clients = {}
            for name, client_host in self.api_hosts.items():
                path = self.root / f"api-{name}"
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400)
                with os.fdopen(fd, "w") as f:
                    f.write(secrets.token_hex(32) + "\n")
                self.api_tokens[name] = str(path)
                clients[name] = {"tokenFile": str(path), "scopes": ["events", "read", "control"] if name == "near" else ["events"], "host": client_host}
            self.web_config["api"] = {"listen": "%s:%d" % self.api_addr, "clients": clients}
            far = self.root / "far"
            (far / "home").mkdir(parents=True)
            read = far / "read"
            read.write_text(FAR_READ)
            self.web_config["readCommands"] = {self.api_hosts["far"]: ["/bin/sh", str(read), str(far), self.bin("wb-web")]}
        self.hub_json = self.write_json("hub.json", self.hub_config)
        self.web_json = self.write_json("web.json", self.web_config)
        self.edit_json = self.write_json("edit.json", self.edit_config)
        self.folder = (Harness(web_root, bin_dir, edit=False, forwarded_port=forwarded_folder_port)
                       if forwarded_folder_port is not None else None)
        if self.folder:
            self.folder_token = secrets.token_hex(32)
            (self.home / "serving.txt").write_text("Serving board fixture\n")
            (self.folder.home / "folder.txt").write_text("Routed folder fixture\n")

    def write_json(self, name, obj):
        path = self.root / name
        path.write_text(json.dumps(obj, indent=2))
        return str(path)

    def bin(self, name):
        """wb-* and edwind from --bin-dir when given, everything else from PATH. wb-fake-acp falls back
        to PATH: the package installs it in its `fake` output, apart from wb-hub, wb-web and edwind."""
        path = None
        if self.bin_dir and (name.startswith("wb-") or name == "edwind"):
            path = os.path.join(self.bin_dir, name)
            if name == "wb-fake-acp" and not os.access(path, os.X_OK):
                path = None
        path = path or shutil.which(name)
        if not path or not os.access(path, os.X_OK):
            raise RuntimeError(f"{name} not found (use --bin-dir or PATH)")
        return os.path.abspath(path)

    def base_env(self):
        user = pwd.getpwuid(os.getuid()).pw_name
        env = {"HOME": str(self.home), "USER": user, "LOGNAME": user}
        for k in PASS_ENV + ["RUST_LOG"]:
            if k in os.environ:
                env[k] = os.environ[k]
        return env

    def log(self, name):
        return open(self.root / f"{name}.log", "ab")

    def spawn(self, name, argv, env, cwd=None, stdin=subprocess.DEVNULL):
        with self.log(name) as log:
            return subprocess.Popen(argv, env=env, cwd=cwd, stdin=stdin, stdout=log, stderr=log)

    def log_tail(self, name, n=20):
        try:
            return "\n".join((self.root / f"{name}.log").read_text(errors="replace").splitlines()[-n:])
        except OSError:
            return ""

    def start_hub(self):
        env = self.base_env()
        if not self.dogfood:
            env.update(CANARIES)
        self.hub = self.spawn("hub", [self.bin("wb-hub"), "--config", self.hub_json], env)
        wait_until(lambda: can_connect_unix(self.hub_sock), "wb-hub", self.hub)

    def edwind_argv(self):
        """`edwind --config edit.json` from --bin-dir or PATH; else node on $EDWIND_MAIN with the flags the
        package wrapper uses (edwin/nix/edwind.nix and edwin/test/edit-client.mts)."""
        try:
            return [self.bin("edwind"), "--config", self.edit_json]
        except RuntimeError:
            pass
        main = os.environ.get("EDWIND_MAIN", "")
        node = shutil.which("node")
        if not node or not os.path.isfile(main):
            raise RuntimeError(f"edwind not found (use --bin-dir, PATH or $EDWIND_MAIN), and no node for {main!r}")
        return [node, "--disallow-code-generation-from-strings",
                "--no-warnings=ExperimentalWarning", main, "--config", self.edit_json]

    def start_edit(self):
        self.edit = self.spawn("edit", self.edwind_argv(), self.base_env())
        wait_until(lambda: can_connect_unix(self.edit_sock), "edwind", self.edit)

    def stop_edit(self):
        """SIGTERM edwind and wait for it: the browser's /edit sockets close (wb-web answers 1011/1013 until
        start_edit), queued edits stay in the tabs (R6.10) and are resent after the reconnect (R7.15, R7.16)."""
        self.stop_proc(self.edit)

    def seed_board(self, src):
        """Install SRC as the served board, as a deploy finds a board written by an older app.js: wb-web reads
        the file on every GET, so no restart is needed. The R8.19 copy of an earlier migration is removed, so
        the next first migration makes it again."""
        data = Path(src).read_bytes()
        json.loads(data)   # a board that does not parse would only fail later, in the browser
        tmp = self.board_file.with_suffix(".json.tmp")
        tmp.write_bytes(data)
        os.replace(tmp, self.board_file)
        pre = self.boards_dir / f"{self.host}.pre-edwind.json"
        if pre.exists():
            pre.unlink()
        return str(self.board_file)

    def start_web(self):
        listeners = [self.web_bind] + ([self.api_bind] if self.api_bind else [])
        sender, receiver = socket.socketpair()
        with sender, receiver:
            for sock in listeners:
                sock.listen()
            socket.send_fds(sender, [b"L"], [sock.fileno() for sock in listeners])
            self.web = self.spawn("web", [self.bin("wb-web"), "--config", self.web_json, "--listen-stdin"],
                                  self.base_env(), stdin=receiver)
        # Only the new process's private Unix socket establishes readiness.
        wait_until(lambda: can_connect_unix(self.web_sock), "wb-web", self.web)

    def caddy_env(self):
        env = self.base_env()
        env.update({"XDG_CONFIG_HOME": str(self.root / "caddy"), "XDG_DATA_HOME": str(self.root / "caddy")})
        return env

    def start_caddy(self):
        for mode in ("live", "expired", "loginpage"):
            src = CADDY_DIR / f"{mode}.Caddyfile"
            mount = (f"@outside not path {self.mount}/* {self.mount_alias}/*\n\t\trespond @outside 404\n\t\t"
                     f"@appMount path {self.mount}/*\n\t\turi @appMount strip_prefix {self.mount}\n\t\t"
                     f"@appAlias path {self.mount_alias}/*\n\t\turi @appAlias strip_prefix {self.mount_alias}") if self.mount else ""
            (self.caddy_config_dir / src.name).write_text(Template(src.read_text()).substitute(
                origin=self.public_origin, upstream=self.web_config["listen"], mount=mount,
                # Only the UI runner's private forwarder can opt a WebSocket handshake into a test route.
                fixture_sockets=("@fixtureWS header Sec-WebSocket-Protocol *wb-fixture-*\n\t\t"
                                 "reverse_proxy @fixtureWS unix/fixture-ws.sock") if not self.caddy_bind and not self.dogfood else "",
                folder_import="import folder.Caddyfile" if self.folder else "",
                same_origin_folder="import same_origin_folder" if self.folder else ""))
        env = self.caddy_env()
        env["CADDY_UPSTREAM_SECRET_WORKBENCH"] = self.secret
        if self.folder:
            env["CADDY_UPSTREAM_SECRET_FOLDER"] = self.folder.secret
            src = CADDY_DIR / "folder.Caddyfile"
            (self.caddy_config_dir / src.name).write_text(Template(src.read_text()).substitute(
                origin=self.public_origin, folder_origin=self.folder.public_origin, folder_mount=FOLDER_MOUNT,
                folder_upstream=self.folder.web_config["listen"], folder_token=self.folder_token,
                folder_socket=self.folder.caddy_sock, folder_host=self.folder.public_origin.removeprefix("http://")))
        argv = [self.bin("caddy"), "run", "--config", str(self.caddy_config_dir / "live.Caddyfile"), "--adapter", "caddyfile"]
        # The Caddyfiles name their sockets relative to the working directory: self.root.
        self.caddy = self.spawn("caddy", argv, env, cwd=self.root)
        wait_until(lambda: can_connect_unix(self.caddy_sock), "caddy", self.caddy)

    def caddy_mode(self, mode):
        """Swap to the run's rendered Caddyfile through its admin socket."""
        argv = [self.bin("caddy"), "reload", "--address", f"unix/{self.caddy_admin}",
                "--config", str(self.caddy_config_dir / f"{mode}.Caddyfile"), "--adapter", "caddyfile"]
        r = subprocess.run(argv, env=self.caddy_env(), stdin=subprocess.DEVNULL, capture_output=True,
                           text=True, timeout=30)
        if r.returncode != 0:
            raise RuntimeError(f"caddy reload {mode} failed:\n{r.stderr[-2000:]}")

    def start_tcp(self):
        self.caddy_bind.listen()

        def serve():
            while True:
                try:
                    client, _ = self.caddy_bind.accept()
                except OSError:
                    return
                threading.Thread(target=relay, args=(client, self.caddy_sock), daemon=True).start()

        threading.Thread(target=serve, daemon=True).start()

    def start_services(self, *services):
        for name in services:
            if name == "edit" and "editSocket" not in self.web_config:
                continue
            try:
                getattr(self, f"start_{name}")()
            except RuntimeError as e:
                raise RuntimeError(f"{e}\n--- {name}.log ---\n{self.log_tail(name)}") from None

    def start(self):
        if self.tcp and not private_netns():
            raise RuntimeError("WB_HARNESS_TCP needs a network namespace with only lo (the nix sandbox, "
                               "unshare -rn): elsewhere other users could reach the secret-injecting proxy")
        self.start_services("hub", "edit", "web")
        if self.folder:
            self.folder.start_services("hub", "web")
        self.start_services("caddy")
        if self.tcp:
            self.start_tcp()
        return self

    @staticmethod
    def stop_proc(proc, timeout=10.0):
        if proc is None or proc.poll() is not None:
            return
        proc.terminate()
        try:
            proc.wait(timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()

    def restart_web(self):
        self.stop_proc(self.web)
        self.start_web()

    def set_brain(self, config):
        """Change only wb-web's test config, leaving the shared board and hub intact."""
        before = self.web_config.pop("brain", None)
        if config is not None:
            self.web_config["brain"] = config
        try:
            self.write_json("web.json", self.web_config)
            self.restart_web()
        except (OSError, RuntimeError):
            self.web_config.pop("brain", None)
            if before is not None:
                self.web_config["brain"] = before
            self.write_json("web.json", self.web_config)
            self.restart_web()
            raise

    def stop(self):
        if self.tcp:
            try:
                self.caddy_bind.shutdown(socket.SHUT_RDWR)  # wakes the accept() thread
            except OSError:
                pass
        for proc in (self.caddy, self.web, self.edit, self.hub):
            self.stop_proc(proc)
        self.web_bind.close()
        if self.api_bind:
            self.api_bind.close()
        if self.caddy_bind:
            self.caddy_bind.close()
        if self.folder:
            self.folder.stop()
        shutil.rmtree(self.root, ignore_errors=True)

    def info(self):
        return {
            "web": "http://" + self.web_config["listen"],
            "webPid": self.web.pid,
            "caddy": self.public_origin,
            "mount": self.mount,
            "mountAlias": self.mount_alias,
            "caddyConfigDir": str(self.caddy_config_dir),
            "caddySocket": self.caddy_sock,
            "hubSocket": self.hub_sock,
            "webSocket": self.web_sock,
            "editSocket": self.web_config.get("editSocket"),
            "caddyAdmin": self.caddy_admin,
            "stateDir": self.hub_config["stateDir"],
            "boardsDir": str(self.boards_dir),
            "notesDir": str(self.notes_dir),
            "host": self.host,
            "boardFile": str(self.board_file),
            **({"folder": {"origin": self.folder.public_origin, "base": self.folder.public_origin + FOLDER_MOUNT,
                           "sameOriginBase": self.public_origin + FOLDER_MOUNT, "socket": self.folder.caddy_sock,
                           "token": self.folder_token, "host": self.folder.host, "home": str(self.folder.home)}}
               if self.folder else {}),
            **({"api": "http://" + self.web_config["api"]["listen"], "apiTokenFiles": self.api_tokens,
                "apiHosts": self.api_hosts} if self.api_tokens else {}),
        }

    def __enter__(self):
        try:
            return self.start()
        except BaseException:
            self.stop()
            raise

    def __exit__(self, *exc):
        self.stop()


class BenchmarkHarness(Harness):
    """Compare older wb-web binaries using their normal bind path, before publishing any addresses."""

    def start_web(self):
        assert self.api_bind is None and self.caddy is None  # benchmarks never restart or serve the mesh API
        for attempt in range(4):
            self.web_bind.close()
            with self.log("web") as log:
                start = log.tell()
            self.web = self.spawn("web", [self.bin("wb-web"), "--config", self.web_json], self.base_env())
            try:
                wait_until(lambda: can_connect_unix(self.web_sock), "wb-web", self.web)
                return
            except RuntimeError:
                with (self.root / "web.log").open("rb") as log:
                    log.seek(start)
                    error = log.read().decode(errors="replace")
                if (attempt == 3 or self.web.poll() is None
                        or f"cannot listen on {self.web_config['listen']}" not in error
                        or f"(os error {errno.EADDRINUSE})" not in error):
                    raise
            self.web_bind = reserve_loopback(self.web_addr[0])
            self.web_addr = self.web_bind.getsockname()
            self.web_config["listen"] = "%s:%d" % self.web_addr
            self.write_json("web.json", self.web_config)


def main():
    p = argparse.ArgumentParser(description="Run wb-hub, wb-web and Caddy on loopback.")
    p.add_argument("--web-root", default=os.environ.get("WB_WEB_ROOT"))
    p.add_argument("--bin-dir", help="directory holding wb-hub and wb-web (default: PATH)")
    p.add_argument("--dogfood", action="store_true", help="real HOME, no canaries, ignore stdin")
    p.add_argument("--board", help="a board JSON file to install as <boardsDir>/<host>.json before the start")
    p.add_argument("--no-edit", action="store_true", help="omit editSocket and run without edwind")
    p.add_argument("--api", action="store_true", help="enable the loopback mesh API; its address and token files are in the info line")
    p.add_argument("--forwarder", action="store_true", help="use the browser runner's same-uid loopback forwarder")
    p.add_argument("--prefix", action="store_true", help="mount the board and a second independent folder daemon under paths")
    a = p.parse_args()
    if not a.web_root:
        p.error("--web-root or $WB_WEB_ROOT is required")
    tcp = os.environ.get("WB_HARNESS_TCP") == "1"
    forwarded_port = forwarded_folder_port = None
    if a.prefix and not a.forwarder:
        p.error("--prefix requires --forwarder")
    if a.forwarder:
        if tcp or a.dogfood:
            p.error("--forwarder needs test mode without WB_HARNESS_TCP")
        try:
            print(json.dumps({"loopback": loopback(), "folder": a.prefix}), flush=True)
            ports = [int(port) for port in sys.stdin.buffer.readline().split()]
            if len(ports) != (2 if a.prefix else 1) or not all(0 < port <= 65535 for port in ports):
                raise ValueError("invalid forwarder ports")
            forwarded_port = ports[0]
            if a.prefix:
                forwarded_folder_port = ports[1]
        except ValueError as e:
            p.error(str(e))

    events = []
    wake = threading.Event()

    def on_signal(signum, _frame):
        events.append(signum)
        wake.set()

    for s in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
        signal.signal(s, on_signal)

    try:
        h = Harness(a.web_root, a.bin_dir, a.dogfood, tcp=tcp, board=a.board, api=a.api, edit=not a.no_edit,
                    forwarded_port=forwarded_port, forwarded_folder_port=forwarded_folder_port)
    except (RuntimeError, OSError, ValueError) as e:
        print(f"harness: {e}", file=sys.stderr)
        return 1
    try:
        h.start()
    except (RuntimeError, OSError) as e:
        print(f"harness: {e}", file=sys.stderr)
        h.stop()
        return 1
    print(json.dumps(h.info()), flush=True)
    if a.dogfood:
        print(f"harness: ssh -L {h.caddy_addr[0]}:{h.caddy_addr[1]}:{h.caddy_sock} <this host>, then open {h.public_origin}; "
              f"logs in {h.root}; kill -HUP {os.getpid()} restarts wb-web", file=sys.stderr)
    else:
        def watch_stdin():
            # Unbuffered: a daemon thread blocked in sys.stdin.buffer holds its lock, and the
            # interpreter then aborts at exit after a SIGTERM.
            for line in open(sys.stdin.fileno(), "rb", buffering=0, closefd=False):
                text = line.strip().decode(errors="replace")
                if text:
                    events.append(text)
                    wake.set()
            events.append(signal.SIGTERM)
            wake.set()

        threading.Thread(target=watch_stdin, daemon=True).start()

    status = 0
    stopped = {"hub": False, "edit": False}

    def event(kind, what):
        print(json.dumps({"event": kind, "what": what}), flush=True)

    def control(line):
        """One stdin control line; returns False when the harness must exit with status 1."""
        nonlocal status
        words = line.split(None, 1)
        verb, rest = words[0], (words[1] if len(words) > 1 else "")
        procs = {"hub": (lambda: h.stop_proc(h.hub), h.start_hub)}
        if "editSocket" in h.web_config:
            procs["edit"] = (h.stop_edit, h.start_edit)
        if verb in ("stop", "start", "restart") and rest in procs:
            stop, start = procs[rest]
            try:
                if verb != "start":
                    stop()
                    stopped[rest] = True
                    if verb == "stop":
                        if rest == "hub":
                            print("harness: wb-hub stopped", file=sys.stderr, flush=True)
                        event("stopped", rest)
                        return True
                start()
                stopped[rest] = False
                if rest == "hub":
                    print("harness: wb-hub started", file=sys.stderr, flush=True)
                event("started" if verb == "start" else "restarted", rest)
            except RuntimeError as e:
                print(f"harness: {e}\n{h.log_tail(rest)}", file=sys.stderr, flush=True)
                status = 1
                return False
            return True
        if verb == "board" and rest:
            try:
                event("board", h.seed_board(rest))
            except (OSError, ValueError) as e:
                event("error", f"board {rest}: {e}")
            return True
        if verb == "brain" and rest:
            try:
                config = None if rest == "off" else json.loads(rest)
                if rest != "off" and (not isinstance(config, dict) or config.keys() - {"acknowledgeTokenFile", "cardsUrl"} != {"url", "tokenFile"}
                                      or not all(isinstance(v, str) and v for v in config.values())):
                    raise ValueError('brain expects {"url": "...", "tokenFile": "..."} or off')
                h.set_brain(config)
                event("restarted", "brain")
            except (OSError, RuntimeError, ValueError) as e:
                print(f"harness: could not configure brain: {e}\n{h.log_tail('web')}", file=sys.stderr, flush=True)
                event("error", "brain")
            return True
        event("error", line)
        return True

    try:
        while True:
            wake.wait(0.5)
            wake.clear()
            while events:
                ev = events.pop(0)
                if isinstance(ev, str):
                    if not control(ev):
                        return status
                    continue
                if ev != signal.SIGHUP:
                    return status
                try:
                    h.restart_web()
                    print("harness: wb-web restarted", file=sys.stderr)
                except RuntimeError as e:
                    print(f"harness: {e}\n{h.log_tail('web')}", file=sys.stderr)
                    status = 1
                    return status
            services = [("wb-hub", "hub", h.hub), ("edwind", "edit", h.edit),
                        ("wb-web", "web", h.web), ("caddy", "caddy", h.caddy)]
            if h.folder:
                services.extend((("folder wb-hub", None, h.folder.hub), ("folder wb-web", None, h.folder.web)))
            for name, key, proc in services:
                if proc is None or stopped.get(key):
                    continue
                if proc.poll() is not None:
                    print(f"harness: {name} exited with {proc.returncode}", file=sys.stderr)
                    status = 1
                    return status
    finally:
        h.stop()


if __name__ == "__main__":
    sys.exit(main())

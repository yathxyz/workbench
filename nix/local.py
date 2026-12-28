"""Start a private Workbench on this machine; print and open its one-time sign-in URL."""

import argparse
import asyncio
from contextlib import ExitStack
import errno
import ipaddress
import json
import os
from pathlib import Path
import pwd
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import sys
from urllib.parse import urlsplit

# -I deliberately ignores both the working directory and user Python modules.
LIBEXEC = Path(__file__).absolute().parent
sys.path.insert(0, str(LIBEXEC))
from local_dirs import local_dirs

STARTUP_TIMEOUT = 45
PROBE_TIMEOUT = 3


# Start with a login identity and an allowlist, not the caller's entire environment.
PASS_ENV = ("PATH", "LANG", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LOCALE_ARCHIVE",
            "TERMINFO_DIRS", "TZ", "TZDIR", "NIX_PATH", "NIX_PROFILES", "XDG_CONFIG_DIRS",
            "XDG_DATA_DIRS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME")


def configs(args, dirs, listen, origin, credentials, env):
    state, home = dirs.state, Path(env["HOME"])
    hub, web, edit = (str(dirs.runtime / (name + ".sock")) for name in ("hub", "web", "edit"))
    notes = state / "notes"
    child = {"passEnv": list(PASS_ENV), "setEnv": {
        "__NIXOS_SET_ENVIRONMENT_DONE": "1", "WB_SOCKET": web, "WB_EDIT_SOCK": edit,
        "EDITOR": "wb edit --wait", "VISUAL": "wb edit --wait"}}
    hub_cfg = {"socket": hub, "stateDir": state / "hub", "host": args.host, "child": child,
               "shells": [{"name": "bash", "paths": [shutil.which("bash")], "args": ["-i"]}],
               "defaultShell": "bash"}
    if args.agents:
        fd = os.open(args.agents, os.O_RDONLY | os.O_NONBLOCK)
        with os.fdopen(fd) as agents:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("--agents must be a regular JSON file")
            hub_cfg["agents"] = json.load(agents)
    edit_cfg = {"socket": edit, "hubSocket": hub, "webSocket": web, "stateDir": state / "edit",
                "configDir": state / "edwin-config", "notesDir": notes, "host": args.host,
                "writablePaths": [home, notes], "refusePaths": [home / p for p in
                    (".ssh", ".config/systemd", ".local/share/systemd")]}
    if args.agent_hub_url:
        # edwind protects its own agentHub.tokenFile from editor reads.
        edit_cfg["agentHub"] = {"url": args.agent_hub_url, "tokenFile": args.agent_hub_token_file,
                                "steer": args.agent_hub_steer}
    web_cfg = {"listen": listen, "publicOrigin": origin, "localSecretFile": credentials,
               "socket": web, "hubSocket": hub,
               "editSocket": edit, "stateDir": state / "web", "host": args.host, "notesDir": notes,
               "boardsDir": state / "boards", "webRoot": os.environ["WB_WEB_ROOT"],
               "edwinWebRoot": os.environ["WB_EDWIN_WEB_ROOT"]}
    if args.brain_url:
        # wb-web reads the token from this path itself, as with the module's credential file.
        web_cfg["brain"] = {"url": args.brain_url, "tokenFile": args.brain_token_file}
        if args.brain_cards_url:
            web_cfg["brain"]["cardsUrl"] = args.brain_cards_url
        edit_cfg["refusePaths"].append(args.brain_token_file)  # keep it out of editor buffers
    for name, cfg in (("wb-hub", hub_cfg), ("edwind", edit_cfg), ("wb-web", web_cfg)):
        dirs.runtime_file(name + ".json", json.dumps(cfg, default=os.fspath))


def service_url(value, name):
    """An HTTP(S) base URL without credentials, query or fragment (wb-web's brain.url rule)."""
    scheme, sep, rest = value.partition("://")
    authority = rest.split("/", 1)[0]
    if (not sep or scheme.lower() not in ("http", "https") or not authority or "@" in authority
            or any(c in value for c in "\\?#") or any(c.isspace() or not c.isprintable() for c in value)):
        raise ValueError(f"{name} must be an absolute HTTP(S) base URL without credentials, query, or fragment")
    try:
        parts = urlsplit(value)
        parts.port
    except ValueError:
        raise ValueError(f"{name} has an invalid host or port") from None
    if not parts.hostname:
        raise ValueError(f"{name} must name a host")
    return value


def is_loopback(url):
    host = urlsplit(url).hostname or ""
    try:
        return host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def token_file(path, name):
    """Check a token file by its metadata only; the launcher never opens it.

    The daemons reopen the path later, so this guards against mistakes; it is not a guarantee.
    """
    parts = path.split("/")
    if not path.startswith("/") or path.endswith("/") or "" in parts[1:]:
        raise ValueError(f"{name} must be an absolute path without a trailing slash or empty component")
    try:
        info = os.lstat(path)
        parent = os.stat(os.path.dirname(path))
    except OSError as e:
        raise ValueError(f"{name} {path}: {e.strerror}") from None
    if stat.S_ISLNK(info.st_mode):
        raise ValueError(f"{name} {path} is a symlink; give the file itself")
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(f"{name} {path} is not a regular file")
    if info.st_uid != os.geteuid():
        raise ValueError(f"{name} {path} is not owned by the current user")
    if info.st_mode & 0o066:
        raise ValueError(f"{name} {path} is readable or writable by group or others; chmod 600 it")
    if parent.st_mode & 0o022 and not parent.st_mode & stat.S_ISVTX:
        raise ValueError(f"{name} {path} is in a directory others can write to")
    return path


def check_services(args):
    for name, url, token in (("--brain", "brain_url", "brain_token_file"),
                             ("--agent-hub", "agent_hub_url", "agent_hub_token_file")):
        if (getattr(args, url) is None) != (getattr(args, token) is None):
            raise ValueError(f"{name}-url and {name}-token-file must be given together")
        if getattr(args, url) is not None:
            setattr(args, url, service_url(getattr(args, url), name + "-url"))
            setattr(args, token, token_file(getattr(args, token), name + "-token-file"))
    if args.agent_hub_url and urlsplit(args.agent_hub_url).scheme.lower() != "https" \
            and not is_loopback(args.agent_hub_url):
        raise ValueError("--agent-hub-url must use HTTPS unless its host is loopback (edwind's rule)")
    if args.brain_allow_http and not args.brain_url:
        raise ValueError("--brain-allow-http needs --brain-url")
    if args.brain_cards_url:
        if not args.brain_url:
            raise ValueError("--brain-cards-url needs --brain-url")
        args.brain_cards_url = service_url(args.brain_cards_url, "--brain-cards-url")
    for name, url in (("--brain-url", args.brain_url), ("--brain-cards-url", args.brain_cards_url)):
        if not url or urlsplit(url).scheme.lower() == "https" or is_loopback(url):
            continue
        if not args.brain_allow_http:
            raise ValueError(f"{name} uses plain HTTP to a non-loopback host, which sends the token "
                             "in clear; use HTTPS, or --brain-allow-http on a trusted network")
        print("workbench-local: warning: the Brain token goes over plain HTTP to "
              f"{urlsplit(url).hostname}", file=sys.stderr)
    if args.agent_hub_steer and not args.agent_hub_url:
        raise ValueError("--agent-hub-steer needs --agent-hub-url")


async def waiting_for(ip, port, authority, session):
    # One HTTP/1.0 request: the response body ends at EOF (no chunked framing).
    reader, writer = await asyncio.open_connection(str(ip), port)
    try:
        writer.write((f"GET /api/info HTTP/1.0\r\nHost: {authority}\r\n"
                      f"Cookie: wb-local={session}\r\nConnection: close\r\n\r\n").encode("ascii"))
        await writer.drain()
        headers = await reader.readuntil(b"\r\n\r\n")
        if headers.split(b" ", 2)[1] != b"200":
            raise RuntimeError("wb-web refused its local readiness probe")
        info = json.loads(await reader.read())
        if info["hub"]["status"] != "up":
            return "wb-hub"
        return None if info["editUp"] else "edwind"
    finally:
        writer.close()


async def announce(ip, port, authority, session, url, handoff, deadline):
    loop = asyncio.get_running_loop()
    component = "wb-web"
    while loop.time() < deadline:
        try:
            async with asyncio.timeout_at(min(deadline, loop.time() + PROBE_TIMEOUT)):
                component = await waiting_for(ip, port, authority, session)
        except (TimeoutError, ConnectionError, asyncio.IncompleteReadError):
            component = "wb-web"
        if component is None:
            print(url, flush=True)  # Only the owner's stdout receives the one-time link.
            if handoff:
                # Never put the key in an opener/browser command line or its logs.
                try:
                    subprocess.Popen(["xdg-open", handoff.as_uri()], start_new_session=True,
                                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL)
                except OSError:
                    print("Could not open a browser; use the printed URL.", file=sys.stderr)
            return
        await asyncio.sleep(min(0.1, max(0, deadline - loop.time())))
    raise RuntimeError(f"startup timed out waiting for {component}")


async def serve(args, dirs, env, deadline):
    ip = args.listen_address
    family = socket.AF_INET if ip.version == 4 else socket.AF_INET6
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    children = {}
    startup = None
    try:
        with ExitStack() as listeners:
            primary = listeners.enter_context(socket.create_server((str(ip), args.port), family=family))
            port = primary.getsockname()[1]
            other, other_family = ("::1", socket.AF_INET6) if ip.version == 4 else ("127.0.0.1", socket.AF_INET)
            fds = [primary.fileno()]
            try:
                secondary = listeners.enter_context(socket.create_server((other, port), family=other_family))
            except OSError as e:
                absent = e.errno in (errno.EAFNOSUPPORT, errno.EPROTONOSUPPORT) or e.errno == errno.EADDRNOTAVAIL and other == '::1'
                if not absent:
                    raise OSError(f"cannot reserve loopback address {other} on port {port}: {e.strerror}") from e
            else:
                fds.append(secondary.fileno())
            ip_host = str(ip) if ip.version == 4 else f"[{ip}]"
            listen = f"{ip_host}:{port}"
            # Cookies do not isolate ports. Even a reused fixed port gets a new host.
            host = f"wb-{secrets.token_hex(16)}.localhost"
            authority = host if port == 80 else f"{host}:{port}"
            origin = f"http://{authority}"
            bootstrap, session = secrets.token_hex(32), secrets.token_hex(32)
            credentials = dirs.secret_file(f"{bootstrap}\n{session}\n")
            configs(args, dirs, listen, origin, credentials, env)
            url = f"{origin}/.workbench/login?key={bootstrap}"
            handoff = None if args.no_open else dirs.runtime_file(
                "open.html", '<!doctype html><meta name="referrer" content="no-referrer">'
                f'<script>location.replace({json.dumps(url)})</script>')
            # Keep the kernel-chosen address reserved until wb-web owns it; no probe/rebind race.
            sender, receiver = socket.socketpair()
            with sender, receiver:
                socket.send_fds(sender, [b"L"], fds)
                for name in ("wb-hub", "edwind", "wb-web"):
                    web = name == "wb-web"
                    try:
                        async with asyncio.timeout_at(deadline):
                            children[name] = await asyncio.create_subprocess_exec(
                                LIBEXEC / "wb-local-supervisor", str(os.getpid()), name, "--config",
                                dirs.runtime / (name + ".json"),
                                *(["--local", "--listen-stdin"] if web else []), env=env,
                                stdin=receiver if web else asyncio.subprocess.DEVNULL,
                                stdout=sys.stderr, start_new_session=True, pass_fds=(dirs.state_fd,))
                    except TimeoutError:
                        raise RuntimeError(f"startup timed out waiting for {name}") from None
        waits = {asyncio.create_task(p.wait()): name for name, p in children.items()}
        stopped = asyncio.create_task(stop.wait())
        startup = asyncio.create_task(announce(ip, port, authority, session, url, handoff, deadline))
        pending = {*waits, stopped, startup}
        while True:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            if stopped in done:
                return
            for task in done:
                if task in waits:
                    raise RuntimeError(f"{waits[task]} exited ({task.result()})")
                task.result()  # propagate any readiness error
    finally:
        if startup is not None:
            startup.cancel()
            await asyncio.gather(startup, return_exceptions=True)
        for p in reversed(children.values()):
            if p.returncode is None:
                p.terminate()
        # Each guardian enforces its own grace and reaps even children in other sessions.
        await asyncio.gather(*(p.wait() for p in children.values()))


def main():
    os.umask(0o077)
    user = pwd.getpwuid(os.getuid())
    home = Path(os.environ.get("HOME") or user.pw_dir).absolute()
    state_home = Path(os.environ.get("XDG_STATE_HOME") or home / ".local/state")
    parser = argparse.ArgumentParser(prog="workbench-local", description=__doc__)
    parser.add_argument("--state-dir", type=Path, default=state_home / "workbench-local",
                        help="private persistent directory (default: $XDG_STATE_HOME/workbench-local)")
    parser.add_argument("--host", default=socket.gethostname(), help="logical host / board file name")
    parser.add_argument("--listen-address", type=ipaddress.ip_address, default="127.0.0.1",
                        help="primary loopback address (default: 127.0.0.1); the other family is also reserved")
    parser.add_argument("--port", type=int, default=0, help="HTTP port (default: a free port)")
    parser.add_argument("--no-open", action="store_true", help="print the link without opening a browser")
    parser.add_argument("--agents", type=Path, help="JSON object of optional hub agent definitions")
    parser.add_argument("--brain-url", metavar="URL",
                        help="Brain HTTP(S) base URL for Workbench's Tasks and Records views; "
                             "HTTPS, or HTTP to a loopback host unless --brain-allow-http")
    parser.add_argument("--brain-token-file", metavar="FILE",
                        help="absolute path of your own Brain bearer token file, mode 600 or 400, not a "
                             "symlink; wb-web reads it, the launcher does not")
    parser.add_argument("--brain-cards-url", metavar="URL",
                        help="base URL of the second brain's helper `cards`, for Review; the same token "
                             "and the same rule for HTTP")
    parser.add_argument("--brain-allow-http", action="store_true",
                        help="allow plain HTTP to a non-loopback Brain (the token travels in clear); "
                             "only on a trusted network")
    parser.add_argument("--agent-hub-url", metavar="URL",
                        help="Workbench API URL for Edwin's agent-session views (edwind agentHub); "
                             "HTTPS, or HTTP to a loopback host")
    parser.add_argument("--agent-hub-token-file", metavar="FILE",
                        help="absolute path of your own agent hub token file, mode 600 or 400, not a "
                             "symlink; edwind reads it")
    parser.add_argument("--agent-hub-steer", action="store_true",
                        help="let Edwin steer agent-hub sessions, including answering permission requests")
    args = parser.parse_args()
    try:
        check_services(args)
    except ValueError as e:
        parser.error(str(e))
    if str(args.listen_address) not in ("127.0.0.1", "::1"):
        parser.error("--listen-address must be a localhost loopback address: 127.0.0.1 or ::1")
    if not 0 <= args.port <= 65535:
        parser.error("--port must be in 0..65535")
    env = {k: os.environ[k] for k in (*PASS_ENV, "RUST_LOG") if k in os.environ}
    env.update(HOME=str(home), USER=user.pw_name, LOGNAME=user.pw_name)

    async def run():
        deadline = asyncio.get_running_loop().time() + STARTUP_TIMEOUT
        with local_dirs(args.state_dir.expanduser()) as dirs:
            await serve(args, dirs, env, deadline)
    asyncio.run(run())


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as e:
        sys.exit(f"workbench-local: {e}")

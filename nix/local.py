"""Foreground Workbench on a trusted single-user Linux machine (nix run)."""

import argparse
import asyncio
import fcntl
import http.client
import ipaddress
import json
import os
from pathlib import Path
import pwd
import shutil
import signal
import socket
import sys
import tempfile


# Start with a login identity and an allowlist, not the caller's entire environment.
PASS_ENV = ("PATH", "LANG", "LC_ALL", "LC_CTYPE", "LC_COLLATE", "LOCALE_ARCHIVE",
            "TERMINFO_DIRS", "TZ", "TZDIR", "NIX_PATH", "NIX_PROFILES", "XDG_CONFIG_DIRS",
            "XDG_DATA_DIRS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME")


def configs(args, runtime, listen, origin, env):
    state, home = args.state_dir, Path(env["HOME"])
    hub, web, edit = (str(runtime / (name + ".sock")) for name in ("hub", "web", "edit"))
    notes = state / "notes"
    for sub in ("boards", "notes", "hub", "web", "edit", "edwin-config"):
        (state / sub).mkdir(mode=0o700, exist_ok=True)
    child = {"passEnv": list(PASS_ENV), "setEnv": {
        "__NIXOS_SET_ENVIRONMENT_DONE": "1", "WB_SOCKET": web, "WB_EDIT_SOCK": edit,
        "EDITOR": "wb edit --wait", "VISUAL": "wb edit --wait"}}
    hub_cfg = {"socket": hub, "stateDir": state / "hub", "host": args.host, "child": child,
               "shells": [{"name": "bash", "paths": [shutil.which("bash")], "args": ["-i"]}],
               "defaultShell": "bash"}
    if args.agents:
        hub_cfg["agents"] = json.loads(args.agents.read_text())
    edit_cfg = {"socket": edit, "hubSocket": hub, "webSocket": web, "stateDir": state / "edit",
                "configDir": state / "edwin-config", "notesDir": notes, "host": args.host,
                "writablePaths": [home, notes], "refusePaths": [home / p for p in
                    (".ssh", ".config/systemd", ".local/share/systemd")]}
    web_cfg = {"listen": listen, "publicOrigin": origin, "socket": web, "hubSocket": hub,
               "editSocket": edit, "stateDir": state / "web", "host": args.host, "notesDir": notes,
               "boardsDir": state / "boards", "webRoot": os.environ["WB_WEB_ROOT"],
               "edwinWebRoot": os.environ["WB_EDWIN_WEB_ROOT"]}
    for name, cfg in (("wb-hub", hub_cfg), ("edwind", edit_cfg), ("wb-web", web_cfg)):
        (runtime / (name + ".json")).write_text(json.dumps(cfg, default=os.fspath))


def ready(ip, port):
    # The reserved listener can queue this request even while wb-web is loading its assets.
    conn = http.client.HTTPConnection(str(ip), port)
    try:
        conn.request("GET", "/api/info")
        res = conn.getresponse()
        if res.status != 200:
            raise RuntimeError(f"wb-web readiness: HTTP {res.status}")
        info = json.load(res)
        return info["hub"]["status"] == "up" and info["editUp"]
    finally:
        conn.close()


async def announce(ip, port, origin):
    while not await asyncio.to_thread(ready, ip, port):
        await asyncio.sleep(0.1)
    print(origin + "/", flush=True)


async def serve(args, runtime, env):
    ip = args.listen_address
    family = socket.AF_INET if ip.version == 4 else socket.AF_INET6
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    children = {}
    startup = None
    try:
        with socket.create_server((str(ip), args.port), family=family) as listener:
            port = listener.getsockname()[1]
            host = str(ip) if ip.version == 4 else f"[{ip}]"
            listen = f"{host}:{port}"
            origin = "http://" + (host if port == 80 else listen)
            configs(args, runtime, listen, origin, env)
            # Keep the kernel-chosen address reserved until wb-web owns it; no probe/rebind race.
            sender, receiver = socket.socketpair()
            with sender, receiver:
                socket.send_fds(sender, [b"L"], [listener.fileno()])
                for name in ("wb-hub", "edwind", "wb-web"):
                    web = name == "wb-web"
                    children[name] = await asyncio.create_subprocess_exec(
                        name, "--config", runtime / (name + ".json"),
                        *(["--local", "--listen-stdin"] if web else []), env=env,
                        stdin=receiver if web else asyncio.subprocess.DEVNULL,
                        stdout=sys.stderr, start_new_session=True)
        waits = {asyncio.create_task(p.wait()): name for name, p in children.items()}
        stopped = asyncio.create_task(stop.wait())
        startup = asyncio.create_task(announce(ip, port, origin))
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
        try:
            async with asyncio.timeout(15):  # hub's snapshot + kill grace is eight seconds
                await asyncio.gather(*(p.wait() for p in children.values()))
        except TimeoutError:
            for p in children.values():
                if p.returncode is None:
                    p.kill()
            await asyncio.gather(*(p.wait() for p in children.values()))


def main():
    user = pwd.getpwuid(os.getuid())
    home = Path(os.environ.get("HOME") or user.pw_dir).resolve()
    state_home = Path(os.environ.get("XDG_STATE_HOME") or home / ".local/state")
    parser = argparse.ArgumentParser(prog="workbench-local", description=__doc__)
    parser.add_argument("--state-dir", type=Path, default=state_home / "workbench-local",
                        help="private persistent directory (default: $XDG_STATE_HOME/workbench-local)")
    parser.add_argument("--host", default=socket.gethostname(), help="logical host / board file name")
    parser.add_argument("--listen-address", type=ipaddress.ip_address, default="127.0.0.1",
                        help="loopback IP literal; never publish this listener via a proxy")
    parser.add_argument("--port", type=int, default=8090, help="HTTP port; 0 chooses a free port")
    parser.add_argument("--agents", type=Path, help="JSON object of optional hub agent definitions")
    args = parser.parse_args()
    if not args.listen_address.is_loopback or getattr(args.listen_address, "scope_id", None):
        parser.error("--listen-address must be a loopback IP literal")
    if not 0 <= args.port <= 65535:
        parser.error("--port must be in 0..65535")
    args.state_dir = args.state_dir.expanduser().resolve()
    args.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = {k: os.environ[k] for k in (*PASS_ENV, "RUST_LOG") if k in os.environ}
    env.update(HOME=str(home), USER=user.pw_name, LOGNAME=user.pw_name)
    fd = os.open(args.state_dir, os.O_DIRECTORY | os.O_RDONLY)
    try:
        meta = os.fstat(fd)
        if meta.st_uid != os.getuid() or meta.st_mode & 0o077:
            parser.error("--state-dir must be private (mode 0700) and owned by the current user")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.error("another local Workbench is using this state directory")
        with tempfile.TemporaryDirectory(prefix="wb-", dir=os.environ.get("XDG_RUNTIME_DIR") or None) as run:
            asyncio.run(serve(args, Path(run).resolve(), env))
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as e:
        sys.exit(f"workbench-local: {e}")

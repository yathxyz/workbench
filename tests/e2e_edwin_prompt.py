#!/usr/bin/env python3
"""Exercise released Edwin and Workbench over the real loopback /v1 API.

Usage: python3 tests/e2e_edwin_prompt.py EDWIN_STORE WORKBENCH_STORE [--fake-acp EXE]
The fake agent defaults to wb-fake-acp on PATH (the flake's fake-acp output).
"""

import argparse
from contextlib import ExitStack, closing
import errno
import fcntl
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import pty
import re
import secrets
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time


LOOPBACK = "127.0.0.1"
HOST = "edwin-e2e"
TIMEOUT = 15
PROMPTS = ("edwin-normal", "edwin-lost-reply", "edwin-restart")
CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
OSC = re.compile(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")


def require(condition, error):
    if not condition:
        raise RuntimeError(error)


def wait_for(check, description, pump=time.sleep):
    deadline = time.monotonic() + TIMEOUT
    while True:
        result = check()
        if result:
            return result
        require(time.monotonic() < deadline, f"timed out waiting for {description}")
        pump(0.05)


def private_file(path, data):
    path.write_text(data)
    path.chmod(0o600)
    return str(path)


def lines(path):
    return path.read_bytes().splitlines() if path.exists() else []


def stop(proc):
    if proc.poll() is None:
        os.killpg(proc.pid, signal.SIGTERM)
        try:
            proc.wait(timeout=10)  # let wb-hub shut down its ACP child
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()


def request(port, method, path, headers=None, body=None):
    with closing(http.client.HTTPConnection(LOOPBACK, port, timeout=TIMEOUT)) as conn:
        conn.request(method, path, body=body, headers=headers or {})
        with conn.getresponse() as resp:
            return resp.status, resp.read()


class Proxy(ThreadingHTTPServer):
    """Forward to the release API, including its registry SSE stream."""

    def __init__(self, api):
        super().__init__((LOOPBACK, 0), Relay)
        self.api = api
        self.trace = []
        self.lock = threading.Lock()

    def record(self, method, path, body, status, reply, drop):
        with self.lock:
            dropped = drop and not any(r[5] and r[2] == body for r in self.trace)
            self.trace.append((method, path, body, status, reply, dropped))
            return dropped

    def records(self):
        with self.lock:
            return self.trace.copy()


class Relay(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def forward(self):
        self.connection.settimeout(TIMEOUT)
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        headers = {k: self.headers[k] for k in ("Authorization", "Content-Type", "Accept", "Last-Event-ID")
                   if k in self.headers}
        with closing(http.client.HTTPConnection(LOOPBACK, self.server.api, timeout=TIMEOUT)) as conn:
            try:
                conn.request(self.command, self.path, body=body or None, headers=headers)
                with conn.getresponse() as resp:
                    mime = resp.getheader("Content-Type", "")
                    if mime.startswith("text/event-stream"):
                        self.send_response(resp.status)
                        self.send_header("Content-Type", mime)
                        self.end_headers()
                        while chunk := resp.read1(65536):
                            self.wfile.write(chunk)
                        return
                    reply = resp.read()
                    drop = (self.command == "POST" and self.path.endswith("/prompt")
                            and resp.status == 200 and any(p.encode() in body for p in PROMPTS[1:]))
                    if self.server.record(self.command, self.path, body, resp.status, reply, drop):
                        # Send no status line or headers after the completed upstream request.
                        self.connection.shutdown(socket.SHUT_RDWR)
                        return
                    self.send_response(resp.status)
                    self.send_header("Content-Type", mime)
                    self.send_header("Content-Length", str(len(reply)))
                    self.end_headers()
                    self.wfile.write(reply)
            except (OSError, http.client.HTTPException) as exc:
                self.server.record(self.command, self.path, body, None, repr(exc).encode(), False)

    do_GET = do_POST = forward


class Edwin:
    def __init__(self, stack, binary, root, env):
        self.fd, slave = pty.openpty()
        stack.callback(os.close, self.fd)
        self.output = bytearray()
        self.replies = {
            b"\x1b]11;?\x1b\\": b"\x1b]11;rgb:0000/0000/0000\x1b\\",
            b"\x1b[?u": b"\x1b[?1u",
            b"\x1b[?996n": b"\x1b[?997;1n",
            b"\x1b[c": b"\x1b[?1;2c",
        }
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 180, 0, 0))
            # Edwin opens /dev/tty. Acquire it after setsid, without a preexec_fn in the proxy's threaded process.
            ctty = "import fcntl, os, sys, termios; fcntl.ioctl(0, termios.TIOCSCTTY, 0); os.execv(sys.argv[1], sys.argv[1:])"
            self.proc = subprocess.Popen([sys.executable, "-c", ctty, binary, "-nw"], cwd=root, env=env,
                                         stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            stack.callback(stop, self.proc)
        finally:
            os.close(slave)

    def pump(self, delay):
        if not select.select([self.fd], [], [], delay)[0]:
            return
        try:
            data = os.read(self.fd, 65536)
        except OSError as exc:
            if exc.errno != errno.EIO:
                raise
            time.sleep(delay)
            return
        self.output.extend(data)
        for query, answer in tuple(self.replies.items()):
            if query in self.output:
                del self.replies[query]
                self.keys(answer)

    def keys(self, data):
        os.write(self.fd, data.encode() if isinstance(data, str) else data)

    def text(self, start=0):
        return CSI.sub(b"", OSC.sub(b"", self.output[start:])).decode(errors="replace")

    def see(self, text, start=0):
        def check():
            require(self.proc.poll() is None, f"Edwin exited with {self.proc.returncode}")
            return text in self.text(start)
        wait_for(check, f"Edwin screen text {text!r}", self.pump)

    def command(self, name):
        mark = len(self.output)
        # Kitty modified key encoding for M-x, in both Emacs and Evil modes.
        self.keys(b"\x1b[120;3u")
        self.see("M-x", mark)
        self.keys(name + "\r")
        return mark


class Run:
    def __init__(self, stack, args, root, fake):
        self.stack, self.args, self.root, self.fake = stack, args, root, fake
        self.edwin = None
        self.proxy = None
        self.trace_start = 0
        self.acp = root / "fake.jsonl"
        self.hub_state = root / "hub-state"
        self.token = secrets.token_hex(32)
        self.env = {k: os.environ[k] for k in ("PATH", "LANG", "LOCALE_ARCHIVE", "TERMINFO_DIRS", "USER", "LOGNAME")
                    if k in os.environ}
        for key, name in (("HOME", "home"), ("XDG_CONFIG_HOME", "config"), ("XDG_STATE_HOME", "state"),
                          ("XDG_DATA_HOME", "data"), ("XDG_CACHE_HOME", "cache"), ("XDG_RUNTIME_DIR", "run")):
            path = root / name
            path.mkdir(mode=0o700)
            self.env[key] = str(path)
        self.env.update(TERM="xterm-256color", TMPDIR=str(root), HOSTNAME=HOST)

    def spawn(self, binary, config):
        path = self.root / (binary + ".json")
        path.write_text(json.dumps(config))
        with (self.root / (binary + ".log")).open("wb") as log:
            proc = subprocess.Popen([self.args.workbench / "bin" / binary, "--config", path],
                                    cwd=self.root, env=self.env, stdout=log, stderr=log,
                                    stdin=subprocess.DEVNULL, start_new_session=True)
        self.stack.callback(stop, proc)
        return proc

    def api_request(self, path):
        return request(self.api, "GET", path, {"Authorization": f"Bearer {self.token}"})

    def api_json(self, path):
        status, body = self.api_request(path)
        require(status == 200, f"Workbench GET {path} returned {status} {body!r}")
        return json.loads(body)

    def start_services(self):
        hub_sock, web_sock = (self.root / "run" / name for name in ("hub.sock", "web.sock"))
        bash = shutil.which("bash")
        require(bash is not None, "bash not found on PATH")
        hub = self.spawn("wb-hub", {
            "socket": str(hub_sock), "stateDir": str(self.hub_state), "host": HOST,
            "shells": [{"name": "bash", "paths": [bash], "args": ["-i"]}], "defaultShell": "bash",
            "child": {},
            "agents": {"stub": {"label": "Stub", "argv": [self.fake, "--record", str(self.acp)], "env": {}}},
        })
        wait_for(lambda: hub_sock.exists() or hub.poll() is not None, "wb-hub socket")
        require(hub.poll() is None, f"wb-hub exited with {hub.returncode}")
        for name in ("boards", "notes"):
            (self.root / name).mkdir()
        secret = private_file(self.root / "proxy-secret", secrets.token_hex(32) + "\n")
        self.token_file = private_file(self.root / "api-token", self.token + "\n")
        with socket.create_server((LOOPBACK, 0)) as public, socket.create_server((LOOPBACK, 0)) as api:
            public_addr = f"{LOOPBACK}:{public.getsockname()[1]}"
            self.api = api.getsockname()[1]
        web = self.spawn("wb-web", {
            "listen": public_addr, "publicOrigin": "http://" + public_addr, "trustedProxy": LOOPBACK,
            "proxySecretFile": secret, "socket": str(web_sock), "hubSocket": str(hub_sock),
            "stateDir": str(self.root / "web-state"), "webRoot": str(Path(__file__).resolve().parents[1] / "web"),
            "boardsDir": str(self.root / "boards"), "notesDir": str(self.root / "notes"), "host": HOST,
            "api": {"listen": f"{LOOPBACK}:{self.api}", "clients": {
                "local": {"tokenFile": self.token_file, "scopes": ["read", "control"], "host": HOST},
            }},
        })

        def ready():
            require(web.poll() is None, f"wb-web exited with {web.returncode}")
            try:
                status, body = self.api_request("/v1/info")
            except ConnectionRefusedError:
                return None
            require(status == 200, f"Workbench GET /v1/info returned {status} {body!r}")
            info = json.loads(body)
            return body if info["hub"]["status"] == "up" else None

        raw = wait_for(ready, "Workbench /v1/info hub status up")
        require(json.loads(raw).get("promptDelivery") == "idempotency-key-v1", f"Workbench /v1/info: {raw!r}")
        return f"Workbench GET /v1/info HTTP 200 {raw!r}"

    def launch(self):
        self.edwin = Edwin(self.stack, self.args.edwin / "bin" / "edwin", self.root, self.env)
        self.edwin.see("Welcome to Edwin")
        return self.edwin

    def configure(self):
        self.proxy = Proxy(self.api)
        self.stack.callback(self.proxy.server_close)
        thread = threading.Thread(target=self.proxy.serve_forever, daemon=True)
        thread.start()
        self.stack.callback(thread.join)
        self.stack.callback(self.proxy.shutdown)
        config = Path(self.env["XDG_CONFIG_HOME"]) / "edwin"
        config.mkdir(mode=0o700)
        url = f"http://{LOOPBACK}:{self.proxy.server_port}"
        (config / "edit.json").write_text(json.dumps({
            "agentHub": {"url": url, "tokenFile": self.token_file, "steer": True},
        }))
        (config / "init.scm").write_text("(set! brain-program #f)\n")
        self.launch()
        return f"isolated HOME/XDG directories; edit.json agentHub.url={url}; screen b'Welcome to Edwin'"

    def start_session(self):
        e = self.edwin
        mark = e.command("agent-sessions")
        e.see("Agent Sessions", mark)
        listed = self.proxy.records()
        require(any(r[:2] == ("GET", "/v1/sessions") and r[3] == 200 for r in listed),
                f"Edwin rendered a list, but did not fetch /v1/sessions: {listed!r}")
        mark = e.command("agent-session-start")
        e.see("Host:", mark)
        e.keys("\r")
        e.see("Agent:", mark)
        e.keys("stub\r")
        e.see(f"Agent directory (on {HOST}):", mark)
        e.keys(str(self.root) + "\r")
        created = self.wait_record(lambda r: r[:2] == ("POST", "/v1/sessions"), "Edwin session creation")
        require(created[3] == 201, f"Edwin POST /v1/sessions: {created!r}")
        result = json.loads(created[4])
        self.sid = result["sid"]
        self.session = f"/v1/sessions/{self.sid}"
        self.epoch = result["session"]["createdAt"]
        wait_for(lambda: any(ev["e"] == "session" for ev in self.events()), "fake ACP setup", e.pump)
        e.see(f"*Agent: {self.sid}*", mark)
        self.trace_start = len(self.proxy.records())
        mark = self.send(PROMPTS[0])
        self.wait_post()
        e.see(f"Prompt sent to {self.sid}", mark)
        return (f"Edwin screen 'Agent Sessions', 'Prompt sent to {self.sid}'; "
                f"proxy GET /v1/sessions=200, POST /v1/sessions=201; {self.sid=} {self.epoch=}")

    def events(self):
        return self.api_json(self.session + "/events")["events"]

    def send(self, text):
        e = self.edwin
        mark = e.command("agent-session-quick-prompt")
        e.see(f"Prompt {self.sid}:", mark)
        e.keys(text + "\r")
        return mark

    def wait_record(self, predicate, description):
        return wait_for(lambda: next((r for r in self.proxy.records()[self.trace_start:] if predicate(r)), None),
                        description, self.edwin.pump)

    def wait_post(self):
        return self.wait_record(lambda r: r[:2] == ("POST", self.session + "/prompt"), "Edwin prompt POST")

    def outbox(self, submission):
        for file in Path(self.env["XDG_STATE_HOME"]).glob("edwin/agent-hub-*/*.json"):
            raw = file.read_bytes()
            if any(i["body"]["submissionId"] == submission for i in json.loads(raw).get("intents", [])):
                return file, raw
        return None

    def proof(self, text, dropped, post):
        method, path, body, status, reply, drop = post
        payload = json.loads(body)
        blocks = [{"type": "text", "text": text}]
        submission = payload.get("submissionId", "")
        require(status == 200 and reply == b"{}" and drop == dropped, f"Workbench prompt POST via proxy: {post!r}")
        require(payload.get("epoch") == self.epoch and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", submission)
                and (payload.get("blocks") == blocks or payload.get("text") == text), f"Edwin prompt POST: {body!r}")
        receipt = f"{self.session}/epochs/{self.epoch}/prompt_receipts/{submission}"
        if dropped:
            row = self.wait_record(lambda r: r[:2] == ("GET", receipt), "Edwin receipt GET")
            require(row[3] == 200 and json.loads(row[4]) == {"accepted": True}, f"Workbench receipt via proxy: {row!r}")
        receipt_status, receipt_body = self.api_request(receipt)
        require(receipt_status == 200 and json.loads(receipt_body) == {"accepted": True},
                f"Workbench GET {receipt}: {receipt_status} {receipt_body!r}")
        ledger = self.hub_state / "acp" / f"{self.sid}.{self.epoch}.prompt-receipts.jsonl"
        wait_for(lambda: any(r == {"state": "delivered", "id": submission} for r in map(json.loads, lines(ledger))),
                 f"hub delivery for {submission}", self.edwin.pump)
        records = [raw for raw in lines(ledger) if json.loads(raw).get("id") == submission]
        states = [json.loads(raw)["state"] for raw in records]
        journal = [ev for ev in self.events() if ev["e"] == "prompt" and ev.get("prompt") == blocks]
        agent = [raw for raw in lines(self.acp) if (msg := json.loads(raw).get("recv", {})).get("method") == "session/prompt"
                 and msg["params"]["prompt"] == blocks]
        posts = [r for r in self.proxy.records()[self.trace_start:] if r[:2] == (method, path)]
        gets = [r for r in self.proxy.records()[self.trace_start:] if r[:2] == ("GET", receipt)]
        evidence = (f"proxy POST={len(posts)} ({'dropped upstream 200' if drop else 'HTTP 200'}) "
                    f"receipt GET={len(gets)}; direct receipt HTTP {receipt_status} {receipt_body!r}; "
                    f"POST {body!r}; ledger {records!r}; journal {journal!r}; fake ACP {agent!r}")
        require(posts == [post] and len(gets) == int(dropped) and states == ["accepted", "dispatching", "delivered"]
                and len(journal) == len(agent) == 1, evidence)
        return evidence

    def normal(self):
        return self.proof(PROMPTS[0], False, self.wait_post())

    def drop_reply(self, text):
        self.trace_start = len(self.proxy.records())
        mark = self.send(text)
        post = self.wait_post()
        require(post[3] == 200 and post[5], f"expected a dropped successful Workbench POST: {post!r}")
        submission = json.loads(post[2])["submissionId"]
        self.edwin.see("retained for retry:", mark)
        outbox = self.outbox(submission)
        require(outbox is not None, f"Edwin did not retain the ambiguous submission {post[2]!r}")
        return post, outbox

    def reconcile(self):
        mark = self.edwin.command("agent-prompt-send")
        self.edwin.see(f"Prompt sent to {self.sid}; draft retained.", mark)

    def lost_reply(self):
        post, (file, pending) = self.drop_reply(PROMPTS[1])
        self.reconcile()
        return self.recovered(PROMPTS[1], post, file, pending)

    def restart(self):
        post, (file, pending) = self.drop_reply(PROMPTS[2])
        old = self.edwin
        old.command("kill-emacs")
        wait_for(lambda: old.proc.poll() is not None, "Edwin to quit", old.pump)
        require(old.proc.returncode == 0, f"Edwin quit with {old.proc.returncode}")
        require(file.read_bytes() == pending, f"Edwin changed the unresolved intent on exit: {file.read_bytes()!r}")
        require(not any("/prompt_receipts/" in r[1] for r in self.proxy.records()[self.trace_start:]),
                "Edwin already requested a receipt before restart")
        e = self.launch()
        mark = e.command("agent-prompt-open")
        e.see("Prompt draft:", mark)
        e.keys(json.loads(pending)["key"] + "\t\r")
        e.see("send checks the hub receipt first.", mark)
        self.reconcile()
        return f"Edwin quit with intent pending, then reopened it from the same home; {self.recovered(PROMPTS[2], post, file, pending)}"

    def recovered(self, text, post, file, pending):
        after = file.read_bytes()
        state = json.loads(after)
        require(state.get("intents") == state.get("targets") == []
                and state.get("acknowledged") == [{"sid": self.sid, "epoch": self.epoch}],
                f"Edwin outbox before {pending!r}, after {after!r}")
        return (f"Edwin screen 'retained for retry:' then 'Prompt sent to {self.sid}; draft retained.'; "
                f"outbox intent cleared; {self.proof(text, True, post)}")

    def diagnostics(self):
        logs = [f"{name}: {lines(self.root / (name + '.log'))[-6:]!r}" for name in ("wb-hub", "wb-web")]
        if self.proxy:
            logs.append(f"proxy tail: {self.proxy.records()[-8:]!r}")
        if self.edwin:
            logs.append(f"Edwin screen tail: {self.edwin.text()[-1200:]!r}; raw PTY: {bytes(self.edwin.output[-600:])!r}")
        return "; ".join(logs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("edwin", type=lambda p: Path(p).resolve())
    parser.add_argument("workbench", type=lambda p: Path(p).resolve())
    parser.add_argument("--fake-acp", help="path to wb-fake-acp from the Workbench flake")
    args = parser.parse_args()
    fake = args.fake_acp or shutil.which("wb-fake-acp")
    if not fake:
        parser.error("set --fake-acp or put wb-fake-acp on PATH")
    with tempfile.TemporaryDirectory(prefix="wb-edwin-", dir="/tmp") as temp, ExitStack() as stack:
        run = Run(stack, args, Path(temp), str(Path(fake).resolve()))
        failed = None
        for number, case in enumerate((run.start_services, run.configure, run.start_session,
                                        run.normal, run.lost_reply, run.restart), 1):
            if failed is not None:
                print(f"FAIL {number}: not run (blocked by case {failed})", flush=True)
                continue
            try:
                print(f"PASS {number}: {case()}", flush=True)
            except (Exception, KeyboardInterrupt) as exc:
                failed = number
                print(f"FAIL {number}: {exc}; {run.diagnostics()}", flush=True)
        return int(failed is not None)


if __name__ == "__main__":
    raise SystemExit(main())

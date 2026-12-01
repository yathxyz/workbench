#!/usr/bin/env python3
"""Exercise released Edwin and Workbench over the real loopback /v1 API.

Usage: python3 tests/e2e_edwin_prompt.py EDWIN_STORE WORKBENCH_STORE [--fake-acp EXE | --real-acp 'ARGV...']
The fake agent defaults to wb-fake-acp on PATH (the flake's fake-acp output).
Real mode uses the caller's login and may contact the agent's provider. It runs cases 1–5.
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
import shlex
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
REAL_WORDS = ("PONG", "PING2")
REAL_PROMPTS = tuple(f"Reply with exactly the word {word} and nothing else. Do not use any tools."
                     for word in REAL_WORDS)
REAL_TIMEOUT = 180
CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
OSC = re.compile(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")


def require(condition, error):
    if not condition:
        raise RuntimeError(error)


def wait_for(check, description, pump=time.sleep, timeout=TIMEOUT):
    deadline = time.monotonic() + timeout
    while True:
        result = check()
        if result:
            require(time.monotonic() <= deadline, f"timed out waiting for {description}")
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

    def __init__(self, api, drop_prompts):
        super().__init__((LOOPBACK, 0), Relay)
        self.api = api
        self.drop_prompts = tuple(p.encode() for p in drop_prompts)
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
                            and resp.status == 200 and any(p in body for p in self.server.drop_prompts))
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
        self.columns = 180
        self.on_pump = None
        self.output = bytearray()
        self.replies = {
            b"\x1b]11;?\x1b\\": b"\x1b]11;rgb:0000/0000/0000\x1b\\",
            b"\x1b[?u": b"\x1b[?1u",
            b"\x1b[?996n": b"\x1b[?997;1n",
            b"\x1b[c": b"\x1b[?1;2c",
        }
        try:
            self.resize(slave)
            # Edwin opens /dev/tty. Acquire it after setsid, without a preexec_fn in the proxy's threaded process.
            ctty = "import fcntl, os, sys, termios; fcntl.ioctl(0, termios.TIOCSCTTY, 0); os.execv(sys.argv[1], sys.argv[1:])"
            self.proc = subprocess.Popen([sys.executable, "-c", ctty, binary, "-nw"], cwd=root, env=env,
                                         stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
            stack.callback(stop, self.proc)
        finally:
            os.close(slave)

    def resize(self, fd):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 32, self.columns, 0, 0))

    def redraw(self):
        # A real size change invalidates Edwin's terminal diff and redraws all visible rows.
        self.columns += 1
        self.resize(self.fd)

    def pump(self, delay):
        if self.on_pump is not None:
            self.on_pump()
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
    def __init__(self, stack, args, root, agent_argv):
        self.stack, self.args, self.root, self.agent_argv = stack, args, root, agent_argv
        self.real = args.real_acp is not None
        self.agent_name = "real" if self.real else "stub"
        self.prompts = REAL_PROMPTS if self.real else PROMPTS
        self.permissions = []
        self.permission_seen = set()
        self.next_event_poll = 0
        self.latest_events = []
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

    def api_request(self, path, method="GET", body=None):
        headers = {"Authorization": f"Bearer {self.token}"}
        if body is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(body)
        return request(self.api, method, path, headers, body)

    def api_json(self, path):
        status, body = self.api_request(path)
        require(status == 200, f"Workbench GET {path} returned {status} {body!r}")
        return json.loads(body)

    def agent_command(self, web_sock):
        if not self.real:
            return [*self.agent_argv, "--record", str(self.acp)]
        # wb-hub rebuilds the ACP child's environment. Restore the caller's login
        # only in that child, not in Edwin, wb-web or wb-hub.
        env = dict(os.environ)
        env.setdefault("HOME", str(Path.home()))
        env["WB_SOCKET"] = str(web_sock)
        env_file = private_file(self.root / "agent-env.json", json.dumps(env))
        exec_agent = (
            "import json, os, sys\n"
            "with open(sys.argv[1]) as f: env = json.load(f)\n"
            "env.update(WB_SESSION=os.environ['WB_SESSION'], PWD=os.getcwd())\n"
            "os.execve(sys.argv[2], sys.argv[2:], env)\n"
        )
        return [sys.executable, "-I", "-c", exec_agent, env_file, *self.agent_argv]

    def start_services(self):
        hub_sock, web_sock = (self.root / "run" / name for name in ("hub.sock", "web.sock"))
        bash = shutil.which("bash")
        require(bash is not None, "bash not found on PATH")
        hub = self.spawn("wb-hub", {
            "socket": str(hub_sock), "stateDir": str(self.hub_state), "host": HOST,
            "shells": [{"name": "bash", "paths": [bash], "args": ["-i"]}], "defaultShell": "bash",
            "child": {},
            "agents": {self.agent_name: {"label": "Real ACP" if self.real else "Stub",
                                         "argv": self.agent_command(web_sock), "env": {}}},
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
        self.proxy = Proxy(self.api, self.prompts[1:])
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
        e.keys(self.agent_name + "\r")
        e.see(f"Agent directory (on {HOST}):", mark)
        cwd = self.root
        if self.real:
            cwd = self.root / "agent-cwd"
            cwd.mkdir(mode=0o700)
        e.keys(str(cwd) + "\r")
        created = self.wait_record(lambda r: r[:2] == ("POST", "/v1/sessions"), "Edwin session creation")
        require(created[3] == 201, f"Edwin POST /v1/sessions: {created!r}")
        result = json.loads(created[4])
        self.sid = result["sid"]
        self.session = f"/v1/sessions/{self.sid}"
        self.epoch = result["session"]["createdAt"]
        if self.real:
            e.on_pump = self.poll_real_events
        wait_for(self.session_ready, "ACP setup", e.pump, REAL_TIMEOUT if self.real else TIMEOUT)
        e.see(f"*Agent: {self.sid}*", mark)
        self.trace_start = len(self.proxy.records())
        mark = self.send(self.prompts[0])
        self.wait_post()
        e.see(f"Prompt sent to {self.sid}", mark)
        return (f"Edwin screen 'Agent Sessions', 'Prompt sent to {self.sid}'; "
                f"proxy GET /v1/sessions=200, POST /v1/sessions=201; {self.sid=} {self.epoch=}")

    def events(self):
        return self.api_json(self.session + "/events")["events"]

    def session_ready(self):
        events = self.poll_real_events() if self.real else self.events()
        for ev in events:
            require(ev["e"] not in ("setup_error", "exit"), f"ACP setup failed: {ev!r}")
        return any(ev["e"] == "session" for ev in events)

    def poll_real_events(self):
        # Poll while driving the PTY, including while the agent is setting up or
        # waiting for a permission answer. Never select any allow option.
        if time.monotonic() < self.next_event_poll:
            return self.latest_events
        self.latest_events = self.events()
        self.next_event_poll = time.monotonic() + 0.25
        resolved = {ev["req"]: ev for ev in self.latest_events if ev["e"] == "permission_resolved"}
        for ev in self.latest_events:
            req = ev["seq"]
            if ev["e"] != "permission" or req in self.permission_seen:
                continue
            self.permission_seen.add(req)
            if req in resolved:
                self.permissions.append(f"permission {req} already resolved: {resolved[req]!r}")
                continue
            reject = next((o["optionId"] for o in ev["options"] if o.get("kind") == "reject_once"), None)
            outcome = {"outcome": "selected", "optionId": reject} if reject else {"outcome": "cancelled"}
            status, body = self.api_request(self.session + "/permission", "POST",
                                            {"epoch": self.epoch, "req": req, "outcome": outcome})
            if status == 409 and json.loads(body).get("code") == "already_resolved":
                self.permissions.append(f"permission {req} resolved before denial: HTTP {status} {body!r}")
            else:
                require(status == 200, f"failed to deny ACP permission {ev!r}: HTTP {status} {body!r}")
                self.permissions.append(f"denied ACP permission {ev!r} with {outcome!r}")
        return self.latest_events

    def send(self, text):
        e = self.edwin
        mark = e.command("agent-session-quick-prompt")
        e.see(f"Prompt {self.sid}:", mark)
        self.reply_deadline = time.monotonic() + REAL_TIMEOUT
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

    def real_reply(self, blocks, word):
        word_pattern = re.compile(rf"\b{word}\b")

        def completed_turn():
            events = self.poll_real_events()
            prompts = [e for e in events if e["e"] == "prompt" and e["prompt"] == blocks]
            require(len(prompts) <= 1, f"duplicate ACP prompt entries: {prompts!r}")
            if not prompts:
                return None
            turn = [e for e in events if e["seq"] > prompts[0]["seq"]]
            failed = [e for e in turn if e["e"] in ("turn_error", "exit")]
            require(not failed, f"ACP turn failed: {failed!r}")
            ends = [e for e in turn if e["e"] == "turn_end"]
            require(len(ends) <= 1, f"duplicate ACP turn ends: {ends!r}")
            if not ends:
                return None
            # ACP can stream a single word across several text chunks. Match
            # consecutive chunks by message identity, as Edwin's transcript does.
            messages = []
            previous = None
            for e in turn:
                update = e.get("update", {})
                content = update.get("content", {})
                if update.get("sessionUpdate") == "agent_message_chunk" and content.get("type") == "text":
                    identity = (e.get("sessionId"), update.get("messageId"))
                    if previous != identity:
                        messages.append([])
                    messages[-1].append(content["text"])
                    previous = identity
                else:
                    previous = None
            replies = ["".join(parts) for parts in messages]
            require(len(replies) == 1 and word_pattern.search(replies[0]),
                    f"expected one ACP reply containing {word}: {replies!r}; {ends!r}")
            return replies[0], ends[0]["seq"]

        def remaining():
            return self.reply_deadline - time.monotonic()

        reply, seq = wait_for(completed_turn, f"completed ACP reply containing {word}",
                              self.edwin.pump, remaining())
        e = self.edwin
        e.command("end-of-buffer")
        # Match the reply under an Assistant heading, not the word in the
        # entered prompt, draft, or Prompt section of the transcript.
        assistant = re.compile(rf"## Assistant(?:(?!## |Turn ended:).)*?{word_pattern.pattern}", re.S)
        redraw_at = 0
        mark = len(e.output)

        def rendered_reply():
            nonlocal redraw_at, mark
            require(e.proc.poll() is None, f"Edwin exited with {e.proc.returncode}")
            if assistant.search(e.text(mark)):
                return True
            if time.monotonic() >= redraw_at:
                mark = len(e.output)
                e.redraw()
                redraw_at = time.monotonic() + 1
            return False

        wait_for(rendered_reply, f"{word} in Edwin's Assistant transcript", e.pump, remaining())
        return f"ACP reply {reply!r} (turn_end seq {seq}); Edwin Assistant transcript contains {word!r}"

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
        if self.real:
            agent_evidence = self.real_reply(blocks, REAL_WORDS[self.prompts.index(text)])
        ledger = self.hub_state / "acp" / f"{self.sid}.{self.epoch}.prompt-receipts.jsonl"
        wait_for(lambda: any(r == {"state": "delivered", "id": submission} for r in map(json.loads, lines(ledger))),
                 f"hub delivery for {submission}", self.edwin.pump)
        records = [raw for raw in lines(ledger) if json.loads(raw).get("id") == submission]
        accepted = {"state": "accepted", "id": submission,
                    "content": {"blocks": blocks} if "blocks" in payload else {"text": text}}
        expected = [accepted, *({"state": state, "id": submission} for state in ("dispatching", "delivered"))]
        journal = [ev for ev in self.events() if ev["e"] == "prompt" and ev.get("prompt") == blocks]
        agent_ok = True
        if not self.real:
            agent = [raw for raw in lines(self.acp)
                     if (msg := json.loads(raw).get("recv", {})).get("method") == "session/prompt"
                     and msg["params"]["prompt"] == blocks]
            agent_ok = len(agent) == 1
            agent_evidence = f"fake ACP {agent!r}"
        posts = [r for r in self.proxy.records()[self.trace_start:] if r[:2] == (method, path)]
        gets = [r for r in self.proxy.records()[self.trace_start:] if r[:2] == ("GET", receipt)]
        evidence = (f"proxy POST={len(posts)} ({'dropped upstream 200' if drop else 'HTTP 200'}) "
                    f"receipt GET={len(gets)}; direct receipt HTTP {receipt_status} {receipt_body!r}; "
                    f"POST {body!r}; ledger {records!r}; journal {journal!r}; {agent_evidence}")
        require(posts == [post] and len(gets) == int(dropped) and list(map(json.loads, records)) == expected
                and len(journal) == 1 and agent_ok, evidence)
        return evidence

    def normal(self):
        return self.proof(self.prompts[0], False, self.wait_post())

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
        post, (file, pending) = self.drop_reply(self.prompts[1])
        self.reconcile()
        return self.recovered(self.prompts[1], post, file, pending)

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
    agent = parser.add_mutually_exclusive_group()
    agent.add_argument("--fake-acp", help="path to wb-fake-acp from the Workbench flake")
    agent.add_argument("--real-acp", metavar="ARGV", help="shell-quoted command line for a real ACP agent (no shell)")
    args = parser.parse_args()
    if args.real_acp is None:
        fake = args.fake_acp or shutil.which("wb-fake-acp")
        if not fake:
            parser.error("set --fake-acp or put wb-fake-acp on PATH")
        agent_argv = [str(Path(fake).resolve())]
    else:
        try:
            agent_argv = shlex.split(args.real_acp)
        except ValueError as exc:
            parser.error(f"--real-acp: {exc}")
        executable = shutil.which(agent_argv[0]) if agent_argv else None
        if not executable:
            parser.error("--real-acp must name an executable ACP command")
        agent_argv[0] = os.path.abspath(executable)
    with tempfile.TemporaryDirectory(prefix="wb-edwin-", dir="/tmp") as temp, ExitStack() as stack:
        run = Run(stack, args, Path(temp), agent_argv)
        cases = [run.start_services, run.configure, run.start_session, run.normal, run.lost_reply]
        if not run.real:
            cases.append(run.restart)
        prefix = "REAL " if run.real else ""
        failed = None
        for number, case in enumerate(cases, 1):
            if failed is not None:
                print(f"{prefix}FAIL {number}: not run (blocked by case {failed})", flush=True)
                continue
            before = len(run.permissions)
            try:
                evidence = case()
                result = "PASS"
            except (Exception, KeyboardInterrupt) as exc:
                failed = number
                result = "FAIL"
                evidence = f"{exc}; {run.diagnostics()}"
            notes = "".join(f"; {note}" for note in run.permissions[before:])
            print(f"{prefix}{result} {number}: {evidence}{notes}", flush=True)
        return int(failed is not None)


if __name__ == "__main__":
    raise SystemExit(main())

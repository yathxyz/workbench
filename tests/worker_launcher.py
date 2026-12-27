"""Header framing, allowlists, fd-based cwd confinement and the sender of the worker launcher."""

from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "nix"))
import worker


class Framing(unittest.TestCase):
    def test_header_does_not_consume_following_bytes(self):
        data = bytes(range(256))
        a, b = socket.socketpair()
        with a, b:
            a.sendall(b'{"op":"create"}\n' + data)
            self.assertEqual(worker.read_header(b), {"op": "create"})
            self.assertEqual(b.recv(len(data)), data)

    def test_bad_wire_headers(self):
        for data in (b"{}", b"{}" + b" " * worker.HEADER_MAX + b"\n", b"\xff\n", b"bad\n", b"[]\n",
                     b'{"agent":"one","agent":"two"}\n'):
            with self.subTest(data=data[:10]):
                a, b = socket.socketpair()
                with a, b:
                    a.sendall(data)
                    a.shutdown(socket.SHUT_WR)
                    with self.assertRaises(ValueError):
                        worker.read_header(b)


class Admission(unittest.TestCase):
    def test_grant_precedes_fork_without_consuming_acp(self):
        hub, launcher = socket.socketpair()
        with hub, launcher, ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(worker.authorize_agent, launcher)
            hello = worker.read_header(hub)
            self.assertEqual(set(hello), {"cgroup"})
            self.assertFalse(pending.done())
            hub.sendall(b"+ACP\n")
            pending.result(timeout=3)
            self.assertEqual(launcher.recv(4), b"ACP\n")

    def test_denied_grant_never_forks(self):
        hub, launcher = socket.socketpair()
        with hub, launcher, patch.object(os, "fork") as fork:
            hub.sendall(b'{"op":"admit-agent"}\n-')
            worker.serve({}, launcher)
            self.assertIn("cgroup", worker.read_header(hub))
            self.assertEqual(worker.read_header(hub), {"error": "agent launch not authorized"})
            fork.assert_not_called()


class AgentCommand(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.root = self.base / "work"
        self.root.mkdir(mode=0o700)
        self.cwd = self.root / "s-42"
        self.cwd.mkdir()
        self.outside = self.base / "work-other"
        self.outside.mkdir()
        self.cfg = {
            "root": str(self.root), "shell": "/bin/sh", "env": {"PATH": "/worker/bin", "LANG": "C"},
            "agents": {"stub": {"argv": [sys.executable, "-I"], "env": {"LANG": "C.UTF-8"}}},
        }
        self.header = {
            "op": "admit-agent", "agent": "stub", "cwd": str(self.cwd), "sid": "s",
            "env": ["PATH", "LANG", "USER", "HOME", "LOGNAME", "SHELL", "WB_SESSION"],
        }
        env = patch.dict(os.environ, {"HOME": "/var/lib/worker", "USER": "worker", "LOGNAME": "worker",
                                      "PATH": "/owner", "CREDENTIALS_DIRECTORY": "/secrets"}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def test_command_and_environment_from_config_only(self):
        self.cfg["agents"]["stub"]["env"]["HOME"] = "/owner"
        argv, env, fd = worker.agent_command(self.cfg, self.header)
        self.addCleanup(os.close, fd)
        self.assertEqual(argv, [sys.executable, "-I"])
        self.assertEqual(env, {"PATH": "/worker/bin", "LANG": "C.UTF-8", "HOME": "/var/lib/worker",
                               "USER": "worker", "LOGNAME": "worker", "SHELL": "/bin/sh", "WB_SESSION": "s"})
        self.assertTrue(os.path.samestat(os.fstat(fd), self.cwd.stat()))

    def test_rejects_unknown_fields_names_types_and_paths(self):
        for bad in ({"op": "other"}, {"extra": True}, {"argv": ["anything"]}, {"agent": "stub -x"},
                    {"agent": "unknown"}, {"agent": []}, {"sid": "../s"}, {"sid": "s" * 65},
                    {"sid": ""}, {"cwd": None}, {"cwd": "relative"}, {"cwd": str(self.outside)},
                    {"cwd": str(self.root)}, {"cwd": str(self.root / "missing")}, {"cwd": "a\0b"},
                    {"env": {"PATH": "/owner"}}, {"env": ["LANG=C"]}, {"env": ["LANG", "LANG"]},
                    {"env": ["CREDENTIALS_DIRECTORY"]}, {"env": [1]}):
            with self.subTest(change=bad), self.assertRaises((ValueError, OSError)):
                worker.agent_command(self.cfg, self.header | bad)
        for key in self.header:
            with self.subTest(missing=key), self.assertRaises(ValueError):
                worker.agent_command(self.cfg, {k: v for k, v in self.header.items() if k != key})

    def test_in_tree_symlink_resolves_to_pinned_directory(self):
        alias = self.root / "alias"
        alias.symlink_to(self.cwd)
        fd = worker.open_cwd(str(self.root), str(alias))
        self.addCleanup(os.close, fd)
        self.cwd.rename(self.root / "renamed")
        self.cwd.symlink_to(self.outside)
        self.assertTrue(os.path.samestat(os.fstat(fd), (self.root / "renamed").stat()))
        with self.assertRaises(ValueError):
            worker.open_cwd(str(self.root), str(alias))

    def test_replacing_root_with_symlink_never_accepts_outside_directory(self):
        self.root.rename(self.base / "old-work")
        self.root.symlink_to(self.outside)
        (self.outside / "s-42").mkdir()
        with self.assertRaises((ValueError, OSError)):
            worker.open_cwd(str(self.root), str(self.cwd))


class SendCommand(unittest.TestCase):
    def setUp(self):
        self.cfg = {
            "web": "/web/wb-web", "env": {"PATH": "/worker/bin", "CODEX_HOME": "/var/lib/worker/codex"},
            "agents": {"claude": {"argv": ["/agent"], "env": {"CLAUDE_CONFIG_DIR": "/var/lib/worker/claude",
                                                             "TOKEN": "secret"}}},
        }
        self.header = {"op": "send", "harness": "claude", "session": "0a-b_c.d"}
        self.home = {"HOME": "/var/lib/worker", "USER": "worker", "LOGNAME": "worker"}
        env = patch.dict(os.environ, self.home | {"PATH": "/owner"}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    def test_starts_only_the_configured_sender(self):
        for harness, folder in (("claude", {"CLAUDE_CONFIG_DIR": "/var/lib/worker/claude"}),
                                ("codex", {"CODEX_HOME": "/var/lib/worker/codex"}), ("omp", {})):
            argv, env = worker.send_command(self.cfg, self.header | {"harness": harness})
            self.assertEqual(argv, ["/web/wb-web", "send", harness, "0a-b_c.d"])
            self.assertEqual(env, self.home | folder)

    def test_refuses_anything_but_a_known_harness_and_an_id(self):
        for bad in ({"harness": "stub"}, {"harness": "../claude"}, {"harness": ["claude"]}, {"harness": None},
                    {"session": ""}, {"session": "-a"}, {"session": "."}, {"session": ".."}, {"session": "a/b"},
                    {"session": "a b"}, {"session": "a\n"}, {"session": "a\0"}, {"session": "a" * 129},
                    {"session": 1}, {"path": "/etc/passwd"}, {"env": []}):
            with self.subTest(change=bad), self.assertRaises(ValueError):
                worker.send_command(self.cfg, self.header | bad)
        for key in self.header:
            with self.subTest(missing=key), self.assertRaises(ValueError):
                worker.send_command(self.cfg, {k: v for k, v in self.header.items() if k != key})

    def test_the_sender_has_the_connection_to_itself(self):
        web, launcher = socket.socketpair()
        with web, launcher, patch.object(os, "execve") as execve, patch.object(worker.signal, "signal"):
            web.sendall(b"{}\n")
            worker.run_child(self.cfg, self.header, launcher)
            execve.assert_called_once()
            self.assertEqual(launcher.recv(3), b"{}\n")
            web.setblocking(False)
            with self.assertRaises(BlockingIOError):
                web.recv(1)

    def test_a_refusal_is_told_and_starts_nothing(self):
        web, launcher = socket.socketpair()
        with web, launcher, patch.object(os, "execve") as execve:
            with self.assertRaises(ValueError):
                worker.run_child(self.cfg, self.header | {"harness": "stub"}, launcher)
            self.assertEqual(worker.read_header(web), {"error": "unknown harness"})
            execve.assert_not_called()


if __name__ == "__main__":
    unittest.main()

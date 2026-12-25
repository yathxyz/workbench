"""An alive daemon is not necessarily ready. Run the real startup path against stalled peers."""

import errno
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import unittest

MODULES = Path(sys.argv.pop(1)).absolute()
ENTRY = """
import sys
sys.path.insert(0, sys.argv.pop(1))
import local
if sys.argv[1] == 'no-ipv6':
    del sys.argv[1]
    create_server = local.socket.create_server
    def refuse_ipv6(address, *, family, **options):
        if family == local.socket.AF_INET6:
            raise OSError(local.errno.EADDRNOTAVAIL, 'Cannot assign requested address')
        return create_server(address, family=family, **options)
    local.socket.create_server = refuse_ipv6
local.PROBE_TIMEOUT = 0.25
local.STARTUP_TIMEOUT = 1.5
try:
    local.main()
except (OSError, RuntimeError, ValueError) as e:
    sys.exit(str(e))
"""
DAEMON = '''
import json, os, pathlib, signal, socket, sys
if pathlib.Path(sys.argv[0]).name != 'wb-web':
    signal.pause()
    sys.exit(0)
with socket.socket(fileno=0) as control:
    _, fds, _, _ = socket.recv_fds(control, 1, 2)
for fd in fds[1:]:
    os.close(fd)
mode = pathlib.Path(os.environ['HOME'], 'mode').read_text()
stalled = []
with socket.socket(fileno=fds[0]) as listener:
    while True:
        peer, _ = listener.accept()
        if mode == 'wb-web':
            stalled.append(peer)
            pathlib.Path(os.environ['HOME'], 'probes').write_text(str(len(stalled)))
            continue
        with peer:
            peer.recv(8192)
            body = json.dumps({'editUp': mode != 'edwind', 'hub': {'status': 'down' if mode == 'wb-hub' else 'up'}}).encode()
            peer.sendall(b'HTTP/1.0 200 OK\\r\\nConnection: close\\r\\n\\r\\n' + body)
'''


class Startup(unittest.TestCase):
    def daemons(self, root, mode):
        (root / 'mode').write_text(mode)
        for name in ('wb-web', 'edwind', 'wb-hub'):
            file = root / name
            file.write_text('#!' + sys.executable + '\n' + DAEMON)
            file.chmod(0o700)
        return dict(os.environ, HOME=str(root), XDG_RUNTIME_DIR=str(root), PATH=f"{root}:{os.environ['PATH']}",
                    WB_WEB_ROOT=str(root), WB_EDWIN_WEB_ROOT=str(root))

    def test_deadlines_report_the_missing_daemon(self):
        for component in ('wb-web', 'wb-hub', 'edwind'):
            with self.subTest(component=component), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                env = self.daemons(root, component)
                with subprocess.Popen([sys.executable, '-I', '-c', ENTRY, MODULES, '--port', '0',
                                       '--state-dir', root / 'state'], env=env, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, text=True) as proc:
                    try:
                        out, err = proc.communicate(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.send_signal(signal.SIGTERM)
                        proc.communicate(timeout=10)
                        self.fail(f'startup waited indefinitely for {component}')
                    self.assertNotEqual(proc.returncode, 0)
                    self.assertEqual(out, '')
                    self.assertIn(f'startup timed out waiting for {component}', err)

                    if component == 'wb-web':
                        self.assertGreaterEqual(int((root / 'probes').read_text()), 2,
                                                'a stalled probe consumed the entire startup budget')

    def test_starts_where_the_kernel_has_ipv6_switched_off(self):
        # With net.ipv6.conf.all.disable_ipv6=1 the socket is made, and binding ::1 is refused.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = self.daemons(root, 'ready')
            with subprocess.Popen([sys.executable, '-I', '-c', ENTRY, MODULES, 'no-ipv6', '--port', '0', '--no-open',
                                   '--state-dir', root / 'state'], env=env, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True) as proc:
                url = proc.stdout.readline()
                proc.send_signal(signal.SIGTERM)
                _, err = proc.communicate(timeout=10)
            self.assertIn('/.workbench/login?key=', url, err)

    def test_other_family_collision_refuses_before_announcement(self):
        try:
            other = socket.create_server(('::1', 0), family=socket.AF_INET6)
        except OSError as error:
            if error.errno in (errno.EAFNOSUPPORT, errno.EPROTONOSUPPORT, errno.EADDRNOTAVAIL):
                self.skipTest('IPv6 not available')
            raise
        with other, tempfile.TemporaryDirectory() as tmp:
            port = other.getsockname()[1]
            with socket.create_server(('127.0.0.1', port)):
                pass  # The requested primary family is free.
            env = dict(os.environ, HOME=tmp, XDG_RUNTIME_DIR=tmp)
            result = subprocess.run([sys.executable, '-I', '-c', ENTRY, MODULES,
                                     '--listen-address', '127.0.0.1', '--port', str(port),
                                     '--state-dir', Path(tmp) / 'state', '--no-open'],
                                    env=env, capture_output=True, text=True, timeout=5)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, '')
            self.assertIn(f'cannot reserve loopback address ::1 on port {port}', result.stderr)

if __name__ == '__main__':
    unittest.main()

"""An alive daemon is not necessarily ready. Run the real startup path against stalled peers."""

import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import unittest

MODULES = Path(sys.argv.pop(1)).absolute()
ENTRY = """
import sys
sys.path.insert(0, sys.argv.pop(1))
import local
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
    _, fds, _, _ = socket.recv_fds(control, 1, 1)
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
    def test_deadlines_report_the_missing_daemon(self):
        for component in ('wb-web', 'wb-hub', 'edwind'):
            with self.subTest(component=component), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                (root / 'mode').write_text(component)
                for name in ('wb-web', 'edwind', 'wb-hub'):
                    file = root / name
                    file.write_text('#!' + sys.executable + '\n' + DAEMON)
                    file.chmod(0o700)
                env = dict(os.environ, HOME=tmp, XDG_RUNTIME_DIR=tmp, PATH=tmp + ':' + os.environ['PATH'],
                           WB_WEB_ROOT=tmp, WB_EDWIN_WEB_ROOT=tmp)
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

if __name__ == '__main__':
    unittest.main()

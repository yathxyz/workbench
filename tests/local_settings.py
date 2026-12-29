"""Optional second-brain and agent-hub settings of the local launcher.

argv: the launcher's module directory, then optionally the packaged workbench-local program. With the
program, a real launch must reach a fake second-brain and a fake agent hub on loopback with the throwaway
tokens, which only wb-web and edwind read.
"""

import argparse
import contextlib
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

MODULES = Path(sys.argv.pop(1)).absolute()
PROGRAM = sys.argv.pop(1) if len(sys.argv) > 1 else None
sys.path.insert(0, str(MODULES))
import local  # noqa: E402

ENTRY = """
import sys
sys.path.insert(0, sys.argv.pop(1))
import local
try:
    local.main()
except (OSError, RuntimeError, ValueError) as e:
    sys.exit(str(e))
"""
BRAIN_TOKEN = os.urandom(32).hex()
HUB_TOKEN = os.urandom(32).hex()  # edwind requires 64 lowercase hex characters


def secret(path, value, mode=0o600):
    path.write_text(value + '\n')
    path.chmod(mode)
    return path


class Refusals(unittest.TestCase):
    """Bad settings stop the launcher before any daemon starts or the token is read."""

    def run_launcher(self, tmp, *args):
        env = dict(os.environ, HOME=tmp, XDG_RUNTIME_DIR=tmp, WB_WEB_ROOT=tmp, WB_EDWIN_WEB_ROOT=tmp,
                   PATH='/nonexistent')
        result = subprocess.run([sys.executable, '-I', '-c', ENTRY, MODULES, '--no-open',
                                 '--state-dir', str(Path(tmp) / 'state'), *map(str, args)],
                                env=env, capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertNotIn(BRAIN_TOKEN, result.stderr)
        self.assertFalse((Path(tmp) / 'state').exists(), 'refused before touching state')
        return result.stderr

    def test_refused_settings(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            good = secret(root / 'good', BRAIN_TOKEN)
            group = secret(root / 'group', BRAIN_TOKEN, 0o640)
            world = secret(root / 'world', BRAIN_TOKEN, 0o604)
            writable = secret(root / 'writable', BRAIN_TOKEN, 0o620)
            link = root / 'link'
            link.symlink_to(good)
            shared = root / 'shared'
            shared.mkdir()
            shared.chmod(0o777)  # writable by others, not sticky
            exposed = secret(shared / 'token', BRAIN_TOKEN)
            url = 'https://brain.invalid/'
            cases = {
                'must be given together': [('--brain-url', url)],
                'must be given together ': [('--brain-token-file', good)],
                'must be an absolute path': [('--brain-url', url), ('--brain-token-file', 'good')],
                'No such file': [('--brain-url', url), ('--brain-token-file', root / 'missing')],
                'is not a regular file': [('--brain-url', url), ('--brain-token-file', root)],
                'readable or writable by group or others': [('--brain-url', url), ('--brain-token-file', group)],
                'readable or writable by group or others ': [('--brain-url', url), ('--brain-token-file', world)],
                'readable or writable by group or others  ': [('--brain-url', url),
                                                              ('--brain-token-file', writable)],
                'is a symlink': [('--brain-url', url), ('--brain-token-file', link)],
                'not owned by the current user': [('--brain-url', url), ('--brain-token-file', '/etc/passwd')],
                'in a directory others can write to': [('--brain-url', url), ('--brain-token-file', exposed)],
                'without a trailing slash or empty component': [('--brain-url', url),
                                                                ('--brain-token-file', f'{good}/')],
                'without a trailing slash or empty component ': [('--brain-url', url),
                                                                 ('--brain-token-file', f'{root}//good')],
                'must name a host': [('--brain-url', 'https://:443/'), ('--brain-token-file', good)],
                'must name a host ': [('--agent-hub-url', 'https://:443'), ('--agent-hub-token-file', good)],
                'sends the token in clear': [('--brain-url', 'http://192.0.2.1/'), ('--brain-token-file', good)],
                'needs --brain-url': [('--brain-allow-http',)],
                'needs --brain-url ': [('--brain-cards-url', url)],
                '--brain-cards-url uses plain HTTP': [('--brain-url', url), ('--brain-token-file', good),
                                                      ('--brain-cards-url', 'http://192.0.2.1/')],
                'without credentials, query, or fragment': [('--brain-url', 'https://u:p@brain.invalid/'),
                                                            ('--brain-token-file', good)],
                'without credentials, query, or fragment ': [('--brain-url', 'https://brain.invalid/?a=b'),
                                                             ('--brain-token-file', good)],
                'without credentials, query, or fragment  ': [('--brain-url', 'ftp://brain.invalid/'),
                                                              ('--brain-token-file', good)],
                'must use HTTPS unless its host is loopback': [('--agent-hub-url', 'http://hub.invalid'),
                                                               ('--agent-hub-token-file', good)],
                'needs --agent-hub-url': [('--agent-hub-steer',)],
            }
            for message, pairs in cases.items():
                with self.subTest(message=message, args=pairs):
                    err = self.run_launcher(tmp, *(a for pair in pairs for a in pair))
                    self.assertIn(message.strip(), err)


class Configs(unittest.TestCase):
    """Without the settings the generated configs are exactly as before; with them only paths pass."""

    class Dirs:
        def __init__(self, root):
            self.state = self.runtime = root
            self.files = {}

        def runtime_file(self, name, text):
            self.files[name] = json.loads(text)

    def generate(self, root, brain=(None, None), hub=(None, None), steer=False, allow_http=False, cards=None):
        args = argparse.Namespace(host='h', agents=None, brain_url=brain[0],
                                  brain_token_file=brain[1] and str(brain[1]), brain_allow_http=allow_http,
                                  brain_cards_url=cards,
                                  agent_hub_url=hub[0], agent_hub_token_file=hub[1] and str(hub[1]),
                                  agent_hub_steer=steer)
        warnings = io.StringIO()
        with contextlib.redirect_stderr(warnings):
            local.check_services(args)
        self.warnings = warnings.getvalue()
        dirs = self.Dirs(root)
        os.environ.setdefault('WB_WEB_ROOT', str(root))
        os.environ.setdefault('WB_EDWIN_WEB_ROOT', str(root))
        local.configs(args, dirs, '127.0.0.1:1', 'http://wb-x.localhost:1', root / 'secret', {'HOME': str(root)})
        return dirs.files

    def test_default_has_no_service_settings(self):
        with tempfile.TemporaryDirectory() as tmp:
            files = self.generate(Path(tmp))
            self.assertNotIn('brain', files['wb-web.json'])
            self.assertNotIn('agentHub', files['edwind.json'])
            self.assertEqual(len(files['edwind.json']['refusePaths']), 3)

    def test_paths_not_tokens(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brain = secret(root / 'brain', BRAIN_TOKEN)
            hub = secret(root / 'hub', HUB_TOKEN)
            files = self.generate(root, ('http://192.0.2.1:8000/brain/', brain), ('http://[::1]:9/', hub), True,
                                  allow_http=True)
            web, edit = files['wb-web.json'], files['edwind.json']
            # Plain HTTP beyond loopback needs the explicit flag and warns once.
            self.assertEqual(self.warnings.count('\n'), 1)
            self.assertIn('plain HTTP to 192.0.2.1', self.warnings)
            self.assertEqual(web['brain'], {'url': 'http://192.0.2.1:8000/brain/', 'tokenFile': str(brain)})
            self.assertEqual(edit['agentHub'], {'url': 'http://[::1]:9/', 'tokenFile': str(hub), 'steer': True})
            self.assertIn(str(brain), edit['refusePaths'])
            text = json.dumps(files) + self.warnings
            self.assertNotIn(BRAIN_TOKEN, text)
            self.assertNotIn(HUB_TOKEN, text)

    def test_loopback_http_needs_no_flag(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            brain = secret(root / 'brain', BRAIN_TOKEN)
            files = self.generate(root, ('http://localhost:8000/', brain), cards='http://localhost:8001/')
            self.assertEqual(files['wb-web.json']['brain'], {'url': 'http://localhost:8000/',
                                                             'cardsUrl': 'http://localhost:8001/', 'tokenFile': str(brain)})
            self.assertEqual(self.warnings, '')


class Recorder(BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.seen.append((self.path, self.headers.get('Authorization')))
        self.send_response(404)
        self.send_header('Content-Length', '0')
        self.end_headers()

    def log_message(self, *args):
        pass


def fake_service():
    server = ThreadingHTTPServer(('127.0.0.1', 0), Recorder)
    server.seen = []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@unittest.skipUnless(PROGRAM, 'needs the packaged launcher')
class Launch(unittest.TestCase):
    def test_daemons_use_the_token_files(self):
        brain, hub = fake_service(), fake_service()
        with brain, hub, tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            args = [PROGRAM, '--no-open', '--state-dir', root / 'state',
                    '--brain-url', f'http://127.0.0.1:{brain.server_port}/base/',
                    '--brain-token-file', secret(root / 'brain', BRAIN_TOKEN),
                    '--agent-hub-url', f'http://127.0.0.1:{hub.server_port}',
                    '--agent-hub-token-file', secret(root / 'hub', HUB_TOKEN)]
            want_brain, want_hub = f'Bearer {BRAIN_TOKEN}', f'Bearer {HUB_TOKEN}'
            with subprocess.Popen(list(map(str, args)), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  text=True) as proc:
                lines, errors = [], []
                readers = [threading.Thread(target=into.extend, args=(stream,), daemon=True)
                           for into, stream in ((lines, proc.stdout), (errors, proc.stderr))]
                for reader in readers:
                    reader.start()
                try:
                    deadline = time.monotonic() + 50
                    while time.monotonic() < deadline and proc.poll() is None:
                        if (lines and any(a == want_brain for _, a in brain.seen)
                                and any(a == want_hub for _, a in hub.seen)):
                            break
                        time.sleep(0.1)
                finally:
                    proc.send_signal(signal.SIGTERM)
                    proc.wait(timeout=20)
                    for reader in readers:
                        reader.join(timeout=5)
                out, err = ''.join(lines), ''.join(errors)
            self.assertIn(('/base/v1/changes', want_brain), [(p.split('?')[0], a) for p, a in brain.seen],
                          err[-2000:])
            self.assertIn(want_hub, [a for _, a in hub.seen], err[-2000:])
            self.assertIn('/.workbench/login?key=', out, 'Workbench became ready with both settings')
            for text in (out, err):
                self.assertNotIn(BRAIN_TOKEN, text)
                self.assertNotIn(HUB_TOKEN, text)


if __name__ == '__main__':
    unittest.main()

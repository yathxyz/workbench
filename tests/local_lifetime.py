"""Exercise the local launcher's process containment with disposable daemons on Linux.

Usage: python3 local_lifetime.py <python> -I <installed/local.py>
"""

import ctypes
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


# The hub owns a detached session with its own TERM-resistant child. Neither is
# in the daemon's process group. For the abrupt case, stall the hub as well.
DAEMON = '''
import os, signal, sys
from pathlib import Path

name = Path(sys.argv[0]).name

def record(name):
    p = Path(os.environ["HOME"]) / name
    p.with_suffix(".tmp").write_text(str(os.getpid()))
    p.with_suffix(".tmp").replace(p)

def stop(*_):
    record(name + "-stopped")
    sys.exit(0)

signal.signal(signal.SIGTERM, stop)
if name == "wb-hub" and (Path(os.environ["HOME"]) / "stuck-hub").exists():
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if name == "wb-hub" and os.fork() == 0:
    os.setsid()
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    name = "detached-session" if os.fork() else "session-child"
record(name)
while True:
    signal.pause()
'''


def children():
    return [int(pid) for pid in Path('/proc/thread-self/children').read_text().split()]


def reap_all(force=False):
    # This test is a single-threaded subreaper. Never signal groups, or a PID
    # collected before a wait: each listed direct child stays ours until reaped.
    if force:
        for pid in children():
            os.kill(pid, signal.SIGKILL)
    while True:
        try:
            if os.waitpid(-1, os.WNOHANG)[0] == 0:
                return False
        except ChildProcessError:
            return True


def exercise(command, sig):
    with tempfile.TemporaryDirectory() as work:
        home = Path(work).resolve()
        binaries = home / 'bin'
        binaries.mkdir()
        for name in ('wb-hub', 'edwind', 'wb-web'):
            daemon = binaries / name
            daemon.write_text('#!' + sys.executable + ' -I\n' + DAEMON)
            daemon.chmod(0o700)
        if sig == signal.SIGKILL:
            (home / 'stuck-hub').touch()
        env = dict(HOME=str(home), PATH=str(binaries) + ':' + os.environ['PATH'],
                   WB_WEB_ROOT=str(home), WB_EDWIN_WEB_ROOT=str(home), XDG_RUNTIME_DIR=str(home))
        launcher = subprocess.Popen([*command, '--state-dir', home / 'state', '--port', '0'],
                                    env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
        try:
            markers = [home / n for n in ('wb-hub', 'edwind', 'wb-web', 'detached-session',
                                          'session-child')]
            deadline = time.monotonic() + 8
            while not all(p.is_file() for p in markers):
                assert launcher.poll() is None, 'launcher exited before starting fixture'
                assert time.monotonic() < deadline, 'fixture did not start'
                time.sleep(0.02)
            fixture = {int(p.read_text()): p.name for p in markers}
            launcher.send_signal(sig)
            rc = launcher.wait(timeout=20)
            if sig == signal.SIGTERM:
                assert rc == 0 and (home / 'wb-hub-stopped').is_file(), 'no graceful hub shutdown'
                assert not children(), 'graceful launcher exit left descendants'
            else:
                assert rc == -sig, 'test did not kill the public launcher'
            deadline = time.monotonic() + 20
            # A guardian can be adopted by the test after the public PID is killed,
            # but a fixture child must never escape the launcher's containment.
            while True:
                escaped = [fixture[pid] for pid in children() if pid in fixture]
                assert not escaped, f'{sig.name} orphaned fixture: {", ".join(escaped)}'
                if reap_all():
                    break
                assert time.monotonic() < deadline, 'launcher descendants still running'
                time.sleep(0.02)
        finally:
            launcher.kill()
            launcher.wait()
            # Even a failing regression leaves no processes or zombies behind.
            while not reap_all(force=True):
                time.sleep(0.01)


if __name__ == '__main__':
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0):  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), 'cannot contain lifetime test')
    for death in (signal.SIGKILL, signal.SIGTERM):
        exercise(sys.argv[1:], death)

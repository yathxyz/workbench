"""Local launch directory regressions. All filesystem fixtures belong to this test."""

import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch


module_dir = Path(sys.argv.pop(1)) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / 'nix'
local_dirs = runpy.run_path(str(module_dir / 'local_dirs.py'))['local_dirs']


def setup(state):
    with local_dirs(state):
        pass


class LocalDirsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.state = self.base / 'state'
        self.state.mkdir(mode=0o700)
        self.xdg = self.base / 'xdg'
        self.xdg.mkdir(mode=0o700)
        self.enterContext(patch.dict(os.environ, XDG_RUNTIME_DIR=str(self.xdg)))

    def test_nonsticky_writable_state_parent(self):
        shared = self.base / 'shared'
        shared.mkdir()
        shared.chmod(0o777)
        self.state.rename(shared / 'state')
        with self.assertRaises((ValueError, OSError)):
            setup(shared / 'state')

    def test_symlink_state_child(self):
        notes = self.base / 'ordinary-folder'
        notes.mkdir(mode=0o700)
        marker = notes / 'note.txt'
        marker.write_text('leave intact')
        (self.state / 'notes').symlink_to(notes, target_is_directory=True)
        self.addCleanup(lambda: self.assertEqual(marker.read_text(), 'leave intact'))
        with self.assertRaises((ValueError, OSError)):
            setup(self.state)

    def test_nonprivate_xdg_runtime(self):
        self.xdg.chmod(0o755)
        with self.assertRaises((ValueError, OSError)):
            setup(self.state)

    def test_cannot_traverse_state_or_runtime_symlink(self):
        alias = self.base / 'alias'
        alias.symlink_to(self.base, target_is_directory=True)
        with self.assertRaises(OSError):
            setup(alias / self.state.name)
        with patch.dict(os.environ, XDG_RUNTIME_DIR=str(alias / self.xdg.name)):
            with self.assertRaises(OSError):
                setup(self.state)

    def test_existing_nonprivate_state_child_not_repaired(self):
        child = self.state / 'web'
        child.mkdir()
        child.chmod(0o750)
        with self.assertRaises(ValueError):
            setup(self.state)
        self.assertEqual(child.stat().st_mode & 0o777, 0o750)

    def test_sticky_temp_parent(self):
        # A sticky parent is safe when we own it (or root does); it is not
        # itself a private XDG runtime directory.
        with patch.dict(os.environ, XDG_RUNTIME_DIR='', TMPDIR=str(self.xdg)):
            self.xdg.chmod(0o777)
            with self.assertRaises(ValueError):
                setup(self.state)
            self.xdg.chmod(0o1777)
            state = self.xdg / 'state'
            with local_dirs(state) as dirs:
                self.assertEqual(dirs.runtime.parent, self.xdg)
                self.assertEqual(dirs.state, state)

    def test_private_artifacts_lock_and_rotation(self):
        old_mask = os.umask(0)
        self.addCleanup(os.umask, old_mask)
        state = self.base / 'new-state-home' / 'state'
        with local_dirs(state) as dirs:
            runtime = dirs.runtime
            self.assertEqual(runtime.parent, self.xdg)
            for path in (runtime, state, *(state / name for name in
                         ('boards', 'notes', 'hub', 'web', 'edit', 'edwin-config'))):
                self.assertEqual(path.stat().st_mode & 0o777, 0o700)
            handoff = dirs.runtime_file('login.html', '<p>test</p>')
            self.assertEqual(handoff, runtime / 'login.html')
            self.assertEqual(handoff.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                dirs.runtime_file('login.html', 'duplicate')
            self.assertEqual(handoff.read_text(), '<p>test</p>')
            marker = state / 'notes' / 'keep'
            marker.write_text('note')
            (runtime / 'notes-link').symlink_to(marker.parent, target_is_directory=True)
            with self.assertRaises(ValueError):
                setup(state)
            first = dirs.secret_file('first fixture')
            self.assertEqual(first, state / 'local-secret')
            self.assertEqual(first.stat().st_mode & 0o777, 0o600)

        self.assertFalse(runtime.exists())
        self.assertEqual(marker.read_text(), 'note')
        # An open reader of the previous file is not truncated during rotation.
        with first.open() as previous, local_dirs(state) as dirs:
            second = dirs.secret_file('second fixture')
            self.assertEqual(second, first)
            self.assertEqual(previous.read(), 'first fixture')
            self.assertEqual(second.read_text(), 'second fixture')

    def test_guardian_fd_keeps_state_locked(self):
        with local_dirs(self.state) as dirs:
            guardian = os.dup(dirs.state_fd)
        try:
            with self.assertRaises(ValueError):
                setup(self.state)
        finally:
            os.close(guardian)
        setup(self.state)

    def test_secret_symlink_left_intact(self):
        target = self.base / 'ordinary-file'
        target.write_text('not a secret')
        link = self.state / 'local-secret'
        link.symlink_to(target)
        with local_dirs(self.state) as dirs:
            with self.assertRaises(ValueError):
                dirs.secret_file('fixture')
        self.assertEqual(link.readlink(), target)
        self.assertEqual(target.read_text(), 'not a secret')


if __name__ == '__main__':
    unittest.main()

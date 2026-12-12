"""Filesystem boundary for the single-user local launcher (Linux)."""

from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import secrets
import shutil
import stat


_DIR = os.O_DIRECTORY | os.O_NOFOLLOW
_STATE_DIRS = ('boards', 'notes', 'hub', 'web', 'edit', 'edwin-config')


def _absolute(path):
    path = Path(path).absolute()  # Unlike resolve(), never follows a symlink.
    if '..' in path.parts:
        raise ValueError(f'directory path must not contain ..: {path}')
    return path


def _trusted_parent(fd, name):
    info = os.fstat(fd)
    # Sticky shared temp directories protect entries owned by us or root. The
    # directory's own owner can still remove entries, so verify that owner too.
    if (info.st_uid not in (0, os.geteuid()) or
            (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX)):
        raise ValueError(f'untrusted directory owner or writable non-sticky parent: {name}')


def _private(fd, name):
    info = os.fstat(fd)
    if info.st_uid != os.geteuid() or info.st_mode & 0o777 != 0o700:
        raise ValueError(f'directory must be owned by the current user with mode 0700: {name}')


def _open_at(parent, name, flags, create):
    try:
        return os.open(name, _DIR | flags, dir_fd=parent)
    except FileNotFoundError:
        if not create:
            raise
    try:
        os.mkdir(name, mode=0o700, dir_fd=parent)
    except FileExistsError:
        pass  # Concurrent creation: verify what we actually open below.
    return os.open(name, _DIR | flags, dir_fd=parent)


@contextmanager
def _tree(path, *, create=False, private=False):
    # Daemons reopen these paths by name. Check every containing directory, not
    # just the leaf we pin and lock. O_PATH allows search-only ancestors.
    parts = path.parts
    fd = os.open('/', _DIR | os.O_PATH)
    try:
        for i, part in enumerate(parts[1:], 1):
            _trusted_parent(fd, parts[i - 1])
            flags = os.O_RDONLY if create and i == len(parts) - 1 else os.O_PATH
            child = _open_at(fd, part, flags, create)
            os.close(fd)
            fd = child
        if private:
            _private(fd, path)
        else:
            _trusted_parent(fd, path)
        yield fd
    finally:
        os.close(fd)


def _write_new(parent, name, text):
    fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600, dir_fd=parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            os.fchmod(fd, 0o600)
            stream.write(text)
    except BaseException:
        os.unlink(name, dir_fd=parent)
        raise


class _LocalDirs:
    def __init__(self, state, state_fd, runtime, runtime_fd):
        self.state, self.state_fd = state, state_fd
        self.runtime, self._runtime_fd = runtime, runtime_fd

    def runtime_file(self, name, text):
        """Exclusively create a private config or browser handoff in this run."""
        if not name or Path(name).name != name or name == '..':
            raise ValueError('runtime file requires a single filename')
        _write_new(self._runtime_fd, name, text)
        return self.runtime / name

    def secret_file(self, text):
        """Publish the complete new launch secret without ever truncating an existing inode."""
        name = 'local-secret'
        try:
            info = os.stat(name, dir_fd=self.state_fd, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            if not stat.S_ISREG(info.st_mode):
                raise ValueError('local-secret must be a regular file, not a link or special file')
        temp = '.local-secret-' + secrets.token_hex(12)
        _write_new(self.state_fd, temp, text)
        try:
            os.replace(temp, name, src_dir_fd=self.state_fd, dst_dir_fd=self.state_fd)
        except BaseException:
            os.unlink(temp, dir_fd=self.state_fd)
            raise
        return self.state / name


@contextmanager
def local_dirs(state: Path):
    state = _absolute(state.expanduser())
    xdg = os.environ.get('XDG_RUNTIME_DIR')
    parent = _absolute(xdg or os.environ.get('TMPDIR') or '/tmp')
    with _tree(parent, private=bool(xdg)) as parent_fd, _tree(state, create=True, private=True) as state_fd:
        try:
            fcntl.flock(state_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as e:
            raise ValueError('another local Workbench is using this state directory') from e
        for name in _STATE_DIRS:
            fd = _open_at(state_fd, name, os.O_PATH, create=True)
            try:
                _private(fd, state / name)
            finally:
                os.close(fd)

        name = 'wb-' + secrets.token_hex(6)
        os.mkdir(name, mode=0o700, dir_fd=parent_fd)
        try:
            runtime_fd = os.open(name, _DIR | os.O_RDONLY, dir_fd=parent_fd)
            try:
                _private(runtime_fd, parent / name)
                yield _LocalDirs(state, state_fd, parent / name, runtime_fd)
            finally:
                os.close(runtime_fd)
        finally:
            # Linux rmtree uses fd-relative traversal without following links.
            shutil.rmtree(name, dir_fd=parent_fd)

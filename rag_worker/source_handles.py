"""Checked, descriptor-bound access to original sources under a granted folder.

A granted folder is bound to an open directory descriptor and its device/inode. Every
later open walks from that descriptor one name at a time with O_NOFOLLOW, compares each
directory with the identity recorded when it was discovered and requires a regular leaf
whose observed revision matches, both before (no-follow stat) and after opening (fstat).
Consumers (hashing, image decoding, media probing) read the opened descriptor; none of
them receives a path, and there is no path-only fallback. A stat revision is a freshness
hint for browsing, never a content identity or evidence hash.
"""
from contextlib import contextmanager
import hashlib
import hmac
import json
import math
import os
import signal
import stat
import subprocess
import threading

DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
# O_NONBLOCK: a FIFO substituted for a file must not block the open.
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
MAX_NAME_BYTES = 255
MAX_PATH_BYTES = 1023
CHUNK_BYTES = 1024 * 1024
# Containers the probe may parse. Playlist, concat and other demuxers that open further
# inputs are excluded; the fd protocol alone cannot open a path either.
PROBE_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mp3,wav,flac,ogg,aac'
PROBE_OUTPUT_BYTES = 1024 * 1024
PROBE_SECONDS = 20.0


class SourceRefused(Exception):
    """A fixed refusal reason; never carries a path or system detail."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


# The two descriptor seams. Tests instrument them to prove which inodes were opened/read.
def _openat(name, flags, dir_fd):
    return os.open(name, flags, dir_fd=dir_fd)


def _pread(fd, size, offset):
    return os.pread(fd, size, offset)


def valid_name(name):
    if not isinstance(name, str) or name in ('', '.', '..') or '/' in name or '\x00' in name:
        return False
    try:
        return len(name.encode('utf-8')) <= MAX_NAME_BYTES
    except UnicodeEncodeError:  # undecodable on-disk bytes (surrogate escapes)
        return False


def absolute_parts(path):
    """Components of an absolute, normalised path without trailing slash; else None."""
    if not isinstance(path, str) or not path.startswith('/') or path == '/' or '\x00' in path:
        return None
    try:
        if len(path.encode('utf-8')) > MAX_PATH_BYTES or os.path.normpath(path) != path:
            return None
    except UnicodeEncodeError:
        return None
    parts = path.split('/')[1:]
    return parts if all(valid_name(part) for part in parts) else None


def _identity(st):
    return (st.st_dev, st.st_ino)


def _walk(base_fd, names, expected=None):
    """Open nested directories below base_fd without following links.

    `expected` holds the (device, inode) recorded for each directory, or None to accept
    whatever real directory is there. Returns a new descriptor the caller closes.
    """
    current = base_fd
    try:
        for index, name in enumerate(names):
            want = expected[index] if expected is not None else None
            before = os.stat(name, dir_fd=current, follow_symlinks=False)
            if not stat.S_ISDIR(before.st_mode):
                raise SourceRefused('unreadable')
            if want is not None and _identity(before) != want:
                raise SourceRefused('changed')
            opened = _openat(name, DIR_FLAGS, current)
            if current != base_fd:
                os.close(current)
            current = opened
            if _identity(os.fstat(current)) != _identity(before):
                raise SourceRefused('changed')
    except BaseException:
        if current != base_fd:
            os.close(current)
        raise
    return os.dup(base_fd) if current == base_fd else current


def revision_of(key, st):
    """The keyed freshness hint of one stat result. A binding stores it with its key."""
    message = f'{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mtime_ns}'.encode()
    return hmac.new(key, message, 'sha256').hexdigest()


def source_stamp(st):
    """The stable file identity used to match a checked browse source to a saved Selection."""
    identity = (st.st_size, st.st_mtime_ns, st.st_ino, st.st_dev, st.st_ctime_ns)
    return hashlib.sha256(repr(identity).encode('ascii')).hexdigest()


def _refusal(error):
    if isinstance(error, SourceRefused):
        return error
    if isinstance(error, FileNotFoundError):
        return SourceRefused('missing')
    return SourceRefused('unreadable')


class RootBinding:
    """An open, identity-checked granted folder. Closed only when no operation uses it."""

    def __init__(self, path, key, device=None, inode=None):
        parts = absolute_parts(path)
        if parts is None:
            raise SourceRefused('unavailable')
        self._parts, self._key = tuple(parts), key
        self._lock = threading.Lock()
        self._users, self._closing, self._fd = 0, False, -1
        top = os.open('/', DIR_FLAGS)
        try:
            self._fd = _walk(top, parts)
        except (OSError, SourceRefused):
            raise SourceRefused('unavailable') from None
        finally:
            os.close(top)
        self.identity = _identity(os.fstat(self._fd))
        if device is not None and (device, inode) != self.identity:
            os.close(self._fd)
            raise SourceRefused('unavailable')
        self.name = parts[-1]
        self.parts = self._parts

    @contextmanager
    def use(self):
        with self._lock:
            if self._closing:
                raise SourceRefused('unavailable')
            self._users += 1
        try:
            yield self._fd
        finally:
            with self._lock:
                self._users -= 1
                if self._closing and self._users == 0:
                    self._release()

    def _release(self):
        if self._fd >= 0:
            os.close(self._fd)
            self._fd = -1

    def close(self):
        """Refuses new uses; the descriptor closes after the last current use."""
        with self._lock:
            self._closing = True
            if self._users == 0:
                self._release()

    def verify(self):
        """The granted path must still name the bound folder (no replaced root or ancestor)."""
        top = os.open('/', DIR_FLAGS)
        try:
            fd = _walk(top, self._parts)
        except (OSError, SourceRefused):
            raise SourceRefused('unavailable') from None
        finally:
            os.close(top)
        try:
            if _identity(os.fstat(fd)) != self.identity:
                raise SourceRefused('unavailable')
        finally:
            os.close(fd)

    def revision(self, st):
        return revision_of(self._key, st)

    def open_directory(self, names, expected=None):
        with self.use() as root:
            try:
                return _walk(root, names, expected)
            except (OSError, SourceRefused) as error:
                raise _refusal(error) from None

    def open_item(self, names, revision, ancestors):
        """A checked handle for `names` (relative to the root) at exactly `revision`."""
        self.verify()
        with self.use() as root:
            try:
                parent = _walk(root, names[:-1], ancestors)
            except (OSError, SourceRefused) as error:
                raise _refusal(error) from None
            try:
                try:
                    before = os.stat(names[-1], dir_fd=parent, follow_symlinks=False)
                except OSError as error:
                    raise _refusal(error) from None
                if not stat.S_ISREG(before.st_mode):
                    raise SourceRefused('unreadable')
                if not hmac.compare_digest(self.revision(before), revision):
                    raise SourceRefused('changed')
                try:
                    fd = _openat(names[-1], FILE_FLAGS, parent)
                except OSError as error:
                    raise _refusal(error) from None
            finally:
                os.close(parent)
        try:
            after = os.fstat(fd)
            if not stat.S_ISREG(after.st_mode):
                raise SourceRefused('unreadable')
            if not hmac.compare_digest(self.revision(after), revision):
                raise SourceRefused('changed')
        except BaseException:
            os.close(fd)
            raise
        return SourceHandle(fd, after, revision)


class SourceHandle:
    """One opened regular file. Reads use pread, so concurrent consumers share no offset."""

    def __init__(self, fd, st, revision):
        self._fd, self.stat, self.revision, self.size = fd, st, revision, st.st_size

    def fileno(self):
        if self._fd < 0:
            raise SourceRefused('unavailable')
        return self._fd

    def close(self):
        if self._fd >= 0:
            os.close(self._fd)
            self._fd = -1

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def ensure_unchanged(self):
        now = os.fstat(self.fileno())
        if (now.st_size, now.st_mtime_ns, now.st_ino) != (self.stat.st_size, self.stat.st_mtime_ns, self.stat.st_ino):
            raise SourceRefused('changed')

    def read(self, offset, length):
        if offset < 0 or length < 0:
            raise SourceRefused('unsupported')
        parts, remaining, position = [], length, offset
        while remaining > 0:
            block = _pread(self.fileno(), min(remaining, CHUNK_BYTES), position)
            if not block:
                break
            parts.append(block)
            remaining -= len(block)
            position += len(block)
        return b''.join(parts)

    def read_all(self, limit):
        """The whole file for an in-memory consumer (image decoding), at most `limit` bytes."""
        if self.size > limit:
            raise SourceRefused('too-large')
        content = self.read(0, limit + 1)
        if len(content) > limit:
            raise SourceRefused('too-large')
        self.ensure_unchanged()
        return content

    def sha256(self, cancelled=None):
        digest, offset = hashlib.new('sha256'), 0
        while True:
            if cancelled is not None and cancelled():
                raise SourceRefused('cancelled')
            block = _pread(self.fileno(), CHUNK_BYTES, offset)
            if not block:
                break
            digest.update(block)
            offset += len(block)
        self.ensure_unchanged()
        return digest.hexdigest()


def probe_media(handle, ffprobe, *, timeout=PROBE_SECONDS, cancelled=None):
    """Bounded container/stream probe of the bound descriptor with the bundled ffprobe.

    The tool receives only a duplicated descriptor (`-fd N -i fd:`), the fd protocol and a
    container whitelist: no path, no nested input. Unsupported or unavailable: refused.
    `format` is ffprobe's demuxer name; an attached picture (cover art) is not video.
    """
    if (not isinstance(ffprobe, str) or not os.path.isabs(ffprobe) or os.path.basename(ffprobe) != 'ffprobe'
            or not os.path.isfile(ffprobe) or not os.access(ffprobe, os.X_OK)):
        raise SourceRefused('unsupported')
    fd = os.dup(handle.fileno())
    try:
        os.set_inheritable(fd, True)
        os.lseek(fd, 0, os.SEEK_SET)
        process = subprocess.Popen(
            [ffprobe, '-v', 'error', '-protocol_whitelist', 'fd', '-format_whitelist', PROBE_FORMATS,
             '-show_entries', 'format=duration,format_name:stream=codec_type:stream_disposition=attached_pic','-of', 'json', '-fd', str(fd), '-i', 'fd:'],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, pass_fds=(fd,),
            close_fds=True, start_new_session=True, env={'PATH': '/usr/bin:/bin', 'LANG': 'C'})
    finally:
        os.close(fd)
    output, overflow = bytearray(), threading.Event()

    def collect():
        while True:
            block = process.stdout.read(65536)
            if not block:
                return
            if len(output) + len(block) > PROBE_OUTPUT_BYTES:
                overflow.set()
                return
            output.extend(block)

    reader = threading.Thread(target=collect, daemon=True)
    stopped = reader_started = False
    try:
        reader.start()
        reader_started = True
        waited = 0.0
        while process.poll() is None:
            if overflow.is_set() or waited >= timeout or (cancelled is not None and cancelled()):
                stopped = True
                break
            try:
                process.wait(0.05)
            except subprocess.TimeoutExpired:
                waited += 0.05
    finally:
        # On any exit, including an exception from `cancelled()` or `wait()`, nothing outlives
        # the call: the process group is killed and reaped, the reader joined, the pipe closed.
        if stopped or process.poll() is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
            process.wait()
        if reader_started:
            reader.join(2)
        process.stdout.close()
    if stopped or overflow.is_set() or process.returncode != 0:
        raise SourceRefused('cancelled' if stopped and cancelled is not None and cancelled() else 'unsupported')
    try:
        value = json.loads(bytes(output))
        streams = value.get('streams', [])
        duration = value.get('format', {}).get('duration')
        duration = float(duration) if duration is not None else None
        container = value.get('format', {}).get('format_name')
        streams = [stream for stream in streams if isinstance(stream, dict)]
    except (ValueError, TypeError, AttributeError):
        raise SourceRefused('unsupported') from None
    if duration is not None and (not math.isfinite(duration) or duration < 0):
        duration = None
    handle.ensure_unchanged()

    def picture(stream):
        disposition = stream.get('disposition')
        return isinstance(disposition, dict) and disposition.get('attached_pic') == 1

    kinds = {stream.get('codec_type') for stream in streams if not picture(stream)}
    return {'duration': duration, 'format': container if isinstance(container, str) else None,
            'has_video': 'video' in kinds, 'has_audio': 'audio' in kinds}

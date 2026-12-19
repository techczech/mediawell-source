"""Bounded original-media adapters. Callers supply canonical identity, never a path."""
from contextlib import contextmanager
from decimal import Decimal
import math
import os
from pathlib import Path
import selectors
import signal
import subprocess
import time
import threading

from .source_bindings import binding_for, open_bound
from .source_handles import SourceRefused, PROBE_FORMATS, DIR_FLAGS, _walk

CHUNK = 64 * 1024
MAX_SECONDS = 120
MAX_RATE = 48000
MAX_JPEG = 4 * 1024 * 1024
_FRAME_LOCK = threading.Lock()


@contextmanager
def open_canonical(recording_id, *, database=None, cancelled=None):
    binding = binding_for(recording_id, database=database)
    if binding is None:
        raise SourceRefused('unavailable')
    with open_bound(binding, cancelled=cancelled) as handle:
        yield handle
        if handle.sha256() != binding[0]:
            raise SourceRefused('changed')


def bundled_ffmpeg():
    # The launcher supplies the absolute bundled tool; never search PATH.
    candidate = Path(os.environ.get('SESSION_SEARCH_FFMPEG') or Path(__file__).resolve().parents[1] / 'desktop/resources/runtime/bin/ffmpeg')
    if candidate.name != 'ffmpeg' or not candidate.is_absolute() or not candidate.is_file() or not os.access(candidate, os.X_OK):
        raise SourceRefused('unsupported')
    return str(candidate)


def _decode(handle, args, limit, *, cancelled=None, timeout=40, ffmpeg=None, seek=None, allow_empty=False):
    """Drain at most limit bytes; every exit kills/reaps the entire owned group. `seek` jumps
    to about that second before reading; _decode_from makes the cut exact."""
    if cancelled and cancelled():
        raise SourceRefused('cancelled')
    fd = os.dup(handle.fileno())
    process = None
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        process = subprocess.Popen([ffmpeg or bundled_ffmpeg(), '-nostdin', '-v', 'error',
            '-threads', '1', '-protocol_whitelist', 'fd', '-format_whitelist', PROBE_FORMATS,
            *(() if seek is None else ('-ss', str(seek))), '-fd', str(fd), '-i', 'fd:', *args], pass_fds=(fd,), close_fds=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=True, env={'PATH': '/usr/bin:/bin', 'LANG': 'C'})
    finally:
        os.close(fd)
    output = bytearray()
    try:
        deadline = time.monotonic() + timeout
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                if cancelled and cancelled():
                    raise SourceRefused('cancelled')
                if time.monotonic() >= deadline:
                    raise SourceRefused('timeout')
                if not selector.select(.05):
                    continue
                block = os.read(process.stdout.fileno(), min(CHUNK, limit + 1 - len(output)))
                if not block:
                    break
                output.extend(block)
                if len(output) > limit:
                    raise SourceRefused('too-large')
        while process.poll() is None:
            if cancelled and cancelled():
                raise SourceRefused('cancelled')
            if time.monotonic() >= deadline:
                raise SourceRefused('timeout')
            try:
                process.wait(timeout=.05)
            except subprocess.TimeoutExpired:
                pass
        if process.returncode or (not output and not allow_empty):
            raise SourceRefused('unsupported')
        if cancelled and cancelled():
            raise SourceRefused('cancelled')
        handle.ensure_unchanged()
        return bytes(output)
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):  # macOS answers EPERM for a child that has just exited
            pass
        process.wait()
        process.stdout.close()


def _lands_before(handle, stream, second, **options):
    """Whether a jump to `second` reaches `stream` by then, judged by the first packet ffmpeg delivers.

    ffmpeg picks the place to jump to by its own default stream, usually the video. Where video starts
    late or the stream has a gap, the jump can land seconds after the audio that was asked for.
    """
    try:
        listing = _decode(handle, ['-map', stream, '-c', 'copy', '-copypriorss', '1', '-frames', '1',
            '-avoid_negative_ts', 'disabled', '-f', 'framecrc', 'pipe:1'], CHUNK, seek=second, **options)
        lines = listing.decode('ascii').splitlines()
        base = next(line for line in lines if line.startswith('#tb 0:')).split()[-1].split('/')
        packet = next(line for line in lines if not line.startswith('#')).split(',')
        return int(packet[2]) * int(base[0]) / int(base[1]) <= .5  # leaves half a second to warm up the decoder
    except SourceRefused as error:
        if error.reason != 'unsupported':
            raise
    except (StopIteration, ValueError, IndexError):
        pass
    return False


def _decode_from(handle, start, stream, args, limit, *, jump=True, allow_empty=False, **options):
    """Decode `stream` from exactly `start`, without decoding everything before it where that is safe.

    The input jumps to a whole second at least one second early; the output then trims to the exact
    time. A jump straight to `start` starts the audio decoder cold (audible error in MP3, AAC and Opus)
    and can pick a neighbouring frame in fragmented MP4.
    """
    micros = int(Decimal(str(start)) * 1_000_000)  # ffmpeg also cuts to whole microseconds
    early = micros // 1_000_000 - 1
    if not jump or early <= 0 or not _lands_before(handle, stream, early, **options):
        early = None
    rest = micros - (early or 0) * 1_000_000
    return _decode(handle, ['-ss', f'{rest // 1_000_000}.{rest % 1_000_000:06d}', '-map', stream, *args], limit,
                   seek=early, allow_empty=allow_empty, **options)


def _interval(start, duration):
    if not all(isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) for x in (start, duration)) or start < 0 or not 0 < duration <= MAX_SECONDS:
        raise SourceRefused('unsupported')


def waveform(recording_id, *, start=0, duration=120, rate=16000, cancelled=None, database=None,
             ffmpeg=None, allow_empty=False):
    """Return mono little-endian float32 PCM bytes at rate (8–48 kHz), <=120 s.

    Provider integration may convert these bytes to an array; no filename API.
    """
    with open_canonical(recording_id, database=database) as handle:
        return waveform_at(handle, start=start, duration=duration, rate=rate, cancelled=cancelled,
                           ffmpeg=ffmpeg, allow_empty=allow_empty)


def waveform_at(handle, *, start, duration, rate=16000, cancelled=None, ffmpeg=None, allow_empty=False):
    """Decode a bounded PCM window from a checked descriptor. With allow_empty, audio EOF can return empty PCM."""
    _interval(start, duration)
    if not isinstance(rate, int) or not 8000 <= rate <= MAX_RATE:
        raise SourceRefused('unsupported')
    head = handle.read(0, 12)
    # AVI has no audio timestamps: after a jump, MP3 audio lands up to 13 ms off.
    avi = head[:4] == b'RIFF' and head[8:] == b'AVI '
    limit = math.ceil(duration * rate) * 4
    # Matroska rounds times to milliseconds, so -t can run a few samples over: allow 0.1 s, then cut.
    pcm = _decode_from(handle, start, '0:a:0', ['-t', str(duration),
        '-vn', '-ac', '1', '-ar', str(rate), '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'],
        limit + rate // 10 * 4, jump=not avi, allow_empty=allow_empty, cancelled=cancelled, ffmpeg=ffmpeg)
    return pcm[:limit]


def frame_jpeg(recording_id, sample_time, *, cancelled=None, database=None, ffmpeg=None):
    """One bounded derived JPEG, with checked seekable fd input (including MP4)."""
    _interval(sample_time, 1)
    with open_canonical(recording_id, database=database) as handle:
        return frame_at(handle, sample_time, cancelled=cancelled, ffmpeg=ffmpeg)


def frame_at(handle, sample_time, *, cancelled=None, ffmpeg=None):
    """The same bounded frame from a descriptor the caller holds: a vault's item has no catalogue row."""
    if isinstance(sample_time, bool) or not isinstance(sample_time, (int, float)) or not math.isfinite(sample_time) or sample_time < 0:
        raise SourceRefused('unsupported')
    result = _decode_from(handle, sample_time, '0:v:0', ['-an', '-frames:v', '1', '-vf', 'scale=768:432:force_original_aspect_ratio=decrease',
        '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1'],
        MAX_JPEG, cancelled=cancelled, ffmpeg=ffmpeg)
    if not result.startswith(b'\xff\xd8') or not result.endswith(b'\xff\xd9'):
        raise SourceRefused('unsupported')
    return result


def extract_frame(recording, sample_time, frame, *, cancelled=None):
    with _FRAME_LOCK:
        return _extract_frame(recording, sample_time, frame, cancelled=cancelled)


def _extract_frame(recording, sample_time, frame, *, cancelled=None):
    """Publish exclusively under DATA; return immutable JPEG bytes, including reuse."""
    with open_canonical(recording['id']) as original:
        # open_canonical hashes on entry and exit; _publish_jpeg hashes between decoding and writing.
        content = frame_at(original, sample_time, cancelled=cancelled)
        return _publish_jpeg(recording, frame, content, original, cancelled=cancelled)


def publish_image_jpeg(recording, frame, content):
    """Publish a bounded immutable image derivative under canonical authority."""
    with _FRAME_LOCK:
        return _publish_jpeg(recording, frame, content, None)


def _publish_jpeg(recording, frame, content, original, *, cancelled=None):
    from .storage import DATA
    frame = Path(frame)
    ident = recording['id']
    if not isinstance(ident, str) or '/' in ident or ident in ('', '.', '..') or frame.parent != DATA / 'frames' / ident or frame.suffix != '.jpg':
        raise SourceRefused('unavailable')
    if not isinstance(content, bytes) or len(content) > MAX_JPEG:
        raise SourceRefused('too-large')
    if not content.startswith(b'\xff\xd8') or not content.endswith(b'\xff\xd9'):
        raise SourceRefused('unsupported')
    top = os.open('/', DIR_FLAGS)
    parent = None
    try:
        parent = _walk(top, DATA.absolute().parts[1:])
        for name in ('frames', ident):
            try:
                os.mkdir(name, mode=0o700, dir_fd=parent)
            except FileExistsError:
                pass
            child = _walk(parent, [name])
            os.close(parent)
            parent = child
        if cancelled and cancelled():
            raise SourceRefused('cancelled')
        digest = _verify_derivative_source(recording, original)
        entries = os.listdir(parent)
        if len(entries) >= 4096 or sum(os.stat(n, dir_fd=parent, follow_symlinks=False).st_size for n in entries) + len(content) > 256 * 1024 * 1024:
            raise SourceRefused('too-large')
        if frame.name in entries:
            existing = os.open(frame.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            try:
                import stat
                if not stat.S_ISREG(os.fstat(existing).st_mode) or os.read(existing, MAX_JPEG + 1) != content:
                    raise SourceRefused('changed')
                return content
            finally:
                os.close(existing)
        fd = os.open(frame.name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            with os.fdopen(fd, 'wb') as stream:
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
        except BaseException:
            # Do not unlink by a name another process may have replaced.
            raise
        if original is None:
            _verify_derivative_source(recording, original)
        else:
            # The caller's open_canonical reads the whole source again before this result is returned.
            original.ensure_unchanged()
            if binding_for(recording['id'])[0] != digest:
                raise SourceRefused('changed')
        if cancelled and cancelled():
            raise SourceRefused('cancelled')
        return content
    finally:
        if parent is not None:
            os.close(parent)
        os.close(top)


def _verify_derivative_source(recording, original):
    """Read the whole source and refuse a change; returns the verified digest of an open original."""
    if original is not None:
        original.ensure_unchanged()
        digest = original.sha256()
        if digest != binding_for(recording['id'])[0]:
            raise SourceRefused('changed')
        return digest
    else:
        # Still-image imports include legacy rows without a canonical binding.
        # Preserve read_image's exact-ID lookup and expected-hash authority.
        from .media_sources import read_image
        read_image(recording['path'], recording['sha256'], recording_id=recording['id'])

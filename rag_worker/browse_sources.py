"""Bounded representations of browsed sources, all through the checked source handle.

Inspection re-checks availability without reading content. A preview decodes one
requested picture (orientation and transparency handled as for imported images), at
most 1,024 pixels on its longest edge and 512 KiB, and may be kept in an app-owned cache
keyed by the item's observed revision. Reads return at most 1 MiB of supported media;
text returns at most 512 KiB of strict UTF-8 as plain text. Nothing here accepts a path.
"""
import base64
import io
import os
import re
import secrets
import stat
import threading
import warnings

from .browse_locations import BrowseError, refusal
from .media_sources import IMAGE_FORMATS, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS
from .source_handles import SourceRefused

PREVIEW_EDGE = 1024
PREVIEW_MAX_BYTES = 512 * 1024
PREVIEW_QUALITIES = (85, 75, 60, 45)
READ_MAX_BYTES = 1024 * 1024
TEXT_MAX_BYTES = 512 * 1024
CACHE_BUDGET_BYTES = 512 * 1024 * 1024
DECODE_SLOTS = 4
READABLE = {'image', 'audio', 'video'}
MIME = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
        '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
        '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.aac': 'audio/aac', '.mp4': 'video/mp4',
        '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.webm': 'video/webm', '.m4v': 'video/x-m4v',
        '.avi': 'video/x-msvideo'}
UNSUPPORTED_KIND = (415, 'This file kind is not supported for this view.')


def _render(content):
    """JPEG preview and the oriented size. Raises on anything not a bounded raster."""
    from PIL import Image, ImageOps
    with warnings.catch_warnings():
        warnings.simplefilter('error', Image.DecompressionBombWarning)
        with Image.open(io.BytesIO(content)) as source:
            if source.format not in IMAGE_FORMATS or source.width * source.height > MAX_IMAGE_PIXELS:
                raise ValueError('unsupported raster')
            oriented = ImageOps.exif_transpose(source)
            size = oriented.size
            image = oriented.convert('RGBA')
            image.thumbnail((PREVIEW_EDGE, PREVIEW_EDGE))
            background = Image.new('RGBA', image.size, 'white')
            image = Image.alpha_composite(background, image).convert('RGB')
    for quality in PREVIEW_QUALITIES:
        output = io.BytesIO()
        image.save(output, format='JPEG', quality=quality)
        if output.tell() <= PREVIEW_MAX_BYTES:
            return output.getvalue(), size
    raise ValueError('preview exceeds its size limit')


class PreviewCache:
    """App-owned, disposable preview files. Only entries it can prove it wrote are removed."""

    NAME = re.compile(r'^p-[0-9a-f]{64}\.jpg$')
    TEMPORARY = re.compile(r'^\.p-[0-9a-f]{32}\.tmp$')

    def __init__(self, directory, budget=CACHE_BUDGET_BYTES):
        self.directory, self.budget = os.fspath(directory), budget
        self._lock = threading.Lock()

    def _open(self, create):
        """The cache folder only if it is a real, owner-only folder of this user."""
        if create:
            try:
                os.mkdir(self.directory, 0o700)
            except FileExistsError:
                pass
            except OSError:
                return None
        try:
            fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            return None
        info = os.fstat(fd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            os.close(fd)
            return None
        return fd

    def _owned(self, fd, pattern):
        for entry in os.scandir(fd):
            if pattern.match(entry.name):
                info = entry.stat(follow_symlinks=False)
                if stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid():
                    yield entry.name, info

    def get(self, key):
        fd = self._open(False)
        if fd is None:
            return None
        try:
            entry = os.open(f'p-{key}.jpg', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=fd)
        except OSError:
            return None
        finally:
            os.close(fd)
        try:
            info = os.fstat(entry)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_size > PREVIEW_MAX_BYTES:
                return None
            return os.pread(entry, PREVIEW_MAX_BYTES + 1, 0)[:PREVIEW_MAX_BYTES]
        finally:
            os.close(entry)

    def put(self, key, data):
        """Atomic publication within the budget; otherwise the preview is not kept."""
        if len(data) > self.budget:
            return False
        with self._lock:
            fd = self._open(True)
            if fd is None:
                return False
            temporary = f'.p-{secrets.token_hex(16)}.tmp'
            try:
                entries = sorted(self._owned(fd, self.NAME), key=lambda row: row[1].st_mtime_ns)
                used = sum(info.st_size for _, info in entries)
                while entries and used + len(data) > self.budget:
                    name, info = entries.pop(0)
                    os.unlink(name, dir_fd=fd)
                    used -= info.st_size
                if used + len(data) > self.budget:
                    return False
                out = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=fd)
                try:
                    os.write(out, data)
                    os.fsync(out)
                finally:
                    os.close(out)
                os.rename(temporary, f'p-{key}.jpg', src_dir_fd=fd, dst_dir_fd=fd)
                temporary = None
                return True
            except OSError:
                return False
            finally:
                if temporary is not None:
                    try:
                        os.unlink(temporary, dir_fd=fd)
                    except OSError:
                        pass
                os.close(fd)

    def purge(self):
        with self._lock:
            fd = self._open(False)
            if fd is None:
                return
            try:
                for pattern in (self.NAME, self.TEMPORARY):
                    for name, _ in list(self._owned(fd, pattern)):
                        try:
                            os.unlink(name, dir_fd=fd)
                        except OSError:
                            pass
            finally:
                os.close(fd)


class BrowseSources:
    def __init__(self, registry, cache_directory, budget=CACHE_BUDGET_BYTES):
        self.registry = registry
        self.cache = PreviewCache(cache_directory, budget)
        self._decodes = threading.BoundedSemaphore(DECODE_SLOTS)

    def inspect(self, location_id, item_id, revision):
        """Known metadata and live availability; reads no content."""
        location, item = self.registry.resolve(location_id, item_id, revision)
        try:
            with location.root.open_item(item.names, item.revision, item.ancestors):
                availability = 'available'
        except SourceRefused as error:
            availability = {'missing': 'missing', 'changed': 'changed', 'unavailable': 'missing'}.get(error.reason, 'unreadable')
        return self.registry.public(location, item, availability)

    def preview(self, location_id, item_id, revision):
        location, item = self.registry.resolve(location_id, item_id, revision)
        if item.kind != 'image':
            raise BrowseError(*UNSUPPORTED_KIND)
        with self.registry.open_source(location_id, item_id, revision) as handle:
            key = self.registry.cache_key(item, f'jpeg:{PREVIEW_EDGE}:{PREVIEW_MAX_BYTES}')
            cached = self.cache.get(key)
            if cached is not None:
                return cached, 'image/jpeg'
            if not self._decodes.acquire(timeout=10):
                raise BrowseError(429, 'MediaWell is preparing other previews. Try again shortly.')
            try:
                try:
                    content = handle.read_all(MAX_IMAGE_BYTES)
                except SourceRefused as error:
                    if error.reason == 'too-large':
                        item.preview = 'failed'
                    raise refusal(error.reason) from None
                try:
                    data, (width, height) = _render(content)
                except Exception:
                    item.preview = 'failed'
                    raise BrowseError(422, 'This picture could not be previewed. Its original is unchanged.') from None
            finally:
                self._decodes.release()
        item.width, item.height, item.preview = width, height, 'available'
        self.cache.put(key, data)
        return data, 'image/jpeg'

    def read(self, location_id, item_id, revision, offset, length):
        location, item = self.registry.resolve(location_id, item_id, revision)
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0 or isinstance(length, bool) or not isinstance(length, int) or length < 1:
            raise BrowseError(422, 'Ask for a byte range within the file.')
        if length > READ_MAX_BYTES:
            raise BrowseError(413, 'Ask for at most 1 MiB at a time.')
        if item.kind not in READABLE:
            raise BrowseError(*UNSUPPORTED_KIND)
        with self.registry.open_source(location_id, item_id, revision) as handle:
            try:
                data = handle.read(offset, length)
                handle.ensure_unchanged()
            except SourceRefused as error:
                raise refusal(error.reason) from None
            size = handle.size
        return {'locationId': location.id, 'itemId': item.id, 'revision': item.revision,
                'mime': MIME.get(os.path.splitext(item.name)[1].lower(), 'application/octet-stream'),
                'offset': offset, 'length': len(data), 'sizeBytes': size, 'eof': offset + len(data) >= size,
                'data': base64.b64encode(data).decode('ascii')}

    def text(self, location_id, item_id, revision):
        location, item = self.registry.resolve(location_id, item_id, revision)
        if item.kind != 'text':
            raise BrowseError(*UNSUPPORTED_KIND)
        with self.registry.open_source(location_id, item_id, revision) as handle:
            try:
                content = handle.read_all(TEXT_MAX_BYTES)
            except SourceRefused as error:
                raise refusal(error.reason) from None
        try:
            text = content.decode('utf-8', 'strict')
        except UnicodeDecodeError:
            raise BrowseError(422, 'This text is not valid UTF-8. MediaWell shows text only in UTF-8.') from None
        return {'locationId': location.id, 'itemId': item.id, 'revision': item.revision, 'mime': 'text/plain', 'text': text}

    def purge(self):
        self.cache.purge()

"""Bounded representations of browsed sources, all through the checked source handle.

Inspection re-checks availability without reading content. A preview decodes one
requested picture (orientation and transparency handled as for imported images), at
most 1,024 pixels on its longest edge and 512 KiB, and may be kept in an app-owned cache
keyed by the item's observed revision. Reads return at most 1 MiB of supported media, a PDF, plain
text, Markdown or HTML (bytes, unparsed); `convert` returns the HTML textutil makes of a Word, RTF
or ODT file, untrusted until the shared sanitiser has cleaned it;
text returns at most 512 KiB of strict UTF-8 as plain text. Nothing here accepts a path.
Before every read, the opened source's content must be supported media of its listed
kind (browse_content): its own header, and for containers that can hold sound or video the
bounded descriptor probe's streams; the returned MIME type is the detected one. A PDF's bytes
pass through unparsed: the document reader (shared/document-read.mjs) renders them. Previews are
cached only in this engine's memory (browse_cache); nothing here writes, reads or removes
cache files on disk.
"""
import base64
import copy
import hashlib
import io
import os
import threading
from collections import OrderedDict
import warnings

from .browse_cache import CACHE_BUDGET_BYTES, PreviewCache
from .browse_content import media_type
from .browse_documents import CONVERT_FORMATS, CONVERT_INPUT_MAX, HEAD_BYTES, READ_FORMATS, check_head, convert, document_format, is_sql_dump
from .browse_locations import BrowseError, refusal
from .media_sources import IMAGE_FORMATS, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS
from .source_handles import SourceRefused, probe_media, source_stamp
from .task_models import CONVERTED_PICTURES, picture_as_jpeg

PREVIEW_EDGE = 1024
PREVIEW_MAX_BYTES = 512 * 1024
PREVIEW_QUALITIES = (85, 75, 60, 45)
READ_MAX_BYTES = 1024 * 1024
TEXT_MAX_BYTES = 512 * 1024
DECODE_SLOTS = 4
PROBE_SLOTS = 4
PROBE_CACHE_ENTRIES = 2048
PROBE_KEY_HEAD_BYTES = 4096
READABLE = {'image', 'audio', 'video', 'document'}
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


class BrowseSources:
    def __init__(self, registry, *, budget=CACHE_BUDGET_BYTES, ffprobe=None):
        self.registry = registry
        self.cache = PreviewCache(budget, PREVIEW_MAX_BYTES)
        self._decodes = threading.BoundedSemaphore(DECODE_SLOTS)
        # The bundled ffprobe (absolute, executable, named ffprobe), or None: then sound/video
        # containers whose streams decide their kind are refused as unconfirmed.
        usable = (isinstance(ffprobe, str) and os.path.isabs(ffprobe) and os.path.basename(ffprobe) == 'ffprobe'
                  and os.path.isfile(ffprobe) and os.access(ffprobe, os.X_OK))
        self.ffprobe = ffprobe if usable else None
        self._probes = threading.BoundedSemaphore(PROBE_SLOTS)
        # Positive probe results only, per immutable item revision (see `_probe`).
        self._probe_lock = threading.Lock()
        self._probe_cache = OrderedDict()

    def _probe(self, location, item):
        """Bounded stream probe of an already checked descriptor; cancelled when the grant ends.

        A positive result is remembered in a bounded in-memory LRU keyed on the location, item,
        revision, the descriptor's ctime and a digest of its first 4 KiB. The caller has already
        opened the source (no-follow, revision checked) for this very request; a hit still
        re-checks the descriptor is unchanged. Failures, timeouts and refusals are never kept.
        """
        if self.ffprobe is None:
            return None

        pending = []

        def probe(handle):
            key = (location.id, item.id, item.revision, handle.stat.st_ctime_ns,
                   hashlib.sha256(handle.read(0, PROBE_KEY_HEAD_BYTES)).digest())
            pending[:] = [key]
            with self._probe_lock:
                kept = self._probe_cache.get(key)
                if kept is not None:
                    self._probe_cache.move_to_end(key)
            if kept is not None:
                handle.ensure_unchanged()
                return copy.deepcopy(kept)
            if not self._probes.acquire(timeout=10):
                raise BrowseError(429, 'MultiWell is checking other media. Try again shortly.')
            try:
                streams = probe_media(handle, self.ffprobe, cancelled=lambda: location.revoked)
            finally:
                self._probes.release()
            return streams

        def accept(streams):
            """Remember a result only once the caller has validated and accepted it."""
            if not pending:
                return
            key = pending.pop()
            with self._probe_lock:
                self._probe_cache[key] = copy.deepcopy(streams)
                self._probe_cache.move_to_end(key)
                while len(self._probe_cache) > PROBE_CACHE_ENTRIES:
                    self._probe_cache.popitem(last=False)
        probe.accept = accept
        return probe

    def inspect(self, location_id, item_id, revision):
        """Known metadata and live availability; reads no content."""
        location, item = self.registry.resolve(location_id, item_id, revision)
        try:
            with location.root.open_item(item.names, item.revision, item.ancestors) as handle:
                return self.registry.public(location, item) | {'sourceStamp': source_stamp(handle.stat)}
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
                raise BrowseError(429, 'MultiWell is preparing other previews. Try again shortly.')
            try:
                try:
                    content = handle.read_all(MAX_IMAGE_BYTES)
                except SourceRefused as error:
                    if error.reason == 'too-large':
                        item.preview = 'failed'
                    raise refusal(error.reason) from None
                try:
                    suffix = os.path.splitext(item.name)[1].lower()
                    if suffix in CONVERTED_PICTURES:
                        content = picture_as_jpeg(content, suffix)     # a private copy; Pillow has no HEIF decoder. No sips: no preview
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
        fmt = document_format(item.name) if item.kind in ('document', 'text') else None
        served = fmt in READ_FORMATS and fmt != 'pdf'  # text, Markdown and HTML: read as bytes, whichever kind lists them
        if not served and (item.kind not in READABLE or (item.kind in ('document', 'text') and fmt != 'pdf')):
            raise BrowseError(*UNSUPPORTED_KIND)
        with self.registry.open_source(location_id, item_id, revision) as handle:
            try:
                # Every admitted range, at any offset: this descriptor's content must be what its kind says.
                mime = check_head(handle.read(0, HEAD_BYTES), fmt) if served else media_type(handle, item.kind, self._probe(location, item))
                data = handle.read(offset, length)
                handle.ensure_unchanged()
            except SourceRefused as error:
                raise refusal(error.reason) from None
            size = handle.size
        return {'locationId': location.id, 'itemId': item.id, 'revision': item.revision, 'mime': mime,
                'offset': offset, 'length': len(data), 'sizeBytes': size, 'eof': offset + len(data) >= size,
                'data': base64.b64encode(data).decode('ascii')}

    def convert(self, location_id, item_id, revision):
        """A Word, RTF or ODT file as HTML from macOS textutil (browse_documents), at most 32 MiB in.

        The HTML is untrusted: the window and the CLI sanitise it with the same shared sanitiser before
        showing or reading it. Nothing is written; the file's bytes go to textutil on stdin.
        """
        location, item = self.registry.resolve(location_id, item_id, revision)
        fmt = document_format(item.name) if item.kind == 'document' else None
        if fmt not in CONVERT_FORMATS:
            raise BrowseError(*UNSUPPORTED_KIND)

        def load():
            with self.registry.open_source(location_id, item_id, revision) as handle:
                try:
                    return handle.read_all(CONVERT_INPUT_MAX)
                except SourceRefused as error:
                    raise refusal(error.reason) from None
        try:
            # The file is opened and buffered only once a conversion place is held (browse_documents.convert).
            html, cut = convert(load, fmt)
        except SourceRefused as error:
            raise refusal(error.reason) from None
        self.registry.ensure_granted(location_id)
        return {'locationId': location.id, 'itemId': item.id, 'revision': item.revision, 'format': fmt, 'mime': 'text/html', 'html': html, 'truncated': cut}

    def content(self, location_id, item_id, revision, first, last):
        """One byte range of a sound or video source for a player's range request.

        `first`/`last` follow an HTTP `bytes=` range: `first` None means the final `last` bytes.
        The range is clipped to READ_MAX_BYTES; the caller learns the real span from the result.
        Same checks as `read`: the issued reference, the opened descriptor's detected media type
        at every range, and an unchanged file after the read. Returns (data, mime, start, size).
        """
        location, item = self.registry.resolve(location_id, item_id, revision)
        if item.kind not in ('audio', 'video'):
            raise BrowseError(*UNSUPPORTED_KIND)
        with self.registry.open_source(location_id, item_id, revision) as handle:
            try:
                mime = media_type(handle, item.kind, self._probe(location, item))
                size = handle.size
                start = max(size - last, 0) if first is None else first
                if start >= size:
                    raise BrowseError(416, 'That part of the recording does not exist.')
                end = size - 1 if first is None or last is None else min(last, size - 1)
                if end < start:
                    raise BrowseError(416, 'That part of the recording does not exist.')
                data = handle.read(start, min(end - start + 1, READ_MAX_BYTES))
                handle.ensure_unchanged()
            except SourceRefused as error:
                raise refusal(error.reason) from None
        # Revocation and release: admission to this route is the grant check below, under the
        # registry's locks. The caller repeats `ensure_granted` immediately before the response
        # bytes go out. Revocation that has returned therefore stops every later check. A response
        # whose last check passed may finish sending after revocation returns: at most one
        # chunk, read under a valid grant (see the browse authority decision). Revocation does not
        # wait for sends, so a slow client cannot stall it.
        self.registry.ensure_granted(location_id)
        return data, mime, start, size

    def text(self, location_id, item_id, revision):
        location, item = self.registry.resolve(location_id, item_id, revision)
        if item.kind != 'text':
            raise BrowseError(*UNSUPPORTED_KIND)
        with self.registry.open_source(location_id, item_id, revision) as handle:
            try:
                content = handle.read_all(TEXT_MAX_BYTES)
            except SourceRefused as error:
                raise refusal(error.reason) from None
        if is_sql_dump(content):
            raise refusal('sql')
        try:
            text = content.decode('utf-8', 'strict')
        except UnicodeDecodeError:
            raise BrowseError(422, 'This text is not valid UTF-8. MultiWell shows text only in UTF-8.') from None
        return {'locationId': location.id, 'itemId': item.id, 'revision': item.revision, 'mime': 'text/plain', 'text': text}

    def close(self):
        with self._probe_lock:
            self._probe_cache.clear()
        self.cache.close()

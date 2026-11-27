"""What a model is given for an item: the content the app's own reader would show, checked the same
way. Word, RTF and ODT go through the reader's sandboxed conversion (`browse_documents.convert`),
in the worker's process group, so that stopping the job stops the conversion. Presentations, sheets,
old word processors and EPUB give the text LibreOffice and pandoc made (`document_derived.item_text`).
With `keep`, a run's item, that text and for Word, RTF and ODT too goes into the record. This is the one
place converted text enters a record: opening a file writes none. Off, as for a sample, nothing is written.
HTML is taken apart here and never rendered.

A PDF or a video is never handed over as its file. A model gets `item_parts`: a PDF's text page by page
with a picture of each scanned page, or a video's frames at a stated interval with the time of each,
in words that say which picture is which. These are made for the item and thrown away, under limits
on how many and how large, and the digest covers all of it, so a run that sends them proves what it
sends is what the question counted, as it does for text. A model that cannot read pictures can still
read a PDF that has none. Embedding reads the same `open_pdf`, `slide_pages` and `open_video`, a place at a time.
"""
from contextlib import contextmanager
from dataclasses import dataclass
import math
import os
from pathlib import Path

from .browse_documents import CONVERT_FORMATS, CONVERT_INPUT_MAX, DERIVE_FORMATS, HEAD_BYTES, check_head, convert, document_format, is_sql_dump, words_of
from .browse_locations import REFUSALS
from .checked_media import bundled_ffmpeg, frame_at
from .document_derived import MissingTool, item_text, slides_pdf
from .document_tools import INPUT_MAX
from .pdf_pages import LockedPdf, TooManyPages, blank, open_pages
from .source_handles import SourceHandle, SourceRefused, probe_media
from .task_models import MAX_PROMPT_CHARS, MAX_READ_BYTES, ItemFailed, Picture, check_picture
from .vault_record import TooLarge, digest_of

NOT_READ = 'MultiWell does not read this kind of file.'
UNREADABLE = 'This document could not be read.'
LOCKED = 'This PDF is locked with a password, so it could not be read.'
TOO_MANY_PAGES = 'This PDF has more pages than MultiWell reads in one file.'
TOO_MANY_PICTURES = 'This PDF has more scanned pages than a model can take at once.'
NEEDS_EYES = 'This PDF has scanned pages, and this model cannot read pictures.'
NO_VIDEO = 'This file has no picture track to take frames from.'
NOT_PLAYABLE = 'This recording could not be read.'
TOO_LARGE = 'This file is too large to give to a model.'
DEFAULT_FRAME_SECONDS = 30      # the length of a transcript passage, so frames and words keep the same pace
MAX_ITEM_PICTURES = 16          # for one model call: every picture goes in one prompt
MAX_ITEM_PICTURE_BYTES = 64 * 1024 * 1024


def _bytes_of(store, identity, limit):
    """The original, proven to be what was fingerprinted."""
    try:
        data = store.read_original(identity.path, limit)
    except TooLarge:
        raise ItemFailed(TOO_LARGE) from None
    if digest_of(data) != identity.fingerprint:
        raise ItemFailed('This file changed while it was being read.')
    return data


def _checked_head(data, fmt):
    try:
        check_head(data[:HEAD_BYTES], fmt)
    except SourceRefused as error:
        raise ItemFailed(NOT_READ if error.reason == 'sql' else UNREADABLE) from None


def _reason_for(error):
    if error.reason == 'sql':
        return NOT_READ
    return REFUSALS[error.reason][1] if error.reason in ('timeout', 'too-much-memory', 'memory-unwatched', 'too-large') else UNREADABLE


def _document(store, identity, keep, record=True):
    fmt = document_format(identity.path.rsplit('/', 1)[-1])
    if fmt in DERIVE_FORMATS:
        try:
            return item_text(store, identity, fmt, keep=keep, record=record).encode()
        except MissingTool as error:
            raise ItemFailed(str(error)) from None
        except SourceRefused as error:
            raise ItemFailed(_reason_for(error)) from None
    if fmt in CONVERT_FORMATS and keep:
        # A task's item is the act that puts a Word, RTF or ODT file's text into the record. Without the tools, or if they
        # fail, the model still gets textutil's words below.
        try:
            return item_text(store, identity, fmt, keep=True, record=record).encode()
        except (MissingTool, SourceRefused):
            pass
    if fmt in CONVERT_FORMATS:
        def load():
            data = _bytes_of(store, identity, CONVERT_INPUT_MAX)
            if is_sql_dump(data[:HEAD_BYTES]):
                raise ItemFailed(NOT_READ)
            return data
        try:
            html, cut = convert(load, fmt, own_group=False)  # this runs in the job worker
        except SourceRefused:
            raise ItemFailed(UNREADABLE) from None
        if cut:
            raise ItemFailed('This item is too long for this model.')
    elif fmt == 'html':
        data = _bytes_of(store, identity, MAX_READ_BYTES)
        _checked_head(data, 'html')
        html = data.decode('utf-8', 'replace')
    else:
        raise ItemFailed(NOT_READ)
    words = words_of(html)
    if not words:
        raise ItemFailed(UNREADABLE)
    return words.encode()


@contextmanager
def _reading_pages(fill, fingerprint=None, *, text=True, count=None):
    try:
        with (open_pages(fill, fingerprint) if text else open_pages(fill, fingerprint, text=False, count=count)) as pages:
            yield pages
    except LockedPdf:
        raise ItemFailed(LOCKED) from None
    except TooManyPages:
        raise ItemFailed(TOO_MANY_PAGES) from None
    except TooLarge:
        raise ItemFailed(TOO_LARGE) from None
    except SourceRefused as error:
        raise ItemFailed(_reason_for(error)) from None


def open_pdf(store, identity, *, text=True, count=None):
    """An item's pages, proven to be of the bytes fingerprinted. A damaged PDF fails this item alone."""
    return _reading_pages(lambda descriptor: store.copy_original(identity.path, descriptor, INPUT_MAX), identity.fingerprint, text=text, count=count)


class _NoPdf(Exception):
    pass


@contextmanager
def slide_pages(store, identity, keep):
    """Presentation slides as pages, from the PDF ticket 36 keeps in `_multiwell/derived/`, or None when there
    is no PDF: a sample writes nothing, so it finds one only if a run made it. Text is enough for a place then.
    With `keep` a conversion goes on that shelf and nothing goes in the record."""
    if keep:
        try:
            item_text(store, identity, 'slides', keep=True, record=False)
        except MissingTool as error:
            raise ItemFailed(str(error)) from None
        except SourceRefused as error:
            if error.reason != 'document-unreadable':     # slides with no text still have their PDF
                raise ItemFailed(_reason_for(error)) from None

    def fill(descriptor):
        if not slides_pdf(store, identity, descriptor):
            raise _NoPdf
    try:
        with _reading_pages(fill) as pages:
            yield pages
    except _NoPdf:
        yield None


class Video:
    """One recording, open on a checked descriptor. Duration and tracks are from the bundled probe."""

    def __init__(self, handle, duration, has_video, has_audio):
        self.handle = handle
        self.duration = duration
        self.has_video = has_video
        self.has_audio = has_audio

    def frame(self, seconds):
        """The frame at that time, or None past the last one: a container's length can run past its pictures."""
        try:
            return frame_at(self.handle, seconds)
        except SourceRefused as error:
            if error.reason == 'unsupported':
                return None
            raise ItemFailed(NOT_PLAYABLE) from None


@contextmanager
def open_video(store, identity):
    """A video or a recording, proven to be of the bytes fingerprinted, read through its descriptor only."""
    try:
        with store.opened(identity.path) as (descriptor, seen):
            handle = SourceHandle(descriptor, seen, None)   # the store closes it
            if handle.sha256() != identity.fingerprint:
                raise ItemFailed('This file changed while it was being read.')
            found = probe_media(handle, os.environ.get('SESSION_SEARCH_FFPROBE') or str(Path(bundled_ffmpeg()).with_name('ffprobe')))
            if not found['duration']:
                raise SourceRefused('unsupported')
            yield Video(handle, found['duration'], found['has_video'], found['has_audio'])
    except SourceRefused:
        raise ItemFailed(NOT_PLAYABLE) from None


def frame_times(duration, seconds, most):
    """(the seconds between frames, the time of each): the middle of each stretch of `seconds`, so that a frame
    stands for the stretch around it. Past `most` frames the stretch grows to fit; the caller says the one used."""
    step = max(seconds, duration / most)
    count = max(1, math.floor(duration / step))
    return step, [min(step, duration / count) * (number + .5) for number in range(count)]


def clock(seconds):
    whole = int(seconds)
    return f'{whole // 3600}:{whole % 3600 // 60:02d}:{whole % 60:02d}'


@dataclass(frozen=True)
class ItemParts:
    """What a model gets for an item: its words, and any pictures made from it."""
    words: bytes
    pictures: tuple = ()

    @property
    def digest(self):
        """Of everything that goes. For an item of words alone, the digest of those words."""
        if not self.pictures:
            return digest_of(self.words)
        return digest_of(' '.join([digest_of(self.words), *(digest_of(picture.data) for picture in self.pictures)]))


def _add_picture(found, data):
    if len(found) >= MAX_ITEM_PICTURES or sum(len(picture.data) for picture in found) + len(data) > MAX_ITEM_PICTURE_BYTES:
        raise ItemFailed(TOO_MANY_PICTURES)
    found.append(Picture(data))
    return len(found)


def _pdf_parts(store, identity, pictures):
    lines, found = [], []
    with open_pdf(store, identity) as pages:
        for number in range(1, pages.count + 1):
            if not pages.scanned(number):
                lines.append(f'[Page {number}]\n{pages.text(number)}')
                continue
            drawn = pages.picture(number)
            if blank(drawn):
                continue
            if not pictures:
                raise ItemFailed(NEEDS_EYES)
            lines.append(f'[Page {number}: a scanned page, given as picture {_add_picture(found, drawn)}.]')
    if not lines:
        raise ItemFailed(UNREADABLE)
    try:
        words = '\n\n'.join(lines).encode()
    except UnicodeEncodeError:  # the reader gave text that is not valid Unicode: this document cannot be read
        raise ItemFailed(UNREADABLE) from None
    return ItemParts(words, tuple(found))


def _video_parts(store, identity, frame_seconds):
    lines, found = [], []
    with open_video(store, identity) as video:
        if not video.has_video:
            raise ItemFailed(NO_VIDEO)
        step, times = frame_times(video.duration, frame_seconds, MAX_ITEM_PICTURES)
        for seconds in times:
            frame = video.frame(seconds)
            if frame is not None:
                lines.append(f'Picture {_add_picture(found, frame)}: the frame at {clock(seconds)}.')
        words = f'A video lasting {clock(video.duration)}, with a frame every {round(step)} seconds.'
    if not found:
        raise ItemFailed(NOT_PLAYABLE)
    return ItemParts('\n'.join([words, *lines]).encode(), tuple(found))


def item_parts(store, identity, *, keep=False, frame_seconds=DEFAULT_FRAME_SECONDS, pictures=True):
    """What a model gets for an item. `pictures` says whether this model can take them."""
    if identity.kind == 'pdf':
        return _pdf_parts(store, identity, pictures)
    if identity.kind == 'video':
        return _video_parts(store, identity, frame_seconds)
    return ItemParts(item_content(store, identity, keep))


def check_size(kind, path, size):
    """Refuses, from its size alone, an item that could only be refused after reading it. A
    character is at most four bytes, so longer text cannot fit whatever it says."""
    if kind == 'image':
        check_picture(size)
    elif kind == 'pdf' and size > INPUT_MAX:
        raise ItemFailed(TOO_LARGE)
    elif kind == 'text' and size > 4 * MAX_PROMPT_CHARS:
        raise ItemFailed('This item is too long for this model.')
    elif kind == 'document':
        fmt = document_format(path.rsplit('/', 1)[-1])
        if size > (INPUT_MAX if fmt in DERIVE_FORMATS else CONVERT_INPUT_MAX if fmt in CONVERT_FORMATS else MAX_READ_BYTES):
            raise ItemFailed(TOO_LARGE)


def item_content(store, identity, keep=False, record=True):
    """The bytes a model gets for an item. A text item is its bytes, a document its words. With
    `record` off a conversion is still kept in `_multiwell/derived/`, but nothing reaches the record."""
    if identity.kind == 'document':
        return _document(store, identity, keep, record)
    data = _bytes_of(store, identity, MAX_READ_BYTES)
    if identity.kind == 'text':
        _checked_head(data, 'text')
    return data

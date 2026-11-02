"""What a model is given for an item: the content the app's own reader would show, checked the same
way. Word, RTF and ODT go through the reader's sandboxed conversion (`browse_documents.convert`),
in the worker's process group, so that stopping the job stops the conversion. Presentations, sheets,
old word processors and EPUB give the text LibreOffice and pandoc made (`document_derived.item_text`).
With `keep`, a run's item, that text and for Word, RTF and ODT too goes into the record. This is the one
place converted text enters a record: opening a file writes none. Off, as for a sample, nothing is written.
HTML is taken apart here and never rendered. Audio, video and PDF pages are ticket 33's: until then
those items are handed over as their bytes, for a model that says it can read them.
"""
from .browse_documents import CONVERT_FORMATS, CONVERT_INPUT_MAX, DERIVE_FORMATS, HEAD_BYTES, check_head, convert, document_format, is_sql_dump, words_of
from .browse_locations import REFUSALS
from .document_derived import MissingTool, item_text
from .document_tools import INPUT_MAX
from .source_handles import SourceRefused
from .task_models import MAX_PROMPT_CHARS, MAX_READ_BYTES, ItemFailed, check_picture
from .vault_record import TooLarge, digest_of

NOT_READ = 'MultiWell does not read this kind of file.'
UNREADABLE = 'This document could not be read.'


def _bytes_of(store, identity, limit):
    """The original, proven to be what was fingerprinted."""
    try:
        data = store.read_original(identity.path, limit)
    except TooLarge:
        raise ItemFailed('This file is too large to give to a model.') from None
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


def _document(store, identity, keep):
    fmt = document_format(identity.path.rsplit('/', 1)[-1])
    if fmt in DERIVE_FORMATS:
        try:
            return item_text(store, identity, fmt, keep=keep).encode()
        except MissingTool as error:
            raise ItemFailed(str(error)) from None
        except SourceRefused as error:
            raise ItemFailed(_reason_for(error)) from None
    if fmt in CONVERT_FORMATS and keep:
        # A task's item is the act that puts a Word, RTF or ODT file's text into the record. Without the tools, or if they
        # fail, the model still gets textutil's words below.
        try:
            return item_text(store, identity, fmt, keep=True).encode()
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


def check_size(kind, path, size):
    """Refuses, from its size alone, an item that could only be refused after reading it. A
    character is at most four bytes, so longer text cannot fit whatever it says."""
    if kind == 'image':
        check_picture(size)
    elif kind == 'text' and size > 4 * MAX_PROMPT_CHARS:
        raise ItemFailed('This item is too long for this model.')
    elif kind == 'document':
        fmt = document_format(path.rsplit('/', 1)[-1])
        if size > (INPUT_MAX if fmt in DERIVE_FORMATS else CONVERT_INPUT_MAX if fmt in CONVERT_FORMATS else MAX_READ_BYTES):
            raise ItemFailed('This file is too large to give to a model.')


def item_content(store, identity, keep=False):
    """The bytes a model gets for an item. A text item is its bytes, a document its words."""
    if identity.kind == 'document':
        return _document(store, identity, keep)
    data = _bytes_of(store, identity, MAX_READ_BYTES)
    if identity.kind == 'text':
        _checked_head(data, 'text')
    return data

"""What a model is given for an item: the content the app's own reader would show, checked the same
way. Word, RTF and ODT go through the reader's sandboxed conversion (`browse_documents.convert`),
in the worker's process group, so that stopping the job stops the conversion;
HTML is taken apart here and never rendered. Audio, video and PDF pages are ticket 33's: until then
those items are handed over as their bytes, for a model that says it can read them.
"""
from html.parser import HTMLParser
import re

from .browse_documents import CONVERT_FORMATS, CONVERT_INPUT_MAX, HEAD_BYTES, check_head, convert, document_format, is_sql_dump
from .source_handles import SourceRefused
from .task_models import MAX_PROMPT_CHARS, MAX_READ_BYTES, ItemFailed, check_picture
from .vault_record import TooLarge, digest_of

_BLOCKS = {'p', 'div', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'blockquote', 'pre'}
_HIDDEN = {'script', 'style', 'head', 'title', 'template', 'noscript'}
NOT_READ = 'MultiWell does not read this kind of file.'
UNREADABLE = 'This document could not be read.'


class _Words(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.hidden = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in _HIDDEN:
            self.hidden += 1
        elif tag in _BLOCKS:
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in _HIDDEN and self.hidden:
            self.hidden -= 1
        elif tag in _BLOCKS:
            self.parts.append('\n')

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def words_of(html):
    parser = _Words()
    parser.feed(html)
    parser.close()
    return re.sub(r'\n\s*\n\s*', '\n\n', ''.join(parser.parts)).strip()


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


def _document(store, identity):
    fmt = document_format(identity.path.rsplit('/', 1)[-1])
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
    elif kind == 'document' and size > (CONVERT_INPUT_MAX if document_format(path.rsplit('/', 1)[-1]) in CONVERT_FORMATS else MAX_READ_BYTES):
        raise ItemFailed('This file is too large to give to a model.')


def item_content(store, identity):
    """The bytes a model gets for an item. A text item is its bytes, a document its words."""
    if identity.kind == 'document':
        return _document(store, identity)
    data = _bytes_of(store, identity, MAX_READ_BYTES)
    if identity.kind == 'text':
        _checked_head(data, 'text')
    return data

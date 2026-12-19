"""Decide when to upgrade a PowerPoint index and which places can be published together."""
from contextlib import contextmanager
from dataclasses import dataclass
import os

from . import document_derived, index_places as places, pptx_notes
from .document_derived import MissingTool, _copy_original, indexed_slides_pdf, item_text
from .document_tools import workspace
from .embedding_pieces import Prepared, page_pieces, signature, text_pieces
from .slide_conversion import Sidecar
from .source_handles import SourceRefused
from .task_input import UNREADABLE, _NoPdf, _reading_pages, _reason_for, item_content
from .task_models import ItemFailed

# Bump when what counts as a note changes. This invalidates checked absences too.
PPTX_NOTES_VERSION = 'pptx-notes-4'


@dataclass(frozen=True)
class Retained:
    count: int


def _attempt_version(tools):
    return f"{PPTX_NOTES_VERSION}:{os.environ.get('SESSION_SEARCH_VERSION', '0.1.0')}:{tools.signature}"


def _complete(path, fingerprint):
    return signature(path, fingerprint, notes_version=PPTX_NOTES_VERSION)


def plan(indexed_row, revision):
    """True if the deck needs work. Listing uses the indexed fingerprint for an unchanged
    size and date. A run supplies the fingerprint it verified. Neither check opens the deck."""
    if indexed_row is None or indexed_row['fingerprint'] != revision:
        return True
    if indexed_row['signature'] == _complete(indexed_row['path'], revision):
        return False
    return indexed_row['notes_failed_in'] != _attempt_version(document_derived.find_tools())


def _checked_notes(job, kept, pages, save):
    """Rows, a verified empty list, or a failed read. Only a missing sidecar can use cached absence."""
    store, identity = job.store, job.identity
    cache = save and kept.sidecar is Sidecar.ABSENT
    if cache and places.pptx_without_notes(identity.fingerprint, PPTX_NOTES_VERSION):
        return []

    stamp = store.file_key(identity.path)
    rows = kept.notes
    if rows is not None and sum(row['page'] is not None for row in rows) == pages:
        if store.identify(identity.path).fingerprint != identity.fingerprint:
            raise SourceRefused('changed')
    else:
        # Recover against the kept PDF's actual page count without changing the conversion.
        with workspace('.pptx') as space:
            _copy_original(store, identity, space)
            rows = pptx_notes.read_notes(space.input, pages)
    if store.file_key(identity.path) != stamp:
        raise SourceRefused('changed')
    if cache and rows == []:
        places.remember_no_notes(identity.fingerprint, PPTX_NOTES_VERSION, job.last_check)
    return rows


def _from_pdf(job, space, kept, pages, conversion_error, attempt):
    identity = job.identity
    slides_only = signature(identity.path, identity.fingerprint)
    if kept.sidecar is Sidecar.LEGACY:
        # A legacy PDF on its own gives no evidence of an attempted notes read.
        if conversion_error is not None:
            previous = places.pptx_notes_failed(space.id, identity, attempt, job.seen, job.last_check)
            if previous is not None:
                raise ItemFailed(_reason_for(conversion_error))
        return Prepared(page_pieces(identity, pages, 'slide', True), slides_only)

    pieces = page_pieces(identity, pages, 'slide', True)
    rows = _checked_notes(job, kept, pages.count, space is not None)
    if rows is None:
        if space is not None:
            previous = places.pptx_notes_failed(space.id, identity, attempt, job.seen, job.last_check)
            if previous is not None and previous['has_notes']:
                return Retained(previous['places'])
        return Prepared(pieces, slides_only)

    for row in rows:
        if row['page'] is not None and not row['cut']:
            slide, page = row['slide'], row['page']
            pieces.extend(text_pieces(identity, row['notes'], f'slide-{slide}/{places.SPEAKER_NOTE}', slide=slide, page=page))
    return Prepared(pieces, _complete(identity.path, identity.fingerprint))


@contextmanager
def prepare(job, space):
    """Yield Prepared or Retained, or raise ItemFailed. Keep pages open for lazy pictures.
    A sample (space is None) can read the shelf but cannot publish a conversion or an attempt."""
    store, identity = job.store, job.identity
    tools = document_derived.find_tools()
    attempt = _attempt_version(tools)
    tried = space is not None and places.pptx_notes_failed_in(space.id, identity, attempt)
    conversion_error = missing = None
    if space is not None and not tried:
        try:
            item_text(store, identity, 'slides', keep=True, tools=tools, record=False)
        except MissingTool as error:
            missing = str(error)
        except SourceRefused as error:
            if error.reason != 'document-unreadable':
                raise ItemFailed(_reason_for(error)) from None
            conversion_error = error  # a kept PDF can still be indexed

    kept = None

    def fill(descriptor):
        nonlocal kept
        kept = indexed_slides_pdf(store, identity, descriptor, tools=tools)
        if kept is None:
            raise _NoPdf

    try:
        with _reading_pages(fill) as pages:
            yield _from_pdf(job, space, kept, pages, conversion_error, attempt)
    except _NoPdf:
        if missing:
            raise ItemFailed(missing) from None
        if conversion_error is not None or tried:
            raise ItemFailed(UNREADABLE) from None
        text = item_content(store, identity, space is not None, record=False).decode()
        yield Prepared(text_pieces(identity, text), _complete(identity.path, identity.fingerprint))

"""Shared model inputs and publication signatures for an item's search places."""
from dataclasses import dataclass
import hashlib
import json
import os
from typing import Callable

from .pdf_pages import blank
from .vault_record import digest_of

VERSION = 'places-1'        # how items are cut into places: a new value re-embeds everything
PASSAGE_CHARS = 1200        # about two minutes of speech


@dataclass(frozen=True)
class Piece:
    """One place, and how to get what the model reads for it. `load` gives None for nothing to embed."""
    place: str
    view: str                   # text or picture
    input: str                  # a digest of what the model would read
    load: Callable
    text: str = ''
    fields: tuple = ()          # of index_places.PLACE_FIELDS: (name, value)

    def row(self, vector):
        return {'place': self.place, 'view': self.view, 'input': self.input, 'text': self.text, 'vector': vector, **dict(self.fields)}


def passages_of(text, target=PASSAGE_CHARS):
    """Text cut at blank lines, then lines, then words, into pieces of at most `target` characters. Nothing
    is decided about meaning: this is the same mechanical cut as `chunk_cues`, by length and not by time."""
    pieces, current = [], ''
    for part in text.replace('\r\n', '\n').split('\n'):
        part = part.strip()
        while len(part) > target:
            cut = part.rfind(' ', 0, target)
            cut = cut if cut > 0 else target
            pieces += [current] if current else []
            pieces.append(part[:cut].strip())
            current, part = '', part[cut:].strip()
        if current and len(current) + len(part) + 1 > target:
            pieces.append(current)
            current = ''
        current = f'{current}\n{part}' if current and part else (current or part)
    pieces += [current] if current.strip() else []
    return [piece.strip() for piece in pieces if piece.strip()]


def _title(path):
    return os.path.splitext(path.rsplit('/', 1)[-1])[0]


def signature(path, fingerprint, transcript_digest=None, frame_seconds=None, *, notes_version=None):
    parts = [VERSION, fingerprint, _title(path), transcript_digest, frame_seconds]
    if notes_version is not None:
        parts.append(notes_version)
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()


def text_piece(identity, text, place, **fields):
    """A text place, in the space's own text form (embedding_identity's text_representation)."""
    sent = f'title: {_title(identity.path)} | text: {text}'
    return Piece(place, 'text', digest_of(sent), lambda: sent, text, tuple(fields.items()))


def picture(identity, place, load, **fields):
    made = digest_of(f'{VERSION}:{identity.fingerprint}:{place}')
    return Piece(place, 'picture', made, load, '', tuple(fields.items()))


def text_pieces(identity, text, prefix='passage', **fields):
    return [text_piece(identity, passage, f'{prefix}-{number}', passage=number, **fields) for number, passage in enumerate(passages_of(text), 1)]


def page_pieces(identity, pages, name, always_picture):
    """A page's text, and its picture if it has no text or if the pictures are the point of it."""
    pieces = []
    for number in range(1, pages.count + 1):
        fields = {name: number}
        pieces += text_pieces(identity, pages.text(number), f'{name}-{number}/passage', **fields) if not pages.scanned(number) else []
        if always_picture or pages.scanned(number):
            def load(number=number):
                drawn = pages.picture(number)
                return None if blank(drawn) else drawn
            pieces.append(picture(identity, f'{name}-{number}/picture', load, **fields))
    return pieces


@dataclass(frozen=True)
class Prepared:
    pieces: list[Piece]
    signature: str

"""Embedding as a kind of work for the runner: every kind of item into one space, as places.

`EmbedWork` is what `task_runner.WORK` holds for a task that makes vectors. Its output is places in the
vault's index (index_places), not record entries. Items come from the runner's plan like any other,
so there is no list to cap. An item becomes places, made a batch at a time:

- text and documents: passages of their text, a document through its converted text
- PDFs: the text of each page and, for a scanned page, its picture
- presentations: each slide's text and picture, from the PDF ticket 36 keeps; passages if there is none.
  Checked PPTX speaker notes are separate text places for slides with a PDF page.
- pictures: the picture
- video: transcript passages where there is a transcript, and a frame at the task's stated interval
- audio: transcript passages. No transcript is this item's failure, with its reason: nothing here transcribes

A transcript is the timed one in this index's `transcripts/`, matched by fingerprint, or failing that the
words of a record's `transcript` entry for these bytes, which have no times: their places are passages.

Stopping keeps what is done. Each batch is stored before the next is made, the job can be stopped between
batches, and a place's input digest finds what the index already holds, so nothing is embedded twice. A
place of a frame or a page picture is digested from what it will be, so that a resumed run does not
have to make it again to find that out.

A sample stops short of delivery as any task does: it embeds a little of each item, stores nothing,
and measures. A sample's seconds are scaled to the whole item, so it gives the time range for a run.

Everything here runs on this Mac: the model's source says so and the run's check holds it to that. So there
is no send to confirm, and Settings that route embedding to another computer do not reach this work.
Consent to that stays where it was, in Settings, for the catalogue's own processing.
"""
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
import stat
import time
from typing import Callable

from . import index_places as places, task_ledger as ledger
from .browse_documents import document_format
from .document_derived import MissingTool, indexed_slides_pdf, item_text
from .embedding_space import SEARCH_MODEL, places_status, space_for
from .ingestion import chunk_cues
from .media_sources import MAX_IMAGE_BYTES, image_jpeg
from .pdf_pages import blank
from .source_handles import SourceRefused
from .storage import current_vault, database, index_root
from .task_input import (DEFAULT_FRAME_SECONDS, NOT_PLAYABLE, UNREADABLE, _NoPdf, _bytes_of, _checked_head, _reading_pages,
                         _reason_for, frame_times, item_content, open_pdf, open_video, slide_pages)
from .task_models import CONVERTED_PICTURES, THIS_MAC, ItemFailed, ModelRef, ModelRefused, model_info, picture_as_jpeg
from .task_scope import listed, readable, time_range
from .vault_record import ItemIdentity, RecordError, RebuildProblem, digest_of

BATCH = 16
PASSAGE_CHARS = 1200        # about two minutes of speech: small enough that a place is a place
MAX_PLACES = 20_000         # in one item
MAX_FRAMES = 4096           # the most frames ingestion keeps for one recording
MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024
SAMPLE_PLACES = 32          # of one item in a sample
VERSION = 'places-1'        # how items are cut into places: a new value re-embeds everything
# Bumping this invalidates saved no-notes records and retries indexed decks.
# Bump whenever what counts as a note changes, e.g. how ambiguous notes links are handled.
PPTX_NOTES_VERSION = 'pptx-notes-4'  # retry decks whose conversion may have missed notes
NO_TRANSCRIPT = 'This recording has no transcript yet, so there is nothing to search in it. Transcribe it first.'
TOO_MANY_PLACES = 'This item is too long to search in one piece.'
NOT_A_PICTURE = 'This picture could not be read.'
NEEDS_REBUILD = "This vault's search index was made by a different model. Rebuild it to make it searchable again; nothing is mixed in the meantime."
REBUILD_COST = ('Search vectors are not kept in the record. A rebuild keeps the record, the tasks, the originals and any older catalogue; '
                'it removes every search vector made for this vault, and every item is then read and embedded again, in about the time a first run takes.')


TIME_BASIS = 'The shortest and longest whole items measured on this Mac, times how many there are. A long recording can take far longer than a short one, so this is a rough range.'


def still_reachable(store, hit, folders):
    """Whether a result about to be returned is still there to be reached, for the page of results alone. An item:
    in a folder of the vault now, of a kind that may be read, and listed as it was when it was embedded. A speaker
    note also requires the original's fingerprint, as the slide address can change even if size and date stay. A
    catalogue's source: inside one of those folders, or a file the app holds for this vault in this vault's own
    index, where migration puts My library's kept sources; and still what it was bound or recorded as. Runs
    with the vault's index in scope, so another vault's files are never this vault's own."""
    from .source_bindings import binding_for, bound_location, still_bound
    if hit['path'] is not None:
        path = hit['path']
        try:
            if path.split('/')[0] not in store.folders or not readable(path) or store.seen(path) != tuple(hit['_seen']):
                return False
            return hit['place'].get('kind') != places.SPEAKER_NOTE or same_original(store, path, hit['_fingerprint'])
        except (OSError, RecordError):
            return False
    recording, path, size = hit['_source']
    binding = binding_for(recording)
    location = os.path.realpath(bound_location(binding) if binding is not None else path)
    roots = (*folders, index_root())
    if not any(location.startswith(os.path.realpath(root).rstrip('/') + '/') for root in roots):
        return False
    if binding is not None:
        return still_bound(binding)
    try:
        info = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISREG(info.st_mode) and (size is None or info.st_size == size)


VERIFIED_LIMIT = 4096
_verified = {}      # (vault, path, RecordStore.file_key) -> the fingerprint those bytes were hashed to, in this engine


def same_original(store, path, fingerprint):
    """Whether the original at `path` is still the bytes a record was made from (`fingerprint`). The bytes are hashed
    unless this engine hashed this same file already: the same size, modified and changed times, inode and device,
    so a replacement that keeps size and date is hashed again. A hash is remembered only if the file did not change
    while it was read."""
    key = (current_vault(), path, *store.file_key(path))
    if _verified.get(key) == fingerprint:
        return True
    found = store.identify(path).fingerprint
    if key != (current_vault(), path, *store.file_key(path)):
        return False
    while len(_verified) >= VERIFIED_LIMIT:
        _verified.pop(next(iter(_verified)))
    _verified[key] = found
    return found == fingerprint


def still_said(store, hit):
    """Whether a recording's text place is still a passage of its transcript as it is now, at the same place in it:
    the same times for a timed transcript, the same passage number for one without. A transcript replaced or retimed
    in the record or in this index stops answering through its old places at once, before any run makes new ones.
    Other places are made from the original's own bytes, which `still_reachable` holds them to."""
    if hit['kind'] not in ('audio', 'video'):
        return True
    found = transcript_of(store, ItemIdentity(hit['_fingerprint'], hit['path'], hit['kind'], 0))
    if found is None:
        return False
    _digest, chunks, words = found
    place = hit['place']
    if chunks is not None:
        return any(chunk['text'] == hit['_text'] and (chunk['start'], chunk['end']) == (place.get('start'), place.get('end')) for chunk in chunks)
    passages = passages_of(words)
    number = place.get('passage')
    return isinstance(number, int) and 1 <= number <= len(passages) and passages[number - 1] == hit['_text']


def task_spec():
    """The task behind Make searchable: the whole vault, on this Mac, made by hand until a person says otherwise."""
    return {'name': 'Make searchable', 'instruction': 'Put every item in this vault into its search index.', 'model': SEARCH_MODEL,
            'output': {'kind': 'embedding'}, 'scope': {'type': 'vault'}, 'review': False, 'schedule': 'manual'}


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


def _pptx(item):
    return item.kind == 'document' and item.path.lower().endswith('.pptx')


def _signature(path, fingerprint, transcript_digest=None, frame_seconds=None, *, notes=False):
    parts = [VERSION, fingerprint, _title(path), transcript_digest, frame_seconds]
    if notes:
        parts.append(PPTX_NOTES_VERSION)
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()


def _notes_attempt_version():
    return f"{PPTX_NOTES_VERSION}:{os.environ.get('SESSION_SEARCH_VERSION', '0.1.0')}"


def _words(identity, text, place, **fields):
    """A text place, in the space's own text form (embedding_identity's text_representation)."""
    sent = f'title: {_title(identity.path)} | text: {text}'
    return Piece(place, 'text', digest_of(sent), lambda: sent, text, tuple(fields.items()))


def _picture(identity, place, load, **fields):
    made = digest_of(f'{VERSION}:{identity.fingerprint}:{place}')
    return Piece(place, 'picture', made, load, '', tuple(fields.items()))


def _text_pieces(identity, text, prefix='passage', **fields):
    return [_words(identity, passage, f'{prefix}-{number}', passage=number, **fields) for number, passage in enumerate(passages_of(text), 1)]


def _page_pieces(identity, pages, name, always_picture):
    """A page's text, and its picture if it has no text or if the pictures are the point of it."""
    pieces = []
    for number in range(1, pages.count + 1):
        fields = {name: number}
        pieces += _text_pieces(identity, pages.text(number), f'{name}-{number}/passage', **fields) if not pages.scanned(number) else []
        if always_picture or pages.scanned(number):
            def load(number=number):
                drawn = pages.picture(number)
                return None if blank(drawn) else drawn
            pieces.append(_picture(identity, f'{name}-{number}/picture', load, **fields))
    return pieces


@contextmanager
def _pptx_pieces(store, identity, keep, *, try_conversion=True, on_incomplete=None, last_check=None):
    unreadable = missing = None
    if keep and try_conversion:
        try:
            item_text(store, identity, 'slides', keep=True, record=False)
        except MissingTool as error:
            # A kept PDF can still supply places without any converter.
            missing = str(error)
        except SourceRefused as error:
            if error.reason != 'document-unreadable':    # a PDF alone can still be indexed
                raise ItemFailed(_reason_for(error)) from None
            unreadable = error
    kept = None

    def fill(descriptor):
        nonlocal kept
        kept = indexed_slides_pdf(store, identity, descriptor)
        if kept is None:
            raise _NoPdf

    try:
        with _reading_pages(fill) as pages:
            if kept.legacy and on_incomplete is not None:
                on_incomplete(unreadable)
            ordinary = _page_pieces(identity, pages, 'slide', True)
            speaker = []
            # Only reuse a checked absence for a missing sidecar. Always recover a damaged one.
            check_absence = kept.unconfirmed_absence and last_check is not None
            if check_absence and places.pptx_without_notes(identity.fingerprint, PPTX_NOTES_VERSION):
                yield ordinary
                return
            notes = kept.search_notes(store, identity, pages.count)
            if notes is None and on_incomplete is not None:
                # Keep the slides searchable without marking the notes as indexed.
                on_incomplete(None, read_failed=True)
            if check_absence and notes == []:
                places.remember_no_notes(identity.fingerprint, PPTX_NOTES_VERSION, last_check)
            for row in notes or ():
                if row['page'] is not None and not row['cut']:
                    slide, page = row['slide'], row['page']
                    speaker.extend(_text_pieces(identity, row['notes'], f'slide-{slide}/{places.SPEAKER_NOTE}', slide=slide, page=page))
            yield ordinary + speaker
    except _NoPdf:
        if missing:
            raise ItemFailed(missing) from None
        if unreadable is not None or not try_conversion:
            raise ItemFailed(UNREADABLE) from None
        yield _text_pieces(identity, item_content(store, identity, keep, record=False).decode())


def transcript_of(store, identity):
    """(digest, chunks of text with times, or words without). A timed transcript beats one without times."""
    with database() as db:
        row = db.execute('SELECT id,duration FROM recordings WHERE sha256=?', (identity.fingerprint,)).fetchone()
    if row is not None:
        path = index_root() / 'transcripts' / f"{row['id']}.json"
        try:
            size = os.lstat(path).st_size
            found = json.loads(path.read_text()) if size <= MAX_TRANSCRIPT_BYTES else None
            if isinstance(found, dict) and found.get('source_sha256') == identity.fingerprint and isinstance(found.get('cues'), list) and found['cues']:
                duration = row['duration'] or max(float(cue['end']) for cue in found['cues'])
                chunks = chunk_cues(found['cues'], duration, tokenised=str(found.get('engine', '')).startswith('Parakeet'))
                return digest_of(json.dumps(chunks, sort_keys=True)), chunks, None
        except (OSError, ValueError, KeyError, TypeError):
            pass
    try:
        record = store.load(identity.path)
    except (OSError, RecordError):
        return None
    active = (record.machine_entry('transcript') or {}).get('active') if record is not None else None
    if isinstance(active, dict) and active.get('input_digest') == identity.fingerprint and str(active.get('text', '')).strip():
        from .timed_transcript import cues_of
        chunks = cues_of(active['text'])
        return (digest_of(active['text']), chunks, None) if chunks else (digest_of(active['text']), None, active['text'])
    return None


def _spoken(identity, transcript):
    if transcript is None:
        return []
    _digest, chunks, words = transcript
    if chunks is None:
        return _text_pieces(identity, words, 'transcript')
    return [_words(identity, chunk['text'], f"at-{chunk['start']:.3f}-{chunk['end']:.3f}", start=chunk['start'], end=chunk['end']) for chunk in chunks if chunk['text']]


def _image(store, identity):
    def load():
        data = _bytes_of(store, identity, MAX_IMAGE_BYTES)
        suffix = os.path.splitext(identity.path)[1].lower()
        if suffix in CONVERTED_PICTURES:
            data = picture_as_jpeg(data, suffix)     # Pillow here has no HEIF decoder; sips does. No sips: CANNOT_READ
        try:
            return image_jpeg(data, max_edge=1536)     # as ingestion: the same still for the same space
        except Exception:  # noqa: BLE001 - whatever a picture file does to its decoder, it fails alone
            raise ItemFailed(NOT_A_PICTURE) from None
    return [_picture(identity, 'picture', load)]


@contextmanager
def pieces_of(store, identity, keep, frame_seconds, transcript):
    """The places of an item, in order, with whatever they read from held open."""
    kind = identity.kind
    if kind == 'pdf':
        with open_pdf(store, identity) as pages:
            yield _page_pieces(identity, pages, 'page', False)
    elif _pptx(identity):
        with _pptx_pieces(store, identity, keep) as pieces:
            yield pieces
    elif kind == 'document' and document_format(identity.path.rsplit('/', 1)[-1]) == 'slides':
        with slide_pages(store, identity, keep) as pages:
            yield (_page_pieces(identity, pages, 'slide', True) if pages is not None
                   else _text_pieces(identity, item_content(store, identity, keep, record=False).decode()))
    elif kind == 'document':
        yield _text_pieces(identity, item_content(store, identity, keep, record=False).decode())
    elif kind == 'text':
        data = _bytes_of(store, identity, 16 * 1024 * 1024)
        _checked_head(data, 'text')
        yield _text_pieces(identity, data.decode('utf-8', 'replace'))
    elif kind == 'image':
        yield _image(store, identity)
    elif kind == 'audio':
        if transcript is None:
            raise ItemFailed(NO_TRANSCRIPT)
        yield _spoken(identity, transcript)
    elif kind == 'video':
        with open_video(store, identity) as video:
            spoken = _spoken(identity, transcript)
            if not video.has_video:
                if not spoken:
                    raise ItemFailed(NO_TRANSCRIPT)
                yield spoken
                return
            _step, times = frame_times(video.duration, frame_seconds, MAX_FRAMES)
            yield spoken + [_picture(identity, f'frame-{seconds:.3f}', lambda seconds=seconds: video.frame(seconds), time=seconds) for seconds in times]
    else:
        raise ItemFailed(UNREADABLE)


def _batches(pieces):
    """In order, one view at a time: a text and a picture are read differently."""
    group = []
    for piece in pieces:
        if group and (len(group) == BATCH or group[-1].view != piece.view):
            yield group
            group = []
        group.append(piece)
    if group:
        yield group


class EmbedWork:
    """Vectors from a model, into the vault's index. See the module's description."""

    def _space(self, job):
        ref = ModelRef(**job.candidate['model'])
        info = model_info(ref)
        if info.space is None:
            raise ModelRefused('This model does not make search vectors.')
        if info.runs != THIS_MAC:
            raise ModelRefused('Vault search vectors must be made on this Mac.')
        return ref, space_for(ref.key)

    @staticmethod
    def _frame_seconds(job):
        return job.candidate['output'].get('frame_seconds', DEFAULT_FRAME_SECONDS)

    def _signature(self, job, transcript):
        identity = job.identity
        return _signature(identity.path, identity.fingerprint, transcript[0] if transcript else None,
                          self._frame_seconds(job) if identity.kind == 'video' else None, notes=_pptx(identity))

    def already_done(self, job):
        _ref, space = self._space(job)
        identity = job.identity
        row = places.item(space.id, identity.path)
        if row is None:
            return False
        transcript = None if _pptx(identity) else transcript_of(job.store, identity)
        if row['signature'] != self._signature(job, transcript):
            if not (_pptx(identity) and row['fingerprint'] == identity.fingerprint
                    and places.pptx_notes_failed_in(space.id, identity, _notes_attempt_version())):
                return False
        places.seen_again(space.id, identity.path, job.seen)
        return True

    def accept(self, outcome):
        vectors = outcome.result.payload
        if getattr(vectors, 'ndim', 0) != 2 or vectors.shape[1] != places.DIMENSIONS:
            raise ItemFailed('The model returned something other than search vectors.')

    def embed(self, job, ask, sample):
        """Every place of this item, or as many as a sample tries. {'places', 'seconds'}. `ask(read)` is one
        call to the model, with `read` giving a list of what it reads."""
        _ref, space = self._space(job)
        if not places_status()['compatible']:
            raise ModelRefused(NEEDS_REBUILD)
        identity = job.identity
        pptx = _pptx(identity)
        transcript = None if pptx else transcript_of(job.store, identity)
        signature = self._signature(job, transcript)
        stored = tried = 0
        keep = not sample
        attempt_version = _notes_attempt_version()

        retained = None

        def incomplete_notes(error, *, read_failed=False):
            nonlocal signature, retained
            signature = _signature(identity.path, identity.fingerprint)
            if error is None and not read_failed:
                return  # A legacy PDF alone says nothing about an attempted read.
            previous = places.pptx_notes_failed(space.id, identity, attempt_version, job.seen, job.last_check)
            if previous is None:
                return
            if error is not None:
                raise ItemFailed(_reason_for(error)) from None
            if previous['has_notes']:
                # Keep the last complete set of slides and notes together.
                retained = previous['places']

        if pptx and keep:
            tried_this_version = places.pptx_notes_failed_in(space.id, identity, attempt_version)
            inputs = _pptx_pieces(job.store, identity, keep, try_conversion=not tried_this_version,
                                  on_incomplete=incomplete_notes, last_check=job.last_check)
        else:
            inputs = pieces_of(job.store, identity, keep, self._frame_seconds(job), transcript)
        with inputs as pieces:
            if retained is not None:
                return {'places': retained, 'seconds': None}
            prepared = time.monotonic()
            if len(pieces) > MAX_PLACES:
                raise ItemFailed(TOO_MANY_PLACES)
            chosen = pieces[:SAMPLE_PLACES] if sample else pieces
            for group in _batches(chosen):
                job.halt()
                known = places.stored(space.id, [piece.input for piece in group]) if keep else {}
                loaded = [(piece, None if piece.input in known else piece.load()) for piece in group]
                ready = [(piece, what) for piece, what in loaded if what is not None]
                job.halt()
                rows = [piece.row(known[piece.input]) for piece, _what in loaded if piece.input in known]
                if ready:
                    view = group[0].view
                    outcome = ask(lambda: [what if view == 'text' else {'image': what} for _piece, what in ready])
                    if len(outcome.result.payload) != len(ready):
                        raise ItemFailed('The model returned something other than search vectors.')
                    tried += len(ready)
                    rows += [piece.row(vector.tobytes()) for (piece, _what), vector in zip(ready, outcome.result.payload)]
                if keep and rows:
                    places.put(space.id, identity.path, signature, identity.kind, rows, job.last_check)
                stored += len(rows)
            total = len(pieces)
            worked = time.monotonic() - prepared
        if pieces and not stored:
            raise ItemFailed(NOT_PLAYABLE if identity.kind == 'video' else UNREADABLE)
        if keep:
            places.finish(space.id, identity, signature, job.seen, stored, job.last_check)
        # The whole item, from before its fingerprint: reading, conversion, pages and frames are most of the wait for some
        # kinds. Getting ready happens once, so a sample scales only the work that grows with the places it tried.
        whole = time.monotonic() - job.started
        if sample and chosen:
            whole += worked * (total / len(chosen) - 1)
        return {'places': stored, 'seconds': whole if tried and (sample or tried == stored) else None}     # part of an item measures nothing

    def finish(self, store, run):
        """Items that have left the vault leave the index, and exact words are made again from what it holds now."""
        keep, spared = [], []
        for entry in store.originals():
            if isinstance(entry, RebuildProblem):
                spared.append(entry.record)
            elif readable(entry.path):
                keep.append(entry.path)
        places.retire(self._space_of(run).id, keep, spared)
        from .exact_text import refresh_exact_text
        with database() as db:
            refresh_exact_text(db)

    @staticmethod
    def _space_of(run):
        model = run['plan']['candidates'][0]['model']
        return space_for(f"{model['source']}/{model['id']}")


def coverage(store, watch=None, entries=None, *, upgrades=None):
    """How much of the vault its index can find, by kind, from what the folders list now and what the index
    holds: nothing is opened. `changed` looks different from what was embedded; `waiting` was never done.
    Only a run can say an item that looks changed truly is: it compares the bytes."""
    space = space_for()
    held = places.embedded(space.id)
    worded = places.with_words(space.id)
    kinds = {}
    found = set()
    attempt_version = _notes_attempt_version()

    def line(kind):
        return kinds.setdefault(kind, {'items': 0, 'embedded': 0, 'changed': 0, 'waiting': 0, 'places': 0, 'words': 0})
    for entry in listed(store, watch) if entries is None else entries:
        counts = line(entry.kind)
        counts['items'] += 1
        row = held.get(entry.path)
        found.add(entry.path)
        if row is None:
            counts['waiting'] += 1
        elif (row['size'], row['mtime']) != (entry.size, entry.mtime):
            counts['changed'] += 1
        else:
            counts['embedded'] += 1
            counts['places'] += row['places']
            counts['words'] += entry.path in worded
            if (upgrades is not None and _pptx(entry) and row['notes_failed_in'] != attempt_version
                    and row['signature'] != _signature(entry.path, row['fingerprint'], notes=True)):
                upgrades[entry.kind] += 1
    totals = {name: sum(line_[name] for line_ in kinds.values()) for name in ('items', 'embedded', 'changed', 'waiting', 'places', 'words')}
    return {'kinds': kinds, 'total': totals, 'removed': len(set(held) - found), 'compatible': places_status()['compatible']}


def plan(store, *, busy=False, watch=None):
    """What making this vault searchable means, for the person to see before Start. Nothing here reads an
    item or writes anything. `blocked` is why Start cannot go, in plain words, or None."""
    from .desktop_models import model_state
    entries = listed(store, watch)
    upgrades = Counter()
    covered = coverage(store, entries=entries, upgrades=upgrades)
    state = model_state('embedding')
    outstanding = {kind: count for kind, line in covered['kinds'].items()
                   if (count := line['changed'] + line['waiting'] + upgrades[kind])}
    on_mac = state.get('status') == 'ready'
    measures = ledger.measures(ModelRef(**SEARCH_MODEL).key)
    with database() as db:
        vectors = db.execute('SELECT count(*) n FROM index_places').fetchone()['n']
    activity = busy() if callable(busy) else busy
    return {'items': len(entries), 'toDo': outstanding, 'coverage': covered, 'blocked': _blocked(state, covered, activity), 'blocker': activity or None,
            'queueable': _queueable(state, covered, activity),
            'model': {'name': state['name'], 'status': state.get('status'), 'sizeBytes': state['size_bytes'], 'downloadBytes': 0 if on_mac else state['size_bytes']},
            'time': time_range(outstanding, measures) | {'basis': TIME_BASIS}, 'runs': 'this-mac', 'leaves': False,
            'rebuild': {'needed': not covered['compatible'], 'vectors': vectors, 'cost': REBUILD_COST}}


def readiness(busy=False):
    """Current admission gates without walking sources or reading their contents."""
    from .desktop_models import model_state
    state = model_state('embedding')
    covered = {'compatible': places_status()['compatible']}
    return {'blocked': _blocked(state, covered, busy), 'blocker': busy or None, 'queueable': _queueable(state, covered, busy),
            'model': {'name': state['name'], 'status': state.get('status'), 'sizeBytes': state['size_bytes'],
                      'downloadBytes': 0 if state.get('status') == 'ready' else state['size_bytes']}}


def blocked(busy=False):
    """The same answer for Start, without listing the folders: it holds the control lock."""
    return readiness(busy)['blocked']


def _queueable(state, covered, busy):
    """Whether the only thing in the way is a job holding the worker, so Make searchable can wait behind it."""
    return bool(busy) and _blocked(state, covered, None) is None


def _blocked(state, covered, busy):
    if not covered['compatible']:
        return NEEDS_REBUILD
    if not state.get('packages_ready', True):
        return f"{state['name']} cannot run on this Mac yet: its parts are missing."
    if state.get('status') == 'downloading':
        return f"{state['name']} is still downloading."
    if state.get('status') != 'ready':
        return f"Download {state['name']} first."
    if busy:
        if not isinstance(busy, dict):
            return 'Another task is running. Start this one when it has finished.'
        operation = busy.get('operation')
        if operation == 'task':
            where = 'another vault' if busy.get('vaultId') and busy['vaultId'] != current_vault() else 'this vault' if busy.get('vaultId') else 'an unidentified vault'
            # Another vault's work is named by its task only; its run is that vault's business.
            identity = f" (run {busy['runId'][:8]})" if busy.get('runId') and where == 'this vault' else ''
            name = busy.get('taskName')
            work = f'{name} in {where}' if isinstance(name, str) and name else f'A task in {where}{identity}'
        else:
            work = {'import': 'An import', 'process': 'Library processing', 'download': 'A model download'}.get(operation, 'An unidentified engine job')
        if busy.get('state') in {'idle', 'paused', 'error'} and operation != 'download':
            return f'{work} is finishing or recovering. Waiting for its owned worker to stop; availability is checked automatically.'
        progress = f" ({busy['completed']} of {busy['queued']} items)" if busy.get('queued') else ''
        return f'{work} is running{progress}. Availability is checked automatically.'
    return None

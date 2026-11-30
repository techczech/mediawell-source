"""Durable index-space provenance and explicit rebuilds; source/evidence IDs survive.

An embedding space is what vectors can be compared in: one model at one revision, with one way of
preparing what it reads. `SPACES` is the seam: a model that makes vectors is one entry here, reached
through a `ModelRef` like any other model, and every vector in a vault's index says which space it is
in (index_places), so a second space would sit beside the first and never mix with it. There is one
today. `PLACES_KEY` speaks for a vault's places and `KEY` for a catalogue's passages: a second space
needs its own record of identity, under a key of its own.
"""
from dataclasses import dataclass
import hashlib
import json
from typing import Callable

import numpy as np
from .storage import database, DESKTOP
from .desktop_config import DesktopError

KEY = 'embedding-space'
PROVENANCE_KEY = 'embedding-space-provenance'
PLACES_KEY = 'embedding-space-places'
PLACES_GENERATION = 'embedding-places-generation'
REBUILD_ASK = 'embedding-places-rebuild-ask'


def embedding_identity():
    from .desktop_models import CATALOGUE
    row = CATALOGUE['embedding']
    return dict(model=row['repo'], revision=row['revision'], dimensions=768,
                normalisation='l2-float32', representation='text-and-image/embeddinggemma-2',
                query_prompt='SearchQuery', document_prompt='default',
                text_representation='title: {title} | text: {transcript}',
                image_representation='sampled-jpeg-or-normalised-still/v1')


def _on_this_mac(inputs, query=False):
    from .desktop_inference import encode_here
    return encode_here(inputs, query)


@dataclass(frozen=True)
class EmbeddingSpace:
    identity: Callable      # the record of what made these vectors
    encode: Callable        # (inputs, query=False) -> an array of vectors, on this Mac only

    @property
    def id(self):
        return hashlib.sha256(json.dumps(self.identity(), sort_keys=True).encode()).hexdigest()[:32]

    def query_vector(self, words=None, picture=None):
        """The vector of one query. Words are a query to the model; a picture is simply itself,
        prepared as the pictures in the space were."""
        return self.encode([words], query=True)[0] if picture is None else self.encode([{'image': picture}])[0]


SPACES = {'multiwell/embedding': EmbeddingSpace(embedding_identity, _on_this_mac)}
SEARCH_MODEL = {'source': 'multiwell', 'id': 'embedding'}


def space_for(key=None):
    """The space of a model, by `ModelRef.key`, or MultiWell's own."""
    return SPACES[key or 'multiwell/embedding']


def makes_vectors(model):
    return f"{model.get('source')}/{model.get('id')}" in SPACES


def _value(db, key):
    row = db.execute('SELECT value FROM metadata WHERE key=?', (key,)).fetchone()
    try:
        return json.loads(row[0]) if row else None
    except (ValueError, TypeError):
        return {'invalid': True}


def _put(db, key, value):
    db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (key, json.dumps(value, sort_keys=True)))


def migrate_embedding_provenance(db):
    if not DESKTOP:
        return
    if _value(db, PROVENANCE_KEY) is not None:
        return
    rows = db.execute('SELECT p.text_vector,p.frame_vector,r.index_version FROM passages p JOIN recordings r ON r.id=p.recording_id')
    # Inspect one row at a time: migration must not materialise a large legacy index.
    valid = True
    count = 0
    for row in rows:
        if row['index_version'] != 3:
            valid = False
        for blob in (row['text_vector'], row['frame_vector']):
            if blob is None:
                continue
            count += 1
            if len(blob) != 768 * 4:
                valid = False
                continue
            vector = np.frombuffer(blob, dtype=np.float32)
            if not np.isfinite(vector).all() or abs(float(np.linalg.norm(vector)) - 1) > .005:
                valid = False
    valid = valid and count > 0
    legacy = {
        'model': 'google/embeddinggemma-2', 'revision': '914f7f89142e33e77833254d9c9b90c3cef7303b',
        'dimensions': 768, 'normalisation': 'l2-float32',
        'representation': 'text-and-image/embeddinggemma-2', 'query_prompt': 'SearchQuery',
        'document_prompt': 'default', 'text_representation': 'title: {title} | text: {transcript}',
        'image_representation': 'sampled-jpeg-or-normalised-still/v1'}
    if _value(db, KEY) is None and valid:
        _put(db, KEY, legacy)
    _put(db, PROVENANCE_KEY, dict(decision='known-desktop-v3-pinned-contract' if valid else 'empty' if not count else 'unknown-requires-reindex',
                                  origin='MediaWell accepted desktop index v3', vectors=count))


def places_status(db=None):
    """Whether a vault's places (index_places) are in today's space. This is separate from the catalogue's
    `index_status`: a migrated catalogue's passages keep their own identity and state, so a rebuild of
    places cannot touch them, and an old catalogue cannot stop places being made in the current space."""
    if db is None:
        with database() as connection:
            return places_status(connection)
    expected, actual = embedding_identity(), _value(db, PLACES_KEY)
    has_table = bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='index_places'").fetchone())
    vectors = has_table and bool(db.execute('SELECT 1 FROM index_places LIMIT 1').fetchone())
    foreign = has_table and bool(db.execute('SELECT 1 FROM index_places WHERE space!=? LIMIT 1', (space_for().id,)).fetchone())
    return dict(identity=actual, expected=expected, compatible=not foreign and (actual == expected or (actual is None and not vectors)),
                generation=_value(db, PLACES_GENERATION) or 0)


def require_places(db, write=False):
    state = places_status(db)
    if not state['compatible']:
        raise DesktopError("This vault's search index was made by a different model. Rebuild it to search it again.")
    if write and state['identity'] is None:
        _put(db, PLACES_KEY, state['expected'])


def rebuild_binding(db, vault_id):
    """What a rebuild question was about: this vault, this generation of its index, and what the index held."""
    state = places_status(db)
    held = dict(db.execute('SELECT count(*) items,coalesce(sum(places),0) places,coalesce(max(done_at),\'\') latest FROM index_items').fetchone())
    # Places are stored before their item is finished, so the items alone would miss a partial batch.
    held |= dict(db.execute('SELECT count(*) stored,coalesce(max(rowid),0) newest FROM index_places').fetchone())
    return hashlib.sha256(json.dumps([vault_id, state['generation'], state['identity'], held], sort_keys=True).encode()).hexdigest()


def ask_rebuild(vault_id, nonce):
    """A question is about to go to main. Only the nonce's digest is kept, and a new question replaces it."""
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        _put(db, REBUILD_ASK, {'nonce': nonce, 'binding': rebuild_binding(db, vault_id)})


def rebuild_places(vault_id, nonce):
    """The person's yes, once, to exactly the index they were told about. Only the tables of places go: the
    catalogue, its passages and its state are left as they are. False if the index moved or the yes is not one."""
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        asked = _value(db, REBUILD_ASK)
        if not isinstance(asked, dict) or asked.get('nonce') != nonce or asked.get('binding') != rebuild_binding(db, vault_id):
            return False
        generation = places_status(db)['generation'] + 1
        db.execute('DELETE FROM index_places')
        db.execute('DELETE FROM index_items')
        db.execute('DELETE FROM index_pptx_note_failures')
        db.execute('DELETE FROM metadata WHERE key=?', (REBUILD_ASK,))
        _put(db, PLACES_GENERATION, generation)
        _put(db, PLACES_KEY, embedding_identity())
    return True


def index_status(db=None):
    if db is None:
        with database() as connection:
            return index_status(connection)
    expected = embedding_identity()
    actual = _value(db, KEY)
    vectors = bool(db.execute('SELECT 1 FROM passages WHERE text_vector IS NOT NULL OR frame_vector IS NOT NULL LIMIT 1').fetchone())
    rebuild = _value(db, 'embedding-rebuild')
    compatible = actual == expected or (actual is None and not vectors)
    # While rebuilding, old vectors remain for evidence continuity but their source
    # status is pending/error. Only newly committed compatible sources are eligible.
    return dict(identity=actual, expected=expected, compatible=compatible,
                provenance=_value(db, PROVENANCE_KEY), rebuild=rebuild,
                reindex_required=not compatible, epoch=_value(db, 'embedding-epoch') or 0)


def require_compatible(db, write=False, expected=None, snapshot=None):
    target = embedding_identity() if expected is None else expected
    if target != embedding_identity():
        raise DesktopError('Embedding provider identity is incompatible. Choose the pinned embedding contract and explicitly reindex.')
    state = index_status(db)
    if snapshot is not None and (state['epoch'] != snapshot['epoch'] or state['expected'] != snapshot['expected']):
        raise DesktopError('The embedding index changed during this operation. Retry against the current index or reindex.')
    if not state['compatible']:
        raise DesktopError('Index embedding identity is incompatible or unknown. Explicitly reindex the library before searching or processing.')
    if write:
        if _value(db, KEY) is None:
            _put(db, PROVENANCE_KEY, {'decision': 'created-with-pinned-contract'})
        _put(db, KEY, target)


def request_reindex():
    # Transaction excludes concurrent writes and changes eligibility before the
    # queue runs. Preserve old passages so existing citations remain inspectable.
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        previous = index_status(db)
        _put(db, 'embedding-epoch', previous['epoch'] + 1)
        _put(db, 'embedding-rebuild', dict(from_identity=previous['identity'], to_identity=embedding_identity(), status='queued'))
        _put(db, KEY, embedding_identity())
        _put(db, PROVENANCE_KEY, {'decision': 'explicit-reindex'})
        db.execute("UPDATE recordings SET status='pending',index_version=0,visual_complete=0,error=NULL")
    return index_status()


# Queue readiness and rebuild completion must agree for every media kind.
PENDING_PREDICATE = "status!='indexed' OR index_version!=3 OR COALESCE(error,'')!='' OR ((has_video=1 OR media_kind='image') AND visual_complete=0)"


def finish_reindex(db):
    rebuild = _value(db, 'embedding-rebuild')
    if rebuild:
        pending = db.execute(f"SELECT 1 FROM recordings WHERE {PENDING_PREDICATE} LIMIT 1").fetchone()
        status = 'queued' if pending else 'complete'
        if rebuild['status'] != status:
            _put(db, 'embedding-rebuild', rebuild | {'status': status})


def write_snapshot():
    with database() as db:
        require_compatible(db)
        return index_status(db)

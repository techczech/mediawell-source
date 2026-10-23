"""Durable index-space provenance and explicit rebuilds; source/evidence IDs survive."""
import json
import numpy as np
from .storage import database, DESKTOP
from .desktop_config import DesktopError

KEY = 'embedding-space'
PROVENANCE_KEY = 'embedding-space-provenance'


def embedding_identity():
    from .desktop_models import CATALOGUE
    row = CATALOGUE['embedding']
    return dict(model=row['repo'], revision=row['revision'], dimensions=768,
                normalisation='l2-float32', representation='text-and-image/embeddinggemma-2',
                query_prompt='SearchQuery', document_prompt='default',
                text_representation='title: {title} | text: {transcript}',
                image_representation='sampled-jpeg-or-normalised-still/v1')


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

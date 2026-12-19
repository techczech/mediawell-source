"""Vectors in a vault's index: where in which item each one came from, and finding the nearest.

A place is a precise spot in an item: a page, a slide, a time, a stretch of time or a passage. Every
place has one vector in one embedding space and says which. This is not the `passages` table: that
holds a catalogue's recordings, tied to its rows, and has no way to say a page. A vault's items are
known by path and fingerprint instead. The tables live only in vault indexes, created on opening
one like `record_items`, so the engine's own catalogue and the copies the library move proves stay as
they are. Only a job worker writes here, for its vault, under the job leases.

An item's places appear together. They are written in batches, so stopped work keeps what it made,
but nothing is found until the item's row says that signature is complete. A changed item's old places
stay until its new ones are all there, and then they swap in one transaction; meanwhile a search
does not return them, since the file is no longer what they describe.
An item's signature is everything its vectors depend on (task_embedding).

This index can always be rebuilt, and vectors are not in the record. A rebuild touches these tables
and nothing else. It loses nothing a person made, and costs the same as the first run: every item is
read and embedded again, in the time the plan measures, and conversions are made again unless their
shelf is still there. Only a person's yes in main starts one (`embedding_space.rebuild_places`).

A search never takes this index's word for what can be reached. Rows are limited to the vault's folders
as they are now, and each result about to be returned is checked against its source (`task_embedding`).

Until a rebuild, a vault's index may also hold the `passages` of a migrated catalogue. Those are in
the same space and are found too, unless the same file has places of its own.
"""
import heapq

import numpy as np

from .storage import database, public_passage
from .vault_record import _now

DIMENSIONS = 768
VIEWS = ('text', 'picture')
SCAN_ROWS = 4096        # vectors are compared this many at a time, so a large index costs time and not memory
SCHEMA = (
    '''CREATE TABLE IF NOT EXISTS index_items (
        space TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, signature TEXT NOT NULL,
        size INTEGER NOT NULL, mtime REAL NOT NULL, places INTEGER NOT NULL, done_at TEXT NOT NULL, PRIMARY KEY (space, path))''',
    '''CREATE TABLE IF NOT EXISTS index_places (
        space TEXT NOT NULL, path TEXT NOT NULL, signature TEXT NOT NULL, place TEXT NOT NULL, kind TEXT NOT NULL,
        view TEXT NOT NULL CHECK(view IN ('text','picture')), input TEXT NOT NULL,
        page INTEGER, slide INTEGER, time REAL, start REAL, end REAL, passage INTEGER, text TEXT NOT NULL,
        vector BLOB NOT NULL CHECK(length(vector)=3072), PRIMARY KEY (space, path, signature, place))''',
    '''CREATE TABLE IF NOT EXISTS index_pptx_note_failures (
        space TEXT NOT NULL, path TEXT NOT NULL, fingerprint TEXT NOT NULL, version TEXT NOT NULL,
        PRIMARY KEY (space, path))''',
    'CREATE TABLE IF NOT EXISTS index_pptx_no_notes (fingerprint TEXT PRIMARY KEY, version TEXT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS index_place_input ON index_places(space, input)',
    'CREATE INDEX IF NOT EXISTS index_place_view ON index_places(space, view, path)',
)
PLACE_FIELDS = ('page', 'slide', 'time', 'start', 'end', 'passage')
SPEAKER_NOTE = 'speaker-note'


def ensure(db):
    for statement in SCHEMA:
        db.execute(statement)


def item(space, path):
    with database() as db:
        row = db.execute('SELECT * FROM index_items WHERE space=? AND path=?', (space, path)).fetchone()
    return None if row is None else dict(row)


def pptx_without_notes(fingerprint, version):
    with database() as db:
        return db.execute('SELECT 1 FROM index_pptx_no_notes WHERE fingerprint=? AND version=?',
                          (fingerprint, version)).fetchone() is not None


def remember_no_notes(fingerprint, version, last_check):
    """A checked deck can be reused even when rebuilding the vectors or moving the file."""
    from .embedding_space import require_places
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        require_places(db, write=True)
        last_check()
        db.execute('INSERT OR REPLACE INTO index_pptx_no_notes VALUES(?,?)', (fingerprint, version))


def pptx_notes_failed_in(space, identity, version):
    with database() as db:
        return db.execute(
            'SELECT 1 FROM index_pptx_note_failures WHERE space=? AND path=? AND fingerprint=? AND version=?',
            (space, identity.path, identity.fingerprint, version),
        ).fetchone() is not None


def pptx_notes_failed(space, identity, version, seen, last_check):
    """Record the attempt and report any completed index for these same bytes."""
    from .embedding_space import require_places
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        require_places(db, write=True)
        last_check()
        db.execute('INSERT OR REPLACE INTO index_pptx_note_failures VALUES(?,?,?,?)',
                   (space, identity.path, identity.fingerprint, version))
        db.execute('UPDATE index_items SET size=?,mtime=? WHERE space=? AND path=? AND fingerprint=?',
                   (*seen, space, identity.path, identity.fingerprint))
        return db.execute('''SELECT i.places, EXISTS (
                                 SELECT 1 FROM index_places p
                                 WHERE p.space=i.space AND p.path=i.path AND p.signature=i.signature
                                   AND p.place GLOB ?) AS has_notes
                             FROM index_items i WHERE i.space=? AND i.path=? AND i.fingerprint=?''',
                          (f'slide-*/{SPEAKER_NOTE}-*', space, identity.path, identity.fingerprint)).fetchone()


def seen_again(space, path, seen):
    """An item whose bytes are what was embedded, with a new date on it: it has not changed."""
    with database() as db:
        db.execute('UPDATE index_items SET size=?,mtime=? WHERE space=? AND path=?', (*seen, space, path))


def stored(space, inputs):
    """{input digest: vector} of what this space already holds, so nothing is embedded twice: not after
    a stop, nor the same frame or passage in a moved or a changed file."""
    found = {}
    with database() as db:
        for start in range(0, len(inputs), 256):
            part = inputs[start:start + 256]
            found.update({row['input']: row['vector'] for row in db.execute(
                f"SELECT input,vector FROM index_places WHERE space=? AND input IN ({','.join('?' for _ in part)})", (space, *part))})
    return found


def put(space, path, signature, kind, rows, last_check=None):
    """One batch of places, as dicts with the fields of a place and its `vector`, in bytes."""
    from .embedding_space import require_places
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        require_places(db, write=True)
        if last_check is not None:
            last_check()
        db.executemany(f'''INSERT OR REPLACE INTO index_places(space,path,signature,place,kind,view,input,{','.join(PLACE_FIELDS)},text,vector)
                           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                       [(space, path, signature, row['place'], kind, row['view'], row['input'], *(row.get(name) for name in PLACE_FIELDS),
                         row.get('text', ''), row['vector']) for row in rows])


def finish(space, identity, signature, seen, places, last_check=None):
    """The item's places become the ones found, and what it had before goes, in one transaction."""
    from .embedding_space import require_places
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        require_places(db, write=True)
        if last_check is not None:
            last_check()
        db.execute('INSERT OR REPLACE INTO index_items VALUES(?,?,?,?,?,?,?,?,?)',
                   (space, identity.path, identity.kind, identity.fingerprint, signature, *seen, places, _now()))
        db.execute('DELETE FROM index_places WHERE space=? AND path=? AND signature!=?', (space, identity.path, signature))


def retire(space, keep, spared=()):
    """Everything of items that are gone: all but the paths in `keep`, and any under a folder in `spared`,
    which could not be listed and so says nothing about what is in it."""
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        db.execute('CREATE TEMP TABLE kept_paths (path TEXT PRIMARY KEY)')
        db.executemany('INSERT OR IGNORE INTO kept_paths VALUES(?)', [(path,) for path in keep])
        paths = [row['path'] for row in db.execute(
            '''SELECT path FROM index_items WHERE space=? AND path NOT IN (SELECT path FROM kept_paths)
               UNION SELECT path FROM index_places WHERE space=? AND path NOT IN (SELECT path FROM kept_paths)
               UNION SELECT path FROM index_pptx_note_failures WHERE space=? AND path NOT IN (SELECT path FROM kept_paths)''',
            (space, space, space))]
        gone = [path for path in paths if not any(path == folder or path.startswith(folder + '/') for folder in spared)]
        for table in ('index_items', 'index_places', 'index_pptx_note_failures'):
            db.executemany(f'DELETE FROM {table} WHERE space=? AND path=?', [(space, path) for path in gone])
        db.execute('DELETE FROM index_pptx_no_notes WHERE fingerprint NOT IN (SELECT fingerprint FROM index_items)')
        db.execute('DROP TABLE kept_paths')
    return len(gone)


def embedded(space):
    """{path: its row}, for coverage."""
    with database() as db:
        rows = db.execute('''SELECT i.path,i.kind,i.signature,i.fingerprint,i.size,i.mtime,i.places,f.version AS notes_failed_in
                            FROM index_items i LEFT JOIN index_pptx_note_failures f
                            ON i.space=f.space AND i.path=f.path AND i.fingerprint=f.fingerprint
                            WHERE i.space=?''', (space,))
        return {row['path']: dict(row) for row in rows}


def with_words(space):
    """The paths that have words in the index: at least one text place. A scanned page has only a picture place."""
    with database() as db:
        return {row['path'] for row in db.execute("SELECT DISTINCT path FROM index_places WHERE space=? AND view='text'", (space,))}


def held():
    """(items, vectors) this index holds, in any space: what a rebuild would remove."""
    with database() as db:
        return db.execute('SELECT count(*) n FROM index_items').fetchone()['n'], db.execute('SELECT count(*) n FROM index_places').fetchone()['n']


def _top(rows, vector, limit):
    """[(similarity, id)] of the nearest, from (id, blob) rows, holding one block of vectors at a time."""
    best = []
    while block := rows.fetchmany(SCAN_ROWS):
        block = [row for row in block if row[1] is not None and len(row[1]) == DIMENSIONS * 4]
        if not block:
            continue
        matrix = np.frombuffer(b''.join(row[1] for row in block), dtype=np.float32).reshape(-1, DIMENSIONS)
        similarity = matrix @ vector
        for position in np.argsort(-similarity, kind='stable')[:limit]:
            best.append((float(similarity[position]), block[position][0]))
        best = heapq.nlargest(limit, best, key=lambda pair: (pair[0], str(pair[1])))
    return best


def _place_of(row):
    place = {name: row[name] for name in PLACE_FIELDS if row[name] is not None}
    if (row['kind'] == 'document' and row['view'] == 'text' and 'page' in place and 'slide' in place
            and row['place'].startswith(f"slide-{place['slide']}/{SPEAKER_NOTE}-")):
        place['kind'] = SPEAKER_NOTE
    return place


def _folder_clause(folders, column):
    """An item's path starts with its folder's id, so a folder taken out of the vault stops being found at once."""
    return f"substr({column},1,{len(folders[0]) if folders else 0}) IN ({','.join('?' for _ in folders)})"


def nearest_places(db, space, vector, view, kinds, limit, folders):
    if not folders:
        return []
    wanted = '' if kinds is None else f" AND p.kind IN ({','.join('?' for _ in kinds)})"
    rows = db.execute(f'''SELECT p.rowid,p.vector FROM index_places p JOIN index_items i
                          ON i.space=p.space AND i.path=p.path AND i.signature=p.signature
                          WHERE p.space=? AND p.view=? AND {_folder_clause(folders, 'p.path')}{wanted}''', (space, view, *folders, *(kinds or ())))
    hits = []
    for similarity, rowid in _top(rows, vector, limit):
        row = db.execute('''SELECT p.*,i.size,i.mtime,i.fingerprint AS item_fingerprint
                            FROM index_places p JOIN index_items i ON i.space=p.space AND i.path=p.path AND i.signature=p.signature
                            WHERE p.rowid=?''', (rowid,)).fetchone()
        if row is None:
            continue
        hits.append({'id': f"{row['path']}#{row['place']}", 'path': row['path'], 'name': row['path'].rsplit('/', 1)[-1], 'kind': row['kind'],
                     'view': view, 'place': _place_of(row), 'text': row['text'], 'similarity': similarity,
                     '_seen': (row['size'], row['mtime']), '_fingerprint': row['item_fingerprint']})
    return hits


def nearest_passages(db, vector, view, kinds, limit):
    """The catalogue's own passages in a vault's index: one recording once, by the places if it has them."""
    from .media_catalogue import SOURCE_FIELDS
    column = 'text_vector' if view == 'text' else 'frame_vector'
    wanted = '' if kinds is None else f" AND r.media_kind IN ({','.join('?' for _ in kinds)})"
    rows = db.execute(f'''SELECT p.id,p.{column} FROM passages p JOIN recordings r ON r.id=p.recording_id
                          WHERE r.status='indexed' AND p.{column} IS NOT NULL{wanted}
                          AND r.sha256 NOT IN (SELECT fingerprint FROM index_items)''', tuple(kinds or ()))
    hits = []
    for similarity, ident in _top(rows, vector, limit):
        row = db.execute(f'''SELECT p.*,r.title,r.transcript_source,r.size_bytes,{SOURCE_FIELDS} FROM passages p
                             JOIN recordings r ON r.id=p.recording_id WHERE p.id=?''', (ident,)).fetchone()
        place = {'start': row['start'], 'end': row['end']} if row['start'] is not None else {}
        hits.append(public_passage(row) | {'path': None, 'name': row['title'], 'kind': row['media_kind'], 'view': view,
                                           'place': place, 'similarity': similarity, '_source': (row['recording_id'], row['path'], row['size_bytes'])})
    return hits


def _identity(hit):
    """What a person would call one result. A page or a slide is one place, in words and as a picture; a
    catalogue's passage is one row with two vectors. Anything else is its own place."""
    place = hit['place']
    if place.get('kind') == SPEAKER_NOTE:
        # Slide pictures and slide text use the PDF's numbering. Rank the note at the same
        # destination, so the strongest text can represent the slide in Meaning.
        return f"{hit['path']}#slide-{place['page']}"
    for name in ('page', 'slide'):
        if name in place:
            return f"{hit['path']}#{name}-{place[name]}"
    return hit['id']


def fuse(found, own):
    """Reciprocal rank across words and pictures, by (vault, result). Each result counts once in each view, at
    its best rank, so one result seen both ways has both scores and comes back once. `found` is
    {view: [(vault order, hit)]}; the answer is hits in rank order. The hit shown is the closest one,
    and the one with words if the closest has none."""
    merged = {}
    for view in VIEWS:
        ranked = sorted(found[view], key=lambda pair: (-pair[1]['similarity'], pair[0], pair[1]['id']))
        seen = set()
        for order, hit in ranked:
            key = (hit['vault_id'], _identity(hit))
            if key in seen:
                continue
            seen.add(key)
            score = 1 / (60 + len(seen))
            entry = merged.get(key)
            if entry is None:
                merged[key] = {'order': order, 'score': score, 'views': [view], 'hit': hit}
                continue
            entry['score'] += score
            entry['views'].append(view)
            if hit['similarity'] > entry['hit']['similarity'] and (hit['text'] or not entry['hit']['text']) or (hit['text'] and not entry['hit']['text']):
                entry['hit'] = hit
    ordered = sorted(merged.values(), key=lambda entry: (-round(entry['score'], 9), entry['hit']['view'] != own, entry['order'], entry['hit']['id']))
    return [entry['hit'] | {'score': round(entry['score'], 5), 'similarity': round(entry['hit']['similarity'], 5), 'views': entry['views']} for entry in ordered]


def counts(db, space, folders):
    """What this index can answer from, by kind: for a search's own account of what it looked at."""
    found = {}
    if not folders:
        return found
    for row in db.execute(f'''SELECT kind,count(*) items,sum(places) places FROM index_items
                              WHERE space=? AND {_folder_clause(folders, 'path')} GROUP BY kind''', (space, *folders)):
        found[row['kind']] = {'items': row['items'], 'places': row['places'] or 0}
    return found


def holds_anything(db, space):
    return bool(db.execute('SELECT 1 FROM index_items WHERE space=? AND places>0 LIMIT 1', (space,)).fetchone()
                or db.execute("""SELECT 1 FROM passages p JOIN recordings r ON r.id=p.recording_id WHERE r.status='indexed'
                                 AND (p.text_vector IS NOT NULL OR p.frame_vector IS NOT NULL) LIMIT 1""").fetchone())

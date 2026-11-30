"""Exact words: a full-text table in each vault index, made from what that index already holds.

`exact_text` is derived and never canonical. Its rows are copied from `record_items` (the record's accepted
machine entries, the person's notes and tags), from the text places of whole items in `index_places`, and from
a migrated catalogue's `passages`. It is rebuilt whole: at the end of `replace_record_items`, when a run that
made places finishes, and at query time when the signature stored with it no longer matches its sources. One
item's record rows are replaced alone after a person's decision on it (`replace_records`). On
any disagreement the record wins: a record result is shown only if the record still says it (`record_says`).

A query is a person's words, never a full-text expression. Control characters and unpaired surrogates are
separators, as they are to the tokenizer. Each word becomes one double-quoted phrase with any inner quote doubled,
so no operator, prefix star, column filter or bracket reaches the engine: they are words to be found or nothing
at all. Every word must be there (implicit AND), so nothing typed widens a search, and a query with more than
`MAX_TERMS` words is refused rather than shortened.

Where the words are inside a result is worked out here, over at most `WINDOW` characters of its text, with the
same folding the table uses (case and diacritics), so a hit carries its own offsets. Offsets are in UTF-16 code
units, as the window's JavaScript strings count them.

A result is returned only while what it was found in still stands (task_runner._words_reachable): a record's text
while the record says it about the original as it is now, a transcript's place while the transcript says it.
"""
import hashlib
import json
import re
import sqlite3
import unicodedata

from .recognition import READ_TEXT, is_reading_field, reading_citation, reading_field, reading_index_entry

TABLE = '''CREATE VIRTUAL TABLE IF NOT EXISTS exact_text USING fts5(
    path UNINDEXED, kind UNINDEXED, source UNINDEXED, anchor UNINDEXED, text,
    tokenize = 'unicode61 remove_diacritics 2')'''
VERSION = 'exact-text-3'            # how rows are made: a new value rebuilds every table on its next query
SIGNATURE_KEY = 'exact-text-signature'
WINDOW = 240                        # characters of a result's text returned around its first match
MAX_TERMS = 32
UNAVAILABLE = 'Exact-word search is unavailable in this engine.'
TOO_MANY = f'Use at most {MAX_TERMS} words for an exact-word search.'
NO_WORDS = 'There are no words in this query to look for.'
BUSY = 'This vault\'s index is being written just now, so it was not searched. Try again shortly.'
SPOKEN = ('place', 'passage')       # rows with a place in the item; every other source is in the record
TOKEN = re.compile(r'[^\W_]+')      # what unicode61 keeps as a token: letters and numbers
UNSAYABLE = re.compile(r'[\x00-\x1f\x7f-\x9f\ud800-\udfff]')   # control characters and unpaired surrogates: never in a phrase


def available(db):
    """Whether this SQLite has FTS5. The table is made here if it is not there yet."""
    try:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE name='exact_text'").fetchone():
            db.execute(TABLE)
        db.execute('SELECT rowid FROM exact_text LIMIT 0').fetchall()
        return True
    except sqlite3.OperationalError as error:
        if 'no such module' in str(error):
            return False
        raise


def texts_of(tags, notes, machine):
    """[(source, text)] of one record: what exact words find in it. Pending proposals are not in it."""
    found = [(f'record:{field}', text) for field, text in sorted((machine or {}).items()) if isinstance(text, str) and text.strip()]
    if isinstance(notes, str) and notes.strip():
        found.append(('note', notes))
    named = [tag for tag in tags or () if isinstance(tag, str) and tag.strip()]
    if named:
        found.append(('tag', ', '.join(named)))
    return found


def _record_texts(tags, notes, machine):
    from .timed_transcript import cues_of
    for field, reading in sorted((machine or {}).items()):
        if not is_reading_field(field) or not isinstance(reading, dict):
            continue
        text, anchor = reading.get('text'), reading.get('anchor')
        if isinstance(text, str) and text.strip() and isinstance(anchor, str) and reading_citation(anchor):
            yield f'record:{READ_TEXT}', anchor, text
    for source, text in texts_of(tags, notes, machine):
        cues = cues_of(text) if source == 'record:transcript' else []
        if cues:
            for cue in cues:
                yield source, f"{cue['start']}:{cue['end']}", cue['text']
        else:
            yield source, '', text


def record_says(record, hit):
    """Whether an item's record, as read now, still holds the text a record result was found in."""
    source, anchor = hit['match']['source'], hit.get('_anchor', '')
    if source == f'record:{READ_TEXT}':
        citation = reading_citation(anchor)
        if citation is None:
            return False
        field = reading_field(citation[0])
        active = (record.machine_entry(field) or {}).get('active') or {}
        return reading_index_entry(field, record.reading_value(active)) == {'anchor': anchor, 'text': hit['_text']}
    row = record.row('')
    return (source, anchor, hit['_text']) in _record_texts(row.tags, row.notes, row.machine)


def _has(db, table):
    return bool(db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone())


def signature(db):
    """What the table was made from, cheaply: the shape of every record row, and which items and recordings are
    whole. Record rows are written only by `replace_record_items`, which rebuilds the table anyway."""
    digest = hashlib.sha256(VERSION.encode())
    parts = []
    if _has(db, 'record_items'):
        parts.append('SELECT path,fingerprint,length(tags),length(notes),length(machine) FROM record_items ORDER BY path')
    parts += ['SELECT space,path,signature,places FROM index_items ORDER BY space,path',
              "SELECT count(*),max(rowid) FROM index_places WHERE view='text'",
              '''SELECT r.id,r.status,r.sha256,count(p.id),total(length(p.text)) FROM recordings r
                 LEFT JOIN passages p ON p.recording_id=r.id GROUP BY r.id ORDER BY r.id''']
    for sql in parts:
        digest.update(sql.encode())
        for row in db.execute(sql):
            digest.update(json.dumps(tuple(row)).encode())
    return digest.hexdigest()


def _stored(db):
    row = db.execute('SELECT value FROM metadata WHERE key=?', (SIGNATURE_KEY,)).fetchone()
    return row[0] if row else None


def _rows(db):
    rows = []
    if _has(db, 'record_items'):
        for row in db.execute('SELECT path,kind,tags,notes,machine FROM record_items ORDER BY path'):
            try:
                tags, machine = json.loads(row['tags']), json.loads(row['machine'])
            except (TypeError, ValueError):
                continue
            rows += [(row['path'], row['kind'], source, anchor, text) for source, anchor, text in _record_texts(tags, row['notes'], machine if isinstance(machine, dict) else {})]
    # Only whole items: a changed item's old places stay until its new ones are all there, and are not found meanwhile.
    rows += [(row['path'], row['kind'], 'place', row['place'], row['text']) for row in db.execute(
        '''SELECT p.path,p.kind,p.place,p.text FROM index_places p JOIN index_items i ON i.space=p.space AND i.path=p.path AND i.signature=p.signature
           WHERE p.view='text' AND p.text!='' ORDER BY p.path,p.place''')]
    # A catalogue's passages, unless the same file has places of its own (as index_places.nearest_passages).
    rows += [(None, row['media_kind'], 'passage', row['id'], row['text']) for row in db.execute(
        '''SELECT p.id,r.media_kind,p.text FROM passages p JOIN recordings r ON r.id=p.recording_id
           WHERE r.status='indexed' AND p.text!='' AND r.sha256 NOT IN (SELECT fingerprint FROM index_items) ORDER BY p.id''')]
    return rows


def refresh_exact_text(db, force=True):
    """Rebuild the table from the index, in the caller's transaction or in one of its own, committed here. Without
    `force`, only if its sources changed since it was made. False if nothing was rebuilt; nothing happens without FTS5."""
    if not available(db):
        return False
    if not force and _stored(db) == signature(db):
        return False
    own = not db.in_transaction
    if own:
        db.execute('BEGIN IMMEDIATE')
    try:
        current = signature(db)     # again, now that nothing else can write: another search may have just done this
        rebuilt = force or _stored(db) != current
        if rebuilt:
            db.execute('DELETE FROM exact_text')
            db.executemany('INSERT INTO exact_text(path,kind,source,anchor,text) VALUES(?,?,?,?,?)', _rows(db))
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (SIGNATURE_KEY, current))
    except BaseException:
        if own:
            db.rollback()
        raise
    if own:
        db.commit()
    return rebuilt


def is_current(db):
    """Whether the table was made from what the index holds now."""
    return _stored(db) == signature(db)


def replace_records(db, rows):
    """Some items' record rows, in the caller's transaction, after their `record_items` rows changed. `rows` is
    {path: its IndexRow, or None if it has no record now}. Then `mark_current`, if the table was current before."""
    if not rows:
        return
    db.execute(f"DELETE FROM exact_text WHERE path IN ({','.join('?' for _ in rows)}) AND source NOT IN ({','.join('?' for _ in SPOKEN)})", (*rows, *SPOKEN))
    db.executemany('INSERT INTO exact_text(path,kind,source,anchor,text) VALUES(?,?,?,?,?)',
                   [(path, row.kind, source, anchor, text) for path, row in sorted(rows.items()) if row is not None for source, anchor, text in _record_texts(row.tags, row.notes, row.machine | row.readings)])


def mark_current(db):
    """The table now matches its sources. Only for a caller that knows it did before its own change."""
    db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (SIGNATURE_KEY, signature(db)))


# -- a query

def terms_of(query):
    """The words of a query, as typed, without repeats: each is looked for as one phrase. A word with no letter or
    number in it (`*`, `:`, `(`) is nothing to look for and is left out. All of them: a caller refuses too many."""
    words = [word for word in UNSAYABLE.sub(' ', query or '').split() if TOKEN.search(_fold(word)[0])]
    return list(dict.fromkeys(words))


def quoted(term):
    return '"' + UNSAYABLE.sub(' ', term).replace('"', '""') + '"'


def expression(terms):
    """The MATCH expression: phrases only, all of them required."""
    return ' '.join(quoted(term) for term in terms)


def _fold(text):
    """(text as the table compares it, the index in `text` of each of its characters): lower case, no diacritics."""
    folded, origin = [], []
    for index, char in enumerate(text):
        for part in unicodedata.normalize('NFD', char):
            if unicodedata.combining(part):
                continue
            for lowered in part.lower():
                folded.append(lowered)
                origin.append(index)
    return ''.join(folded), origin


def spans(text, terms):
    """[(start, end)] in `text` of every whole-word occurrence of each term, in order and not overlapping."""
    folded, origin = _fold(text)
    found = []
    for term in terms:
        tokens = TOKEN.findall(_fold(term)[0])
        if not tokens:
            continue
        pattern = re.compile(r'(?<![^\W_])' + r'[\W_]+'.join(map(re.escape, tokens)) + r'(?![^\W_])')
        found += [(origin[match.start()], origin[match.end() - 1] + 1) for match in pattern.finditer(folded)]
    kept = []
    for start, end in sorted(found):
        if not kept or start >= kept[-1][1]:
            kept.append((start, end))
    return kept


def _utf16(text, spans_):
    """[[start, end]] in code points as UTF-16 code units: a character outside the Basic Multilingual Plane is two."""
    def at(index):
        return index + sum(1 for char in text[:index] if ord(char) > 0xFFFF)
    return [[at(start), at(end)] for start, end in spans_]


def window(text, terms, size=WINDOW):
    """(at most `size` characters of `text` around its first match, [[start, end]] of matches inside that, in UTF-16)."""
    found = spans(text, terms)
    if len(text) <= size:
        return text, _utf16(text, found)
    first, last = (found[0] if found else (0, 0))
    start = max(0, min(first - size // 3, len(text) - size))
    if start > 0:       # begin at a word, if that keeps the first match
        space = text.find(' ', start, first)
        start = space + 1 if space >= 0 else start
    end = min(len(text), start + size)
    if end < len(text):
        space = text.rfind(' ', last, end)
        end = space if space > last else end
    shown = text[start:end]
    return shown, _utf16(shown, [(a - start, b - start) for a, b in found if a >= start and b <= end])


def search(db, terms, kinds, limit, folders):
    """Up to `limit` hits in this index, best first, each with its match. Rows are limited to the vault's folders as
    they are now; a catalogue's passage has no folder and is checked against its source before it is returned."""
    from .index_places import SPEAKER_NOTE, _place_of
    from .media_catalogue import SOURCE_FIELDS
    from .storage import public_passage
    wanted = '' if kinds is None else f" AND kind IN ({','.join('?' for _ in kinds)})"
    inside = f' OR {_clause(folders)}' if folders else ''
    rows = db.execute(f'''SELECT path,kind,source,anchor,text,rank FROM exact_text WHERE exact_text MATCH ?{wanted}
                          AND (path IS NULL{inside}) ORDER BY rank LIMIT ?''', (expression(terms), *(kinds or ()), *folders, limit)).fetchall()
    hits = []
    for row in rows:
        text, offsets = window(row['text'], terms)
        common = {'view': 'text', 'text': text, 'score': round(-row['rank'], 5), 'match': {'source': row['source'], 'offsets': offsets}}
        if row['source'] == 'place':
            place = db.execute('''SELECT p.*,i.size,i.mtime,i.fingerprint item_fingerprint FROM index_places p JOIN index_items i ON i.space=p.space AND i.path=p.path AND i.signature=p.signature
                                  WHERE p.path=? AND p.place=? AND p.view='text' LIMIT 1''', (row['path'], row['anchor'])).fetchone()
            if place is not None:
                address = _place_of(place)
                if address.get('kind') == SPEAKER_NOTE and place['text'] != row['text']:
                    continue    # a stale FTS row cannot supply the previous note's text
                hits.append(common | {'id': f"{row['path']}#{row['anchor']}", 'path': row['path'], 'name': row['path'].rsplit('/', 1)[-1], 'kind': row['kind'],
                                      'place': address, '_seen': (place['size'], place['mtime']),
                                      '_text': row['text'], '_fingerprint': place['item_fingerprint']})
        elif row['source'] == 'passage':
            passage = db.execute(f'''SELECT p.*,r.title,r.transcript_source,r.size_bytes,{SOURCE_FIELDS} FROM passages p
                                     JOIN recordings r ON r.id=p.recording_id WHERE p.id=?''', (row['anchor'],)).fetchone()
            if passage is not None:
                hits.append(public_passage(passage) | common | {'path': None, 'name': passage['title'], 'kind': passage['media_kind'],
                                                                'place': {'start': passage['start'], 'end': passage['end']},
                                                                '_source': (passage['recording_id'], passage['path'], passage['size_bytes'])})
        else:
            anchor = row['anchor']
            place = {}
            if row['source'] == 'record:transcript' and anchor:
                start, end = map(float, anchor.split(':'))
                place = {'start': start, 'end': end}
            if row['source'] == f'record:{READ_TEXT}':
                citation = reading_citation(anchor)
                if citation is None:
                    continue
                page, revision, _source = citation
                common['match']['readingRevision'] = revision
                if page is not None:
                    place = {'page': page}
            name = row['path'].rsplit('/', 1)[-1]
            hit_id = f"{row['path']}#{row['source']}" + (f'@{anchor}' if anchor else '')
            hits.append(common | {'id': hit_id, 'path': row['path'], 'name': name, 'kind': row['kind'],
                                  'place': place, '_text': row['text'], '_anchor': anchor})
    return hits


def coverage(db, kinds, folders):
    """What exact words looked in: records with words (and how many hold each source), places and passages."""
    wanted = '' if kinds is None else f" AND kind IN ({','.join('?' for _ in kinds)})"
    inside = f' OR {_clause(folders)}' if folders else ''
    where = f'(path IS NULL{inside}){wanted}'
    values = (*folders, *(kinds or ()))
    counted = {row['source']: (row['n'], row['items']) for row in db.execute(
        f'SELECT source,count(*) n,count(DISTINCT path) items FROM exact_text WHERE {where} GROUP BY source', values)}
    records = db.execute(f"SELECT count(DISTINCT path) n FROM exact_text WHERE {where} AND source NOT IN ('place','passage')", values).fetchone()['n']
    return {'records': records, 'fields': {source: items for source, (_n, items) in sorted(counted.items()) if source not in SPOKEN},
            'places': counted.get('place', (0, 0))[0], 'passages': counted.get('passage', (0, 0))[0]}


def _clause(folders):
    from .index_places import _folder_clause
    return _folder_clause(folders, 'path')

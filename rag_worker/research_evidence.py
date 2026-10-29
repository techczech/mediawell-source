"""Declared summary coverage and immutable evidence identities. Code accounts for form, not meaning."""
import hashlib
import json
from pathlib import Path
from .storage import database
from .desktop_config import DesktopError
from .embedding_space import index_status
from .research_types import IDENTIFIER
from .catalogue_identity import MAX_SOURCES, digest, catalogue_rows, catalogue_fingerprint
from .catalogue_identity import legacy_rows as _legacy_rows, scope_fingerprint as _scope_fingerprint  # noqa: F401 (existing names)

MAX_CHUNKS = 4096
MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024
SPAN_BYTES = 1800


class ScopeLimit(DesktopError):
    pass


def file_identity(filename, *, recording_id=None, expected_sha=None):
    from .source_bindings import binding_for, open_bound
    from .source_handles import SourceRefused
    try:
        binding = binding_for(recording_id, path=filename, expected_sha=expected_sha)
    except SourceRefused:
        raise OSError("Source identity is required or ambiguous") from None
    if binding is not None:
        try:
            with open_bound(binding) as handle:
                value = handle.stat
        except SourceRefused:
            raise OSError('Source is unavailable.') from None
    else:
        value = Path(filename).stat()
    return [value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns]


def file_hash(filename, *, recording_id=None, expected_sha=None):
    from .source_bindings import binding_for, open_bound
    from .source_handles import SourceRefused
    try:
        binding = binding_for(recording_id, path=filename, expected_sha=expected_sha)
    except SourceRefused:
        raise OSError("Source identity is required or ambiguous") from None
    if binding is not None:
        try:
            with open_bound(binding) as handle:
                return handle.sha256()
        except SourceRefused:
            raise OSError('Source is unavailable.') from None
    sha = hashlib.sha256()
    with Path(filename).open('rb') as stream:
        while block := stream.read(1024 * 1024):
            sha.update(block)
    return sha.hexdigest()


def _spans(text):
    # Character boundaries preserve Unicode. Every byte is assigned to a span.
    if not text:
        yield 0, 0, ''
        return
    start, size = 0, 0
    for end, char in enumerate(text):
        n = len(char.encode())
        if size + n > SPAN_BYTES:
            yield start, end, text[start:end]
            start, size = end, 0
        size += n
    yield start, len(text), text[start:]


class SnapshotChanged(DesktopError):
    pass


def _retrieved_rows(db, retrieved, index):
    """Bind ranked candidates to the evidence read now, or refuse the ask."""
    if not retrieved or retrieved.get('index') != index:
        raise SnapshotChanged('The search index changed between retrieval and evidence capture. Nothing was attributed; ask again.')
    hits = {}
    for hit in retrieved['hits']:
        row = db.execute('SELECT * FROM passages WHERE id=?', (hit['id'],)).fetchone()
        if (row is None or row['recording_id'] != hit['recording_id'] or row['text'] != hit['text'] or
                row['start'] != hit['start'] or row['end'] != hit['end'] or row['frame'] != hit.get('_frame_path')):
            raise SnapshotChanged('Retrieved evidence changed before it could be captured. Nothing was attributed; ask again.')
        hits[hit['id']] = hit
    return hits


def snapshot_scope(request, retrieved=None):
    with database() as db:
        db.execute('BEGIN')
        index = index_status(db)
        hit_ids = None
        if request.operation == 'ask':
            hit_ids = _retrieved_rows(db, retrieved, index)
            # Only sources that supplied ranked evidence, plus an explicit source filter.
            # Library-wide counts stay in the retrieval coverage; nothing else is hashed.
            scope_ids = sorted({h['recording_id'] for h in hit_ids.values()} | set(request.source_ids))
        else:
            scope_ids = sorted(request.source_ids)
        catalogued = catalogue_rows(db, scope_ids)
        rows = [r for r in catalogued if not request.media_kind or r['media_kind'] == request.media_kind]
        if len(rows) > MAX_SOURCES:
            raise ScopeLimit('Research scope exceeds 512 sources. Select smaller explicit groups; nothing has been summarised.')
        found = {r['id'] for r in rows}
        exclusions = [dict(source_id=r['id'], reason='excluded-by-media-filter') for r in catalogued if r['id'] not in found]
        filtered = {e['source_id'] for e in exclusions}
        omissions = [{'source_id': sid, 'reason': 'missing-catalogue-source'} for sid in request.source_ids if sid not in found and sid not in filtered]
        requested = list(request.source_ids)
        coverage = dict(requested_source_ids=requested, resolved_source_ids=sorted(found), indexed=0,
                        pending=0, failed=0, missing=len(omissions), unsupported=0, eligible_sources=0,
                        eligible_chunks=0, judged_chunks=0, omissions=omissions,
                        filtered=len(exclusions), exclusions=exclusions,
                        limitation=('Ranked retrieved candidates only; relevant evidence may be absent.' if request.operation == 'ask' else
                                    'All declared eligible indexed passages; video evidence is sampled frames and transcript only. No full motion or non-speech audio understanding.'))
        chunks, source_snapshots = [], []
        hit_sources = None if hit_ids is None else {h['recording_id'] for h in hit_ids.values()}
        for row in rows:
            sid, kind = row['id'], row['media_kind']
            if hit_sources is not None and sid not in hit_sources:
                continue
            if not IDENTIFIER.fullmatch(sid):
                coverage['unsupported'] += 1
                omissions.append(dict(source_id=sid, reason='unsupported-source-identifier'))
                continue
            coverage['indexed'] += int(row['status'] == 'indexed')
            reason = None
            if row['status'] == 'error':
                coverage['failed'] += 1
                reason = 'processing-failed'
            elif row['status'] != 'indexed':
                coverage['pending'] += 1
                reason = 'not-indexed'
            elif not Path(row['path']).is_file():
                coverage['missing'] += 1
                reason = 'source-missing'
            elif kind not in {'audio', 'video', 'image'}:
                coverage['unsupported'] += 1
                reason = 'unsupported-media'
            elif not index['compatible']:
                coverage['unsupported'] += 1
                reason = 'incompatible-index'
            if not reason:
                try:
                    source_stat = file_identity(row['path'], recording_id=sid)
                    if file_hash(row['path'], recording_id=sid) != row['sha256'] or file_identity(row['path'], recording_id=sid) != source_stat:
                        reason = 'source-changed'
                        coverage['missing'] += 1
                except OSError:
                    reason = 'source-unreadable'
                    coverage['missing'] += 1
            if reason:
                omissions.append(dict(source_id=sid, reason=reason))
                continue
            passages = db.execute('SELECT * FROM passages WHERE recording_id=? ORDER BY start,id', (sid,)).fetchall()
            if request.operation == 'ask':
                passages = [p for p in passages if p['id'] in hit_ids]
            before = len(chunks)
            for passage in passages:
                if not IDENTIFIER.fullmatch(passage['id']):
                    omissions.append(dict(source_id=sid, reason='unsupported-evidence-identifier'))
                    continue
                has_image = bool(passage['frame'])
                frame = passage['frame'] if has_image and (request.operation != 'ask' or request.include_frames or kind == 'image') else None
                if kind == 'image' and not frame:
                    omissions.append(dict(source_id=sid, reason='missing-image-derivative'))
                    coverage['unsupported'] += 1
                    continue
                frame_hash, frame_stat = None, None
                if frame:
                    try:
                        from .inference_http import packed_image
                        frame_stat = file_identity(frame)
                        packed_image(frame)
                        frame_hash = file_hash(frame)
                        if file_identity(frame) != frame_stat:
                            raise OSError('Image changed')
                    except (OSError, DesktopError):
                        omissions.append(dict(source_id=sid, passage_id=passage['id'], reason='missing-or-invalid-prepared-image'))
                        coverage['unsupported'] += 1
                        continue
                if not passage['text'] and not frame:
                    omissions.append(dict(source_id=sid, passage_id=passage['id'], reason='no-readable-evidence'))
                    continue
                if has_image and not frame:
                    omissions.append(dict(source_id=sid, passage_id=passage['id'], reason='answer-frames-explicitly-excluded'))
                for a, b, text in _spans(passage['text']):
                    public = dict(passage_id=passage['id'], source_id=sid, title=row['title'],
                                  media_kind=kind, start=passage['start'], end=passage['end'],
                                  text=text, char_start=a, char_end=b, source_hash=row['sha256'],
                                  transcript_source=row['transcript_source'], frame_hash=frame_hash,
                                  image_url=f'/api/images/{sid}' if kind == 'image' else None,
                                  frame_url=f"/api/frames/{passage['id']}" if frame else None,
                                  media_url=f'/api/media/{sid}')
                    public['id'] = 'ev-' + digest(public)
                    chunks.append(dict(public=public, frame=frame, frame_stat=frame_stat))
                    if len(chunks) > MAX_CHUNKS:
                        raise ScopeLimit('Research scope exceeds 4096 spans. Select smaller groups; no complete summary was produced.')
            if len(chunks) > before:
                coverage['eligible_sources'] += 1
                source_snapshots.append(dict(id=sid, path=row['path'], sha256=row['sha256'], stat=source_stat))
            elif request.operation != 'ask':
                omissions.append(dict(source_id=sid, reason='no-eligible-passages'))
        coverage['eligible_chunks'] = len(chunks)
        if request.operation == 'ask':
            coverage['retrieval'] = retrieved.get('coverage')
        snapshot = dict(source_ids=request.source_ids, scope_ids=scope_ids, scope_fingerprint=catalogue_fingerprint(db, scope_ids),
                        index=index, chunks=chunks, sources=source_snapshots, requested_scope=requested)
        if request.operation == 'ask':
            snapshot['retrieval_index'] = retrieved['index']
    if len(json.dumps(snapshot).encode()) > MAX_SNAPSHOT_BYTES:
        raise ScopeLimit('Research snapshot exceeds the supported size. Select smaller explicit groups; no complete summary was produced.')
    return snapshot, coverage


def _files_current(snapshot):
    try:
        for source in snapshot['sources']:
            if (file_identity(source['path'], recording_id=source['id']) != source['stat'] if source.get('stat') else file_hash(source['path'], recording_id=source['id']) != source['sha256']):
                return False
        for chunk in snapshot['chunks']:
            if chunk['frame'] and (file_identity(chunk['frame']) != chunk['frame_stat'] if chunk.get('frame_stat') else file_hash(chunk['frame']) != chunk['public']['frame_hash']):
                return False
    except OSError:
        return False
    return True


def _catalogue_current(db, snapshot):
    return index_status(db) == snapshot['index'] and _scope_fingerprint(db, snapshot) == snapshot['scope_fingerprint']


def snapshot_current(snapshot):
    with database() as db:
        db.execute('BEGIN')
        if not _catalogue_current(db, snapshot):
            return False
    return _files_current(snapshot)


def current_evidence(snapshot, item):
    """Live passage for saved evidence, read in the same transaction as the snapshot check.

    Returns None unless the live passage still carries exactly the saved span; a
    reprocess after the read cannot pair new text with an old citation."""
    from .storage import public_passage
    from .media_catalogue import SOURCE_FIELDS
    if not snapshot or not any(c['public']['id'] == item['id'] for c in snapshot['chunks']):
        return None
    with database() as db:
        db.execute('BEGIN')
        if not _catalogue_current(db, snapshot):
            return None
        row = db.execute(f"""SELECT p.*,r.title,r.transcript_source,r.sha256,{SOURCE_FIELDS} FROM passages p JOIN recordings r
          ON r.id=p.recording_id WHERE p.id=? AND p.recording_id=?""", (item['passage_id'], item['source_id'])).fetchone()
    if (row is None or (row['text'] or '')[item['char_start']:item['char_end']] != item['text'] or row['start'] != item['start'] or
            row['end'] != item['end'] or row['sha256'] != item['source_hash'] or row['title'] != item['title'] or
            row['media_kind'] != item['media_kind'] or row['transcript_source'] != item['transcript_source']):
        return None
    if not _files_current(snapshot):
        return None
    return public_passage(row)

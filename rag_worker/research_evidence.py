"""Declared summary coverage and immutable evidence identities. Code accounts for form, not meaning."""
import hashlib
import json
from pathlib import Path
from .storage import database
from .desktop_config import DesktopError
from .embedding_space import index_status
from .research_types import IDENTIFIER

MAX_SOURCES = 512
MAX_CHUNKS = 4096
MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024
SPAN_BYTES = 1800


class ScopeLimit(DesktopError):
    pass


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def file_identity(filename):
    value = Path(filename).stat()
    return [value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns]


def file_hash(filename):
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


def catalogue_rows(db, ids):
    if not ids:
        return db.execute('SELECT * FROM recordings ORDER BY id LIMIT ?', (MAX_SOURCES + 1,)).fetchall()
    return db.execute('SELECT * FROM recordings WHERE id IN (' + ','.join('?' for _ in ids) + ') ORDER BY id', ids).fetchall()


def catalogue_fingerprint(db, ids):
    rows = catalogue_rows(db, ids)
    records = []
    for row in rows:
        passages = db.execute('SELECT id,start,end,text,frame FROM passages WHERE recording_id=? ORDER BY start,id', (row['id'],)).fetchall()
        records.append([dict(row), [dict(p) for p in passages]])
    return digest(records)


def snapshot_scope(request, hits=None, retrieved_coverage=None):
    with database() as db:
        db.execute('BEGIN')
        index = index_status(db)
        rows = catalogue_rows(db, request.source_ids)
        if request.media_kind:
            rows = [r for r in rows if r['media_kind'] == request.media_kind]
        if len(rows) > MAX_SOURCES:
            raise ScopeLimit('Research scope exceeds 512 sources. Select smaller explicit groups; nothing has been summarised.')
        found = {r['id'] for r in rows}
        omissions = [{'source_id': sid, 'reason': 'missing-catalogue-source'} for sid in request.source_ids if sid not in found]
        requested = request.source_ids or sorted(found)
        coverage = dict(requested_source_ids=requested, resolved_source_ids=sorted(found), indexed=0,
                        pending=0, failed=0, missing=len(omissions), unsupported=0, eligible_sources=0,
                        eligible_chunks=0, judged_chunks=0, omissions=omissions,
                        limitation=('Ranked retrieved candidates only; relevant evidence may be absent.' if request.operation == 'ask' else
                                    'All declared eligible indexed passages; video evidence is sampled frames and transcript only. No full motion or non-speech audio understanding.'))
        chunks, source_snapshots = [], []
        hit_ids = {h['id'] for h in hits or []}
        for row in rows:
            sid, kind = row['id'], row['media_kind']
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
                    source_stat = file_identity(row['path'])
                    if file_hash(row['path']) != row['sha256'] or file_identity(row['path']) != source_stat:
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
        if retrieved_coverage is not None:
            coverage['retrieval'] = retrieved_coverage
        snapshot = dict(source_ids=request.source_ids, scope_fingerprint=catalogue_fingerprint(db, request.source_ids),
                        index=index, chunks=chunks, sources=source_snapshots, requested_scope=requested)
    if len(json.dumps(snapshot).encode()) > MAX_SNAPSHOT_BYTES:
        raise ScopeLimit('Research snapshot exceeds the supported size. Select smaller explicit groups; no complete summary was produced.')
    return snapshot, coverage


def snapshot_current(snapshot):
    with database() as db:
        db.execute('BEGIN')
        current = index_status(db)
        if current != snapshot['index'] or catalogue_fingerprint(db, snapshot['source_ids']) != snapshot['scope_fingerprint']:
            return False
    try:
        for source in snapshot['sources']:
            if (file_identity(source['path']) != source['stat'] if source.get('stat') else file_hash(source['path']) != source['sha256']):
                return False
        for chunk in snapshot['chunks']:
            if chunk['frame'] and (file_identity(chunk['frame']) != chunk['frame_stat'] if chunk.get('frame_stat') else file_hash(chunk['frame']) != chunk['public']['frame_hash']):
                return False
    except OSError:
        return False
    return True

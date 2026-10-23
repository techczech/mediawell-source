"""Shared catalogue scope and truthful vector eligibility for API and retrieval."""
from .storage import database, DESKTOP

SOURCE_FIELDS = 'r.media_kind,r.duration,r.width,r.height,r.mime_type,r.path'


def scope_clause(recording_id=None, media_kind=None):
    return '(? IS NULL OR r.id=?) AND (? IS NULL OR r.media_kind=?)', (recording_id, recording_id, media_kind, media_kind)


def coverage(mode='combined', recording_id=None, media_kind=None, db=None):
    if db is None:
        with database() as connection:
            return coverage(mode, recording_id, media_kind, connection)
    where, args = scope_clause(recording_id, media_kind)
    vector = {'text': 'p.text_vector IS NOT NULL', 'frame': 'p.frame_vector IS NOT NULL',
              'combined': '(p.text_vector IS NOT NULL OR p.frame_vector IS NOT NULL)'}[mode]
    rows = db.execute(f"""SELECT r.id,r.status,
        EXISTS(SELECT 1 FROM passages p WHERE p.recording_id=r.id AND {vector}) eligible
        FROM recordings r WHERE {where}""", args).fetchall()
    compatible = True
    if DESKTOP:
        from .embedding_space import index_status
        compatible = index_status(db)['compatible']
    searchable = sum(compatible and row['status'] == 'indexed' and bool(row['eligible']) for row in rows)
    return dict(total=len(rows), searchable=searchable, omitted=len(rows)-searchable,
                pending=sum(row['status'] not in {'indexed', 'error'} for row in rows),
                failed=sum(row['status'] == 'error' for row in rows),
                ineligible=sum(row['status'] == 'indexed' and not row['eligible'] for row in rows),
                media_kind=media_kind, recording_id=recording_id, mode=mode)

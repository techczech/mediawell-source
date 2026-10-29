"""Transactional catalogue migration; existing evidence IDs and blobs are copied verbatim."""


def migrate_mixed_media(db):
    if db.execute('PRAGMA user_version').fetchone()[0] >= 1:
        return
    # Rebuild both sides of the foreign key together to relax legacy NOT NULL times.
    # This PRAGMA must precede BEGIN; failures roll back to the complete old schema.
    db.commit()
    db.execute('PRAGMA foreign_keys=OFF')
    try:
        db.execute('BEGIN IMMEDIATE')
        if db.execute('PRAGMA user_version').fetchone()[0] >= 1:
            db.commit()
            return
        db.execute("""CREATE TABLE recordings_mixed (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, path TEXT NOT NULL,
            sha256 TEXT NOT NULL, duration REAL, has_video INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending', transcript_source TEXT,
            error TEXT, source_name TEXT NOT NULL, has_audio INTEGER,
            visual_complete INTEGER NOT NULL DEFAULT 0, index_version INTEGER NOT NULL DEFAULT 0,
            media_kind TEXT CHECK(media_kind IN ('audio','video','image')),
            width INTEGER, height INTEGER, mime_type TEXT, size_bytes INTEGER,
            CHECK(media_kind IS NULL OR
                (media_kind='image' AND duration IS NULL AND has_video=0 AND has_audio IS NOT NULL AND has_audio=0
                 AND width IS NOT NULL AND height IS NOT NULL AND width>0 AND height>0) OR
                (media_kind IN ('audio','video') AND duration IS NOT NULL AND duration>0))
        )""")
        db.execute("""INSERT INTO recordings_mixed
            SELECT id,title,path,sha256,duration,has_video,status,transcript_source,error,source_name,
                has_audio,visual_complete,index_version,CASE WHEN has_video=1 THEN 'video' ELSE 'audio' END,
                NULL,NULL,NULL,NULL FROM recordings""")
        db.execute("""CREATE TABLE passages_mixed (
            id TEXT PRIMARY KEY, recording_id TEXT NOT NULL REFERENCES recordings_mixed(id),
            start REAL, end REAL, text TEXT NOT NULL, frame TEXT, text_vector BLOB, frame_vector BLOB,
            CHECK((start IS NULL AND end IS NULL) OR
                  (start IS NOT NULL AND end IS NOT NULL AND start>=0 AND end>start))
        )""")
        db.execute('INSERT INTO passages_mixed SELECT * FROM passages')
        db.execute('DROP TABLE passages')
        db.execute('DROP TABLE recordings')
        db.execute('ALTER TABLE recordings_mixed RENAME TO recordings')
        db.execute('ALTER TABLE passages_mixed RENAME TO passages')
        db.execute('CREATE INDEX passage_recording ON passages(recording_id)')
        db.execute('CREATE INDEX recording_hash ON recordings(sha256)')
        # Old clients may still insert recordings without a kind. Infer their legacy type.
        db.execute("""CREATE TRIGGER recording_legacy_kind AFTER INSERT ON recordings
            WHEN NEW.media_kind IS NULL BEGIN
                UPDATE recordings SET media_kind=CASE WHEN NEW.has_video=1 THEN 'video' ELSE 'audio' END WHERE id=NEW.id;
            END""")
        for operation in ('INSERT', 'UPDATE'):
            db.execute(f"""CREATE TRIGGER passage_media_{operation.lower()} BEFORE {operation} ON passages
                WHEN EXISTS(SELECT 1 FROM recordings WHERE id=NEW.recording_id AND
                    ((media_kind='image' AND (NEW.start IS NOT NULL OR NEW.end IS NOT NULL)) OR
                     (media_kind!='image' AND (NEW.start IS NULL OR NEW.end IS NULL))))
                BEGIN SELECT RAISE(ABORT,'Evidence time must match source media kind'); END""")
        if db.execute('PRAGMA foreign_key_check').fetchall():
            raise RuntimeError('Catalogue migration found invalid evidence references')
        db.execute('PRAGMA user_version=1')
        db.commit()
    except Exception:
        db.rollback()
        raise
    finally:
        db.execute('PRAGMA foreign_keys=ON')


def migrate_browse_registration(db):
    """Add registration receipts without rebuilding or rewriting existing evidence."""
    db.execute('CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.execute("INSERT OR IGNORE INTO metadata VALUES('browse_registration_schema','1')")
    db.execute('''CREATE TABLE IF NOT EXISTS import_operations (
        operation_id TEXT PRIMARY KEY, engine_epoch TEXT NOT NULL, token_hash TEXT NOT NULL,
        expires REAL NOT NULL, state TEXT NOT NULL, prepared TEXT NOT NULL,
        failures TEXT NOT NULL, job_id TEXT, outcome TEXT)''')
    db.execute('''CREATE TABLE IF NOT EXISTS canonical_source_bindings (
        recording_id TEXT PRIMARY KEY REFERENCES recordings(id), sha256 TEXT NOT NULL,
        binding TEXT NOT NULL)''')

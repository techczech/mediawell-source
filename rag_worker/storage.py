import json
import os
from pathlib import Path
import sqlite3
from contextlib import contextmanager

ROOT = Path(__file__).resolve().parent.parent
DESKTOP = os.environ.get("SESSION_SEARCH_DESKTOP") == "1"
if DESKTOP:
    _data = os.environ.get("SESSION_SEARCH_DATA", "")
    if not _data or not Path(_data).is_absolute():
        raise RuntimeError("Desktop mode requires an absolute SESSION_SEARCH_DATA")
    DATA = Path(_data).resolve()
    if DATA == (ROOT / ".data").resolve():
        raise RuntimeError("Desktop data must be separate from the demo")
    os.environ.setdefault("HF_HOME", str(DATA / "model-cache"))
else:
    DATA = ROOT / ".data"
EMBED_MODEL = "google/embeddinggemma-2"
GEN_MODEL = "google/gemma-4-12b-qat"
ASR_MODEL = "mlx-community/parakeet-tdt-0.6b-v3"
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("DO_NOT_TRACK", "1")


@contextmanager
def database():
    DATA.mkdir(mode=0o700, exist_ok=True)
    con = sqlite3.connect(DATA / "session-search.sqlite3", timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA foreign_keys=ON")
    try:
        yield con
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()


def initialise():
    with database() as db:
        db.executescript("""
        CREATE TABLE IF NOT EXISTS recordings (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, path TEXT NOT NULL,
          sha256 TEXT NOT NULL, duration REAL NOT NULL, has_video INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending', transcript_source TEXT,
          error TEXT, source_name TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS passages (
          id TEXT PRIMARY KEY, recording_id TEXT NOT NULL REFERENCES recordings(id),
          start REAL NOT NULL, end REAL NOT NULL, text TEXT NOT NULL,
          frame TEXT, text_vector BLOB, frame_vector BLOB,
          CHECK(start >= 0 AND end > start)
        );
        CREATE INDEX IF NOT EXISTS passage_recording ON passages(recording_id);
        CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)
        if "has_audio" not in {r[1] for r in db.execute("PRAGMA table_info(recordings)")}:
            db.execute("ALTER TABLE recordings ADD COLUMN has_audio INTEGER")
        for column in ("visual_complete", "index_version"):
            if column not in {r[1] for r in db.execute("PRAGMA table_info(recordings)")}:
                db.execute(f"ALTER TABLE recordings ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0")

        from .storage_migrations import migrate_mixed_media
        migrate_mixed_media(db)
        from .embedding_space import migrate_embedding_provenance
        migrate_embedding_provenance(db)
        from .research_storage import migrate_research
        migrate_research(db)
        from .storage_migrations import migrate_browse_registration
        migrate_browse_registration(db)
        from .desktop_task_plans import migrate
        migrate(db)


def write_json(path: Path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2))
    temp.replace(path)


def progress(**fields):
    write_json(DATA / "progress-session-index.json", fields)


def public_passage(row):
    from .media_sources import source_available
    return {k: row[k] for k in ("id", "recording_id", "title", "start", "end", "text")} | {
        "media_kind": row["media_kind"], "duration": row["duration"],
        "width": row["width"], "height": row["height"], "mime_type": row["mime_type"],
        "image_url": f"/api/images/{row['recording_id']}" if row["media_kind"] == "image" else None,
        "source_available": source_available(row["path"]),
        "has_frame": bool(row["frame"]), "transcript_source": row["transcript_source"],
        "media_url": f"/api/media/{row['recording_id']}",
        "frame_url": f"/api/frames/{row['id']}" if row["frame"] else None,
    }

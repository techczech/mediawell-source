import json
import os
from pathlib import Path
import sqlite3
import tempfile
from contextlib import contextmanager
from contextvars import ContextVar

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
CATALOGUE = "session-search.sqlite3"
# The vault index a block of work is scoped to: (vault id, root), or None for the engine's own
# catalogue at DATA. `rag_worker/vault_index.py` is the interface; nothing else sets this.
_index = ContextVar("vault_index", default=None)


def index_root():
    """The catalogue in force: the scoped vault's index, or DATA when no vault is scoped."""
    scoped = _index.get()
    return DATA if scoped is None else scoped[1]


def current_vault():
    scoped = _index.get()
    return None if scoped is None else scoped[0]


def vault_query():
    """What a URL needs to name the scoped vault. Recording ids come from content, so one file in
    two vaults has one id, and only this says which vault a URL means."""
    vault = current_vault()
    return f"?vault={vault}" if vault else ""


@contextmanager
def scoped_index(vault_id, root):
    token = _index.set((vault_id, Path(root)))
    try:
        yield
    finally:
        _index.reset(token)


@contextmanager
def database():
    root = index_root()
    root.mkdir(mode=0o700, exist_ok=True)
    con = sqlite3.connect(root / CATALOGUE, timeout=30)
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
    payload = json.dumps(value, ensure_ascii=False, indent=2)
    fd, name = tempfile.mkstemp(prefix=f".{path.name}-", suffix=".tmp", dir=path.parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            output.write(payload)
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def progress(**fields):
    write_json(DATA / "progress-session-index.json", fields)


def public_passage(row):
    from .media_sources import source_available
    scope = vault_query()
    return {k: row[k] for k in ("id", "recording_id", "title", "start", "end", "text")} | {
        "media_kind": row["media_kind"], "duration": row["duration"],
        "width": row["width"], "height": row["height"], "mime_type": row["mime_type"],
        "image_url": f"/api/images/{row['recording_id']}{scope}" if row["media_kind"] == "image" else None,
        "source_available": source_available(row["path"]),
        "has_frame": bool(row["frame"]), "transcript_source": row["transcript_source"],
        "media_url": f"/api/media/{row['recording_id']}{scope}",
        "frame_url": f"/api/frames/{row['id']}{scope}" if row["frame"] else None,
    }

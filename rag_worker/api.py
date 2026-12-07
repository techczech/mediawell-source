"""Loopback API with private Tailscale proxy; media served by catalogue ID."""
from contextlib import asynccontextmanager
import json
from contextlib import nullcontext
import os
from pathlib import Path
import re
import threading
from typing import Literal
import time

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.exceptions import RequestValidationError
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware
from .desktop_config import DesktopError
from .storage import DATA, DESKTOP, ROOT, database, initialise, public_passage, vault_query
from .media_catalogue import coverage, SOURCE_FIELDS, scope_clause
from .media_sources import read_image, image_jpeg, source_available
from .vault_index import VaultNotOpen, VaultScope, indexes

if DESKTOP:
    _token = os.environ.get("SESSION_SEARCH_TOKEN", "")
    _port = os.environ.get("SESSION_SEARCH_PORT", "")
    if not _token or not _token.isascii() or any(c.isspace() for c in _token):
        raise RuntimeError("Desktop mode requires a per-launch SESSION_SEARCH_TOKEN")
    if not _port.isdecimal() or not 1 <= int(_port) <= 65535:
        raise RuntimeError("Desktop mode requires a numeric SESSION_SEARCH_PORT")
    PORT = int(_port)
else:
    PORT = 8765


@asynccontextmanager
async def lifespan(app):
    initialise()
    if DESKTOP:
        from .desktop_api import manager
        manager.claim()
        from .research_api import manager as research_manager
        research_manager.recover()
        from . import browse_api
    try:
        yield
    finally:
        if DESKTOP:
            browse_api.close()
            research_manager.close()
            manager.close()


app = FastAPI(title="Session Search", lifespan=lifespan, docs_url=None, redoc_url=None,
              telemetry={"auto_configure": False, "tracing": False, "metrics": False,
                         "logs": False, "operation_spans": False})
# Allow only an explicitly configured private host and its exact origin.
TAILNET_HOST = os.environ.get("SESSION_SEARCH_TAILNET_HOST", "").lower() if not DESKTOP else ""
if TAILNET_HOST and not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}ts\.net", TAILNET_HOST):
    raise RuntimeError("SESSION_SEARCH_TAILNET_HOST must be a single Tailscale hostname")
demo_hosts = ["127.0.0.1", "localhost", "testserver"]
demo_origins = {"http://127.0.0.1:8765", "http://localhost:8765"}
if TAILNET_HOST:
    demo_hosts.append(TAILNET_HOST)
    demo_origins.add(f"http://{TAILNET_HOST}:8765")
if DESKTOP:
    from .request_security import PrivateRequestMiddleware
    app.add_middleware(PrivateRequestMiddleware, token=_token,
                       hosts={f"127.0.0.1:{PORT}", f"localhost:{PORT}"},
                       origins={f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"})
else:
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=demo_hosts)
app.add_middleware(VaultScope)
_inference_slots = threading.BoundedSemaphore(2)


@app.middleware("http")
async def privacy_headers(request: Request, call_next):
    origin = request.headers.get("origin")
    if not DESKTOP and origin and origin not in demo_origins:
        return JSONResponse({"detail": "Open the app from its local or configured Tailscale address."}, status_code=403)
    try:
        response = await call_next(request)
    except Exception:
        if not DESKTOP:
            raise
        response = JSONResponse({"detail": "Operation failed. Check models, sources and settings, then retry."}, status_code=503)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Content-Security-Policy"] = "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
    return response


if DESKTOP:
    @app.exception_handler(RequestValidationError)
    async def private_validation_error(request, exc):
        return JSONResponse({"detail": "Invalid request. Check the selected values and retry."}, status_code=422)


class SearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=2000)
    mode: Literal["text", "frame", "combined"] = "combined"
    recording_id: str | None = Field(default=None, max_length=100)
    media_kind: Literal["audio", "video", "image"] | None = None
    limit: int = Field(default=8, ge=1, le=20)
    dimensions: Literal[768, 512, 256, 128] = 768
    # Open vaults to search, one or several. Absent: the engine's own catalogue, as before.
    vaults: list[str] | None = Field(default=None, min_length=1, max_length=256)

    @field_validator("query")
    @classmethod
    def nonblank(cls, value):
        if not value.strip():
            raise ValueError("Enter a question or search phrase")
        return value.strip()


class AnswerRequest(SearchRequest):
    limit: int = Field(default=4, ge=1, le=6)
    vaults: None = None
    include_frames: bool = True


@app.get("/api/status")
def status(media_kind: Literal['audio', 'video', 'image'] | None = None,
           recording_id: str | None = None, mode: Literal['text', 'frame', 'combined'] = 'combined'):
    where, args = scope_clause(recording_id, media_kind)
    with database() as db:
        total = dict(db.execute("SELECT count(*) recordings, coalesce(sum(duration),0) duration, coalesce(sum(status='indexed'),0) AS 'indexed', coalesce(sum(status='error'),0) errors, sum(has_audio=0 AND media_kind!='image') silent_recordings FROM recordings").fetchone())
        total.update(dict(db.execute("SELECT count(*) passages, sum(frame_vector IS NOT NULL) visual_passages FROM passages").fetchone()))
        total["indexed_duration"] = db.execute("SELECT coalesce(sum(duration),0) FROM recordings WHERE status='indexed'").fetchone()[0]
        total["coverage"] = coverage(mode, recording_id, media_kind, db)
        total["images"] = db.execute(f"SELECT count(*) FROM recordings r WHERE media_kind='image' AND {where}", args).fetchone()[0]
    p = DATA / "progress-session-index.json"
    total["progress"] = json.loads(p.read_text()) if p.exists() else {"state": "idle"}
    total["embedding_model"] = "EmbeddingGemma 2"
    total["answer_model"] = "Gemma 4 12B"
    total["local_only"] = True
    if DESKTOP:
        from .desktop_config import config
        total["answer_model"] = "Qwen2.5 VL 3B"
        from .inference_routes import public_routes
        routes = public_routes(config())
        total['role_destinations'] = routes
        total['answer_model'] = routes['generation'].get('model', 'Qwen2.5 VL 3B')
        total["local_only"] = all(route.get('provider') == 'local' for route in routes.values())
        total["inference_mode"] = config()["inference_mode"]
    return total


@app.get("/api/recordings")
def recordings(media_kind: Literal["audio", "video", "image"] | None = None):
    with database() as db:
        rows = db.execute("""SELECT r.id,r.title,r.duration,r.status,r.transcript_source,r.has_audio,r.has_video,r.error,
          r.media_kind,r.width,r.height,r.mime_type,r.size_bytes,r.path,r.sha256,r.source_name,
          count(p.id) passages FROM recordings r LEFT JOIN passages p ON p.recording_id=r.id
          WHERE (? IS NULL OR r.media_kind=?)
          GROUP BY r.id ORDER BY r.title COLLATE NOCASE""", (media_kind, media_kind)).fetchall()
    result = [{k: row[k] for k in row.keys() if k not in {"error", "path"}} | {"source_available": source_available(row["path"])} for row in rows]
    for value in result:
        for key in ('has_audio', 'has_video'):
            value[key] = bool(value[key]) if value[key] is not None else None
    if DESKTOP:
        from .desktop_config import public_recording_error
        for value, row in zip(result, rows):
            value["error"] = public_recording_error(row["error"], row["status"])
    return result


@app.get("/api/recordings/{recording_id}/passages")
def recording_passages(recording_id: str):
    with database() as db:
        rows = db.execute(f"""SELECT p.*,r.title,r.transcript_source,{SOURCE_FIELDS} FROM passages p JOIN recordings r
          ON r.id=p.recording_id WHERE p.recording_id=? ORDER BY start""", (recording_id,)).fetchall()
    return [public_passage(r) for r in rows]


@app.get("/api/recordings/{recording_id}/source")
def source(recording_id: str):
    with database() as db:
        row = db.execute("SELECT * FROM recordings WHERE id=?", (recording_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Source is unavailable.")
    scope = vault_query()
    return {key: row[key] for key in ('id', 'title', 'media_kind', 'duration', 'width', 'height', 'mime_type', 'size_bytes', 'status', 'sha256', 'source_name')} | {
        'recording_id': row['id'], 'start': None if row['media_kind']=='image' else 0,
        'end': row['duration'], 'text': '', 'transcript_source': row['transcript_source'],
        'has_frame': row['media_kind']=='image',
        'frame_url': f"/api/images/{row['id']}{scope}" if row['media_kind']=='image' else None,
        'image_url': f"/api/images/{row['id']}{scope}" if row['media_kind']=='image' else None,
        'media_url': f"/api/media/{row['id']}{scope}", 'source_available': source_available(row['path'])}


@app.post("/api/search")
def search(request: SearchRequest):
    from .embeddings import search_result as retrieve
    if not _inference_slots.acquire(blocking=False):
        raise HTTPException(429, "Local inference is busy. Try again shortly.")
    try:
        started = time.monotonic()
        from .desktop_config import inference_activity
        with inference_activity() if DESKTOP else nullcontext():
            if request.vaults:
                result = indexes.search(request.query, request.vaults, mode=request.mode, recording_id=request.recording_id,
                                        limit=request.limit, dimensions=request.dimensions, media_kind=request.media_kind)
            else:
                result = retrieve(request.query, request.mode, request.recording_id, request.limit, request.dimensions, media_kind=request.media_kind)
        return result | {"seconds": round(time.monotonic()-started, 2), "mode": request.mode}
    except (DesktopError, VaultNotOpen) as exc:
        raise HTTPException(409, str(exc)) from None
    except Exception:
        raise HTTPException(503, "Search is unavailable. Check the local model and try again.") from None
    finally:
        _inference_slots.release()


@app.post("/api/ask")
def ask(request: AnswerRequest):
    from .answers import answer
    if not _inference_slots.acquire(blocking=False):
        raise HTTPException(429, "Local inference is busy. Try again shortly.")
    try:
        from .desktop_config import inference_activity
        with inference_activity() if DESKTOP else nullcontext():
            return answer(request.query, request.mode, request.recording_id, request.limit, request.dimensions, request.include_frames, media_kind=request.media_kind)
    except DesktopError as exc:
        raise HTTPException(409, str(exc)) from None
    except Exception:
        detail = "The answer model could not respond. Check Models and Inference settings, then retry." if DESKTOP else "The local answer model could not respond. Check LM Studio, or use search to inspect sources."
        raise HTTPException(503, detail) from None
    finally:
        _inference_slots.release()


@app.get("/api/media/{recording_id}")
def media(recording_id: str, request: Request):
    with database() as db:
        row = db.execute("SELECT path,sha256,media_kind,mime_type FROM recordings WHERE id=?", (recording_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Source is unavailable.")
    from .source_bindings import binding_for
    if row['media_kind'] != 'image' and binding_for(recording_id) is not None:
        from .checked_playback import CheckedPlayback
        return CheckedPlayback(recording_id, row['mime_type'] or 'application/octet-stream', request.headers.get('range'))
    if not source_available(row['path']):
        raise HTTPException(404, "Source is unavailable.")
    if row['media_kind'] == 'image':
        try:
            content = read_image(row['path'], row['sha256'], recording_id=recording_id)
        except OSError:
            raise HTTPException(404, "Source is unavailable.") from None
        except ValueError:
            raise HTTPException(409, "Image changed or exceeds inspection limits. Add the source again.") from None
        return Response(content, media_type=row['mime_type'])
    if DESKTOP:
        import mimetypes
        return FileResponse(row["path"], media_type=mimetypes.guess_type(row["path"])[0] or "application/octet-stream")
    return FileResponse(row["path"], media_type="video/mp4")


@app.get('/api/images/{recording_id}')
def image_inspection(recording_id: str):
    with database() as db:
        row = db.execute("SELECT path,sha256 FROM recordings WHERE id=? AND media_kind='image'", (recording_id,)).fetchone()
    if not row or not source_available(row['path']):
        raise HTTPException(404, "Image is unavailable.")
    try:
        return Response(image_jpeg(read_image(row['path'], row['sha256'], recording_id=recording_id)), media_type='image/jpeg')
    except OSError:
        raise HTTPException(404, "Image is unavailable.") from None
    except ValueError:
        raise HTTPException(409, "Image changed or exceeds inspection limits. Add the source again.") from None


@app.get("/api/frames/{passage_id}")
def frame(passage_id: str):
    with database() as db:
        row = db.execute("SELECT frame FROM passages WHERE id=?", (passage_id,)).fetchone()
    if not row or not row["frame"] or not Path(row["frame"]).is_file():
        raise HTTPException(404, "Frame is unavailable.")
    return FileResponse(row["frame"], media_type="image/jpeg")


if DESKTOP:
    from .desktop_api import router
    app.include_router(router)
    from .research_api import router as research_router
    app.include_router(research_router)
    # Folder browsing: grants need the main-only control capability; reads take references.
    from .browse_api import control as browse_control, router as browse_router
    app.include_router(browse_control)
    app.include_router(browse_router)

web = ROOT / "web/dist"
if web.exists():
    app.mount("/", StaticFiles(directory=web, html=True), name="web")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=PORT, access_log=False)

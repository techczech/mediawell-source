"""Loopback API with private Tailscale proxy; media served by catalogue ID."""
from contextlib import asynccontextmanager
import json
from contextlib import nullcontext
import os
from pathlib import Path
import threading
from typing import Literal
import time

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.exceptions import RequestValidationError
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware
from .storage import DATA, DESKTOP, ROOT, database, initialise, public_passage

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
    try:
        yield
    finally:
        if DESKTOP:
            manager.close()


app = FastAPI(title="Session Search", lifespan=lifespan, docs_url=None, redoc_url=None,
              telemetry={"auto_configure": False, "tracing": False, "metrics": False,
                         "logs": False, "operation_spans": False})
# This deployment has one explicitly authorised tailnet endpoint. Do not trust
# arbitrary *.ts.net hosts or derive trusted origins from request headers.
TAILNET_HOST = "demo.example-tailnet.ts.net"
TAILNET_ORIGIN = f"http://{TAILNET_HOST}:8765"
if DESKTOP:
    from .request_security import PrivateRequestMiddleware
    app.add_middleware(PrivateRequestMiddleware, token=_token,
                       hosts={f"127.0.0.1:{PORT}", f"localhost:{PORT}"},
                       origins={f"http://127.0.0.1:{PORT}", f"http://localhost:{PORT}"})
else:
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver", TAILNET_HOST])
_inference_slots = threading.BoundedSemaphore(2)


@app.middleware("http")
async def privacy_headers(request: Request, call_next):
    origin = request.headers.get("origin")
    if not DESKTOP and origin and origin not in ("http://127.0.0.1:8765", "http://localhost:8765", TAILNET_ORIGIN):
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
    response.headers["Content-Security-Policy"] = "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
    return response


if DESKTOP:
    @app.exception_handler(RequestValidationError)
    async def private_validation_error(request, exc):
        return JSONResponse({"detail": "Invalid request. Check the selected values and retry."}, status_code=422)


class SearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=2000)
    mode: Literal["text", "frame", "combined"] = "combined"
    recording_id: str | None = Field(default=None, max_length=100)
    limit: int = Field(default=8, ge=1, le=20)
    dimensions: Literal[768, 512, 256, 128] = 768

    @field_validator("query")
    @classmethod
    def nonblank(cls, value):
        if not value.strip():
            raise ValueError("Enter a question or search phrase")
        return value.strip()


class AnswerRequest(SearchRequest):
    limit: int = Field(default=4, ge=1, le=6)
    include_frames: bool = True


@app.get("/api/status")
def status():
    with database() as db:
        total = dict(db.execute("SELECT count(*) recordings, coalesce(sum(duration),0) duration, coalesce(sum(status='indexed'),0) AS 'indexed', coalesce(sum(status='error'),0) errors, sum(has_audio=0) silent_recordings FROM recordings").fetchone())
        total.update(dict(db.execute("SELECT count(*) passages, sum(frame_vector IS NOT NULL) visual_passages FROM passages").fetchone()))
        total["indexed_duration"] = db.execute("SELECT coalesce(sum(duration),0) FROM recordings WHERE status='indexed'").fetchone()[0]
    p = DATA / "progress-session-index.json"
    total["progress"] = json.loads(p.read_text()) if p.exists() else {"state": "idle"}
    total["embedding_model"] = "EmbeddingGemma 2"
    total["answer_model"] = "Gemma 4 12B"
    total["local_only"] = True
    if DESKTOP:
        from .desktop_config import config
        total["answer_model"] = "Qwen2.5 VL 3B"
        total["local_only"] = config()["inference_mode"] == "local"
        total["inference_mode"] = config()["inference_mode"]
    return total


@app.get("/api/recordings")
def recordings():
    with database() as db:
        rows = db.execute("""SELECT r.id,r.title,r.duration,r.status,r.transcript_source,r.has_audio,r.error,
          count(p.id) passages FROM recordings r LEFT JOIN passages p ON p.recording_id=r.id
          GROUP BY r.id ORDER BY r.title COLLATE NOCASE""").fetchall()
    result = [{k: row[k] for k in row.keys() if k != "error"} for row in rows]
    if DESKTOP:
        from .desktop_config import public_recording_error
        for value, row in zip(result, rows):
            value["error"] = public_recording_error(row["error"], row["status"])
    return result


@app.get("/api/recordings/{recording_id}/passages")
def recording_passages(recording_id: str):
    with database() as db:
        rows = db.execute("""SELECT p.*,r.title,r.transcript_source FROM passages p JOIN recordings r
          ON r.id=p.recording_id WHERE p.recording_id=? ORDER BY start""", (recording_id,)).fetchall()
    return [public_passage(r) for r in rows]


@app.post("/api/search")
def search(request: SearchRequest):
    from .embeddings import search as retrieve
    if not _inference_slots.acquire(blocking=False):
        raise HTTPException(429, "Local inference is busy. Try again shortly.")
    try:
        started = time.monotonic()
        from .desktop_config import inference_activity
        with inference_activity() if DESKTOP else nullcontext():
            hits = retrieve(request.query, request.mode, request.recording_id, request.limit, request.dimensions)
        return {"hits": hits, "seconds": round(time.monotonic()-started, 2), "mode": request.mode}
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
            return answer(request.query, request.mode, request.recording_id, request.limit, request.dimensions, request.include_frames)
    except Exception:
        detail = "The answer model could not respond. Check Models and Inference settings, then retry." if DESKTOP else "The local answer model could not respond. Check LM Studio, or use search to inspect sources."
        raise HTTPException(503, detail) from None
    finally:
        _inference_slots.release()


@app.get("/api/media/{recording_id}")
def media(recording_id: str):
    with database() as db:
        row = db.execute("SELECT path FROM recordings WHERE id=?", (recording_id,)).fetchone()
    if not row or not Path(row["path"]).is_file():
        raise HTTPException(404, "Recording is unavailable.")
    if DESKTOP:
        import mimetypes
        return FileResponse(row["path"], media_type=mimetypes.guess_type(row["path"])[0] or "application/octet-stream")
    return FileResponse(row["path"], media_type="video/mp4")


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

web = ROOT / "web/dist"
if web.exists():
    app.mount("/", StaticFiles(directory=web, html=True), name="web")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=PORT, access_log=False)

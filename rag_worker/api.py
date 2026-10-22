"""Loopback API with private Tailscale proxy; media served by catalogue ID."""
from contextlib import asynccontextmanager
import json
from pathlib import Path
import threading
from typing import Literal
import time

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware
from .storage import DATA, ROOT, database, initialise, public_passage


@asynccontextmanager
async def lifespan(app):
    initialise()
    yield


app = FastAPI(title="Session Search", lifespan=lifespan, docs_url=None, redoc_url=None,
              telemetry={"auto_configure": False, "tracing": False, "metrics": False,
                         "logs": False, "operation_spans": False})
# This deployment has one explicitly authorised tailnet endpoint. Do not trust
# arbitrary *.ts.net hosts or derive trusted origins from request headers.
TAILNET_HOST = "demo.example-tailnet.ts.net"
TAILNET_ORIGIN = f"http://{TAILNET_HOST}:8765"
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver", TAILNET_HOST])
_inference_slots = threading.BoundedSemaphore(2)


@app.middleware("http")
async def privacy_headers(request: Request, call_next):
    origin = request.headers.get("origin")
    if origin and origin not in ("http://127.0.0.1:8765", "http://localhost:8765", TAILNET_ORIGIN):
        return JSONResponse({"detail": "Open the app from its local or configured Tailscale address."}, status_code=403)
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Content-Security-Policy"] = "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
    return response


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
    return total


@app.get("/api/recordings")
def recordings():
    with database() as db:
        rows = db.execute("""SELECT r.id,r.title,r.duration,r.status,r.transcript_source,r.has_audio,
          count(p.id) passages FROM recordings r LEFT JOIN passages p ON p.recording_id=r.id
          GROUP BY r.id ORDER BY r.title COLLATE NOCASE""").fetchall()
    return [dict(r) for r in rows]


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
        return answer(request.query, request.mode, request.recording_id, request.limit, request.dimensions, request.include_frames)
    except Exception:
        raise HTTPException(503, "The local answer model could not respond. Check LM Studio, or use search to inspect sources.") from None
    finally:
        _inference_slots.release()


@app.get("/api/media/{recording_id}")
def media(recording_id: str):
    with database() as db:
        row = db.execute("SELECT path FROM recordings WHERE id=?", (recording_id,)).fetchone()
    if not row or not Path(row["path"]).is_file():
        raise HTTPException(404, "Recording is unavailable.")
    return FileResponse(row["path"], media_type="video/mp4")


@app.get("/api/frames/{passage_id}")
def frame(passage_id: str):
    with database() as db:
        row = db.execute("SELECT frame FROM passages WHERE id=?", (passage_id,)).fetchone()
    if not row or not row["frame"] or not Path(row["frame"]).is_file():
        raise HTTPException(404, "Frame is unavailable.")
    return FileResponse(row["frame"], media_type="image/jpeg")


web = ROOT / "web/dist"
if web.exists():
    app.mount("/", StaticFiles(directory=web, html=True), name="web")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8765, access_log=False)

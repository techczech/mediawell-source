"""Desktop control API, installed only when explicitly launched in desktop mode."""
import os
import threading
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictStr

from .desktop_config import (DesktopError, candidate_settings, private_json, public_settings,
                             read_json, save_settings)
from .desktop_jobs import JobManager, PENDING_PREDICATE
from .desktop_models import CATALOGUE, model_state
from .storage import DATA, database

router = APIRouter(prefix="/api/desktop")
manager = JobManager()
_control = threading.RLock()


class ModelRequest(BaseModel):
    id: Literal["embedding", "transcription", "generation"]


class ImportRequest(BaseModel):
    paths: list[StrictStr] = Field(min_length=1, max_length=1000)


class ProcessRequest(BaseModel):
    action: Literal["start", "pause", "resume"]


class SettingsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    inference_mode: Literal["local", "remote"]
    remote_url: str = Field(default="", max_length=2048)
    remote_token: str | None = Field(default=None, max_length=4096)
    remote_consent: bool = False


def safe_control(operation):
    try:
        with _control:
            return operation()
    except DesktopError as exc:
        raise HTTPException(409, str(exc)) from None
    except Exception:
        raise HTTPException(503, "Archive operation could not complete. Check free space and restart the app, then retry.") from None


@router.get("/state")
def state():
    job = manager.job()
    with database() as db:
        pending = db.execute(f"SELECT count(*) FROM recordings WHERE {PENDING_PREDICATE}").fetchone()[0]
    return {"version": os.environ.get("SESSION_SEARCH_VERSION", "0.1.0"),
            "models": [model_state(key) for key in CATALOGUE], "settings": public_settings(),
            "job": job, "pending_recordings": pending, "import_report": job.get("import_report", {}),
            "history": read_json(DATA / "desktop-settings-history.json", [])}


@router.post("/models/download")
def model_download(request: ModelRequest):
    def operation():
        manager.start("download", request.id)
        return state()
    return safe_control(operation)


@router.post("/models/cancel")
def model_cancel(request: ModelRequest):
    def operation():
        manager.stop(request.id)
        path = DATA / f"desktop-model-{request.id}.json"
        value = read_json(path, {})
        if value.get("status") != "ready":
            private_json(path, {"status": "absent", "error": "Download cancelled. Retry to resume."})
        return state()
    return safe_control(operation)


@router.post("/import")
def import_recordings(request: ImportRequest):
    def operation():
        if any(not path or len(path) > 8192 or "\x00" in path for path in request.paths):
            raise DesktopError("Select valid recording files, a folder or a standard ZIP.")
        manager.start("import", request.paths)
        return state()
    return safe_control(operation)


@router.post("/process")
def process_recordings(request: ProcessRequest):
    def operation():
        if request.action == "pause":
            manager.pause()
        else:
            manager.start("process")
        return state()
    return safe_control(operation)


@router.post("/settings")
def settings(request: SettingsRequest):
    def operation():
        if manager.busy():
            raise DesktopError("Wait for the current job or pause it before changing inference settings.")
        value = candidate_settings(request.model_dump(exclude_unset=True))
        if value["inference_mode"] == "remote":
            from .desktop_inference import test_connection
            result = test_connection(value)
            if not result["ok"]:
                raise DesktopError(result["detail"])
        return save_settings(value)
    return safe_control(operation)


@router.post("/test-connection")
def test_connection(request: SettingsRequest):
    from .desktop_inference import test_connection as test
    try:
        value = candidate_settings(request.model_dump(exclude_unset=True))
        return test(value)
    except DesktopError as exc:
        return {"ok": False, "detail": str(exc)}
    except Exception:
        return {"ok": False, "detail": "Worker could not be verified. Check the address and credential, then retry."}


@router.get("/export")
def export():
    with database() as db:
        recordings = [dict(row) for row in db.execute("SELECT id,title,sha256,duration,has_video,has_audio,status,transcript_source FROM recordings ORDER BY id")]
        passages = [dict(row) for row in db.execute("SELECT id,recording_id,start,end,text FROM passages ORDER BY recording_id,start")]
    transcripts = []
    for row in recordings:
        transcript = read_json(DATA / "transcripts" / f"{row['id']}.json", None)
        if transcript:
            transcripts.append({"recording_id": row["id"], "cues": transcript["cues"], "engine": transcript["engine"]})
    return {"format": "archive-search-export/1", "recordings": recordings, "passages": passages, "transcripts": transcripts}

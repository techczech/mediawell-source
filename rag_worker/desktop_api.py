"""Desktop control API, installed only when explicitly launched in desktop mode."""
import os
from pathlib import Path
import threading
import secrets
import time
from typing import Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictStr

from .desktop_config import (DesktopError, candidate_settings, private_json, public_settings,
                             read_json, save_settings, settings_history, SETTINGS_HISTORY)
from .desktop_jobs import JobManager, PENDING_PREDICATE, required_processing_roles
from . import polyscriptor
from .desktop_models import CATALOGUE, model_state
from .storage import DATA, database, index_root
from .media_catalogue import coverage

router = APIRouter(prefix="/api/desktop")
manager = JobManager()
_control = threading.RLock()
# Import confirmations belong to this engine process. Every project switch or app
# restart starts a new engine, so a review cannot be confirmed in another library.
INSTANCE = secrets.token_hex(16)


def import_root():
    """The teaching example restricts imports to its own app-owned seed folder."""
    value = os.environ.get("SESSION_SEARCH_IMPORT_ROOT", "")
    if not value:
        return None
    root = Path(value)
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        raise DesktopError("The example's own media folder is unavailable. Remove the example and open it again.")
    return root.resolve()


def confirmed_plan(confirmation_id):
    plan = read_json(DATA / 'desktop-import-preview.json', {})
    if (not confirmation_id or not secrets.compare_digest(confirmation_id, plan.get('confirmation_id', '')) or
            plan.get('instance') != INSTANCE):
        return None
    return plan


class ModelRequest(BaseModel):
    id: Literal["embedding", "transcription", "generation"]


class ImportPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    paths: list[StrictStr] = Field(min_length=1, max_length=1000)


class ImportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirmation_id: str | None = Field(default=None, max_length=128)
    paths: list[StrictStr] | None = Field(default=None, min_length=1, max_length=1000)


class ProcessRequest(BaseModel):
    action: Literal["start", "pause", "resume", "reindex"]


class SettingsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    inference_mode: Literal["local", "remote"] | None = None
    remote_url: str = Field(default="", max_length=2048)
    remote_token: str | None = Field(default=None, max_length=4096)
    remote_consent: bool = False
    transcription_route: Literal['inherit', 'local', 'worker', 'ollama'] | None = None
    embedding_route: Literal['inherit', 'local', 'worker', 'ollama'] | None = None
    generation_route: Literal['inherit', 'local', 'worker', 'ollama'] | None = None
    transcription_consent: bool | None = None
    embedding_consent: bool | None = None
    generation_consent: bool | None = None
    ollama_url: str | None = Field(default=None, max_length=2048)
    ollama_model: str | None = Field(default=None, max_length=256)
    ollama_digest: str | None = Field(default=None, max_length=64)
    ollama_token: str | None = Field(default=None, max_length=4096)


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
        roles = required_processing_roles(db)
    from .inference_routes import route_for, public_routes
    from .desktop_config import config
    from .embedding_space import index_status
    current = config()
    local_models = []
    route_ready = True
    for role in roles:
        try:
            route = route_for(current, role, transfer=True)
            if route['provider'] == 'local':
                local_models.append(role)
        except DesktopError:
            route_ready = False
    models = [model_state(key) for key in CATALOGUE]
    activity = manager.activity() or {}
    index = index_status()
    ready = index["compatible"] and route_ready and all(any(row['id'] == role and row['status'] == 'ready' and row.get('packages_ready', False) for row in models) for role in local_models)
    history = settings_history(DATA / SETTINGS_HISTORY) + polyscriptor.history()
    return {"processing_ready": ready, "required_local_models": local_models,
            "role_destinations": public_routes(current), "embedding_index": index, "coverage": coverage(), "required_processing_models": roles, "version": os.environ.get("SESSION_SEARCH_VERSION", "0.1.0"),
            "models": models, "model_download_active": activity.get('operation') == 'download', "settings": public_settings(),
            "job": job, "pending_recordings": pending, "import_report": job.get("import_report", {}),
            "history": sorted(history, key=lambda entry: entry.get("time", 0))[-100:]}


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


@router.post("/models/remove")
def model_remove(request: ModelRequest):
    """Takes one of MultiWell's own models off this Mac, asked first in the window. Not while a job or a download is running."""
    def operation():
        if manager.busy():
            raise DesktopError("An archive job or model download is running. Wait for it to finish, then remove the model.")
        from .desktop_models import remove
        remove(request.id)
        return state()
    return safe_control(operation)


class RecognitionModelRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    repo: str = Field(max_length=193)
    revision: str | None = Field(default=None, max_length=40)


class PinnedRecognitionModelRequest(RecognitionModelRequest):
    revision: str = Field(pattern=r'^[a-f0-9]{40}$')


class SavedRecognitionModelRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: str = Field(pattern=r'^ocr-[a-f0-9]{32}$')


@router.get('/recognition-models')
def recognition_models_list():
    from . import recognition_models
    activity = manager.activity() or {}
    running = activity.get('model') if activity.get('operation') == 'download' else None
    return {'suggestions': recognition_models.suggestions(), 'models': recognition_models.states(running)}


@router.post('/recognition-models/inspect')
def recognition_model_inspect(request: RecognitionModelRequest):
    from . import recognition_models
    try:
        row = recognition_models.inspect(request.repo, request.revision)
    except DesktopError as error:
        raise HTTPException(409, str(error)) from None
    return {key: value for key, value in row.items() if key != 'files'}


@router.post('/recognition-models/download')
def recognition_model_download(request: PinnedRecognitionModelRequest):
    from . import recognition_models
    try:
        row = recognition_models.inspect(request.repo, request.revision)
    except DesktopError as error:
        raise HTTPException(409, str(error)) from None

    def operation():
        if manager.busy():
            raise DesktopError('Wait for the current job or download to finish.')
        manager.start('download', recognition_models.register(row))
        return recognition_models_list()
    return safe_control(operation)


@router.post('/recognition-models/cancel')
def recognition_model_cancel(request: SavedRecognitionModelRequest):
    from . import recognition_models
    def operation():
        recognition_models.lookup(request.id)
        manager.stop(request.id)
        return recognition_models_list()
    return safe_control(operation)


@router.post('/recognition-models/remove')
def recognition_model_remove(request: SavedRecognitionModelRequest):
    from . import recognition_models
    def operation():
        if manager.busy():
            raise DesktopError('Wait for the current job or download to finish.')
        recognition_models.remove(request.id)
        return recognition_models_list()
    return safe_control(operation)


def validate_import_paths(paths):
    from .import_preflight import real_path
    if any(not path or len(path) > 8192 or "\x00" in path for path in paths):
        raise DesktopError('Select valid original media paths.')
    owned = import_root()
    if owned is not None and any(not real_path(Path(path)) or not Path(path).resolve().is_relative_to(owned) for path in paths):
        raise DesktopError("The teaching example accepts only its own synthetic media. Remove the example to add your media to your library.")
    if any(not real_path(Path(path)) for path in paths):
        raise DesktopError('Select absolute original media paths without links.')


@router.post('/import/analyse')
def analyse_import(request: ImportPreviewRequest):
    def operation():
        validate_import_paths(request.paths)
        from .import_preflight import analyse_sources
        return analyse_sources(request.paths)
    return safe_control(operation)


@router.post("/import/preview")
def preview_import(request: ImportPreviewRequest):
    def operation():
        if manager.busy():
            raise DesktopError("Wait for the current job before reviewing an import.")
        validate_import_paths(request.paths)
        from .import_preflight import analyse_sources
        analysis = analyse_sources(request.paths)
        if not analysis['can_review']:
            raise DesktopError('Selection cannot be reviewed. Run selection analysis and choose a smaller, readable selection with sufficient ZIP staging space.')
        from .desktop_import import import_sources
        report = import_sources(request.paths, preview=True)
        confirmation_id = secrets.token_hex(24)
        private_json(DATA / 'desktop-import-preview.json', dict(confirmation_id=confirmation_id, instance=INSTANCE,
                     created=time.time(), paths=request.paths, expected=report))
        return report | {"confirmation_id": confirmation_id}
    return safe_control(operation)


@router.post("/import")
def import_recordings(request: ImportRequest):
    def operation():
        plan_path = DATA / 'desktop-import-preview.json'
        plan = confirmed_plan(request.confirmation_id)
        if plan is None or request.paths is not None or time.time() - plan.get('created', 0) > 900:
            raise DesktopError("Review the media import and confirm Add to library before importing.")
        manager.start("import", {"paths": plan['paths'], "expected": plan['expected'], "import_id": request.confirmation_id})
        plan_path.unlink(missing_ok=True)
        return state()
    return safe_control(operation)


@router.post('/import/cancel')
def cancel_import(request: ImportRequest):
    def operation():
        plan_path = DATA / 'desktop-import-preview.json'
        if confirmed_plan(request.confirmation_id) is None:
            raise DesktopError("This import review has expired. Select the media again.")
        plan_path.unlink(missing_ok=True)
        return {'cancelled': True}
    return safe_control(operation)


@router.post("/process")
def process_recordings(request: ProcessRequest):
    def operation():
        if request.action == 'reindex':
            if manager.busy():
                raise DesktopError('Pause the current job before requesting a reindex.')
            from .embedding_space import request_reindex
            request_reindex()
            manager.start('process')
        elif request.action == "pause":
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
            # Refuse unusable audit history before reaching out. The save checks
            # it again after the probe, immediately before writing.
            if not os.environ.get("SESSION_SEARCH_SETTINGS_ORIGIN"):
                settings_history(DATA / SETTINGS_HISTORY, for_write=True)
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
        value = candidate_settings(request.model_dump(exclude_unset=True), probe=True)
        return test(value)
    except DesktopError as exc:
        return {"ok": False, "detail": str(exc)}
    except Exception:
        return {"ok": False, "detail": "Worker could not be verified. Check the address and credential, then retry."}


@router.get("/export")
def export():
    from .ingestion import read_cached_transcript

    with database() as db:
        recordings = [dict(row) for row in db.execute("SELECT id,title,sha256,duration,has_video,has_audio,status,transcript_source,media_kind,width,height,mime_type,size_bytes FROM recordings ORDER BY id")]
        passages = [dict(row) for row in db.execute("SELECT id,recording_id,start,end,text FROM passages ORDER BY recording_id,start")]
    transcripts = []
    for row in recordings:
        try:
            transcript = read_cached_transcript(index_root() / "transcripts" / f"{row['id']}.json", row['sha256'])
        except OSError:
            continue
        if transcript is not None:
            transcripts.append({"recording_id": row["id"], "cues": transcript["cues"], "engine": transcript["engine"]})
    return {"format": "archive-search-export/1", "recordings": recordings, "passages": passages, "transcripts": transcripts}


class TaskPlanRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    catalogueIds: list[StrictStr] = Field(min_length=1, max_length=512)


class TaskActionRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    operationId: StrictStr = Field(pattern=r'^[0-9a-f]{32}$')
    action: Literal['start','resume','pause','cancel','status']


@router.post('/tasks/plan')
def task_plan(request: TaskPlanRequest):
    from .desktop_task_plans import plan
    return safe_control(lambda: plan(request.catalogueIds))


@router.post('/tasks/action')
def task_action(request: TaskActionRequest):
    from .desktop_task_plans import action
    return safe_control(lambda: action(manager, request.operationId, request.action))


from .polyscriptor_api import router as polyscriptor_router

router.include_router(polyscriptor_router)

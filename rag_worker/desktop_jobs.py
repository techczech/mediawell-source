"""One desktop writer in an owned subprocess; recording transactions are resumable."""
import argparse
from dataclasses import dataclass
import fcntl
import hashlib
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import threading

from .desktop_config import DesktopError, config, private_json, read_json
from .desktop_models import CATALOGUE, require_models
from .embedding_space import PENDING_PREDICATE
from .storage import DATA, DESKTOP, database, initialise, progress

JOB = "desktop-job.json"
TASK_REQUEST = "desktop-task-request.json"
IDLE = {"state": "idle", "phase": "", "completed": 0, "queued": 0}


def required_processing_roles(db):
    from .ingestion import read_cached_transcript
    rows = db.execute(f"SELECT id,sha256 FROM recordings WHERE has_audio=1 AND ({PENDING_PREDICATE})").fetchall()
    for row in rows:
        try:
            cached = read_cached_transcript(DATA / 'transcripts' / (row['id'] + '.json'), row['sha256'])
        except OSError:
            cached = None
        if cached is None:
            return ['embedding', 'transcription']
    return ['embedding']


def _modified(path):
    """When a worker last wrote its state, in UTC, or None when that cannot be read: never a guess."""
    try:
        seconds = path.stat().st_mtime
    except OSError:
        return None
    from datetime import datetime, timezone
    return datetime.fromtimestamp(seconds, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


@dataclass(frozen=True)
class _Launch:
    operation: str
    payload: object
    receipt: dict | None

    def prepare(self, attempt):
        operation, payload = self.operation, self.payload
        args = [sys.executable, "-B", "-m", "rag_worker.desktop_jobs", operation]
        if operation == "download":
            args.extend(["--model", payload])
            return args, DATA / f"desktop-model-{payload}.json", {"status": "downloading", "downloaded_bytes": 0}

        marker = IDLE | {"state": "processing", "phase": "starting",
                         "task_operation_id": None, "task_run_id": None, "task_vault_id": None,
                         "task_name": None, "import_id": None,
                         "import_report": read_json(DATA / JOB, {}).get("import_report", {})}
        if self.receipt:
            ident = self.receipt['operation_id']
            args.extend(['--task-operation', ident])
            marker.update(task_operation_id=ident, task_attempt=attempt)
        if operation == "import":
            plan = payload if isinstance(payload, dict) else {"paths": payload}
            private_json(DATA / "desktop-import-request.json", plan)
            marker.update(state="importing", import_id=plan.get("import_id"), import_report={})
        if operation == "task":
            private_json(DATA / TASK_REQUEST, payload)
            marker.update(task_run_id=payload["run_id"], task_vault_id=payload["place"]["vault_id"],
                          task_name=payload.get("task_name"))
        return args, DATA / JOB, marker


def _interrupted_job(message, owner=None):
    from .desktop_task_plans import pause_attempt
    from .storage import scoped_index
    value = read_json(DATA / JOB, {})
    saved = value.get('task_operation_id'), value.get('task_attempt')
    # On restart only the marker survives. Reap knows the supervisor it launched.
    ident, attempt = owner or saved
    if isinstance(ident, str) and type(attempt) is int and 1 <= attempt <= 3:
        # A vault-scoped request can reap the global desktop worker.
        with scoped_index(None, DATA):
            pause_attempt(ident, attempt)
    if saved == (ident, attempt) and value.get("state") in {"processing", "importing", "pausing"}:
        private_json(DATA / JOB, value | {"state": "paused", "error": message})


class JobManager:
    # With no selected attempt in memory, recovery uses the saved job marker.
    _owner: tuple[str, int] | None = None

    def __init__(self):
        self.process = None
        self.operation = None
        self.model = None
        self.lock = threading.RLock()
        self.closed = False
        DATA.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.file_lock = None

    def require_open(self):
        if self.closed:
            raise DesktopError("This engine controller is closed.")

    def claim(self):
        with self.lock:
            self.require_open()
            if self.file_lock:
                return
            self.file_lock = (DATA / "desktop-controller.lock").open("a")
            try:
                fcntl.flock(self.file_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                self.file_lock.close()
                self.file_lock = None
                raise DesktopError("Another Archive Search engine owns this data folder.") from None
            try:
                self.recover()
            except BaseException:
                failed_lock, self.file_lock = self.file_lock, None
                failed_lock.close()
                raise

    def recover(self):
        from .desktop_import import cleanup_extractions
        from .task_models import sweep_private_copies
        cleanup_extractions()
        sweep_private_copies(DATA, earlier_versions=True)     # this engine holds the lease, so no worker of any engine runs
        _interrupted_job("Work was interrupted. Resume processing or select import sources again.")
        for key in CATALOGUE:
            path = DATA / f"desktop-model-{key}.json"
            value = read_json(path, {})
            if value.get("status") == "downloading":
                private_json(path, {"status": "error", "error": "Download was interrupted. Retry to resume."})

    def job(self):
        self.reap()
        return IDLE | read_json(DATA / JOB, {})

    def reap(self):
        with self.lock:
            if self.process is None or self.process.poll() is None:
                return
            if self.operation == "download":
                path = DATA / f"desktop-model-{self.model}.json"
                value = read_json(path, {})
                if value.get("status") == "downloading":
                    private_json(path, {"status": "error", "error": "Download stopped. Retry to resume."})
            else:
                _interrupted_job("Work stopped safely. Resume processing or reselect import sources.", self._owner)
            if self.process.stdin and not self.process.stdin.closed:
                self.process.stdin.close()
            self.process = None
            self.operation = None
            self._owner = None
            # The supervisor exits only once the whole worker group has stopped, so a killed worker's copies can go.
            from .task_models import sweep_private_copies
            sweep_private_copies(DATA)

    def busy(self):
        self.reap()
        return self.process is not None

    def activity(self):
        """A bounded snapshot of the owned live worker, never a persisted busy flag."""
        with self.lock:
            self.reap()
            if self.process is None:
                return None
            download = self.operation == 'download'
            job = IDLE | read_json(DATA / JOB, {}) if not download else IDLE
            # The name a person gave the work, and when its worker last wrote: the job file, or the download's own file.
            name = CATALOGUE.get(self.model, {}).get('name') if download else job.get('task_name')
            return {'operation': self.operation or 'unknown', 'model': self.model if download else None,
                    'runId': job.get('task_run_id'), 'vaultId': job.get('task_vault_id'),
                    'taskName': name if isinstance(name, str) else None,
                    'updatedAt': _modified(DATA / (f"desktop-model-{self.model}.json" if download else JOB)),
                    'state': job['state'], 'phase': job.get('phase', ''),
                    'completed': job.get('completed', 0), 'queued': job.get('queued', 0)}

    def start(self, operation, payload=None, *, receipt=None):
        with self.lock:
            self.require_open()
            if self.busy():
                raise DesktopError("An archive job or model download is running. Pause or wait, then retry.")
            self.claim()
            if operation == "process":
                from .desktop_config import inference_settings
                from .desktop_inference import test_connection
                from .inference_routes import route_for
                with inference_settings():
                    with database() as db:
                        from .embedding_space import require_compatible
                        require_compatible(db)
                        roles = payload if receipt else required_processing_roles(db)
                    current = config()
                    local = [role for role in roles if route_for(current, role, transfer=True)['provider'] == 'local']
                    require_models(local)
                    result = test_connection(current, roles=roles)
                    if not result['ok']:
                        raise DesktopError(result['detail'])
            if operation == "download" and payload not in CATALOGUE:
                from .recognition_models import lookup
                lookup(payload)
            self.require_open()
            self._launch(_Launch(operation, payload, receipt))

    def _launch(self, request):
        """Hold the controller lock from final validation through supervisor handoff."""
        from .desktop_task_plans import pause_attempt, record_attempt
        attempt = record_attempt(request.receipt) if request.receipt else None
        published = False
        try:
            args, path, marker = request.prepare(attempt)
            private_json(path, marker)
            published = True
            (DATA / "desktop-pause-request").unlink(missing_ok=True)
            child_env = os.environ.copy()
            if request.operation == "download":
                child_env["HF_HUB_OFFLINE"] = "0"
            self.require_open()
            lease_fd = self.file_lock.fileno()
            supervisor = [sys.executable, "-B", "-m", "rag_worker.desktop_supervisor", "--lease-fd", str(lease_fd), "--", *args]
            process = subprocess.Popen(supervisor, env=child_env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, start_new_session=True, pass_fds=(lease_fd,))
        except Exception:
            message = "Worker could not start. Restart the app and retry."
            # Repair the receipt and marker independently, preserving the launch error.
            receipt_error = None
            if attempt is not None:
                try:
                    pause_attempt(request.receipt['operation_id'], attempt)
                except sqlite3.Error as exc:
                    receipt_error = exc
            if published and read_json(path, {}) == marker:
                failure = ({"status": "error"} if request.operation == "download"
                           else marker | {"state": "error", "phase": ""})
                try:
                    private_json(path, failure | {"error": message})
                except OSError:
                    pass  # A subsequent lease holder can repair the stranded marker.
            raise DesktopError(message) from receipt_error
        self.process = process
        self._owner = (marker["task_operation_id"], attempt) if attempt is not None else None
        self.operation = request.operation
        self.model = request.payload if request.operation == "download" else None

    def pause(self):
        with self.lock:
            if self.busy() and self.operation in {"process", "import", "task"}:
                (DATA / "desktop-pause-request").touch(mode=0o600)
                private_json(DATA / JOB, self.job() | {"state": "pausing"})

    def stop(self, model=None):
        with self.lock:
            if self.busy() and (model is None or (self.operation == "download" and model == self.model)):
                # EOF asks the independent lease holder to terminate and verify the complete group.
                self.process.stdin.close()
                try:
                    self.process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    raise DesktopError("The owned worker is still stopping. Wait briefly, then retry.") from None
                self.reap()

    def close(self):
        # Revoke queued admissions before waiting for an in-flight start.
        # The lock still fences shutdown completion against process publication.
        self.closed = True
        with self.lock:
            self.stop()
            if self.file_lock:
                self.file_lock.close()
                self.file_lock = None


def run_processing(cancelled, update, task_operation_id=None):
    from .desktop_config import inference_settings
    with inference_settings():
        return _run_processing(cancelled, update, task_operation_id)


def _run_processing(cancelled, update, task_operation_id=None):
    from .ingestion import index_recording, transcribe
    snapshot = None
    if task_operation_id:
        from .desktop_task_plans import validate, transition
        snapshot = validate(task_operation_id)
    with database() as db:
        if snapshot:
            ids = [s['id'] for s in snapshot['sources']]
            rows = db.execute(f"SELECT * FROM recordings WHERE id IN ({','.join('?' for _ in ids)}) AND ({PENDING_PREDICATE}) ORDER BY id", ids).fetchall()
        else:
            rows = db.execute(f"SELECT * FROM recordings WHERE {PENDING_PREDICATE} ORDER BY id").fetchall()
    retained = {}
    if task_operation_id:
        from .desktop_task_plans import load
        import json
        receipt = load(task_operation_id)
        retained = json.loads(receipt['outcome'])
    completed_ids = []
    failed_ids = retained.get('failedIds', [])
    if task_operation_id:
        from .desktop_task_plans import reconcile
        proof = reconcile(task_operation_id)
        completed_ids = proof['completedIds']
        failed_ids = proof['failedIds']
    failures = 0
    done = 0
    for recording in rows:
        if cancelled():
            break
        try:
            update(state="processing", phase="transcription", completed=done, queued=len(rows))
            from .source_bindings import binding_for, open_bound
            binding = binding_for(recording['id'])
            if binding is not None:
                with open_bound(binding):
                    pass
            source = Path(recording["path"])
            if binding is None and not source.is_file():
                raise DesktopError("Source is missing. Select the recording again in Add recordings.")
            if binding is not None:
                with open_bound(binding) as handle:
                    current_sha = handle.sha256()
            else:
                from .media_sources import source_matches
                current_sha = recording['sha256'] if source_matches(source, recording['sha256'], recording_id=recording['id']) else None
            if current_sha != recording["sha256"]:
                raise DesktopError("Source changed since import. Add the changed recording again before processing.")
            transcript = None if recording["media_kind"] == "image" else transcribe(recording, [], cancelled=cancelled)
            update(state="processing", phase="embeddings", completed=done, queued=len(rows))
            if binding is not None:
                index_recording(recording, transcript, cancelled=cancelled)
            else:
                index_recording(recording, transcript)
            with database() as db:
                incomplete = db.execute(f"SELECT 1 FROM recordings WHERE id=? AND ({PENDING_PREDICATE})", (recording["id"],)).fetchone()
            if incomplete:
                raise DesktopError("Recording could not be fully indexed. Check the source and retry processing.")
        except Exception as exc:
            if cancelled():
                break
            failures += 1
            if recording['id'] not in failed_ids: failed_ids.append(recording['id'])
            message = str(exc) if isinstance(exc, DesktopError) else "Processing failed. Check models, inference settings and source availability, then retry."
            with database() as db:
                db.execute("UPDATE recordings SET status='error',error=? WHERE id=?", (message, recording["id"]))
        else:
            if recording['id'] not in completed_ids: completed_ids.append(recording['id'])
            if recording['id'] in failed_ids: failed_ids.remove(recording['id'])
        done += 1
        if task_operation_id:
            reconcile(task_operation_id, publish_state='running', expected=receipt, failed_ids=failed_ids)
    from .embedding_space import finish_reindex
    with database() as db:
        db.execute('BEGIN IMMEDIATE')
        finish_reindex(db)
    if task_operation_id:
        reconcile(task_operation_id, publish_state='paused' if cancelled() else 'finished', expected=receipt, failed_ids=failed_ids)
    state = "paused" if cancelled() else "error" if failures else "idle"
    update(state=state, phase="", completed=done, queued=len(rows),
           **({"error": "Some recordings failed. Check their status and start processing to retry."} if failures else {}))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=["import", "process", "download", "task"])
    parser.add_argument("--task-operation")
    parser.add_argument("--model")
    args = parser.parse_args()
    if not DESKTOP:
        parser.error("Desktop jobs require SESSION_SEARCH_DESKTOP=1 and isolated data")
    os.umask(0o077)
    initialise()
    if args.operation == "download":
        from . import desktop_models, recognition_models
        if args.model in CATALOGUE:
            desktop_models.download(args.model)
        elif args.model:
            recognition_models.download(args.model)
        else:
            parser.error("Choose a model to download.")
        return
    stop = False

    def signal_stop(*_):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, signal_stop)
    signal.signal(signal.SIGINT, signal_stop)
    cancelled = lambda: stop or (DATA / "desktop-pause-request").exists()

    def update(**fields):
        previous = read_json(DATA / JOB, {})
        if cancelled() and fields.get("state") in {"processing", "importing"}:
            fields["state"] = "pausing"
        retained = ("task_attempt", "task_operation_id", "task_run_id", "task_vault_id", "task_name", "import_id")
        value = IDLE | {key: previous.get(key) for key in retained}
        value = value | {"import_report": previous.get("import_report", {})} | fields
        private_json(DATA / JOB, value)
        progress(**{k: v for k, v in value.items() if k != "import_report"})

    try:
        with (DATA / "ingestion.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if args.operation == "import":
                from .desktop_import import import_sources
                request = DATA / "desktop-import-request.json"
                plan = read_json(request, {"paths": []})
                paths = plan["paths"]
                request.unlink(missing_ok=True)
                import_sources(paths, update, cancelled, expected=plan.get("expected"))
            elif args.operation == "task":
                from .task_runner import run_job
                request = DATA / TASK_REQUEST
                plan = read_json(request, {})
                request.unlink(missing_ok=True)
                run_job(plan, cancelled, update, lambda: stop)
            else:
                from .desktop_config import inference_settings
                with inference_settings():
                    run_processing(cancelled, update, args.task_operation)
    except Exception:
        update(state="paused" if cancelled() else "error", phase="", error="Archive job stopped. Check sources, models and free space, then retry.")


if __name__ == "__main__":
    main()

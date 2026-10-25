"""Labelled stand-in for the archive engine's job ownership, used only by the lease
regressions (desktop/tests/mediawell-engine-lease.test.cjs). Synthetic data only.

engine DATA PROOF MODE: claims the data root's controller lease as JobManager.claim does
(flock on desktop-controller.lock), then starts the real job supervisor
(rag_worker.desktop_supervisor) in a session of its own with that lease inherited through
pass_fds and a stdin pipe, exactly as JobManager.start does. It serves nothing. On SIGTERM
it exits at once without waiting for the supervisor, as an engine killed or crashed in
the middle of a job does; its exit closes the pipe, which starts the supervisor's stop.

worker DATA PROOF MODE: holds the ingestion lease as the real worker does, writes one
engine progress file into the data root and keeps it open, and ignores SIGTERM, so it
lives through the supervisor's 4-second grace until the supervisor SIGKILLs its group.
MODE "idle" records the job as idle first: a worker still finishing after its job file
already says idle.

Process numbers are written only to PROOF, outside the data root.
"""
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

REPO = str(Path(__file__).resolve().parents[3])


def engine(data, proof, mode):
    os.umask(0o077)
    data.mkdir(parents=True, exist_ok=True)
    lease = (data / "desktop-controller.lock").open("a")
    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
    fd = lease.fileno()
    command = [sys.executable, "-m", "rag_worker.desktop_supervisor", "--lease-fd", str(fd), "--",
               sys.executable, __file__, "worker", str(data), str(proof), mode]
    supervisor = subprocess.Popen(command, cwd=REPO, env={"PATH": "/usr/bin:/bin", "PYTHONPATH": REPO},
                                  stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  start_new_session=True, pass_fds=(fd,))
    (proof / "supervisor.pid").write_text(str(supervisor.pid))
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    while True:
        time.sleep(1)


def worker(data, proof, mode):
    os.umask(0o077)
    lock = (data / "ingestion.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    if mode == "idle":
        (data / "desktop-job.json").write_text(json.dumps({"state": "idle", "phase": "", "completed": 3, "queued": 3}))
    progress = (data / "progress-session-index.json").open("a")
    progress.write("{}")
    progress.flush()
    (proof / "worker.pid").write_text(str(os.getpid()))
    while True:
        time.sleep(1)


if __name__ == "__main__":
    role, data, proof, mode = sys.argv[1:5]
    (engine if role == "engine" else worker)(Path(data), Path(proof), mode)

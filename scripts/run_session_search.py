"""Start/stop only this demo's loopback server and resumable indexing worker."""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / ".data"
PROGRAMS = {"app": "rag_worker.api", "index": "rag_worker.ingestion"}


def running(name):
    pidfile = DATA / f"process-session-{name}.json"
    if not pidfile.exists():
        return None
    record = json.loads(pidfile.read_text())
    pid, module = record.get("pid"), record.get("module")
    if type(pid) is not int or pid <= 1 or not isinstance(module, str):
        return None
    # The launch record can refer to the earlier package after a source update.
    package, _, entrypoint = module.partition(".")
    if not package.isidentifier() or entrypoint != PROGRAMS[name].partition(".")[2]:
        return None
    command = [str(ROOT / ".venv/bin/python"), "-m", module]
    if name == "index":
        command.append("build")
    check = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True)
    if check.returncode == 0 and check.stdout.strip() == " ".join(command):
        return pid
    return None


def start(name):
    if running(name):
        print(f"{name} is already running")
        return
    args = [str(ROOT / ".venv/bin/python"), "-m", PROGRAMS[name]]
    if name == "index":
        args.append("build")
    env = {**os.environ, "HF_HUB_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1", "DO_NOT_TRACK": "1", "PYTHONUNBUFFERED": "1"}
    with (DATA / f"log-session-{name}.txt").open("a") as log:
        proc = subprocess.Popen(args, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                start_new_session=True, env=env)
    (DATA / f"process-session-{name}.json").write_text(json.dumps({"pid": proc.pid, "module": PROGRAMS[name]}))
    time.sleep(0.3)
    if proc.poll() is not None:
        raise RuntimeError(f"{name} exited during startup; inspect its private log")
    print(f"Started {name} (process {proc.pid})")


def stop(name):
    pid = running(name)
    if not pid:
        return
    os.kill(pid, signal.SIGINT)
    deadline = time.monotonic() + 10
    while running(name) and time.monotonic() < deadline:
        time.sleep(0.1)
    if running(name):
        raise RuntimeError(f"{name} is still finishing an operation; try again shortly")
    print(f"Stopped {name}")


if __name__ == "__main__":
    os.umask(0o077)
    DATA.mkdir(mode=0o700, exist_ok=True)
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["start", "stop", "restart", "status"])
    parser.add_argument("service", choices=["app", "index", "all"], default="all", nargs="?")
    args = parser.parse_args()
    for name in PROGRAMS if args.service == "all" else [args.service]:
        if args.action == "start":
            start(name)
        elif args.action in ("stop", "restart"):
            stop(name)
            if args.action == "restart":
                start(name)
        else:
            print(f"{name}: {'running' if running(name) else 'stopped'}")
    if args.action == "start":
        print("Open http://127.0.0.1:8765")

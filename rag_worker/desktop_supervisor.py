"""Keep the controller lease until its worker group has stopped, even after parent SIGKILL."""
import argparse
import errno
import os
import select
import signal
import subprocess
import sys
import time


def group_running(pgid):
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError as exc:
        # macOS can return EPERM as a group exits. Check ps before releasing the lease.
        if exc.errno != errno.EPERM:
            raise
    # Orphaned zombies may await the OS reaper, but cannot execute or retain file locks.
    try:
        result = subprocess.run(["/bin/ps", "-A", "-o", "pgid=,stat="],
                                capture_output=True, text=True, timeout=2, check=True)
    except (OSError, subprocess.SubprocessError):
        return True
    return any(int(parts[0]) == pgid and not parts[1].startswith("Z")
               for line in result.stdout.splitlines() if len(parts := line.split()) == 2)


def signal_group(pgid, sig):
    try:
        os.killpg(pgid, sig)
    except ProcessLookupError:
        pass
    except PermissionError as exc:
        # macOS can deny signals to an exiting group. stop_group still checks for survivors.
        if exc.errno != errno.EPERM:
            raise


def stop_group(worker, grace=4):
    """Always inspect/kill the group after waiting for its leader; leader exit is insufficient."""
    pgid = worker.pid
    signal_group(pgid, signal.SIGTERM)
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        worker.poll()
        if not group_running(pgid):
            worker.wait()
            return
        time.sleep(.05)
    # Keep the lease while confirming termination. Never abandon a surviving descendant.
    while True:
        signal_group(pgid, signal.SIGKILL)
        worker.poll()
        if not group_running(pgid):
            worker.wait()
            return
        time.sleep(.05)


def supervise(command, lease_fd, parent_fd=0):
    # pass_fds retains the same flock open-file description, not a separately unlocked open.
    os.set_inheritable(lease_fd, False)
    stopped = False

    def stop(*_):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    worker = None
    try:
        worker = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL, start_new_session=True)
        while not stopped and worker.poll() is None:
            ready, _, _ = select.select([parent_fd], [], [], .1)
            if ready and not os.read(parent_fd, 1024):
                break
    finally:
        if worker is not None:
            stop_group(worker)
        os.close(lease_fd)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lease-fd", type=int, required=True)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command:
        parser.error("Worker command is required")
    supervise(command, args.lease_fd)


if __name__ == "__main__":
    main()

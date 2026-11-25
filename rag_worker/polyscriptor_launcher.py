"""Run an unmodified Polyscriptor checkout for MultiWell's identity helper.

Started only by `polyscriptor_helper`, with Polyscriptor's own Python, inside a
sandbox that denies network traffic. It changes configuration only, through the
server module's own attributes, and edits no file in the checkout:

- files it writes are private to the account (umask 077) and uploads go to a
  folder the helper owns, not `web/uploads` in the checkout;
- only the named engine can be loaded, so no hosted engine is reachable;
- `web/server_config.yaml` cannot auto-load an engine;
- sessions and loaded models do not expire while the helper runs;
- it listens on a Unix socket in the helper's private folder, never on TCP.

Standard library and Polyscriptor's own dependencies only: it must not import rag_worker.
"""
import argparse
import os
from pathlib import Path
import sys
import threading
import time

NEVER = 10 ** 9  # seconds; longer than any helper run


def configure(server, engine, uploads):
    """Set the server module's configuration for one helper. Returns the engines left."""
    server.UPLOAD_DIR = Path(uploads)
    for name in list(server._ENGINE_FACTORY):
        if name != engine:
            del server._ENGINE_FACTORY[name]
    server._load_startup_config = lambda: {}
    server._SLOT_IDLE_TTL_SECONDS = NEVER
    server._SESSION_TTL_SECONDS = NEVER
    return sorted(server._ENGINE_FACTORY)


def watch_parent(parent):
    """Exit when the helper that started this process is gone, so a killed helper leaves no server."""
    def watch():
        while os.getppid() == parent:
            time.sleep(1)
        os._exit(0)
    threading.Thread(target=watch, daemon=True).start()


def main(argv=None):
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--checkout', required=True)
    parser.add_argument('--uds', required=True)
    parser.add_argument('--uploads', required=True)
    parser.add_argument('--engine', required=True)
    parser.add_argument('--parent', type=int, required=True)
    args = parser.parse_args(argv)
    watch_parent(args.parent)
    os.chdir(args.checkout)
    sys.path.insert(0, args.checkout)
    import web.polyscriptor_server as server  # the unmodified entry point
    import uvicorn

    configure(server, args.engine, args.uploads)
    uvicorn.run(server.app, uds=args.uds, log_level='warning', access_log=False)


if __name__ == '__main__':
    main()

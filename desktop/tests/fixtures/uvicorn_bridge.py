"""TEST ONLY. Stands in for `python -m uvicorn rag_worker.api:app --host H --port P`
inside hidden native tests, because the engine test environment has no uvicorn and no
install is authorised. The real engine app (middleware, routes, SQLite, job
subprocesses, lifespan lease) runs unchanged behind the standard-library HTTP server.
Like uvicorn, SIGTERM runs the app's lifespan shutdown before exit."""
import re
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

args = sys.argv[1:]
if args[:1] != ["rag_worker.api:app"] or args[args.index("--host") + 1] != "127.0.0.1":
    raise SystemExit("bridge accepts only the loopback engine app")
port = int(args[args.index("--port") + 1])

from fastapi.testclient import TestClient  # noqa: E402
from rag_worker.api import app  # noqa: E402

client = TestClient(app, base_url=f"http://127.0.0.1:{port}", raise_server_exceptions=False)
client.__enter__()
SKIP = {"content-length", "connection", "transfer-encoding", "keep-alive"}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def forward(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        # Test-only: `bridge_delay=N` (1-9 s) holds this request in flight before the
        # engine sees it, so a test can switch projects under a running request.
        delay = re.search(r"[?&]bridge_delay=([1-9])(?:&|$)", self.path)
        if delay:
            time.sleep(int(delay.group(1)))
        headers = [(k, v) for k, v in self.headers.items() if k.lower() not in SKIP]
        response = client.request(self.command, self.path, content=body, headers=headers, follow_redirects=False)
        payload = response.content
        self.send_response(response.status_code)
        for key, value in response.headers.multi_items():
            if key.lower() not in SKIP:
                self.send_header(key, value)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)
        self.close_connection = True

    do_GET = do_POST = do_PUT = do_DELETE = do_HEAD = forward

    def log_message(self, *_):
        pass


server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
server.daemon_threads = True


def stop(*_):
    threading.Thread(target=server.shutdown, daemon=True).start()


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    server.serve_forever()
finally:
    server.server_close()
    client.__exit__(None, None, None)

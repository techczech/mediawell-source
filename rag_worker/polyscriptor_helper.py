"""Model-identity helper between MultiWell and an unmodified Polyscriptor on this Mac.

Polyscriptor 52524ed1 runs a job with whatever model the caller's session holds
when the job starts, and falls back to another client's model when that session
holds none. Its job records name no model or image. This helper owns the only
session that talks to Polyscriptor, loads one operator-provisioned checkpoint at
start-up, runs jobs one at a time and confirms the loaded slot and the weights on
disk before and after each job. A slot lost at any point fails the job. It speaks
MultiWell's `multiwell-polyscriptor-1` protocol on 127.0.0.1 only.

    python -m rag_worker.polyscriptor_helper --polyscriptor http://127.0.0.1:8767 \
        --port 8768 --checkpoint /models/russian/best_model.pt \
        --model-id crnn-russian --model-name 'Russian (CRNN-CTC)'

Design and remaining gaps:
docs/design/2026-11-22-multiwell-text-recognition/design-polyscriptor-identity-helper.md
"""
import argparse
from dataclasses import dataclass, field
from email import policy as email_policy
from email.parser import BytesParser
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import queue
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from uuid import uuid4

import httpx
from PIL import Image

from .local_vision import listener
from .polyscriptor import MODEL_ID, ORIGIN, PROTOCOL, SERVER_PROCESSES, UPSTREAM_REVISION

ENGINE = 'CRNN-CTC (PyLaia-inspired)'
SEGMENTATION = ('hpp', 'kraken', 'kraken-blla')
SYMBOLS = ('symbols.txt', 'syms.txt')  # PyLaiaInference looks beside the checkpoint in this order
SERVER_APP = 'web.polyscriptor_server:app'
MIME = {'PNG': ('image/png', 'page.png'), 'JPEG': ('image/jpeg', 'page.jpg')}
MAX_UPLOAD = 21 * 1024 * 1024
MAX_JSON = 64 * 1024
MAX_REPLY = 4 * 1024 * 1024
MAX_RECORDS = 64
CALL_SECONDS = 10
LOAD_SECONDS = 900
JOB_SECONDS = 110            # below MultiWell's own 120 s job deadline
POLL_SECONDS = 0.2
KEEPALIVE_SECONDS = 600      # Polyscriptor expires a session after 2 h without a request

NOT_PROVISIONED = 'The helper has no verified model. Restart it to load the checkpoint again.'


class Refused(Exception):
    """A plain reason the helper will not start, or will not return a reading."""


def _run(command):
    return subprocess.run(command, capture_output=True, text=True, timeout=5, check=True).stdout


def _file_sha256(path):
    digest = sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def checkpoint_files(checkpoint):
    """The checkpoint and the symbol table PyLaia will read beside it, as regular files."""
    path = Path(checkpoint)
    if not path.is_absolute() or os.path.realpath(path) != str(path):
        raise Refused('Give the checkpoint as an absolute path with no symbolic links in it.')
    symbols = next((path.parent / name for name in SYMBOLS if os.path.lexists(path.parent / name)), None)
    if symbols is None:
        raise Refused(f'No {SYMBOLS[0]} beside the checkpoint. Polyscriptor would read another symbol table.')
    for item in (path, symbols):
        if item.is_symlink() or not item.is_file():
            raise Refused(f'{item.name} must be a regular file, not a link.')
    return path, symbols


def weights_version(files):
    """One SHA-256 over the checkpoint and its symbol table, both read now."""
    digest = sha256()
    for item in files:
        digest.update(f'{item.name}\0{_file_sha256(item)}\n'.encode())
    return 'sha256:' + digest.hexdigest()


def server_process(host, port):
    pid = listener(port, SERVER_PROCESSES, host=host)
    if pid:
        return pid
    if listener(port, SERVER_PROCESSES, host=host, wildcard=True):
        raise Refused('Polyscriptor is not bound to loopback only. Start it with --host 127.0.0.1.')
    raise Refused(f'No Polyscriptor server is listening on {host} port {port}.')


def server_revision(pid):
    """The Git revision of the checkout the listening Polyscriptor process runs from."""
    try:
        if SERVER_APP not in _run(['/bin/ps', '-ww', '-o', 'command=', '-p', pid]).split():
            raise Refused('The process on that port is not Polyscriptor\'s web server.')
        names = [line[1:] for line in _run(['/usr/sbin/lsof', '-a', '-p', pid, '-d', 'cwd', '-Fn']).splitlines()
                 if line.startswith('n')]
        if len(names) != 1 or not (Path(names[0]) / 'web' / 'polyscriptor_server.py').is_file():
            raise Refused('Could not find the Polyscriptor checkout the server runs from.')
        root = names[0]
        revision = _run(['git', '-C', root, 'rev-parse', 'HEAD']).strip()
        if _run(['git', '-C', root, 'status', '--porcelain', '--untracked-files=no']).strip():
            raise Refused('The Polyscriptor checkout has changes to tracked files. Use an unmodified revision.')
        return revision
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise Refused('Could not read the Polyscriptor revision.') from None


@dataclass(frozen=True)
class Slot:
    """What must hold before and after every job."""
    pid: str
    session: str
    pool_key: str
    config: dict = field(hash=False)
    version: str = ''


class Upstream:
    """The one Polyscriptor session. Every call happens under `lock`."""

    def __init__(self, origin, checkpoint, segmentation, allow_revision=None, *, transport=None, inspect=True):
        if not ORIGIN.fullmatch(origin):
            raise Refused('Give Polyscriptor as a numeric loopback origin, such as http://127.0.0.1:8767.')
        host, port = origin.removeprefix('http://').rsplit(':', 1)
        self.host, self.port = host.strip('[]'), int(port)
        self.source = checkpoint_files(checkpoint)
        self.files = None
        self.private = None
        self.segmentation = segmentation
        self.allow_revision = allow_revision
        self.inspect = inspect  # tests without a real server skip the process checks
        self.lock = threading.RLock()
        self.client = httpx.Client(base_url=origin, trust_env=False, follow_redirects=False, timeout=CALL_SECONDS,
                                   headers={'Accept-Encoding': 'identity'}, transport=transport)
        self.expected = None
        self.revision = None
        self.lost = NOT_PROVISIONED

    def _pid(self):
        return server_process(self.host, self.port) if self.inspect else 'test'

    def _call(self, method, route, *, seconds=CALL_SECONDS, **kwargs):
        try:
            response = self.client.request(method, route, timeout=seconds, **kwargs)
        except httpx.HTTPError:
            raise Refused('Polyscriptor stopped responding.') from None
        if (300 <= response.status_code < 400 or 'location' in response.headers
                or len(response.content) > MAX_REPLY):
            raise Refused('Polyscriptor sent an unexpected reply.')
        try:
            return response.status_code, response.json()
        except ValueError:
            return response.status_code, None

    def _session(self):
        cookies = list(self.client.cookies.jar)
        if len(cookies) != 1 or not cookies[0].value:
            raise Refused('The helper lost its Polyscriptor session.')
        return cookies[0].value

    def provision(self):
        """Setup, once: load the checkpoint into this session's slot and record what holds."""
        with self.lock:
            pid = self._pid()
            self.revision = server_revision(pid) if self.inspect else UPSTREAM_REVISION
            if self.revision not in {UPSTREAM_REVISION, self.allow_revision}:
                raise Refused(f'Polyscriptor runs revision {self.revision}; the helper is tested with '
                              f'{UPSTREAM_REVISION}. Name the revision with --allow-revision to use it.')
            # Load from a private copy at a path no other client knows, so this session's slot
            # can only be one this helper loaded, and the operator's folder can change freely.
            version = weights_version(self.source)
            self.private = Path(os.path.realpath(tempfile.mkdtemp(prefix='multiwell-polyscriptor-')))
            for item in self.source:
                shutil.copyfile(item, self.private / item.name)
            self.files = checkpoint_files(self.private / self.source[0].name)
            if weights_version(self.files) != version:
                raise Refused('The checkpoint changed while the helper copied it.')
            checkpoint = str(self.files[0])
            status, loaded = self._call('POST', '/api/engine/load', seconds=LOAD_SECONDS, json={
                'engine_name': ENGINE, 'config': {'model_path': '__custom__', 'custom_model_path': checkpoint}})
            pool_key = f'{ENGINE}::{checkpoint}'
            if status != 200 or not isinstance(loaded, dict) or loaded.get('success') is not True \
                    or loaded.get('pool_key') != pool_key:
                raise Refused('Polyscriptor did not load the checkpoint.')
            if loaded.get('reused') is not False:
                raise Refused('Polyscriptor already had the helper\'s private checkpoint loaded.')
            if weights_version(self.files) != version:
                raise Refused('The checkpoint changed while Polyscriptor loaded it.')
            self.expected = Slot(pid, self._session(), pool_key, {'model_path': checkpoint}, version)
            self.lost = None
            self.verify()
            return self.expected

    def close(self):
        """Release this session's slot and delete the private copy."""
        with self.lock:
            self.lost = self.lost or NOT_PROVISIONED
            if self.expected is not None:
                try:
                    self._call('POST', '/api/engine/unload', seconds=5)
                except Refused:
                    pass
            if self.private is not None:
                shutil.rmtree(self.private, ignore_errors=True)
            self.client.close()

    def verify(self):
        """Confirm the session still holds the provisioned slot and the weights are unchanged."""
        with self.lock:
            if self.lost:
                raise Refused(self.lost)
            try:
                if self._pid() != self.expected.pid:
                    raise Refused('Polyscriptor restarted.')
                status, state = self._call('GET', '/api/engine/status')
                if status != 200 or not isinstance(state, dict):
                    raise Refused('Polyscriptor did not report its loaded model.')
                if self._session() != self.expected.session:
                    raise Refused('The helper lost its Polyscriptor session.')
                if (state.get('loaded') is not True or state.get('engine_name') != ENGINE
                        or state.get('pool_key') != self.expected.pool_key or state.get('config') != self.expected.config):
                    raise Refused('Polyscriptor no longer holds the provisioned model for this session.')
                if weights_version(self.files) != self.expected.version:
                    raise Refused('The checkpoint on disk changed after it was loaded.')
            except (Refused, OSError) as error:
                self.lost = (str(error) if isinstance(error, Refused) else 'The checkpoint can no longer be read.') \
                    + ' ' + NOT_PROVISIONED
                print(f'polyscriptor-helper: {self.lost}', file=sys.stderr, flush=True)
                raise Refused(self.lost) from None
            return self.expected

    def upload(self, raster, mime, name):
        with self.lock:
            self.verify()
            status, answer = self._call('POST', '/api/image/upload', files={'file': (name, raster, mime)})
            if status != 200 or not isinstance(answer, dict) or not isinstance(answer.get('image_id'), str):
                raise Refused('Polyscriptor did not accept the page.')
            return answer['image_id'], (answer.get('width'), answer.get('height'))

    def read(self, job):
        """Run one job between two slot checks. Returns (lines, segmentation)."""
        with self.lock:
            self.verify()
            status, queued = self._call('POST', '/api/v1/jobs', json={
                'image_id': job.image.upstream_id, 'seg_method': self.segmentation, 'engine_config_overrides': {}})
            if status != 202 or not isinstance(queued, dict) or not isinstance(queued.get('job_id'), str):
                raise Refused('Polyscriptor refused the job.')
            path = '/api/v1/jobs/' + queued['job_id']
            deadline = time.monotonic() + JOB_SECONDS
            while True:
                if job.cancel.is_set() or time.monotonic() > deadline:
                    try:
                        self._call('DELETE', path, seconds=2)
                    except Refused:
                        pass
                    raise Refused('cancelled' if job.cancel.is_set() else 'The Polyscriptor job timed out.')
                status, answer = self._call('GET', path)
                if status != 200 or not isinstance(answer, dict):
                    raise Refused('Polyscriptor lost the job.')
                if answer.get('status') not in ('queued', 'running'):
                    break
                time.sleep(POLL_SECONDS)
            segmentation, lines = answer.get('segmentation'), answer.get('lines')
            if (answer.get('status') != 'done' or answer.get('engine') != ENGINE or not isinstance(lines, list)
                    or not isinstance(segmentation, dict) or segmentation.get('source') != self.segmentation):
                raise Refused('Polyscriptor did not complete the reading as requested.')
            self.verify()  # any loss between the two checks fails here, so no reading leaves under another model
            return lines, segmentation


@dataclass
class Picture:
    id: str
    upstream_id: str
    sha256: str
    width: int
    height: int


@dataclass
class Job:
    id: str
    image: Picture
    status: str = 'queued'
    lines: list = None
    segmentation: dict = None
    cancel: threading.Event = field(default_factory=threading.Event)


class Helper:
    """MultiWell's side: discovery, upload, job submit, poll and cancel."""

    def __init__(self, upstream, model_id, model_name, material=(), scripts=()):
        if not MODEL_ID.fullmatch(model_id):
            raise Refused('Use letters, digits and . _ - : + / for the model id.')
        self.upstream, self.model_id, self.model_name = upstream, model_id, model_name
        self.material, self.scripts = list(material), list(scripts)
        self.pictures, self.jobs = {}, {}
        self.queue = queue.Queue()
        threading.Thread(target=self._work, daemon=True).start()
        threading.Thread(target=self._keep_alive, daemon=True).start()

    def _work(self):
        for job in iter(self.queue.get, None):
            if job.status == 'cancelled':
                continue
            job.status = 'running'
            try:
                job.lines, job.segmentation = self.upstream.read(job)
                job.status = 'done'
            except Refused as error:
                job.status = 'cancelled' if str(error) == 'cancelled' else 'error'
            except Exception:  # noqa: BLE001 - never return a reading after an unexpected fault
                job.status = 'error'
            self.pictures.pop(job.image.id, None)

    def _keep_alive(self):
        while not self.upstream.lost:
            time.sleep(KEEPALIVE_SECONDS)
            # A job's own checks keep the session alive while it runs.
            if self.upstream.lock.acquire(timeout=1):
                try:
                    self.upstream.verify()
                except Refused:
                    pass
                finally:
                    self.upstream.lock.release()

    def ready(self):
        if self.upstream.lock.acquire(timeout=0.5):
            try:
                self.upstream.verify()
            except Refused:
                pass
            finally:
                self.upstream.lock.release()
        return self.upstream.lost is None

    def inventory(self):
        expected = self.upstream.expected
        return {
            'protocol': PROTOCOL, 'revision': self.upstream.revision, 'tested_revision': UPSTREAM_REVISION,
            'models': [{
                'engine': ENGINE, 'id': self.model_id, 'version': expected.version if expected else '',
                'name': self.model_name, 'ready': self.ready(), 'execution': 'local', 'accepts': ['page_image'],
                'formats': ['structured'], 'material': self.material, 'scripts': self.scripts,
                'segmentation': self.upstream.segmentation,
            }] if expected else [],
        }

    def upload(self, raster, declared):
        try:
            with Image.open(BytesIO(raster)) as picture:
                kind, size = picture.format, picture.size
        except (OSError, ValueError, Image.DecompressionBombError):
            return 400, {'error': 'Not a PNG or JPEG picture.'}
        if kind not in MIME or MIME[kind][0] != declared:
            return 400, {'error': 'Not a PNG or JPEG picture.'}
        try:
            upstream_id, reported = self.upstream.upload(raster, *MIME[kind])
        except Refused:
            return 503, {'error': 'Polyscriptor did not accept the page.'}
        if reported != size:
            return 502, {'error': 'Polyscriptor reported other picture dimensions.'}
        picture = Picture(str(uuid4()), upstream_id, sha256(raster).hexdigest(), *size)
        self._keep(self.pictures, picture.id, picture)
        return 200, {'image_id': picture.id, 'width': picture.width, 'height': picture.height,
                     'image_sha256': picture.sha256}

    def submit(self, body):
        expected = self.upstream.expected
        if not isinstance(body, dict) or self.upstream.lost or expected is None:
            return 409, {'error': 'The model is not ready.'}
        picture = self.pictures.get(body.get('image_id'))
        if picture is None:
            return 404, {'error': 'Upload the page first.'}
        # The request may only name the one model this helper serves. Identity in the
        # result comes from the verified slot, never from these fields.
        if (body.get('model_id'), body.get('model_version')) != (self.model_id, expected.version):
            return 409, {'error': 'This helper serves another model.'}
        if any(job.image is picture for job in self.jobs.values()):
            return 409, {'error': 'Upload the page again for another job.'}
        job = Job(str(uuid4()), picture)
        self._keep(self.jobs, job.id, job)
        self.queue.put(job)
        return 202, {'job_id': job.id, 'status': 'queued'}

    def poll(self, job_id):
        job = self.jobs.get(job_id)
        if job is None:
            return 404, {'error': 'No such job.'}
        expected = self.upstream.expected
        answer = {'job_id': job.id, 'image_id': job.image.id, 'image_sha256': job.image.sha256,
                  'model_id': self.model_id, 'model_version': expected.version, 'engine': ENGINE,
                  'status': job.status, 'error': None if job.status != 'error' else 'The reading failed.'}
        if job.status == 'done':
            answer |= {'lines': job.lines, 'segmentation': job.segmentation}
        return 200, answer

    def cancel(self, job_id):
        job = self.jobs.get(job_id)
        if job is None:
            return 404, {'error': 'No such job.'}
        if job.status in ('queued', 'running'):
            job.cancel.set()
            if job.status == 'queued':
                job.status = 'cancelled'
        return 200, {'job_id': job.id, 'status': 'cancelling' if job.status == 'running' else job.status}

    @staticmethod
    def _keep(records, key, value):
        records[key] = value
        while len(records) > MAX_RECORDS:
            records.pop(next(iter(records)))


def handler(helper, port):
    host = f'127.0.0.1:{port}'

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # no page names, paths or text in logs

        def reply(self, status, value):
            raw = json.dumps(value).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(raw)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(raw)

        def allowed(self):
            # Only a local program, never a web page: refuse other hosts (DNS rebinding) and browser origins.
            if self.headers.get('Host') != host or 'Origin' in self.headers:
                self.reply(403, {'error': 'Refused.'})
                return False
            return True

        def body(self, limit):
            try:
                size = int(self.headers.get('Content-Length', ''))
            except ValueError:
                size = -1
            if not 0 <= size <= limit:
                self.close_connection = True
                self.reply(413, {'error': 'Too large.'})
                return None
            return self.rfile.read(size)

        def do_GET(self):
            if not self.allowed():
                return
            if self.path == '/api/engines':
                self.reply(200, helper.inventory())
            elif self.path.startswith('/api/v1/jobs/'):
                self.reply(*helper.poll(self.path.removeprefix('/api/v1/jobs/')))
            else:
                self.reply(404, {'error': 'Not found.'})

        def do_POST(self):
            if not self.allowed():
                return
            if self.path == '/api/image/upload':
                data = self.body(MAX_UPLOAD)
                if data is None:
                    return
                content_type = self.headers.get('Content-Type', '')
                parts = BytesParser(policy=email_policy.default).parsebytes(
                    f'Content-Type: {content_type}\r\n\r\n'.encode() + data)
                files = [part for part in parts.iter_parts()
                         if part.get_param('name', header='content-disposition') == 'file'] \
                    if parts.is_multipart() else []
                if len(files) != 1:
                    self.reply(400, {'error': 'Send one page as the file field.'})
                    return
                self.reply(*helper.upload(files[0].get_payload(decode=True) or b'', files[0].get_content_type()))
            elif self.path == '/api/v1/jobs':
                data = self.body(MAX_JSON)
                if data is None:
                    return
                try:
                    body = json.loads(data)
                except ValueError:
                    body = None
                self.reply(*helper.submit(body))
            else:
                self.reply(404, {'error': 'Not found.'})

        def do_DELETE(self):
            if not self.allowed():
                return
            if self.path.startswith('/api/v1/jobs/'):
                self.reply(*helper.cancel(self.path.removeprefix('/api/v1/jobs/')))
            else:
                self.reply(404, {'error': 'Not found.'})

    return Handler


def serve(helper, port):
    """Bind 127.0.0.1 only. There is no option to listen elsewhere."""
    server = ThreadingHTTPServer(('127.0.0.1', port), BaseHTTPRequestHandler)
    server.RequestHandlerClass = handler(helper, server.server_port)
    server.daemon_threads = True
    return server


def main(argv=None):
    parser = argparse.ArgumentParser(prog='python -m rag_worker.polyscriptor_helper', description=__doc__.split('\n\n')[0])
    parser.add_argument('--polyscriptor', required=True, help='Polyscriptor origin on loopback, e.g. http://127.0.0.1:8767')
    parser.add_argument('--port', type=int, default=8766, help='port for MultiWell to connect to on 127.0.0.1')
    parser.add_argument('--checkpoint', required=True, help='absolute path to a CRNN-CTC best_model.pt with symbols.txt beside it')
    parser.add_argument('--model-id', required=True)
    parser.add_argument('--model-name', required=True)
    parser.add_argument('--segmentation', choices=SEGMENTATION, default='hpp')
    parser.add_argument('--material', action='append', choices=('print', 'handwriting'), default=[])
    parser.add_argument('--script', action='append', default=[])
    parser.add_argument('--allow-revision', help='run against this untested Polyscriptor revision')
    args = parser.parse_args(argv)
    try:
        upstream = Upstream(args.polyscriptor, args.checkpoint, args.segmentation, args.allow_revision)
        if not 0 < args.port < 65536 or args.port == upstream.port:
            raise Refused('Choose a free port for the helper, different from Polyscriptor\'s.')
        expected = upstream.provision()
        helper = Helper(upstream, args.model_id, args.model_name, args.material, args.script)
        server = serve(helper, args.port)
    except (Refused, OSError) as error:
        print(f'polyscriptor-helper: {error}', file=sys.stderr)
        if 'upstream' in locals():
            upstream.close()
        return 2
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    print(f'polyscriptor-helper: serving {args.model_id} ({expected.version}) from Polyscriptor {upstream.revision} '
          f'on http://127.0.0.1:{args.port}', file=sys.stderr, flush=True)
    try:
        server.serve_forever()
    except (KeyboardInterrupt, SystemExit):
        pass
    finally:
        server.server_close()
        upstream.close()
    return 0


if __name__ == '__main__':
    sys.exit(main())

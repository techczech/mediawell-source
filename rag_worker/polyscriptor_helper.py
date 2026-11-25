"""Model-identity helper between MultiWell and an unmodified Polyscriptor on this Mac.

Polyscriptor 52524ed1 runs a job with whatever model the caller's session holds
when its worker starts, falls back to another client's model when that session
holds none, and names no model or image in its job records. So this helper runs
Polyscriptor itself, as its own child process from a verified checkout:

- inside a macOS sandbox that denies all IP traffic out, loopback included,
  with only the CRNN-CTC engine loadable and no download possible;
- listening only on a Unix socket in a folder private to the account, so no
  other client can load a model, become the fallback or use the helper's session;
- with private files (umask 077) and uploads in the helper's private folder,
  each removed after its job, and the child restarted after a bounded number
  of pages because its in-memory page cache cannot be cleared;
- with idle unloading switched off.

It loads one operator-provisioned checkpoint as setup, runs jobs one at a time,
confirms the slot and the weights before and after each job, refuses a reading
in which any line carries PyLaia's failure signature, and speaks MultiWell's
`multiwell-polyscriptor-1` protocol on 127.0.0.1 only.

    python -m rag_worker.polyscriptor_helper \
        --polyscriptor-checkout ~/polyscriptor --polyscriptor-python ~/polyscriptor/.venv/bin/python \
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
import math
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

from .polyscriptor import MODEL_ID, PROTOCOL, UPSTREAM_REVISION

ENGINE = 'CRNN-CTC (PyLaia-inspired)'
SEGMENTATION = ('hpp', 'kraken', 'kraken-blla')
SYMBOLS = ('symbols.txt', 'syms.txt')  # PyLaiaInference looks beside the checkpoint in this order
LAUNCHER = Path(__file__).with_name('polyscriptor_launcher.py')
MIME = {'PNG': ('image/png', 'page.png'), 'JPEG': ('image/jpeg', 'page.jpg')}
MAX_UPLOAD = 21 * 1024 * 1024
MAX_JSON = 64 * 1024
MAX_REPLY = 4 * 1024 * 1024
MAX_RECORDS = 64
MAX_SOCKET_PATH = 100        # macOS limits a Unix socket path to 104 bytes
CALL_SECONDS = 10
LOAD_SECONDS = 900
START_SECONDS = 300          # importing torch and Polyscriptor takes about 20 s here
JOB_SECONDS = 110            # below MultiWell's own 120 s job deadline
POLL_SECONDS = 0.2
PAGES_PER_CHILD = 50         # restart bound: decoded pages Polyscriptor may still hold in memory
DECODED_BUDGET = 1 << 30     # and their decoded size (width x height x 3 bytes), 1 GiB, whichever comes first
PICTURE_SECONDS = 120        # an upload not submitted within this time is abandoned and expires

# All IP traffic out is denied, loopback included: a loopback port can be a tunnel.
# Name lookups are denied too. Unix sockets (the helper's own) and local IPC remain.
SANDBOX = '''(version 1)
(allow default)
(deny network-outbound (remote ip))
(deny network-bind (local ip))
(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))
'''

NOT_PROVISIONED = 'The helper has no verified model. Restart it to load the checkpoint again.'
FAILED_LINE = 'Polyscriptor could not read every line of this page.'
NO_LINES = 'Polyscriptor found no lines on this page.'


class Refused(Exception):
    """A plain reason the helper will not start, or will not return a reading."""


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


def failed_lines(lines):
    """Lines PyLaia may have failed to read.

    At 52524ed1 a failed line comes back with confidence 0.0: an inference
    exception becomes ("", 0.0) in inference_pylaia_native.PyLaiaInference.transcribe,
    and the engine wrapper returns "[Error: …]" or "[Model not loaded]" with 0.0
    (engines/pylaia_engine.transcribe_line). A successful decode with at least one
    character averages the softmax probability of each emitted symbol, which is
    above zero. A successful decode with no characters is also ("", 0.0), so a
    blank line cannot be told from a failed one: both are refused.
    """
    bad = []
    for line in lines:
        score = line.get('confidence') if isinstance(line, dict) else None
        if type(score) not in (int, float) or not math.isfinite(score) or score <= 0:
            bad.append(line)
    return bad


def checkout_revision(checkout):
    """The Git revision of an unmodified Polyscriptor checkout."""
    root = Path(checkout)
    if not root.is_absolute() or os.path.realpath(root) != str(root) \
            or not (root / 'web' / 'polyscriptor_server.py').is_file():
        raise Refused('Give the Polyscriptor checkout as an absolute path to its folder, with no symbolic links.')

    def git(*args):
        return subprocess.run(['git', '-C', str(root), *args], capture_output=True, text=True, timeout=10,
                              check=True).stdout
    try:
        revision = git('rev-parse', 'HEAD').strip()
        changed = git('status', '--porcelain', '--untracked-files=no').strip()
        # An untracked module in the checkout could shadow an import of the server.
        planted = git('ls-files', '--others', '--exclude-standard', '--', '*.py').strip()
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise Refused('Could not read the Polyscriptor revision.') from None
    if changed or planted:
        raise Refused('The Polyscriptor checkout has local changes or extra Python files. Use an unmodified revision.')
    return revision


def sandboxed(home, command):
    """A command as the child runs it: no network, a clean environment, no downloads."""
    env = {'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': home, 'TMPDIR': home, 'LANG': 'en_GB.UTF-8',
           'HF_HOME': home, 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1', 'PYTHONDONTWRITEBYTECODE': '1'}
    return ['/usr/bin/sandbox-exec', '-p', SANDBOX, *command], env


def _private_write(path, text):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, 'w') as stream:
        stream.write(text)


def _alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def clear_stale(state):
    """Remove run folders left by a helper that was killed.

    Signals nothing: a recorded PID may since belong to an unrelated process. The
    launcher exits by itself within about a second of losing its parent helper.
    """
    removed = []
    for folder in Path(state).glob('run-*'):
        try:
            helper_pid = int(json.loads((folder / 'owner.json').read_text())['helper'])
        except (OSError, ValueError, KeyError, TypeError):
            continue
        if folder.is_symlink() or folder.stat().st_uid != os.getuid() or _alive(helper_pid):
            continue
        shutil.rmtree(folder, ignore_errors=True)
        removed.append(folder.name)
    return removed


@dataclass(frozen=True)
class Slot:
    """What must hold before and after every job."""
    session: str
    pool_key: str
    config: dict = field(hash=False)
    version: str = ''


class Upstream:
    """The helper's own Polyscriptor child and its one session. Every call happens under `lock`."""

    def __init__(self, checkout, python, checkpoint, segmentation, state, allow_revision=None, *,
                 transport=None, pages_per_child=PAGES_PER_CHILD, revision_of=None):
        self.checkout, self.python = checkout, python
        self.source = checkpoint_files(checkpoint)
        self.segmentation = segmentation
        self.allow_revision = allow_revision
        self.transport = transport          # tests replay Polyscriptor without a child
        self.pages_per_child = pages_per_child
        self.state = Path(os.path.realpath(state))
        self.lock = threading.RLock()
        self.client = self.child = self.run = self.files = None
        self.expected = self.revision = None
        self.admitted = self.decoded = 0  # pages, and their decoded bytes, handed to the current child
        # Tests replay Polyscriptor without a checkout and supply the revision they want reported.
        self.revision_of = revision_of or (checkout_revision if transport is None else (lambda _: UPSTREAM_REVISION))
        self.lost = NOT_PROVISIONED

    # --- the child process -------------------------------------------------

    def _run_folder(self):
        self.state.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.state.stat().st_uid != os.getuid() or self.state.stat().st_mode & 0o077:
            raise Refused('The helper\'s state folder must belong to this account and be private.')
        clear_stale(self.state)
        self.run = Path(tempfile.mkdtemp(prefix=f'run-{os.getpid()}-', dir=self.state))
        (self.run / 'model').mkdir(mode=0o700)
        (self.run / 'uploads').mkdir(mode=0o700)
        (self.run / 'home').mkdir(mode=0o700)
        self._owner()
        if self.transport is None and len(str(self.socket)) > MAX_SOCKET_PATH:
            raise Refused('The state folder path is too long for a Unix socket. Use a shorter --state-dir.')

    def _owner(self):
        child = self.child.pid if self.child is not None else None
        _private_write(self.run / 'owner.json', json.dumps({'helper': os.getpid(), 'child': child}))

    @property
    def socket(self):
        return self.run / 's'

    @property
    def uploads(self):
        return self.run / 'uploads'

    def _launch(self):
        command, env = sandboxed(str(self.run / 'home'), [self.python, '-I', str(LAUNCHER), '--checkout', self.checkout,
                                       '--uds', str(self.socket), '--uploads', str(self.uploads),
                                       '--engine', ENGINE, '--parent', str(os.getpid())])
        log = os.fdopen(os.open(self.run / 'child.log', os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), 'ab')
        try:
            self.child = subprocess.Popen(command, cwd=self.checkout, env=env, stdin=subprocess.DEVNULL, stdout=log,
                                          stderr=subprocess.STDOUT, start_new_session=True, umask=0o077)
        finally:
            log.close()
        self._owner()
        self.client = httpx.Client(transport=httpx.HTTPTransport(uds=str(self.socket)), base_url='http://127.0.0.1',
                                   trust_env=False, follow_redirects=False, timeout=CALL_SECONDS,
                                   headers={'Accept-Encoding': 'identity'})
        deadline = time.monotonic() + START_SECONDS
        while time.monotonic() < deadline:
            if self.child.poll() is not None:
                raise Refused('Polyscriptor stopped while starting. See child.log in the helper\'s run folder.')
            if self.socket.exists():
                try:
                    if self.client.get('/api/engines').status_code == 200:
                        return
                except httpx.HTTPError:
                    pass
            time.sleep(0.5)
        raise Refused('Polyscriptor did not start in time.')

    def _stop_child(self):
        """Stop the child. Never raises; False if it may still be running."""
        if self.transport is None and self.client is not None:
            self.client.close()
            self.client = None
        child, self.child = self.child, None
        if child is None or child.poll() is not None:
            return True
        # Our own unreaped child: its PID cannot have been reused, so signalling its group is safe.
        for sent in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(child.pid, sent)
            except OSError:
                pass
            try:
                child.wait(10)
                return True
            except subprocess.TimeoutExpired:
                continue
        return False

    def _clear_uploads(self, names=None):
        for item in list(self.uploads.iterdir()) if self.uploads.exists() else []:
            if names is None or item.name in names:
                item.unlink(missing_ok=True)

    # --- the session ---------------------------------------------------------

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

    def _load(self):
        checkpoint = str(self.files[0])
        status, loaded = self._call('POST', '/api/engine/load', seconds=LOAD_SECONDS, json={
            'engine_name': ENGINE, 'config': {'model_path': '__custom__', 'custom_model_path': checkpoint}})
        pool_key = f'{ENGINE}::{checkpoint}'
        if status != 200 or not isinstance(loaded, dict) or loaded.get('success') is not True \
                or loaded.get('pool_key') != pool_key or loaded.get('reused') is not False:
            raise Refused('Polyscriptor did not load the checkpoint.')
        version = weights_version(self.files)
        if self.expected is not None and version != self.expected.version:
            raise Refused('The checkpoint changed between loads.')
        self.expected = Slot(self._session(), pool_key, {'model_path': checkpoint}, version)
        self.lost = None
        self.verify()

    def _check_checkout(self):
        """Before and after every child launch: an unmodified checkout at the revision first checked."""
        revision = self.revision_of(self.checkout)
        if self.revision is None:
            if revision not in {UPSTREAM_REVISION, self.allow_revision}:
                raise Refused(f'The Polyscriptor checkout is at revision {revision}; the helper is tested '
                              f'with {UPSTREAM_REVISION}. Name the revision with --allow-revision to use it.')
            self.revision = revision
        elif revision != self.revision:
            raise Refused('The Polyscriptor checkout changed since the helper started.')

    def provision(self):
        """Setup, once: start Polyscriptor, load a private copy of the checkpoint, record what holds."""
        with self.lock:
            self._check_checkout()
            self._run_folder()
            version = weights_version(self.source)
            for item in self.source:
                shutil.copyfile(item, self.run / 'model' / item.name)
            self.files = checkpoint_files(self.run / 'model' / self.source[0].name)
            if weights_version(self.files) != version:
                raise Refused('The checkpoint changed while the helper copied it.')
            if self.transport is None:
                self._launch()
            else:
                self.client = httpx.Client(transport=self.transport, base_url='http://127.0.0.1', trust_env=False,
                                           follow_redirects=False, timeout=CALL_SECONDS)
            self._check_checkout()
            self._load()
            return self.expected

    def full(self, extra=0):
        """Would one more page of `extra` decoded bytes exceed this child's bound?"""
        return self.admitted >= self.pages_per_child or self.decoded + extra > DECODED_BUDGET

    def restart(self):
        """Setup between jobs: a fresh child, so no decoded page outlives the bound. False if it failed."""
        with self.lock:
            if self.lost:
                return False
            try:
                if not self._stop_child():
                    raise Refused('The old Polyscriptor process did not stop.')
                self._clear_uploads()
                self._check_checkout()          # a changed checkout runs nothing
                if self.transport is None:
                    self._launch()
                self._check_checkout()
                self.admitted = self.decoded = 0
                self._load()                    # same private copy; its hash must match
                return True
            except Exception as error:  # noqa: BLE001 - any failure latches; the worker must survive
                self._latch(error)
                return False

    def close(self):
        """Stop Polyscriptor and delete everything the helper wrote."""
        with self.lock:
            self.lost = self.lost or NOT_PROVISIONED
            if self.transport is None:
                self._stop_child()
            elif self.client is not None:
                self.client.close()
            if self.run is not None:
                shutil.rmtree(self.run, ignore_errors=True)

    def _latch(self, error):
        reason = str(error) if isinstance(error, Refused) else 'The checkpoint can no longer be read.'
        self.lost = f'{reason} {NOT_PROVISIONED}'
        print(f'polyscriptor-helper: {self.lost}', file=sys.stderr, flush=True)
        return Refused(self.lost)

    def verify(self):
        """Confirm the child, the session, the slot and the weights are as loaded."""
        with self.lock:
            if self.lost:
                raise Refused(self.lost)
            try:
                if self.child is not None and self.child.poll() is not None:
                    raise Refused('Polyscriptor stopped.')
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
                raise self._latch(error) from None
            return self.expected

    def upload(self, raster, mime, name, decoded):
        with self.lock:
            self.verify()
            if self.full(decoded):
                raise Refused('The page budget of this Polyscriptor run is used up.')
            # Counted before sending: Polyscriptor decodes and caches the page even if it then refuses it.
            self.admitted, self.decoded = self.admitted + 1, self.decoded + decoded
            before = {item.name for item in self.uploads.iterdir()}
            status, answer = self._call('POST', '/api/image/upload', files={'file': (name, raster, mime)})
            written = {item.name for item in self.uploads.iterdir()} - before
            if status != 200 or not isinstance(answer, dict) or not isinstance(answer.get('image_id'), str):
                self._clear_uploads(written)
                raise Refused('Polyscriptor did not accept the page.')
            return answer['image_id'], (answer.get('width'), answer.get('height')), written

    def read(self, job):
        """Run one job between two slot checks. Returns (lines, segmentation)."""
        with self.lock:
            try:
                return self._read(job)
            finally:
                self._clear_uploads(job.image.files)

    def _read(self, job):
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
        if answer.get('status') != 'done' or not isinstance(lines, list):
            raise Refused('Polyscriptor did not complete the reading.')
        if answer.get('engine') != ENGINE or not isinstance(segmentation, dict) \
                or segmentation.get('source') != self.segmentation:
            raise self._latch(Refused('Polyscriptor ran another engine or segmentation than the helper set.'))
        self.verify()  # any loss between the two checks fails here, so no reading leaves under another model
        if not lines:
            raise Refused(NO_LINES)  # not an empty complete reading: segmentation found nothing to read
        if failed_lines(lines):
            raise Refused(FAILED_LINE)
        return lines, segmentation


@dataclass
class Picture:
    id: str
    upstream_id: str
    sha256: str
    width: int
    height: int
    files: frozenset = frozenset()  # what Polyscriptor wrote for it in the private uploads folder
    admitted: float = field(default_factory=time.monotonic)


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
        self.worker = threading.Thread(target=self._work, daemon=True)
        self.worker.start()

    def _work(self):
        for job in iter(self.queue.get, None):
            if job.status == 'cancelled':
                continue
            job.status = 'running'
            status = 'error'
            try:
                lines, segmentation = self.upstream.read(job)
                job.lines, job.segmentation = lines, segmentation
                status = 'done'
            except Refused as error:
                status = 'cancelled' if str(error) == 'cancelled' else 'error'
            except Exception:  # noqa: BLE001 - never return a reading after an unexpected fault
                pass
            self.pictures.pop(job.image.id, None)
            # Polyscriptor keeps each decoded page in memory until its hourly clean-up, so a fresh child
            # caps what it holds. Whatever the outcome, rotate here once the bound is reached and nothing
            # else is pending: before reporting the job settled, so MultiWell keeps polling (answered
            # throughout) instead of timing out its next upload. A failed rotation fails the job.
            try:
                self._expire()
                if self.upstream.full() and self._idle() and not self.upstream.restart():
                    status = 'error'
            except Exception:  # noqa: BLE001 - the only worker must survive
                status = 'error'
            job.status = status

    def _idle(self):
        return self.queue.empty() and not self.pictures

    def _expire(self):
        """Drop uploads never submitted in time, so they cannot defer rotation for ever."""
        submitted = {job.image.id for job in self.jobs.values()}
        cutoff = time.monotonic() - PICTURE_SECONDS
        for picture in [p for p in self.pictures.values() if p.id not in submitted and p.admitted < cutoff]:
            self.pictures.pop(picture.id, None)
            self.upstream._clear_uploads(picture.files)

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
        decoded = size[0] * size[1] * 3
        if decoded > DECODED_BUDGET:
            return 413, {'error': 'This page is too large for the helper.'}
        self._expire()
        if self.upstream.full(decoded):
            # Normally rotation already happened after the last job; rejected or abandoned uploads end here.
            if not self._idle() or any(job.status in ('queued', 'running') for job in self.jobs.values()):
                return 503, {'error': 'Polyscriptor is busy. Try again shortly.'}
            if not self.upstream.restart():
                return 503, {'error': 'Polyscriptor could not be restarted.'}
        try:
            upstream_id, reported, files = self.upstream.upload(raster, *MIME[kind], decoded)
        except Refused:
            return 503, {'error': 'Polyscriptor did not accept the page.'}
        if reported != size:
            self.upstream._clear_uploads(files)
            return 502, {'error': 'Polyscriptor reported other picture dimensions.'}
        picture = Picture(str(uuid4()), upstream_id, sha256(raster).hexdigest(), *size, frozenset(files))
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
    parser.add_argument('--polyscriptor-checkout', required=True, help='absolute path to an unmodified Polyscriptor checkout')
    parser.add_argument('--polyscriptor-python', required=True, help='the Python of Polyscriptor\'s environment')
    parser.add_argument('--port', type=int, default=8766, help='port for MultiWell to connect to on 127.0.0.1')
    parser.add_argument('--checkpoint', required=True, help='absolute path to a CRNN-CTC best_model.pt with symbols.txt beside it')
    parser.add_argument('--model-id', required=True)
    parser.add_argument('--model-name', required=True)
    parser.add_argument('--segmentation', choices=SEGMENTATION, default='hpp')
    parser.add_argument('--material', action='append', choices=('print', 'handwriting'), default=[])
    parser.add_argument('--script', action='append', default=[])
    parser.add_argument('--allow-revision', help='run against this untested Polyscriptor revision')
    parser.add_argument('--state-dir', default=os.path.join(tempfile.gettempdir(), 'multiwell-polyscriptor'),
                        help='private folder for the model copy, uploads and socket')
    parser.add_argument('--pages-per-child', type=int, default=PAGES_PER_CHILD,
                        help='restart Polyscriptor after this many pages')
    args = parser.parse_args(argv)
    try:
        if not 0 < args.port < 65536 or args.pages_per_child < 1:
            raise Refused('Choose a port for the helper and at least one page per Polyscriptor run.')
        upstream = Upstream(args.polyscriptor_checkout, args.polyscriptor_python, args.checkpoint, args.segmentation,
                            args.state_dir, args.allow_revision, pages_per_child=args.pages_per_child)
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
          f'(child {upstream.child.pid}, no network) on http://127.0.0.1:{args.port}', file=sys.stderr, flush=True)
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

"""The user-selected, revision-pinned MLX recognition catalogue and its private cache."""
from hashlib import sha256
import os
from pathlib import Path, PurePosixPath
import re
import shutil
from time import time
from urllib.parse import quote

from .desktop_config import DesktopError, private_json, read_json, settings_history, SETTINGS_HISTORY
from .desktop_models import download_files, require_packages, snapshot_path
from .storage import DATA, DESKTOP

HUB = 'https://huggingface.co'
REPO = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,95}/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}')
REVISION = re.compile(r'[0-9a-f]{40}')
KEY = re.compile(r'ocr-[0-9a-f]{32}')
FILE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,191}')
# The five qualified revisions. Repo, commit, catalogue label.
SUGGESTIONS = (
    ('mlx-community/PaddleOCR-VL-4bit', '7bdffc598cde0149a4101ea9fe4cc71cbfd33351', 'PaddleOCR-VL'),
    ('mlx-community/DeepSeek-OCR-4bit', '4958b6b0d46d7dc3cf27556989dab659996ea426', 'DeepSeek-OCR'),
    ('mlx-community/dots.ocr-4bit', '4ab989e403d4f8cafa5fdeede5b2290a706c2405', 'dots.ocr'),
    ('mlx-community/GLM-OCR-4bit', '97f587506984cc92fa69b2694b4128e53db6b081', 'GLM-OCR'),
    ('mlx-community/LightOnOCR-1B-1025-4bit', '4c06c0ea1c2bd543bb03f24d2e45caa50de6154e', 'LightOnOCR'),
)
MODEL_LIMIT = 40
FILE_LIMIT = 256
CONFIG_LIMIT = 128 * 1024 * 1024
METADATA_REFUSED = 'Choose a public Hugging Face MLX model with safetensors weights and a known download size.'


def _root():
    # Main gives both the library and the teaching example the same HF_HOME.
    home = os.environ.get('HF_HOME') if DESKTOP else None
    return (Path(home) if home else DATA) / 'recognition'


def _ledger():
    return _root() / 'models.json'


def _cache(key):
    # Each selection owns its partial downloads as well as its finished snapshot.
    return _root() / 'cache' / key


def _status(key):
    return DATA / f'desktop-model-{key}.json'


def suggestions():
    return [{'repo': repo, 'revision': rev, 'name': name} for repo, rev, name in SUGGESTIONS]


def _valid_repo(repo):
    return bool(REPO.fullmatch(repo) and '..' not in repo and '--' not in repo)


def _key(repo, revision):
    return 'ocr-' + sha256(f'{repo}@{revision}'.encode()).hexdigest()[:32]


def _allowed(name):
    return (FILE.fullmatch(name) and '..' not in name and
            (PurePosixPath(name).suffix in {'.json', '.safetensors', '.jinja', '.tiktoken'}
             or name in {'tokenizer.model', 'merges.txt', 'vocab.txt'}))


def inspect(repo, revision=None):
    """Fetch public metadata only. Every file in the plan comes from one commit."""
    from .task_sources import _NoAnswer, _exchange

    if not _valid_repo(repo) or revision is not None and not REVISION.fullmatch(revision):
        raise DesktopError(METADATA_REFUSED)
    requested = revision or next((rev for known, rev, _ in SUGGESTIONS if known == repo), 'main')
    try:
        status, body = _exchange(HUB, 'GET', f'/api/models/{quote(repo)}/revision/{requested}?blobs=true', seconds=15)
        if status != 200 or body.get('private') or body.get('gated'):
            raise ValueError
        revision = body['sha']
        if not REVISION.fullmatch(revision) or (requested != 'main' and requested != revision):
            raise ValueError
        files = [(row['rfilename'], row['size']) for row in body['siblings'] if _allowed(row['rfilename'])]
        names = {name for name, _ in files}
        weights = [name for name in names if name.endswith('.safetensors')]
        if (not 1 <= len(files) == len(names) <= FILE_LIMIT or 'config.json' not in names or not weights
                or any(type(size) is not int or size <= 0 or
                       (not name.endswith('.safetensors') and size > CONFIG_LIMIT) for name, size in files)):
            raise ValueError
        licence = (body.get('cardData') or {}).get('license')
        if not isinstance(licence, str) or not re.fullmatch(r'[A-Za-z0-9_.+-]{1,64}', licence):
            licence = 'Not reported'
    except (_NoAnswer, AttributeError, KeyError, TypeError, ValueError):
        raise DesktopError(METADATA_REFUSED) from None
    return {'id': _key(repo, revision), 'repo': repo, 'name': repo.split('/', 1)[1], 'revision': revision,
            'size_bytes': sum(size for _, size in files), 'licence': licence,
            'licence_url': f'{HUB}/{repo}/tree/{revision}', 'files': sorted(names)}


def catalogue():
    rows = read_json(_ledger(), {})
    return rows if isinstance(rows, dict) else {}


def lookup(key):
    row = catalogue().get(key) if isinstance(key, str) and KEY.fullmatch(key) else None
    if row is None:
        raise DesktopError('Add this Read text model in Settings, then download it.')
    return row


def _updated_history(action, row):
    entries = settings_history(DATA / SETTINGS_HISTORY, for_write=True)
    return [*entries, {'time': time(), 'action': action, 'repo': row['repo'],
                       'revision': row['revision']}][-100:]


def register(row):
    rows = catalogue()
    if row['id'] not in rows:
        if len(rows) >= MODEL_LIMIT:
            raise DesktopError('Remove a saved Read text model before adding another.')
        history = _updated_history('recognition-model-added', row)
        ledger = _ledger()
        private_json(ledger, rows | {row['id']: row})
        try:
            private_json(DATA / SETTINGS_HISTORY, history)
        except OSError:
            # Leave the add retryable if its audit row could not be published.
            private_json(ledger, rows)
            raise
    return row['id']


def path_of(row):
    return snapshot_path(row, cache_dir=_cache(row['id']), token=False)


def state(row, *, downloading=False):
    try:
        require_packages('generation')
        packages_ready = True
    except DesktopError:
        packages_ready = False
    saved = read_json(_status(row['id']), {})
    if downloading:
        status = 'downloading'
    elif saved.get('status') == 'error':
        status = 'error'
    else:
        try:
            path_of(row)
            status = 'ready'
        except Exception:
            status = 'absent'
    return {key: row[key] for key in ('id', 'repo', 'name', 'revision', 'licence', 'licence_url', 'size_bytes')} | {
        'status': status, 'packages_ready': packages_ready, 'downloaded_bytes': saved.get('downloaded_bytes', 0)}


def states(downloading=None):
    return [state(row, downloading=key == downloading) for key, row in catalogue().items()]


def download(key):
    row = lookup(key)
    # No credentials, configured mirror, or local model loader enters this download worker.
    os.environ['HF_HUB_DISABLE_XET'] = '1'
    from huggingface_hub import constants
    # The SDK reads the environment at import time. Use the same flag if a
    # future worker migration has already imported it.
    constants.HF_HUB_DISABLE_XET = True
    download_files(row, _status(key), cache_dir=_cache(row['id']), token=False, endpoint=HUB)


def remove(key):
    row = lookup(key)
    history = _updated_history('recognition-model-removed', row)
    cache = _cache(key)
    if not shutil.rmtree.avoids_symlink_attacks:
        raise DesktopError('MultiWell could not remove this model safely.')
    try:
        parent = os.open(cache.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            shutil.rmtree(cache.name, dir_fd=parent)
        finally:
            os.close(parent)
    except FileNotFoundError:
        pass   # no completed or partial files were written
    except OSError:
        raise DesktopError('MultiWell could not remove these model files. Check their disk and try again.') from None
    rows = catalogue()
    rows.pop(key)
    private_json(_ledger(), rows)
    _status(key).unlink(missing_ok=True)
    private_json(DATA / SETTINGS_HISTORY, history)

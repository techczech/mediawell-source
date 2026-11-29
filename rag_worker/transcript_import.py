"""Match local legacy transcript JSON in a vault that the engine has already checked.

Each row supplies the legacy catalogue's relative recording path and the original JSON
text. A cache file's name is not an association: legacy caches contain source_sha256,
engine and cues, but do not contain a path.
"""
from collections import Counter
from dataclasses import dataclass
import hashlib
import json
import math
import os
import re
import time

from .source_handles import valid_name
from .task_input import open_video
from .task_models import ItemFailed
from .task_records import FINGERPRINT_LIMIT, _NotChecked, _bounded_fingerprint
from .task_store import TaskError
from .timed_transcript import legacy_vtt
from .vault_record import ContainmentError, ItemIdentity, RecordError, _open_dir, check_rel, kind_for

MAX_ROWS = 16
MAX_JSON_BYTES = 1024 * 1024
PREVIEW_SECONDS = 60
FINGERPRINT = re.compile(r'[0-9a-f]{64}')


@dataclass(frozen=True)
class Match:
    identity: ItemIdentity
    file_key: tuple
    engine: str
    text: str
    cue_count: int
    json_sha256: str

    def preview(self):
        return {'status': 'matched', 'path': self.identity.path, 'fingerprint': self.identity.fingerprint,
                'engine': self.engine, 'cueCount': self.cue_count, 'jsonSha256': self.json_sha256}


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError('the JSON contains a duplicate key')
    return obj


def _legacy(row):
    if not isinstance(row, dict) or set(row) != {'relativePath', 'json'}:
        raise ValueError('a relative path and transcript JSON are required')
    path, raw = row['relativePath'], row['json']
    try:
        parts = check_rel(path)
    except ContainmentError:
        raise ValueError('a vault-folder-relative recording path is required') from None
    if len(path) > 1023 or not all(valid_name(part) for part in parts) or kind_for(parts[-1]) not in ('audio', 'video'):
        raise ValueError('a vault-folder-relative recording path is required')
    if not isinstance(raw, str) or len(raw) > MAX_JSON_BYTES:
        raise ValueError('legacy transcript JSON must be local text of at most 1 MiB')
    try:
        data = raw.encode('utf-8')
        if len(data) > MAX_JSON_BYTES:
            raise ValueError
        transcript = json.loads(raw, object_pairs_hook=_unique_object)
    except (ValueError, RecursionError):
        raise ValueError('legacy transcript JSON is invalid or exceeds 1 MiB') from None
    if not isinstance(transcript, dict):
        raise ValueError('the legacy transcript must be a JSON object')
    fingerprint, engine = transcript.get('source_sha256'), transcript.get('engine')
    if not isinstance(fingerprint, str) or not FINGERPRINT.fullmatch(fingerprint):
        raise ValueError('a source SHA-256 is required')
    if not isinstance(engine, str) or not engine.strip() or len(engine) > 200 or not engine.isprintable():
        raise ValueError('the legacy transcript engine is invalid')
    return path, kind_for(parts[-1]), fingerprint, engine, transcript.get('cues'), hashlib.sha256(data).hexdigest()


def _exact_path(store, path, deadline):
    """Require the directory-entry spelling the vault uses for its item record."""
    directory, names = store._source(check_rel(path))
    try:
        for index, name in enumerate(names):
            with os.scandir(directory) as entries:
                for entry in entries:
                    if time.monotonic() > deadline:
                        raise _NotChecked
                    if entry.name == name:
                        break
                else:
                    return False
            if index + 1 < len(names):
                child = _open_dir(name, directory, False)
                os.close(directory)
                directory = child
        return True
    finally:
        os.close(directory)


def _match(store, place, row, watch, deadline):
    try:
        relative_path, kind, fingerprint, engine, cues, json_sha = _legacy(row)
        text, latest_end_ms = legacy_vtt(cues)
    except ValueError as error:
        return {'status': 'malformed', 'reason': str(error)}

    hits, unreadable = [], set(store.folders) != set(place.members)
    for folder in store.folders:
        watch()
        path = f'{folder}/{relative_path}'
        try:
            before = store.file_key(path)
            digest, size = _bounded_fingerprint(store, path, FINGERPRINT_LIMIT, deadline)
            if digest == fingerprint and not _exact_path(store, path, deadline):
                continue
            if store.file_key(path) != before:
                raise _NotChecked
        except FileNotFoundError:
            continue
        except (OSError, RecordError, _NotChecked):
            unreadable = True
            continue
        if digest == fingerprint:
            hits.append((ItemIdentity(digest, path, kind, size), before))
    if len(hits) > 1:
        return {'status': 'ambiguous', 'reason': 'Multiple vault items match the relative path and fingerprint.'}
    if unreadable:
        return {'status': 'unreadable', 'reason': 'A vault folder is away or a candidate could not be checked.'}
    if not hits:
        return {'status': 'missing', 'reason': 'No vault item matches both the relative path and fingerprint.'}

    (identity, file_key), = hits
    try:
        with open_video(store, identity) as recording:
            duration_ms = math.ceil(recording.duration * 1000)
            recording.handle.ensure_unchanged()
        if store.file_key(identity.path) != file_key:
            raise _NotChecked
    except (ItemFailed, OSError, RecordError, _NotChecked, OverflowError):
        return {'status': 'unreadable', 'reason': 'The matching recording could not be checked.'}
    if latest_end_ms > duration_ms:
        return {'status': 'malformed', 'reason': 'A cue extends beyond the recording.'}
    return Match(identity, file_key, engine, text, len(cues), json_sha)


def preview(store, place, rows, watch):
    if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_ROWS:
        raise TaskError(f'Provide 1 to {MAX_ROWS} legacy transcript rows.')
    deadline = time.monotonic() + PREVIEW_SECONDS
    matches = [_match(store, place, row, watch, deadline) for row in rows]
    counts = Counter(item.identity.path for item in matches if isinstance(item, Match))
    results = []
    for index, item in enumerate(matches):
        if isinstance(item, Match):
            item = (item.preview() if counts[item.identity.path] == 1 else
                    {'status': 'ambiguous', 'reason': 'Multiple legacy transcripts match this vault item.'})
        results.append({'row': index, **item})
    return {'rows': results}

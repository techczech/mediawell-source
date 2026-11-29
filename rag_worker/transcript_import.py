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
from .vault_record import (
    ConflictError, ContainmentError, ItemIdentity, RecordError, _open_dir, check_rel, digest_of, kind_for,
)

MAX_ROWS = 16
MAX_JSON_BYTES = 1024 * 1024
PREVIEW_SECONDS = 60
FINGERPRINT = re.compile(r'[0-9a-f]{64}')
IMPORT_VERSION = 'legacy-transcript-json-v1'
CHANGED = {'status': 'changed', 'reason': 'The approved match or item record changed. Preview this row again.'}


class TargetChanged(Exception):
    """The matching original or a competing candidate changed before the record swap."""



@dataclass(frozen=True)
class Match:
    identity: ItemIdentity
    candidates: dict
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

    hits, candidates = [], {}
    unreadable = set(store.folders) != set(place.members)
    for folder in store.folders:
        watch()
        path = f'{folder}/{relative_path}'
        try:
            before = _file_key(store, path)
            candidates[path] = before
            if before is None:
                continue
            digest, size = _bounded_fingerprint(store, path, FINGERPRINT_LIMIT, deadline)
            if digest == fingerprint and not _exact_path(store, path, deadline):
                continue
            if store.file_key(path) != before:
                raise _NotChecked
        except (OSError, RecordError, _NotChecked):
            unreadable = True
            continue
        if digest == fingerprint:
            hits.append(ItemIdentity(digest, path, kind, size))
    if len(hits) > 1:
        return {'status': 'ambiguous', 'reason': 'Multiple vault items match the relative path and fingerprint.'}
    if unreadable:
        return {'status': 'unreadable', 'reason': 'A vault folder is away or a candidate could not be checked.'}
    if not hits:
        return {'status': 'missing', 'reason': 'No vault item matches both the relative path and fingerprint.'}

    identity, = hits
    try:
        with open_video(store, identity) as recording:
            duration_ms = math.ceil(recording.duration * 1000)
            recording.handle.ensure_unchanged()
        if _file_key(store, identity.path) != candidates[identity.path]:
            raise _NotChecked
    except (ItemFailed, OSError, RecordError, _NotChecked, OverflowError):
        return {'status': 'unreadable', 'reason': 'The matching recording could not be checked.'}
    if latest_end_ms > duration_ms:
        return {'status': 'malformed', 'reason': 'A cue extends beyond the recording.'}
    return Match(identity, candidates, engine, text, len(cues), json_sha)


def _file_key(store, path):
    try:
        return store.file_key(path)
    except FileNotFoundError:
        return None


def _match_key(store, place, match):
    # A compare token for the trusted control caller. The control route and vault grant
    # supply authority. Include placement so the same payload cannot land in a different record.
    folders = sorted((folder['id'], store.identity_of(folder['id']), folder.get('placement'))
                     for folder in place.folders)
    return digest_of(json.dumps([
        place.vault_id, place.epoch, store.identity_of(), folders, match.identity.path,
        match.identity.fingerprint, match.json_sha256, sorted(match.candidates.items()),
    ]))


def _record(store, match):
    record = store.load(match.identity.path)
    if record is not None and record.meta['fingerprint'] != match.identity.fingerprint:
        raise TargetChanged
    return record


def _active(record):
    return (record.machine_entry('transcript') or {}).get('active') if record else None


def _already_imported(active, match):
    return (active.get('instruction_version') == IMPORT_VERSION
            and active.get('input_digest') == match.identity.fingerprint
            and active.get('text') == match.text
            and active.get('model') == match.engine
            and active.get('transcript_import') == {'json_sha256': match.json_sha256})

def _review(store, place, match):
    result = match.preview()
    try:
        record = _record(store, match)
    except TargetChanged:
        return result | CHANGED
    except (OSError, RecordError):
        return result | {'status': 'unreadable', 'reason': 'The item record could not be read.'}
    if active := _active(record):
        return result | {'status': 'alreadyImported' if _already_imported(active, match) else 'existing'}
    return result | {'approval': {'match': _match_key(store, place, match),
                                  'revision': record._base if record else None}}


def preview(store, place, rows, watch):
    if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_ROWS:
        raise TaskError(f'Provide 1 to {MAX_ROWS} legacy transcript rows.')
    deadline = time.monotonic() + PREVIEW_SECONDS
    matches = [_match(store, place, row, watch, deadline) for row in rows]
    counts = Counter(item.identity.path for item in matches if isinstance(item, Match))
    results = []
    for index, item in enumerate(matches):
        if isinstance(item, Match):
            item = (_review(store, place, item) if counts[item.identity.path] == 1 else
                    {'status': 'ambiguous', 'reason': 'Multiple legacy transcripts match this vault item.'})
        results.append({'row': index, **item})
    return {'rows': results}


def _is_digest(value):
    return isinstance(value, str) and FINGERPRINT.fullmatch(value) is not None


def accept(store, place, row, approval, watch):
    """Accept one previewed local import in the existing proposal and record write contract."""
    if (not isinstance(approval, dict) or set(approval) != {'match', 'revision'}
            or not _is_digest(approval['match'])
            or approval['revision'] is not None and not _is_digest(approval['revision'])):
        raise TaskError('Preview this transcript before accepting it.')
    deadline = time.monotonic() + PREVIEW_SECONDS
    match = _match(store, place, row, watch, deadline)
    if not isinstance(match, Match) or _match_key(store, place, match) != approval['match']:
        return CHANGED
    path = match.identity.path

    def still_current():
        watch()
        try:
            if (any(_file_key(store, candidate) != file_key for candidate, file_key in match.candidates.items())
                    or not _exact_path(store, path, deadline)):
                raise TargetChanged
        except (OSError, RecordError, _NotChecked):
            raise TargetChanged from None

    try:
        record = _record(store, match)
        active = _active(record)
        if active and _already_imported(active, match):
            return {'status': 'alreadyImported', 'path': path}
        if (record._base if record else None) != approval['revision']:
            return CHANGED
        if active:
            return {'status': 'existing', 'path': path}
        record = record or store.create(match.identity)
        proposal = record.propose('transcript', match.text, model=match.engine, instruction_version=IMPORT_VERSION,
                                  input_digest=match.identity.fingerprint)
        if proposal is None:
            return {'status': 'existing', 'path': path}
        record.accept_proposal(proposal)
        accepted = _active(record)
        accepted.update(accepted_at=accepted['generated_at'], transcript_import={'json_sha256': match.json_sha256})
        store.save(record, still_current)
    except TargetChanged:
        return CHANGED
    except ConflictError as error:
        return {'status': 'changed', 'reason': str(error)}
    return {'status': 'imported', 'path': path}

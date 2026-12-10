"""Match local legacy transcript JSON in a vault that the engine has already checked.

Each row supplies the legacy catalogue's relative recording path and the original JSON
text. A cache file's name is not an association: legacy caches contain source_sha256,
engine and cues, but do not contain a path.
"""
from collections import Counter, OrderedDict
from dataclasses import dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import re
from threading import Lock
import time

from .checked_media import bundled_ffmpeg
from .source_handles import SourceHandle, SourceRefused, probe_media, valid_name
from .task_records import HASH_CHUNK
from .task_store import TaskError
from .timed_transcript import legacy_vtt
from .vault_record import (
    ConflictError, ContainmentError, ItemIdentity, RecordError, _open_dir, check_rel, digest_of, kind_for,
)

MAX_ROWS = 16
MAX_JSON_BYTES = 1024 * 1024
PREVIEW_SECONDS = 60
MAX_PENDING_BATCHES = 4
MAX_PENDING_SCANS = 128
FINGERPRINT = re.compile(r'[0-9a-f]{64}')
IMPORT_VERSION = 'legacy-transcript-json-v1'
CHANGED = {'status': 'changed', 'reason': 'The approved match or item record changed. Preview this row again.'}
RETRYABLE = {'status': 'retryable', 'reason': 'The preview ran out of time. Submit the same batch again.'}

# Retain only file proofs for incomplete previews. A retry must reopen the
# candidate under its current grant and compare the descriptor identity.
_pending_scans = OrderedDict()
_pending_lock = Lock()


class TargetChanged(Exception):
    """The matching original or a competing candidate changed before the record swap."""


class ScanDeadline(Exception):
    """The scan ran out of time."""


def _check_deadline(watch, deadline):
    watch()
    if time.monotonic() >= deadline:
        raise ScanDeadline


def _stat_key(seen):
    # The same file identity that RecordStore.file_key checks at the vault path.
    return seen.st_size, seen.st_mtime_ns, seen.st_ino, seen.st_dev, seen.st_ctime_ns


def _scan_candidate(store, path, before, fingerprint, check):
    """Hash and probe the same opened original, with bounded reads and scope checks."""
    with store.opened(path) as (fd, seen):
        if _stat_key(seen) != before:
            raise TargetChanged

        def unchanged():
            check()
            if _stat_key(os.fstat(fd)) != before:
                raise TargetChanged

        digest, offset = hashlib.sha256(), 0
        unchanged()
        while offset < seen.st_size:
            data = os.pread(fd, min(HASH_CHUNK, seen.st_size - offset), offset)
            unchanged()
            if not data:
                raise TargetChanged
            digest.update(data)
            offset += len(data)
        if digest.hexdigest() != fingerprint:
            return None

        def cancelled():
            # Let probe_media stop and reap ffprobe before propagating the
            # deadline or authority error to the caller.
            try:
                unchanged()
            except (TaskError, ScanDeadline, TargetChanged, OSError):
                return True
            return False

        handle = SourceHandle(fd, seen, None)
        ffprobe = os.environ.get('SESSION_SEARCH_FFPROBE') or str(Path(bundled_ffmpeg()).with_name('ffprobe'))
        try:
            duration = probe_media(handle, ffprobe, cancelled=cancelled)['duration']
        finally:
            unchanged()
        if not duration:
            raise SourceRefused('unsupported')
        return math.ceil(duration * 1000)


def _preview_key(store, place, rows):
    # Keep raw JSON out of the retry cache. Invalid rows of any shape still go
    # through validation and can never contribute a cached file proof.
    inputs = []
    for row in rows:
        if isinstance(row, dict) and set(row) == {'relativePath', 'json'}:
            path, raw = row['relativePath'], row['json']
            if isinstance(path, str) and len(path) <= 1023 and isinstance(raw, str) and len(raw) <= MAX_JSON_BYTES:
                inputs.append((path, digest_of(raw.encode('utf-8', errors='surrogatepass'))))
                continue
        inputs.append(None)
    roots = tuple((folder, store.identity_of(folder)) for folder in store.folders)
    return place.vault_id, place.epoch, store.identity_of(), place.members, roots, tuple(inputs)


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


def _exact_path(store, path, check):
    """Require the directory-entry spelling the vault uses for its item record."""
    directory, names = store._source(check_rel(path))
    try:
        for index, name in enumerate(names):
            check()
            with os.scandir(directory) as entries:
                for entry in entries:
                    check()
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


def _match(store, place, row, watch, deadline, *, scans=None):
    try:
        relative_path, kind, fingerprint, engine, cues, json_sha = _legacy(row)
        text, latest_end_ms = legacy_vtt(cues)
    except ValueError as error:
        return {'status': 'malformed', 'reason': str(error)}

    def check():
        _check_deadline(watch, deadline)

    hits, candidates = [], {}
    unreadable = set(store.folders) != set(place.members)
    for folder in store.folders:
        check()
        path = f'{folder}/{relative_path}'
        try:
            before = _file_key(store, path)
            candidates[path] = before
            if before is None:
                continue
            proof_key = path, before, fingerprint
            if scans is not None and proof_key in scans:
                duration_ms = scans[proof_key]
            else:
                duration_ms = _scan_candidate(store, path, before, fingerprint, check)
                if scans is not None and len(scans) < MAX_PENDING_SCANS:
                    scans[proof_key] = duration_ms
            if store.file_key(path) != before:
                raise TargetChanged
            if duration_ms is not None and not _exact_path(store, path, check):
                continue
        except (OSError, RecordError, TargetChanged, SourceRefused, OverflowError):
            unreadable = True
            continue
        if duration_ms is not None:
            hits.append((ItemIdentity(fingerprint, path, kind, before[0]), duration_ms))
    check()
    if len(hits) > 1:
        return {'status': 'ambiguous', 'reason': 'Multiple vault items match the relative path and fingerprint.'}
    if unreadable:
        return {'status': 'unreadable', 'reason': 'A vault folder is away or a candidate could not be checked.'}
    if not hits:
        return {'status': 'missing', 'reason': 'No vault item matches both the relative path and fingerprint.'}

    (identity, duration_ms), = hits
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
    watch()
    key = _preview_key(store, place, rows)
    with _pending_lock:
        scans = _pending_scans.pop(key, {})
    matches = []
    for row in rows:
        try:
            _check_deadline(watch, deadline)
            matches.append(_match(store, place, row, watch, deadline, scans=scans))
        except ScanDeadline:
            break
    complete = len(matches) == len(rows)
    counts = Counter(item.identity.path for item in matches if isinstance(item, Match))
    results = []
    for index, item in enumerate(matches):
        watch()
        if isinstance(item, Match):
            if counts[item.identity.path] > 1:
                item = {'status': 'ambiguous', 'reason': 'Multiple legacy transcripts match this vault item.'}
            elif complete:
                item = _review(store, place, item)
            else:
                item = item.preview() | {'reason': 'Finish previewing the whole batch before approving a match.'}
        results.append({'row': index, **item})
    watch()
    if not complete:
        results.extend({'row': index, **RETRYABLE} for index in range(len(matches), len(rows)))
        if scans:
            with _pending_lock:
                _pending_scans[key] = scans
                while len(_pending_scans) > MAX_PENDING_BATCHES:
                    _pending_scans.popitem(last=False)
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
    try:
        # Acceptance never reuses the file proofs retained by preview retries.
        match = _match(store, place, row, watch, deadline)
    except ScanDeadline:
        return CHANGED
    if not isinstance(match, Match) or _match_key(store, place, match) != approval['match']:
        return CHANGED
    path = match.identity.path

    def still_current():
        def check():
            _check_deadline(watch, deadline)

        try:
            if not _exact_path(store, path, check):
                raise TargetChanged
            for candidate, file_key in match.candidates.items():
                check()
                if _file_key(store, candidate) != file_key:
                    raise TargetChanged
            check()
        except (OSError, RecordError):
            raise TargetChanged from None

    try:
        record = _record(store, match)
        still_current()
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
    except (TargetChanged, ScanDeadline):
        return CHANGED
    except ConflictError as error:
        return {'status': 'changed', 'reason': str(error)}
    return {'status': 'imported', 'path': path}

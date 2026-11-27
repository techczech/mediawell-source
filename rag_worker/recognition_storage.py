"""Canonical reading bodies and audit records beside an item's writable record.

The record publishes references atomically. History is staged from already-committed
revisions before a replacement, so even an interrupted replacement preserves them.
"""
from contextlib import contextmanager
import json
import os
import re
from secrets import token_hex

from .vault_record import (
    MAX_RECORD_BYTES, ConflictError, CorruptRecord, RecordError, VAULT_DIR,
    _atomic_write, _fsync, _now, _read_at, _walk, digest_of,
)

_BODY = re.compile(r'[a-f0-9]{20}-[a-f0-9]{64}')
_ID = re.compile(r'[a-f0-9]{20}')
_STORE_ID = re.compile(r'[a-f0-9]{32}')


@contextmanager
def _shelf(record, directory, create=False):
    store_id = record.meta.get('reading_store_id')
    if store_id is None:
        if not create:
            raise FileNotFoundError('this record has no reading attachments')
        store_id = record.meta['reading_store_id'] = token_hex(16)
    if not isinstance(store_id, str) or not _STORE_ID.fullmatch(store_id):
        raise CorruptRecord('invalid reading store identity')
    root, _ = record._store._record_base(record.parts)
    try:
        parts = (VAULT_DIR, 'readings', store_id, directory)
        fd = _walk(root, parts, create)
        try:
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(root)


def _encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True).encode()


def _read_json(raw):
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError) as error:
        raise CorruptRecord('invalid reading attachment') from error
    if not isinstance(value, dict):
        raise CorruptRecord('invalid reading attachment')
    return value


def _write(record, directory, name, value):
    data = _encode(value)
    if len(data) > MAX_RECORD_BYTES:
        raise RecordError('reading attachment is too large')
    with _shelf(record, directory, create=True) as fd:
        try:
            if _read_at(fd, name) is None:
                _atomic_write(fd, name, data, None)
        except ConflictError:
            pass  # another writer may have staged this same immutable object
        if _read_at(fd, name) != data:
            raise CorruptRecord('a reading attachment does not match its identity')


def save_body(record, revision):
    """Store private XML evidence and move PDF reading bodies out of the item YAML."""
    xml = revision.pop('reading_xml', None)
    if xml is not None:
        payload = {'bytes_base64': xml}
        key = f"{revision['id']}-{digest_of(_encode(payload))}"
        _write(record, 'page-xml', key + '.json', payload)
        revision['reading_xml_ref'] = key
    provenance = revision['recognition']
    if provenance.get('page') is None or 'reading_body' in revision:
        return
    payload = {'text': revision['text']}
    if 'layout' in provenance:
        payload['layout'] = provenance['layout']
    digest = digest_of(_encode(payload))
    key = f"{revision['id']}-{digest}"
    _write(record, 'bodies', key + '.json', payload)
    revision['reading_body'] = key
    revision['text'] = ''
    provenance.pop('layout', None)


def _body_name(revision, reference='reading_body'):
    key = revision.get(reference)
    ident = revision.get('id')
    if not isinstance(ident, str) or not isinstance(key, str) or not _BODY.fullmatch(key) or key[:20] != ident:
        raise CorruptRecord('invalid reading attachment')
    return key, key + '.json'


def reading_value(record, revision):
    provenance = revision.get('recognition')
    if 'reading_body' not in revision or not isinstance(provenance, dict):
        return revision
    try:
        key, name = _body_name(revision)
        with _shelf(record, 'bodies') as fd:
            raw = _read_at(fd, name)
        if raw is None or digest_of(raw) != key[21:]:
            raise CorruptRecord('a reading attachment is missing or changed')
        payload = _read_json(raw)
        if not isinstance(payload.get('text'), str):
            raise CorruptRecord('invalid reading attachment content')
    except (OSError, RecordError):
        # Project a status for this reading without changing its canonical reference.
        return revision | {'text': '', 'recognition': provenance | {'unavailable': True}}
    value = revision | {'text': payload['text']}
    if 'layout' in payload:
        value['recognition'] = provenance | {'layout': payload['layout']}
    return value


def discard_audit(revision):
    audit = {key: value for key, value in revision.items() if key not in
             ('text', 'edited_text', 'proposed_text', 'layout', 'reading_body', 'reading_xml_ref', 'expected_active')}
    audit['recognition'] = {key: value for key, value in revision['recognition'].items() if key != 'layout'}
    return audit


def forget_discarded_body(record, revision):
    """Only after the compact discard has been saved, remove its own staged body."""
    for directory, reference in (('bodies', 'reading_body'), ('page-xml', 'reading_xml_ref')):
        if reference not in revision:
            continue
        try:
            key, name = _body_name(revision, reference)
            with _shelf(record, directory) as fd:
                raw = _read_at(fd, name)
                if raw is not None and digest_of(raw) == key[21:]:
                    os.unlink(name, dir_fd=fd)
                    _fsync(fd)
        except (OSError, RecordError):
            pass  # leave an unreadable attachment where it is


def archive(record, field, revision, *, discarded=False):
    ident = revision.get('id')
    if not isinstance(ident, str) or not _ID.fullmatch(ident):
        raise CorruptRecord('invalid reading revision identity')
    directory = ('discarded-' if discarded else 'accepted-') + field
    value = discard_audit(revision) if discarded else revision
    _write(record, directory, ident + '.json', value)


def _archive_entries(record, directory):
    try:
        with _shelf(record, directory) as fd:
            for name in sorted(os.listdir(fd)):
                if not name.endswith('.json') or not _ID.fullmatch(name[:-5]):
                    continue
                try:
                    raw = _read_at(fd, name)
                    revision = _read_json(raw) if raw is not None else {}
                except (OSError, RecordError):
                    continue
                if revision.get('id') == name[:-5]:
                    yield revision
    except (OSError, RecordError):
        pass


def acceptance_fields(record, field, revision_id):
    """What a reading records when it is accepted: when (`accepted_at`) and which reading it took the place of
    (`replaces`). When this same revision was accepted before and is archived, exactly what the archive holds, so that a
    later archive write matches the file there."""
    for revision in _archive_entries(record, 'accepted-' + field):
        if revision.get('id') == revision_id:
            return {key: revision[key] for key in ('accepted_at', 'replaces') if isinstance(revision.get(key), str)}
    entry = record.machine_entry(field) or {}
    replaced = (entry.get('active') or {}).get('id')
    return {'accepted_at': _now(), **({'replaces': replaced} if isinstance(replaced, str) and replaced != revision_id else {})}


def archived_run(record, field, run_id):
    """A resumed plan can find decisions already moved out of the item record."""
    return any(revision.get('recognition_run') == run_id
               for prefix in ('accepted-', 'discarded-')
               for revision in _archive_entries(record, prefix + field))


def earlier_readings(record, field, entry, *, with_bodies=True):
    """Recover earlier accepted readings, including ones in older inline records."""
    current = (entry.get('active') or {}).get('id')
    # An older record may hold an inline entry without an id: it is still an earlier reading, shown with what it has.
    earlier = {revision['id'] if isinstance(revision.get('id'), str) else ('inline', index): revision
               for index, revision in enumerate(entry.get('earlier', [])) if isinstance(revision, dict)}
    earlier.update((revision['id'], revision) for revision in _archive_entries(record, 'accepted-' + field))
    values = [revision for ident, revision in earlier.items() if ident != current]
    return [reading_value(record, revision) for revision in values] if with_bodies else values

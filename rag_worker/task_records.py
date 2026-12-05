"""Archive previews, proposal decisions and item records for one vault."""

from collections import Counter
import hashlib
import json
import os
import time

from .organisation_store import Organisation
from . import page_xml_import, task_ledger
from .task_execution import NOT_READ
from .recognition import MAX_TEXT as MAX_RECOGNITION_TEXT, READ_TEXT, is_reading_field, page_of_field, reading_field
from .task_store import TaskError
from .vault_index import indexes
from .vault_record import (KIND_EXTENSIONS, MAX_TAG_CHARS, ContainmentError, IndexRow, RecordError, check_rel, kind_for,
                           person_tag_identity)

# Conservative JSON-byte budgets (ASCII escaping is larger than the UTF-8 wire).
# Leave headroom beneath the bridge's 4 MiB hard ceiling, including page metadata.
RECORD_PAGE_BYTES = 512 * 1024
REVIEW_CANDIDATE_BYTES = 480 * 1024
RECORD_SCAN_PAGE = 128
# What Files reads of one record (itemRecord) and of a page of tiles (recordStates).
OUTSIDE = "This item is not in this vault's folders."
RECORD_UNREADABLE = "This item's record could not be read. MultiWell has not changed it."
MAX_ITEM_PATH = 4096
MAX_STATES = 120
ITEM_TEXT = 2000
ITEM_FIELDS = 64
ITEM_TAGS = 200
FINGERPRINT_LIMIT = 512 * 1024 * 1024    # the most of one original read to compare it with its record
HASH_CHUNK = 1024 * 1024
REVIEW_TOO_LARGE = ('This candidate or its accepted comparison is too large to review here. '
                    'Reject it without accepting, or shorten it in the canonical record and refresh. '
                    'Nothing was truncated or accepted.')


def _json_bytes(value):
    return len(json.dumps(value).encode('utf-8'))


def _entries(record):
    """A record's accepted model entries, by field; none for an item without a record."""
    return ((record.meta.get('machine') or {}).get('entries') or {}) if record else {}


def _review_item(record, path, proposal):
    # Only current accepted text for this candidate's field. No history or unrelated fields.
    active = record.machine_entry(proposal['field'])
    proposal = record.reading_value(proposal)
    entries = {}
    if active:
        value = record.reading_value(active['active'])
        shown = {key: value[key] for key in ('text', 'model', 'provider') if key in value}
        provenance = value.get('recognition')
        if isinstance(provenance, dict) and provenance.get('unavailable'):
            shown['unavailable'] = True
        entries[proposal['field']] = {'active': shown}
    return {'path': path, 'fingerprint': record.meta['fingerprint'], 'revision': record._base,
            'proposals': [{key: value for key, value in proposal.items() if key in
                           ('id', 'field', 'text', 'edited_text', 'model', 'provider', 'instruction_version', 'generated_at', 'task', 'recognition')}],
            'entries': entries, **_person_notes(record)}


NOTES_SHOWN = 2000


def _person_notes(record):
    # The person's own note, read only, beside the machine fields it must stay distinct from.
    notes = record.notes if isinstance(record.notes, str) else ''
    shown = {'notes': notes[:NOTES_SHOWN]}
    if len(notes) > NOTES_SHOWN:
        shown['notesLimited'] = True
    return shown



EARLIER_SHOWN = 10


def _stamp(value):
    return value[:40] if isinstance(value, str) and value else None


def _text_key(revision, key):
    """An id or link only when it is text: an older or hand-edited record may hold anything there."""
    value = revision.get(key)
    return value if isinstance(value, str) and value else None


def _earlier(record, field, active, capped):
    """Earlier accepted readings with the dates the record holds. Order and replacement dates come only from the record's
    own links: each acceptance stores which reading it replaced. A replacement date is the acceptance date of the reading
    that replaced it, shown only when it is not earlier than that reading's own acceptance date. Readings no link
    reaches (accepted before links were stored) follow, newest read first, with no replacement date. An entry that
    cannot be read is still listed, as unavailable; nothing here stops the record from opening."""
    try:
        earlier = [revision for revision in record.earlier_readings(field) if isinstance(revision, dict)]
    except (RecordError, OSError):
        return [], 0
    if not earlier:
        return [], 0
    by_id = {_text_key(revision, 'id'): revision for revision in earlier if _text_key(revision, 'id')}
    replaced = {}
    for newer in [active, *earlier]:    # every stored link dates the reading it points at, wherever the chain breaks
        older = by_id.get(_text_key(newer, 'replaces'))
        if older is None or older is newer or older['id'] in replaced:
            continue
        when, own = _stamp(newer.get('accepted_at')), _stamp(older.get('accepted_at'))
        replaced[older['id']] = when if when and not (own and when < own) else None
    linked, seen = [], set()
    newer = active
    while (link := _text_key(newer, 'replaces')) in by_id and link not in seen:
        newer = by_id[link]
        seen.add(newer['id'])
        linked.append(newer)
    rest = sorted((r for r in earlier if _text_key(r, 'id') not in seen),
                  key=lambda r: r.get('generated_at') if isinstance(r.get('generated_at'), str) else '', reverse=True)
    shown = []
    for revision in [*linked, *rest][:EARLIER_SHOWN]:
        try:
            provenance = revision.get('recognition') if isinstance(revision.get('recognition'), dict) else {}
            recognition = {key: capped(provenance.get(key), 200)
                           for key in ('model_name', 'model_id', 'connection_label', 'engine', 'completed_at', 'destination', 'method')}
            if provenance.get('unavailable'):
                recognition['unavailable'] = True
            shown.append({'text': capped(revision.get('text')), 'acceptedAt': _stamp(revision.get('accepted_at')),
                          'replacedAt': replaced.get(_text_key(revision, 'id')), 'recognition': recognition})
        except Exception:  # noqa: BLE001 - one damaged entry is shown as unavailable, never stops the record
            shown.append({'text': '', 'acceptedAt': None, 'replacedAt': None,
                          'recognition': {key: '' for key in ('model_name', 'model_id', 'connection_label', 'engine',
                                                               'completed_at', 'destination', 'method')} | {'unavailable': True}})
    return shown, len(earlier) - len(shown)


class _NotChecked(Exception):
    """An original that cannot be compared within the limits: it is not said to be changed or unchanged."""


def _clock():
    """The run summary's clock: monotonic time, one place to read it."""
    return time.monotonic()


def _bounded_fingerprint(store, path, limit, deadline=None):
    """SHA-256 of an original read on the descriptor it was opened by, and the bytes read. More than `limit` bytes, a
    file that changes while it is read, or a `deadline` (on `_clock`) passed between chunks or after the last read, is
    _NotChecked. OSError and RecordError are the original's absence. Without a deadline, time does not limit it."""
    late = (lambda: False) if deadline is None else (lambda: _clock() > deadline)
    with store.opened(path) as (fd, seen):
        if seen.st_size > limit:
            raise _NotChecked
        digest, total = hashlib.sha256(), 0
        while chunk := os.read(fd, min(HASH_CHUNK, limit - total + 1)):
            total += len(chunk)
            if total > limit or late():
                raise _NotChecked
            digest.update(chunk)
        if late():
            raise _NotChecked
        after = os.fstat(fd)
        if total != seen.st_size or (after.st_size, after.st_mtime_ns) != (seen.st_size, seen.st_mtime_ns):
            raise _NotChecked
    return digest.hexdigest(), total


class TaskRecordViews:
    """The record verbs over the store and access check already established by the runner."""

    def __init__(self, place, store, tasks, watch, review=None):
        self.place, self.store, self.tasks, self._watch = place, store, tasks, watch
        self._review = review

    def archiveItems(self, offset=0, tag=None, kinds=None):
        """Bounded accepted-record previews, filtered by category and kinds as a saved gallery names them.

        Person tags also match canonically equivalent spellings. The reply keeps the stored spelling and marks
        the person's own tags in `person`.
        """
        if type(offset) is not int or offset < 0 or tag is not None and (not isinstance(tag, str) or len(tag) > 200):
            raise TaskError('Choose a page and category.')
        if kinds is not None and (not isinstance(kinds, list) or not kinds or any(kind not in KIND_EXTENSIONS for kind in kinds)):
            raise TaskError('Choose a kind of file.')
        person_tag = person_tag_identity(tag) if tag else None
        items, categories, unreadable, used = [], set(), 0, 16384 + 128 * 1204
        limited = False
        next_offset = None
        for index, row in enumerate(self.store.rebuild()):
            if index < offset:
                continue
            self._watch()
            if index - offset >= RECORD_SCAN_PAGE or len(items) >= 40:
                next_offset = index
                break
            if not hasattr(row, 'path'):
                unreadable += 1
                continue
            all_tags = dict.fromkeys([*row.tags, *row.machine_tags])
            tags = []
            tags_limited = False
            for value in all_tags:
                if len(value) > 200:
                    tags_limited = limited = True
                    continue
                if len(categories) < 128 or value in categories:
                    categories.add(value)
                else:
                    limited = True
                if len(tags) < 64:
                    tags.append(value)
                else:
                    tags_limited = True
            if kinds and row.kind not in kinds:
                continue
            if person_tag is not None and tag not in all_tags and not any(
                person_tag_identity(value) == person_tag for value in row.tags
            ):
                continue
            item = {'path': row.path, 'kind': row.kind, 'tags': tags, 'tagsLimited': tags_limited,
                    'person': [value for value in tags if value in row.tags],
                    'description': row.machine.get('description', '')[:2000]}
            size = _json_bytes(item)
            if used + size > RECORD_PAGE_BYTES:
                next_offset = index
                break
            items.append(item)
            used += size
        return {'items': items, 'categories': sorted(categories), 'categoriesLimited': limited,
                'nextOffset': next_offset, 'unreadable': unreadable}

    def reviewCount(self, taskId):
        """Count the pending proposals of a Read text task from its current canonical records."""
        if self.tasks.get(taskId)['output']['kind'] != 'read_text':
            raise TaskError('Choose a Read text task.')
        with task_ledger.review_count_snapshot(self.place.vault_id) as current:
            if not current():
                self._watch()
                return {'waitingTotal': None}
            facts, problems = self._review.read(self.store, self._watch, may_prune=current)
            total = None if problems else sum(number for row in facts for task, number in row.pending if task == taskId)
            self._watch()
            return {'waitingTotal': total if current() else None}

    def reviewItems(self, taskId, offset=0):
        reading = self.tasks.get(taskId)['output']['kind'] == 'read_text'
        if not reading:
            return self._review_items(taskId, offset)
        # Even a short first page can look complete while a worker is writing records.
        with task_ledger.review_count_snapshot(self.place.vault_id) as current:
            result = self._review_items(taskId, offset)
            complete = offset == 0 and result['nextOffset'] is None and not result['unreadable']
            result['waitingTotal'] = len(result['items']) + len(result['blocked']) if complete and current() else None
            return result

    def _review_items(self, taskId, offset):
        """At most 20 candidates/512 KiB; an explicit cursor also advances within a record.

        Cursor revision/path pin the intra-record position. A changed record requires refresh,
        rather than silently skipping a newly pending candidate after a decision or external edit.
        """
        cursor = offset if isinstance(offset, dict) else None
        if cursor is not None:
            if (set(cursor) != {'record', 'proposal', 'path', 'revision'}
                    or any(type(cursor[k]) is not int or cursor[k] < 0 for k in ('record', 'proposal'))
                    or not isinstance(cursor['path'], str) or len(cursor['path']) > 4096
                    or not isinstance(cursor['revision'], str) or len(cursor['revision']) != 64):
                raise TaskError('Choose a page of results. Refresh the results.')
            start, proposal_start = cursor['record'], cursor['proposal']
        elif type(offset) is int and offset >= 0:
            start, proposal_start = offset, 0
        else:
            raise TaskError('Choose a page of results.')
        items, blocked, unreadable, used, count = [], [], 0, 16384, 0
        next_offset = None
        found_cursor = cursor is None
        for index, row in enumerate(self.store.rebuild()):
            if index < start:
                continue
            self._watch()
            if index - start >= RECORD_SCAN_PAGE or count >= 20:
                next_offset = index
                break
            if not isinstance(row, IndexRow):
                if index == start and cursor:
                    raise TaskError('The record changed. Refresh the results.')
                unreadable += 1
                continue
            try:
                record = self.store.load(row.path)
            except (RecordError, OSError):
                record = None
            if index == start and cursor:
                if record is None or row.path != cursor['path'] or record._base != cursor['revision']:
                    raise TaskError('The record changed. Refresh the results.')
                found_cursor = True
            if record is None:
                unreadable += 1
                continue
            proposals = [p for p in record.pending_proposals() if record._task_of(p) == taskId]
            begin = proposal_start if index == start else 0
            for position in range(begin, len(proposals)):
                proposal = proposals[position]
                here = {'record': index, 'proposal': position, 'path': row.path, 'revision': record._base}
                if count >= 20:
                    next_offset = here
                    break
                item = _review_item(record, row.path, proposal)
                size = _json_bytes(item)
                if size > REVIEW_CANDIDATE_BYTES:
                    refusal = {'path': row.path, 'proposalId': proposal['id'], 'revision': record._base, 'reason': REVIEW_TOO_LARGE}
                    size = _json_bytes(refusal)
                    target, value = blocked, refusal
                else:
                    target, value = items, item
                if used + size > RECORD_PAGE_BYTES:
                    next_offset = here
                    break
                target.append(value)
                used += size
                count += 1
            if next_offset is not None:
                break
        if not found_cursor:
            raise TaskError('The record changed. Refresh the results.')
        return {'items': items, 'blocked': blocked, 'nextOffset': next_offset, 'unreadable': unreadable}

    def decideProposal(self, taskId, path, proposalId, action, revision, text=None):
        """Use existing optimistic record writes; bind the decision to task, source and proposal."""
        self.tasks.get(taskId)
        if action not in ('accept', 'edit', 'reject') or not isinstance(path, str) or not isinstance(proposalId, str):
            raise TaskError('Choose a proposal and a review action.')
        if action == 'edit' and (not isinstance(text, str) or not text.strip() or len(text) > 32000):
            raise TaskError('Edited text must contain 1 to 32,000 characters.')
        record = self.store.load(path)
        if record is not None and (not isinstance(revision, str) or record._base != revision):
            raise TaskError('The record changed since it was shown. Refresh before deciding.')
        proposal = next((p for p in record.pending_proposals() if p['id'] == proposalId and record._task_of(p) == taskId), None) if record else None
        if proposal is None:
            raise TaskError('This proposal changed or was already reviewed. Refresh the results.')
        if action != 'reject':
            review = _review_item(record, path, proposal)
            provenance = review['proposals'][0].get('recognition')
            if isinstance(provenance, dict) and provenance.get('unavailable'):
                raise TaskError('This reading is unavailable. Run Read text again to make a new proposal.')
            if _json_bytes(review) > REVIEW_CANDIDATE_BYTES:
                raise TaskError(REVIEW_TOO_LARGE)
        reading = is_reading_field(proposal['field']) and isinstance(proposal.get('recognition'), dict)
        if reading and action == 'edit':
            raise TaskError('Accept the reading as shown or discard it.')
        if reading and action == 'reject':
            self._watch()
            record.reject_proposal(proposalId)
            self.store.save(record, self._watch)
            from .recognition_storage import forget_discarded_body
            forget_discarded_body(record, proposal)
            return {'saved': True}
        identity = self.store.identify(path)
        expected = proposal['recognition'].get('source_revision') if reading else record.meta['fingerprint']
        if identity.fingerprint != expected or proposal['input_digest'] != identity.fingerprint:
            raise TaskError('The original changed. This proposal cannot be accepted or edited.')
        if reading:
            self._watch()
            active = ((record.machine_entry(proposal['field']) or {}).get('active') or {}).get('id')
            if active != proposal.get('expected_active'):
                raise TaskError('The accepted reading changed. Run Read text again before replacing it.')
        if action == 'edit':
            record.edit_proposal(proposalId, text)
        elif action == 'accept':
            record.accept_proposal(proposalId)
        else:
            record.reject_proposal(proposalId)
        def still_current():
            self._watch()
            if self.store.identify(path).fingerprint != identity.fingerprint:
                raise TaskError('The original changed during review. Refresh the results.')
        self.store.save(record, still_current)
        indexed = indexes.refresh_record_item(self.place.vault_id, self.store, path)
        return {'saved': True, 'indexPending': not indexed} if reading else {'saved': True}

    def importPageXml(self, path=None, xml=None):
        check_rel(path)
        return page_xml_import.import_page_xml(self.store, path, xml, self._watch)

    def decidePageXml(self, path=None, proposalId=None, action=None, revision=None):
        self._item_path(path)
        return page_xml_import.decide_page_xml(self.store, self.place.vault_id, path, proposalId, action, revision, self._watch)

    # -- saved organisation (organisation_store.py): galleries, playlists and links, and a person's categories
    def _organisation(self):
        return Organisation(self.store, self.place.members, lambda path: indexes.refresh_record_item(self.place.vault_id, self.store, path))

    def organisations(self):
        return self._organisation().list()

    def saveOrganisation(self, entry=None, revision=None):
        return self._organisation().save(entry, revision)

    def removeOrganisation(self, id=None, revision=None):  # noqa: A002 - the window's name for it
        return self._organisation().remove(id, revision)

    def setCategories(self, path=None, tags=None, revision=None):
        return self._organisation().set_categories(path, tags, revision)

    # -- what Files shows of an item: its record, read only and bounded. Accepted model entries, waiting
    # proposals, the person's tags and notes and the models' tags stay apart, in the record's own words.
    def _item_path(self, path):
        """A vault path the window named, in one of the folders main says this vault holds, here or away."""
        if not isinstance(path, str) or len(path) > MAX_ITEM_PATH:
            raise TaskError(OUTSIDE)
        try:
            parts = check_rel(path)
            check_rel('/'.join(parts[1:]) or '.')    # nothing reserved one segment down, inside the folder
        except ContainmentError:
            raise TaskError(OUTSIDE) from None
        if len(parts) < 2 or parts[0] not in self.place.members:
            raise TaskError(OUTSIDE)
        return parts

    def _original_state(self, path, parts, record):
        """(available | missing | changed | away, checked). An away folder's original is not reached. A present one
        is compared with its record on the descriptor it was opened by, at most FINGERPRINT_LIMIT bytes: one that is
        larger, or changes while it is read, is reported as found and not checked."""
        if parts[0] not in self.store.folders:
            return 'away', False, None
        try:
            if record is None:
                with self.store.opened(path):
                    return 'available', True, None
            digest, _read = _bounded_fingerprint(self.store, path, FINGERPRINT_LIMIT)
        except _NotChecked:
            return 'available', False, None
        except (OSError, RecordError):
            return 'missing', True, None
        return ('available' if digest == record.meta.get('fingerprint') else 'changed'), True, digest

    def itemRecord(self, path=None, page=None):
        """One item's record, as the Files inspector shows it. An original that is gone still has its record."""
        parts = self._item_path(path)
        kind = kind_for(parts[-1])
        if kind is None:
            raise TaskError(NOT_READ)
        if page is not None and (kind != 'pdf' or type(page) is not int or not 1 <= page <= 10_000):
            raise TaskError('Choose a PDF page.')
        try:
            record = self.store.load(path)
        except (RecordError, OSError):
            raise TaskError(RECORD_UNREADABLE) from None
        cut = [False]

        def capped(value, limit=ITEM_TEXT):
            text = value if isinstance(value, str) else ''
            if len(text) > limit:
                cut[0] = True
            return text[:limit]

        def tag_list(values):
            kept = []
            for value in values:
                if not isinstance(value, str) or len(value) > MAX_TAG_CHARS or len(kept) >= ITEM_TAGS:
                    cut[0] = True
                    continue
                kept.append(value)
            return kept

        entries = _entries(record)
        accepted = []
        original, checked, digest = self._original_state(path, parts, record)
        for name, entry in entries.items():
            active = entry['active']
            reading = is_reading_field(name) and isinstance(active.get('recognition'), dict)
            if reading and name != reading_field(page):
                continue
            if reading:
                active = record.reading_value(active)
            if len(accepted) >= ITEM_FIELDS:
                cut[0] = True
                break
            accepted.append({'field': READ_TEXT if reading else name, 'text': capped(active.get('text'), MAX_RECOGNITION_TEXT if reading else ITEM_TEXT), 'model': capped(active.get('model'), 200),
                             'provider': capped(active['provider'], 200) if isinstance(active.get('provider'), str) else None,
                             'instructionVersion': capped(active.get('instruction_version'), 200), 'generatedAt': capped(active.get('generated_at'), 40)})
            if reading:
                provenance = active['recognition']
                accepted[-1]['recognition'] = {
                    key: capped(provenance.get(key), 200)
                    for key in ('engine', 'model_id', 'model_name', 'connection_label', 'instruction_revision', 'completed_at', 'destination', 'method')
                } | {key: capped(provenance.get(key), 200) or None for key in ('model_version', 'engine_version')}
                accepted[-1]['recognition'].update(record_entry=capped(active.get('id'), 80),
                                                   page=page_of_field(name),
                                                   stale=digest != provenance.get('source_revision') if digest else None)
                layout = provenance.get('layout')
                if isinstance(layout, dict) and _json_bytes(layout) <= RECORD_PAGE_BYTES:
                    accepted[-1]['recognition']['layout'] = layout
                if provenance.get('unavailable'):
                    accepted[-1]['recognition']['unavailable'] = True
                accepted[-1]['acceptedAt'] = _stamp(active.get('accepted_at'))
                accepted[-1]['earlier'], accepted[-1]['earlierMore'] = _earlier(record, name, active, capped)
        machine_tags = dict.fromkeys(tag for entry in entries.values() for tag in (((entry or {}).get('active') or {}).get('tags') or ()))
        # Which tasks the waiting proposals came from, most first, so a link to review can open the right queue.
        # A proposal with no task is counted in `pending` only.
        pending = record.pending_proposals() if record else []
        by_task = Counter(p['task'] for p in pending if isinstance(p.get('task'), str) and 0 < len(p['task']) <= 200)
        reading_tasks = {p.get('task') for p in pending if p.get('recognition') and isinstance(p.get('task'), str)}
        pending_tasks = [{'taskId': task, 'count': n} | ({'reading': True} if task in reading_tasks else {})
                         for task, n in by_task.most_common(ITEM_FIELDS)]
        active = (entries.get('transcript') or {}).get('active') or {}
        transcript = active.get('text')
        from .timed_transcript import MAX_TEXT, cues_of
        timed = (record is not None and record.meta['kind'] in ('audio', 'video')
                 and active.get('input_digest') == record.meta['fingerprint']
                 and original != 'changed' and (checked or original in ('away', 'missing'))
                 and isinstance(transcript, str) and len(transcript) <= MAX_TEXT and cues_of(transcript))
        if details := page_xml_import.display_details((entries.get(READ_TEXT, {}).get('active') or {}).get('page_xml')):
            for entry in accepted:
                if entry['field'] == READ_TEXT and 'recognition' in entry:
                    entry['pageXml'] = details
                    break
        imported = page_xml_import.proposal_of(record)
        import_view = None
        if imported:
            info = page_xml_import.saved_recognition(imported) or {}
            import_view = {
                'id': imported['id'], 'text': capped(imported.get('text'), MAX_RECOGNITION_TEXT),
                'recognition': {key: info.get(key) for key in ('engine', 'model_id', 'engine_version', 'model_version',
                                                              'method', 'completed_at', 'destination')}
                               | {'instruction_revision': info.get('instruction_revision') or ''},
                'details': page_xml_import.display_details(imported.get('page_xml')),
                'activeChanged': imported.get('expected_active') != (entries.get(READ_TEXT, {}).get('active') or {}).get('id'),
            }
        return {'transcript': {'text': transcript, 'model': capped(active.get('model'), 200)} if timed else None,
                'path': path, 'kind': kind, 'original': original, 'checked': checked,
                'accepted': accepted, 'pending': len(pending), 'pendingTasks': pending_tasks,
                'tags': {'person': tag_list(record.tags if record else ()), 'machine': tag_list(machine_tags)},
                'notes': capped(record.notes if record else ''), 'revision': record._base if record else None, 'shortened': cut[0],
                # What the record knows the original by: a saved playlist moment or link names the same fingerprint, so
                # the window can tell an anchor made on other bytes from one made on these (organisation_store.py).
                'fingerprint': record.meta['fingerprint'] if record else None,
                **({'pageXmlProposal': import_view} if import_view else {})}

    def recordStates(self, paths=None):
        """For gallery captions: which fields each item's record has accepted, and how many results wait.
        An item whose record cannot be read is left out, so its caption claims nothing."""
        if not isinstance(paths, list) or len(paths) > MAX_STATES:
            raise TaskError(f'Choose at most {MAX_STATES} items.')
        for path in paths:
            self._item_path(path)
        states = {}
        for path in dict.fromkeys(paths):
            if kind_for(path.rsplit('/', 1)[-1]) is None:
                continue
            try:
                record = self.store.load(path)
            except (RecordError, OSError):
                continue
            states[path] = {'fields': list(dict.fromkeys(READ_TEXT if is_reading_field(field) else field for field in _entries(record)))[:ITEM_FIELDS], 'pending': len(record.pending_proposals()) if record else 0}
        return states

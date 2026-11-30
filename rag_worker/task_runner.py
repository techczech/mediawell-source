"""Dispatch task verbs against the vault and folders granted by main."""

from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from . import task_execution, task_run_control, transcript_import
from .desktop_config import DesktopError
from .exact_text import record_says
from .recognition import READ_TEXT, reading_citation
from .task_embedding import same_original, still_reachable, still_said
from .task_records import TaskRecordViews
from .task_reports import TaskReceipts
from .task_scope import readable
from .task_store import TaskError, TaskStore
from .vault_index import SearchGuard, VaultNotOpen, indexes
from .vault_record import ConflictError, CorruptRecord, FutureSchema, RecordError, RecordFull, RecordStore

# Record reads: they take the record folder and the stored folder ids, and reach an original only in a folder that is here.
# Saved organisation is kept in the record folder, so it goes the same way: a gallery stays readable, and can be
# changed, while one of the vault's folders is away (organisation_store.py).
ORGANISE_VERBS = frozenset({'organisations', 'saveOrganisation', 'removeOrganisation', 'setCategories'})
ITEM_RECORD_VERBS = frozenset({'itemRecord', 'recordStates'})
RECORD_VERBS = ITEM_RECORD_VERBS | ORGANISE_VERBS | {'decidePageXml', 'previewTranscripts', 'acceptTranscript'}


@dataclass(frozen=True)
class Place:
    """Where a vault's files are, as main re-checked them just now."""
    vault_id: str
    record: dict | None         # path, device, inode; absent only for kept item reads
    folders: tuple              # id, path, device, inode
    epoch: int = 0              # main's count of access changes, when it looked
    members: tuple = ()         # record reads only: the ids of every folder stored in the vault, away or not


def place_from(value):
    return Place(value['vault_id'], value['record'], tuple(value['folders']), value.get('epoch', 0))


# The newest access change main has announced, per vault. A place older than that was looked up
# before the change and is refused. It lasts as long as this engine: a stale call dies with it.
_fences = {}


def stop_worker(manager, vault_id):
    """Ends this vault's job, if it has one. Returns only when the worker's whole process group
    has gone, and raises otherwise, so a release is never reported early."""
    if manager.busy() and manager.job().get('task_vault_id') == vault_id:
        manager.stop()


def revoke(manager, vault_id, epoch):
    """A folder or the record folder of this vault changed: no task starts from what main knew
    before, and any running on it stops."""
    _fences[vault_id] = max(epoch, _fences.get(vault_id, 0))
    try:
        indexes.revoke_review_counts(vault_id)
    finally:
        stop_worker(manager, vault_id)


def _same(store, expected, folder=None):
    device, inode = store.identity_of(folder)
    if (str(device), str(inode)) != (expected['device'], expected['inode']):
        raise DesktopError('A vault folder changed. Open the vault again.')


def _checked_store(place):
    """The vault's record store, proven to be the folders main checked. The caller closes it."""
    try:
        store = RecordStore.for_vault(place.record['path'], {folder['id']: folder['path'] for folder in place.folders},
                                      beside_folders=[folder['id'] for folder in place.folders if folder.get('placement') == 'beside'])
    except (OSError, RecordError):
        raise DesktopError('The record folder or a vault folder is not available.') from None
    try:
        _same(store, place.record)
        for folder in place.folders:
            _same(store, folder, folder['id'])
    except BaseException:
        store.close()
        raise
    return store


@contextmanager
def record_store(place):
    """For a record read: the record folder main checked, and the vault folders that are here now, possibly none.
    With none, the store holds the record folder alone, so no original can be reached through it."""
    if place.record is None:
        roots = {folder['id']: Path(folder['path']) for folder in place.folders}
        try:
            store = RecordStore.for_kept_reads(roots)
        except (OSError, RecordError):
            raise DesktopError('A kept folder is not available.') from None
        try:
            for folder in place.folders:
                _same(store, folder, folder['id'])
        except BaseException:
            store.close()
            raise
    elif place.folders:
        store = _checked_store(place)
    else:
        try:
            store = RecordStore(Path(place.record['path']).resolve(strict=True), None, False, {})
        except (OSError, RecordError):
            raise DesktopError('The record folder is not available.') from None
        try:
            _same(store, place.record)
        except BaseException:
            store.close()
            raise
    try:
        with indexes.using(place.vault_id):
            yield store
    finally:
        store.close()


@contextmanager
def vault_store(place, *, review=None):
    """The vault's record store, proven to be the folders main checked, and its index in scope."""
    store = _checked_store(place)
    try:
        with indexes.using(place.vault_id, review=review):
            yield store
    finally:
        store.close()


def find_places(places, query=None, picture=None, *, kinds=None, limit=8):
    """A search from main, across the places it re-checked just now. The folders named there are the grant: an item
    outside them is not found, and a vault whose place has been fenced since gives nothing. It holds no lock."""
    return _guarded(places, lambda store, hit, paths: still_reachable(store, hit, paths),
                    lambda guards: indexes.find(guards, query, picture, kinds=kinds, limit=limit))


def find_words(places, query, *, kinds=None, limit=8):
    """Exact words, with the same grant as `find_places`. Each vault's records are brought up to date first, and a
    result goes back only while what it was found in still stands (`_words_reachable`)."""
    return _guarded(places, _words_reachable, lambda guards: indexes.find_words(guards, query, kinds=kinds, limit=limit), prepare=indexes.sync_records)


def _words_reachable(store, hit, paths):
    """A catalogue's passage as `find` holds it. A place also while its transcript still says it. A record's text
    while its record says it about the original as it is now: a replaced original is not what the record describes."""
    source = hit['match']['source']
    try:
        if source == 'passage':
            return still_reachable(store, hit, paths)
        if source == 'place':
            return still_reachable(store, hit, paths) and still_said(store, hit)
        if not (hit['path'].split('/')[0] in store.folders and readable(hit['path'])):
            return False
        record = store.load(hit['path'])
        if record is None or not record_says(record, hit):
            return False
        if source == f'record:{READ_TEXT}':
            citation = reading_citation(hit.get('_anchor', ''))
            if citation is None or not same_original(store, hit['path'], citation[2]):
                return False
            current = store.load(hit['path'])
            return current is not None and record_says(current, hit)
        return same_original(store, hit['path'], record.meta['fingerprint'])
    except (OSError, RecordError):
        return False


def _guarded(places, reachable, search, prepare=None):
    stores, away = {}, []
    guards = []
    try:
        for place in places:
            try:
                stores[place.vault_id] = store = _checked_store(place)
            except (DesktopError, RecordError, OSError):
                away.append({'vault_id': place.vault_id, 'searched': False, 'message': 'The folders of this vault are not available.'})
                continue
            records_current = prepare is None or prepare(place.vault_id, store)
            paths = tuple(folder['path'] for folder in place.folders)
            guards.append(SearchGuard(place.vault_id, tuple(folder['id'] for folder in place.folders),
                                      lambda hit, store=store, paths=paths: reachable(store, hit, paths),
                                      lambda place=place: place.epoch >= _fences.get(place.vault_id, 0),
                                      records_current=records_current))
        found = search(guards)
    finally:
        for store in stores.values():
            store.close()
    return found | {'vaults': found['vaults'] + away}


def run_job(request, cancelled, update, revoked=lambda: False):
    """The worker's side, under the job leases. Its catalogue stays the engine's; only this
    vault's index and record are written."""
    place = place_from(request['place'])
    indexes.open(place.vault_id, worker=True)
    work = task_execution.prepare_send if request.get('prepare') else task_execution.run_items
    with vault_store(place) as store:
        from .task_ledger import run
        admitted = run(request['run_id'])
        if admitted is None or admitted['plan'].get('vault_id') != place.vault_id:
            return
        work(store, request['run_id'], cancelled, update, revoked)


def _watch(place, review=None):
    """For a walk of the folders outside the control lock: it ends when access to them changes."""
    if place.epoch < _fences.get(place.vault_id, 0) or (review is None and place.vault_id not in indexes.opened()):
        raise TaskError("This vault's folders changed. Try again.")
    if review is not None:
        review.watch()


VERBS = {'archiveItems': ('offset', 'tag', 'kinds'), 'reviewItems': ('taskId', 'offset'), 'reviewCount': ('taskId',), 'decideProposal': ('taskId', 'path', 'proposalId', 'action', 'revision', 'text'), 'list': (), 'get': ('taskId',), 'create': ('spec',), 'edit': ('taskId', 'changes'), 'run': ('taskId', 'runId', 'sampleRunId'),
         'sample': ('taskId', 'candidates', 'sampleTarget'), 'status': ('runId',), 'pause': ('runId',), 'stop': ('runId', 'keepComparison'),
         'failures': ('runId', 'offset', 'reason'), 'failureReasons': ('runId',), 'outstandingFailures': ('taskId', 'offset', 'reason'), 'outstandingReasons': ('taskId',), 'retryItems': ('taskId', 'runId', 'paths'), 'askRetry': ('taskId', 'runId', 'paths'),
         'runItems': ('runId', 'offset'), 'runSummary': ('runId',), 'sampleResults': ('runId',), 'coverage': (), 'receipt': ('taskId',), 'receipts': (), 'reask': ('taskId', 'path'),
         'timeRange': ('taskId', 'scope', 'model'), 'tick': ('idleSeconds',), 'models': ('kind',),
         'askRun': ('taskId', 'runId', 'sampleRunId'), 'askSample': ('taskId', 'candidates', 'sampleTarget'), 'askStatus': ('runId',), 'grantSend': ('runId', 'nonce'), 'cancelSend': ('runId',), 'endQuestion': ('runId', 'cause'),
         'searchPlan': (), 'searchReadiness': (), 'searchCoverage': (), 'makeSearchable': (), 'askRebuild': (), 'rebuildIndex': ('nonce',),
         'itemRecord': ('path', 'page'), 'recordStates': ('paths',),
         'organisations': (), 'saveOrganisation': ('entry', 'revision'), 'removeOrganisation': ('id', 'revision'), 'setCategories': ('path', 'tags', 'revision')}
VERBS.update(previewTranscripts=('rows',), acceptTranscript=('row', 'approval'))
VERBS.update(importPageXml=('path', 'xml'), decidePageXml=('path', 'proposalId', 'action', 'revision'))
# These reads do not admit work. Folder walks and readiness hold no control lock (browse_api).
READ_ONLY_VERBS = frozenset({'previewTranscripts', 'reviewCount', 'searchPlan', 'searchReadiness', 'searchCoverage', 'itemRecord', 'recordStates', 'runItems', 'runSummary', 'organisations', 'failureReasons', 'outstandingFailures', 'outstandingReasons', 'receipt', 'receipts'})


def handle(manager, place, verb, args, *, cancelled=lambda: False):
    """One verb from main. The vault must be open; a task never reaches beyond this vault's place."""
    if verb not in VERBS or not set(args) <= set(VERBS[verb]):
        raise TaskError('This is not something a task can do.')
    if place.epoch < _fences.get(place.vault_id, 0):
        raise TaskError("This vault's folders changed. Try again.")
    record_read = verb in RECORD_VERBS
    if record_read != bool(place.members) or record_read and not {folder['id'] for folder in place.folders} <= set(place.members):
        raise TaskError('This is not something a task can do.')
    if place.record is None and (verb not in ITEM_RECORD_VERBS or not place.folders or
                                 any(folder.get('placement') != 'beside' for folder in place.folders)):
        raise TaskError('The record folder is not connected.')
    try:
        review = indexes.review_access(place.vault_id) if verb in ('reviewCount', 'coverage') else None
        with (record_store(place) if record_read else vault_store(place, review=review)) as store:
            def watch():
                if cancelled():
                    raise TaskError('The count was cancelled.')
                _watch(place, review)
            if verb == 'previewTranscripts':
                return transcript_import.preview(store, place, args.get('rows'), watch)
            if verb == 'acceptTranscript':
                return transcript_import.accept(store, place, args.get('row'), args.get('approval'), watch)
            if record_read or verb in ('archiveItems', 'reviewItems', 'reviewCount', 'decideProposal', 'importPageXml'):
                target = TaskRecordViews(place, store, TaskStore(store), watch, review)
            elif verb in ('receipt', 'receipts'):
                target = TaskReceipts(place, store, TaskStore(store), watch)
            else:
                target = task_run_control.TaskRuns(place, store, manager, watch, review)
            return getattr(target, verb)(**args)
    except VaultNotOpen as error:
        raise TaskError(str(error)) from None
    except ConflictError:
        if verb == 'importPageXml':
            raise TaskError("This picture's record changed on disk. Try the import again.") from None
        raise TaskError('Your tasks changed on disk. Try again.') from None
    except (CorruptRecord, FutureSchema):
        raise TaskError('Your saved tasks could not be read. MultiWell has not changed them.') from None
    except (OSError, RecordError) as error:
        if verb in ('importPageXml', 'decidePageXml') and isinstance(error, RecordFull):
            raise TaskError('The record for this picture is full.') from None
        raise TaskError('The record folder could not be used. Check that its disk is connected.') from None

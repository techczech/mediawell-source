"""Desktop-only browse routes: a main-only control group and reference-only reads.

`/api/browse-control/*` admits or revokes folder grants. Besides the ordinary engine
authentication it requires the per-engine control capability that the Electron main
process generated for this engine (SESSION_SEARCH_BROWSE_CONTROL). The capability is
removed from this process's environment at import, so no worker or tool inherits it.
Without a well-formed capability every grant is refused; all other routes keep working.
`/api/browse/*` accepts only issued opaque references, never a path. Accompanying-text links
(browse_associations) join two issued references on an explicit confirmation and last only
as long as this engine and both folders' grants; they are not remembered.
Previews are cached in this engine's memory only; engine start touches no cache files.
"""
import asyncio
import base64
from contextlib import nullcontext
import hmac
import os
import re
import threading

from fastapi import APIRouter, HTTPException, Path, Query, Request
from fastapi.responses import Response
from starlette.concurrency import run_in_threadpool
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictStr, ValidationError, model_validator

from . import kept_copy as copies
from .browse_workspaces import WorkspaceOperations, RememberRequest, ViewRequest
from .storage import DATA
from .browse_associations import TextAssociations
from .browse_locations import BrowseError, LocationRegistry, PAGE_DEFAULT, PAGE_MAX
from .browse_sources import BrowseSources, READ_MAX_BYTES
from .document_derived import Conversions
from .vault_index import VaultNotOpen, indexes

CONTROL_HEADER = 'x-mediawell-browse-control'
_capability = os.environ.pop('SESSION_SEARCH_BROWSE_CONTROL', '')
CONTROL = _capability if re.fullmatch(r'[0-9a-f]{64}', _capability) else None
del _capability
MAX_BODY_BYTES = 128 * 1024
MAX_TASK_BYTES = 8 * 1024 * 1024  # a task's selection names its items; the most a tasks file holds
ID = r'^[0-9a-f]{32}$'
REVISION = r'^[0-9a-f]{64}$'
CURSOR = r'^[0-9a-f]{40}$'

registry = LocationRegistry(import_root=os.environ.get('SESSION_SEARCH_IMPORT_ROOT') or None)
sources = BrowseSources(registry, ffprobe=os.environ.get('SESSION_SEARCH_FFPROBE') or None)
associations = TextAssociations(registry, sources)
conversions = Conversions(registry)
workspaces = WorkspaceOperations(DATA, registry, associations)
control = APIRouter(prefix='/api/browse-control')
router = APIRouter(prefix='/api/browse')


def close():
    copies.jobs.close()  # first: the app allows the whole engine 10 seconds, and a conversion may use them all
    conversions.close()
    workspaces.close()
    associations.clear()
    registry.close()
    sources.close()


def _refuse(error):
    raise HTTPException(error.status, error.detail) from None


async def _bounded(request, limit=MAX_BODY_BYTES):
    if len(await request.body()) > limit:
        raise HTTPException(413, 'Request is too large.')


async def _body(request, model, limit=MAX_BODY_BYTES):
    await _bounded(request, limit)
    try:
        return model.model_validate_json(await request.body())
    except ValidationError:
        raise HTTPException(422, 'Invalid request. Check the selected values and retry.') from None


def _authorised(request):
    supplied = request.headers.get(CONTROL_HEADER, '')
    if CONTROL is None or not supplied or not hmac.compare_digest(supplied.encode(), CONTROL.encode()):
        raise HTTPException(403, 'Folder access is available only from the MultiWell app.')


class RecordPlace(BaseModel):
    model_config = ConfigDict(extra='forbid')
    path: StrictStr = Field(min_length=2, max_length=1023)
    device: StrictStr = Field(pattern=r'^[0-9]{1,20}$')
    inode: StrictStr = Field(pattern=r'^[0-9]{1,20}$')


class VaultPlace(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: StrictStr = Field(pattern=ID)
    folder: StrictStr = Field(pattern=ID)
    record: RecordPlace


class GrantRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    path: StrictStr = Field(min_length=2, max_length=1023)
    device: StrictStr = Field(pattern=r'^[0-9]{1,20}$')
    inode: StrictStr = Field(pattern=r'^[0-9]{1,20}$')
    pool: Literal['window', 'vault'] = 'window'
    # Vault pool only, and required there: main's one-use id for cancelling this grant.
    operationId: StrictStr | None = Field(default=None, pattern=ID)
    # Vault pool only: which vault's folder this is, so what is made of its files goes under its record.
    vault: VaultPlace | None = None
    sidecars: bool = False


class RevokeRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    locationId: StrictStr = Field(pattern=ID)


class CancelRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    operationId: StrictStr = Field(pattern=ID)


class VaultIndexRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    vaultId: StrictStr = Field(pattern=ID)


# Main opens a vault's index with its folders. The index lives in the app's own data and is
# named by the vault id alone, so these routes take no path.
@control.post('/index-open')
async def index_open(request: Request):
    _authorised(request)
    body = await _body(request, VaultIndexRequest)
    from .desktop_api import safe_control
    # A reopen must wait for index-close to stop the previous worker before sweeping.
    await run_in_threadpool(safe_control, lambda: indexes.open(body.vaultId))
    return {'vaultId': body.vaultId, 'open': True}


@control.post('/index-close')
async def index_close(request: Request):
    _authorised(request)
    body = await _body(request, VaultIndexRequest)
    from .desktop_api import manager, safe_control
    from .task_runner import stop_worker

    def close():
        # Under the control lock, so a task verb is either finished or will find the vault closed.
        indexes.close(body.vaultId)
        stop_worker(manager, body.vaultId)
    await run_in_threadpool(safe_control, close)
    return {'vaultId': body.vaultId, 'open': False}


class TaskRevokeRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    vaultId: StrictStr = Field(pattern=ID)
    epoch: int = Field(ge=1)


# A folder of a vault that stays open has gone or changed. The answer means no task still reads it.
@control.post('/task-revoke')
async def task_revoke(request: Request):
    _authorised(request)
    body = await _body(request, TaskRevokeRequest)
    from .desktop_api import manager, safe_control
    from .task_runner import revoke
    await run_in_threadpool(safe_control, lambda: revoke(manager, body.vaultId, body.epoch))
    return {'vaultId': body.vaultId, 'revoked': True}


class TaskFolder(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: StrictStr | None = Field(default=None, pattern=ID)
    path: StrictStr = Field(min_length=2, max_length=1023)
    device: StrictStr = Field(pattern=r'^[0-9]{1,20}$')
    inode: StrictStr = Field(pattern=r'^[0-9]{1,20}$')
    placement: Literal['beside'] | None = None


class KeptCopyIdentity(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: StrictStr = Field(pattern=ID)
    device: StrictStr = Field(pattern=r'^[0-9]{1,20}$')
    inode: StrictStr = Field(pattern=r'^[0-9]{1,20}$')


class KeptCopyRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    operation: Literal['plan', 'start', 'status', 'pause', 'library-records',
                       'update-plan', 'update', 'remove-check', 'remove', 'storage', 'sweep']
    source: RecordPlace | None = None
    support: RecordPlace | None = None
    id: StrictStr | None = Field(default=None, pattern=ID)
    kept: KeptCopyIdentity | None = None
    checkEveryFile: StrictBool = False
    registered: list[Annotated[StrictStr, Field(pattern=ID)]] | None = Field(default=None, max_length=256 * 64)


@control.post('/kept-copy')
async def kept_copy(request: Request):
    _authorised(request)
    body = await _body(request, KeptCopyRequest, 600_000)  # up to 256 vaults with 64 kept folders each
    cancelled = threading.Event()

    def watch():
        if cancelled.is_set():
            raise copies.CopyError('Update planning was cancelled.')

    def dispatch():
        if body.operation == 'status' and body.id:
            return copies.jobs.status(body.id)
        if body.operation == 'pause' and body.id:
            copies.jobs.pause(body.id)
            return {'paused': True}
        if body.operation == 'library-records' and body.support:
            return copies.library_records(body.support.model_dump())
        if body.source and body.support:
            if body.operation == 'plan':
                return copies.plan(body.source.model_dump(), body.support.model_dump())
            if body.operation == 'start' and body.id:
                copies.jobs.start(body.source.model_dump(), body.support.model_dump(), body.id)
                return {'started': True}
        if body.support:
            support = body.support.model_dump()
            if body.operation == 'sweep' and body.registered is not None:
                return copies.sweep_unregistered(support, set(body.registered))
            if body.operation == 'storage':
                return {'folders': copies.storage_folders(support)}
            if body.kept:
                identity = body.kept.model_dump()
                if body.operation in ('remove-check', 'remove'):
                    copies.remove_copy(support, body.kept.id, identity, check_only=body.operation == 'remove-check')
                    return {'ok': True}
                if body.source:
                    source = body.source.model_dump()
                    if body.operation == 'update-plan':
                        return copies.update_plan(source, support, body.kept.id, identity, watch)
                    if body.operation == 'update' and body.id:
                        copies.jobs.start(source, support, body.id, kept=(body.kept.id, identity),
                                          check_every_file=body.checkEveryFile)
                        return {'started': True}
        raise HTTPException(422, 'Invalid request. Check the selected values and retry.')

    if body.operation != 'update-plan':
        return await run_in_threadpool(_unlocked, dispatch)

    async def disconnected():
        while (await request.receive())['type'] != 'http.disconnect':
            pass
        cancelled.set()

    monitor = asyncio.create_task(disconnected())
    try:
        return await run_in_threadpool(_unlocked, dispatch)
    finally:
        cancelled.set()
        monitor.cancel()


class TaskRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    vaultId: StrictStr = Field(pattern=ID)
    epoch: int = Field(ge=0)
    verb: StrictStr = Field(max_length=32)
    args: dict
    record: TaskFolder | None
    folders: list[TaskFolder] = Field(max_length=64)    # at least one, except for a record read
    members: list[Annotated[StrictStr, Field(pattern=ID)]] | None = Field(default=None, min_length=1, max_length=64)  # record reads only


# A task verb from main, which re-checked the vault's folders just now and sends where they are.
# Only this control route carries a path. The engine then proves each is the same folder.
@control.post('/task')
async def task(request: Request):
    _authorised(request)
    body = await _body(request, TaskRequest, MAX_TASK_BYTES)
    from .task_runner import ITEM_RECORD_VERBS, READ_ONLY_VERBS, RECORD_VERBS, Place, handle
    # A record read carries the vault's stored folder ids, and may have no folder here; every other verb needs one.
    record_read = body.verb in RECORD_VERBS
    if any(folder.id is None for folder in body.folders) or (body.members is not None) != record_read or not (record_read or body.folders):
        raise HTTPException(422, 'Invalid request. Check the selected values and retry.')
    from .desktop_api import manager, safe_control
    if body.record is None and (body.verb not in ITEM_RECORD_VERBS or not body.folders or
                                any(folder.placement != 'beside' for folder in body.folders)):
        raise HTTPException(422, 'Invalid request. Check the selected values and retry.')
    record = body.record.model_dump(exclude={'id'}) if body.record is not None else None
    place = Place(body.vaultId, record, tuple(folder.model_dump() for folder in body.folders), body.epoch, tuple(body.members or ()))
    if body.verb == 'reviewCount':
        return await _while_connected(request, lambda cancelled: handle(
            manager, place, body.verb, body.args, cancelled=cancelled))
    if body.verb in ('askStatus', 'endQuestion'):
        # A request abandoned while it waits for control must not change a later question.
        return await _while_connected(request, lambda cancelled: safe_control(
            lambda: None if cancelled() else handle(manager, place, body.verb, body.args)))
    if body.verb in READ_ONLY_VERBS:
        return await run_in_threadpool(_unlocked, lambda: handle(manager, place, body.verb, body.args))
    return await run_in_threadpool(safe_control, lambda: handle(manager, place, body.verb, body.args))


class FindVault(BaseModel):
    model_config = ConfigDict(extra='forbid')
    vaultId: StrictStr = Field(pattern=ID)
    epoch: int = Field(ge=0)
    record: TaskFolder
    folders: list[TaskFolder] = Field(min_length=1, max_length=64)


class FindRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    query: StrictStr | None = Field(default=None, min_length=1, max_length=2000)
    picture: StrictStr | None = Field(default=None, min_length=1, max_length=6_000_000)      # base64 JPEG or PNG
    vaults: list[FindVault] = Field(min_length=1, max_length=256)
    kinds: list[Literal['text', 'pdf', 'document', 'image', 'audio', 'video']] | None = Field(default=None, min_length=1, max_length=6)
    limit: int = Field(default=8, ge=1, le=50)
    method: Literal['meaning', 'words', 'names'] = 'meaning'

    @model_validator(mode='after')
    def one_query(self):
        if bool((self.query or '').strip()) == bool(self.picture):
            raise ValueError('one query')
        if self.method != 'meaning' and self.picture:
            raise ValueError('This method needs a text query')
        return self


# One query across vaults. It comes through main because only main knows what is reachable now: there is
# no route to places that does not carry that, and it holds no lock, since a query can wait on a model.
@control.post('/find')
async def find(request: Request):
    _authorised(request)
    body = await _body(request, FindRequest, MAX_TASK_BYTES)
    if any(folder.id is None for vault in body.vaults for folder in vault.folders):
        raise HTTPException(422, 'Invalid request. Check the selected values and retry.')
    picture = None
    if body.picture:
        try:
            picture = base64.b64decode(body.picture, validate=True)
            from .embeddings import prepared_inputs
            prepared_inputs([{'image': picture}])
        except Exception:
            raise HTTPException(422, 'This picture could not be read.') from None
    from .task_runner import Place, find_places, find_words
    places = [Place(vault.vaultId, vault.record.model_dump(exclude={'id'}), tuple(folder.model_dump() for folder in vault.folders), vault.epoch) for vault in body.vaults]
    if body.method == 'names':
        return await _find_names(request, body, places)

    from .api import _inference_slots
    from .desktop_config import inference_activity
    from .storage import DESKTOP

    def words():
        try:
            return find_words(places, body.query.strip(), kinds=body.kinds, limit=body.limit)
        except VaultNotOpen as error:
            raise HTTPException(409, str(error)) from None
    if body.method == 'words':     # nothing to embed, so no inference slot is taken
        return await run_in_threadpool(_unlocked, words)

    def search():
        if not _inference_slots.acquire(blocking=False):
            raise HTTPException(429, 'Local inference is busy. Try again shortly.')
        try:
            with inference_activity() if DESKTOP else nullcontext():
                return find_places(places, (body.query or '').strip() or None, picture, kinds=body.kinds, limit=body.limit)
        except VaultNotOpen as error:
            raise HTTPException(409, str(error)) from None
        finally:
            _inference_slots.release()
    return await run_in_threadpool(_unlocked, search)


async def _find_names(request, body, places):
    return await _while_connected(request, lambda cancelled: indexes.find_names(
        places, body.query.strip(), kinds=body.kinds, limit=body.limit, cancelled=cancelled))


async def _while_connected(request, operation):
    cancelled = threading.Event()

    async def disconnected():
        while (await request.receive())['type'] != 'http.disconnect':
            pass
        cancelled.set()

    monitor = asyncio.create_task(disconnected())
    try:
        return await run_in_threadpool(_unlocked, lambda: operation(cancelled.is_set))
    finally:
        cancelled.set()
        monitor.cancel()


def _unlocked(operation):
    """`safe_control`'s answers, without its lock: for reading a large vault, which leaves nothing running."""
    from .desktop_config import DesktopError
    try:
        return operation()
    except HTTPException:
        raise
    except DesktopError as error:
        raise HTTPException(409, str(error)) from None
    except Exception:
        raise HTTPException(503, 'Archive operation could not complete. Check free space and restart the app, then retry.') from None


class ModelOffersRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    kind: StrictStr | None = Field(default=None, max_length=16)


# The shelf: what any vault can use on this Mac. External models are asked for by vault, as a task
# verb, so this answers with no vault and offers none.
@control.post('/model-offers')
async def model_offers(request: Request):
    _authorised(request)
    body = await _body(request, ModelOffersRequest)
    from .task_models import offers
    from . import task_sources  # noqa: F401
    return await run_in_threadpool(offers, None, body.kind)


class ModelKeyRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    provider: StrictStr = Field(max_length=16)
    key: StrictStr = Field(min_length=8, max_length=1024)


# Saving a key: the key alone goes to its company, to see that it works. Main stores it. The
# answer never carries the key, and a body that fails to validate is answered in fixed words.
@control.post('/model-key-check')
async def model_key_check(request: Request):
    _authorised(request)
    body = await _body(request, ModelKeyRequest)
    from .task_sources import check_key
    return {'answer': await run_in_threadpool(check_key, body.provider, body.key)}


# A cancelled grant whose conversion has not ended: a repeat of the cancel finds no grant, and must still wait for this.
_cancels_owed = {}


async def _conversion_stopped(location_id):
    """Answers only once this folder's conversion has ended. A stop that has not landed is a failure, not a release. Main
    treats it as any failed revocation: it asks again, then restarts the engine, whose end ends the tool through its guard,
    and until that lands it keeps reporting that access was not released."""
    if not await run_in_threadpool(conversions.stop, location_id):
        raise HTTPException(503, 'A conversion of this folder has not stopped yet.')


@control.post('/grant')
async def grant(request: Request):
    _authorised(request)
    body = await _body(request, GrantRequest)
    arguments = (body.path, body.device, body.inode, body.pool, body.operationId, body.vault.model_dump() if body.vault else None)
    try:
        # A vault grant binds off the event loop: a disk that stops answering must not hold up the
        # cancel main sends when it gives up on this grant.
        if body.pool == 'vault':
            return await run_in_threadpool(registry.grant, *arguments, sidecars=True) if body.sidecars else await run_in_threadpool(registry.grant, *arguments)
        return registry.grant(*arguments)
    except BrowseError as error:
        _refuse(error)


@control.post('/revoke')
async def revoke(request: Request):
    _authorised(request)
    body = await _body(request, RevokeRequest)
    try:
        result = registry.revoke(body.locationId)
    except BrowseError as error:
        # Revoked already, but its conversion had not ended: main is asking again, and the answer is still owed.
        if error.status != 404 or not conversions.stopping(body.locationId):
            _refuse(error)
        result = {'locationId': body.locationId, 'revoked': True}
    associations.forget(body.locationId)
    await _conversion_stopped(body.locationId)
    return result


@control.post('/cancel')
async def cancel_grant(request: Request):
    _authorised(request)
    body = await _body(request, CancelRequest)
    revoked = _call(registry.cancel_grant, body.operationId) or _cancels_owed.get(body.operationId)
    if revoked is not None:
        associations.forget(revoked)
        _cancels_owed[body.operationId] = revoked
        await _conversion_stopped(revoked)
        del _cancels_owed[body.operationId]
    return {'operationId': body.operationId, 'cancelled': True}


class VaultRecordRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    vaultId: StrictStr = Field(pattern=ID)
    record: RecordPlace


@control.post('/vault-record')
async def vault_record(request: Request):
    _authorised(request)
    body = await _body(request, VaultRecordRequest)
    registry.set_vault_record(body.vaultId, body.record.model_dump())
    return {'vaultId': body.vaultId}


LocationId = Path(pattern=ID)
ItemId = Path(pattern=ID)
Revision = Query(pattern=REVISION)


def _call(operation, *args):
    try:
        return operation(*args)
    except BrowseError as error:
        _refuse(error)


async def _empty(request):
    await _bounded(request)
    if await request.body() not in (b'', b'{}'):
        raise HTTPException(422, 'Invalid request. Check the selected values and retry.')


@router.get('/locations/{location_id}')
def location_state(location_id: str = LocationId):
    return _call(registry.state, location_id)


@router.get('/locations/{location_id}/availability')
def location_availability(location_id: str = LocationId):
    return _call(registry.availability, location_id)


@router.get('/locations/{location_id}/items')
def location_items(location_id: str = LocationId, cursor: str | None = Query(default=None, pattern=CURSOR),
                   limit: int = Query(default=PAGE_DEFAULT, ge=1, le=PAGE_MAX)):
    return _call(registry.page, location_id, cursor, limit)


@router.post('/locations/{location_id}/stop')
async def location_stop(request: Request, location_id: str = LocationId):
    await _empty(request)
    return _call(registry.stop, location_id)


@router.post('/locations/{location_id}/resume')
async def location_resume(request: Request, location_id: str = LocationId):
    await _empty(request)
    return _call(registry.resume, location_id)


@router.get('/items/{location_id}/{item_id}')
def item_inspect(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    return _call(sources.inspect, location_id, item_id, revision)


@router.get('/items/{location_id}/{item_id}/preview')
def item_preview(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    data, mime = _call(sources.preview, location_id, item_id, revision)
    return Response(data, media_type=mime, headers={'X-MediaWell-Revision': revision})


@router.get('/items/{location_id}/{item_id}/read')
def item_read(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision,
              offset: int = Query(ge=0, le=2**53), length: int = Query(ge=1, le=READ_MAX_BYTES)):
    return _call(sources.read, location_id, item_id, revision, offset, length)


@router.get('/items/{location_id}/{item_id}/convert')
def item_convert(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    return _call(sources.convert, location_id, item_id, revision)


# A window asks and is answered at once: the conversion runs on one worker, never on the request.
@router.post('/items/{location_id}/{item_id}/prepare')
async def item_prepare(request: Request, location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    await _empty(request)
    return _call(conversions.prepare, location_id, item_id, revision)


@router.get('/items/{location_id}/{item_id}/derived')
def item_derived(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision, output: Literal['pdf', 'text', 'notes'] = Query(),
                 offset: int = Query(ge=0, le=2**53), length: int = Query(ge=1, le=READ_MAX_BYTES)):
    return _call(conversions.read, location_id, item_id, revision, output, offset, length)


_RANGE = re.compile(r'bytes=(\d{0,16})-(\d{0,16})')
# At most this many content responses (each up to READ_MAX_BYTES) exist at once, counted from
# before the file is read until the response has finished sending or has failed.
CONTENT_SLOTS = 8
_content_slots = threading.BoundedSemaphore(CONTENT_SLOTS)


class _SlotResponse(Response):
    """Holds a content slot for its lifetime and releases it exactly once.

    Release runs on normal completion, a failed send, cancellation (client gone) and, as a last
    resort, when the object is discarded unsent. Immediately before the bytes are sent it checks
    the grant again, so a revoked folder's bytes are replaced by a refusal.
    """

    def __init__(self, *args, still_granted=None, **kwargs):
        self._slot_held = False  # taken over from the caller only once construction succeeded
        self._still_granted = still_granted
        super().__init__(*args, **kwargs)
        self._slot_held = True

    def _release(self):
        if self._slot_held:
            self._slot_held = False
            _content_slots.release()

    async def __call__(self, scope, receive, send):
        try:
            if self._still_granted is not None:
                try:
                    self._still_granted()
                except BrowseError as error:
                    refused = Response(error.detail, status_code=error.status, media_type='text/plain')
                    return await refused(scope, receive, send)
            await super().__call__(scope, receive, send)
        finally:
            self._release()

    def __del__(self):
        self._release()


@router.get('/items/{location_id}/{item_id}/content')
def item_content(request: Request, location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    """A sound or video source for a player: single-range `Range` requests, at most 1 MiB per answer.
    It reads through the same checked source handle as `/read`; no range, no path, no extra grant.
    A request without `Range` is refused: the media element always sends one, and answering
    a bare GET would hand out a partial body that looks like the whole."""
    header = request.headers.get('range')
    if not header:
        raise HTTPException(400, 'Ask for a byte range.', headers={'Accept-Ranges': 'bytes'})
    found = _RANGE.fullmatch(header.strip())
    if not found or (not found[1] and not found[2]):
        raise HTTPException(416, 'Ask for one byte range.')
    first = int(found[1]) if found[1] else None
    last = int(found[2]) if found[2] else None
    if not _content_slots.acquire(blocking=False):
        raise HTTPException(503, 'MultiWell is busy streaming. Try again in a moment.', headers={'Retry-After': '1'})
    try:
        data, mime, start, size = _call(sources.content, location_id, item_id, revision, first, last)
        return _SlotResponse(data, status_code=206, media_type=mime, headers={
            'Content-Range': f'bytes {start}-{start + len(data) - 1}/{size}', 'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-MediaWell-Revision': revision},
            still_granted=lambda: registry.ensure_granted(location_id))
    except BaseException:
        _content_slots.release()
        raise


@router.get('/items/{location_id}/{item_id}/text')
def item_text(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    return _call(sources.text, location_id, item_id, revision)


class ItemRef(BaseModel):
    model_config = ConfigDict(extra='forbid')
    locationId: StrictStr = Field(pattern=ID)
    itemId: StrictStr = Field(pattern=ID)
    revision: StrictStr = Field(pattern=REVISION)

    def key(self):
        return self.locationId, self.itemId, self.revision


class LinkRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    target: ItemRef
    text: ItemRef
    # The person confirmed this pair; nothing else creates a link.
    confirmed: Literal[True]


class UnlinkRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    target: ItemRef


@router.post('/associations')
async def link_text(request: Request):
    body = await _body(request, LinkRequest)
    return _call(associations.link, body.target.key(), body.text.key(), body.confirmed)


@router.post('/associations/remove')
async def unlink_text(request: Request):
    body = await _body(request, UnlinkRequest)
    return _call(associations.unlink, body.target.key())


@router.get('/items/{location_id}/{item_id}/association')
def item_association(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    return _call(associations.association, (location_id, item_id, revision))


@router.get('/items/{location_id}/{item_id}/associated-text')
def item_associated_text(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    return _call(associations.text, (location_id, item_id, revision))


@router.post('/remember')
async def workspace_remember(request: Request):
    body = await _body(request, RememberRequest)
    return _call(workspaces.remember, body.locationId, body.view)


@router.get('/workspaces')
def workspace_list(offset: int = Query(default=0, ge=0, le=100000),
                   limit: int = Query(default=50, ge=1, le=100)):
    return _call(workspaces.list, offset, limit)


@router.get('/workspaces/{workspace_id}')
def workspace_load(workspace_id: str = Path(pattern=ID),
                   offset: int = Query(default=0, ge=0),
                   limit: int = Query(default=250, ge=1, le=250),
                   generation: str | None = Query(default=None, pattern=r'^[0-9]{12}$')):
    return _call(workspaces.load, workspace_id, offset, limit, generation)


@router.post('/workspaces/{workspace_id}/append')
async def workspace_append(request: Request, workspace_id: str = Path(pattern=ID)):
    body = await _body(request, RememberRequest)
    return _call(workspaces.remember, body.locationId, body.view, workspace_id)


@router.post('/workspaces/{workspace_id}/view')
async def workspace_view(request: Request, workspace_id: str = Path(pattern=ID)):
    body = await _body(request, ViewRequest)
    return _call(workspaces.view, workspace_id, body.view)


class RecoveryRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    locationId: StrictStr = Field(pattern=ID)
    offset: int = Field(default=0, ge=0)
    limit: int = Field(default=250, ge=1, le=250)


@control.post('/workspaces/{workspace_id}/reopen')
async def workspace_reopen(request: Request, workspace_id: str = Path(pattern=ID)):
    _authorised(request)
    await _empty(request)
    return _call(workspaces.recovery.reopen, workspace_id)


@control.post('/workspaces/{workspace_id}/recover')
async def workspace_recover(request: Request, workspace_id: str = Path(pattern=ID)):
    _authorised(request)
    body = await _body(request, RecoveryRequest)
    return _call(workspaces.recovery.recover, workspace_id, body.locationId, body.offset, body.limit)


@router.post('/workspaces/{workspace_id}/previews/{item_id}')
async def workspace_preview_save(request: Request, workspace_id: str = Path(pattern=ID), item_id: str = Path(pattern=ID)):
    body = await _body(request, RevokeRequest)
    data, mime = _call(workspaces.recovery.preview, workspace_id, item_id, sources, body.locationId)
    return Response(data, media_type=mime)


@router.get('/workspaces/{workspace_id}/previews/{item_id}')
def workspace_preview_load(workspace_id: str = Path(pattern=ID), item_id: str = Path(pattern=ID)):
    data, mime = _call(workspaces.recovery.preview, workspace_id, item_id, sources)
    return Response(data, media_type=mime, headers={'X-MediaWell-Representation': 'saved-preview'})


# Fixed operation seam shared by future UI and CLI adapters. No caller paths.
from .browse_registration import (RegistrationOperations, RegistrationReviewRequest,
                                  RegistrationAuthorityRequest)
registration = RegistrationOperations(registry, ffprobe=sources.ffprobe)


def _registration_call(operation, *args):
    try:
        return operation(*args)
    except BrowseError as error:
        _refuse(error)
    except Exception:
        raise HTTPException(503, 'Registration could not complete. Query its operation outcome before reviewing again.') from None


@router.post('/registration/review')
async def registration_review(request: Request):
    body = await _body(request, RegistrationReviewRequest)
    # Run deep work outside the event loop, so other browse routes remain responsive.
    from starlette.concurrency import run_in_threadpool
    return await run_in_threadpool(_registration_call, registration.review, body.selection)


@router.post('/registration/confirm')
async def registration_confirm(request: Request):
    body = await _body(request, RegistrationAuthorityRequest)
    from starlette.concurrency import run_in_threadpool
    return await run_in_threadpool(_registration_call, registration.confirm, body.operationId, body.confirmation)


@router.post('/registration/cancel')
async def registration_cancel(request: Request):
    body = await _body(request, RegistrationAuthorityRequest)
    from starlette.concurrency import run_in_threadpool
    return await run_in_threadpool(_registration_call, registration.cancel, body.operationId, body.confirmation)


@router.get('/registration/{operation_id}')
def registration_outcome(operation_id: str = Path(pattern=ID)):
    return _registration_call(registration.outcome, operation_id)

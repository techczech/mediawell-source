"""Desktop-only browse routes: a main-only control group and reference-only reads.

`/api/browse-control/*` admits or revokes folder grants. Besides the ordinary engine
authentication it requires the per-engine control capability that the Electron main
process generated for this engine (SESSION_SEARCH_BROWSE_CONTROL). The capability is
removed from this process's environment at import, so no worker or tool inherits it.
Without a well-formed capability every grant is refused; all other routes keep working.
`/api/browse/*` accepts only issued opaque references, never a path.
Previews are cached in this engine's memory only; engine start touches no cache files.
"""
import hmac
import os
import re

from fastapi import APIRouter, HTTPException, Path, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, StrictStr, ValidationError

from .browse_locations import BrowseError, LocationRegistry, PAGE_DEFAULT, PAGE_MAX
from .browse_sources import BrowseSources, READ_MAX_BYTES

CONTROL_HEADER = 'x-mediawell-browse-control'
_capability = os.environ.pop('SESSION_SEARCH_BROWSE_CONTROL', '')
CONTROL = _capability if re.fullmatch(r'[0-9a-f]{64}', _capability) else None
del _capability
MAX_BODY_BYTES = 128 * 1024
ID = r'^[0-9a-f]{32}$'
REVISION = r'^[0-9a-f]{64}$'
CURSOR = r'^[0-9a-f]{40}$'

registry = LocationRegistry(import_root=os.environ.get('SESSION_SEARCH_IMPORT_ROOT') or None)
sources = BrowseSources(registry, ffprobe=os.environ.get('SESSION_SEARCH_FFPROBE') or None)
control = APIRouter(prefix='/api/browse-control')
router = APIRouter(prefix='/api/browse')


def close():
    registry.close()
    sources.close()


def _refuse(error):
    raise HTTPException(error.status, error.detail) from None


async def _bounded(request):
    if len(await request.body()) > MAX_BODY_BYTES:
        raise HTTPException(413, 'Request is too large.')


async def _body(request, model):
    await _bounded(request)
    try:
        return model.model_validate_json(await request.body())
    except ValidationError:
        raise HTTPException(422, 'Invalid request. Check the selected values and retry.') from None


def _authorised(request):
    supplied = request.headers.get(CONTROL_HEADER, '')
    if CONTROL is None or not supplied or not hmac.compare_digest(supplied.encode(), CONTROL.encode()):
        raise HTTPException(403, 'Folder access is available only from the MediaWell app.')


class GrantRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    path: StrictStr = Field(min_length=2, max_length=1023)
    device: StrictStr = Field(pattern=r'^[0-9]{1,20}$')
    inode: StrictStr = Field(pattern=r'^[0-9]{1,20}$')


class RevokeRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    locationId: StrictStr = Field(pattern=ID)


@control.post('/grant')
async def grant(request: Request):
    _authorised(request)
    body = await _body(request, GrantRequest)
    try:
        return registry.grant(body.path, body.device, body.inode)
    except BrowseError as error:
        _refuse(error)


@control.post('/revoke')
async def revoke(request: Request):
    _authorised(request)
    body = await _body(request, RevokeRequest)
    try:
        return registry.revoke(body.locationId)
    except BrowseError as error:
        _refuse(error)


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


@router.get('/items/{location_id}/{item_id}/text')
def item_text(location_id: str = LocationId, item_id: str = ItemId, revision: str = Revision):
    return _call(sources.text, location_id, item_id, revision)

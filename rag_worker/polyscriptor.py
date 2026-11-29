"""Polyscriptor discovery, model binding and one-raster job protocol."""
import asyncio
from contextlib import suppress
from dataclasses import asdict, replace
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from time import time
from urllib.parse import urlsplit
from uuid import UUID

import httpx

from . import task_ledger as ledger
from .desktop_config import DesktopError, private_json
from .local_vision import forwarding
from .recognition import MAX_TEXT, READ_TEXT, RecognitionLayout, recognition_result
from .storage import DATA, DESKTOP
from .read_text_consent import (
    AMBIGUOUS, REMOTE_UNCONFIRMED, AsyncReadTextTransport, check_resolution, policy, require_job, unsolicited_location,
)
from .task_models import ItemFailed, LEAVES, NOT_CONFIRMED, ModelInfo, ModelRef, ModelRefused, ModelUnavailable, ReadTextDestination, check_picture, model_display

SOURCE = 'polyscriptor'
UPSTREAM_REVISION = '52524ed1f7b32c3b983e6533c442cbe197e34fb0'
PROTOCOL = 'multiwell-polyscriptor-1'
LOCAL_ENGINES = {'CRNN-CTC (PyLaia-inspired)', 'Kraken', 'Kraken 7 (PP-OCR)'}
ORIGIN = re.compile(r'http://(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})')
CONNECTION_ID = re.compile(r'ps-[a-f0-9]{32}')
MODEL_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.:+/-]{0,95}')
KEY = re.compile(r'[A-Za-z0-9._~+/=:-]{8,1024}')
CALL_SECONDS = 5
JOB_SECONDS = 120
POLL_SECONDS = 0.25
MAX_REPLY = 2 * 1024 * 1024
MAX_LINES = 1000
MAX_MODELS = 40
MAX_CONNECTIONS = 8

INCOMPATIBLE = 'This server is not a version of Polyscriptor that MultiWell can use. Update Polyscriptor, then check again.'
NOT_RUNNING = 'Polyscriptor could not be reached. Check that the server is running and try again.'
SETTINGS_UNREADABLE = 'Saved Polyscriptor settings could not be read. Restore the settings file and reopen Settings.'
NOT_READY = 'The selected Polyscriptor model is no longer ready. Prepare it on the server, then check the connection in Settings.'
MISSING = 'The server no longer offers this model. Check the connection in Settings, then choose a model again.'
BAD_RESULT = 'Polyscriptor returned an invalid reading or layout. Check the server version and try again.'
BAD_IDENTITY = 'Polyscriptor answered for a different page or model than the one sent, so the reading was not kept. Check the connection in Settings and try again.'
TIMED_OUT = 'The Polyscriptor job timed out. Check the server before trying another sample.'
JOB_LOST = 'Polyscriptor stopped responding during the reading. Check the server before trying another sample.'
KEY_UNAVAILABLE = 'The Polyscriptor key is unavailable in macOS Keychain. Reconnect the server in Settings.'


class ExchangeFailed(Exception):
    """Transport details and arbitrary server messages stay private."""


def local_origin(value):
    match = ORIGIN.fullmatch(value)
    if not match or int(match[1]) > 65535:
        raise DesktopError('Enter a numeric loopback address for this saved Polyscriptor connection.')
    return value


def server_origin(value):
    """An HTTP origin with no credentials, path, query or fragment."""
    try:
        if (isinstance(value, str) and len(value) <= 64
                and re.fullmatch(r'https?://(?:[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:]+\])(?::[1-9][0-9]{0,4})?', value)):
            parts = urlsplit(value)
            if parts.hostname and parts.port != 0:
                return value
    except (TypeError, ValueError):
        pass
    raise DesktopError("Enter the server's address as http:// or https://, then the host and the port, with nothing after the port. For example: http://127.0.0.1:8766")


def connection_origin(value, has_key=False, *, legacy_local=False):
    """A saved or new connection's origin. `legacy_local` is a row saved while Settings could mark a
    server as running on this Mac: its origin stays a numeric loopback address, and it is read, never
    written. Every connection needs page permission whatever this says."""
    if legacy_local:
        return local_origin(value)
    origin = server_origin(value)
    if has_key and not origin.startswith('https://') and not ORIGIN.fullmatch(origin):
        raise DesktopError('An API key is only sent over https://, unless the address is on this Mac. Change the address to https:// or remove the key.')
    return origin


def _text(value, limit):
    return (isinstance(value, str) and 0 < len(value) <= limit and bool(value.strip())
            and all(ord(char) >= 32 and ord(char) != 127 and not 0xD800 <= ord(char) <= 0xDFFF for char in value))


def _object_id(value):
    try:
        if isinstance(value, str) and len(value) == 36 and str(UUID(value)) == value:
            return value
    except ValueError:
        pass
    raise ItemFailed(BAD_IDENTITY)


def _legacy_local(connection):
    """Whether a row saved before the location flag was retired marked its server as on this Mac.
    New rows have no flag, which reads as the old `False`."""
    return connection.get('local', False) is True


def _model_ref(connection, model):
    # The retired location flag remains part of saved task identity only: old references keep resolving.
    identity_fields = [connection['origin'], model['engine'], model['id'], model['version']]
    if not _legacy_local(connection):
        identity_fields.append('remote')
    material = json.dumps(identity_fields)
    identity = sha256(material.encode()).hexdigest()[:32]
    return ModelRef(SOURCE, f"{connection['id']}/{identity}")


def _catalogue():
    # Main supplies the same model directory to the library and the teaching example.
    model_home = os.environ.get('HF_HOME') if DESKTOP else None
    return (Path(model_home) if model_home else DATA) / 'desktop-polyscriptor.json'


def _settings():
    try:
        with _catalogue().open('rb') as stream:
            raw = stream.read(MAX_REPLY + 1)
        if len(raw) > MAX_REPLY:
            return None
        state = json.loads(raw)
        rows, entries = state['connections'], state['history']
        if not isinstance(rows, dict) or len(rows) > MAX_CONNECTIONS or not isinstance(entries, list) or len(entries) > 100:
            return None
        if any(not _valid_connection(id, row) for id, row in rows.items()):
            return None
        if any(not isinstance(entry, dict) or type(entry.get('time')) not in (int, float)
               or not 0 <= entry['time'] < float('inf') for entry in entries):
            return None
        return state
    except FileNotFoundError:
        return {'connections': {}, 'history': []}
    except (OSError, KeyError, TypeError, ValueError, RecursionError, DesktopError):
        return None


def _valid_connection(id, row):
    fields = {'id', 'label', 'origin', 'has_key', 'models'}
    if (not CONNECTION_ID.fullmatch(id) or not isinstance(row, dict)
            or row.keys() not in (fields, fields | {'local'}) or type(row.get('local', False)) is not bool
            or row['id'] != id or type(row['has_key']) is not bool
            or not _text(row['label'], 80) or not isinstance(row['models'], list) or len(row['models']) > MAX_MODELS):
        return False
    connection_origin(row['origin'], row['has_key'], legacy_local=_legacy_local(row))
    for model in row['models']:
        if not isinstance(model, dict) or not isinstance(model.get('engine'), str) or model['engine'] not in LOCAL_ENGINES:
            return False
        if _model_details(model) != model:
            return False
    return True


def connections():
    state = _settings()
    return state['connections'] if state is not None else {}


def history():
    state = _settings()
    return state['history'] if state is not None else []


def _snapshot(connection):
    shown = {key: value for key, value in connection.items() if key != 'local'}
    return shown | {'models': [model | {'ref': {'source': SOURCE, 'id': _model_ref(connection, model).id}}
                               for model in connection['models']]}


def saved_connections():
    state = _settings()
    if state is None:
        return {'connections': [], 'issue': SETTINGS_UNREADABLE}
    return {'connections': [_snapshot(row) for row in state['connections'].values()]}


def _connection(id):
    row = connections().get(id)
    if not row:
        raise DesktopError(MISSING)
    return row


def _record(rows, action, connection):
    entry = {'time': time(), 'action': action, 'label': connection['label'], 'origin': connection['origin']}
    private_json(_catalogue(), {'connections': rows, 'history': [*history(), entry][-100:]})


async def _exchange(client, origin, method, route, *, seconds=CALL_SECONDS, check=None, submission=False, **kwargs):
    # A checked literal origin per request and fixed relative routes. No proxy,
    # redirects or decoded compressed responses from this independently run server.
    server_origin(origin)
    async def receive():
        async with asyncio.timeout(seconds):
            async with client.stream(method, origin + route, **kwargs) as response:
                if submission and 400 <= response.status_code < 500:
                    return response.status_code, None
                if (300 <= response.status_code < 400 or 'location' in response.headers
                        or response.headers.get('content-encoding', 'identity') != 'identity'):
                    raise ExchangeFailed()
                if not 200 <= response.status_code < 300:
                    return response.status_code, None
                data = bytearray()
                async for block in response.aiter_raw(chunk_size=65536):
                    if len(data) + len(block) > MAX_REPLY:
                        raise ExchangeFailed()
                    data.extend(block)
                return response.status_code, json.loads(data)

    try:
        if check is None:
            return await receive()
        check()
        task = asyncio.create_task(receive())
        try:
            while not task.done():
                await asyncio.wait([task], timeout=0.1)
                if not task.done():
                    check()
            return task.result()
        finally:
            if not task.done():
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
    except (httpx.HTTPError, OSError, TimeoutError, ValueError, RecursionError, ExchangeFailed):
        raise ExchangeFailed() from None


def _client(key=None, *, transport=None):
    headers = {'Accept-Encoding': 'identity'}
    if key is not None:
        if not isinstance(key, str) or not KEY.fullmatch(key):
            raise DesktopError(KEY_UNAVAILABLE)
        headers['X-API-Key'] = key
    return httpx.AsyncClient(follow_redirects=False, trust_env=False, headers=headers, transport=transport)


def _model_details(model):
    id, version, name, ready = (model.get(field) for field in ('id', 'version', 'name', 'ready'))
    if (not isinstance(id, str) or not MODEL_ID.fullmatch(id) or not isinstance(version, str)
            or not MODEL_ID.fullmatch(version) or not _text(name, 120) or type(ready) is not bool):
        raise DesktopError(INCOMPATIBLE)
    material = model.get('material') if isinstance(model.get('material'), list) else []
    scripts = model.get('scripts') if isinstance(model.get('scripts'), list) else []
    return {'id': id, 'version': version, 'name': name, 'engine': model['engine'], 'ready': ready,
            'material': [kind for kind in ('print', 'handwriting') if kind in material],
            'scripts': [script for script in scripts[:12] if _text(script, 40)]}


def _inventory(value):
    if (not isinstance(value, dict) or value.get('protocol') != PROTOCOL or value.get('revision') != UPSTREAM_REVISION
            or not isinstance(value.get('models'), list) or len(value['models']) > MAX_MODELS):
        raise DesktopError(INCOMPATIBLE)
    models = []
    for model in value['models']:
        if not isinstance(model, dict):
            raise DesktopError(INCOMPATIBLE)
        accepts, formats, engine = model.get('accepts'), model.get('formats'), model.get('engine')
        if (not isinstance(engine, str) or engine not in LOCAL_ENGINES or model.get('execution') != 'local'
                or forwarding(model) or not isinstance(accepts, list) or 'page_image' not in accepts
                or not isinstance(formats, list) or 'structured' not in formats):
            continue
        models.append(_model_details(model))
    if len({(row['engine'], row['id'], row['version']) for row in models}) != len(models):
        raise DesktopError(INCOMPATIBLE)
    return models


async def _discover(client, origin, **bounds):
    try:
        status, answer = await _exchange(client, origin, 'GET', '/api/engines', **bounds)
    except ExchangeFailed:
        raise DesktopError(NOT_RUNNING) from None
    if status in (401, 403):
        raise DesktopError('Polyscriptor refused access. Check the API key for this server.')
    if status != 200:
        raise DesktopError(INCOMPATIBLE)
    return _inventory(answer)


async def _saved_key(connection):
    if not connection['has_key']:
        return None
    origin = os.environ.get('SESSION_SEARCH_SETTINGS_ORIGIN', '')
    token = os.environ.get('SESSION_SEARCH_SETTINGS_TOKEN', '')
    try:
        if not token or not origin.startswith('http://127.0.0.1:') or local_origin(origin) != origin:
            raise DesktopError(KEY_UNAVAILABLE)
        async with _client() as client:
            status, data = await _exchange(client, origin, 'POST', '/polyscriptor-key',
                headers={'Authorization': 'Bearer ' + token},
                json={'id': connection['id'], 'origin': connection['origin']})
        if status == 200 and isinstance(data, dict) and isinstance(data.get('key'), str) and KEY.fullmatch(data['key']):
            return data['key']
    except (DesktopError, ExchangeFailed):
        pass
    raise DesktopError(KEY_UNAVAILABLE)


def check(label, origin, key=None):
    origin = connection_origin(origin, key is not None)
    label = label.strip()
    if not _text(label, 80):
        raise DesktopError('Give this connection a name of up to 80 characters.')

    async def probe():
        async with _client(key) as client:
            return await _discover(client, origin)
    return {'label': label, 'origin': origin, 'has_key': key is not None, 'models': asyncio.run(probe())}


def save(id, label, origin, has_key):
    origin = connection_origin(origin, has_key)
    state = _settings()
    if state is None:
        raise DesktopError(SETTINGS_UNREADABLE)
    rows = state['connections']
    if id in rows or len(rows) >= MAX_CONNECTIONS:
        raise DesktopError('Remove an unused engine server connection before adding another.')
    connection = {'id': id, 'origin': origin, 'has_key': has_key}
    row = connection | check(label, origin, asyncio.run(_saved_key(connection)))
    if not row['models']:
        raise DesktopError('Connected, but no model is ready. Prepare a model that reads full pages on the server, then check again.')
    _record(rows | {id: row}, 'engine-server-added', row)
    return _snapshot(row)


def refresh(id):
    row = _connection(id)
    models = check(row['label'], row['origin'], asyncio.run(_saved_key(row)))['models']
    updated = row | {'models': models}
    if updated != row:
        _record(connections() | {id: updated}, 'engine-server-checked', updated)
    return _snapshot(updated)


def remove(id):
    rows = connections()
    row = rows.pop(id, None)
    if row:
        _record(rows, 'engine-server-removed', row)
    return saved_connections()


def _selected(ref):
    connection_id, separator, _ = ref.id.partition('/')
    if ref.source != SOURCE or not separator or not CONNECTION_ID.fullmatch(connection_id):
        raise ModelRefused(MISSING)
    row = connections().get(connection_id)
    if row:
        for model in row['models']:
            if _model_ref(row, model) == ref:
                return row, model
    raise ModelRefused(MISSING)


def _destination(connection, model):
    configuration = [PROTOCOL, UPSTREAM_REVISION, connection['id'], connection['origin'],
                     _legacy_local(connection), connection['has_key'], connection['label'],
                     model['engine'], model['id'], model['version']]
    return ReadTextDestination(connection['origin'], sha256(json.dumps(configuration).encode()).hexdigest(), model['id'], False)


def _layout(answer, page):
    lines = answer.get('lines')
    if not isinstance(lines, list) or len(lines) > MAX_LINES:
        raise ItemFailed(BAD_RESULT)
    width, height = page.width_px, page.height_px
    by_index, region_ids, text_size = {}, set(), 0
    for row in lines:
        if not isinstance(row, dict):
            raise ItemFailed(BAD_RESULT)
        index, region, text = row.get('index'), row.get('region'), row.get('text')
        if (type(index) is not int or not 0 <= index < MAX_LINES or index in by_index
                or not isinstance(text, str) or '\x00' in text or (region is not None and
                    (type(region) is not int or not 0 <= region < MAX_LINES))):
            raise ItemFailed(BAD_RESULT)
        try:
            text.encode('utf-8')
        except UnicodeError:
            raise ItemFailed(BAD_RESULT) from None
        text_size += len(text)
        if text_size + max(0, len(lines) - 1) > MAX_TEXT:
            raise ItemFailed(BAD_RESULT)
        line = {'id': f'line-{index}', 'text': text}
        if region is not None:
            region_ids.add(region)
            line['region_id'] = f'region-{region}'
        box = row.get('bbox')
        if box is not None:
            if not isinstance(box, list) or len(box) != 4 or any(type(v) is not int for v in box):
                raise ItemFailed(BAD_RESULT)
            left, top, right, bottom = box
            if not (0 <= left < right <= width and 0 <= top < bottom <= height):
                raise ItemFailed(BAD_RESULT)
            line['polygon_px'] = [[left, top], [right, top], [right, bottom], [left, bottom]]
        score = row.get('confidence')
        if score is not None:
            if type(score) not in (float, int) or not 0 <= score <= 1:
                raise ItemFailed(BAD_RESULT)
            line['confidence'] = {'value': score, 'scale': '0–1', 'scope': 'line'}
        by_index[index] = line
    ordered = tuple(by_index[index] for index in sorted(by_index))
    return RecognitionLayout(width, height, tuple({'id': f'region-{id}'} for id in sorted(region_ids)),
                             ordered, tuple(line['id'] for line in ordered))


class _PageJob:
    """One Polyscriptor page grant, with a fixed destination and job deadline."""

    def __init__(self, ref, request, connection, model):
        self.ref, self.request, self.connection, self.model = ref, request, connection, model
        self.clock = asyncio.get_running_loop().time
        self.deadline = self.clock() + JOB_SECONDS
        self.permit = request.page_permit
        # Every manually configured listener requires a page-bound grant.
        if self.permit is None:
            raise ModelRefused(NOT_CONFIRMED)
        self.destination = _destination(connection, model)

    def check(self):
        if _destination(*_selected(self.ref)) != self.destination:
            raise ModelRefused(MISSING)
        self.permit.check(self.destination)
        if self.deadline <= self.clock():
            raise ItemFailed(TIMED_OUT + ' ' + REMOTE_UNCONFIRMED)

    def exchange_seconds(self):
        return min(CALL_SECONDS, self.deadline - self.clock())

    async def send(self, client, method, path, *, ambiguous=False, **kwargs):
        self.check()
        try:
            status, answer = await _exchange(client, self.destination.origin, method, path, seconds=self.exchange_seconds(),
                                             check=self.check, submission=ambiguous, **kwargs)
            if unsolicited_location(answer):
                raise ExchangeFailed()
            return status, answer
        except ExchangeFailed:
            if ambiguous:
                raise ItemFailed(AMBIGUOUS) from None
            if self.clock() >= self.deadline:
                raise ItemFailed(TIMED_OUT + ' ' + REMOTE_UNCONFIRMED) from None
            raise ModelUnavailable(JOB_LOST + ' Run again to resume checking this job. ' + REMOTE_UNCONFIRMED) from None

    async def submit(self, client):
        page, model, permit, destination = self.request.page, self.model, self.permit, self.destination
        raster = page.read_raster()
        check_picture(len(raster))
        name = 'page.png' if page.mime == 'image/png' else 'page.jpg'
        self.check()
        permit.upload(destination, raster)
        status, uploaded = await self.send(client, 'POST', '/api/image/upload', ambiguous=True, files={'file': (name, raster, page.mime)})
        if 400 <= status < 500:
            permit.reject()
            raise ItemFailed('Polyscriptor refused the prepared page. Check the server and try again.')
        size = (uploaded.get('width'), uploaded.get('height')) if isinstance(uploaded, dict) else ()
        if (status != 200 or size != (page.width_px, page.height_px) or any(type(side) is not int for side in size)):
            raise ItemFailed(AMBIGUOUS)
        try:
            image_id = _object_id(uploaded.get('image_id'))
        except ItemFailed:
            raise ItemFailed(AMBIGUOUS) from None
        permit.submit(destination, image_id)
        status, queued = await self.send(client, 'POST', '/api/v1/jobs', ambiguous=True, json={
            'image_id': image_id, 'model_id': model['id'], 'model_version': model['version']})
        refused = 'Polyscriptor refused the job. Check that the model is ready and the server has capacity.'
        if 400 <= status < 500:
            permit.reject()
            raise ItemFailed(refused)
        if status != 202 or not isinstance(queued, dict):
            raise ItemFailed(AMBIGUOUS)
        try:
            job_id = _object_id(queued.get('job_id'))
        except ItemFailed:
            raise ItemFailed(AMBIGUOUS) from None
        permit.bind(image_id, job_id)
        return (image_id, job_id), queued

    async def poll(self, client, job, queued, key):
        page, model, permit, destination = self.request.page, self.model, self.permit, self.destination
        image_id, job_id = job
        path = '/api/v1/jobs/' + job_id
        raster_revision = page.raster_revision
        finished = False
        try:
            if queued is not None and queued.get('status') != 'queued':
                raise ItemFailed(BAD_IDENTITY)
            while True:
                permit.follow(destination, image_id, job_id)
                status, answer = await self.send(client, 'GET', path)
                if status in (403, 404):
                    raise ItemFailed('Polyscriptor no longer has this job. Check the server before trying another sample.')
                if status != 200 or not isinstance(answer, dict):
                    raise ItemFailed(JOB_LOST)
                # The server names the fingerprint of the picture it read, so a reading of other bytes is refused.
                if (answer.get('job_id'), answer.get('image_id'), answer.get('image_sha256'), answer.get('model_id'),
                        answer.get('model_version')) != (job_id, image_id, raster_revision, model['id'], model['version']):
                    raise ItemFailed(BAD_IDENTITY)
                state = answer.get('status')
                if state in ('queued', 'running'):
                    await asyncio.sleep(min(POLL_SECONDS, max(0, self.deadline - self.clock())))
                    continue
                finished = True
                if state == 'error':
                    raise ItemFailed('Polyscriptor failed to read the picture. Check the server and try again.')
                if state == 'cancelled':
                    raise ItemFailed('The Polyscriptor server cancelled the reading.')
                if state != 'done' or answer.get('engine') != model['engine'] or forwarding(answer):
                    raise ItemFailed(BAD_IDENTITY)
                self.check()
                layout = _layout(answer, page)
                if key and any(key in line['text'] for line in layout.lines):
                    raise ItemFailed(BAD_RESULT)
                result = recognition_result(self.request, '\n'.join(line['text'] for line in layout.lines),
                    engine=f"Polyscriptor / {model['engine']}", engine_version=UPSTREAM_REVISION,
                    model_id=model['id'], model_name=model['name'], model_version=model['version'],
                    method='engine', instruction_revision=PROTOCOL, connection_label=self.connection['label'],
                    destination=destination.origin)
                return replace(result, payload=replace(result.payload, layout=layout))
        finally:
            if not finished and ledger.send_state(permit.send.run_id) == 'stopping':
                # A credentialless job may be owned by the cookie on this client.
                await _cancel_remote(client, permit.use.vault_id, permit.send.row, self.ref, permit.scope,
                                     image_id, job_id, destination, permit.send.unchanged, 'stopping')


async def _read(ref, request, connection, model):
    page_job = _PageJob(ref, request, connection, model)
    page_job.check()
    permit = page_job.permit
    job = permit.job(page_job.destination)
    key = await _saved_key(connection)
    page_job.check()
    transport = AsyncReadTextTransport(permit.addresses)
    async with _client(key, transport=transport) as client:
        live = await _discover(client, page_job.destination.origin, seconds=page_job.exchange_seconds(), check=page_job.check)
        selected = next((row for row in live if _model_ref(connection, row) == ref), None)
        if not selected or not selected['ready']:
            raise ItemFailed(NOT_READY)
        queued = None
        if job is None:
            job, queued = await page_job.submit(client)
        return await page_job.poll(client, job, queued, key)


async def _cancel_remote(client, vault_id, slot, ref, raw_scope, image_id, job_id, destination, unchanged, state):
    scope = json.loads(raw_scope)

    def check(expected):
        unchanged()
        if _destination(*_selected(ref)) != destination or policy(vault_id) != scope['policy']:
            raise ModelRefused(NOT_CONFIRMED)
        require_job(ledger.page_send(slot, ref, raw_scope, state=expected), image_id, job_id)

    try:
        check(state)
        if not ledger.set_send_state(slot['run_id'], state, 'cancelling'):
            return False
        status, answer = await _exchange(client, destination.origin, 'DELETE', '/api/v1/jobs/' + job_id,
                                         seconds=1, check=lambda: check('cancelling'))
        if (status == 200 and isinstance(answer, dict) and not unsolicited_location(answer)
                and answer.get('job_id') == job_id and answer.get('status') == 'cancelled'):
            return ledger.advance_page_send(slot, ref, raw_scope, 'cancel', image_id=image_id, job_id=job_id)
    except (DesktopError, ModelRefused, ExchangeFailed):
        pass
    return False


def cancel_bound_job(vault_id, slot, unchanged):
    """Try a recorded job the worker has released without attempting cancellation."""
    ref = ModelRef(slot['source'], slot['model'])
    try:
        state = ledger.send_state(slot['run_id'])
        if state not in ('live', 'stopping', 'ended'):
            return False
        raw_scope = slot['page_scope']
        scope = json.loads(raw_scope)
        image_id, job_id = _object_id(slot['image_id']), _object_id(slot['job_id'])
        connection, model = _selected(ref)
        destination = _destination(connection, model)
        if (scope['output'] != READ_TEXT or scope['connection'] != asdict(destination)
                or policy(vault_id) != scope['policy']):
            return False

        addresses = check_resolution(destination.origin, scope.get('resolution'))

        async def cancel():
            async with _client(await _saved_key(connection), transport=AsyncReadTextTransport(addresses)) as client:
                return await _cancel_remote(client, vault_id, slot, ref, raw_scope, image_id, job_id,
                                            destination, unchanged, state)

        return asyncio.run(cancel())
    except (DesktopError, ModelRefused, ItemFailed, KeyError, TypeError, ValueError):
        return False


class PolyscriptorSource:
    def saved_read_text_models(self):
        return [model_display(_model_ref(row, model), model['name'], row['label'], row['id'], model['engine'])
                for row in connections().values() for model in row['models']]

    def listing(self, vault):
        try:
            policy(vault)
        except ModelRefused:
            return []
        return [_model_ref(row, model) for row in connections().values() for model in row['models']]

    def info(self, ref):
        row, model = _selected(ref)
        return ModelInfo(model['name'], frozenset({'image'}), LEAVES,
                         row['label'], outputs=frozenset({READ_TEXT}),
                         recognition_version=model['version'],
                         read_text_destination=_destination(row, model),
                         recognition_connection={'id': row['id'], 'label': row['label'],
                                                 **{field: model[field] for field in ('engine', 'material', 'scripts')}})

    def ready(self, ref):
        try:
            _, model = _selected(ref)
        except ModelRefused as error:
            return str(error)
        return None if model['ready'] else NOT_READY

    def call(self, ref, request):
        if request.output != READ_TEXT or request.page is None:
            raise ItemFailed('Choose a picture for Read text.')
        connection, model = _selected(ref)
        try:
            return asyncio.run(_read(ref, request, connection, model))
        except DesktopError as error:
            raise ItemFailed(str(error)) from None


source = PolyscriptorSource()

"""Transkribus v2, one approved raster per job, PAGE XML by the bound process ID."""
from base64 import b64encode
from dataclasses import replace
from hashlib import sha256
from math import ceil
import os
import re
from time import monotonic, sleep
from urllib.parse import urlsplit

from .page_xml import MAX_XML_BYTES, PageXmlError, parse_page_xml
from .read_text_consent import AMBIGUOUS, REMOTE_UNCONFIRMED, ReadTextTransport
from .recognition import READ_TEXT, recognition_result
from .task_models import (ItemFailed, LEAVES, ModelInfo, ModelRef, ModelRefused, ModelUnavailable,
                          NOT_CONFIRMED, ReadTextDestination, model_display, vault_access)

SOURCE = 'transkribus'
ORIGIN = 'https://api.transkribus.org'
PROCESSES = '/v2/processes'
CONNECTION = re.compile(r'tr-[a-f0-9]{32}')
MODEL_ID = re.compile(r'[1-9][0-9]{0,9}')
PROCESS_ID = re.compile(r'(?:[1-9][0-9]{0,18}|[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})')
TOKEN = re.compile(r'[A-Za-z0-9._~+/=-]{1,16384}')
PENDING = {'CREATED', 'WAITING', 'RUNNING'}
DEFINITE_REFUSALS = {400, 401, 403, 404, 413, 429}
MAX_IMAGE = 8_000_000
FETCH_SECONDS = 20
POLL_INTERVAL = 3
JOB_SECONDS = 180
PROVIDER = 'Transkribus · READ-COOP'
SELECT_AGAIN = 'The Transkribus connection or model changed. Check the account in Settings and choose an offered model again.'
SIGN_IN = 'Transkribus access is unavailable. Check the account in Settings, then sign in again if needed.'
CREDITS = 'Transkribus reports that this account has reached its processing limit. Check the plan and credits.'
FORBIDDEN = 'Transkribus denied processing access. Check the account’s plan and access to this model.'
UNREACHABLE = 'Transkribus did not return this job. Resume to check the same job without sending the page again.'
EXPIRED = 'Transkribus no longer has this job or its PAGE XML result. The result may have expired.'
BAD_RESULT = 'Transkribus did not return usable PAGE XML for this page.'


def _broker(payload, check=None):
    from .task_sources import _exchange, _NoAnswer

    origin = os.environ.get('SESSION_SEARCH_SETTINGS_ORIGIN', '')
    token = os.environ.get('SESSION_SEARCH_SETTINGS_TOKEN', '')
    try:
        parts = urlsplit(origin)
        if (not token or parts.scheme != 'http' or parts.hostname != '127.0.0.1'
                or not parts.port or origin != f'http://127.0.0.1:{parts.port}'):
            return {}
        status, value = _exchange(origin, 'POST', '/transkribus', payload=payload,
                                 headers={'Authorization': 'Bearer ' + token, 'Accept-Encoding': 'identity'},
                                 seconds=12, check=check)
    except (ValueError, _NoAnswer):
        return {}
    return value if status == 200 and isinstance(value, dict) else {}


def _models():
    row = _broker({'action': 'catalogue'}).get('connection')
    if not isinstance(row, dict) or not isinstance(row.get('id'), str) or not CONNECTION.fullmatch(row['id']):
        return []
    models = row.get('models')
    if not isinstance(models, list) or len(models) > 8:
        return []
    return [(ModelRef(SOURCE, row['id'] + '/' + model['id']), model) for model in models
            if isinstance(model, dict) and isinstance(model.get('id'), str) and MODEL_ID.fullmatch(model['id'])
            and int(model['id']) <= 2147483647 and isinstance(model.get('name'), str)]


def _selected(ref):
    for offered, model in _models():
        if offered == ref:
            return model
    raise ModelRefused(SELECT_AGAIN)


def _destination(ref, model):
    revision = sha256(f'Transkribus v2\n{ORIGIN}\n{ref.id}'.encode()).hexdigest()
    return ReadTextDestination(ORIGIN, revision, model['id'], False)


def _process_id(value):
    if type(value) is int and 0 < value <= 9223372036854775807:
        value = str(value)
    return value if isinstance(value, str) and PROCESS_ID.fullmatch(value) else None


def _send(method, path, token, *, addresses, check, seconds, payload=None, raw_limit=None):
    from .task_sources import _exchange

    if not (method == 'POST' and path == PROCESSES or method == 'GET'
            and path.startswith(PROCESSES + '/')
            and _process_id(path.removeprefix(PROCESSES + '/').removesuffix('/page'))):
        raise ModelRefused(NOT_CONFIRMED)
    return _exchange(ORIGIN, method, path,
                     headers={'Authorization': 'Bearer ' + token, 'Accept-Encoding': 'identity',
                              'Accept': 'application/xml' if raw_limit is not None else 'application/json'},
                     payload=payload, seconds=seconds,
                     check=check, transport=ReadTextTransport(addresses), raw_limit=raw_limit)


def checked_raster(page):
    raster = page.read_raster()
    if len(raster) > MAX_IMAGE:
        raise ItemFailed('This page image exceeds MultiWell’s 8 MB limit for Transkribus. Choose a smaller page image.')
    if page.mime not in ('image/png', 'image/jpeg'):
        raise ItemFailed('Transkribus needs a prepared JPEG or PNG page.')
    return raster


def _upload_seconds(base64_bytes):
    return min(180, 30 + ceil(base64_bytes / (250 * 1024)))


def _account_error(status):
    if status == 401:
        raise ModelUnavailable(SIGN_IN)
    if status == 403:
        raise ModelUnavailable(FORBIDDEN)
    if status == 429:
        raise ModelUnavailable(CREDITS)


def _wait(check, until):
    while (remaining := until - monotonic()) > 0:
        check()
        sleep(min(0.15, remaining))


class TranskribusSource:
    def saved_read_text_models(self):
        return [model_display(ref, model['name'], 'Transkribus', ref.id.split('/', 1)[0], 'Transkribus')
                for ref, model in _models()]

    def listing(self, vault_id):
        access = vault_access(vault_id, 'read-text-policy')
        return [ref for ref, _ in _models()] if not access.local_only and access.revision else []

    def info(self, ref):
        model = _selected(ref)
        connection = ref.id.split('/', 1)[0]
        return ModelInfo(model['name'], frozenset({'image'}), LEAVES, PROVIDER,
                         frozenset({'.jpg', '.png', '.jpeg'}), outputs=frozenset({READ_TEXT}),
                         read_text_destination=_destination(ref, model),
                         recognition_connection={'id': connection, 'label': 'Transkribus',
                                                 'engine': 'Transkribus', 'material': [], 'scripts': []})

    def ready(self, ref):
        self.info(ref)

    def call(self, ref, request):
        from .task_sources import _NoAnswer

        permit = request.page_permit
        if permit is None:
            raise ModelRefused(NOT_CONFIRMED)
        page = request.page
        model = _selected(ref)
        destination = _destination(ref, model)
        deadline = monotonic() + JOB_SECONDS

        def check():
            permit.check(destination)
            if monotonic() >= deadline:
                raise ModelUnavailable('Transkribus is taking longer than expected. ' + UNREACHABLE + ' ' + REMOTE_UNCONFIRMED)

        def access(prior=None):
            ask = {'action': 'access', 'id': ref.id.split('/', 1)[0], 'vaultId': permit.use.vault_id}
            if prior is not None:
                ask['rejected'] = sha256(prior.encode()).hexdigest()
            check()
            value = _broker(ask, check).get('access')
            check()
            if not isinstance(value, str) or not TOKEN.fullmatch(value):
                raise ModelUnavailable(SIGN_IN)
            return value

        job = permit.job(destination)
        if job is None:
            raster = checked_raster(page)
            payload = {'config': {'textRecognition': {'htrId': int(model['id'])}},
                       'image': {'base64': b64encode(raster).decode('ascii')}}
            token = access()
            # Transkribus combines upload and submit. The raster digest fills the existing
            # image slot locally, and is never sent. Spend before sending the single POST.
            image_id = page.raster_revision
            permit.upload(destination, raster)
            permit.submit(destination, image_id)
            try:
                status, reply = _send('POST', PROCESSES, token, addresses=permit.addresses, check=lambda: permit.check(destination),
                                      seconds=_upload_seconds(len(payload['image']['base64'])), payload=payload)
            except _NoAnswer:
                raise ItemFailed(AMBIGUOUS) from None
            finally:
                del payload
            if status in DEFINITE_REFUSALS:
                permit.reject()
            _account_error(status)
            if status == 404:
                raise ItemFailed('Transkribus could not find this recognition model. Check its availability in Settings.')
            if status in (400, 413):
                raise ItemFailed('Transkribus refused this page. Check the image and model, then try again.')
            job_id = _process_id(reply.get('processId')) if 200 <= status < 300 and isinstance(reply, dict) else None
            if job_id is None:
                raise ItemFailed(AMBIGUOUS)
            permit.bind(image_id, job_id)
            deadline = monotonic() + JOB_SECONDS
        else:
            image_id, job_id = job

        path = PROCESSES + '/' + job_id

        def follow(route, raw_limit=None):
            def check_job():
                check()
                permit.follow(destination, image_id, job_id)

            def get(token):
                seconds = max(0.001, min(FETCH_SECONDS, deadline - monotonic()))
                return _send('GET', route, token, addresses=permit.addresses, check=check_job, seconds=seconds, raw_limit=raw_limit)

            check_job()
            token = access()
            try:
                status, answer = get(token)
                if status == 401:
                    token = access(token)
                    status, answer = get(token)
            except _NoAnswer:
                raise ModelUnavailable(UNREACHABLE + ' ' + REMOTE_UNCONFIRMED) from None
            _account_error(status)
            if status in (404, 410):
                raise ItemFailed(EXPIRED)
            if status != 200:
                raise ModelUnavailable(UNREACHABLE)
            return answer, token

        while True:
            answer, _ = follow(path)
            if not isinstance(answer, dict) or _process_id(answer.get('processId')) != job_id:
                raise ItemFailed('Transkribus returned a different or invalid job identity.')
            status = answer.get('status')
            if status == 'FINISHED':
                break
            if status == 'FAILED':
                raise ItemFailed('Transkribus failed to read this page.')
            if status == 'CANCELLED':
                raise ItemFailed('Transkribus cancelled this job.')
            if not isinstance(status, str) or status not in PENDING:
                raise ItemFailed('Transkribus returned an unknown job status.')
            _wait(check, monotonic() + POLL_INTERVAL)

        # URLs in the response are never used. This is the PAGE endpoint for the exact
        # process bound to the approved raster, even if the provider gives a filename.
        xml, token = follow(path + '/page', MAX_XML_BYTES)
        try:
            if token.encode() in xml:
                raise PageXmlError()
            parsed = parse_page_xml(xml)
            if token in parsed.text or any(token in line['text'] for line in parsed.layout.lines):
                raise PageXmlError()
        except PageXmlError:
            raise ItemFailed(BAD_RESULT) from None
        layout = parsed.layout
        if parsed.orientation_uncertain or (layout.width_px, layout.height_px) != (page.width_px, page.height_px):
            layout = None
        result = recognition_result(request, parsed.text, engine='Transkribus', model_id=model['id'], model_name=model['name'],
                                    method='engine', instruction_revision=None, destination=ORIGIN)
        return replace(result, payload=replace(result.payload, layout=layout, confidence=parsed.confidence,
                                               page_xml=b64encode(xml).decode('ascii')))

"""The model sources beyond MultiWell's own: LM Studio on this Mac, and the external services.

Every address is fixed here, in code: no setting, environment value or task can point a key or an
item anywhere else. No request follows a redirect, uses a proxy from the environment or echoes what
came back: what a server says is reduced to its status, and each status to fixed words. A key goes
in a header, never a URL, because a URL can reach a log.

An external source holds no key. `request.permit` is the only way to one, and only `call_model`
gives a request that (see `task_models`), so these adapters cannot be a second route to a provider.

LM Studio counts as this Mac because of its address alone, a loopback address written as a number.
What it reports says what models it has and nothing about where they run.

The request shapes are the providers' stable, documented ones, kept thin. Nothing here adds a kind
of input: these sources read what `task_input` gives as text and as pictures, a PDF's or a video's
several pictures like one, and a kind they do not declare fails for that item alone.
"""
import base64
from dataclasses import dataclass
from hashlib import sha256
import ipaddress
import json
import re
import socket
import threading
import time
from typing import Callable
from urllib.parse import quote, urlsplit

import httpx

from .local_vision import forwarding, listener
from .read_text_consent import AMBIGUOUS, ReadTextTransport, unsolicited_location
from .recognition import READ_TEXT, recognition_result
from .task_models import (DEFAULT_OUTPUTS, LEAVES, READS_ALONE, READS_PICTURES, THIS_MAC, ItemFailed, ModelInfo, ModelRef, ModelRefused, ModelResult, ModelUnavailable, ReadTextDestination, check_picture,
                          item_pictures, item_prompt, register_source, vault_access)

LM_STUDIO_ORIGIN = 'http://127.0.0.1:1234'
BASES = {'openai': 'https://api.openai.com', 'openrouter': 'https://openrouter.ai',
         'anthropic': 'https://api.anthropic.com', 'google': 'https://generativelanguage.googleapis.com'}
PICTURES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif'}
MAX_ANSWER_BYTES = 8 * 1024 * 1024
MAX_LISTED = 1000
MAX_ANSWER_TOKENS = 4096        # Anthropic requires a limit; the others take their own default
LISTING_SECONDS = 5             # how long what LM Studio reported is believed
MODEL_ID = re.compile(r'^[A-Za-z0-9](?:[A-Za-z0-9_:/+-]|\.(?!\.)){0,127}$')
NOT_TEXT_MODEL = re.compile(r'embed|moderation|whisper|tts|dall-e|image|audio|realtime|transcribe|sora', re.IGNORECASE)
NOT_RUNNING = 'LM Studio is not running. Open LM Studio and start its server, then check again.'


class _NoAnswer(Exception):
    """Nothing usable came back. Its text is never shown."""


def loopback_origin(value):
    """`value`, if it is an address on this Mac written as a number. A name is refused: what a name
    points at can change."""
    parts = urlsplit(value)
    host = parts.hostname
    try:
        if parts.scheme != 'http' or host is None or str(ipaddress.ip_address(host)) not in ('127.0.0.1', '::1'):
            raise ValueError
        if not parts.port or parts.path or parts.query or parts.fragment or parts.username or parts.password:
            raise ValueError
    except ValueError:
        raise ModelRefused('LM Studio can only be reached on this Mac.') from None
    return value


def _exchange(base, method, path, *, headers=None, payload=None, seconds=600, check=None, transport=None, raw_limit=None):
    """(status, parsed body or None), within `seconds` for the whole exchange. A timeout on the
    socket is per read, so a server that trickles would hold it for ever, in the headers as well as
    the body. The exchange has its own thread, and at the deadline its socket is shut, which ends
    the thread: nothing is left behind. Nothing about a failure survives but that it failed."""
    answers, sockets, late = [], [], threading.Event()

    def trace(name, info):
        """httpcore names each connection as it is made, so it can be shut before a response starts."""
        if name in ('connection.connect_tcp.complete', 'connection.start_tls.complete') and info.get('return_value') is not None:
            sockets.append(info['return_value'].get_extra_info('socket'))
            if late.is_set():
                _shut(sockets)

    def exchange():
        try:
            answers.append(_fetch(base, method, path, headers, payload, seconds, time.monotonic() + seconds, trace,
                                  strict=check is not None, transport=transport, raw_limit=raw_limit))
        except Exception:  # noqa: BLE001 - its text may carry anything the server or the transport held
            pass
    if check:
        check()
    worker = threading.Thread(target=exchange, daemon=True)
    end = time.monotonic() + seconds
    worker.start()
    try:
        while worker.is_alive() and time.monotonic() < end:
            worker.join(min(0.1 if check else seconds, max(0, end - time.monotonic())))
            if check:
                check()
    finally:
        if worker.is_alive():
            late.set()
            _shut(sockets)
            worker.join(1)
    if not answers:
        raise _NoAnswer
    return answers[0]


def _shut(sockets):
    for sock in list(sockets):
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def _fetch(base, method, path, headers, payload, seconds, end, trace, *, strict=False, transport=None, raw_limit=None):
    with httpx.Client(base_url=base, timeout=httpx.Timeout(seconds, connect=min(seconds, 10)), trust_env=False,
                      follow_redirects=False, transport=transport) as client:
        with client.stream(method, path, headers=headers, extensions={'trace': trace}, **({} if payload is None else {'json': payload})) as response:
            if strict and 400 <= response.status_code < 500:
                return response.status_code, None
            if (strict or raw_limit is not None) and (300 <= response.status_code < 400 or 'location' in response.headers
                           or response.headers.get('content-encoding', 'identity') != 'identity'):
                raise _NoAnswer
            raw, total = [], 0
            for chunk in response.iter_bytes():
                total += len(chunk)
                if total > (MAX_ANSWER_BYTES if raw_limit is None else raw_limit) or time.monotonic() > end:
                    raise _NoAnswer
                raw.append(chunk)
            status = response.status_code
    if raw_limit is not None:
        return status, b''.join(raw)
    try:
        return status, json.loads(b''.join(raw))
    except ValueError:
        return status, None


def _pictures(request):
    """What goes with the words, as (type, base64), each within the size one picture may be."""
    found = []
    for picture in item_pictures(request):
        check_picture(len(picture.data))
        found.append((PICTURES[picture.suffix], base64.b64encode(picture.data).decode()))
    return found


def _chat(model, words, pictures):
    parts = [{'type': 'text', 'text': words}]
    parts += [{'type': 'image_url', 'image_url': {'url': f'data:{mime};base64,{data}'}} for mime, data in pictures]
    return {'model': model, 'messages': [{'role': 'user', 'content': parts}], 'stream': False}


def _chat_answer(body):
    choice = body['choices'][0]
    return choice['message']['content'], choice.get('finish_reason') == 'length'


def _anthropic(model, words, pictures):
    parts = [{'type': 'image', 'source': {'type': 'base64', 'media_type': mime, 'data': data}} for mime, data in pictures]
    parts.append({'type': 'text', 'text': words})
    return {'model': model, 'max_tokens': MAX_ANSWER_TOKENS, 'messages': [{'role': 'user', 'content': parts}]}


def _anthropic_answer(body):
    text = ''.join(part['text'] for part in body['content'] if part.get('type') == 'text')
    return text, body.get('stop_reason') == 'max_tokens'


def _google(model, words, pictures):
    parts = [{'text': words}]
    parts += [{'inline_data': {'mime_type': mime, 'data': data}} for mime, data in pictures]
    return {'contents': [{'role': 'user', 'parts': parts}]}


def _google_answer(body):
    candidate = body['candidates'][0]
    return ''.join(part.get('text', '') for part in candidate['content']['parts']), candidate.get('finishReason') == 'MAX_TOKENS'


def _ids(body):
    return [row['id'] for row in body['data']]


def _google_ids(body):
    return [row['name'].removeprefix('models/') for row in body['models'] if 'generateContent' in row.get('supportedGenerationMethods', ())]


def _bearer(key):
    return {'Authorization': f'Bearer {key}'}


@dataclass(frozen=True)
class Service:
    company: str
    send_path: Callable         # model id -> path
    headers: Callable           # key -> headers
    ask: Callable               # (model, words, pictures) -> body
    answer: Callable            # body -> (text, cut off?)
    list_path: str
    ids: Callable               # body -> model ids
    key_path: str               # a request that needs a working key, and sends nothing else


SERVICES = {
    'openai': Service('OpenAI', lambda model: '/v1/chat/completions', _bearer, _chat, _chat_answer, '/v1/models', _ids, '/v1/models'),
    # OpenRouter's model list is public, so it says nothing about a key.
    'openrouter': Service('OpenRouter', lambda model: '/api/v1/chat/completions', _bearer, _chat, _chat_answer, '/api/v1/models', _ids, '/api/v1/auth/key'),
    'anthropic': Service('Anthropic', lambda model: '/v1/messages', lambda key: {'x-api-key': key, 'anthropic-version': '2023-06-01'},
                         _anthropic, _anthropic_answer, '/v1/models', _ids, '/v1/models'),
    'google': Service('Google', lambda model: f"/v1beta/models/{quote(model, safe='')}:generateContent", lambda key: {'x-goog-api-key': key},
                      _google, _google_answer, '/v1beta/models', _google_ids, '/v1beta/models'),
}


def check_key(provider, key):
    """Whether a company takes this key: 'accepted', 'refused' or 'unknown', when it did not say.
    The key alone goes, to its own company."""
    service = SERVICES.get(provider)
    if service is None:
        return 'unknown'
    try:
        status, _ = _exchange(BASES[provider], 'GET', service.key_path, headers=service.headers(key), seconds=20)
    except _NoAnswer:
        return 'unknown'
    return 'accepted' if status == 200 else 'refused' if status in (400, 401, 403) else 'unknown'


# Several provider list APIs return only IDs. Offer Read text for known
# image-input families, leaving existing general task offers as they were.
_VISION_MODELS = {
    'openai': r'(?:gpt-4o(?:-mini)?|gpt-4\.1(?:-mini|-nano)?|gpt-5(?:\.[1-9])?(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?',
    'anthropic': r'claude-(?:3-(?:opus|sonnet|haiku)|3-5-(?:sonnet|haiku)|3-7-sonnet|(?:opus|sonnet|haiku)-4(?:-[0-9])?)(?:-\d{8}|-latest)?',
    'google': r'gemini-(?:2\.[05]-(?:flash(?:-lite)?|pro|flash-exp)|3(?:\.[0-9])?-(?:flash|pro)(?:-preview)?)(?:-00[1-9])?',
}


def _vision(provider, model):
    if provider == 'openrouter':
        namespace, sep, name = model.partition('/')
        return bool(sep and namespace in _VISION_MODELS and _vision(namespace, name))
    return re.fullmatch(_VISION_MODELS[provider], model) is not None


class ExternalSource:
    def __init__(self, name):
        self.name, self.service = name, SERVICES[name]

    def info(self, ref):
        if not MODEL_ID.fullmatch(ref.id):
            raise ModelRefused('This model is not one MultiWell can use.')
        vision = _vision(self.name, ref.id)
        return ModelInfo(ref.id, READS_PICTURES, LEAVES, self.service.company, frozenset(PICTURES),
                         outputs=DEFAULT_OUTPUTS | {READ_TEXT} if vision else DEFAULT_OUTPUTS,
                         read_text_destination=self._destination(ref, BASES[self.name]) if vision else None)

    def _destination(self, ref, origin):
        fields = ['external-vision-1', self.name, origin, self.service.send_path(ref.id)]
        return ReadTextDestination(origin, sha256(json.dumps(fields).encode()).hexdigest(), ref.id, True, vault_key=True)

    def ready(self, ref):
        if self.name not in vault_access(None).services:
            return f'There is no key for {self.service.company} on this Mac.'
        return None

    def listing(self, vault_id):
        """What the company reports, for a vault that may use it. A Local only vault gets no key
        from main, so this asks nobody."""
        key = vault_access(vault_id, self.name).key
        if not key:
            return []
        try:
            status, body = _exchange(BASES[self.name], 'GET', self.service.list_path, headers=self.service.headers(key), seconds=20)
            ids = self.service.ids(body) if status == 200 else []
        except (_NoAnswer, KeyError, TypeError, AttributeError):
            return []
        return [ModelRef(self.name, value) for value in ids[:MAX_LISTED]
                if isinstance(value, str) and MODEL_ID.fullmatch(value) and not NOT_TEXT_MODEL.search(value)]

    def call(self, ref, request):
        reading = request.output == READ_TEXT
        permit = request.page_permit
        if (reading and permit is None) or (not reading and request.permit is None):
            raise ModelRefused('This item may not be sent.')
        origin = BASES[self.name]
        path = self.service.send_path(ref.id)
        destination = self._destination(ref, origin) if reading else None
        words, wants_picture = item_prompt(request)
        body = self.service.ask(ref.id, words, _pictures(request) if wants_picture else [])
        company = self.service.company
        bounds = {}
        if reading:
            permit.job(destination)
            key = permit.upload(destination, request.page.read_raster())
            bounds = {'seconds': 120, 'check': lambda: permit.check(self._destination(ref, BASES[self.name])),
                      'transport': ReadTextTransport(permit.addresses)}
        else:
            key = request.permit()
        headers = self.service.headers(key)
        if reading:
            headers['Accept-Encoding'] = 'identity'
        try:
            status, answer = _exchange(origin, 'POST', path, headers=headers, payload=body, **bounds)
        except _NoAnswer:
            if reading:
                raise ItemFailed(AMBIGUOUS) from None
            raise ModelUnavailable(f'{company} did not answer. Check the connection, then run the task again.') from None
        if reading and 400 <= status < 500:
            permit.reject()
        if status in (401, 403):
            raise ModelUnavailable(f'{company} did not accept your key. Check it on the Model shelf, then run the task again.')
        if status == 429:
            raise ModelUnavailable(f'{company} says this key has reached its limit for now. Run the task again later.')
        if status != 200 and 400 <= status < 500:
            raise ItemFailed(f'{company} could not use this item.')
        if status != 200:
            if reading:
                raise ItemFailed(AMBIGUOUS)
            raise ModelUnavailable(f'{company} did not answer. Check the connection, then run the task again.')
        if reading and unsolicited_location(answer):
            raise ItemFailed(AMBIGUOUS)
        result = _result(self.service.answer, answer, key)
        if reading:
            return recognition_result(request, result.text, engine=company, model_id=ref.id, model_name=ref.id,
                                      truncated=result.truncated, destination=origin)
        return result


def _result(read, body, key=None):
    try:
        text, cut = read(body)
    except (KeyError, IndexError, TypeError, AttributeError):
        raise ItemFailed('The model returned an answer MultiWell could not read.') from None
    if not isinstance(text, str):
        raise ItemFailed('The model returned an answer MultiWell could not read.')
    if key and key in text:     # an answer goes into the record, and a key never does
        raise ItemFailed('The model returned an answer MultiWell could not keep.')
    return ModelResult(text, truncated=cut)


class LMStudioSource:
    """Whatever LM Studio is serving, at its address on this Mac. Nothing here uses a key."""

    def __init__(self, clock=time.monotonic):
        self.clock, self.seen, self.seen_at = clock, None, None
        self.owner_seen = None

    @staticmethod
    def _models():
        """{id: reads} of what it is serving, or None if it does not answer. Its fuller list says
        which models are loaded and which take pictures; the plain one is what every version has."""
        try:
            origin = loopback_origin(LM_STUDIO_ORIGIN)
            status, body = _exchange(origin, 'GET', '/api/v0/models', seconds=3)
            if status == 200:
                return {row['id']: READS_PICTURES if row.get('type') == 'vlm' else READS_ALONE for row in body['data']
                        if isinstance(row['id'], str) and row.get('type') != 'embeddings' and not forwarding(row) and row.get('state', 'loaded') == 'loaded'}
            status, body = _exchange(origin, 'GET', '/v1/models', seconds=3)
            if status == 200:
                return {row['id']: READS_ALONE for row in body['data'] if isinstance(row['id'], str) and 'embed' not in row['id'].lower()}
        except (ModelRefused, _NoAnswer, KeyError, TypeError, AttributeError):
            pass
        return None

    def _listed(self):
        now = self.clock()
        if self.seen_at is None or now - self.seen_at >= LISTING_SECONDS:
            self.seen, self.seen_at = self._models(), now
        return self.seen

    def info(self, ref):
        loopback_origin(LM_STUDIO_ORIGIN)
        reads = (self._listed() or {}).get(ref.id, READS_ALONE)
        outputs = DEFAULT_OUTPUTS
        if 'image' in reads and MODEL_ID.fullmatch(ref.id) and self._listed_owner():
            outputs = outputs | {READ_TEXT}
        return ModelInfo(ref.id, reads, THIS_MAC, pictures=frozenset(PICTURES), record_name=f'{ref.id} (LM Studio)',
                         outputs=outputs)

    @staticmethod
    def owner():
        return listener(1234, {'LM Studio', 'llmster'})

    def _listed_owner(self):
        # Discovery and unrelated calls share this short-lived check. A Read text
        # call uses owner() directly before sending any picture.
        now, seen = self.clock(), self.owner_seen
        if seen is None or now - seen[0] >= LISTING_SECONDS:
            seen = self.owner_seen = (now, self.owner())
        return seen[1]

    def ready(self, ref):
        models = self._listed()
        if models is None:
            return NOT_RUNNING
        return None if ref.id in models else f'{ref.id} is not loaded in LM Studio.'

    def state(self):
        return 'not-running' if self._listed() is None else 'running'

    def listing(self, vault_id):
        return [ModelRef('lmstudio', name) for name in self._listed() or ()]

    def call(self, ref, request):
        reading = request.output == READ_TEXT
        owner = self.owner() if reading else None
        if reading and (not owner or 'image' not in (self._models() or {}).get(ref.id, ())):
            raise ModelUnavailable('Load a local vision model in LM Studio and try again.')
        words, wants_picture = item_prompt(request)
        body = _chat(ref.id, words, _pictures(request) if wants_picture else [])
        if reading and self.owner() != owner:
            raise ModelUnavailable('The local LM Studio connection changed. Try again.')
        try:
            status, answer = _exchange(loopback_origin(LM_STUDIO_ORIGIN), 'POST', '/v1/chat/completions', payload=body)
        except _NoAnswer:
            raise ModelUnavailable(NOT_RUNNING) from None
        if status != 200:
            raise ItemFailed('LM Studio could not use this item.')
        result = _result(_chat_answer, answer)
        if reading:
            finish = answer['choices'][0].get('finish_reason')
            if answer.get('model') != ref.id or forwarding(answer) or self.owner() != owner or finish not in {'stop', 'length'}:
                raise ItemFailed('LM Studio did not return a completed reading from the selected model.')
            return recognition_result(request, result.text, engine='LM Studio', model_id=ref.id,
                                      model_name=ref.id, truncated=result.truncated)
        return result


register_source('lmstudio', LMStudioSource())
for _name in SERVICES:
    register_source(_name, ExternalSource(_name))

# Import after defining the transport used by the installed Ollama adapter.
from .mlx_recognition import MLXRecognitionSource, SOURCE as MLX_RECOGNITION
from .ollama_recognition import OllamaRecognitionSource, SOURCE as OLLAMA_RECOGNITION

register_source(MLX_RECOGNITION, MLXRecognitionSource())
register_source(OLLAMA_RECOGNITION, OllamaRecognitionSource())

from .polyscriptor import SOURCE as POLYSCRIPTOR, source as polyscriptor_source

register_source(POLYSCRIPTOR, polyscriptor_source)

from .transkribus import SOURCE as TRANSKRIBUS, TranskribusSource
register_source(TRANSKRIBUS, TranskribusSource())

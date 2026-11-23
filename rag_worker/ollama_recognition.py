"""Installed Ollama vision models on the Mac's default local endpoint."""
import time

from .desktop_config import DesktopError
from .local_vision import forwarding, listener
from .recognition import PAGE_TOKENS, READ_TEXT, recognition_result
from .task_models import (
    THIS_MAC, ItemFailed, ModelInfo, ModelRef, ModelUnavailable, item_prompt, local_pictures,
)

ORIGIN = 'http://127.0.0.1:11434'
SOURCE = 'ollama'
NOT_READY = 'Start Ollama on this Mac and install a local vision model.'


class _Unavailable(Exception):
    pass


class OllamaRecognitionSource:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.seen_at = None
        self.models = {}
        self.running = False

    @staticmethod
    def owner():
        return listener(11434, {'ollama'})

    @staticmethod
    def _request(method, route, payload=None, seconds=3):
        from .task_sources import _NoAnswer, _exchange, loopback_origin

        try:
            status, body = _exchange(loopback_origin(ORIGIN), method, route, payload=payload, seconds=seconds)
        except _NoAnswer:
            raise _Unavailable from None
        if status != 200 or not isinstance(body, dict):
            raise _Unavailable
        return body

    def _tags(self):
        models = self._request('GET', '/api/tags').get('models')
        if not isinstance(models, list):
            raise _Unavailable
        return models

    def _listed(self):
        from .ollama_provider import local_identity
        from .task_sources import LISTING_SECONDS, MODEL_ID

        if self.seen_at is not None and self.clock() - self.seen_at < LISTING_SECONDS:
            return self.models
        running, models = False, {}
        if self.owner():
            try:
                tags = self._tags()
                running = True
                end = self.clock() + 4
                for row in tags:
                    if self.clock() >= end:
                        break
                    model = row.get('name', row.get('model')) if isinstance(row, dict) else None
                    if not isinstance(model, str) or not MODEL_ID.fullmatch(model):
                        continue
                    try:
                        local_identity(model, row, {})
                        models[model] = self._details(model, row)
                    except (DesktopError, _Unavailable):
                        continue
            except _Unavailable:
                pass
        self.models, self.running, self.seen_at = models, running, self.clock()
        return models

    def _details(self, model, row):
        from .ollama_provider import context_length, local_identity

        body = self._request('POST', '/api/show', {'model': model, 'verbose': False})
        digest = local_identity(model, row, body)
        caps = body.get('capabilities')
        if not isinstance(caps, list) or not {'vision', 'completion'} <= {c for c in caps if isinstance(c, str)}:
            raise _Unavailable
        return digest, context_length(body.get('model_info'))

    def _current(self, ref):
        rows = [row for row in self._tags() if isinstance(row, dict) and row.get('name', row.get('model')) == ref.id]
        if len(rows) != 1:
            raise _Unavailable
        return self._details(ref.id, rows[0])

    def listing(self, vault_id):
        return [ModelRef(SOURCE, model) for model in self._listed()]

    def state(self):
        self._listed()
        return 'running' if self.running else 'not-running'

    def info(self, ref):
        return ModelInfo(ref.id, frozenset({'image'}), THIS_MAC, pictures=local_pictures(),
                         outputs=frozenset({READ_TEXT}), recognition_version=self._listed().get(ref.id, (None,))[0])

    def ready(self, ref):
        return None if ref.id in self._listed() else NOT_READY

    def call(self, ref, request):
        from .task_sources import _pictures

        owner = self.owner()
        if not owner:
            raise ModelUnavailable(NOT_READY)
        try:
            identity = self._current(ref)
            digest, context = identity
            words, _ = item_prompt(request)
            # Bound the allocation even for models advertising very long contexts. Smaller
            # models still reserve room for the input and the server refuses truncation.
            reserve = min(context // 2, 4096 + 1024 + len(words.encode()))
            output = min(PAGE_TOKENS, context - reserve)
            image, = _pictures(request)
            if self.owner() != owner:
                raise _Unavailable
            answer = self._request('POST', '/api/chat', {
                'model': ref.id, 'stream': False, 'think': False, 'truncate': False, 'shift': False,
                'messages': [{'role': 'user', 'content': words, 'images': [image[1]]}],
                'options': {'num_ctx': reserve + output, 'num_predict': output, 'temperature': 0},
            }, seconds=600)
            message = answer.get('message')
            if (answer.get('model') != ref.id or answer.get('done') is not True or forwarding(answer)
                    or answer.get('done_reason') not in {'stop', 'length'} or not isinstance(message, dict)
                    or message.get('role') != 'assistant' or message.get('tool_calls')
                    or self.owner() != owner or self._current(ref) != identity):
                raise _Unavailable
        except (_Unavailable, DesktopError):
            raise ItemFailed('Ollama could not complete the reading with the selected local model. Check it and retry.') from None
        return recognition_result(request, message.get('content'), engine='Ollama', model_id=ref.id, model_name=ref.id,
                                  model_version=digest, truncated=answer['done_reason'] == 'length')

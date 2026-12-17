"""Explicit local or authenticated same-model inference. No fallback between destinations."""
import base64
import contextlib
import os
from pathlib import Path
import subprocess
import tempfile
import threading

import httpx

from .desktop_config import DesktopError, config, remote_url
from .desktop_models import identity, model_path, require_packages
from .storage import DATA

_lock = threading.RLock()
_loaded = {}


def destination(role=None):
    value = config()
    if role is None:
        # Legacy callers retain the all-role worker check.
        if value['inference_mode'] == 'remote' and (not value['remote_consent'] or not value['remote_token']):
            raise DesktopError('Consent and a worker credential are required. Review Inference settings.')
        return value
    from .inference_routes import route_for
    return route_for(value, role, transfer=True)


@contextlib.contextmanager
def remote_client(value, probe=False):
    url = value.get('url', value.get('remote_url', ''))
    token = value.get('token', value.get('remote_token', ''))
    with httpx.Client(base_url=remote_url(url),
                      headers={'Authorization': 'Bearer ' + token} if token else {},
                      timeout=httpx.Timeout(30 if probe else 600, connect=10), trust_env=False, follow_redirects=False) as client:
        yield client


def compatible(client, roles=None):
    from .inference_http import request_json
    payload = request_json(client, 'GET', '/api/worker/identity')
    expected = identity()
    actual = payload.get('identity', {})
    roles = list(expected['models']) if roles is None else roles
    if (not isinstance(actual, dict) or actual.get('protocol') != expected['protocol'] or
            'embedding' in roles and actual.get('dimensions') != expected['dimensions'] or
            not isinstance(actual.get('models'), dict) or
            any(actual['models'].get(role) != expected['models'][role] for role in roles)):
        raise DesktopError('Worker models are incompatible. Install the matching worker and pinned models.')
    if not isinstance(payload.get('ready'), dict) or not all(payload['ready'].get(key) is True for key in roles):
        raise DesktopError('Worker models are missing for the selected roles. Download its pinned models, then test again.')
    return actual


def test_connection(value, roles=None):
    from .inference_routes import route_for, ROLES
    from .desktop_models import model_state
    results = {}
    worker_verified = {}
    for role in ROLES if roles is None else roles:
        try:
            route = route_for(value, role)
            if route['provider'] == 'local':
                require_packages(role)
                results[role] = dict(ok=True, provider='local', ready=model_state(role)['status'] == 'ready',
                                     capabilities=[role] + (['vision'] if role in {'embedding', 'generation'} else []))
            else:
                with remote_client(route, probe=True) as client:
                    if route['provider'] == 'worker':
                        key = (route['url'], route['token'])
                        if key not in worker_verified:
                            # One metadata probe per recipient; still check only the roles selected there.
                            selected = []
                            for candidate_role in ROLES if roles is None else roles:
                                try:
                                    candidate = route_for(value, candidate_role)
                                except DesktopError:
                                    continue
                                if candidate['provider'] == 'worker' and (candidate['url'], candidate['token']) == key:
                                    selected.append(candidate_role)
                            worker_verified[key] = compatible(client, selected)
                        results[role] = dict(ok=True, ready=True, provider='worker', capabilities=[role] + (['vision'] if role != 'transcription' else []))
                    else:
                        from .ollama_provider import metadata
                        results[role] = dict(ok=True, ready=True, provider='ollama', **metadata(client, route))
        except DesktopError as exc:
            results[role] = dict(ok=False, ready=False, detail=str(exc))
        except Exception:
            results[role] = dict(ok=False, ready=False, detail='The selected server could not be verified. Check its address, credential and model, then retry.')
    ok = all(row['ok'] for row in results.values())
    detail = '; '.join(role.capitalize() + ': ' + (row.get('detail') or
        ('This Mac' + (' (download required)' if not row.get('ready') else '') if row['provider'] == 'local' else
         ('Ollama ' + row['model'] + (' (vision)' if 'vision' in row['capabilities'] else ' (text only)') if row['provider'] == 'ollama' else 'matching worker'))) for role, row in results.items())
    return dict(ok=ok, detail=detail, roles=results)


def _post(client, operation, expected=None, **payload):
    from .inference_http import request_json
    expected = identity() if expected is None else expected
    body = request_json(client, 'POST', '/api/worker/' + operation, {'identity': expected, **payload})
    if body.get('identity') != expected:
        raise DesktopError('Worker model identity changed. Test the connection before retrying.')
    return body


def local_encode(inputs, query=False, batch_size=8):
    require_packages("embedding")
    from .embeddings import normalise, prepared_inputs
    with _lock:
        if "embedding" not in _loaded:
            import torch
            from sentence_transformers import SentenceTransformer
            os.environ["HF_HUB_OFFLINE"] = "1"
            torch.set_num_threads(8)
            _loaded["embedding"] = SentenceTransformer(
                model_path("embedding"), device="mps" if torch.backends.mps.is_available() else "cpu",
                model_kwargs={"dtype": torch.float32}, local_files_only=True, trust_remote_code=False)
        values = _loaded["embedding"].encode(prepared_inputs(inputs), batch_size=batch_size, convert_to_numpy=True,
                                             show_progress_bar=False, **({"prompt_name": "SearchQuery"} if query else {}))
        return normalise(values)


def encode_here(inputs, query=False, batch_size=8):
    """On this Mac, whatever Settings say: what a vault's task or search embeds goes nowhere else."""
    import numpy as np
    vectors = np.asarray(local_encode(inputs, query, batch_size), dtype=np.float32)
    if vectors.shape != (len(inputs), 768) or not np.isfinite(vectors).all():
        raise DesktopError('Local model returned incompatible embedding dimensions. Reinstall the pinned model and retry.')
    from .embeddings import normalise
    return normalise(vectors)


def encode(inputs, query=False, batch_size=8):
    import numpy as np
    value = destination("embedding")
    if value["provider"] == "local":
        return encode_here(inputs, query, batch_size)
    results = []
    with remote_client(value) as client:
        expected = compatible(client, ["embedding"])
        for start in range(0, len(inputs), 8):
            from .inference_http import packed_image
            packed = [{"image": packed_image(item["image"])} if isinstance(item, dict)
                      else {"text": item} for item in inputs[start:start + 8]]
            if any("text" in item and (not isinstance(item["text"], str) or len(item["text"]) > 32000) for item in packed):
                raise DesktopError("Text exceeds the embedding transfer limit. Reduce the selected evidence.")
            body = _post(client, "embed", expected=expected, inputs=packed, query=query)
            vectors = np.asarray(body["vectors"], dtype=np.float32)
            if vectors.shape != (len(packed), 768) or not np.isfinite(vectors).all():
                raise DesktopError("Worker returned invalid embeddings. Test its connection and retry.")
            results.extend(vectors)
    from .embeddings import normalise
    return normalise(results)


def local_transcribe(path):
    require_packages("transcription")
    with _lock:
        if "transcription" not in _loaded:
            from parakeet_mlx import from_pretrained
            os.environ["HF_HUB_OFFLINE"] = "1"
            _loaded["transcription"] = from_pretrained(model_path("transcription"))
        result = _loaded["transcription"].transcribe(str(path), chunk_duration=120, overlap_duration=15)
        return [{"start": float(t.start), "end": float(t.end), "text": t.text} for t in result.tokens]


def local_pcm_cues(pcm):
    from .checked_transcription import pcm_tokens
    require_packages("transcription")
    with _lock:
        if "transcription" not in _loaded:
            from parakeet_mlx import from_pretrained
            os.environ["HF_HUB_OFFLINE"] = "1"
            _loaded["transcription"] = from_pretrained(model_path("transcription"))
        return [dict(start=float(t.start), end=float(t.end), text=t.text)
                for t in pcm_tokens(_loaded["transcription"], pcm)]


def local_checked_transcribe(recording, cancelled=None):
    from .checked_transcription import transcribe as checked
    return checked(recording, local_pcm_cues, cancelled=cancelled)


def transcribe(recording, cancelled=None):
    from .source_bindings import binding_for
    from .checked_transcription import transcribe as checked, wav_bytes, recording_binding
    bound = recording_binding(recording) is not None
    value = destination("transcription")
    if value["provider"] == "local":
        if bound:
            return local_checked_transcribe(recording, cancelled)
        return local_transcribe(recording["path"])
    if bound:
        with remote_client(value) as client:
            expected = compatible(client, ["transcription"])
            def decode(pcm):
                body = _post(client, "transcribe", expected=expected,
                             audio=base64.b64encode(wav_bytes(pcm)).decode())
                return body['cues']
            return checked(recording, decode, overlap=0, cancelled=cancelled, remote=True)
    # Legacy unbound input retains its existing argument contract.
    cues = []
    DATA.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix=".audio-", dir=DATA) as directory, remote_client(value) as client:
        expected = compatible(client, ["transcription"])
        for start in range(0, int(recording["duration"]) + 1, 120):
            if start >= recording["duration"]:
                break
            path = Path(directory) / "segment.wav"
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-ss", str(start), "-i", recording["path"],
                            "-t", "120", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-y", str(path)],
                           check=True, capture_output=True, timeout=180)
            body = _post(client, "transcribe", expected=expected, audio=base64.b64encode(path.read_bytes()).decode())
            for cue in body["cues"]:
                a, b = float(cue["start"]), float(cue["end"])
                if not (0 <= a <= b <= min(120, recording["duration"]-start)) or not isinstance(cue["text"], str):
                    raise DesktopError("Worker returned invalid timestamps. Test its connection and retry.")
                cues.append({"start": start + a, "end": min(recording["duration"], start + b), "text": cue["text"]})
    return cues


def local_generate(prompt, images, response_schema=None):
    require_packages("generation")
    from mlx_vlm import generate, load
    from mlx_vlm.prompt_utils import apply_chat_template
    from mlx_vlm.utils import load_config
    with _lock:
        os.environ["HF_HUB_OFFLINE"] = "1"
        if "generation" not in _loaded:
            path = model_path("generation")
            model, processor = load(path, trust_remote_code=False)
            _loaded["generation"] = (model, processor, load_config(path))
        model, processor, model_config = _loaded["generation"]
        formatted = apply_chat_template(processor, model_config, prompt, num_images=len(images))
        constraint = {}
        if response_schema is not None:
            # Grammar-constrained decoding (locked mlx_vlm + llguidance): the output can only
            # be a complete object of this schema, or is cut off at max_tokens (truncated).
            from mlx_vlm.structured import build_json_schema_logits_processor
            constraint['logits_processors'] = [build_json_schema_logits_processor(processor.tokenizer, response_schema)]
        result = generate(model, processor, formatted, image=images or None,
                          max_tokens=1800, temperature=0.1, verbose=False, **constraint)
        if not result.text.strip():
            raise DesktopError("The answer model returned no text. Retry or inspect the retrieved passages.")
        return {"text": result.text, "truncated": result.finish_reason == "length"}


def generate(prompt, images, response_schema=None):
    value = destination("generation")
    if value["provider"] == "local":
        return local_generate(prompt, images, response_schema)
    # Worker and Ollama protocols carry no schema; their output is validated unconstrained.
    from .inference_http import packed_image, validate_prompt
    validate_prompt(prompt, images)
    with remote_client(value) as client:
        if value['provider'] == 'ollama':
            from .ollama_provider import generate as ollama_generate
            return ollama_generate(client, value, prompt, images)
        expected = compatible(client, ['generation'])
        packed = [packed_image(path) for path in images]
        body = _post(client, 'generate', expected=expected, prompt=prompt, images=packed)
    if not isinstance(body.get('text'), str) or not body['text'].strip() or type(body.get('truncated', False)) is not bool:
        raise DesktopError('Worker returned an invalid answer. Test the selected connection and retry.')
    return {'text': body['text'], 'truncated': body.get('truncated', False), 'model': expected['models']['generation']['repo']}


generate.accepts_response_schema = True

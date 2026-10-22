"""Explicit local or authenticated same-model inference. No fallback between destinations."""
import base64
import contextlib
import os
from pathlib import Path
import subprocess
import tempfile
import threading

import httpx
import numpy as np

from .desktop_config import DesktopError, config, remote_url
from .desktop_models import identity, model_path
from .storage import DATA

_lock = threading.RLock()
_loaded = {}


def destination():
    value = config()
    if value["inference_mode"] == "remote":
        if not value["remote_consent"] or not value["remote_token"]:
            raise DesktopError("Consent and a worker credential are required. Review Inference settings.")
        value["remote_url"] = remote_url(value["remote_url"])
    return value


@contextlib.contextmanager
def remote_client(value):
    with httpx.Client(base_url=remote_url(value["remote_url"]),
                      headers={"Authorization": "Bearer " + value["remote_token"]},
                      timeout=httpx.Timeout(600, connect=10), trust_env=False, follow_redirects=False) as client:
        yield client


def compatible(client):
    response = client.get("/api/worker/identity")
    response.raise_for_status()
    payload = response.json()
    if payload.get("identity") != identity():
        raise DesktopError("Worker models are incompatible. Install the matching worker and pinned models.")
    if not all(payload.get("ready", {}).get(key) for key in identity()["models"]):
        raise DesktopError("Worker models are missing. Download its pinned models, then test again.")


def test_connection(value):
    if value["inference_mode"] == "local":
        return {"ok": True, "detail": "Inference will run on this Mac."}
    try:
        with remote_client(value) as client:
            compatible(client)
        return {"ok": True, "detail": "Authenticated worker has the same pinned models and protocol."}
    except DesktopError as exc:
        return {"ok": False, "detail": str(exc)}
    except Exception:
        return {"ok": False, "detail": "Worker could not be verified. Check its address, credential and connection, then retry."}


def _post(client, operation, **payload):
    response = client.post("/api/worker/" + operation, json={"identity": identity(), **payload})
    response.raise_for_status()
    body = response.json()
    if body.get("identity") != identity():
        raise DesktopError("Worker model identity changed. Test the connection before retrying.")
    return body


def local_encode(inputs, query=False, batch_size=8):
    from .embeddings import normalise
    with _lock:
        if "embedding" not in _loaded:
            import torch
            from sentence_transformers import SentenceTransformer
            os.environ["HF_HUB_OFFLINE"] = "1"
            torch.set_num_threads(8)
            _loaded["embedding"] = SentenceTransformer(
                model_path("embedding"), device="mps" if torch.backends.mps.is_available() else "cpu",
                model_kwargs={"dtype": torch.float32}, local_files_only=True, trust_remote_code=False)
        values = _loaded["embedding"].encode(inputs, batch_size=batch_size, convert_to_numpy=True,
                                             show_progress_bar=False, **({"prompt_name": "SearchQuery"} if query else {}))
        return normalise(values)


def encode(inputs, query=False, batch_size=8):
    value = destination()
    if value["inference_mode"] == "local":
        return local_encode(inputs, query, batch_size)
    results = []
    with remote_client(value) as client:
        compatible(client)
        for start in range(0, len(inputs), 8):
            packed = [{"image": base64.b64encode(Path(item["image"]).read_bytes()).decode()} if isinstance(item, dict)
                      else {"text": item} for item in inputs[start:start + 8]]
            body = _post(client, "embed", inputs=packed, query=query)
            vectors = np.asarray(body["vectors"], dtype=np.float32)
            if vectors.shape != (len(packed), 768) or not np.isfinite(vectors).all():
                raise DesktopError("Worker returned invalid embeddings. Test its connection and retry.")
            results.extend(vectors)
    from .embeddings import normalise
    return normalise(results)


def local_transcribe(path):
    with _lock:
        if "transcription" not in _loaded:
            from parakeet_mlx import from_pretrained
            os.environ["HF_HUB_OFFLINE"] = "1"
            _loaded["transcription"] = from_pretrained(model_path("transcription"))
        result = _loaded["transcription"].transcribe(str(path), chunk_duration=120, overlap_duration=15)
        return [{"start": float(t.start), "end": float(t.end), "text": t.text} for t in result.tokens]


def transcribe(recording):
    value = destination()
    if value["inference_mode"] == "local":
        return local_transcribe(recording["path"])
    cues = []
    DATA.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix=".audio-", dir=DATA) as directory, remote_client(value) as client:
        compatible(client)
        # Only normalised audio segments leave the client, never original recording containers.
        for start in range(0, int(recording["duration"]) + 1, 120):
            if start >= recording["duration"]:
                break
            path = Path(directory) / "segment.wav"
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-ss", str(start), "-i", recording["path"],
                            "-t", "120", "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-y", str(path)],
                           check=True, capture_output=True, timeout=180)
            body = _post(client, "transcribe", audio=base64.b64encode(path.read_bytes()).decode())
            for cue in body["cues"]:
                a, b = float(cue["start"]), float(cue["end"])
                if not (0 <= a <= b <= 121) or not isinstance(cue["text"], str):
                    raise DesktopError("Worker returned invalid timestamps. Test its connection and retry.")
                cues.append({"start": start + a, "end": min(recording["duration"], start + b), "text": cue["text"]})
    return cues


def local_generate(prompt, images):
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
        result = generate(model, processor, formatted, image=images or None,
                          max_tokens=1800, temperature=0.1, verbose=False)
        if not result.text.strip():
            raise DesktopError("The answer model returned no text. Retry or inspect the retrieved passages.")
        return {"text": result.text, "truncated": result.finish_reason == "length"}


def generate(prompt, images):
    value = destination()
    if value["inference_mode"] == "local":
        return local_generate(prompt, images)
    packed = [base64.b64encode(Path(path).read_bytes()).decode() for path in images]
    with remote_client(value) as client:
        compatible(client)
        body = _post(client, "generate", prompt=prompt, images=packed)
    return {"text": body["text"], "truncated": body.get("truncated", False)}

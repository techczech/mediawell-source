"""Operator-controlled same-model inference worker. No source catalogue or remote tools."""
import argparse
import base64
import binascii
from contextlib import contextmanager
import io
import os
from pathlib import Path
import tempfile
import threading
from typing import Literal
import wave

from fastapi import FastAPI, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .desktop_models import CATALOGUE, identity, model_path
from .request_security import PrivateRequestMiddleware

_slot = threading.BoundedSemaphore(1)


class WorkerRequest(BaseModel):
    identity: dict


class EmbedItem(BaseModel):
    text: str | None = Field(default=None, max_length=32000)
    image: str | None = Field(default=None, max_length=4 * 1024 * 1024)


class EmbedRequest(WorkerRequest):
    inputs: list[EmbedItem] = Field(min_length=1, max_length=8)
    query: bool = False


class TranscribeRequest(WorkerRequest):
    audio: str = Field(max_length=8 * 1024 * 1024)


class Message(BaseModel):
    role: Literal["system", "user"]
    content: str = Field(max_length=100000)


class GenerateRequest(WorkerRequest):
    prompt: list[Message] = Field(min_length=1, max_length=2)
    images: list[str] = Field(default_factory=list, max_length=6)


def decoded(value, limit):
    try:
        data = base64.b64decode(value, validate=True)
        if len(data) > limit:
            raise ValueError()
        return data
    except (ValueError, binascii.Error):
        raise HTTPException(422, "Invalid or oversized media payload.") from None


def image_file(value, directory, index):
    from PIL import Image
    data = decoded(value, 3 * 1024 * 1024)
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.width * image.height > 4096 * 4096 or image.format not in {"JPEG", "PNG"}:
                raise ValueError()
            image.load()
            dest = Path(directory) / f"frame-{index}.jpg"
            image.convert("RGB").save(dest, "JPEG")
            return str(dest)
    except Exception:
        raise HTTPException(422, "Invalid or oversized image. Send a sampled JPEG or PNG frame.") from None


@contextmanager
def operation(request):
    if request.identity != identity():
        raise HTTPException(409, "Model identity does not match this worker.")
    if not _slot.acquire(blocking=False):
        raise HTTPException(429, "Worker is busy. Retry shortly.")
    try:
        yield
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, "Inference failed. Check the worker models and available memory, then retry.") from None
    finally:
        _slot.release()


def create_app(token):
    if not token or not token.isascii() or any(c.isspace() for c in token):
        raise RuntimeError("Set a worker token in SESSION_SEARCH_WORKER_TOKEN")
    app = FastAPI(title="Archive Search private worker", docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(PrivateRequestMiddleware,
                       token=token,
                       max_bytes=32 * 1024 * 1024)

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return JSONResponse({"detail": "Invalid request. Check protocol and payload bounds."}, status_code=422)

    @app.get("/api/worker/identity")
    def worker_identity():
        ready = {}
        for key in CATALOGUE:
            try:
                model_path(key)
                ready[key] = True
            except Exception:
                ready[key] = False
        return {"identity": identity(), "ready": ready}

    @app.post("/api/worker/embed")
    def embed(request: EmbedRequest):
        from .desktop_inference import local_encode
        with operation(request), tempfile.TemporaryDirectory(prefix="archive-worker-") as directory:
            inputs = []
            for i, item in enumerate(request.inputs):
                if (item.image is None) == (item.text is None):
                    raise HTTPException(422, "Provide exactly one text or image per input.")
                inputs.append({"image": image_file(item.image, directory, i)} if item.image is not None else item.text)
            vectors = local_encode(inputs, request.query)
            return {"identity": identity(), "vectors": vectors.tolist()}

    @app.post("/api/worker/transcribe")
    def transcribe(request: TranscribeRequest):
        from .desktop_inference import local_transcribe
        with operation(request), tempfile.TemporaryDirectory(prefix="archive-worker-") as directory:
            data = decoded(request.audio, 5 * 1024 * 1024)
            try:
                with wave.open(io.BytesIO(data)) as audio:
                    if (audio.getnchannels() != 1 or audio.getframerate() != 16000 or audio.getsampwidth() != 2
                            or audio.getnframes() > 121 * 16000 or audio.getcomptype() != "NONE"):
                        raise ValueError()
            except Exception:
                raise HTTPException(422, "Send at most 120 seconds of mono 16 kHz PCM WAV audio.") from None
            path = Path(directory) / "segment.wav"
            path.write_bytes(data)
            return {"identity": identity(), "cues": local_transcribe(path)}

    @app.post("/api/worker/generate")
    def generate(request: GenerateRequest):
        from .desktop_inference import local_generate
        with operation(request), tempfile.TemporaryDirectory(prefix="archive-worker-") as directory:
            images = [image_file(value, directory, i) for i, value in enumerate(request.images)]
            result = local_generate([row.model_dump() for row in request.prompt], images)
            return {"identity": identity(), **result}

    return app


def main():
    parser = argparse.ArgumentParser(description="Run a private Archive Search inference worker. Downloads require explicit licence acceptance.")
    parser.add_argument("--bind", required=True, help="Explicit operator-selected IP; use loopback behind a trusted HTTPS proxy")
    parser.add_argument("--port", type=int, default=8876)
    parser.add_argument("--download", choices=[*CATALOGUE, "all"])
    parser.add_argument("--accept-licences", action="store_true")
    args = parser.parse_args()
    token = os.environ.get("SESSION_SEARCH_WORKER_TOKEN", "")
    if not token:
        parser.error("SESSION_SEARCH_WORKER_TOKEN is required; never put credentials in command arguments")
    if not 1 <= args.port <= 65535:
        parser.error("Port must be between 1 and 65535")
    os.umask(0o077)
    if args.download:
        if not args.accept_licences:
            parser.error("Review catalogue licences and supply --accept-licences to download")
        from .desktop_models import download
        state_dir = Path(os.environ.get("SESSION_SEARCH_WORKER_DATA", str(Path.home() / ".local/share/archive-search-worker")))
        if not state_dir.is_absolute():
            parser.error("SESSION_SEARCH_WORKER_DATA must be absolute")
        for key in CATALOGUE if args.download == "all" else [args.download]:
            download(key, state_dir=state_dir)
        return
    import uvicorn
    uvicorn.run(create_app(token), host=args.bind, port=args.port, access_log=False)


if __name__ == "__main__":
    main()

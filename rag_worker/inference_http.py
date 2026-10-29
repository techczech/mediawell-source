"""Bounded direct requests; never expose server errors, follow redirects or inherit proxies."""
import base64
import json
import time
from pathlib import Path
from .desktop_config import DesktopError


def request_json(client, method, path, payload=None, limit=1024 * 1024):
    deadline = time.monotonic() + 600
    if payload is not None and len(json.dumps(payload).encode()) > 32 * 1024 * 1024:
        raise DesktopError('Inference payload exceeds the transfer limit. Reduce the selected evidence.')
    try:
        with client.stream(method, path, **({'json': payload} if payload is not None else {})) as response:
            response.raise_for_status()
            chunks = []
            total = 0
            for chunk in response.iter_bytes():
                total += len(chunk)
                if total > limit or time.monotonic() > deadline:
                    raise ValueError()
                chunks.append(chunk)
            body = json.loads(b''.join(chunks))
        if not isinstance(body, dict) or body.get('error'):
            raise ValueError()
        return body
    except Exception:
        raise DesktopError('The inference server returned an invalid response or is unavailable. Test the selected connection and retry.') from None


def packed_image(filename):
    # Only bounded, prepared derivatives enter the wire contract.
    if isinstance(filename, bytes):
        raw = filename
    else:
        with Path(filename).open('rb') as stream:
            raw = stream.read(3 * 1024 * 1024 + 1)
    if len(raw) > 3 * 1024 * 1024:
        raise DesktopError('A selected image exceeds the transfer limit. Reprocess this source before retrying.')
    from PIL import Image
    import io
    try:
        with Image.open(io.BytesIO(raw)) as image:
            if image.format not in {'JPEG', 'PNG'} or image.width * image.height > 4096 * 4096:
                raise ValueError()
            image.load()
    except Exception:
        raise DesktopError('A selected image is not a prepared JPEG or PNG derivative. Reprocess this source.') from None
    return base64.b64encode(raw).decode()


def validate_prompt(prompt, images):
    if (not isinstance(prompt, list) or not 1 <= len(prompt) <= 2 or len(images) > 6 or
            any(not isinstance(row, dict) or set(row) != {'role', 'content'} or
                row['role'] not in {'system', 'user'} or not isinstance(row['content'], str) or
                len(row['content']) > 100000 for row in prompt)):
        raise DesktopError('The generation prompt or selected image count exceeds the supported limits.')

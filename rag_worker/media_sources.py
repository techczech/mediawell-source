"""Bounded raster validation and original-source reads; no arbitrary-path API."""
import hashlib
import io
import os
from pathlib import Path
import stat
import warnings

from PIL import Image

IMAGE_SUFFIXES = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff'}
IMAGE_FORMATS = {'JPEG': 'image/jpeg', 'PNG': 'image/png', 'WEBP': 'image/webp',
                 'GIF': 'image/gif', 'BMP': 'image/bmp', 'TIFF': 'image/tiff'}
MAX_IMAGE_BYTES = 32 * 1024 * 1024
MAX_IMAGE_PIXELS = 40_000_000


def source_available(path):
    source = Path(path)
    return not source.is_symlink() and source.is_file()


def read_image(path, expected_sha=None):
    # O_NOFOLLOW + fstat + a bounded read avoids following a replaced leaf symlink
    # or streaming unbounded content after the source has changed since import.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_IMAGE_BYTES:
            raise ValueError('Image exceeds inspection limits')
        content = stream.read(MAX_IMAGE_BYTES + 1)
        after = os.fstat(stream.fileno())
    if len(content) > MAX_IMAGE_BYTES or (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise ValueError('Image changed during inspection')
    if expected_sha and hashlib.sha256(content).hexdigest() != expected_sha:
        raise ValueError('Source changed since import')
    return content


def image_info(path):
    content = read_image(path)
    with warnings.catch_warnings():
        warnings.simplefilter('error', Image.DecompressionBombWarning)
        with Image.open(io.BytesIO(content)) as image:
            width, height = image.size
            if image.format not in IMAGE_FORMATS or width * height > MAX_IMAGE_PIXELS:
                raise ValueError('Unsupported or oversized raster image')
            mime = IMAGE_FORMATS[image.format]
            # Dimensions describe the display orientation, as do the generated derivatives.
            if image.getexif().get(274) in {5, 6, 7, 8}:
                width, height = height, width
        with Image.open(io.BytesIO(content)) as verified:
            verified.verify()
        with Image.open(io.BytesIO(content)) as decoded:
            decoded.load()
    return {'duration': None, 'has_video': False, 'has_audio': False,
            'media_kind': 'image', 'width': width, 'height': height,
            'mime_type': mime, 'size_bytes': len(content)}


def image_jpeg(content, max_edge=2048):
    """A browser-readable first-frame/page derivative, bounded independently of format."""
    from PIL import ImageOps
    with Image.open(io.BytesIO(content)) as source:
        if source.width * source.height > MAX_IMAGE_PIXELS or source.format not in IMAGE_FORMATS:
            raise ValueError('Unsupported or oversized raster image')
        image = ImageOps.exif_transpose(source).convert('RGB')
        image.thumbnail((max_edge, max_edge))
        result = io.BytesIO()
        image.save(result, format='JPEG', quality=85)
        return result.getvalue()


def source_matches(path, sha256):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return False
            return hashlib.file_digest(stream, 'sha256').hexdigest() == sha256
    except OSError:
        return False

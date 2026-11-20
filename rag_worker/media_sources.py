"""Bounded raster validation and original-source reads; no arbitrary-path API."""
import hashlib
import io
import os
from pathlib import Path
import stat
import warnings

from PIL import ExifTags, Image, ImageOps

from .browse_content import heif_type
from .task_models import CONVERTED_PICTURES, ItemFailed, converted_picture

IMAGE_SUFFIXES = {'.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff'} | CONVERTED_PICTURES
IMAGE_FORMATS = {'JPEG': 'image/jpeg', 'PNG': 'image/png', 'WEBP': 'image/webp',
                 'GIF': 'image/gif', 'BMP': 'image/bmp', 'TIFF': 'image/tiff'}
MAX_IMAGE_BYTES = 32 * 1024 * 1024
MAX_IMAGE_PIXELS = 40_000_000


def source_available(path):
    source = Path(path)
    return not source.is_symlink() and source.is_file()


def read_image(path, expected_sha=None, *, recording_id=None):
    from .source_bindings import binding_for, open_bound
    from .source_handles import SourceRefused
    try:
        binding = binding_for(recording_id, path=path, expected_sha=expected_sha)
    except SourceRefused:
        raise ValueError("Source identity is required or ambiguous") from None
    if binding is not None:
        from .source_handles import SourceRefused
        try:
            with open_bound(binding) as handle:
                content = handle.read_all(MAX_IMAGE_BYTES)
                if expected_sha and hashlib.sha256(content).hexdigest() != expected_sha:
                    raise ValueError('Source changed since import')
                return content
        except SourceRefused:
            raise ValueError('Source changed since import') from None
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


def _heif_copy(content, mime):
    if len(content) > MAX_IMAGE_BYTES:
        raise ValueError('Image exceeds inspection limits')
    try:
        return converted_picture(content, '.heic' if mime == 'image/heic' else '.heif')
    except (OSError, ItemFailed) as error:
        raise ValueError('This HEIC or HEIF picture could not be decoded') from error


def image_info(path, *, expected_sha=None):
    return image_details(read_image(path, expected_sha), suffix=Path(path).suffix.lower())


def image_details(content, *, suffix=''):
    """Catalogue metadata for already checked bytes, including the original size of HEIC/HEIF."""
    size_bytes = len(content)
    heif = None
    if suffix in CONVERTED_PICTURES:
        heif = heif_type(content)
        if heif is None:
            raise ValueError('This file is not a HEIC or HEIF picture')
        content, original_size = _heif_copy(content, heif)
    with warnings.catch_warnings():
        warnings.simplefilter('error', Image.DecompressionBombWarning)
        with Image.open(io.BytesIO(content)) as image:
            width, height = image.size
            if image.format not in IMAGE_FORMATS or width * height > MAX_IMAGE_PIXELS:
                raise ValueError('Unsupported or oversized raster image')
            mime = IMAGE_FORMATS[image.format]
            if heif is not None:
                # sips reports the stored dimensions and carries axis-swapping orientation into its JPEG.
                orientation = image.getexif().get(ExifTags.Base.Orientation)
                if orientation in (5, 6, 7, 8):
                    original_size = original_size[::-1]
            # Use the renderer's orientation handling. Pillow already applies
            # TIFF orientation during loading; a manual EXIF swap applies it twice.
            with ImageOps.exif_transpose(image) as oriented:
                width, height = oriented.size
        try:
            with Image.open(io.BytesIO(content)) as verified:
                verified.verify()
        except SyntaxError as error:
            raise ValueError('Image decode verification failed') from error
    if heif is not None:
        width, height = original_size
        mime = heif
    return {'duration': None, 'has_video': False, 'has_audio': False,
            'media_kind': 'image', 'width': width, 'height': height,
            'mime_type': mime, 'size_bytes': size_bytes}


def image_jpeg(content, max_edge=2048):
    """Bounded first-frame/page JPEG; composite transparency onto opaque white.

    Use the same background for inspection and indexing. Original bytes stay unchanged.
    """
    if (mime := heif_type(content)) is not None:
        content, _ = _heif_copy(content, mime)
    with Image.open(io.BytesIO(content)) as source:
        if source.width * source.height > MAX_IMAGE_PIXELS or source.format not in IMAGE_FORMATS:
            raise ValueError('Unsupported or oversized raster image')
        image = ImageOps.exif_transpose(source).convert('RGBA')
        image.thumbnail((max_edge, max_edge))
        background = Image.new('RGBA', image.size, 'white')
        image = Image.alpha_composite(background, image).convert('RGB')
        result = io.BytesIO()
        image.save(result, format='JPEG', quality=85)
        return result.getvalue()


def source_matches(path, sha256, *, recording_id=None):
    from .source_bindings import binding_for, open_bound
    from .source_handles import SourceRefused
    try:
        binding = binding_for(recording_id, path=path, expected_sha=sha256)
    except SourceRefused:
        return False
    if binding is not None:
        try:
            with open_bound(binding) as handle:
                return handle.sha256() == sha256
        except (SourceRefused, OSError):
            return False
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return False
            return hashlib.file_digest(stream, 'sha256').hexdigest() == sha256
    except OSError:
        return False

"""Typed one-image recognition, from the checked original to a reviewable result."""
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import cached_property
from hashlib import sha256
from io import BytesIO
from typing import Callable, Literal

READ_TEXT = 'read_text'
VISION_INSTRUCTION = ('Transcribe exactly as written. Do not normalise spelling or characters, expand abbreviations, '
                      'translate or describe the page. Keep line breaks where possible. Use [illegible] where you '
                      'cannot read the text. Return only the transcription.')
VISION_REVISION = 'vision-transcription-1'
PAGE_TOKENS = 8192
MAX_TEXT = 64_000


@dataclass(frozen=True)
class RecognitionPage:
    item_id: str
    source_revision: str
    raster: Callable[[], tuple[bytes, str, tuple[int, int]]]
    page_number: int | None = None

    @cached_property
    def prepared(self):
        return self.raster()

    def read_raster(self):
        return self.prepared[0]

    @property
    def mime(self):
        return self.prepared[1]

    @property
    def width_px(self):
        return self.prepared[2][0]

    @property
    def height_px(self):
        return self.prepared[2][1]

    @cached_property
    def raster_revision(self):
        return sha256(self.read_raster()).hexdigest()


@dataclass(frozen=True)
class RecognitionProvenance:
    engine: str
    model_id: str
    model_name: str
    model_version: str | None
    connection_label: str
    instruction_revision: str | None
    completed_at: str
    source_revision: str
    raster_revision: str | None
    engine_version: str | None = None
    destination: str = 'This Mac'


@dataclass(frozen=True)
class RecognitionLayout:
    width_px: int
    height_px: int
    regions: tuple
    lines: tuple
    reading_order: tuple[str, ...]


@dataclass(frozen=True)
class RecognitionResult:
    state: Literal['complete', 'incomplete']
    method: Literal['engine', 'vision_transcription', 'page_xml_import']
    text: str
    provenance: RecognitionProvenance
    layout: RecognitionLayout | None = None
    confidence: dict | None = None


def page_of(store, identity, suffix):
    from .task_input import item_content

    def raster():
        return _raster(item_content(store, identity), suffix)
    return RecognitionPage(identity.path, identity.fingerprint, raster)


def _raster(data, suffix):
    from PIL import Image, ImageOps
    from .task_models import CONVERTED_PICTURES, ItemFailed, check_picture, picture_as_jpeg

    if suffix in CONVERTED_PICTURES:
        data = picture_as_jpeg(data, suffix)
    try:
        with Image.open(BytesIO(data)) as image:
            if image.width * image.height > 50_000_000 or getattr(image, 'n_frames', 1) != 1:
                raise ValueError
            fmt = 'JPEG' if image.format == 'JPEG' else 'PNG'
            image = ImageOps.exif_transpose(image)
            # Encode only pixels. EXIF, metadata and embedded thumbnails stay with the original.
            image = image.convert('RGB')
            image.info.clear()
            output = BytesIO()
            image.save(output, fmt, **({'quality': 95} if fmt == 'JPEG' else {}))
            data, size = output.getvalue(), image.size
    except (OSError, ValueError, Image.DecompressionBombError):
        raise ItemFailed('Choose a readable, single-frame picture of up to 50 megapixels.') from None
    check_picture(len(data))
    return data, ('image/jpeg' if fmt == 'JPEG' else 'image/png'), size


def recognition_result(request, text, *, engine, model_id, model_name, model_version=None,
                       engine_version=None, method='vision_transcription', instruction_revision=VISION_REVISION,
                       truncated=False):
    from .task_models import ItemFailed, ModelResult

    if not isinstance(text, str) or len(text) > MAX_TEXT or '\x00' in text:
        raise ItemFailed('The model returned text MultiWell could not keep.')
    page = request.page
    provenance = RecognitionProvenance(engine, model_id, model_name, model_version, engine, instruction_revision,
                                       datetime.now(timezone.utc).isoformat(), page.source_revision,
                                       page.raster_revision, engine_version)
    payload = RecognitionResult('incomplete' if truncated else 'complete', method, text, provenance)
    return ModelResult(text, truncated=truncated, payload=payload)

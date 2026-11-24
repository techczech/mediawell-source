"""Typed picture and PDF-page recognition, from the checked original to a reviewable result."""
from dataclasses import dataclass
from datetime import datetime, timezone
from functools import cached_property
from hashlib import sha256
import re
from io import BytesIO
from typing import Callable, Literal

READ_TEXT = 'read_text'
VISION_INSTRUCTION = ('Transcribe exactly as written. Do not normalise spelling or characters, expand abbreviations, '
                      'translate or describe the page. Keep line breaks where possible. Use [illegible] where you '
                      'cannot read the text. Return only the transcription.')
VISION_REVISION = 'vision-transcription-1'
PAGE_TOKENS = 8192
MAX_TEXT = 64_000


def reading_field(page=None):
    return READ_TEXT if page is None else f'{READ_TEXT}_page_{page}'


def is_reading_field(field):
    return field == READ_TEXT or isinstance(field, str) and re.fullmatch(r'read_text_page_(?:[1-9][0-9]{0,3}|10000)', field) is not None


def page_of_field(field):
    return int(field.rsplit('_', 1)[-1]) if field != READ_TEXT and is_reading_field(field) else None


def reading_index_entry(field, active):
    """The accepted revision and the source bytes it read, bound into a literal-search anchor."""
    provenance = active.get('recognition')
    if not is_reading_field(field) or not isinstance(provenance, dict) or provenance.get('unavailable'):
        return None
    page = page_of_field(field) or 0
    revision, source = active.get('id'), provenance.get('source_revision')
    if (not isinstance(revision, str) or not re.fullmatch(r'[0-9a-f]{20}', revision)
            or not isinstance(source, str) or not re.fullmatch(r'[0-9a-f]{64}', source)
            or source != active.get('input_digest')):
        return None
    return {'anchor': f'{page}:{revision}:{source}', 'text': active.get('text', '')}


def reading_citation(anchor):
    match = re.fullmatch(r'(0|[1-9][0-9]{0,3}|10000):([0-9a-f]{20}):([0-9a-f]{64})', anchor)
    return (int(match[1]) or None, match[2], match[3]) if match else None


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
    page_xml: str | None = None


def page_of(store, identity, suffix, number=None, *, pdf=None):
    from .task_input import item_content, open_pdf
    from .task_models import ItemFailed

    def raster():
        if number is None:
            return _raster(item_content(store, identity), suffix)
        if pdf is not None:
            return _raster(pdf.picture(identity, number), '.jpg')
        with open_pdf(store, identity, text=False) as pages:
            if not 1 <= number <= pages.count:
                raise ItemFailed('This PDF has no page with that number. Choose another page.')
            drawn = pages.picture(number, read_ahead=1)
        return _raster(drawn, '.jpg')

    return RecognitionPage(identity.path, identity.fingerprint, raster, number)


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
                       truncated=False, connection_label=None, destination='This Mac'):
    from .task_models import ItemFailed, ModelResult

    if not isinstance(text, str) or len(text) > MAX_TEXT or '\x00' in text:
        raise ItemFailed('The model returned text MultiWell could not keep.')
    page = request.page
    provenance = RecognitionProvenance(engine, model_id, model_name, model_version, connection_label or engine, instruction_revision,
                                       datetime.now(timezone.utc).isoformat(), page.source_revision,
                                       page.raster_revision, engine_version, destination)
    payload = RecognitionResult('incomplete' if truncated else 'complete', method, text, provenance)
    return ModelResult(text, truncated=truncated, payload=payload)

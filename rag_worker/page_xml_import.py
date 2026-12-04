"""Keep a locally chosen PAGE XML reading in the item's ordinary proposal and revision record."""
from base64 import b64decode, b64encode
from binascii import Error as Base64Error
from dataclasses import asdict, replace
from datetime import datetime, timezone
from hashlib import sha256
from io import BytesIO
import json
from unicodedata import normalize
from uuid import uuid4

from .recognition_storage import acceptance_fields
from .page_xml import MAX_XML_BYTES, PageXmlError, TOO_BIG, parse_page_xml
from .recognition import READ_TEXT, RecognitionProvenance, RecognitionResult
from .task_models import MAX_PICTURE_BYTES
from .task_store import TaskError
from .vault_index import indexes
from .vault_record import ItemIdentity, TooLarge, kind_for

METHOD = 'page_xml_import'
CHANGED = 'The picture changed. Open it again and choose PAGE XML for that version of the image.'
MISSING = 'Open a readable picture in this vault before importing PAGE XML.'
NO_MATCH = 'The PAGE XML names a different image. Open the matching picture or export XML with its exact filename.'
UNAVAILABLE = 'This imported reading is unavailable. Discard it and import the XML again.'


def proposal_of(record):
    if record is None:
        return None
    for proposal in record.pending_proposals():
        if proposal.get('field') != READ_TEXT:
            continue
        recognition = proposal.get('recognition')
        # Keep a damaged import visible so it can still be discarded.
        if (isinstance(proposal.get('page_xml'), dict)
                or (isinstance(recognition, dict) and recognition.get('method') == METHOD)):
            return proposal
    return None


def saved_recognition(proposal):
    """Read the provenance of a staged import, independently of whether it can be discarded."""
    value = proposal.get('recognition')
    if not isinstance(value, dict) or value.get('method') != METHOD:
        return None
    required = ('engine', 'model_id', 'model_name', 'connection_label', 'completed_at', 'source_revision')
    optional = ('engine_version', 'model_version', 'instruction_revision', 'raster_revision', 'destination')
    if any(not isinstance(value.get(key), str) or not value[key] for key in required):
        return None
    if any(value.get(key) is not None and not isinstance(value[key], str) for key in optional):
        return None
    return value


def _active(record):
    return ((record.machine_entry(READ_TEXT) or {}).get('active') or {}).get('id')


def _source(store, path):
    try:
        return store.read_original(path, MAX_PICTURE_BYTES)
    except TooLarge:
        raise TaskError('This picture is larger than 20 MB, so PAGE XML cannot be imported for it.') from None
    except OSError:
        raise TaskError(MISSING) from None


def _picture(data):
    from PIL import Image
    try:
        with Image.open(BytesIO(data)) as picture:
            if picture.width * picture.height > 50_000_000 or getattr(picture, 'n_frames', 1) != 1:
                raise ValueError
            size = picture.size
            picture.load()
            format_, orientation = picture.format, picture.getexif().get(274, 1)
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        raise TaskError('Choose a readable, single-frame picture of up to 50 megapixels.') from None
    return size, format_, orientation


def _aligned(parsed, size, format_, orientation):
    layout = parsed.layout
    if size != (layout.width_px, layout.height_px):
        reason = 'The XML dimensions differ from the picture. Export from this exact image to show lines.'
    elif format_ not in ('PNG', 'JPEG') or orientation != 1 or parsed.orientation_uncertain:
        reason = 'The image orientation or pixel mapping could not be confirmed. Export from an unrotated PNG or JPEG to show lines.'
    else:
        return layout, ('Some coordinates were omitted. Export again with valid points inside the image.'
                        if parsed.rejected_geometry else None)

    return replace(layout, regions=tuple(region | {'polygon_px': None} for region in layout.regions),
                   lines=tuple(line | {'polygon_px': None, 'baseline_px': None} for line in layout.lines)), reason


def _evidence(value):
    if not isinstance(value, str):
        raise TaskError('Choose one local PAGE XML file.')
    if len(value) > 4 * ((MAX_XML_BYTES + 2) // 3):
        raise TaskError(TOO_BIG)
    try:
        data = b64decode(value, validate=True)
        return data, parse_page_xml(data)
    except PageXmlError as error:
        raise TaskError(str(error)) from None
    except (Base64Error, ValueError):
        raise TaskError('Choose one readable PAGE XML file.') from None


def import_page_xml(store, path, encoded, watch):
    name = path.rsplit('/', 1)[-1]
    if kind_for(name) != 'image':
        raise TaskError(MISSING)
    raw, parsed = _evidence(encoded)
    # Selecting the picture is the association. The XML filename is a claim to compare, never a path to open.
    if normalize('NFC', parsed.image_name) != normalize('NFC', name):
        raise TaskError(NO_MATCH)

    watch()
    data = _source(store, path)
    source_revision = sha256(data).hexdigest()
    identity = ItemIdentity(source_revision, path, 'image', len(data))
    record = store.load(path) or store.create(identity)
    if record.meta['fingerprint'] != source_revision:
        raise TaskError(CHANGED)
    if proposal_of(record):
        raise TaskError('This picture already has an imported reading waiting for review. Accept or discard it before importing another.')
    size, format_, orientation = _picture(data)
    layout, warning = _aligned(parsed, size, format_, orientation)
    provenance = RecognitionProvenance(
        engine=parsed.engine or parsed.creator or 'Producer not reported', model_id='Model not reported',
        model_name='Model not reported', model_version=None, connection_label='Local file',
        instruction_revision=None, completed_at=datetime.now(timezone.utc).isoformat(),
        source_revision=source_revision, raster_revision=source_revision if format_ in ('PNG', 'JPEG') else None,
        engine_version=parsed.engine_version,
    )
    reading = RecognitionResult('complete', METHOD, parsed.text, provenance, layout, parsed.confidence)
    # A new explicit import is a distinct proposal, even for an identical file.
    pid = record.propose(READ_TEXT, reading.text, model=provenance.model_name,
                         instruction_version=f'page-xml-import-{uuid4().hex}', input_digest=source_revision,
                         generated_at=provenance.completed_at)
    proposal = next(p for p in record.pending_proposals() if p['id'] == pid)
    proposal['recognition'] = asdict(provenance) | {'method': reading.method}
    proposal['page_xml'] = {
        'namespace': parsed.namespace, 'creator': parsed.creator, 'image_name': parsed.image_name,
        'sha256': sha256(raw).hexdigest(), 'bytes_base64': b64encode(raw).decode('ascii'),
        'layout': asdict(reading.layout), 'confidence': reading.confidence, 'warning': warning,
    }
    proposal['expected_active'] = _active(record)
    store.save(record, lambda: _check_current(store, path, source_revision, watch))
    return {'saved': True}


def _check_current(store, path, digest, watch):
    watch()
    if sha256(_source(store, path)).hexdigest() != digest:
        raise TaskError(CHANGED)


def decide_page_xml(store, vault_id, path, pid, action, revision, watch):
    if action not in ('accept', 'discard') or not isinstance(pid, str) or not isinstance(revision, str):
        raise TaskError('Choose an imported reading, then accept or discard it.')
    record = store.load(path)
    proposal = proposal_of(record)
    if not proposal or proposal['id'] != pid or record._base != revision:
        raise TaskError('The imported reading changed. Reopen the picture to review it.')
    if action == 'discard':
        record.remove_proposal(pid)
        store.save(record, watch)
        return {'saved': True}

    source_revision = proposal['input_digest']
    if record.meta['fingerprint'] != source_revision or kind_for(path.rsplit('/', 1)[-1]) != 'image':
        raise TaskError(CHANGED)
    _check_current(store, path, source_revision, watch)
    if proposal['expected_active'] != _active(record):
        raise TaskError('The accepted reading changed. Discard this proposal and import the XML again to review it.')
    page_xml = proposal.get('page_xml')
    encoded = page_xml.get('bytes_base64') if isinstance(page_xml, dict) else None
    if not isinstance(encoded, str):
        raise TaskError(UNAVAILABLE)
    try:
        raw = b64decode(encoded, validate=True)
    except (Base64Error, ValueError):
        raise TaskError(UNAVAILABLE) from None
    if sha256(raw).hexdigest() != page_xml.get('sha256'):
        raise TaskError(UNAVAILABLE)
    recognition = saved_recognition(proposal)
    if recognition is None:
        raise TaskError(UNAVAILABLE)
    extra = {'recognition': recognition, 'page_xml': page_xml, 'from_proposal': pid}
    ident = record._make_revision(READ_TEXT, proposal['text'], proposal['model'], None, proposal['instruction_version'],
                                  source_revision, proposal['generated_at'])['id']
    extra.update(acceptance_fields(record, READ_TEXT, ident))
    record.add_machine_revision(
        READ_TEXT, proposal['text'], model=proposal['model'], instruction_version=proposal['instruction_version'],
        input_digest=source_revision, generated_at=proposal['generated_at'], extra=extra,
    )
    record.remove_proposal(pid)
    store.save(record, lambda: _check_current(store, path, source_revision, watch))
    indexed = indexes.refresh_record_item(vault_id, store, path)
    return {'saved': True, 'indexPending': not indexed}


def display_details(value):
    """No XML bytes or image references go to the window. Bound display even for a record edited on disk."""
    if not isinstance(value, dict):
        return None
    shown = {key: value.get(key) for key in ('namespace', 'layout', 'confidence', 'warning')}
    if len(json.dumps(shown, ensure_ascii=True)) > 512 * 1024:
        return None
    return shown

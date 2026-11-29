"""Bounded speaker-note extraction from a checked PPTX copy."""
from copy import copy
import logging
import posixpath
import zipfile
from xml.etree.ElementTree import TreeBuilder
from xml.parsers import expat
from zlib import error as DeflateError

from .document_tools import TEXT_MAX

MAX_ENTRIES = 10_000
MAX_DIRECTORY_BYTES = 16 * 1024**2
MAX_PART_BYTES = 4 * 1024**2
MAX_XML_BYTES = 64 * 1024**2
MAX_SLIDES = 2_000
MAX_NOTE_BYTES = 64 * 1024
# XML text can double in JSON (quotes, backslashes, tabs and newlines), plus each row's fixed fields.
NOTES_FILE_MAX = 2 * TEXT_MAX + MAX_SLIDES * 80

_P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
_A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
_REL = '{http://schemas.openxmlformats.org/package/2006/relationships}'
_SLIDE = _R + '/slide'
_NOTES = _R + '/notesSlide'
_PRESENTATION = 'ppt/presentation.xml'
_log = logging.getLogger(__name__)


class _Refused(ValueError):
    pass


def _refuse(*_):
    raise _Refused


def _tree(data):
    parser = expat.ParserCreate(namespace_separator='}')
    tree = TreeBuilder()
    depth = elements = 0

    def expanded(name):
        return '{' + name if '}' in name else name

    def start(name, attrs):
        nonlocal depth, elements
        depth += 1
        elements += 1
        if depth > 48 or elements > 48_000 or len(attrs) > 64:
            raise _Refused
        tree.start(expanded(name), {expanded(key): value for key, value in attrs.items()})

    def end(name):
        nonlocal depth
        tree.end(expanded(name))
        depth -= 1

    parser.StartElementHandler, parser.EndElementHandler = start, end
    parser.CharacterDataHandler = tree.data
    parser.StartDoctypeDeclHandler = parser.EntityDeclHandler = parser.ExternalEntityRefHandler = _refuse
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)
    parser.Parse(data, True)
    return tree.close()


def _rels(part, owner):
    folder, name = posixpath.split(owner)
    root = part(posixpath.join(folder, '_rels', name + '.rels'), optional=True)
    if root is None:
        return {}
    if root.tag != _REL + 'Relationships':
        raise _Refused
    rels = {}
    for rel in root.findall(_REL + 'Relationship'):
        key = rel.get('Id')
        if not key or key in rels:
            raise _Refused
        rels[key] = rel
    return rels


def _target(owner, rel):
    target = rel.get('Target', '')
    if (rel.get('TargetMode', 'Internal') != 'Internal' or not target or target.startswith('/')
            or any(mark in target for mark in ('\\', ':', '%', '?', '#', '\0'))):
        raise _Refused
    path = posixpath.normpath(posixpath.join(posixpath.dirname(owner), target))
    if path in ('.', '..') or path.startswith('../'):
        raise _Refused
    return path


def _notes_text(part, slide):
    related = [rel for rel in _rels(part, slide).values() if rel.get('Type') == _NOTES]
    if len(related) != 1:
        return None
    note = _target(slide, related[0])
    reverse = [rel for rel in _rels(part, note).values() if rel.get('Type') == _SLIDE]
    if len(reverse) != 1 or _target(note, reverse[0]) != slide:
        return None
    root = part(note)
    if root.tag != _P + 'notes':
        raise _Refused
    paragraphs = []
    for shape in root.findall(f'{_P}cSld/{_P}spTree/{_P}sp'):
        placeholder = shape.find(f'{_P}nvSpPr/{_P}nvPr/{_P}ph')
        if placeholder is None or placeholder.get('type') != 'body':
            continue
        for paragraph in shape.findall(f'{_P}txBody/{_A}p'):
            words = []
            for node in paragraph.iter():
                if node.tag == _A + 't':
                    words.append(node.text or '')
                elif node.tag == _A + 'br':
                    words.append('\n')
            paragraphs.append(''.join(words))
    return '\n'.join(paragraphs) if paragraphs else None


def _extract(archive, pdf_pages, stopped):
    remaining_xml = MAX_XML_BYTES

    def part(name, *, optional=False):
        nonlocal remaining_xml
        if stopped():
            raise _Refused
        try:
            info = archive.getinfo(name)
        except KeyError:
            if optional:
                return None
            raise _Refused from None
        if (info.file_size > min(MAX_PART_BYTES, remaining_xml)
                or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
            raise _Refused
        # ZipExtFile normally truncates at the central-directory size, even when the
        # compressed stream yields more. Let it observe one extra byte before enforcing it.
        probe = copy(info)
        probe.file_size += 1
        with archive.open(probe) as stream:
            data = stream.read(probe.file_size)
        if len(data) != info.file_size:
            raise _Refused
        remaining_xml -= len(data)
        return _tree(data)

    root = part(_PRESENTATION)
    lists = root.findall(_P + 'sldIdLst')
    if root.tag != _P + 'presentation' or len(lists) != 1 or not 0 < len(lists[0]) <= MAX_SLIDES:
        raise _Refused
    rels = _rels(part, _PRESENTATION)
    notes, seen, page, kept = [], set(), 0, False
    remaining_notes = TEXT_MAX
    for number, entry in enumerate(lists[0], 1):
        rel = rels.get(entry.get('{' + _R + '}id'))
        if entry.tag != _P + 'sldId' or rel is None or rel.get('Type') != _SLIDE:
            raise _Refused
        slide = _target(_PRESENTATION, rel)
        if slide in seen:
            raise _Refused
        seen.add(slide)
        desc = part(slide)
        if desc.tag != _P + 'sld':
            raise _Refused
        hidden = desc.get('show') in ('0', 'false')
        page += not hidden
        value = _notes_text(part, slide)
        kept |= value is not None
        text = value or ''
        size = len(text.encode('utf-8'))
        cut = size > min(MAX_NOTE_BYTES, remaining_notes)
        if not cut:
            remaining_notes -= size
        notes.append({'slide': number, 'page': None if hidden else page, 'notes': '' if cut else text, 'cut': cut})
    if stopped():
        return []
    if page != pdf_pages:
        _log.warning('PPTX speaker notes omitted: %d visible slides but %d PDF pages', page, pdf_pages)
        return []
    return notes if kept else []


def read_notes(path, pdf_pages, *, stopped=lambda: False):
    """Read attributed notes, or return no notes if the archive or attribution fails its bounds."""
    try:
        with open(path, 'rb') as source:
            end = zipfile._EndRecData(source)
            if (end is None or end[zipfile._ECD_ENTRIES_TOTAL] > MAX_ENTRIES
                    or end[zipfile._ECD_SIZE] > MAX_DIRECTORY_BYTES):
                return []
            with zipfile.ZipFile(source) as archive:
                members = archive.infolist()
                if len(members) > MAX_ENTRIES or len({info.filename for info in members}) != len(members):
                    return []
                return _extract(archive, pdf_pages, stopped)
    except (OSError, ValueError, LookupError, RuntimeError, EOFError, DeflateError, zipfile.BadZipFile, expat.ExpatError):
        return []


def valid_notes(found):
    """Validate the whole shelf sidecar before any range of it can be served."""
    if not isinstance(found, list) or not 0 < len(found) <= MAX_SLIDES:
        return False
    page, total = 0, 0
    for number, row in enumerate(found, 1):
        if (not isinstance(row, dict) or set(row) != {'slide', 'page', 'notes', 'cut'}
                or type(row['slide']) is not int or row['slide'] != number
                or not isinstance(row['notes'], str) or not isinstance(row['cut'], bool)):
            return False
        if row['page'] is not None:
            page += 1
            if type(row['page']) is not int or row['page'] != page:
                return False
        size = len(row['notes'].encode('utf-8'))
        total += size
        if size > MAX_NOTE_BYTES or total > TEXT_MAX:
            return False
    return True

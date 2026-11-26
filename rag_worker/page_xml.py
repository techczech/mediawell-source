"""Read the PAGE page-content subset used for recognition. No schema resolution or I/O."""
from dataclasses import dataclass
import re
from xml.etree.ElementTree import TreeBuilder
from xml.parsers import expat

from .recognition import MAX_TEXT, RecognitionLayout

MAX_XML_BYTES = 1024 * 1024
MAX_DEPTH = 48
MAX_ELEMENTS = 24_000
MAX_POINTS = 12_000
MAX_LAYOUT_ITEMS = 2_048
NAMESPACES = {
    f'http://schema.primaresearch.org/PAGE/gts/pagecontent/{date}'
    for date in ('2013-07-15', '2016-07-15', '2017-07-15', '2018-07-15', '2019-07-15', '2024-07-15')
}
REGIONS = frozenset({
    'TextRegion', 'ImageRegion', 'LineDrawingRegion', 'GraphicRegion', 'TableRegion',
    'ChartRegion', 'MapRegion', 'SeparatorRegion', 'MathsRegion', 'ChemRegion',
    'MusicRegion', 'AdvertRegion', 'NoiseRegion', 'UnknownRegion', 'CustomRegion',
})
GROUPS = ('OrderedGroup', 'UnorderedGroup', 'OrderedGroupIndexed', 'UnorderedGroupIndexed')
TOO_BIG = 'This PAGE XML file is larger than 1 MB. Export a single page and choose that file.'
INVALID = 'This PAGE XML has an invalid page structure. Export one page and choose the new XML file.'
UNSAFE = 'This XML uses a document type or entity declarations. Export PAGE XML without a DTD and try again.'
TOO_COMPLEX = 'This PAGE XML is too complex to import. Export a simpler single page.'
BAD_ORDER = 'This PAGE XML has conflicting reading order. Correct the indices and region references, then re-export.'


class PageXmlError(ValueError):
    pass


@dataclass(frozen=True)
class PageXml:
    image_name: str
    namespace: str
    text: str
    layout: RecognitionLayout
    confidence: dict | None
    creator: str | None
    engine: str | None
    engine_version: str | None
    orientation_uncertain: bool
    rejected_geometry: bool


def _parse(data):
    if len(data) > MAX_XML_BYTES:
        raise PageXmlError(TOO_BIG)
    parser = expat.ParserCreate(namespace_separator='}')
    tree = TreeBuilder()
    depth = count = 0

    def expanded(name):
        return '{' + name if '}' in name else name

    def start(name, attrs):
        nonlocal depth, count
        depth += 1
        count += 1
        if depth > MAX_DEPTH or count > MAX_ELEMENTS or len(attrs) > 64:
            raise PageXmlError(TOO_COMPLEX)
        tree.start(expanded(name), attrs)

    def end(name):
        nonlocal depth
        tree.end(expanded(name))
        depth -= 1

    def refuse(*_):
        raise PageXmlError(UNSAFE)

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = tree.data
    parser.StartDoctypeDeclHandler = refuse
    parser.EntityDeclHandler = refuse
    parser.ExternalEntityRefHandler = refuse
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)
    try:
        parser.Parse(data, True)
    except (expat.ExpatError, LookupError, ValueError) as error:
        if isinstance(error, PageXmlError):
            raise
        raise PageXmlError('This file is not readable XML. Export PAGE XML again and choose the new file.') from None
    return tree.close()


def _integer(value):
    value = value.strip() if value else ''
    return int(value) if re.fullmatch(r'\+?[0-9]{1,9}', value) else None


def _score(value, scope):
    if value is None or len(value) > 32:
        return None
    try:
        score = float(value)
    except ValueError:
        return None
    return {'value': score, 'scale': '0–1', 'scope': scope} if 0 <= score <= 1 else None


def _one(element, name):
    matches = element.findall(name)
    if len(matches) > 1:
        raise PageXmlError(INVALID)
    return matches[0] if matches else None


def _text_equiv(element, q):
    choices = []
    for equiv in element.findall(q('TextEquiv')):
        text = _one(equiv, q('Unicode'))
        if text is not None:
            if len(text):
                raise PageXmlError(INVALID)
            choices.append((_integer(equiv.get('index')), text.text or '', equiv.get('conf')))
    if not choices:
        return None, None
    indexed = [choice for choice in choices if choice[0] is not None]
    _, text, confidence = min(indexed, key=lambda choice: choice[0]) if indexed else choices[0]
    return text, confidence


def _by_index(entries):
    declared = [index for index, _ in entries if index is not None]
    if len(set(declared)) != len(declared):
        raise PageXmlError(BAD_ORDER)
    return [value for _, value in sorted(entries, key=lambda entry: (entry[0] is None, entry[0] or 0))]


def _export_index(element):
    # Transkribus and other exporters put explicit indices in PAGE's custom field.
    matches = re.findall(r'\breadingOrder\s*\{\s*index\s*:\s*([0-9]{1,9})\s*;\s*\}', element.get('custom', ''))
    if len(matches) > 1:
        raise PageXmlError(BAD_ORDER)
    return _integer(matches[0]) if matches else None


def _region_order(page, regions, q):
    order = _one(page, q('ReadingOrder'))
    if order is None:
        return _by_index([(_export_index(element), id_) for id_, element in regions.items()])
    source_order = {key: index for index, key in enumerate(regions)}

    def references(group):
        if not group.tag.startswith(q('')):
            raise PageXmlError(BAD_ORDER)
        kind = group.tag[len(q('')):]
        if kind not in GROUPS:
            raise PageXmlError(BAD_ORDER)
        ordered = kind.startswith('Ordered')
        entries = []
        for child in group:
            name = child.tag.removeprefix(q(''))
            if child.tag == q(name) and name in GROUPS:
                ids = references(child)
            elif child.tag in (q('RegionRef'), q('RegionRefIndexed')) and child.get('regionRef') in regions:
                ids = [child.get('regionRef')]
            else:
                raise PageXmlError(BAD_ORDER)
            index = _integer(child.get('index'))
            if ordered and index is None:
                raise PageXmlError(BAD_ORDER)
            key = index if ordered else min((source_order[id_] for id_ in ids), default=len(regions))
            entries.append((key, ids))
        return [id_ for block in (_by_index(entries) if ordered else
                                 [ids for _, ids in sorted(entries, key=lambda entry: entry[0])]) for id_ in block]

    if len(order) != 1:
        raise PageXmlError(BAD_ORDER)
    named = references(order[0])
    seen = set(named)
    if len(seen) != len(named):
        raise PageXmlError(BAD_ORDER)
    return named + [id_ for id_ in regions if id_ not in seen]


class _Geometry:
    def __init__(self, width, height, q):
        self.width, self.height, self.q = width, height, q
        self.remaining = MAX_POINTS
        self.rejected = False

    def read(self, element, name, minimum):
        points = _one(element, self.q(name))
        if points is None:
            return None
        tokens = points.get('points', '').split(None, 512)
        if len(tokens) > self.remaining or len(tokens) > 512:
            self.rejected = True
            return None
        self.remaining -= len(tokens)
        accepted = []
        for token in tokens:
            match = re.fullmatch(r'([0-9]{1,9}),([0-9]{1,9})', token)
            if match:
                x, y = map(int, match.groups())
                if x < self.width and y < self.height:
                    accepted.append((x, y))
        if len(accepted) != len(tokens) or len(set(accepted)) < minimum:
            self.rejected = True
            return None
        if minimum == 3 and not sum(x * v - y * u for (x, y), (u, v) in zip(accepted, accepted[1:] + accepted[:1])):
            self.rejected = True
            return None
        return accepted


def _producer(metadata, q):
    if metadata is None:
        return None, None, None
    creator = _one(metadata, q('Creator'))
    creator = ((creator.text or '').strip()[:200] or None) if creator is not None else None
    # OCR-D writes the executable and its own version in recognition/text processing metadata.
    recognition = [item for item in metadata.findall(q('MetadataItem'))
                   if item.get('type') == 'processingStep' and item.get('name') == 'recognition/text']
    if len(recognition) != 1:
        return creator, None, None
    step = recognition[0]
    engine = step.get('value', '').strip()
    if not engine or len(engine) > 200:
        return creator, None, None
    versions = {label.get('value', '').strip()
                for group in step.findall(q('Labels'))
                if group.get('externalModel') == 'ocrd-tool' and group.get('externalId') == 'version'
                for label in group.findall(q('Label')) if label.get('type') == engine}
    version = next(iter(versions)) if len(versions) == 1 else ''
    return creator, engine, version if 0 < len(version) <= 200 else None


def parse_page_xml(data: bytes) -> PageXml:
    root = _parse(data)
    namespace, _, name = root.tag.removeprefix('{').partition('}')
    if name != 'PcGts' or namespace not in NAMESPACES:
        raise PageXmlError('This XML file is not a PAGE XML export MultiWell can read. Export PAGE XML (2013 to 2024 versions) and choose that file.')

    def q(name):
        return f'{{{namespace}}}{name}'

    page = _one(root, q('Page'))
    if page is None or sum(1 for _ in root.iter(q('Page'))) != 1:
        raise PageXmlError(INVALID)
    image = page.get('imageFilename', '')
    if not image.strip() or len(image) > 4096:
        raise PageXmlError('This PAGE XML does not identify one image. Export it with the original picture filename.')
    width, height = (_integer(page.get(key)) for key in ('imageWidth', 'imageHeight'))
    if not width or not height:
        raise PageXmlError('PAGE XML must give positive image dimensions. Export it again with its image width and height.')

    structure = {'Page', 'ReadingOrder', 'TextRegion', 'TextLine', 'TextEquiv', 'Unicode', 'Coords', 'Baseline'}
    if any(node.tag.rsplit('}', 1)[-1] in structure and not node.tag.startswith(q('')) for node in root.iter()):
        raise PageXmlError(INVALID)
    regions, all_ids, placed_lines = {}, set(), set()
    region_names = {q(kind) for kind in REGIONS}

    def identity(element):
        id_ = element.get('id')
        if not id_ or len(id_) > 200 or id_ in all_ids:
            raise PageXmlError(INVALID)
        if len(all_ids) == MAX_LAYOUT_ITEMS:
            raise PageXmlError(TOO_COMPLEX)
        all_ids.add(id_)
        return id_

    def collect(parent):
        for element in parent:
            if element.tag in region_names:
                regions[identity(element)] = element
                collect(element)

    collect(page)
    geometry = _Geometry(width, height, q)
    layout_regions, lines, fragments = [], [], []
    for id_ in _region_order(page, regions, q):
        element = regions[id_]
        layout_regions.append({'id': id_, 'polygon_px': geometry.read(element, 'Coords', 3)})
        if element.tag != q('TextRegion'):
            continue
        block = []
        for line in _by_index([(_export_index(node), node) for node in element.findall(q('TextLine'))]):
            placed_lines.add(line)
            text, confidence = _text_equiv(line, q)
            lines.append({'id': identity(line), 'region_id': id_, 'text': text if text is not None else '',
                          'polygon_px': geometry.read(line, 'Coords', 3), 'baseline_px': geometry.read(line, 'Baseline', 2),
                          'confidence': _score(confidence, 'line')})
            if text is not None:
                block.append(text)
        if not block:
            text, _ = _text_equiv(element, q)
            if text is not None:
                block.append(text)
        fragments.extend(block)
    if set(root.iter(q('TextLine'))) != placed_lines or set(root.iter(q('TextRegion'))) - set(regions.values()):
        raise PageXmlError(INVALID)
    text, confidence = _text_equiv(page, q)
    if text is None and not fragments and any(node.text for node in root.iter(q('Unicode'))):
        raise PageXmlError('This XML has no page, region or line transcription. Export PAGE XML with line text.')
    text = '\n'.join(fragments) if text is None else text
    if len(text) > MAX_TEXT or sum(len(line['text']) for line in lines) > MAX_TEXT:
        raise PageXmlError('This PAGE XML has too much text for one reading. Export a smaller page.')
    creator, engine, version = _producer(_one(root, q('Metadata')), q)
    orientation = page.get('orientation', '0')
    try:
        rotated = float(orientation) != 0
    except ValueError:
        rotated = True
    layout = RecognitionLayout(width, height, tuple(layout_regions), tuple(lines), tuple(line['id'] for line in lines))
    return PageXml(image, namespace, text, layout, _score(confidence, 'page') or _score(page.get('conf'), 'page'),
                   creator, engine, version, rotated or page.get('mirrored', 'false') not in ('false', '0'), geometry.rejected)

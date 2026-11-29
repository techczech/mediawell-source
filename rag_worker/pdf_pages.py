"""A PDF's pages: the text of each and a picture of any, made by the system's own PDF reader.

PDFKit comes with macOS, so a PDF needs nothing installed. It runs the way `document_tools` runs
LibreOffice: on a copy of the checked bytes in a private folder that is always removed, under
sandbox-exec with no network, writing only in that folder, under the guard that bounds time, files
and memory and ends the tool if this process dies. It is a separate process, so a damaged PDF can
only fail itself. The profile allows no mach services at all, not even fonts. Read text can explicitly draw a page with an embedded text layer.

Nothing is kept. Pages are read for one item of one run and go with the folder, so the only derived
files in a vault stay those of `document_derived`, and the original is never opened by the tool.

`open_pages` takes `fill`, which writes the PDF into an open file and may return the digest of what
it wrote, so a source's own checks stay with its source.
"""
from contextlib import contextmanager
import json
import os
import stat
import time

from .browse_documents import HEAD_BYTES, check_head, is_sql_dump
from .document_tools import _profile, _Run, _text_of, Tools, digest_file, workspace
from .source_handles import SourceRefused

OSASCRIPT = '/usr/bin/osascript'
MAX_PAGES = 10_000
MAX_EDGE = 1536             # the same still as ingestion's, so a page lands in the same space as a picture
PAGE_TEXT_CHARS = 200_000
TEXT_ROOM = 64 * 1024 * 1024
PICTURE_BYTES = 8 * 1024 * 1024
READ_AHEAD = 8
DEADLINE = 1800.0           # for one file: its text and every page drawn, together
# So that an empty page with a scanner's smudge or a page number is not a page of text.
MIN_WORDS_CHARS = 16

# `run` is given the PDF, the folder to write in, and either "text" or the page numbers to draw.
SCRIPT = r'''
ObjC.import('Foundation'); ObjC.import('PDFKit'); ObjC.import('AppKit');
function save(text, path) {
  $(text).writeToFileAtomicallyEncodingError(path, false, $.NSUTF8StringEncoding, null);
}
function run(argv) {
  var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (doc.isNil()) { throw new Error('unreadable'); }
  if (doc.isLocked) { save(JSON.stringify({locked: true}), argv[1] + '/pages.json'); return ''; }
  var count = Number(doc.pageCount), limit = Number(argv[3]);
  if (argv[2] === 'count') {
    save(JSON.stringify({count: count}), argv[1] + '/pages.json');
    return '';
  }
  if (argv[2] === 'text') {
    var pages = [];
    for (var i = 0; i < Math.min(count, limit); i++) {
      var words = doc.pageAtIndex(i).string;
      pages.push(words.isNil() ? '' : ObjC.unwrap(words).substring(0, PAGE_TEXT_CHARS));
    }
    save(JSON.stringify({count: count, pages: pages}), argv[1] + '/pages.json');
    return '';
  }
  argv[2].split(',').forEach(function (number) {
    var page = doc.pageAtIndex(Number(number) - 1);
    var box = page.boundsForBox(1), turned = Number(page.rotation) % 180 !== 0;
    var wide = turned ? box.size.height : box.size.width, high = turned ? box.size.width : box.size.height;
    var scale = MAX_EDGE / Math.max(wide, high, 1);
    var image = page.thumbnailOfSizeForBox($.NSMakeSize(Math.max(1, Math.round(wide * scale)), Math.max(1, Math.round(high * scale))), 1);
    var drawn = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
    var options = $.NSDictionary.dictionaryWithObjectForKey($.NSNumber.numberWithDouble(0.85), $.NSImageCompressionFactor);
    drawn.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, options).writeToFileAtomically(argv[1] + '/page-' + number + '.jpg', false);
  });
  return '';
}
'''.replace('PAGE_TEXT_CHARS', str(PAGE_TEXT_CHARS)).replace('MAX_EDGE', str(MAX_EDGE))


class LockedPdf(Exception):
    """This PDF asks for a password. MultiWell does not ask for one."""


class TooManyPages(Exception):
    pass


def _pdfkit(run, path, script, what):
    profile = _profile(run.space.folder, (OSASCRIPT,), ())
    run.tool(profile, [OSASCRIPT, '-l', 'JavaScript', script, path, run.space.out, what, str(MAX_PAGES + 1)])


def _page_result(out, room):
    path = os.path.join(out, 'pages.json')
    raw, cut = _text_of(path, room)
    if cut:
        raise SourceRefused('too-large')
    os.unlink(path)
    try:
        found = json.loads(raw)
    except ValueError:
        raise SourceRefused('document-unreadable') from None
    if not isinstance(found, dict):
        raise SourceRefused('document-unreadable')
    if found.get('locked') is True:
        raise LockedPdf
    count = found.get('count')
    if type(count) is not int or count < 0:
        raise SourceRefused('document-unreadable')
    if count > MAX_PAGES:
        raise TooManyPages
    return count, found.get('pages')


def prepared_page_count(run, path):
    """Count a converter's PDF in its private workspace, within the conversion's own budget."""
    script = os.path.join(run.space.home, 'notes-pages.js')
    with open(script, 'x', encoding='utf-8') as stream:
        stream.write(SCRIPT)
    _pdfkit(run, path, script, 'count')
    return _page_result(run.space.out, 4096)[0]


class Pages:
    """One PDF, open in its private folder. Numbers are the page numbers a person reads, from 1."""

    def __init__(self, space, deadline, fingerprint, *, text=True, count=None):
        self.space, self.end = space, time.monotonic() + deadline
        self.script = os.path.join(space.home, 'pages.js')
        with open(self.script, 'x', encoding='utf-8') as stream:
            stream.write(SCRIPT)
        self.drawn = {}
        self.fingerprint = fingerprint
        if text:
            self.texts = self._read_text()
            self._count = len(self.texts)
        elif count is None:
            self._count, self.texts = self._read_pages(text=False)
        else:
            self._count, self.texts = count, None
        self.check_copy()

    @property
    def count(self):
        return self._count

    def _tool(self, what):
        remaining = self.end - time.monotonic()
        if remaining <= 0:      # the file has one budget: a tool gets what is left of it
            raise SourceRefused('timeout')
        run = _Run(self.space, Tools(), remaining, lambda: False)
        _pdfkit(run, self.space.input, self.script, what)

    def _read_text(self):
        return self._read_pages(text=True)[1]

    def _read_pages(self, *, text):
        self._tool('text' if text else 'count')
        count, pages = _page_result(self.space.out, TEXT_ROOM if text else 4096)
        if text and (not isinstance(pages, list) or len(pages) != count or not all(isinstance(page, str) for page in pages)):
            raise SourceRefused('document-unreadable')
        return count, pages

    def text(self, number):
        return self.texts[number - 1].strip()

    def scanned(self, number):
        """A page with no text to speak of. If it holds anything, it holds it as a picture."""
        return len(self.text(number)) < MIN_WORDS_CHARS

    def check_copy(self):
        if digest_file(self.space.input) != self.fingerprint:
            raise SourceRefused('changed')

    def picture(self, number, *, read_ahead=READ_AHEAD, selected=None):
        """The page as JPEG bytes. A few pages are drawn at a go, since the tool costs a start each time."""
        from .media_sources import image_jpeg
        if not 1 <= number <= self.count:
            raise SourceRefused('document-unreadable')
        if number not in self.drawn:
            ahead = (list(range(number, min(number + read_ahead, self.count + 1)))
                     if selected is None else [page for page in selected if number <= page <= self.count][:read_ahead])
            if number not in ahead:
                raise SourceRefused('document-unreadable')
            self.drawn = {}
            self.check_copy()
            self._tool(','.join(str(page) for page in ahead))
            drawn = {page: self._drawn(page) for page in ahead}
            self.check_copy()
            self.drawn = drawn
        return image_jpeg(self.drawn[number], max_edge=MAX_EDGE)

    def _drawn(self, page):
        path = os.path.join(self.space.out, f'page-{page}.jpg')
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            with os.fdopen(fd, 'rb') as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    raise SourceRefused('document-unreadable')
                data = stream.read(PICTURE_BYTES + 1)
        finally:
            os.unlink(path)
        if len(data) > PICTURE_BYTES:
            raise SourceRefused('too-large')
        return data


def blank(jpeg):
    """Whether a drawn page has nothing on it: such a page is no place to find anything."""
    import io
    from PIL import Image
    with Image.open(io.BytesIO(jpeg)) as image:
        low, high = image.convert('L').getextrema()
    return high - low < 12


@contextmanager
def open_pages(fill, fingerprint=None, deadline=DEADLINE, *, text=True, count=None):
    """Pages of the PDF `fill` writes. Raises SourceRefused, LockedPdf or TooManyPages. With `fingerprint`,
    what was copied must be those bytes. The copy is confirmed again when the block ends, since the
    tool could write to it: a block that ended well read from the bytes that were checked."""
    with workspace('.pdf') as space:
        descriptor = os.open(space.input, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
        try:
            copied = fill(descriptor)
        finally:
            os.close(descriptor)
        copied = copied or digest_file(space.input)
        if fingerprint is not None and copied != fingerprint:
            raise SourceRefused('changed')
        with open(space.input, 'rb') as stream:
            head = stream.read(HEAD_BYTES)
        if is_sql_dump(head):
            raise SourceRefused('sql')
        check_head(head, 'pdf')
        yield Pages(space, deadline, copied, text=text, count=count)
        if digest_file(space.input) != copied:
            raise SourceRefused('changed')

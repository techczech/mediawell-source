"""Proof for research-pptx-speaker-notes-2026-11-29: what the current PPTX path keeps, and a bounded notes read.

    <python 3.11+> proof_notes.py REPO_ROOT FIXTURE.pptx SCRATCH_FOLDER

Part 1 runs MultiWell's own conversion (`document_tools.make`, sandboxed LibreOffice and pandoc, on a private copy)
and reports whether any note reaches text.md or the slides PDF. Part 2 reads the notes from the same private copy
with a bounded, stdlib-only reader and pairs each with its slide's reading position and PDF page. Writes only in
SCRATCH_FOLDER. Prints JSON.
"""
import json
import os
import posixpath
import shutil
import subprocess
import sys
import zipfile
from xml.parsers import expat

MAX_ENTRIES = 10_000          # a deck with more parts is refused, not read
MAX_PART = 4 * 1024 * 1024    # per XML part, uncompressed
MAX_SLIDES = 2_000
MAX_NOTE = 64 * 1024          # per slide, UTF-8 bytes
MAX_NOTES = 1024 * 1024       # whole deck
MAX_DEPTH = 64
P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PR = 'http://schemas.openxmlformats.org/package/2006/relationships'
SLIDE_REL = R + '/slide'
NOTES_REL = R + '/notesSlide'


class Refused(Exception):
    pass


def part(archive, name):
    try:
        info = archive.getinfo(name)
    except KeyError:
        raise Refused(f'missing part {name}') from None
    if info.file_size > MAX_PART:
        raise Refused(f'part too large {name}')
    with archive.open(info) as stream:
        data = stream.read(MAX_PART + 1)
    if len(data) > MAX_PART:
        raise Refused(f'part larger than it says {name}')
    return data


def elements(data, want):
    """(tag, attributes, depth) events and text, with no DTD, no entities and bounded depth: page_xml's rule."""
    out, depth = [], [0]
    parser = expat.ParserCreate(namespace_separator=' ')

    def start(tag, attrs):
        depth[0] += 1
        if depth[0] > MAX_DEPTH:
            raise Refused('too deep')
        out.append(('start', tag, attrs, depth[0]))

    def end(tag):
        out.append(('end', tag, None, depth[0]))
        depth[0] -= 1

    def doctype(*_args):
        raise Refused('doctype')

    def entity(*_args):
        raise Refused('entity')
    parser.StartElementHandler, parser.EndElementHandler = start, end
    parser.CharacterDataHandler = lambda text: out.append(('text', text, None, depth[0])) if want else None
    parser.StartDoctypeDeclHandler = doctype
    parser.EntityDeclHandler = entity
    parser.Parse(data, True)
    return out


def rels(archive, owner):
    folder, name = posixpath.split(owner)
    found = {}
    try:
        data = part(archive, posixpath.join(folder, '_rels', name + '.rels'))
    except Refused:
        return found
    for kind, tag, attrs, _depth in elements(data, False):
        if kind == 'start' and tag == f'{PR} Relationship':
            if attrs.get('TargetMode') == 'External':
                continue
            target = posixpath.normpath(posixpath.join(folder, attrs.get('Target', '')))
            if target.startswith(('..', '/')):
                continue
            found[attrs.get('Id')] = (attrs.get('Type'), target)
    return found


def note_text(data):
    """Paragraphs of the notes body placeholder only (not the slide image or the page number)."""
    paragraphs, in_shape, is_body, para, inside_t = [], False, False, None, False
    shape_paras = []
    for kind, tag, attrs, _depth in elements(data, True):
        if kind == 'start' and tag == f'{P} sp':
            in_shape, is_body, shape_paras = True, False, []
        elif kind == 'end' and tag == f'{P} sp':
            if is_body:
                paragraphs.extend(shape_paras)
            in_shape = False
        elif in_shape and kind == 'start' and tag == f'{P} ph' and attrs.get('type') == 'body':
            is_body = True
        elif in_shape and kind == 'start' and tag == f'{A} p':
            para = []
        elif in_shape and kind == 'end' and tag == f'{A} p':
            shape_paras.append(''.join(para))
            para = None
        elif kind == 'start' and tag == f'{A} t':
            inside_t = True
        elif kind == 'end' and tag == f'{A} t':
            inside_t = False
        elif kind == 'start' and tag == f'{A} br' and para is not None:
            para.append('\n')
        elif kind == 'text' and inside_t and para is not None:
            para.append(tag)
    text = '\n'.join(paragraphs).strip()
    return text.encode()[:MAX_NOTE].decode('utf-8', 'ignore'), len(text.encode()) > MAX_NOTE


def read_notes(path):
    with zipfile.ZipFile(path) as archive:
        if len(archive.infolist()) > MAX_ENTRIES:
            raise Refused('too many parts')
        main = 'ppt/presentation.xml'
        links = rels(archive, main)
        order = [attrs.get(f'{R} id') for kind, tag, attrs, _d in elements(part(archive, main), False) if kind == 'start' and tag == f'{P} sldId']
        if len(order) > MAX_SLIDES:
            raise Refused('too many slides')
        slides, room, page = [], MAX_NOTES, 0
        for position, rid in enumerate(order, 1):
            kind, slide = links.get(rid, (None, None))
            if kind != SLIDE_REL:
                raise Refused(f'slide {position} has no slide part')
            root = next(attrs for k, tag, attrs, _d in elements(part(archive, slide), False) if k == 'start')
            hidden = root.get('show') in ('0', 'false')
            if not hidden:
                page += 1
            notes_parts = [target for kind, target in rels(archive, slide).values() if kind == NOTES_REL]
            text, cut, attributed = '', False, None
            if len(notes_parts) == 1:
                back = [target for kind, target in rels(archive, notes_parts[0]).values() if kind == SLIDE_REL]
                attributed = back == [slide]          # the notes part names this slide back
                if attributed:
                    text, cut = note_text(part(archive, notes_parts[0]))
                    text = text.encode()[:max(room, 0)].decode('utf-8', 'ignore')
                    room -= len(text.encode())
            slides.append({'slide': position, 'page': None if hidden else page, 'hidden': hidden, 'part': slide,
                           'notes_part': notes_parts[0] if len(notes_parts) == 1 else None, 'attributed': attributed,
                           'notes': text, 'cut': cut or room < 0})
        return slides


def current_path(repo, fixture, scratch):
    sys.path.insert(0, repo)
    from rag_worker.document_tools import find_tools, make, workspace
    tools = find_tools()
    with workspace('.pptx') as space:
        shutil.copy(fixture, space.input)
        made = make(space, 'slides', '.pptx', tools)
        pdf = os.path.join(scratch, os.path.basename(fixture) + '.slides.pdf')
        shutil.copy(made.pdf, pdf)
        text = made.text or ''
        with open(os.path.join(scratch, os.path.basename(fixture) + '.text.md'), 'w') as stream:
            stream.write(text)
        notes = read_notes(space.input)    # the same private copy the tools read
    pages = []
    count = int(next(line.split()[-1] for line in subprocess.run(['/opt/homebrew/bin/pdfinfo', pdf], capture_output=True, text=True).stdout.splitlines() if line.startswith('Pages:')))
    for number in range(1, count + 1):
        pages.append(' '.join(subprocess.run(['/opt/homebrew/bin/pdftotext', '-f', str(number), '-l', str(number), pdf, '-'], capture_output=True, text=True).stdout.split()))
    return {'tools': {'soffice': bool(tools.soffice), 'pandoc': tools.pandoc}, 'text_md': text, 'pdf_pages': pages,
            'note_in_text': 'NOTE-' in text, 'note_in_pdf': any('NOTE-' in page for page in pages), 'notes': notes}


if __name__ == '__main__':
    repo, fixture, scratch = sys.argv[1:4]
    os.makedirs(scratch, exist_ok=True)
    print(json.dumps(current_path(repo, fixture, scratch), indent=1, ensure_ascii=False))

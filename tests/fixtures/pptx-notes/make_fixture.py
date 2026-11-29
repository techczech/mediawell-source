"""Makes the made-up PPTX fixtures for the speaker-notes research (2026-11-29).

All content is invented. LibreOffice turns a flat ODP into a PPTX; the zip is then rewritten so that the slide
and notes part names no longer follow the reading order, and the slide ids are not ascending. A reader that
pairs notes with slides by file number, or slides with pages by id, attributes notes wrongly.

    python3 -I make_fixture.py OUT_FOLDER

Writes OUT_FOLDER/notes-reordered.pptx and OUT_FOLDER/notes-reordered-hidden.pptx (the blank-notes slide hidden).
Reading order of both: Harbour opening (noted), Tide tables (blank notes), Lighthouse (noted).
"""
import os
import re
import subprocess
import sys
import tempfile
import zipfile

SOFFICE = '/Applications/LibreOffice.app/Contents/MacOS/soffice'
NS = ('xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" '
      'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" '
      'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" '
      'xmlns:xlink="http://www.w3.org/1999/xlink"')
SLIDES = (('Harbour opening', 'Harbour opening words', 'NOTE-A: mention the tide tables first.'),
          ('Tide tables', 'Tide tables words', ''),
          ('Lighthouse', 'Lighthouse words', 'NOTE-C: close on the lighthouse photograph.'))
# Reading position -> part number in the rewritten file. Slides and notes are shuffled differently.
SLIDE_PART = {1: 3, 2: 1, 3: 2}
NOTES_PART = {1: 2, 2: 3, 3: 1}
SLIDE_IDS = (300, 256, 271)


def fodp(hidden):
    pages = []
    for number, (name, words, note) in enumerate(SLIDES, 1):
        show = ' presentation:visibility="hidden"' if hidden and number == 2 else ''
        notes = f'<text:p>{note}</text:p>' if note else ''
        pages.append(f'<draw:page draw:name="{name}" draw:master-page-name="Default" draw:style-name="dp{number}"{show}>'
                     f'<draw:frame svg:width="20cm" svg:height="4cm" svg:x="2cm" svg:y="2cm"><draw:text-box><text:p>{words}</text:p></draw:text-box></draw:frame>'
                     f'<presentation:notes><draw:frame presentation:class="notes" svg:width="16cm" svg:height="10cm" svg:x="2cm" svg:y="14cm">'
                     f'<draw:text-box>{notes}</draw:text-box></draw:frame></presentation:notes></draw:page>')
    return (f'<?xml version="1.0" encoding="UTF-8"?><office:document {NS} office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.presentation">'
            '<office:automatic-styles><style:page-layout style:name="PM1"><style:page-layout-properties/></style:page-layout>'
            + ''.join(f'<style:style style:name="dp{n}" style:family="drawing-page"><style:drawing-page-properties presentation:visibility="{"hidden" if hidden and n == 2 else "visible"}"/></style:style>' for n in (1, 2, 3))
            + '</office:automatic-styles><office:master-styles><style:master-page style:name="Default" style:page-layout-name="PM1"/></office:master-styles>'
            f'<office:body><office:presentation>{"".join(pages)}</office:presentation></office:body></office:document>')


def notes_part(note, number):
    """A notes part as PowerPoint writes one: slide picture, body placeholder (the notes) and slide number. LibreOffice's own
    export puts notes in a plain text box, which is not what decks from PowerPoint hold, so the part is replaced."""
    body = f'<a:p><a:r><a:rPr lang="en-GB"/><a:t>{note}</a:t></a:r></a:p>' if note else '<a:p><a:endParaRPr lang="en-GB"/></a:p>'
    return ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
            'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree>'
            '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
            '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr>'
            '<p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>'
            '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>'
            f'<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>{body}</p:txBody></p:sp>'
            '<p:sp><p:nvSpPr><p:cNvPr id="4" name="Slide Number Placeholder 3"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>'
            f'<p:nvPr><p:ph type="sldNum" sz="quarter" idx="5"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-GB"/><a:t>{number}</a:t></a:r></a:p></p:txBody></p:sp>'
            '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>')


def renamed(name):
    """A part name with slide and notes numbers moved to their shuffled numbers (one pass, so no chains)."""
    name = re.sub(r'(?<![A-Za-z])slide([0-9]+)\.xml', lambda m: f'slide{SLIDE_PART[int(m.group(1))]}.xml', name)
    return re.sub(r'notesSlide([0-9]+)\.xml', lambda m: f'notesSlide{NOTES_PART[int(m.group(1))]}.xml', name)


def shuffle(source, target):
    with zipfile.ZipFile(source) as plain, zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as out:
        for name in plain.namelist():
            data = plain.read(name)
            found = re.fullmatch(r'ppt/notesSlides/notesSlide([0-9]+)\.xml', name)
            if found:    # LibreOffice numbers notes in reading order before the shuffle
                position = int(found.group(1))
                data = notes_part(SLIDES[position - 1][2], position).encode()
            if name.endswith(('.xml', '.rels')):
                text = renamed(data.decode('utf-8'))
                if name == 'ppt/presentation.xml':
                    ids = iter(SLIDE_IDS)
                    text = re.sub(r'<p:sldId id="[0-9]+"', lambda m: f'<p:sldId id="{next(ids)}"', text)
                data = text.encode('utf-8')
            out.writestr(renamed(name), data)


def main(out):
    os.makedirs(out, exist_ok=True)
    with tempfile.TemporaryDirectory() as work:
        for hidden, stem in ((False, 'notes-reordered'), (True, 'notes-reordered-hidden')):
            flat = os.path.join(work, f'{stem}.fodp')
            with open(flat, 'w', encoding='utf-8') as stream:
                stream.write(fodp(hidden))
            profile = os.path.join(work, 'profile')
            subprocess.run([SOFFICE, f'-env:UserInstallation=file://{os.path.realpath(profile)}', '--headless', '--norestore', '--nolockcheck',
                            '--nodefault', '--convert-to', 'pptx:Impress MS PowerPoint 2007 XML', '--outdir', work, flat],
                           check=True, timeout=120, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            shuffle(os.path.join(work, f'{stem}.pptx'), os.path.join(out, f'{stem}.pptx'))


if __name__ == '__main__':
    main(sys.argv[1])

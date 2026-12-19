"""Conversions with LibreOffice and pandoc: real runs on small made-up files, and stand-ins for hangs and crashes."""
from fastapi import FastAPI
from fastapi.testclient import TestClient
from tests.test_vault_search import ONE, TWO, VAULT, SEARCH_TASK, SearchBase, text_pdf
from rag_worker import browse_api, desktop_api, desktop_inference, index_places, pptx_indexing, pptx_notes, task_embedding, task_runner
from rag_worker.storage import database
from rag_worker.task_input import item_parts
from rag_worker.task_runner import find_words
from rag_worker.vault_index import indexes
from rag_worker.task_models import ItemFailed
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from zlib import crc32
from unittest import mock

from rag_worker.browse_documents import document_format
from rag_worker.browse_locations import BrowseError, LocationRegistry, REFUSALS, kind_of
from rag_worker import document_derived
from rag_worker.document_derived import Conversions, FIELD_TEXT, MissingTool, Shelf, item_text, private_cache, valid_manifest
from rag_worker import document_tools
from rag_worker.document_tools import PANDOCS, SOFFICE, Tools, check_source, find_tools, make, missing_for, office_socket, office_url, tool_versions, workspace
from rag_worker.source_handles import SourceRefused
from rag_worker.task_input import item_content
from rag_worker.vault_record import RecordStore, kind_for

OFFICE = os.access(SOFFICE, os.X_OK)
PANDOC = PANDOCS[0] if os.access(PANDOCS[0], os.X_OK) else None
needs_office = unittest.skipUnless(OFFICE, 'LibreOffice is not installed')
needs_pandoc = unittest.skipUnless(PANDOC, 'pandoc is not installed')
FOLDER_ID = 'a' * 32
VAULT_ID = 'b' * 32
PPTX_NOTES = Path(__file__).parent / 'fixtures' / 'pptx-notes'
_NOTES_PART = 'ppt/notesSlides/notesSlide2.xml'
_NOTES_RELS = 'ppt/notesSlides/_rels/notesSlide2.xml.rels'
_SLIDE_RELS = 'ppt/slides/_rels/slide3.xml.rels'

FODP = '''<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.presentation">
<office:automatic-styles><style:page-layout style:name="PM1"><style:page-layout-properties/></style:page-layout></office:automatic-styles>
<office:master-styles><style:master-page style:name="Default" style:page-layout-name="PM1"/></office:master-styles>
<office:body><office:presentation>
<draw:page draw:name="One" draw:master-page-name="Default"><draw:frame svg:width="20cm" svg:height="4cm" svg:x="2cm" svg:y="2cm"><draw:text-box><text:p>Slide one words</text:p></draw:text-box></draw:frame>EXTRA</draw:page>
<draw:page draw:name="Two" draw:master-page-name="Default"><draw:frame svg:width="20cm" svg:height="4cm" svg:x="2cm" svg:y="2cm"><draw:text-box><text:p>Slide two words</text:p></draw:text-box></draw:frame></draw:page>
</office:presentation></office:body></office:document>'''
FODS = '''<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.spreadsheet">
<office:body><office:spreadsheet>
<table:table table:name="First"><table:table-row><table:table-cell office:value-type="string"><text:p>harbour</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="12"><text:p>12</text:p></table:table-cell></table:table-row></table:table>
<table:table table:name="Druhy list"><table:table-row><table:table-cell office:value-type="string"><text:p>Příliš žluťoučký</text:p></table:table-cell></table:table-row></table:table>
</office:spreadsheet></office:body></office:document>'''
HTML = '<html><body><h1>Harbour notes</h1><p>A paragraph with <b>bold</b> words. Příliš.</p></body></html>'
MACRO_ODT = '''<?xml version="1.0" encoding="UTF-8"?>
<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0" xmlns:ooo="http://openoffice.org/2004/office" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:dom="http://www.w3.org/2001/xml-events" office:version="1.3" office:mimetype="application/vnd.oasis.opendocument.text">
<office:scripts><office:script script:language="ooo:Basic"><ooo:libraries><ooo:library-embedded ooo:name="Standard"><ooo:module ooo:name="Module1"><ooo:source-code>CODE</ooo:source-code></ooo:module></ooo:library-embedded></ooo:libraries></office:script>
<office:event-listeners><script:event-listener script:language="ooo:script" script:event-name="dom:load" xlink:href="vnd.sun.star.script:Standard.Module1.Main?language=Basic&amp;location=document" xlink:type="simple"/></office:event-listeners></office:scripts>
<office:body><office:text><text:p>Words beside a macro</text:p></office:text></office:body></office:document>'''
KAMENICKY = {'č': 0x87, 'ř': 0xa9, 'í': 0xa1, 'š': 0xa8, 'ž': 0x91, 'ť': 0x9f, 'ů': 0x96, 'ň': 0xa4, 'ú': 0xa3, 'ě': 0x88, 'ď': 0x83, 'á': 0xa0, 'é': 0x82, 'ó': 0xa2, 'ý': 0x98}
T602_WORDS = 'Příliš žluťoučký kůň úpěl ďábelské ódy'


def maker(source, to, target_folder):
    """A made-up sample from a made-up source, with a throwaway LibreOffice profile and no sandbox: this is the test's own bytes."""
    with tempfile.TemporaryDirectory() as profile:
        subprocess.run([SOFFICE, f'-env:UserInstallation=file://{os.path.realpath(profile)}', '--headless', '--norestore', '--nolockcheck', '--nodefault',
                        '--convert-to', to, '--outdir', str(target_folder), str(source)], check=True, timeout=120, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


class ReaderChecks:
    def items(self, registry, location):
        deadline = time.monotonic() + 10
        while registry.state(location)['discovery'] == 'running' and time.monotonic() < deadline:
            time.sleep(.02)
        return {row['name']: row for row in registry.page(location)['items']}

    def settled(self, conversions, row, seconds=120):
        ref = row['locationId'], row['itemId'], row['revision']
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            answer = conversions.prepare(*ref)
            if answer['state'] != 'preparing':
                return answer
            time.sleep(.05)
        self.fail('still preparing')

    def bytes_of(self, conversions, row, output, size):
        ref = row['locationId'], row['itemId'], row['revision']
        data, offset = b'', 0
        while offset < size:
            part = conversions.read(*ref, output, offset, 1024 * 1024)
            data += base64.b64decode(part['data'])
            offset += part['length']
        return data


@needs_office
class Samples(ReaderChecks, unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.base = Path(os.path.realpath(tempfile.mkdtemp(prefix='mw-derived-')))
        cls.addClassCleanup(shutil.rmtree, cls.base, True)
        source = cls.base / 'sources'
        source.mkdir()
        (source / 'deck.fodp').write_text(FODP.replace('EXTRA', ''), encoding='utf-8')
        (source / 'book.fods').write_text(FODS, encoding='utf-8')
        (source / 'note.html').write_text(HTML, encoding='utf-8')
        cls.samples = cls.base / 'samples'
        cls.samples.mkdir()
        for name, to in (('deck.fodp', 'ppt'), ('deck.fodp', 'pptx'), ('deck.fodp', 'odp'), ('book.fods', 'xls'), ('book.fods', 'xlsx'),
                         ('note.html', 'doc:MS Word 97'), ('note.html', 'docx:MS Word 2007 XML')):
            maker(source / name, to, cls.samples)
        shutil.copy(cls.samples / 'deck.ppt', cls.samples / 'deck.pps')
        # A presentation with macros in name: a PPTX saved under the macro-enabled type with made-up macro bytes.
        with zipfile.ZipFile(cls.samples / 'deck.pptx') as plain, zipfile.ZipFile(cls.samples / 'macro.pptm', 'w', zipfile.ZIP_DEFLATED) as macro:
            for name in plain.namelist():
                data = plain.read(name)
                if name == '[Content_Types].xml':
                    data = data.replace(b'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml', b'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml')
                    data = data.replace(b'<Default ', b'<Default Extension="bin" ContentType="application/vnd.ms-office.vbaProject"/><Default ', 1)
                if name == 'ppt/_rels/presentation.xml.rels':
                    data = data.replace(b'</Relationships>', b'<Relationship Id="rIdVba" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>')
                macro.writestr(name, data)
            macro.writestr('ppt/vbaProject.bin', b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1 made-up macro storage')
        (cls.samples / 'czech.602').write_bytes(b'@CT 0\r\n' + bytes(KAMENICKY.get(c, ord(c)) for c in T602_WORDS) + b'\r\n')
        # WordPerfect 5 written by hand: the file header and one line. The only WordPerfect sample there is here.
        (cls.samples / 'hand.wp5').write_bytes(b'\xffWPC' + (16).to_bytes(4, 'little') + bytes([1, 10, 0, 0]) + b'\0\0\0\0Harbour by hand\x0a')
        cls.tools = find_tools()

    def stand_in(self, body):
        tool = Path(tempfile.mkdtemp(prefix='fake-', dir=self.base)) / 'LibreOffice.app' / 'Contents' / 'MacOS' / 'soffice'
        tool.parent.mkdir(parents=True)
        tool.write_text('#!/bin/sh\n' + body)
        tool.chmod(0o755)
        return Tools(str(tool), None, ('/bin', '/usr/bin', '/private/var/select'))

    def folder_copy(self, *names):
        """A plain folder holding these samples, and a registry with it open."""
        folder = Path(tempfile.mkdtemp(prefix='folder-', dir=self.base))
        for name in names:
            shutil.copy(self.samples / name, folder / name)
        registry = LocationRegistry()
        self.addCleanup(registry.close)
        info = folder.stat()
        return folder, registry, registry.grant(str(folder), info.st_dev, info.st_ino)['locationId']

    def vault_copy(self, *names):
        """The same as a vault folder with a record folder, granted the way main grants it."""
        folder = Path(tempfile.mkdtemp(prefix='vault-', dir=self.base))
        record = Path(tempfile.mkdtemp(prefix='record-', dir=self.base))
        for name in names:
            shutil.copy(self.samples / name, folder / name)
        registry = LocationRegistry()
        self.addCleanup(registry.close)
        info, place = folder.stat(), record.stat()
        vault = {'id': VAULT_ID, 'folder': FOLDER_ID, 'record': {'path': str(record), 'device': str(place.st_dev), 'inode': str(place.st_ino)}}
        location = registry.grant(str(folder), info.st_dev, info.st_ino, 'vault', 'c' * 32, vault)['locationId']
        return folder, record, registry, location

    def service(self, registry, **options):
        cache = Path(tempfile.mkdtemp(prefix='cache-', dir=self.base))
        cache.chmod(0o700)
        conversions = Conversions(registry, cache, **options)
        self.addCleanup(conversions.close)
        return conversions, cache


class Presentations(Samples):
    def changed_notes_deck(self, name, part=None, change=None, *, excess_entries=False, forged_size=False):
        target = self.samples / name
        with (zipfile.ZipFile(PPTX_NOTES / 'notes-reordered.pptx') as original,
              zipfile.ZipFile(target, 'w', zipfile.ZIP_DEFLATED) as modified):
            for member in original.namelist():
                data = original.read(member)
                modified.writestr(member, change(data) if member == part else data)
            if excess_entries:
                for number in range(10_000):
                    modified.writestr(f'unused/{number}.txt', '')
            if forged_size:
                prefix = original.read(part)
                # Even a matching CRC for the declared prefix must not hide extra output.
                info = modified.getinfo(part)
                info.file_size, info.CRC = len(prefix), crc32(prefix)
        if forged_size:
            # Keep the two headers consistent so the ZIP still opens in the slide converter.
            with target.open('r+b') as stream:
                stream.seek(info.header_offset + 14)
                stream.write(info.CRC.to_bytes(4, 'little'))
                stream.seek(info.header_offset + 22)
                stream.write(info.file_size.to_bytes(4, 'little'))

    def test_pptx_speaker_notes_follow_the_slide_and_pdf_page(self):
        names = ('notes-reordered.pptx', 'notes-reordered-hidden.pptx')
        for name in names:
            shutil.copyfile(PPTX_NOTES / name, self.samples / name)
        folder, record, registry, location = self.vault_copy(*names)
        before = {path.name: path.read_bytes() for path in folder.iterdir()}
        conversions, _cache = self.service(registry)
        rows = self.items(registry, location)
        for name, pages in zip(names, ([1, 2, 3], [1, None, 2])):
            with self.subTest(name=name):
                row = rows[name]
                answer = self.settled(conversions, row)
                self.assertEqual(answer['state'], 'ready', answer)
                self.assertGreater(answer['notesBytes'], 0)
                notes = json.loads(self.bytes_of(conversions, row, 'notes', answer['notesBytes']))
                self.assertEqual([(note['slide'], note['page'], note['notes'], note['cut']) for note in notes], [
                    (1, pages[0], 'NOTE-A: mention the tide tables first.', False),
                    (2, pages[1], '', False),
                    (3, pages[2], 'NOTE-C: close on the lighthouse photograph.', False),
                ])
                self.assertNotIn(b'NOTE-', self.bytes_of(conversions, row, 'text', answer['textBytes']))
                self.assertTrue(self.bytes_of(conversions, row, 'pdf', answer['pdfBytes']).startswith(b'%PDF-'))
        self.assertEqual({path.name: path.read_bytes() for path in folder.iterdir()}, before)
        self.assertEqual([path.name for path in record.iterdir()], ['_multiwell'])
        self.assertEqual([path.name for path in (record / '_multiwell').iterdir()], ['derived'])

    def test_unsafe_pptx_note_parts_are_omitted_and_the_deck_still_opens(self):
        target = b'Target="../notesSlides/notesSlide2.xml"'
        self.changed_notes_deck('doctype.pptx', _NOTES_PART,
                                lambda data: data.replace(b'?><p:notes', b'?><!DOCTYPE p:notes [<!ENTITY sample "fixture">]><p:notes'))
        self.changed_notes_deck('entries.pptx', excess_entries=True)
        self.changed_notes_deck('forged-size.pptx', _NOTES_PART, lambda data: data + b' ', forged_size=True)
        self.changed_notes_deck('oversized-part.pptx', _NOTES_PART, lambda data: data + b' ' * (4 * 1024**2))
        self.changed_notes_deck('external.pptx', _SLIDE_RELS, lambda data: data.replace(
            target, b'Target="file:///__multiwell_fixture__/outside.xml" TargetMode="External"'))
        self.changed_notes_deck('outside.pptx', _SLIDE_RELS, lambda data: data.replace(
            target, b'Target="../../../outside.xml"'))
        names = ('doctype.pptx', 'entries.pptx', 'forged-size.pptx', 'oversized-part.pptx', 'external.pptx', 'outside.pptx')
        folder, registry, location = self.folder_copy(*names)
        before = {path.name: path.read_bytes() for path in folder.iterdir()}
        conversions, _cache = self.service(registry)
        for name, row in self.items(registry, location).items():
            with self.subTest(name=name):
                answer = self.settled(conversions, row, seconds=document_tools.DEADLINE + 5)
                self.assertEqual(answer['state'], 'ready', answer)
                self.assertEqual(answer['notesBytes'], 0)
                self.assertTrue(self.bytes_of(conversions, row, 'pdf', answer['pdfBytes']).startswith(b'%PDF-'))
        self.assertEqual({path.name: path.read_bytes() for path in folder.iterdir()}, before)

    def test_a_wrong_backlink_and_an_oversized_body_leave_other_slide_notes(self):
        self.changed_notes_deck('wrong-slide.pptx', _NOTES_RELS,
                                lambda data: data.replace(b'../slides/slide3.xml', b'../slides/slide1.xml'))
        self.changed_notes_deck('oversized-note.pptx', _NOTES_PART,
                                lambda data: data.replace(b'NOTE-A', b'x' * (64 * 1024 + 1)))
        _folder, registry, location = self.folder_copy('wrong-slide.pptx', 'oversized-note.pptx')
        conversions, _cache = self.service(registry)
        for name, row in self.items(registry, location).items():
            with self.subTest(name=name):
                answer = self.settled(conversions, row)
                self.assertEqual(answer['state'], 'ready', answer)
                self.assertGreater(answer['notesBytes'], 0)
                notes = json.loads(self.bytes_of(conversions, row, 'notes', answer['notesBytes']))
                self.assertEqual(notes[0], {'slide': 1, 'page': 1, 'notes': '', 'cut': name == 'oversized-note.pptx'})
                self.assertEqual(notes[2]['notes'], 'NOTE-C: close on the lighthouse photograph.')

    def test_pptx_notes_require_a_matching_pdf_page_count(self):
        name = 'notes-reordered.pptx'
        shutil.copyfile(PPTX_NOTES / name, self.samples / name)
        _folder, registry, location = self.folder_copy(name)
        conversions, _cache = self.service(registry)
        row = self.items(registry, location)[name]
        with (mock.patch('rag_worker.pdf_pages.prepared_page_count', return_value=2),
              self.assertLogs('rag_worker.pptx_notes', 'WARNING') as logged):
            answer = self.settled(conversions, row)
        self.assertEqual((answer['state'], answer['notesBytes']), ('ready', 0))
        self.assertIn('3 visible slides but 2 PDF pages', logged.output[0])
        self.assertTrue(self.bytes_of(conversions, row, 'pdf', answer['pdfBytes']).startswith(b'%PDF-'))

    def test_pptx_shelf_reads_version_one_and_refuses_tampered_notes(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from rag_worker import browse_api
        from rag_worker.document_derived import slides_pdf
        from rag_worker.pptx_notes import NOTES_FILE_MAX

        name = 'notes-reordered.pptx'
        shutil.copyfile(PPTX_NOTES / name, self.samples / name)
        folder, record, registry, location = self.vault_copy(name)
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        identity = store.identify(f'{FOLDER_ID}/{name}')
        tools, versions = tool_versions(find_tools())
        old_key = f'{identity.fingerprint}-{tools.signature}'
        shelf_path = record / '_multiwell' / 'derived'
        old = shelf_path / old_key
        old.mkdir(parents=True)
        legacy = {'schema_version': 1, 'fingerprint': identity.fingerprint, 'format': 'slides', 'tools': versions,
                  'made_at': '2026-11-28T11:00:00Z', 'pdf': True, 'text': True, 'truncated': False, 'sheets': []}
        (old / 'manifest.json').write_text(json.dumps(legacy))
        (old / 'text.md').write_text('Words kept by an earlier conversion')
        (old / 'slides.pdf').write_bytes(b'%PDF-1.7 synthetic earlier slides')
        old_bytes = {file.name: file.read_bytes() for file in old.iterdir()}
        with Shelf(store.derived_folder()) as shelf:
            self.assertEqual(shelf.manifest(old_key, identity.fingerprint), legacy)
        with mock.patch.object(document_derived, 'make', side_effect=AssertionError('reconverted during read')):
            self.assertEqual(item_text(store, identity, 'slides', tools=tools), old_bytes['text.md'].decode())
        with tempfile.TemporaryFile() as target:
            self.assertTrue(slides_pdf(store, identity, target.fileno(), tools))
            target.seek(0)
            self.assertEqual(target.read(), old_bytes['slides.pdf'])

        conversions, _cache = self.service(registry)
        row = self.items(registry, location)[name]
        answer = self.settled(conversions, row)
        self.assertEqual(answer['state'], 'ready', answer)
        self.assertGreater(answer['notesBytes'], 0)
        self.assertEqual({file.name: file.read_bytes() for file in old.iterdir()}, old_bytes)
        sidecar, = shelf_path.glob('*/notes.json')
        notes = json.loads(sidecar.read_bytes())

        app = FastAPI()
        app.include_router(browse_api.router)
        route = f'/api/browse/items/{row["locationId"]}/{row["itemId"]}/derived'
        query = dict(revision=row['revision'], output='notes', offset=0, length=19)
        with mock.patch.object(browse_api, 'conversions', conversions), TestClient(app) as client:
            result = client.get(route, params=query)
            self.assertEqual(result.status_code, 200, result.text)
            self.assertEqual(result.json()['mime'], 'application/json')
            self.assertEqual(base64.b64decode(result.json()['data']), sidecar.read_bytes()[:19])
            malformed = [
                json.dumps([notes[0] | {'extra': 'fixture'}, *notes[1:]]).encode(),
                json.dumps([notes[0] | {'page': 2}, notes[1] | {'page': 1}, notes[2]]).encode(),
                b' ' * (NOTES_FILE_MAX + 1),
            ]
            for data in malformed:
                sidecar.write_bytes(data)
                self.assertEqual(client.get(route, params=query).status_code, REFUSALS['unavailable'][0])
            self.assertEqual(client.get(route, params=query | {'output': 'pdf'}).status_code, 200)

    def test_each_presentation_opens_as_slides_addressed_as_pages(self):
        names = ('deck.ppt', 'deck.pptx', 'deck.odp', 'deck.pps', 'macro.pptm')
        folder, registry, location = self.folder_copy(*names)
        before = {name: (folder / name).read_bytes() for name in names}
        conversions, cache = self.service(registry)
        rows = self.items(registry, location)
        for name in names:
            answer = self.settled(conversions, rows[name])
            self.assertEqual(answer['state'], 'ready', (name, answer))
            pdf = self.bytes_of(conversions, rows[name], 'pdf', answer['pdfBytes'])
            self.assertTrue(pdf.startswith(b'%PDF-'), name)
            self.assertEqual(len(re.findall(rb'/Type\s*/Page\b(?!s)', pdf)), 2, f'{name}: each slide is a page')
            self.assertIn('LibreOffice', answer['tools'])
            text = self.bytes_of(conversions, rows[name], 'text', answer['textBytes']).decode()
            self.assertIn('Slide one words', text, name)
            self.assertIn('Slide two words', text, name)
            self.assertEqual((folder / name).read_bytes(), before[name], name)
        self.assertEqual(sorted(path.name for path in folder.iterdir()), sorted(names), 'nothing beside the originals')
        self.assertFalse(list(cache.glob('.making-*')))

    def test_opening_the_same_deck_again_is_immediate_and_runs_nothing(self):
        folder, registry, location = self.folder_copy('deck.pptx')
        conversions, cache = self.service(registry)
        row = self.items(registry, location)['deck.pptx']
        self.assertEqual(conversions.prepare(row['locationId'], row['itemId'], row['revision'])['state'], 'preparing', 'a request never waits')
        self.assertEqual(self.settled(conversions, row)['state'], 'ready')
        self.assertEqual(conversions.prepare(row['locationId'], row['itemId'], row['revision'])['state'], 'ready')
        # A new engine has no memory of it, but the cache is keyed on the bytes.
        fresh = Conversions(registry, cache)
        self.addCleanup(fresh.close)
        with mock.patch('rag_worker.document_derived.make', side_effect=AssertionError('ran again')):
            self.assertEqual(self.settled(fresh, row, 5)['state'], 'ready')

    def test_pptx_shows_its_text_through_pandoc_without_libreoffice_and_says_what_is_missing(self):
        if not PANDOC:
            self.skipTest('pandoc is not installed')
        folder, registry, location = self.folder_copy('deck.pptx', 'deck.ppt')
        conversions, _cache = self.service(registry, tools=Tools(None, PANDOC))
        rows = self.items(registry, location)
        answer = self.settled(conversions, rows['deck.pptx'])
        self.assertEqual((answer['state'], answer['pdfBytes']), ('ready', 0))
        self.assertIn('LibreOffice', answer['message'])
        self.assertIn('Slide two words', self.bytes_of(conversions, rows['deck.pptx'], 'text', answer['textBytes']).decode())
        answer = self.settled(conversions, rows['deck.ppt'])
        self.assertEqual((answer['state'], answer['missing']), ('needs-tool', ['LibreOffice']))

    def test_a_hand_written_old_style_keynote_file_opens(self):
        # Keynote 09's XML in a zip. A .key from a current Keynote (IWA) could not be made here, so that form is not proven.
        target = self.samples / 'old.key'
        with zipfile.ZipFile(target, 'w') as out:
            out.writestr('index.apxl', '<?xml version="1.0"?><key:presentation xmlns:key="http://developer.apple.com/namespaces/keynote2" xmlns:sf="http://developer.apple.com/namespaces/sf" xmlns:sfa="http://developer.apple.com/namespaces/sfa" key:version="92008102400"><key:size sfa:w="1024" sfa:h="768"/><key:slide-list><key:slide key:id="s1"><key:page><sf:layers/></key:page></key:slide></key:slide-list></key:presentation>')
        folder, registry, location = self.folder_copy('old.key')
        conversions, _cache = self.service(registry)
        row = self.items(registry, location)['old.key']
        answer = self.settled(conversions, row)
        self.assertEqual(answer['state'], 'ready', answer)
        self.assertTrue(self.bytes_of(conversions, row, 'pdf', answer['pdfBytes']).startswith(b'%PDF-'))

    def test_with_neither_tool_the_file_still_appears_and_the_answer_names_what_is_missing(self):
        folder, registry, location = self.folder_copy('deck.ppt', 'book.xls')
        conversions, _cache = self.service(registry, tools=Tools())
        rows = self.items(registry, location)
        self.assertEqual(sorted(rows), ['book.xls', 'deck.ppt'])
        for name in rows:
            answer = self.settled(conversions, rows[name])
            self.assertEqual(answer['state'], 'needs-tool', name)
            self.assertIn('LibreOffice is not installed', answer['message'])

    def test_slides_without_pandoc_still_give_their_words(self):
        folder, registry, location = self.folder_copy('deck.ppt')
        conversions, _cache = self.service(registry, tools=Tools(SOFFICE, None))
        row = self.items(registry, location)['deck.ppt']
        answer = self.settled(conversions, row)
        self.assertEqual(answer['state'], 'ready')
        self.assertIn('Slide two words', self.bytes_of(conversions, row, 'text', answer['textBytes']).decode())


class TheRecord(Samples):
    def kept(self, store, name, fmt):
        """A task's item: the one act that writes converted text."""
        return item_text(store, store.identify(f'{FOLDER_ID}/{name}'), fmt, keep=True, lock=str(self.base / 'turn'))

    def test_opening_writes_no_record_entry_and_the_shelf_is_only_a_cache(self):
        names = ('note.doc', 'book.xls', 'deck.ppt')
        folder, record, registry, location = self.vault_copy(*names)
        conversions, _cache = self.service(registry)
        rows = self.items(registry, location)
        with self.assertRaises(BrowseError) as caught:     # the reader already shows it: nothing to prepare
            conversions.prepare(rows['note.doc']['locationId'], rows['note.doc']['itemId'], rows['note.doc']['revision'])
        self.assertEqual(caught.exception.status, 415)
        for name in ('book.xls', 'deck.ppt'):
            self.assertEqual(self.settled(conversions, rows[name])['state'], 'ready', name)
        self.assertEqual([path.name for path in record.iterdir()], ['_multiwell'])
        self.assertEqual([path.name for path in (record / '_multiwell').iterdir()], ['derived'])
        self.assertEqual(len(list((record / '_multiwell' / 'derived').iterdir())), 2)

    def test_a_tasks_item_puts_doc_xls_and_ppt_text_in_the_record_with_source_tool_and_version(self):
        names = ('note.doc', 'book.xls', 'deck.ppt')
        folder, record, registry, location = self.vault_copy(*names)
        before = {name: (folder / name).read_bytes() for name in names}
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        for name, fmt in (('note.doc', 'doc'), ('book.xls', 'sheet'), ('deck.ppt', 'slides')):
            self.kept(store, name, fmt)
        note = store.load(f'{FOLDER_ID}/note.doc')
        entry = note.machine_entry(FIELD_TEXT)['active']
        self.assertIn('Harbour notes', entry['text'])
        self.assertEqual(entry['source'], f'{FOLDER_ID}/note.doc')
        self.assertIn('LibreOffice', entry['tools'])
        self.assertIn('LibreOffice', entry['model'])
        self.assertEqual(entry['input_digest'], hashlib.sha256(before['note.doc']).hexdigest())
        book = store.load(f'{FOLDER_ID}/book.xls')
        self.assertEqual(sorted(book.meta['machine']['entries']), ['converted-sheet-1', 'converted-sheet-2'])
        sheets = {e['active']['sheet']: e['active']['text'] for e in book.meta['machine']['entries'].values()}
        self.assertEqual(sheets['First'], 'harbour,12\n')
        self.assertIn('Příliš žluťoučký', sheets['Druhy list'])
        deck = store.load(f'{FOLDER_ID}/deck.ppt')
        self.assertIn('Slide one words', deck.machine_entry(FIELD_TEXT)['active']['text'])
        self.assertEqual(deck.tags, [])
        for name in names:
            self.assertEqual((folder / name).read_bytes(), before[name], name)
        self.assertEqual(sorted(path.name for path in folder.iterdir()), sorted(names))
        self.assertEqual(len(store.rebuild_all()[1]), 0, 'a rebuild is not disturbed by what sits in the derived folder')

    def test_a_runs_item_on_a_doc_fills_the_record_and_a_samples_does_not(self):
        folder, record, registry, location = self.vault_copy('note.doc')
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        identity = store.identify(f'{FOLDER_ID}/note.doc')
        with mock.patch('rag_worker.document_derived.DATA', self.base / 'data'):
            self.assertIn(b'Harbour notes', item_content(store, identity, keep=False))
            self.assertIsNone(store.load(identity.path))
            self.assertIn(b'Harbour notes', item_content(store, identity, keep=True))
        self.assertIn('Harbour notes', store.load(identity.path).machine_entry(FIELD_TEXT)['active']['text'])

    def test_two_copies_share_their_bytes_and_each_entry_names_its_own_item(self):
        folder, record, registry, location = self.vault_copy('deck.ppt')
        shutil.copy(folder / 'deck.ppt', folder / 'copy of deck.ppt')
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        self.kept(store, 'deck.ppt', 'slides')
        with mock.patch('rag_worker.document_derived.make', side_effect=AssertionError('ran again')):
            self.kept(store, 'copy of deck.ppt', 'slides')
        self.assertEqual(len(list((record / '_multiwell' / 'derived').iterdir())), 1)
        self.assertEqual(store.load(f'{FOLDER_ID}/copy of deck.ppt').machine_entry(FIELD_TEXT)['active']['source'], f'{FOLDER_ID}/copy of deck.ppt')
        self.assertEqual(store.load(f'{FOLDER_ID}/deck.ppt').machine_entry(FIELD_TEXT)['active']['source'], f'{FOLDER_ID}/deck.ppt')

    def test_a_planted_manifest_reads_nothing_outside_its_folder(self):
        secret = self.base / 'secret.txt'
        secret.write_text('SECRET-WORDS')
        folder, record, registry, location = self.vault_copy('book.xls')
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        identity = store.identify(f'{FOLDER_ID}/book.xls')
        tools = tool_versions(find_tools())[0]
        planted = record / '_multiwell' / 'derived' / f'{identity.fingerprint}-{tools.signature}'
        planted.mkdir(parents=True)
        (planted / 'text.md').write_text('planted')
        good = {'schema_version': 1, 'fingerprint': identity.fingerprint, 'format': 'sheet', 'tools': {}, 'made_at': 'now', 'pdf': False, 'text': True, 'truncated': False, 'sheets': [{'name': 'x'}]}
        for file in (str(secret), f'../../../../{secret.name}', '../../../book.xls'):
            self.assertFalse(valid_manifest({**good, 'sheets': [{'name': 'x', 'file': file}]}, identity.fingerprint), file)
        self.assertTrue(valid_manifest(good, identity.fingerprint))
        for bad in ({**good, 'schema_version': 2}, {**good, 'sheets': [{'name': 1}]}, {**good, 'sheets': [{'name': 'x'}] * 101}, {**good, 'tools': {'a': 1}}, {**good, 'pdf': 'yes'}, {**good, 'extra': 1}, []):
            self.assertFalse(valid_manifest(bad, identity.fingerprint), bad)
        (planted / 'manifest.json').write_text(json.dumps({**good, 'sheets': [{'name': 'x', 'file': str(secret)}]}))
        words = self.kept(store, 'book.xls', 'sheet')
        self.assertNotIn('SECRET', words)
        self.assertIn('harbour,12', words)
        self.assertNotIn('SECRET', (record / f'{FOLDER_ID}' / 'book.xls.md').read_text())
        self.assertEqual(len(list((record / '_multiwell' / 'derived').glob('.rejected-*'))), 1, 'moved aside, not deleted')
        with Shelf(store.derived_folder()) as shelf:
            key = planted.name
            for name in (str(secret), f'../../../../{secret.name}', '../secret.txt', 'sheet-1.csv', 'sheet-001.csv/..'):
                with self.assertRaises(OSError):
                    shelf.read(key, name, 0, 100)
            for wrong in (f'../{key}', '/etc', '..'):
                with self.assertRaises(OSError):
                    shelf.read(wrong, 'text.md', 0, 100)

    def test_a_link_on_the_shelf_is_not_followed(self):
        secret = self.base / 'linked.txt'
        secret.write_text('SECRET-WORDS')
        with tempfile.TemporaryDirectory() as root:
            key = f'{"a" * 64}-libreoffice'
            os.mkdir(os.path.join(root, key))
            os.symlink(secret, os.path.join(root, key, 'text.md'))
            with Shelf(os.open(root, os.O_RDONLY | os.O_DIRECTORY)) as shelf, self.assertRaises(OSError):
                shelf.read(key, 'text.md', 0, 100)

    def test_sheets_stay_in_workbook_order_from_xlsx_too(self):
        folder, record, registry, location = self.vault_copy('book.xlsx')
        conversions, _cache = self.service(registry)
        answer = self.settled(conversions, self.items(registry, location)['book.xlsx'])
        self.assertEqual(answer['sheets'], ['First', 'Druhy list'])

    @needs_pandoc
    def test_pandoc_makes_markdown_from_epub_docx_and_odt(self):
        source = self.samples / 'note.md'
        source.write_text('# Harbour notes\n\nA paragraph with **bold** words. Příliš.\n', encoding='utf-8')
        for name in ('book.epub', 'plain.odt'):
            subprocess.run([PANDOC, '--sandbox', str(source), '--metadata', 'title=Made up', '-o', str(self.samples / name)], check=True, timeout=30)
        names = (('book.epub', 'epub'), ('plain.odt', 'odt'), ('note.docx', 'docx'))
        folder, record, registry, location = self.vault_copy(*(name for name, _fmt in names))
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        for name, fmt in names:
            self.kept(store, name, fmt)
            entry = store.load(f'{FOLDER_ID}/{name}').machine_entry(FIELD_TEXT)['active']
            self.assertIn('**bold**', entry['text'], name)
            self.assertIn('Příliš', entry['text'], name)
            self.assertIn('pandoc', entry['tools'], name)

    def test_t602_in_kamenicky_keeps_its_czech_letters(self):
        folder, record, registry, location = self.vault_copy('czech.602')
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        self.kept(store, 'czech.602', 'wordproc')
        self.assertIn(T602_WORDS, store.load(f'{FOLDER_ID}/czech.602').machine_entry(FIELD_TEXT)['active']['text'])

    def test_a_hand_written_wordperfect_file_reads(self):
        folder, registry, location = self.folder_copy('hand.wp5')
        conversions, _cache = self.service(registry)
        row = self.items(registry, location)['hand.wp5']
        answer = self.settled(conversions, row)
        self.assertEqual(answer['state'], 'ready', answer)
        self.assertIn('Harbour by hand', self.bytes_of(conversions, row, 'text', answer['textBytes']).decode())

    def test_a_record_of_other_bytes_is_left_alone(self):
        folder, record, registry, location = self.vault_copy('note.doc')
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        identity = store.identify(f'{FOLDER_ID}/note.doc')
        old = store.create(type(identity)('0' * 64, identity.path, identity.kind, identity.size))
        store.save(old)
        self.kept(store, 'note.doc', 'doc')
        self.assertIsNone(store.load(identity.path).machine_entry(FIELD_TEXT))

    def test_a_task_reads_a_presentation_and_a_sample_writes_nothing(self):
        folder, record, registry, location = self.vault_copy('deck.ppt', 'book.xls')
        store = RecordStore.for_vault(record, {FOLDER_ID: folder})
        self.addCleanup(store.close)
        deck = store.identify(f'{FOLDER_ID}/deck.ppt')
        self.assertEqual(deck.kind, 'document')
        lock = str(self.base / 'turn')
        self.assertIn('Slide two words', item_text(store, deck, 'slides', keep=False, lock=lock))
        self.assertIsNone(store.load(deck.path), 'a sample writes nothing')
        self.assertFalse((record / '_multiwell').exists())
        self.assertIn('Slide two words', item_text(store, deck, 'slides', keep=True, lock=lock))
        self.assertIsNotNone(store.load(deck.path).machine_entry(FIELD_TEXT))
        with mock.patch('rag_worker.document_derived.make', side_effect=AssertionError('ran again')):
            self.assertIn('Slide two words', item_text(store, deck, 'slides', keep=True, lock=lock))
        book = store.identify(f'{FOLDER_ID}/book.xls')
        self.assertIn('harbour,12', item_text(store, book, 'sheet', keep=True, lock=lock))
        with mock.patch('rag_worker.document_derived.find_tools', return_value=Tools()):
            with self.assertRaises(MissingTool):
                item_text(store, type(deck)('1' * 64, deck.path, deck.kind, deck.size), 'slides', lock=lock)


class Containment(Samples):
    def run_listener(self):
        server = socket.socket()
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(('127.0.0.1', 0))
        server.listen(8)
        server.settimeout(.2)
        hits = []
        stop = threading.Event()

        def serve():
            while not stop.is_set():
                try:
                    connection, _ = server.accept()
                    hits.append(1)
                    connection.close()
                except OSError:
                    pass
        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        self.addCleanup(lambda: (stop.set(), thread.join(1), server.close()))
        return server.getsockname()[1], hits

    def test_a_hostile_file_reaches_neither_the_network_nor_a_file_outside(self):
        port, hits = self.run_listener()
        secret = self.base / 'canary.png'
        secret.write_bytes(bytes.fromhex('89504e470d0a1a0a0000000d4948445200000001000000010806000000') + b'CANARY-WORDS')
        words = self.base / 'canary.txt'
        words.write_text('CANARY-WORDS-IN-TEXT')
        linked = (f'<draw:frame svg:width="4cm" svg:height="4cm" svg:x="2cm" svg:y="8cm"><draw:image xlink:href="http://127.0.0.1:{port}/x.png" xlink:type="simple" xlink:show="embed"/></draw:frame>'
                  f'<draw:frame svg:width="4cm" svg:height="4cm" svg:x="8cm" svg:y="8cm"><draw:image xlink:href="file://{secret}" xlink:type="simple" xlink:show="embed"/></draw:frame>'
                  f'<draw:frame svg:width="4cm" svg:height="4cm" svg:x="14cm" svg:y="8cm"><draw:object xlink:href="file://{words}" xlink:type="simple" xlink:show="embed"/></draw:frame>')
        source = self.base / 'hostile.fodp'
        source.write_text(FODP.replace('EXTRA', linked), encoding='utf-8')
        with workspace('.fodp') as space:
            shutil.copy(source, space.input)
            made = make(space, 'slides', '.odp', find_tools())
            pdf = Path(made.pdf).read_bytes()
        self.assertEqual(hits, [], 'no connection under the profile')
        self.assertNotIn(b'CANARY-WORDS', pdf)
        self.assertNotIn('CANARY', made.text or '')

    def test_controls_the_profile_itself_stops_network_reads_and_writes(self):
        port, hits = self.run_listener()
        secret = self.base / 'canary.txt'
        secret.write_text('CANARY-WORDS')
        tool = Path(self.stand_in('').soffice)
        tool.write_text(f'''#!/bin/sh
/usr/bin/curl -s -m 2 http://127.0.0.1:{port}/ > "$TMPDIR/curl" 2>&1
/bin/cat {secret} > "$TMPDIR/read" 2>&1
echo written > {self.base}/escaped 2>/dev/null
/bin/cat $0 > /dev/null
exit 0
''')
        tool.chmod(0o755)
        with workspace('.txt') as space:
            profile = document_tools._office_profile(space.folder, str(tool), ('/bin', '/usr/bin', '/private/var/select'))
            run = document_tools._Run(space, Tools(), 30, lambda: False)
            run.tool(profile, [str(tool)])
            read = Path(space.temp, 'read').read_text()
            self.assertTrue(Path(space.temp, 'curl').exists(), 'the tool ran, and could write here')
        self.assertEqual(hits, [])
        self.assertNotIn('CANARY', read)
        self.assertFalse((self.base / 'escaped').exists())

    def test_the_throwaway_profile_has_macros_off_and_no_home_is_touched(self):
        home = Path.home() / 'Library' / 'Application Support' / 'LibreOffice'
        watched = home / '4' / 'user' / 'registrymodifications.xcu'
        before = watched.stat().st_mtime_ns if watched.exists() else None
        with workspace('.ppt') as space:
            shutil.copy(self.samples / 'deck.ppt', space.input)
            make(space, 'slides', '.ppt', Tools(SOFFICE, None))
            settings = Path(space.profile, 'user', 'registrymodifications.xcu').read_text()
        self.assertIn('MacroSecurityLevel', settings)
        self.assertRegex(settings, r'DisableMacrosExecution[^<]*<value>true')
        self.assertEqual(watched.stat().st_mtime_ns if watched.exists() else None, before)

    def test_a_macro_that_runs_when_permitted_stays_silent_under_the_seeded_settings(self):
        with workspace('.fodt') as space:
            canary = Path(space.temp, 'macro-ran')
            code = f'Sub Main\nDim n\nn = FreeFile()\nOpen &quot;{canary}&quot; For Output As #n\nPrint #n, &quot;ran&quot;\nClose #n\nStarDesktop.terminate()\nEnd Sub\n'
            Path(space.input).write_text(MACRO_ODT.replace('CODE', code), encoding='utf-8')
            seeded = Path(space.profile, 'user', 'registrymodifications.xcu')
            ours = seeded.read_text()
            opened = [SOFFICE, f'-env:UserInstallation={office_url(space.profile)}', '--headless', '--norestore', '--nolockcheck', '--nodefault', space.input]

            def run_open(seconds):
                run = document_tools._Run(space, Tools(), seconds, lambda: False)
                try:
                    run.tool(document_tools._office_profile(space.folder, SOFFICE, ()), opened)
                except SourceRefused as error:
                    self.assertEqual(error.reason, 'timeout')
            # Positive control: same document, same sandbox, same canary, a plain open, macros permitted. It runs.
            seeded.write_text(ours.replace('<value>3</value>', '<value>0</value>').replace('<value>true</value>', '<value>false</value>'))
            started = time.monotonic()
            run_open(30)
            self.assertTrue(canary.exists(), 'the positive control: a macro does run headless when permitted')
            taken = time.monotonic() - started
            canary.unlink()
            # The settings every conversion starts with, on the same plain open.
            shutil.rmtree(Path(space.profile, 'user'))
            Path(space.profile, 'user').mkdir()
            seeded.write_text(ours)
            run_open(max(6.0, 3 * taken))
            self.assertFalse(canary.exists(), 'silent under the seeded settings')
            # And the way a conversion really runs.
            made = make(space, 'wordproc', '.doc', Tools(SOFFICE, None))
            self.assertIn('Words beside a macro', made.text)
            self.assertFalse(canary.exists(), 'silent in a conversion')

    def test_the_socket_rule_names_this_conversions_socket_alone(self):
        tool = Path(self.stand_in('').soffice)
        with workspace('.txt') as first, workspace('.txt') as second:
            self.assertNotEqual(first.socket, second.socket)
            self.assertEqual(first.socket, office_socket(first.profile))
            profile = document_tools._office_profile(first.folder, str(tool), ('/bin', '/usr/bin', '/private/var/select'))
            self.assertIn(f'(literal "{first.socket}")', profile)
            self.assertNotIn(second.socket, profile)
            self.assertEqual(re.findall(r'regex #"([^"]*)"', profile), [f'^{first.socket}$'])
            tool.write_text(f"""#!/bin/sh
/usr/bin/nc -lU {first.socket} &
mine=$!
/usr/bin/nc -lU {second.socket} &
other=$!
/bin/sleep .5
[ -S {first.socket} ] && echo mine > "$TMPDIR/bound"
[ -S {second.socket} ] && echo other >> "$TMPDIR/bound"
/bin/kill $mine $other
exit 0
""")
            run = document_tools._Run(first, Tools(), 15, lambda: False)
            run.tool(profile, [str(tool)])
            self.assertEqual(Path(first.temp, 'bound').read_text().split(), ['mine'])

    def test_a_tool_whose_memory_cannot_be_read_is_stopped(self):
        tools = self.stand_in(f'/bin/sleep {os.getpid()}4000\n')
        for change, when in (('code = None\ntold', 'code = None\nRUSAGE_V2 = 99\ntold'), ('RUSAGE_V2, FOOTPRINT = 2, 2, 9', 'RUSAGE_V2, FOOTPRINT = 2, 99, 9')):
            self.assertIn(change, document_tools.GUARD)
            with workspace('.ppt') as space, mock.patch.object(document_tools, 'GUARD', document_tools.GUARD.replace(change, when)):
                Path(space.input).write_bytes(b'x')
                with self.assertRaises(SourceRefused) as caught:
                    make(space, 'sheet', '.xls', tools, deadline=20)
            self.assertEqual(caught.exception.reason, 'memory-unwatched')
        self.assertFalse(subprocess.run(['/usr/bin/pgrep', '-f', f'sleep {os.getpid()}4000'], capture_output=True).returncode == 0)
        self.assertIn('memory', REFUSALS['memory-unwatched'][1])

    def test_the_group_listing_grows_until_every_member_is_counted(self):
        # A list one place long would see only the shell; the hog is the last of several.
        tools = self.stand_in(f'''/bin/sleep {os.getpid()}5000 &
/bin/sleep {os.getpid()}5000 &
/usr/bin/perl -e '$x = "a" x (400 * 1024 * 1024); sleep 30'
''')
        with workspace('.ppt') as space, mock.patch.object(document_tools, 'GUARD', document_tools.GUARD.replace('size = 1024', 'size = 1')), mock.patch.object(document_tools, 'MEMORY_MAX', 200 * 1024 * 1024):
            Path(space.input).write_bytes(b'x')
            with self.assertRaises(SourceRefused) as caught:
                make(space, 'sheet', '.xls', tools, deadline=20)
        self.assertEqual(caught.exception.reason, 'too-much-memory')

    def test_a_small_file_that_unpacks_huge_is_stopped_at_the_memory_budget_alone(self):
        bomb = self.base / 'bomb.odt'
        with zipfile.ZipFile(bomb, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as out:
            out.writestr(zipfile.ZipInfo('mimetype'), 'application/vnd.oasis.opendocument.text')
            out.writestr('META-INF/manifest.xml', '<?xml version="1.0"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>')
            with out.open('content.xml', 'w', force_zip64=True) as content:
                content.write(b'<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>')
                line = b'<text:p>' + b'words in a paragraph ' * 4 + b'</text:p>'
                for _ in range(120):
                    content.write(line * 100_000)
                content.write(b'</office:text></office:body></office:document-content>')
        self.assertLess(bomb.stat().st_size, 32 * 1024 * 1024)
        with workspace('.odt') as space, mock.patch.object(document_tools, 'MEMORY_MAX', 512 * 1024 * 1024):
            shutil.copy(bomb, space.input)
            with self.assertRaises(SourceRefused) as caught:
                make(space, 'wordproc', '.odt', Tools(SOFFICE, None))
            self.assertEqual(caught.exception.reason, 'too-much-memory')
            mark = space.folder
        self.assertFalse(subprocess.run(['/usr/bin/pgrep', '-f', mark], capture_output=True).returncode == 0, 'no tool left')
        self.assertIn('more memory', REFUSALS['too-much-memory'][1])

    def test_sql_names_and_dump_headers_are_refused_on_every_route(self):
        self.assertIsNone(document_format('dump.sql.ppt'))
        self.assertEqual(kind_of('dump.SQL.xls'), 'unsupported')
        self.assertIsNone(kind_for('dump.sql.wpd'))
        for suffix in ('.602', '.wp', '.wps', '.ppt'):
            with self.assertRaises(SourceRefused) as caught:
                check_source(b'-- MySQL dump 10.13\n', suffix)
            self.assertEqual(caught.exception.reason, 'sql')
        (self.samples / 'dump.602').write_bytes(b'-- phpMyAdmin SQL Dump\nINSERT INTO x;\n')
        shutil.copy(self.samples / 'deck.ppt', self.samples / 'x.sql.ppt')
        folder, registry, location = self.folder_copy('dump.602', 'x.sql.ppt')
        conversions, _cache = self.service(registry)
        rows = self.items(registry, location)
        self.assertEqual(self.settled(conversions, rows['dump.602'])['state'], 'failed')
        self.assertEqual(rows['x.sql.ppt']['kind'], 'unsupported')
        with self.assertRaises(BrowseError):
            conversions.prepare(rows['x.sql.ppt']['locationId'], rows['x.sql.ppt']['itemId'], rows['x.sql.ppt']['revision'])

    def test_a_name_that_lies_is_refused_before_any_tool_runs(self):
        for head, suffix in ((b'<html><img src="http://x/"></html>', '.ppt'), (b'<html>', '.602'), (b'{\\rtf1 x}', '.wp'), (b'plain', '.pptx'), (b'plain', '.wpd')):
            with self.assertRaises(SourceRefused) as caught:
                check_source(head, suffix)
            self.assertEqual(caught.exception.reason, 'not-document', suffix)


class Failures(Samples):
    def alive(self, mark):
        return subprocess.run(['/usr/bin/pgrep', '-f', mark], capture_output=True).returncode == 0

    def wait_gone(self, mark, seconds=10):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline and self.alive(mark):
            time.sleep(.05)
        self.assertFalse(self.alive(mark), 'the whole group is gone')

    def test_a_hanging_tool_and_its_child_are_killed_at_the_deadline_and_fail_alone(self):
        mark = f'{os.getpid()}1000'
        tools = self.stand_in(f'/bin/sleep {mark} &\n/bin/sleep {mark}\n')
        folder, registry, location = self.folder_copy('deck.ppt', 'deck.pptx')
        conversions, _cache = self.service(registry, tools=tools, deadline=1.0)
        rows = self.items(registry, location)
        answer = self.settled(conversions, rows['deck.ppt'], 20)
        self.assertEqual(answer['state'], 'failed')
        self.assertIn('too long', answer['message'])
        self.wait_gone(f'sleep {mark}')
        self.assertFalse(list(Path(tempfile.gettempdir()).glob('multiwell-convert-*/source/input.ppt')), 'the private folder went')

    def test_a_crash_fails_alone_with_a_reason(self):
        tools = self.stand_in('kill -SEGV $$\n')
        folder, registry, location = self.folder_copy('deck.ppt')
        conversions, _cache = self.service(registry, tools=tools)
        answer = self.settled(conversions, self.items(registry, location)['deck.ppt'], 20)
        self.assertEqual(answer['state'], 'failed')
        self.assertIn('could not be read', answer['message'])

    def test_a_tool_that_writes_to_its_input_is_not_believed(self):
        tools = self.stand_in('for last; do :; done\necho changed >> "$last"\nexit 0\n')
        folder, registry, location = self.folder_copy('deck.ppt')
        conversions, _cache = self.service(registry, tools=tools)
        answer = self.settled(conversions, self.items(registry, location)['deck.ppt'], 20)
        self.assertEqual(answer['state'], 'failed')

    def test_releasing_a_folder_stops_its_conversion_and_nothing_is_written_after(self):
        mark = f'{os.getpid()}2000'
        tools = self.stand_in(f'/bin/sleep {mark}\n')
        folder, record, registry, location = self.vault_copy('deck.ppt')
        conversions, _cache = self.service(registry, tools=tools)
        row = self.items(registry, location)['deck.ppt']
        conversions.prepare(row['locationId'], row['itemId'], row['revision'])
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not self.alive(f'sleep {mark}'):
            time.sleep(.02)
        self.assertTrue(self.alive(f'sleep {mark}'))
        registry.revoke(location)
        started = time.monotonic()
        conversions.stop(location)
        self.assertLess(time.monotonic() - started, 5)
        self.assertFalse(self.alive(f'sleep {mark}'))
        derived = record / '_multiwell' / 'derived'
        self.assertEqual([path.name for path in derived.iterdir()] if derived.exists() else [], [])

    def test_a_worker_killed_outright_leaves_no_tool_and_no_private_folder(self):
        mark = f'{os.getpid()}3000'
        tools = self.stand_in(f'/bin/sleep {mark}\n')
        marker = self.base / 'folder-name'
        script = f'''
import sys
from rag_worker import document_tools as t
tools = t.Tools({tools.soffice!r}, None, {tools.extra_reads!r})
with t.workspace('.ppt') as space:
    open({str(marker)!r}, 'w').write(space.folder)
    open(space.input, 'wb').write(b'x')
    t.make(space, 'slides', '.ppt', tools, deadline=120.0)
'''
        worker = subprocess.Popen([sys.executable, '-c', script], cwd=Path(__file__).parents[1], env=os.environ | {'PYTHONPATH': str(Path(__file__).parents[1])}, start_new_session=True)
        self.addCleanup(worker.wait)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and not self.alive(f'sleep {mark}'):
            time.sleep(.05)
        self.assertTrue(self.alive(f'sleep {mark}'))
        os.killpg(worker.pid, signal.SIGKILL)
        self.wait_gone(f'sleep {mark}')
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and os.path.exists(marker.read_text()):
            time.sleep(.05)
        self.assertFalse(os.path.exists(marker.read_text()))

    def test_real_libreoffice_stopped_at_its_deadline_leaves_no_process(self):
        with workspace('.ppt') as space:
            mark = space.folder
            shutil.copy(self.samples / 'deck.ppt', space.input)
            with self.assertRaises(SourceRefused) as caught:
                make(space, 'slides', '.ppt', Tools(SOFFICE, None), deadline=.2)
            self.assertEqual(caught.exception.reason, 'timeout')
        self.wait_gone(mark)

    def test_a_stop_that_has_not_landed_stays_unresolved(self):
        folder, registry, location = self.folder_copy('deck.ppt')
        conversions, _cache = self.service(registry)
        job = document_derived._Job('k', location, 'i', 'r')
        conversions._running = job
        with mock.patch.object(document_derived, '_STOP_WAIT', .05):
            self.assertIs(conversions.stop(location), False)
            self.assertTrue(job.cancel.is_set())
            self.assertTrue(conversions.stopping(location))
            self.assertIs(conversions.stop(location), False, 'asking again does not make it true')
        job.done.set()
        self.assertIs(conversions.stop(location), True)
        conversions._running = None
        self.assertFalse(conversions.stopping(location))
        self.assertIs(conversions.stop(location), True)


class WorkspaceLock(unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='mw-workspace-lock-'))).resolve()

    def test_a_kill_while_waiting_for_libreoffice_leaves_no_checked_bytes(self):
        marker = self.base / 'waiting-folder'
        lock = self.base / 'held'
        script = f"""
from rag_worker import document_tools as t
with t.workspace('.ppt') as space:
    open(space.input, 'wb').write(b'checked bytes')
    open({str(marker)!r}, 'w').write(space.folder)
    with t.libreoffice_turn({str(lock)!r}, wait=120):
        pass
"""
        with document_tools.libreoffice_turn(str(lock)):
            worker = subprocess.Popen([sys.executable, '-c', script], cwd=Path(__file__).parents[1], env=os.environ | {'PYTHONPATH': str(Path(__file__).parents[1])}, start_new_session=True)
            self.addCleanup(worker.wait)
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and not (marker.exists() and marker.read_text()):
                time.sleep(.05)
            folder = marker.read_text()
            self.assertTrue(os.path.exists(folder))
            os.killpg(worker.pid, signal.SIGKILL)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and os.path.exists(folder):
                time.sleep(.05)
            self.assertFalse(os.path.exists(folder), 'the warden removed it with no tool running')

    def test_libreoffice_runs_one_at_a_time_across_processes(self):
        lock = str(self.base / 'one')
        first = document_tools.libreoffice_turn(lock)
        with first, self.assertRaises(SourceRefused) as caught:
            with document_tools.libreoffice_turn(lock, wait=.2):
                pass
        self.assertEqual(caught.exception.reason, 'busy')
        with document_tools.libreoffice_turn(lock, wait=.2):
            pass


class Plain(unittest.TestCase):
    @needs_pandoc
    def test_pandoc_only_keeps_slide_words_separate_from_notes(self):
        with workspace('.pptx') as space:
            shutil.copyfile(PPTX_NOTES / 'notes-reordered-hidden.pptx', space.input)
            made = make(space, 'slides', '.pptx', Tools(None, PANDOC))
            again = make(space, 'slides', '.pptx', Tools(None, PANDOC))
            self.assertEqual(again.text, made.text)
        self.assertIn('Harbour opening words', made.text)
        self.assertIn('Lighthouse words', made.text)
        self.assertNotIn('NOTE-', made.text)
        self.assertIsNone(made.notes)

    def test_old_pandoc_slide_text_is_replaced_on_the_next_task(self):
        tools = Tools(None, 'pandoc')
        versions = {'pandoc': '3.14'}
        old = 'Harbour opening words\n\n<div class="notes">\n\nprivate note\n\n</div>\n'
        clean = 'Harbour opening words'
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source, record = root / 'source', root / 'record'
            source.mkdir()
            record.mkdir()
            shutil.copyfile(PPTX_NOTES / 'notes-reordered.pptx', source / 'deck.pptx')
            store = RecordStore.for_vault(record, {FOLDER_ID: source})
            self.addCleanup(store.close)
            identity = store.identify(f'{FOLDER_ID}/deck.pptx')
            key = f'{identity.fingerprint}-pandoc+notes'
            made = document_tools.Made(text=old)
            manifest = document_derived._manifest(identity.fingerprint, 'slides', versions, made)
            with Shelf(store.derived_folder(create=True)) as shelf:
                shelf.publish(key, manifest, made)
                shelf.publish(key.removesuffix('+notes'), manifest, made)
            previous = store.create(identity)
            previous.add_machine_revision(FIELD_TEXT, old, model='pandoc 3.14', instruction_version='conversion-1',
                                          input_digest=identity.fingerprint)
            store.save(previous)
            with (mock.patch.object(document_derived, 'tool_versions', return_value=(tools, versions)),
                  mock.patch.object(document_derived, 'make', return_value=document_tools.Made(text=clean))):
                self.assertEqual(item_text(store, identity, 'slides'), clean)
                self.assertEqual(item_text(store, identity, 'slides', keep=True), clean)
            entry = store.load(identity.path).machine_entry(FIELD_TEXT)
            self.assertEqual(entry['active']['text'], clean)
            self.assertEqual(entry['earlier'][0]['text'], old)

    def test_a_pandoc_that_hangs_is_treated_as_not_there(self):
        with tempfile.TemporaryDirectory() as folder:
            real = os.path.realpath(folder)
            hung = Path(real, 'pandoc')
            hung.write_text('#!/bin/sh\n/bin/sleep 60\n')
            hung.chmod(0o755)
            with mock.patch.object(document_tools, 'VERSION_SECONDS', .5):
                tools, versions = tool_versions(Tools(None, str(hung), ('/bin', '/usr/bin', '/private/var/select', real)))
            self.assertIsNone(tools.pandoc)
            self.assertEqual(versions, {})

    def test_an_unapproved_download_is_never_run(self):
        # Running a copy macOS still flags as an unchecked download puts up Gatekeeper's "could not verify" dialog.
        with tempfile.TemporaryDirectory() as folder:
            tool = Path(folder, 'pandoc')
            tool.write_text('#!/bin/sh\n')
            tool.chmod(0o755)
            self.assertTrue(document_tools._runnable(str(tool), True))
            subprocess.run(['/usr/bin/xattr', '-w', 'com.apple.quarantine', '0083;65f7bf8f;Safari;', str(tool)], check=True)
            self.assertFalse(document_tools._runnable(str(tool), True))
            subprocess.run(['/usr/bin/xattr', '-w', 'com.apple.quarantine', '03c1;6ad922bb;;', str(tool)], check=True)
            self.assertTrue(document_tools._runnable(str(tool), True))    # approved once: fine

    def test_what_each_format_needs(self):
        none, office, pandoc, both = Tools(), Tools('s'), Tools(None, 'p'), Tools('s', 'p')
        self.assertEqual(missing_for('slides', '.ppt', none), (('LibreOffice',), ()))
        self.assertEqual(missing_for('slides', '.pptx', pandoc), ((), ('LibreOffice',)))
        self.assertEqual(missing_for('slides', '.key', pandoc), (('LibreOffice',), ()))
        self.assertEqual(missing_for('slides', '.ppt', both), ((), ()))
        self.assertEqual(missing_for('sheet', '.xls', pandoc), (('LibreOffice',), ()))
        self.assertEqual(missing_for('epub', '.epub', office), (('pandoc',), ()))
        self.assertEqual(missing_for('wordproc', '.wpd', office), ((), ('pandoc',)))
        self.assertEqual(missing_for('doc', '.docx', none), (('pandoc',), ()))

    def test_a_cache_folder_others_can_reach_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            os.chmod(folder, 0o755)
            with self.assertRaises(OSError):
                private_cache(folder)


def fixture_deck(target, source='notes-reordered-hidden.pptx', replacements=()):
    with zipfile.ZipFile(PPTX_NOTES / source) as deck, zipfile.ZipFile(target, 'w') as made:
        for name in deck.namelist():
            data = deck.read(name)
            for part, before, after in replacements:
                if name == part:
                    assert before in data, name
                    data = data.replace(before, after)
            made.writestr(name, data)
    return target



class DeckSearch(SearchBase):
    def make_searchable(self):
        return self.work(self.verb('makeSearchable')['runId'])

    def planned(self, count):
        with (mock.patch.object(RecordStore, 'identify', side_effect=AssertionError('Plan hashed the original')),
              mock.patch.object(RecordStore, 'copy_original', side_effect=AssertionError('Plan read the original'))):
            self.assertEqual(self.verb('searchPlan')['toDo'], {'document': count} if count else {})

    def check_results(self, slide_words, *, notes):
        for find in (lambda query: find_words([self.place()], query), self.find):
            slides = find(slide_words)['hits']
            self.assertTrue(any(slide_words in hit['text'] and hit['place'] == {'slide': 2, 'passage': 1}
                                for hit in slides), slides)
            hits = find('tide tables')['hits']
            self.assertEqual([hit['place'] for hit in hits if 'tide tables' in hit['text']],
                             [{'kind': 'speaker-note', 'slide': 1, 'page': 1, 'passage': 1}] if notes else [])
        for row in self.places():
            if 'speaker-note' not in row['place']:
                self.assertNotIn('NOTE-', row['text'])
        store, identity = self.identity(f'{ONE}/deck.pptx')
        for keep in (False, True):
            self.assertNotIn(b'NOTE-', item_parts(store, identity, keep=keep).words)


class NoNotePlaces(DeckSearch):
    def setUp(self):
        super().setUp()
        # A Pandoc-only refresh kept a PDF but no notes file. No converter is needed.
        self.tools = Tools(None, 'pandoc')
        self.enterContext(mock.patch.object(document_derived, 'tool_versions', return_value=(self.tools, {})))
        self.reads = self.enterContext(mock.patch.object(pptx_notes, 'read_notes', wraps=pptx_notes.read_notes))

    def deck(self, name='deck.pptx', *, with_notes=False):
        target = self.one / name
        with zipfile.ZipFile(PPTX_NOTES / 'notes-reordered-hidden.pptx') as source, zipfile.ZipFile(target, 'w') as out:
            for part in source.namelist():
                data = source.read(part)
                if not with_notes:
                    if part.startswith('ppt/notesSlides/'):
                        continue
                    data = re.sub(rb'<(?:Relationship|Override) [^>]*notesSlides/[^>]*/>', b'', data)
                out.writestr(part, data)
        store, identity = self.identity(f'{ONE}/{name}')
        pdf = self.base_path / 'slides.pdf'
        pdf.write_bytes(text_pdf('First visible slide', 'Second visible slide'))
        made = document_tools.Made(pdf=str(pdf), text='Slide words')
        key = f'{identity.fingerprint}-pandoc+body+notes'
        with Shelf(store.derived_folder(create=True)) as shelf:
            shelf.publish(key, document_derived._manifest(identity.fingerprint, 'slides', {}, made), made)

    def test_no_notes_checked_once_across_rebuilds_until_notes_version_changes(self):
        self.deck()
        task, first = self.searchable()
        self.assertEqual((first['done'], self.reads.call_count), (1, 1))
        self.rebuild()  # Force indexing again, past the ordinary completed-item skip.
        self.assertEqual(self.rerun(task)['done'], 1)
        self.assertEqual(self.reads.call_count, 1)
        with mock.patch.object(pptx_indexing, 'PPTX_NOTES_VERSION', 'next'):
            self.assertEqual(self.rerun(task)['done'], 1)
        self.assertEqual(self.reads.call_count, 2)

    def test_damaged_sidecar_overrides_a_cached_absence(self):
        self.deck(with_notes=True)
        self.reads.side_effect = [[], mock.DEFAULT]
        self.assertEqual(self.make_searchable()['done'], 1)
        self.rebuild()
        entry, = (self.record / '_multiwell' / 'derived').glob('*/manifest.json')
        manifest = json.loads(entry.read_bytes())
        entry.write_text(json.dumps(manifest | {'notes': True}))
        entry.with_name('notes.json').write_bytes(b'[{"slide":')
        self.assertEqual(self.make_searchable()['done'], 1)
        self.assertEqual(self.reads.call_count, 2)
        self.check_results('Second visible slide', notes=True)

    def test_refresh_keeps_the_pdf_when_the_old_sidecar_is_broken(self):
        self.deck(with_notes=True)
        store, identity = self.identity(f'{ONE}/deck.pptx')
        entry, = (self.record / '_multiwell' / 'derived').iterdir()
        old = entry.with_name(f'{identity.fingerprint}-libreoffice+pandoc+notes')
        entry.rename(old)
        manifest = json.loads((old / 'manifest.json').read_bytes())
        manifest.update(notes=True, tools={'LibreOffice': '26.8', 'pandoc': 'old'})
        (old / 'manifest.json').write_text(json.dumps(manifest))
        (old / 'text.md').write_text('<div class="notes">NOTE-OLD</div>')
        (old / 'notes.json').write_bytes(b'[{"slide":')
        with mock.patch.object(document_derived, 'make', return_value=document_tools.Made(text='Clean words')):
            self.assertEqual(item_parts(store, identity, keep=True).words, b'Clean words')
        self.assertEqual((entry / 'slides.pdf').read_bytes(), (old / 'slides.pdf').read_bytes())
        self.assertFalse((entry / 'notes.json').exists())
        self.assertEqual(json.loads((entry / 'manifest.json').read_bytes())['tools'], {'LibreOffice': '26.8'})
        self.assertEqual(self.make_searchable()['done'], 1)
        self.assertEqual(self.reads.call_count, 1)
        self.check_results('Second visible slide', notes=True)

    def test_generic_pieces_refuse_powerpoint_even_with_a_saved_pdf(self):
        self.deck('deck.PPTX', with_notes=True)
        store, identity = self.identity(f'{ONE}/deck.PPTX')
        with self.assertRaisesRegex(ValueError, 'pptx_indexing'):
            with task_embedding.pieces_of(store, identity, False, None, None):
                self.fail('PowerPoint bypassed the notes rules')

    def test_installing_libreoffice_allows_one_more_failed_notes_attempt(self):
        self.deck(with_notes=True)
        self.reads.return_value = None
        converted = document_tools.Made(pdf=str(self.base_path / 'slides.pdf'), text='Slide words')
        with (mock.patch.object(document_derived, 'find_tools', return_value=self.tools) as tools,
              mock.patch.object(document_derived, 'tool_versions', side_effect=lambda found: (found, {})),
              mock.patch.object(document_derived, 'make', return_value=converted) as convert):
            self.assertEqual(self.make_searchable()['done'], 1)
            self.planned(0)
            self.assertEqual(self.make_searchable()['skipped'], 1)
            self.assertEqual(self.reads.call_count, 1)
            convert.assert_not_called()

            tools.return_value = Tools('soffice', 'pandoc')
            self.planned(1)
            self.assertEqual(self.make_searchable()['done'], 1)
            self.planned(0)
            self.assertEqual(self.make_searchable()['skipped'], 1)
            self.assertEqual(self.reads.call_count, 2)
            convert.assert_called_once()
            self.check_results('Second visible slide', notes=False)

    def test_failed_notes_read_is_tried_once_per_deck_and_version(self):
        self.deck()
        self.reads.return_value = None
        self.planned(1)
        self.assertEqual(self.make_searchable()['done'], 1)
        self.check_results('Second visible slide', notes=False)
        self.planned(0)
        self.assertEqual(self.make_searchable()['skipped'], 1)
        self.assertEqual(self.reads.call_count, 1)

        self.deck(with_notes=True)
        self.planned(1)
        self.assertEqual(self.make_searchable()['done'], 1)
        self.assertEqual(self.reads.call_count, 2)
        self.planned(0)
        with mock.patch.object(pptx_indexing, 'PPTX_NOTES_VERSION', 'next'):
            self.planned(1)
            self.assertEqual(self.make_searchable()['done'], 1)
            self.assertEqual(self.reads.call_count, 3)
            self.planned(0)
            with mock.patch.dict(os.environ, {'SESSION_SEARCH_VERSION': 'next-app'}):
                self.planned(1)
                self.assertEqual(self.make_searchable()['done'], 1)
                self.planned(0)
                self.assertEqual(self.make_searchable()['skipped'], 1)
                self.assertEqual(self.reads.call_count, 4)

    def test_failed_notes_upgrade_keeps_notes_only_for_the_same_deck(self):
        self.deck(with_notes=True)
        self.assertEqual(self.make_searchable()['done'], 1)
        previous = self.places()
        self.reads.return_value = None
        with mock.patch.object(pptx_indexing, 'PPTX_NOTES_VERSION', 'next'):
            self.planned(1)
            self.assertEqual(self.make_searchable()['done'], 1)
            self.assertEqual(self.places(), previous)
            self.check_results('Second visible slide', notes=True)
            self.planned(0)
            self.assertEqual(self.make_searchable()['skipped'], 1)
            self.assertEqual(self.reads.call_count, 2)
            self.deck()
            self.planned(1)
            self.assertEqual(self.make_searchable()['done'], 1)
            self.assertEqual(self.reads.call_count, 3)
            self.check_results('Second visible slide', notes=False)
            self.planned(0)

    def test_unpublished_notes_cannot_establish_a_prior_result(self):
        self.deck(with_notes=True)
        self.reads.side_effect = [None, mock.DEFAULT, None]
        with mock.patch.object(pptx_indexing, 'PPTX_NOTES_VERSION', 'old'):
            self.assertEqual(self.make_searchable()['done'], 1)
        with mock.patch.object(index_places, 'finish', side_effect=ItemFailed('Stopped before publication')):
            self.assertEqual(self.make_searchable()['failed'], 1)
        self.assertTrue(any('speaker-note' in row['place'] for row in self.places()))
        self.check_results('Second visible slide', notes=False)
        self.planned(1)
        self.assertEqual(self.make_searchable()['done'], 1)
        self.assertFalse(any('speaker-note' in row['place'] for row in self.places()))
        self.planned(0)

    def test_sample_does_not_record_a_failure_or_absence(self):
        self.deck()
        task = self.verb('create', spec=SEARCH_TASK)
        self.reads.side_effect = [None, [], []]
        for count in (1, 2):
            self.work(self.verb('sample', taskId=task['id'])['runId'])
            self.assertEqual(self.reads.call_count, count)
            with indexes.using(VAULT), database() as db:
                self.assertIsNone(db.execute('SELECT 1 FROM index_pptx_note_failures').fetchone())
                self.assertIsNone(db.execute('SELECT 1 FROM index_pptx_no_notes').fetchone())
            self.assertEqual(self.places(), [])
        self.planned(1)
        self.assertEqual(self.make_searchable()['done'], 1)
        self.assertEqual(self.reads.call_count, 3)

    def test_changed_deck_is_read_again_and_new_notes_are_searchable(self):
        self.deck()
        task, first = self.searchable()
        self.assertEqual((first['done'], self.reads.call_count), (1, 1))
        self.deck(with_notes=True)
        self.assertEqual(self.rerun(task)['done'], 1)
        self.assertEqual(self.reads.call_count, 2)
        self.assertTrue(find_words([self.place()], 'tide tables')['hits'])


@needs_office
class NoteFind(SearchBase):
    def test_two_decks_exact_words_and_meaning_with_current_grants(self):
        first_note, second_note = 'copper quaternion', 'velvet astrolabe'
        after_hidden = 'ppt/notesSlides/notesSlide1.xml'
        after_hidden_text = b'NOTE-C: close on the lighthouse photograph.'
        first = fixture_deck(self.one / 'after-hidden.pptx', replacements=[
            (after_hidden, after_hidden_text, first_note.encode()),
        ])
        second = fixture_deck(self.two / 'all-visible.pptx', 'notes-reordered.pptx', replacements=[
            ('ppt/notesSlides/notesSlide2.xml', b'NOTE-A: mention the tide tables first.', second_note.encode()),
        ])
        first_path, second_path = f'{ONE}/{first.name}', f'{TWO}/{second.name}'
        place = self.place()
        grant = {'vaultId': place.vault_id, 'epoch': place.epoch, 'record': place.record, 'folders': list(place.folders)}
        app = FastAPI()
        app.include_router(browse_api.control)
        token = 'fixture-control'

        with (TestClient(app) as client,
              mock.patch.object(browse_api, 'CONTROL', token),
              mock.patch.object(desktop_api, 'manager', self.manager),
              mock.patch.dict(task_runner._fences, {}, clear=True),
              mock.patch.object(desktop_inference, 'encode', side_effect=AssertionError('Used routed inference')),
              mock.patch.object(desktop_inference, 'destination', side_effect=AssertionError('Requested a destination'))):
            headers = {browse_api.CONTROL_HEADER: token}

            def post(route, body):
                return client.post(f'/api/browse-control/{route}', json=body, headers=headers)

            def find(method, query, selected=grant, status=200):
                before = len(self.embedder.seen)
                response = post('find', {'method': method, 'query': query, 'vaults': [selected]})
                self.assertEqual(response.status_code, status, response.text)
                if method == 'words':
                    self.assertEqual(len(self.embedder.seen), before)
                return response.json()

            indexed = self.work(self.verb('makeSearchable')['runId'])
            self.assertEqual((indexed['done'], indexed['failed']), (2, 0), indexed)
            for method in ('words', 'meaning'):
                with self.subTest(method=method):
                    for phrase, path, slide, page in ((first_note, first_path, 3, 2), (second_note, second_path, 1, 1)):
                        hits = find(method, phrase)['hits']
                        hit = next((hit for hit in hits if hit['path'] == path and hit['text'] == phrase), None)
                        self.assertIsNotNone(hit, hits)
                        self.assertEqual(hit['kind'], 'document')
                        self.assertEqual(hit['place'], {'kind': 'speaker-note', 'slide': slide, 'page': page, 'passage': 1})
                        if method == 'words':
                            self.assertEqual(hit['match']['source'], 'place')
                    ordinary = next(hit for hit in find(method, 'Lighthouse')['hits']
                                    if hit['path'] == first_path and 'Lighthouse' in hit['text'])
                    self.assertEqual(ordinary['place'], {'slide': 2, 'passage': 1})

            seen = first.stat()
            replacement = fixture_deck(self.base_path / 'replacement.pptx', replacements=[
                (after_hidden, after_hidden_text, b'silver quaternion'),
            ])
            self.assertEqual(replacement.stat().st_size, seen.st_size)
            replacement.replace(first)
            os.utime(first, ns=(seen.st_atime_ns, seen.st_mtime_ns))
            for method in ('words', 'meaning'):
                hits = find(method, first_note)['hits']
                self.assertFalse(any(hit['path'] == first_path and hit['place'].get('kind') == 'speaker-note' for hit in hits))
                self.assertTrue(any(hit['path'] == second_path and hit['text'] == second_note
                                    for hit in find(method, second_note)['hits']))

            denied = client.post('/api/browse-control/find', json={'method': 'words', 'query': second_note, 'vaults': [grant]})
            self.assertIn(denied.status_code, (401, 403))
            released = post('task-revoke', {'vaultId': VAULT, 'epoch': place.epoch + 1})
            self.assertEqual(released.status_code, 200, released.text)
            retained = grant | {'epoch': place.epoch + 1, 'folders': list(place.folders[:1])}
            for method in ('words', 'meaning'):
                self.assertEqual(find(method, second_note)['hits'], [])
                self.assertFalse(any(hit['path'] == second_path for hit in find(method, second_note, retained)['hits']))

            closed = post('index-close', {'vaultId': VAULT})
            self.assertEqual(closed.status_code, 200, closed.text)
            for method in ('words', 'meaning'):
                self.assertNotIn('hits', find(method, second_note, retained, status=409))



@needs_office
class NotePlaces(ReaderChecks, DeckSearch):
    def test_index_retries_a_failed_libreoffice_notes_read(self):
        deck = fixture_deck(self.one / 'deck.pptx')
        store, identity = self.identity(f'{ONE}/{deck.name}')
        with (mock.patch('rag_worker.pdf_pages.prepared_page_count', return_value=1),
              self.assertLogs('rag_worker.pptx_notes', 'WARNING') as logged):
            text = item_text(store, identity, 'slides', keep=True, record=False)
        self.assertIn('2 visible slides but 1 PDF pages', logged.output[0])
        self.assertNotIn('NOTE-', text)

        with (mock.patch.object(document_derived, 'make', side_effect=AssertionError('Converted twice')),
              mock.patch.object(pptx_notes, 'read_notes', wraps=pptx_notes.read_notes) as reads):
            self.planned(1)
            self.assertEqual(self.make_searchable()['done'], 1)
            self.check_results('Lighthouse', notes=True)
            self.planned(0)
            self.assertEqual(self.make_searchable()['skipped'], 1)
            self.assertEqual(reads.call_count, 1)
            self.assertEqual(reads.call_args.args[1], 2)

    def test_conversion_and_index_reads_both_fail(self):
        fixture_deck(self.one / 'deck.pptx')
        with mock.patch.object(pptx_notes, 'read_notes', return_value=None) as reads:
            self.assertEqual(self.make_searchable()['done'], 1)
            self.check_results('Lighthouse', notes=False)
            self.planned(0)
            self.assertEqual(self.make_searchable()['skipped'], 1)
            self.assertEqual(reads.call_count, 2)

    def test_both_reads_fail_during_upgrade_of_searchable_deck(self):
        fixture_deck(self.one / 'deck.pptx')
        self.assertEqual(self.make_searchable()['done'], 1)
        previous = self.places()
        # A missing conversion forces another LibreOffice pass on the very same bytes.
        entry, = (self.record / '_multiwell' / 'derived').glob('*/manifest.json')
        entry.parent.rename(self.base_path / 'withheld')
        with (mock.patch.object(pptx_indexing, 'PPTX_NOTES_VERSION', 'next'),
              mock.patch.object(pptx_notes, 'read_notes', return_value=None) as reads):
            self.planned(1)
            self.assertEqual(self.make_searchable()['done'], 1)
            self.assertEqual(self.places(), previous)
            self.check_results('Lighthouse', notes=True)
            self.planned(0)
            self.assertEqual(self.make_searchable()['skipped'], 1)
            self.assertEqual(reads.call_count, 2)

    @needs_pandoc
    def test_pandoc_refresh_records_the_converter_of_the_kept_pdf(self):
        deck = fixture_deck(self.one / 'deck.pptx')
        store, identity = self.identity(f'{ONE}/{deck.name}')
        office, pdf_versions = tool_versions(Tools(SOFFICE))
        pandoc, text_versions = tool_versions(Tools(None, PANDOC))
        item_text(store, identity, 'slides', keep=True, tools=office, record=False)
        derived = self.record / '_multiwell' / 'derived'
        original, = derived.iterdir()
        pair = {name: (original / name).read_bytes() for name in ('slides.pdf', 'notes.json')}

        registry = LocationRegistry()
        self.addCleanup(registry.close)
        vault = {'id': VAULT, 'folder': ONE, 'record': self.place().record}
        info = self.one.stat()
        location = registry.grant(str(self.one), info.st_dev, info.st_ino, 'vault', 'c' * 32, vault)['locationId']
        row = self.items(registry, location)[deck.name]
        reader = Conversions(registry, self.base_path / 'cache', tools=pandoc)
        self.addCleanup(reader.close)
        job = document_derived._Job('refresh', location, row['itemId'], row['revision'])
        with mock.patch.object(reader, '_still_wanted', side_effect=SourceRefused('cancelled')) as check:
            self.assertIsNone(reader._answer(job))
            check.assert_called_once()
        self.assertEqual(list(derived.iterdir()), [original])
        for name, data in pair.items():
            self.assertEqual((original / name).read_bytes(), data)

        with mock.patch.object(document_derived, 'find_tools', return_value=pandoc):
            sample = item_parts(store, identity).words
            self.assertIn(b'Lighthouse words', sample)
            self.assertNotIn(b'NOTE-', sample)
            self.assertIsNone(store.load(identity.path))
            self.assertEqual(list(derived.iterdir()), [original])

            answer = self.settled(reader, row)
            self.assertEqual(answer['state'], 'ready', answer)
            self.assertEqual(answer['tools'], pdf_versions | text_versions)
            self.assertEqual(self.bytes_of(reader, row, 'text', answer['textBytes']), sample)
            self.assertEqual(self.bytes_of(reader, row, 'pdf', answer['pdfBytes']), pair['slides.pdf'])
            self.assertEqual(json.loads(self.bytes_of(reader, row, 'notes', answer['notesBytes'])), json.loads(pair['notes.json']))
            self.assertEqual(item_parts(store, identity, keep=True).words, sample)
            self.assertEqual(store.load(identity.path).machine_entry(FIELD_TEXT)['active']['text'], sample.decode())
            self.assertEqual(self.make_searchable()['done'], 1)
            hit, = find_words([self.place()], 'lighthouse photograph')['hits']
            self.assertEqual(hit['place'], {'kind': 'speaker-note', 'slide': 3, 'page': 2, 'passage': 1})
        refreshed, = set(derived.iterdir()) - {original}
        self.assertEqual(json.loads((refreshed / 'manifest.json').read_bytes())['tools'], pdf_versions | text_versions)
        for name, data in pair.items():
            self.assertEqual((refreshed / name).read_bytes(), data)

    def test_search_recovers_damaged_notes_from_the_unchanged_deck(self):
        deck = fixture_deck(self.one / 'deck.pptx')
        path = f'{ONE}/{deck.name}'
        store, identity = self.identity(path)
        item_text(store, identity, 'slides', keep=True, record=False)
        sidecar, = (self.record / '_multiwell' / 'derived').glob('*/notes.json')
        sidecar.write_bytes(b'[{"slide":1,"notes":"broken')

        # Simulate the previous index accepting the slides without the damaged notes.
        with (mock.patch.object(pptx_indexing, 'PPTX_NOTES_VERSION', 'pptx-notes-2'),
              mock.patch.object(pptx_notes, 'read_notes', return_value=[])):
            task, first = self.searchable()
        self.assertEqual(first['done'], 1)
        self.assertFalse(find_words([self.place()], 'tide tables')['hits'])
        self.assertEqual(self.rerun(task)['done'], 1)
        hits = find_words([self.place()], 'tide tables')['hits']
        self.assertEqual([hit['place'] for hit in hits],
                         [{'kind': 'speaker-note', 'slide': 1, 'page': 1, 'passage': 1}])
        self.assertEqual(store.identify(path), identity)
        self.assertEqual(self.rerun(task)['skipped'], 1)

    def test_explicit_pass_upgrades_old_places_and_keeps_them_on_failure(self):
        name = 'deck.pptx'
        deck = fixture_deck(self.one / name, replacements=[
            ('ppt/notesSlides/notesSlide3.xml', b'<a:endParaRPr', b'<a:r><a:t>hidden-saffron</a:t></a:r><a:endParaRPr'),
        ])
        path = f'{ONE}/{name}'
        store, identity = self.identity(path)
        original = deck.read_bytes()

        def explicit_pass():
            return self.work(self.verb('makeSearchable')['runId'])

        with (mock.patch.object(pptx_indexing, 'PPTX_NOTES_VERSION', 'pptx-notes-1'),
              mock.patch.object(pptx_notes, 'read_notes', return_value=[])):
            old = explicit_pass()
        self.assertEqual((old['done'], old['failed']), (1, 0), old)
        earlier = self.places(path)
        page_two = [row for row in earlier if row['slide'] == 2]
        self.assertEqual({row['view'] for row in page_two}, {'text', 'picture'})
        self.assertTrue(any('Lighthouse' in row['text'] for row in page_two))
        plan = self.verb('searchPlan')
        self.assertEqual(plan['toDo'], {'document': 1})
        self.assertEqual(plan['time']['items'], 1)
        self.assertEqual(plan['coverage']['total']['embedded'], 1)

        def unable_to_embed(inputs, query=False, batch_size=8):
            if any(isinstance(item, str) and 'NOTE-' in item for item in inputs):
                raise ItemFailed('Fixture note batch failed.')
            return self.embedder(inputs, query, batch_size)

        entry, = (self.record / '_multiwell' / 'derived').iterdir()
        parked = entry.with_name('.fixture-withheld')
        entry.rename(parked)
        with mock.patch.object(document_derived, 'make', side_effect=SourceRefused('changed')):
            self.assertEqual(explicit_pass()['failed'], 1)
        parked.rename(entry)
        self.assertEqual(self.places(path), earlier)
        self.assertTrue(any('Lighthouse' in hit['text'] for hit in self.find('Lighthouse')['hits']))

        with mock.patch.object(desktop_inference, 'local_encode', unable_to_embed):
            failed = explicit_pass()
        self.assertEqual(failed['failed'], 1)
        run_items = self.verb('runItems', runId=failed['runId'])['items']
        self.assertEqual(run_items[0]['reason'], 'Fixture note batch failed.')
        self.assertTrue(set(row['signature'] for row in earlier).issubset(row['signature'] for row in self.places(path)))
        self.assertTrue(any('Lighthouse' in hit['text'] for hit in self.find('Lighthouse')['hits']))

        self.embedder.seen.clear()
        with (mock.patch.object(desktop_inference, 'encode', side_effect=AssertionError('Embedding followed network settings')),
              mock.patch.object(desktop_inference, 'destination', side_effect=AssertionError('Embedding asked for a network destination'))):
            self.assertEqual(explicit_pass()['done'], 1)
        final = self.places(path)
        notes = [row for row in final if 'speaker-note' in row['place']]
        self.assertEqual([(row['slide'], row['page'], row['view']) for row in notes],
                         [(1, 1, 'text'), (3, 2, 'text')])
        self.assertIn('NOTE-C', notes[1]['text'])
        self.assertEqual({row['input']: row['vector'] for row in final if row not in notes},
                         {row['input']: row['vector'] for row in earlier})
        self.assertTrue(all(isinstance(item, str) and 'NOTE-' in item for item in self.embedder.seen))
        self.assertNotIn('hidden-saffron', '\n'.join(row['text'] for row in final))
        self.assertEqual(len({row['signature'] for row in final}), 1)
        seen = len(self.embedder.seen)
        self.assertEqual(self.verb('searchPlan')['toDo'], {})
        self.assertEqual(explicit_pass()['skipped'], 1)
        self.assertEqual((self.places(path), len(self.embedder.seen)), (final, seen))
        self.assertIsNone(store.load(path))

        payload = item_parts(store, identity)
        self.assertIn(b'Lighthouse', payload.words)
        self.assertNotIn(b'NOTE-', payload.words)
        self.assertNotIn(b'hidden-saffron', payload.words)
        self.assertEqual(list(self.one.iterdir()), [deck])
        self.assertEqual(deck.read_bytes(), original)

    def test_unreadable_upgrade_keeps_old_slides_and_retries_in_next_version(self):
        deck = fixture_deck(self.one / 'deck.pptx')
        path = f'{ONE}/{deck.name}'

        def explicit_pass():
            return self.work(self.verb('makeSearchable')['runId'])

        with mock.patch('rag_worker.slide_conversion._key',
                        side_effect=lambda fingerprint, tools, name: f'{fingerprint}-{tools.signature}'):
            self.assertEqual(explicit_pass()['done'], 1)
        old_places = self.places(path)
        self.assertTrue(old_places)
        self.assertFalse(any('speaker-note' in row['place'] for row in old_places))

        with (mock.patch.dict(os.environ, {'SESSION_SEARCH_VERSION': 'fixture-a'}),
              mock.patch.object(document_derived, 'make', side_effect=SourceRefused('document-unreadable')) as attempt):
            failed = explicit_pass()
            self.assertEqual(self.places(path), old_places)
            self.assertEqual(failed['failed'], 1)
            self.assertEqual(self.verb('searchPlan')['toDo'], {})
            indexes.close(VAULT)
            indexes.open(VAULT)
            self.assertEqual(explicit_pass()['skipped'], 1)
            self.assertEqual(attempt.call_count, 1)
            self.assertTrue(any('Lighthouse' in hit['text'] for hit in self.find('Lighthouse')['hits']))
            self.assertTrue(find_words([self.place()], 'Lighthouse')['hits'])
            self.assertFalse(find_words([self.place()], 'tide tables')['hits'])

            # Rebuilding vectors does not reset this app version's conversion attempt.
            self.rebuild()
            self.assertEqual(explicit_pass()['done'], 1)
            self.assertEqual(attempt.call_count, 1)
            self.assertTrue(find_words([self.place()], 'Lighthouse')['hits'])
            self.assertEqual(self.verb('searchPlan')['toDo'], {})

        with (mock.patch.dict(os.environ, {'SESSION_SEARCH_VERSION': 'fixture-b'}),
              mock.patch.object(document_derived, 'make', wraps=document_derived.make) as attempt):
            self.assertEqual(self.verb('searchPlan')['toDo'], {'document': 1})
            self.assertEqual(explicit_pass()['done'], 1)
            self.assertEqual(self.verb('searchPlan')['toDo'], {})
            self.assertEqual(explicit_pass()['skipped'], 1)
            self.assertEqual(attempt.call_count, 1)
        note, = find_words([self.place()], 'tide tables')['hits']
        self.assertEqual((note['path'], note['place']['kind']), (path, 'speaker-note'))


if __name__ == '__main__':
    unittest.main()

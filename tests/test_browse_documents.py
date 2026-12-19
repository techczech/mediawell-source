"""Reading text, Markdown, HTML, Word, RTF and ODT through the checked reader (ticket 25, engine half).

Synthetic files only, under the repository's owned scratch folder. Word, RTF and ODT samples are
made with macOS textutil from a small HTML file with no remote parts, in the scratch folder.
"""
import base64
import os
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
from test_browse_access import BrowseFixture  # noqa: E402

from rag_worker import browse_documents  # noqa: E402
from rag_worker.browse_documents import convert, document_format  # noqa: E402
from rag_worker.browse_locations import BrowseError, kind_of  # noqa: E402
from rag_worker.source_handles import SourceRefused  # noqa: E402

TEXTUTIL = Path('/usr/bin/textutil')
SOURCE = '<html><head><meta charset="utf-8"></head><body><h1>Harbour notes</h1><p>Hello <b>bold</b> world, café.</p><ul><li>one</li><li>two</li></ul></body></html>'


def snapshot(folder):
    return sorted((entry.name, entry.stat().st_mtime_ns, entry.stat().st_size) for entry in folder.iterdir())


class FormatTests(unittest.TestCase):
    def test_names_list_formats_and_sql_is_never_one(self):
        expected = {'a.txt': 'text', 'A.MD': 'markdown', 'a.html': 'html', 'a.HTM': 'html', 'a.shtml': 'html', 'a.html001': 'html',
                    'a.html002': 'html', 'a.htm001': 'html', 'a.rtf': 'rtf', 'a.doc': 'doc', 'a.docx': 'docx', 'a.odt': 'odt', 'a.pdf': 'pdf',
                    'a.sql': None, 'a.sql.bak': None, 'a.htmlx': None, 'a.html12345': None, 'a.pptx': 'slides', 'a.xls': 'sheet', 'a.pages': None, 'a.vtt': None, 'noext': None}
        for name, fmt in expected.items():
            self.assertEqual(document_format(name), fmt, name)
        for name in ('dump.sql', 'dump.SQL.txt', 'x.sql.txt', 'x.sql.html', 'x.Sql.docx', '.sql', 'a.sql.md'):
            self.assertIsNone(document_format(name), name)
            self.assertEqual(kind_of(name), 'unsupported', name)
        self.assertEqual(document_format('sqlnotes.txt'), 'text')
        self.assertEqual(kind_of('dump.sql'), 'unsupported')
        self.assertEqual(kind_of('a.html001'), 'document')
        self.assertEqual(kind_of('a.txt'), 'text')
        self.assertEqual(kind_of('a.pptx'), 'document')


@unittest.skipUnless(TEXTUTIL.exists(), 'macOS textutil is needed')
class ConvertTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = Path(tempfile.mkdtemp(prefix='doc25-', dir=os.environ.get('MW_SCRATCH') or None)).resolve()
        source = cls.folder / 'source.html'
        source.write_text(SOURCE, encoding='utf-8')
        cls.samples = {}
        for fmt in ('rtf', 'doc', 'docx', 'odt'):
            target = cls.folder / f'sample.{fmt}'
            subprocess.run([str(TEXTUTIL), '-convert', fmt, '-noload', '-nostore', str(source), '-output', str(target)], check=True, timeout=30)
            cls.samples[fmt] = target.read_bytes()

    @property
    def fake_reads(self):
        # A fake converter is a shell script: the sandbox must let it read itself and /bin/sh.
        return (str(self.folder), '/bin', '/usr/bin')

    @classmethod
    def tearDownClass(cls):
        import shutil
        shutil.rmtree(cls.folder, ignore_errors=True)

    def test_each_format_gives_its_text_as_html_from_stdin_alone(self):
        before = snapshot(self.folder)
        for fmt, content in self.samples.items():
            html, cut = convert(content, fmt)
            self.assertFalse(cut)
            self.assertIn('Harbour notes', html, fmt)
            self.assertIn('café', html, fmt)
        self.assertEqual(snapshot(self.folder), before)

    def test_an_rtf_saved_as_doc_is_read_as_rtf_and_a_mismatch_is_refused(self):
        self.assertIn('Harbour notes', convert(self.samples['rtf'], 'doc')[0])
        for content, fmt, reason in ((b'<html><body>not word</body></html>', 'doc', 'not-document'), (b'plain text', 'rtf', 'not-document'),
                                     (self.samples['doc'], 'docx', 'not-document'), (b'\x00' * 64, 'odt', 'not-document'),
                                     (b'PK\x03\x04junk', 'docx', 'document-unreadable')):
            with self.assertRaises(SourceRefused) as caught:
                convert(content, fmt)
            self.assertEqual(caught.exception.reason, reason, fmt)

    def test_remote_html_hidden_in_a_doc_is_never_fetched(self):
        # textutil would load a remote image for HTML input; forcing the format means HTML named .doc is refused instead.
        with self.assertRaises(SourceRefused):
            convert(b'<html><body><img src="http://127.0.0.1:9/x.png"></body></html>', 'doc')

    def _converting_under_a_supervisor(self, seconds):
        """A job worker in the middle of a conversion, as the supervisor runs one: (supervisor, worker pid)."""
        script = self.folder / f'stuck-{seconds}'
        script.write_text(f'#!/bin/sh\nsleep {seconds}\n')
        script.chmod(stat.S_IRWXU)
        pid_file = self.folder / f'worker-{seconds}'
        worker = (f'import os; open({str(pid_file)!r}, "w").write(str(os.getpid()))\n'
                  'from rag_worker.browse_documents import convert\n'
                  f'convert(b"{{\\\\rtf1 hello}}", "rtf", executable={str(script)!r}, deadline=120.0, extra_reads={self.fake_reads!r}, own_group=False)\n')
        lease = open(self.folder / f'lease-{seconds}', 'a')
        self.addCleanup(lease.close)
        supervisor = subprocess.Popen(
            [sys.executable, '-m', 'rag_worker.desktop_supervisor', '--lease-fd', str(lease.fileno()), '--', sys.executable, '-c', worker],
            stdin=subprocess.PIPE, pass_fds=(lease.fileno(),), cwd=Path(__file__).parents[1], env=os.environ | {'PYTHONPATH': str(Path(__file__).parents[1])})
        self.addCleanup(lambda: (supervisor.stdin.close(), supervisor.wait(timeout=15)))
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and not self._alive(seconds):
            time.sleep(.05)
        self.assertTrue(self._alive(seconds), 'the converter started')
        return supervisor, int(pid_file.read_text())

    @staticmethod
    def _alive(seconds):
        # Exact, not pgrep -f: a shell that merely mentions the number must not count.
        listed = subprocess.run(['/bin/ps', '-A', '-o', 'stat=,command='], capture_output=True, text=True).stdout
        return any(not line.split(maxsplit=1)[0].startswith('Z') and line.split(maxsplit=1)[1:] == [f'sleep {seconds}'] for line in listed.splitlines() if line.strip())

    def test_killing_a_worker_outright_takes_its_conversion_with_it(self):
        supervisor, worker = self._converting_under_a_supervisor(61.37)
        os.kill(worker, signal.SIGKILL)  # no `finally` runs in the worker
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and self._alive(61.37):
            time.sleep(.05)
        self.assertFalse(self._alive(61.37), 'the converter outlived a hard-killed worker')
        self.assertEqual(supervisor.wait(timeout=15), 0)

    def test_stopping_a_job_takes_its_conversion_with_it(self):
        supervisor, _worker = self._converting_under_a_supervisor(61.41)
        supervisor.stdin.close()  # how JobManager.stop asks
        self.assertEqual(supervisor.wait(timeout=15), 0)
        self.assertFalse(self._alive(61.41), 'the supervisor returned with the converter alive')

    def test_a_worker_conversion_past_its_deadline_kills_the_converter_not_the_worker(self):
        script = self.folder / 'stuck-own'
        script.write_text('#!/bin/sh\nexec sleep 61.53\n')
        script.chmod(stat.S_IRWXU)
        with self.assertRaises(SourceRefused) as caught:
            convert(b'{\\rtf1 hello}', 'rtf', executable=str(script), deadline=1.0, extra_reads=self.fake_reads, own_group=False)
        self.assertEqual(caught.exception.reason, 'timeout')
        time.sleep(.3)
        self.assertFalse(self._alive(61.53))

    def test_a_stuck_converter_is_killed_at_the_deadline(self):
        script = self.folder / 'stuck'
        script.write_text('#!/bin/sh\nsleep 61.25\n')  # the sandbox forbids a pid file; the odd duration names the process
        script.chmod(stat.S_IRWXU)
        started = time.monotonic()
        with self.assertRaises(SourceRefused) as caught:
            convert(b'{\\rtf1 hello}', 'rtf', executable=str(script), deadline=1.0, extra_reads=self.fake_reads)
        self.assertEqual(caught.exception.reason, 'timeout')
        self.assertLess(time.monotonic() - started, 8)
        time.sleep(0.3)
        self.assertNotEqual(subprocess.run(['/usr/bin/pgrep', '-f', 'sleep 61.25'], capture_output=True).returncode, 0, 'the stuck process is gone')

    def test_output_is_bounded_and_the_start_is_kept(self):
        script = self.folder / 'chatty'
        script.write_text('#!/bin/sh\nyes "<p>made up line</p>"\n')
        script.chmod(stat.S_IRWXU)
        html, cut = convert(b'{\\rtf1 hello}', 'rtf', executable=str(script), output_max=100_000, extra_reads=self.fake_reads)
        self.assertTrue(cut)
        self.assertEqual(len(html.encode('utf-8')), 100_000)
        self.assertTrue(html.startswith('<p>made up line</p>'))

    def test_a_failing_or_empty_converter_gives_a_calm_refusal_and_a_missing_one_says_so(self):
        for body in ('exit 1', 'true'):
            script = self.folder / 'fails'
            script.write_text(f'#!/bin/sh\n{body}\n')
            script.chmod(stat.S_IRWXU)
            with self.assertRaises(SourceRefused) as caught:
                convert(b'{\\rtf1 hello}', 'rtf', executable=str(script), extra_reads=self.fake_reads)
            self.assertEqual(caught.exception.reason, 'document-unreadable')
        with self.assertRaises(SourceRefused) as caught:
            convert(b'{\\rtf1 hello}', 'rtf', executable=str(self.folder / 'absent'))
        self.assertEqual(caught.exception.reason, 'no-converter')

    def test_the_converter_is_the_fixed_system_path(self):
        self.assertEqual(browse_documents.TEXTUTIL, '/usr/bin/textutil')


    def test_the_deadline_is_one_total_not_per_wait(self):
        script = self.folder / 'dribble'
        script.write_text('#!/bin/sh\nwhile true; do echo "<p>x</p>"; sleep 0.3; done\n')
        script.chmod(stat.S_IRWXU)
        started = time.monotonic()
        with self.assertRaises(SourceRefused) as caught:
            convert(b'{\\rtf1 hello}', 'rtf', executable=str(script), deadline=1.5, output_max=10_000_000, extra_reads=self.fake_reads)
        self.assertEqual(caught.exception.reason, 'timeout')
        self.assertLess(time.monotonic() - started, 3.0)

    def test_waiters_are_refused_calmly_and_do_not_load_their_file(self):
        script = self.folder / 'slow'
        script.write_text('#!/bin/sh\nsleep 3\necho "<p>x</p>"\n')
        script.chmod(stat.S_IRWXU)
        loaded, results = [], []

        def load():
            loaded.append(1)
            return b'{\\rtf1 hello}'

        def one():
            try:
                convert(load, 'rtf', executable=str(script), extra_reads=self.fake_reads)
                results.append('ok')
            except SourceRefused as error:
                results.append(error.reason)
        old = browse_documents.CONVERT_WAIT
        browse_documents.CONVERT_WAIT = 0.5
        try:
            threads = [threading.Thread(target=one) for _ in range(browse_documents.CONVERT_SLOTS + 3)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(30)
        finally:
            browse_documents.CONVERT_WAIT = old
        self.assertEqual(sorted(results), ['busy'] * 3 + ['ok'] * browse_documents.CONVERT_SLOTS)
        self.assertEqual(len(loaded), browse_documents.CONVERT_SLOTS, 'refused waiters never loaded their file')

    def test_without_the_sandbox_tool_conversion_refuses(self):
        with unittest.mock.patch.object(browse_documents, 'SANDBOX_EXEC', str(self.folder / 'absent')):
            with self.assertRaises(SourceRefused) as caught:
                convert(self.samples['rtf'], 'rtf')
        self.assertEqual(caught.exception.reason, 'no-sandbox')


@unittest.skipUnless(TEXTUTIL.exists() and Path('/usr/bin/sandbox-exec').exists(), 'macOS textutil and sandbox-exec are needed')
class SandboxTests(unittest.TestCase):
    """Hostile made-up files against a local listener and a local canary file, with and without the profile."""

    def setUp(self):
        import socket
        self.folder = Path(tempfile.mkdtemp(prefix='hostile-')).resolve()
        self.addCleanup(__import__('shutil').rmtree, self.folder, True)
        self.canary = self.folder / 'canary.txt'
        self.canary.write_text('CANARY-7f3a-secret')
        self.server = socket.socket()
        self.server.bind(('127.0.0.1', 0))
        self.server.listen(16)
        self.addCleanup(self.server.close)
        self.port = self.server.getsockname()[1]
        self.hits = []

        def serve():
            while True:
                try:
                    peer, _ = self.server.accept()
                except OSError:
                    return
                self.hits.append(1)
                try:
                    peer.recv(100)
                    peer.sendall(b'HTTP/1.0 200 OK\r\n\r\nx')
                finally:
                    peer.close()
        threading.Thread(target=serve, daemon=True).start()

    def hostile(self):
        import io
        import zipfile
        url, canary = f'http://127.0.0.1:{self.port}', str(self.canary)
        rtf = ('{\\rtf1\\ansi Visible text. {\\field{\\*\\fldinst INCLUDETEXT "' + canary + '"}{\\fldrslt result}} {\\field{\\*\\fldinst INCLUDEPICTURE "' + url
               + '/rtfpic.png"}{\\fldrslt pic}} {\\*\\template ' + canary + '}}').encode()
        rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'
        parts = {
            '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="html" ContentType="text/html"/></Types>',
            '_rels/.rels': f'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{rel}officeDocument" Target="word/document.xml"/></Relationships>',
            'word/_rels/document.xml.rels': f'<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="{rel}aFChunk" Target="afchunk.html"/><Relationship Id="rId10" Type="{rel}image" Target="{url}/docx.png" TargetMode="External"/><Relationship Id="rId11" Type="{rel}aFChunk" Target="file://{canary}" TargetMode="External"/></Relationships>',
            'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:v="urn:schemas-microsoft-com:vml"><w:body><w:p><w:r><w:t>Visible docx text</w:t></w:r></w:p><w:altChunk r:id="rId9"/><w:altChunk r:id="rId11"/><w:p><w:r><w:pict><v:shape><v:imagedata r:id="rId10"/></v:shape></w:pict></w:r></w:p></w:body></w:document>',
            'word/afchunk.html': f'<html><body><p>HTML chunk text</p><img src="{url}/chunk.png"><iframe src="file://{canary}"></iframe><link rel="stylesheet" href="{url}/c.css"><script src="{url}/c.js"></script></body></html>',
        }
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, 'w') as archive:
            for name, text in parts.items():
                archive.writestr(name, text)
        odt = io.BytesIO()
        with zipfile.ZipFile(odt, 'w') as archive:
            archive.writestr('mimetype', 'application/vnd.oasis.opendocument.text', compress_type=zipfile.ZIP_STORED)
            archive.writestr('META-INF/manifest.xml', '<?xml version="1.0"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>')
            archive.writestr('content.xml', f'<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.2"><office:body><office:text><text:p>Visible odt text</text:p><text:section text:name="s"><text:section-source xlink:href="file://{canary}"/></text:section><text:p><draw:frame><draw:image xlink:href="{url}/odt.png"/></draw:frame></text:p></office:text></office:body></office:document-content>')
        return {'rtf': rtf, 'docx': buffer.getvalue(), 'odt': odt.getvalue()}

    def test_hostile_files_reach_no_listener_and_no_canary_with_the_profile(self):
        for fmt, data in self.hostile().items():
            self.hits.clear()
            html, _ = convert(data, fmt)
            time.sleep(0.4)
            self.assertIn('Visible', html, fmt)
            self.assertNotIn('CANARY', html, fmt)
            self.assertEqual(self.hits, [], fmt)

    def test_the_profile_itself_denies_network_and_reads_outside_the_system_folders(self):
        sandbox = '/usr/bin/sandbox-exec'
        reads = ('/usr', '/bin', '/private/var/db', '/private/etc', '/Library', '/private/var/select')
        for label, extra, expected_hits in (('denied', '', 0), ('network allowed (control)', '(allow network*)', 1)):
            self.hits.clear()
            subprocess.run([sandbox, '-p', browse_documents.sandbox_profile(reads) + extra, '/usr/bin/curl', '-s', '--max-time', '5', f'http://127.0.0.1:{self.port}/'], capture_output=True, timeout=30)
            self.assertEqual(len(self.hits), expected_hits, label)
        read = lambda profile: subprocess.run([sandbox, '-p', profile, '/bin/cat', str(self.canary)], capture_output=True, timeout=30)  # noqa: E731
        refused = read(browse_documents.sandbox_profile(('/bin',)))
        self.assertNotEqual(refused.returncode, 0)
        self.assertNotIn(b'CANARY', refused.stdout)
        allowed = read(browse_documents.sandbox_profile(('/bin', str(self.folder))))
        self.assertIn(b'CANARY', allowed.stdout, 'control: the same profile with the folder readable does read it')
        write = subprocess.run([sandbox, '-p', browse_documents.sandbox_profile(('/bin', str(self.folder))), '/bin/sh', '-c', f'echo x > {self.folder}/new.txt'], capture_output=True, timeout=30)
        self.assertNotEqual(write.returncode, 0)
        self.assertFalse((self.folder / 'new.txt').exists())

    def test_comparison_without_the_profile_is_recorded(self):
        # Recorded, not asserted as a leak: on this macOS textutil does not follow these references on its own.
        for fmt, data in self.hostile().items():
            self.hits.clear()
            done = subprocess.run(['/usr/bin/textutil', '-convert', 'html', '-stdin', '-stdout', '-format', fmt, '-noload', '-nostore', '-strip', '-encoding', 'UTF-8'], input=data, capture_output=True, timeout=30, cwd='/')
            time.sleep(0.4)
            print(f'unsandboxed {fmt}: rc={done.returncode} connections={len(self.hits)} canary_in_output={b"CANARY" in done.stdout}', file=sys.stderr)


class ReadingTests(BrowseFixture):
    def setUp(self):
        super().setUp()
        folder = self.root / 'papers'
        folder.mkdir()
        (folder / 'notes.md').write_text('# Heading\n\nSome *text*.\n', encoding='utf-8')
        (folder / 'old.txt').write_bytes('caf\xe9 \x93quoted\x94'.encode('latin-1'))
        (folder / 'old.html001').write_bytes(b'<html><head><meta charset="iso-8859-1"></head><body><p>caf\xe9</p></body></html>')
        (folder / 'binary.txt').write_bytes(b'abc\x00\x01\x02' * 50)
        (folder / 'wide.txt').write_bytes('hello wide'.encode('utf-16'))
        (folder / 'dump.sql').write_text('DROP TABLE people;\n')
        (folder / 'sql-named.txt').write_text('select 1;\n')
        (folder / 'bad.docx').write_bytes(b'PK\x03\x04' + b'\x00' * 200)
        (folder / 'not-word.doc').write_bytes(b'<html><body>hello</body></html>')
        (folder / 'huge.docx').write_bytes(b'PK\x03\x04' + b'\x00' * (browse_documents.CONVERT_INPUT_MAX + 1))
        (folder / 'slides.pptx').write_bytes(b'PK\x03\x04 made up')
        (folder / 'captions.vtt').write_text('WEBVTT\n\n00:00.000 --> 00:01.000\nhello\n')
        self.location = self.grant(folder)['locationId']
        self.complete(self.location)
        self.found = self.by_name(self.location)

    def ref(self, name):
        item = self.found[name]
        return item['locationId'], item['itemId'], item['revision']

    def refused(self, call, *args):
        with self.assertRaises(BrowseError) as caught:
            call(*args)
        return caught.exception

    def test_text_markdown_and_html_are_served_as_bytes_labelled_by_what_they_are(self):
        for name, mime in (('notes.md', 'text/plain'), ('old.txt', 'text/plain'), ('old.html001', 'text/html'), ('wide.txt', 'text/plain')):
            answer = self.sources.read(*self.ref(name), 0, 1000)
            self.assertEqual(answer['mime'], mime)
            self.assertTrue(answer['eof'])
        self.assertEqual(base64.b64decode(self.sources.read(*self.ref('notes.md'), 0, 1000)['data']), b'# Heading\n\nSome *text*.\n')
        self.assertEqual(self.found['old.html001']['kind'], 'document')
        self.assertEqual(self.found['notes.md']['kind'], 'text')

    def test_a_binary_file_named_text_is_refused(self):
        self.assertEqual(self.refused(self.sources.read, *self.ref('binary.txt'), 0, 100).status, 415)

    def test_sql_is_never_a_document_or_read_as_text(self):
        self.assertEqual(self.found['dump.sql']['kind'], 'unsupported')
        for call in (lambda: self.sources.read(*self.ref('dump.sql'), 0, 10), lambda: self.sources.text(*self.ref('dump.sql')),
                     lambda: self.sources.convert(*self.ref('dump.sql'))):
            with self.assertRaises(BrowseError) as caught:
                call()
            self.assertEqual(caught.exception.status, 415)

    def test_sql_named_in_any_position_and_dump_headers_are_refused_on_every_route(self):
        folder = self.root / 'dumps'
        folder.mkdir()
        for name in ('dump.SQL.txt', 'x.sql.html', 'y.sql.md'):
            (folder / name).write_text('select 1;\n')
        for header in ('-- MySQL dump 10.13', '-- phpMyAdmin SQL Dump\n', '-- PostgreSQL database dump', '-- MariaDB dump 10.19'):
            (folder / f'{header.split()[1]}.txt').write_text(header + '\nCREATE TABLE a (b int);\n')
        (folder / 'notes.txt').write_text('-- a note that starts with dashes\n')
        location = self.grant(folder)['locationId']
        self.complete(location)
        found = self.by_name(location)
        for name in found:
            item = found[name]
            ref = (location, item['itemId'], item['revision'])
            if name == 'notes.txt':
                self.assertEqual(self.sources.read(*ref, 0, 10)['mime'], 'text/plain')
                continue
            for call in (lambda: self.sources.read(*ref, 0, 10), lambda: self.sources.text(*ref), lambda: self.sources.convert(*ref)):
                with self.assertRaises(BrowseError) as caught:
                    call()
                self.assertEqual(caught.exception.status, 415, name)

    def test_other_files_stay_as_they_were(self):
        for name in ('slides.pptx', 'captions.vtt'):
            self.assertEqual(self.refused(self.sources.read, *self.ref(name), 0, 10).status, 415)
            self.assertEqual(self.refused(self.sources.convert, *self.ref(name)).status, 415)
        # Word, RTF and ODT are converted, never served as raw bytes.
        self.assertEqual(self.refused(self.sources.read, *self.ref('bad.docx'), 0, 10).status, 415)
        # Text, HTML and PDF are never converted.
        for name in ('notes.md', 'old.html001'):
            self.assertEqual(self.refused(self.sources.convert, *self.ref(name)).status, 415)

    @unittest.skipUnless(TEXTUTIL.exists(), 'macOS textutil is needed')
    def test_damaged_mismatched_and_oversized_word_files_give_calm_refusals(self):
        self.assertEqual(self.refused(self.sources.convert, *self.ref('bad.docx')).status, 422)
        self.assertEqual(self.refused(self.sources.convert, *self.ref('not-word.doc')).status, 415)
        self.assertEqual(self.refused(self.sources.convert, *self.ref('huge.docx')).status, 413)
        for name in ('bad.docx', 'not-word.doc', 'huge.docx'):
            try:
                self.sources.convert(*self.ref(name))
            except BrowseError as error:
                self.assertNotIn(str(self.root), error.detail)

    @unittest.skipUnless(TEXTUTIL.exists(), 'macOS textutil is needed')
    def test_a_word_file_in_a_folder_converts_and_the_folder_is_untouched(self):
        folder = self.root / 'word'
        folder.mkdir()
        source = self.base / 'source.html'
        source.write_text(SOURCE, encoding='utf-8')
        subprocess.run([str(TEXTUTIL), '-convert', 'docx', '-noload', '-nostore', str(source), '-output', str(folder / 'letter.docx')], check=True, timeout=30)
        before = snapshot(folder)
        location = self.grant(folder)['locationId']
        self.complete(location)
        item = self.by_name(location)['letter.docx']
        answer = self.sources.convert(location, item['itemId'], item['revision'])
        self.assertIn('Harbour notes', answer['html'])
        self.assertEqual((answer['format'], answer['mime'], answer['truncated']), ('docx', 'text/html', False))
        self.assertEqual(snapshot(folder), before)


if __name__ == '__main__':
    unittest.main()

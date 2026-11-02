"""Which browsed files are documents MultiWell reads, and how Word, RTF and ODT become HTML.

Formats that need LibreOffice or pandoc (slides, sheets, old word processors, EPUB) are named here
too; document_derived.py makes their readable forms.

Formats are named by suffix (`document_format`). A suffix only lists a file: before any byte is
returned the file's own leading bytes must fit the format (`check_head`), and Word, RTF and ODT
are checked against their container signature before macOS `textutil` sees them.

`textutil` (/usr/bin/textutil, fixed) converts DOC, DOCX, RTF and ODT to HTML. Its HTML is
untrusted: the caller sends it on and the one sanitiser (shared/document-html.mjs) cleans it
before anything is shown. How it is run:

- Bytes go in on stdin and HTML comes out on stdout (`-stdin -stdout`). No temporary file, no
  path of the original, nothing written beside it: every format works this way (checked).
- Under /usr/bin/sandbox-exec with a fixed inline profile (`sandbox_profile`): no network, no file writes, and reads
  only of system folders. If sandbox-exec is missing the conversion is refused, never run unsandboxed.
- No shell. A fixed argument list, a minimal environment, the root directory as working directory.
- `-format` is forced from the signature, so HTML hidden in a `.doc` is never interpreted as
  HTML (textutil loads remote resources for HTML input); `-noload -nostore` as well.
- Input is at most CONVERT_INPUT_MAX bytes (a cut Word file is useless, so more is refused).
  Output is read only up to CONVERT_OUTPUT_MAX bytes; beyond that the process is killed and the
  start is kept, marked as cut.
- A deadline (CONVERT_DEADLINE seconds); on expiry the whole process group is killed. The process
  is always killed and reaped before this returns.
- At most CONVERT_SLOTS conversions run at once.
"""
import os
import re
import signal
import subprocess
import threading
import time

from html.parser import HTMLParser

from .source_handles import SourceRefused

TEXTUTIL = '/usr/bin/textutil'
CONVERT_INPUT_MAX = 32 * 1024 * 1024
CONVERT_OUTPUT_MAX = 1536 * 1024
CONVERT_DEADLINE = 20.0
CONVERT_SLOTS = 2
HEAD_BYTES = 4096

TEXT_FORMATS = {'text', 'markdown'}
READ_FORMATS = {'pdf', 'text', 'markdown', 'html'}          # served as bytes by the checked reader
CONVERT_FORMATS = {'doc', 'docx', 'rtf', 'odt'}             # served as HTML from textutil
# Read through a form LibreOffice or pandoc makes (document_derived). `slides` open as a PDF, the others as text.
DERIVE_FORMATS = {'slides', 'sheet', 'wordproc', 'epub'}
SLIDE_SUFFIXES = ('.ppt', '.pptx', '.pptm', '.pps', '.ppsx', '.key', '.odp')
SHEET_SUFFIXES = ('.xls', '.xlsx', '.xlsm', '.ods', '.wk1', '.wk3', '.wk4', '.123')
WORDPROC_SUFFIXES = ('.wpd', '.wp', '.wp5', '.wp6', '.602', '.wps')
DERIVE_SUFFIXES = (*SLIDE_SUFFIXES, *SHEET_SUFFIXES, *WORDPROC_SUFFIXES, '.epub')
# `.html001`, `.html002`, `.htm001` are the CARE archive's variants of HTML.
_HTML_SUFFIX = re.compile(r'\.(?:html?|shtml)[0-9]{0,4}')
_SUFFIXES = {'.pdf': 'pdf', '.txt': 'text', '.md': 'markdown', '.rtf': 'rtf', '.doc': 'doc', '.docx': 'docx', '.odt': 'odt', '.epub': 'epub',
             **dict.fromkeys(SLIDE_SUFFIXES, 'slides'), **dict.fromkeys(SHEET_SUFFIXES, 'sheet'), **dict.fromkeys(WORDPROC_SUFFIXES, 'wordproc')}
_slots = threading.BoundedSemaphore(CONVERT_SLOTS)
_CONTROLS = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')
_OLE = b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'


# Database dumps are never read, as documents or as text. Two fixed checks, neither a judgement about content:
# a name with a `sql` segment anywhere (dump.SQL.txt, x.sql.html), and the standard header lines the common dump
# tools write. Neither makes an arbitrary rename safe: a dump saved under another name without such a header reads
# as the text it is.
SQL_DUMP_SIGNATURES = (b'-- mysql dump', b'-- phpmyadmin sql dump', b'-- postgresql database dump', b'-- mariadb dump')


def has_sql_name(name):
    return 'sql' in str(name).lower().split('.')[1:]


def is_sql_dump(head):
    start = head[:512].lstrip(b'\xef\xbb\xbf \t\r\n').lower()
    return any(start.startswith(signature) for signature in SQL_DUMP_SIGNATURES)


def document_format(name):
    """The format a file name lists, or None. A name with a `.sql` segment is never one."""
    if has_sql_name(name):
        return None
    suffix = os.path.splitext(name)[1].lower()
    if _HTML_SUFFIX.fullmatch(suffix):
        return 'html'
    return _SUFFIXES.get(suffix)


_BLOCKS = {'p', 'div', 'br', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'blockquote', 'pre'}
_HIDDEN = {'script', 'style', 'head', 'title', 'template', 'noscript'}


class _Words(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.hidden = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in _HIDDEN:
            self.hidden += 1
        elif tag in _BLOCKS:
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in _HIDDEN and self.hidden:
            self.hidden -= 1
        elif tag in _BLOCKS:
            self.parts.append('\n')

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def words_of(html):
    """The words of untrusted HTML, taken apart and never rendered."""
    parser = _Words()
    parser.feed(html)
    parser.close()
    return re.sub(r'\n\s*\n\s*', '\n\n', ''.join(parser.parts)).strip()


def _texty(head):
    """Text has no NUL bytes unless it is UTF-16 announced by its byte-order mark."""
    return head[:2] in (b'\xff\xfe', b'\xfe\xff') or b'\x00' not in head


def check_head(head, fmt):
    """The MIME type a served file of `fmt` is labelled with, or SourceRefused."""
    if fmt == 'pdf':
        if b'%PDF-' not in head[:1024]:
            raise SourceRefused('not-pdf')
        return 'application/pdf'
    if fmt in TEXT_FORMATS or fmt == 'html':
        if is_sql_dump(head):
            raise SourceRefused('sql')
        if not _texty(head):
            raise SourceRefused('not-text')
        return 'text/html' if fmt == 'html' else 'text/plain'
    raise SourceRefused('unsupported')


def _input_format(head, fmt):
    """The format textutil is told to read, from the file's own signature; SourceRefused if it does not fit."""
    rtf = head.lstrip(b'\xef\xbb\xbf \t\r\n').startswith(b'{\\rtf')
    if fmt == 'rtf':
        ok = rtf
    elif fmt == 'doc':
        # Word 97-2003 is an OLE file; some tools save RTF under .doc, which textutil reads as RTF.
        fmt, ok = ('rtf', True) if rtf else ('doc', head.startswith(_OLE))
    else:  # docx, odt: zip containers
        ok = head.startswith(b'PK\x03\x04')
    if not ok:
        raise SourceRefused('not-document')
    return fmt


def _kill(process):
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        process.kill()
    except ProcessLookupError:
        pass


SANDBOX_EXEC = '/usr/bin/sandbox-exec'
# Waiting for one of the two conversion places is bounded: a waiter is refused calmly rather than held, with its file unread.
CONVERT_WAIT = 3.0
# Directories textutil still reads under the profile below (found by experiment; see decision-multiwell-document-formats.md).
SANDBOX_READS = ('/System', '/usr/lib')


def sandbox_profile(extra_reads=()):
    """The fixed inline profile textutil runs under: everything denied except running, system services and reading the
    system folders. No network, no file writes (apart from /dev/null) and no read of any user, volume or temporary folder."""
    reads = ' '.join(f'(subpath "{path}")' for path in (*SANDBOX_READS, *extra_reads))
    return ('(version 1)(deny default)(allow process-exec)(allow process-fork)(allow sysctl-read)(allow mach-lookup)'
            '(allow ipc-posix-shm*)(allow signal (target self))(allow file-write* (literal "/dev/null"))(allow file-read-metadata)'
            f'(allow file-read* (literal "/") {reads})')


class _Place:
    """One of the CONVERT_SLOTS places; taken before the source is opened or any byte of it is buffered."""

    def __enter__(self):
        if not _slots.acquire(timeout=CONVERT_WAIT):
            raise SourceRefused('busy')
        return self

    def __exit__(self, *exc):
        _slots.release()


def place():
    return _Place()


def convert(content, fmt, *, executable=TEXTUTIL, deadline=CONVERT_DEADLINE, output_max=CONVERT_OUTPUT_MAX, extra_reads=(), own_group=True):
    """(html, cut) from the bytes of a DOC, DOCX, RTF or ODT file. Raises SourceRefused.

    `content` is the bytes, or a function that returns them: it is then called only once a conversion place is
    held, so requests that wait do not hold a file in memory. `deadline` is one total for the running conversion.

    `own_group=False` is for a job worker: the converter stays in the worker's process group, so whatever ends
    that group ends the converter, even a SIGKILL that never reaches the `finally` here. The engine has no such
    owner and keeps the converter in its own group."""
    if not os.path.isfile(executable) or not os.access(executable, os.X_OK):
        raise SourceRefused('no-converter')
    if not os.path.isfile(SANDBOX_EXEC) or not os.access(SANDBOX_EXEC, os.X_OK):
        raise SourceRefused('no-sandbox')  # never run unsandboxed
    with place():
        if callable(content):
            content = content()
        given = _input_format(content[:HEAD_BYTES], fmt)
        end = time.monotonic() + deadline
        remaining = lambda: max(0.0, end - time.monotonic())  # noqa: E731
        process = None
        kill = _kill if own_group else (lambda running: running.kill())  # never the caller's own group
        try:
            try:
                process = subprocess.Popen(
                    [SANDBOX_EXEC, '-p', sandbox_profile(extra_reads), executable, '-convert', 'html', '-stdin', '-stdout', '-format', given,
                     '-noload', '-nostore', '-strip', '-encoding', 'UTF-8'],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, shell=False, close_fds=True,
                    cwd='/', env={'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8', 'HOME': '/var/empty'}, start_new_session=own_group)
            except OSError:
                raise SourceRefused('no-converter') from None
            collected, state = bytearray(), {'cut': False}

            def feed():
                try:
                    process.stdin.write(content)
                except (BrokenPipeError, OSError, ValueError):
                    pass
                finally:
                    try:
                        process.stdin.close()
                    except OSError:
                        pass

            def drain():
                try:
                    while len(collected) <= output_max:
                        part = process.stdout.read1(65536)
                        if not part:
                            return
                        collected.extend(part)
                    state['cut'] = True
                    kill(process)  # enough was read: the start is shown, the rest is not
                except (OSError, ValueError):
                    pass

            workers = [threading.Thread(target=feed, daemon=True), threading.Thread(target=drain, daemon=True)]
            for worker in workers:
                worker.start()
            workers[1].join(remaining())
            if workers[1].is_alive():
                kill(process)
                raise SourceRefused('timeout')
            try:
                process.wait(timeout=remaining())
            except subprocess.TimeoutExpired:
                kill(process)
                raise SourceRefused('timeout') from None
            if not state['cut'] and process.returncode != 0:
                raise SourceRefused('document-unreadable')
            data = bytes(collected[:output_max])
            if not data.strip():
                raise SourceRefused('document-unreadable')
            return _CONTROLS.sub(' ', data.decode('utf-8', 'ignore')), state['cut']
        finally:
            if process is not None:
                kill(process)
                for stream in (process.stdin, process.stdout):
                    try:
                        stream.close()
                    except (OSError, ValueError):
                        pass
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass

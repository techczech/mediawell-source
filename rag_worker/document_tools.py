"""LibreOffice and pandoc, run on checked bytes: the one way MultiWell starts either.

Neither is bundled. Both are found at fixed locations and nowhere else (`find_tools`).

`make` turns a file in a private workspace into a PDF, text or CSVs. How a tool is run:

- The input is a copy of the checked bytes in a private 0700 folder (`workspace`), under a fixed name
  (`input<suffix>`), so a tool never opens the archive and never sees a person's file name. The folder
  is always removed, and the copy's fingerprint is confirmed after the tool has finished with it.
  A warden process (`WARDEN`) owns that removal from the moment the folder exists: if this process
  dies, however, while the folder holds checked bytes, the warden removes it.
- LibreOffice gets a throwaway profile inside that folder (`-env:UserInstallation=`), seeded with
  macros off, and `--headless --norestore --nolockcheck --nodefault`, so it touches neither a person's
  settings nor a running LibreOffice. Pandoc runs with `--sandbox`, its input format forced.
- Both run under /usr/bin/sandbox-exec with a fixed inline profile: no IP network, writes only inside
  the private folder, and reads of system folders, the tool itself and that folder. See
  decision-multiwell-document-formats.md for what each profile allows and why. If sandbox-exec is
  missing nothing runs.
- A small guard process runs each tool as its own process group and owns that group's end. When its
  stdin closes, whether because this process stopped it or because this process died, it kills the
  whole group. So a job worker killed outright leaves no tool behind, which a converter in the
  worker's own group could not give: a deadline in that worker could only kill the group the worker
  itself is in.
- One deadline covers every step of a file. Input, each file written (RLIMIT_FSIZE in the guard), the
  whole folder and the text kept are all bounded. So is memory: the guard samples the group's physical
  footprint and kills it past MEMORY_MAX. RLIMIT_AS, RLIMIT_DATA and RLIMIT_RSS cannot do this: setting
  any of them is refused on macOS (checked on 26.5).
- LibreOffice runs one at a time across the engine and job workers (`libreoffice_turn`).
"""
from contextlib import contextmanager
from dataclasses import dataclass
import fcntl
import hashlib
import logging
import os
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

from .browse_documents import _OLE, is_sql_dump, words_of
from .source_handles import SourceRefused

SOFFICE = '/Applications/LibreOffice.app/Contents/MacOS/soffice'
PANDOCS = ('/opt/homebrew/bin/pandoc', '/usr/local/bin/pandoc')
SANDBOX_EXEC = '/usr/bin/sandbox-exec'
INPUT_MAX = 512 * 1024 * 1024
PDF_MAX = 256 * 1024 * 1024
FOLDER_MAX = 1536 * 1024 * 1024
MEMORY_MAX = 4 * 1024 * 1024 * 1024
TEXT_MAX = 2 * 1024 * 1024
MAX_SHEETS = 100
DEADLINE = 180.0
VERSION_SECONDS = 5.0
TURN_WAIT = 600.0
_STOP_SECONDS = 5.0
_POLL = 0.05
_log = logging.getLogger(__name__)

_SAFE_PATH = re.compile(r'[A-Za-z0-9/_.+-]+')
_CONTROLS = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')
_ZIP = b'PK\x03\x04'
_RTF = b'{\\rtf'

# What the first bytes of a file must be for its suffix. A file not in this table has no signature to
# check (T602 is plain text with dot commands; some old WordPerfect and Works files have no header).
_SIGNATURES = {
    '.ppt': (_OLE,), '.pps': (_OLE,), '.doc': (_OLE, _RTF), '.xls': (_OLE, b'\x09\x00', b'\x09\x02', b'\x09\x04', b'\x09\x08'),
    '.pptx': (_ZIP,), '.pptm': (_ZIP,), '.ppsx': (_ZIP,), '.key': (_ZIP,), '.odp': (_ZIP,), '.xlsx': (_ZIP,), '.xlsm': (_ZIP,),
    '.ods': (_ZIP,), '.docx': (_ZIP,), '.odt': (_ZIP,), '.epub': (_ZIP,), '.rtf': (_RTF,), '.wpd': (b'\xffWPC',),
    '.wk1': (b'\x00\x00',), '.wk3': (b'\x00\x00',), '.wk4': (b'\x00\x00',), '.123': (b'\x00\x00',),
}
# Plain text can pretend to be anything to LibreOffice's own detection, so a suffix with no signature
# never reaches it holding a format that loads other resources.
_NOT_OLD_TEXT = (b'<', b'{\\rtf', b'%PDF', _ZIP)


def check_source(head, suffix):
    """Raises SourceRefused unless these first bytes can be a file of this suffix. Dump headers never pass."""
    if is_sql_dump(head):
        raise SourceRefused('sql')
    start = head.lstrip(b'\xef\xbb\xbf \t\r\n')
    wanted = _SIGNATURES.get(suffix)
    if wanted is not None:
        if not (head.startswith(wanted) or (_RTF in wanted and start.startswith(_RTF))):
            raise SourceRefused('not-document')
    elif start.startswith(_NOT_OLD_TEXT):
        raise SourceRefused('not-document')


@dataclass(frozen=True)
class Tools:
    soffice: str | None = None
    pandoc: str | None = None
    extra_reads: tuple = ()         # tests only: where a stand-in tool lives

    @property
    def signature(self):
        """Which tools made a conversion: a file made without one is made again once it is there."""
        return '+'.join(name for name, found in (('libreoffice', self.soffice), ('pandoc', self.pandoc)) if found) or 'none'


def _quarantined(path):
    """True when macOS still flags the file as a download nobody has approved. Running one makes Gatekeeper put up
    its "could not verify" dialog and the run waits on it, so such a copy is treated as not there. A flag whose
    approved bit (0x40) is set, as on an app you have opened once, is fine. Read through libc, since Python has no
    getxattr on macOS; anything unexpected counts as not flagged."""
    try:
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        name, size = os.fsencode(os.path.realpath(path)), 256
        value = ctypes.create_string_buffer(size)
        found = libc.getxattr(name, b'com.apple.quarantine', value, ctypes.c_size_t(size), ctypes.c_uint32(0), ctypes.c_int(0))
        if found < 0:
            return False
        return not int(value.raw[:found].split(b';')[0], 16) & 0x40
    except (OSError, AttributeError, ValueError):
        return False


def _runnable(path, gatekeeper=False):
    return os.path.isfile(path) and os.access(path, os.X_OK) and not (gatekeeper and _quarantined(path))


def find_tools():
    """What is at the fixed locations. Reads no more than the file system's entries."""
    return Tools(SOFFICE if _runnable(SOFFICE, True) else None, next((path for path in PANDOCS if _runnable(path, True)), None))


def office_url(profile):
    """The profile's `-env:UserInstallation` value."""
    return f'file://{quote(profile)}'


def office_socket(profile):
    """The exact path of LibreOffice's single-instance socket for this profile: the MD5 of the profile's URL
    as UTF-16, each byte in hex with no leading zero (found by experiment on 26.8; a change would stop
    conversions, not widen the sandbox)."""
    name = ''.join(format(byte, 'x') for byte in hashlib.md5(office_url(profile).encode('utf-16-le'), usedforsecurity=False).digest())
    return f'/private/tmp/OSL_PIPE_{os.getuid()}_SingleOfficeIPC_{name}'


def _office_profile(folder, soffice, extra_reads, socket=None):
    app = os.path.dirname(os.path.dirname(os.path.dirname(soffice)))  # …/LibreOffice.app
    socket = socket or office_socket(os.path.join(folder, 'profile'))
    pipe = f'(literal "{socket}")'
    return _profile(folder, (app, '/Library/Fonts', *extra_reads), (
        '(allow mach-lookup)',
        f'(allow file-write-create {pipe})(allow file-write-unlink {pipe})(allow file-write-data (literal "/private/tmp"))',
        f'(allow network-bind (local unix-socket (regex #"^{socket}$")))'))


def _pandoc_profile(folder, pandoc, extra_reads):
    real = os.path.realpath(pandoc)
    prefix = os.path.dirname(os.path.dirname(pandoc))    # /opt/homebrew or /usr/local
    reads = (f'{prefix}/Cellar/pandoc', f'{prefix}/Cellar/gmp', f'{prefix}/opt/gmp', real, *extra_reads)
    return _profile(folder, reads, ())


def _profile(folder, reads, rest):
    paths = (folder, *reads)
    if not all(_SAFE_PATH.fullmatch(path) for path in paths):
        raise SourceRefused('no-sandbox')     # never a path the profile cannot state exactly
    allowed = ' '.join(f'(subpath "{path}")' for path in ('/System', '/usr/lib', *paths))
    return ('(version 1)(deny default)(allow process-exec)(allow process-fork)(allow sysctl-read)(allow signal (target self))'
            '(allow file-read-metadata)'
            f'(allow file-read* (literal "/") {allowed} (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random"))'
            f'(allow file-write* (subpath "{folder}") (literal "/dev/null"))' + ''.join(rest))


# Run as `python -I -S -c GUARD folder file-limit memory-limit tool…` in its own session. stdin is a pipe
# only the caller's process holds, so it ends when the caller ends the conversion or dies. It reports the
# tool's exit code, `memory`, or `unwatched`. If it cannot read the tool's footprint it does not let the tool
# run: not before the start, and not later, unless the tool has simply ended.
GUARD = '''
import ctypes, os, resource, select, signal, subprocess, sys
folder, limit, budget = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
library = ctypes.CDLL('/usr/lib/libproc.dylib')
library.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
PGRP_ONLY, RUSAGE_V2, FOOTPRINT = 2, 2, 9
def footprint(pid):
    usage = (ctypes.c_uint64 * 64)()
    return usage[FOOTPRINT] if library.proc_pid_rusage(pid, RUSAGE_V2, ctypes.cast(usage, ctypes.c_void_p)) == 0 else None
def members(group):
    size = 1024
    while size <= 1 << 20:
        pids = (ctypes.c_int * size)()
        found = library.proc_listpids(PGRP_ONLY, group, pids, ctypes.sizeof(pids))
        if found < 0:
            return None
        if found < ctypes.sizeof(pids):
            return [pid for pid in pids[:found // 4] if pid]
        size *= 2
    return None
# The footprint of the group, or None if it cannot be told. A member that has just gone costs nothing; the tool must answer.
def used(group, own):
    pids = members(group)
    mine = footprint(own)
    if pids is None or mine is None:
        return None
    return mine + sum(footprint(pid) or 0 for pid in pids if pid != own)
if used(os.getpid(), os.getpid()) is None:
    os.write(1, b'unwatched')
    sys.exit(0)
resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
with open(os.path.join(folder, 'tmp', 'stdout'), 'wb') as out:
    child = subprocess.Popen(sys.argv[4:], stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.DEVNULL, close_fds=True, start_new_session=True)
code = None
told = over = blind = False
while code is None and not told and not over and not blind:
    told = bool(select.select([0], [], [], 0.05)[0])
    now = used(child.pid, child.pid)
    code = child.poll()
    blind = now is None and code is None
    over = now is not None and now > budget
try:
    os.killpg(child.pid, signal.SIGKILL)
except (ProcessLookupError, PermissionError):
    pass
child.wait()
if not told:
    os.write(1, b'memory' if over else b'unwatched' if blind else str(code).encode())
'''

# Run as `python -I -S -c WARDEN folder socket` from the moment the folder exists. It ends when the owner
# of the folder closes its stdin or dies. The second pass is for a tool the guard was still killing.
WARDEN = '''
import os, shutil, stat, sys, time
folder, socket = sys.argv[1], sys.argv[2]
sys.stdin.buffer.read()
for _ in range(2):
    if os.path.lexists(folder):
        shutil.rmtree(folder, ignore_errors=True)
        time.sleep(0.3)
try:
    if stat.S_ISSOCK(os.lstat(socket).st_mode):
        os.unlink(socket)
except OSError:
    pass
'''


def _folder_size(folder):
    total = 0
    for root, _dirs, names in os.walk(folder, followlinks=False):
        for name in names:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


class Workspace:
    """One file's private folder: `input`, `out`, a throwaway home, temp and LibreOffice profile."""

    def __init__(self, folder, suffix):
        self.folder, self.input = folder, os.path.join(folder, 'source', 'input' + suffix)
        self.out = os.path.join(folder, 'out')
        self.home, self.temp = os.path.join(folder, 'home'), os.path.join(folder, 'tmp')
        self.profile = os.path.join(folder, 'profile')
        self.socket = office_socket(self.profile)
        for path in (os.path.dirname(self.input), self.out, self.home, self.temp, os.path.join(self.profile, 'user')):
            os.makedirs(path, mode=0o700)
        with open(os.path.join(self.profile, 'user', 'registrymodifications.xcu'), 'x', encoding='utf-8') as seed:
            seed.write(_PROFILE_SEED)


_SCRIPTING = '/org.openoffice.Office.Common/Security/Scripting'
_PROFILE_SEED = ('<?xml version="1.0" encoding="UTF-8"?>\n'
                 '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" '
                 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n' + ''.join(
                     f'<item oor:path="{_SCRIPTING}"><prop oor:name="{name}" oor:op="fuse"><value>{value}</value></prop></item>\n'
                     for name, value in (('MacroSecurityLevel', '3'), ('DisableMacrosExecution', 'true'), ('BlockUntrustedRefererLinks', 'true')))
                 + '</oor:items>\n')


@contextmanager
def workspace(suffix):
    """A new private 0700 folder, always removed, by the warden if not by this process. Its real path, because
    the sandbox profile names real paths."""
    folder = os.path.realpath(tempfile.mkdtemp(prefix='multiwell-convert-'))
    warden = None
    try:
        if stat.S_IMODE(os.lstat(folder).st_mode) != 0o700:
            raise SourceRefused('no-sandbox')
        warden = subprocess.Popen([sys.executable, '-I', '-S', '-B', '-c', WARDEN, folder, office_socket(os.path.join(folder, 'profile'))],
                                  stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, close_fds=True, cwd='/',
                                  env={'PATH': '/usr/bin:/bin'}, start_new_session=True)
        yield Workspace(folder, suffix)
    finally:
        shutil.rmtree(folder, ignore_errors=True)
        if warden is not None:
            _stop(warden)


def digest_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as stream:
        while part := stream.read(1024 * 1024):
            h.update(part)
    return h.hexdigest()


class _Run:
    """One overall deadline and one way to be told to stop, for all the steps of a file."""

    def __init__(self, space, tools, deadline, cancelled):
        self.space, self.tools = space, tools
        self.end = time.monotonic() + deadline
        self.cancelled = cancelled

    def tool(self, profile, command):
        """Runs one tool under its profile, to its end or until stopped. Raises SourceRefused."""
        if not _runnable(SANDBOX_EXEC):
            raise SourceRefused('no-sandbox')     # never unsandboxed
        guard = subprocess.Popen(
            [sys.executable, '-I', '-S', '-B', '-c', GUARD, self.space.folder, str(PDF_MAX), str(MEMORY_MAX), SANDBOX_EXEC, '-p', profile, *command],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, close_fds=True, cwd=self.space.folder,
            env={'PATH': '/usr/bin:/bin', 'LANG': 'en_US.UTF-8', 'HOME': self.space.home, 'TMPDIR': self.space.temp}, start_new_session=True)
        reason = None
        checked = 0.0
        try:
            while guard.poll() is None:
                now = time.monotonic()
                if self.cancelled():
                    reason = 'cancelled'
                elif now >= self.end:
                    reason = 'timeout'
                elif now - checked >= 0.5:
                    checked = now
                    if _folder_size(self.space.folder) > FOLDER_MAX:
                        reason = 'too-large'
                if reason:
                    break
                time.sleep(_POLL)
        finally:
            _stop(guard)
        with guard.stdout as answer:
            code = answer.read().strip()
        if reason:
            raise SourceRefused(reason)
        if code == b'memory':
            raise SourceRefused('too-much-memory')
        if code == b'unwatched':
            raise SourceRefused('memory-unwatched')
        if code != b'0':
            raise SourceRefused('document-unreadable')  # it crashed or refused the file: this file alone

    def office(self, to):
        """LibreOffice from the input to `to`, a `--convert-to` value, into `out`."""
        shutil.rmtree(self.space.out)
        os.mkdir(self.space.out, 0o700)
        self.tool(_office_profile(self.space.folder, self.tools.soffice, self.tools.extra_reads, self.space.socket), [
            self.tools.soffice, f'-env:UserInstallation={office_url(self.space.profile)}', '--headless', '--norestore', '--nolockcheck',
            '--nodefault', '--nologo', '--convert-to', to, '--outdir', self.space.out, self.space.input])

    def pandoc(self, source, given):
        """Markdown from `source`, read as `given`."""
        options = []
        if given == 'pptx':
            # Pandoc 3.14 includes speaker notes as Divs. Drop them before Markdown
            # rendering and truncation, even when no checked notes sidecar is available.
            with tempfile.NamedTemporaryFile('w', dir=self.space.folder, suffix='.lua', encoding='utf-8', delete=False) as stream:
                stream.write('function Div(d) if d.classes:includes("notes") then return {} end end')
            options = ['--lua-filter', stream.name]
        target = os.path.join(self.space.temp, 'pandoc.md')
        self.tool(_pandoc_profile(self.space.folder, self.tools.pandoc, self.tools.extra_reads), [
            self.tools.pandoc, '--sandbox', '--from', given, '--to', 'gfm', '--wrap=none', *options, '--output', target, source])
        return _text_of(target)

    def only_output(self, ending):
        names = [name for name in os.listdir(self.space.out) if name.endswith(ending)]
        if len(names) != 1:
            raise SourceRefused('document-unreadable')
        path = os.path.join(self.space.out, names[0])
        if not stat.S_ISREG(os.lstat(path).st_mode):
            raise SourceRefused('document-unreadable')
        return path


def _stop(guard):
    """Closes a guard's or warden's stdin and waits for it, which for a guard waits for the tool's whole group."""
    try:
        guard.stdin.close()
    except (BrokenPipeError, OSError, ValueError):
        pass
    try:
        guard.wait(timeout=_STOP_SECONDS)
    except subprocess.TimeoutExpired:   # not expected: the guard does nothing else
        guard.kill()
        guard.wait()


def _text_of(path, room=TEXT_MAX):
    """(text, cut) of a file a tool wrote: never through a link, at most `room` bytes kept."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise SourceRefused('document-unreadable')
        data = stream.read(room + 1)
    cut = len(data) > room
    return _CONTROLS.sub(' ', data[:room].decode('utf-8', 'ignore').lstrip('﻿')), cut


@dataclass
class Made:
    """What came of a file. `pdf` is a path in the workspace; `sheets` is [(name, csv)]."""
    pdf: str | None = None
    text: str | None = None
    sheets: tuple = ()
    cut: bool = False
    pages_only: bool = False       # slides whose text could not be taken: the PDF still opens
    notes: list | None = None


_PANDOC_GIVEN = {'.docx': 'docx', '.odt': 'odt', '.rtf': 'rtf', '.epub': 'epub', '.pptx': 'pptx'}
_SLIDES_TO_PPTX = 'pptx:Impress MS PowerPoint 2007 XML'
_TEXT = 'txt:Text (encoded):UTF8'
_DOCX = 'docx:MS Word 2007 XML'
_CSV = 'csv:Text - txt - csv (StarCalc):44,34,76,1,,0,false,true,false,false,false,-1'


def missing_for(fmt, suffix, tools):
    """(tools that must be there and are not, tools that would give more). Names only."""
    office, pandoc = bool(tools.soffice), bool(tools.pandoc)
    if fmt == 'slides':
        if office:
            return (), () if pandoc else ('pandoc',)
        return ((), ('LibreOffice',)) if pandoc and suffix == '.pptx' else (('LibreOffice',), ())
    if fmt == 'sheet':
        return () if office else ('LibreOffice',), ()
    if suffix == '.epub' or fmt == 'epub':
        return () if pandoc else ('pandoc',), ()
    if suffix in _PANDOC_GIVEN:
        return (() if pandoc or office else ('pandoc',)), ()
    return () if office else ('LibreOffice',), () if pandoc else ('pandoc',)


def make(space, fmt, suffix, tools, *, deadline=DEADLINE, cancelled=lambda: False):
    """The readable forms of `space.input`. Raises SourceRefused."""
    run = _Run(space, tools, deadline, cancelled)
    if fmt == 'slides':
        return _slides(run, suffix)
    if fmt == 'sheet':
        return _sheet(run)
    return _words(run, suffix)


def _slides(run, suffix):
    made = Made()
    tools = run.tools
    if tools.soffice:
        run.office('pdf:impress_pdf_Export')
        made.pdf = run.only_output('.pdf')
        size = os.lstat(made.pdf).st_size
        with open(made.pdf, 'rb') as stream:
            if size > PDF_MAX or b'%PDF-' not in stream.read(1024):
                raise SourceRefused('document-unreadable')
        kept = os.path.join(run.space.temp, 'slides.pdf')
        os.rename(made.pdf, kept)
        made.pdf = kept
    try:
        if tools.pandoc:
            source = run.space.input
            if suffix != '.pptx':
                run.office(_SLIDES_TO_PPTX)
                source = run.only_output('.pptx')
            made.text, made.cut = run.pandoc(source, 'pptx')
        else:
            run.office('html:impress_html_Export')
            html, made.cut = _text_of(run.only_output('.html'))
            made.text = words_of(html)
    except SourceRefused as error:
        if made.pdf is None or error.reason != 'document-unreadable':
            raise
        made.pages_only = True    # the slides are the point; their text is a bonus
    if made.pdf is not None and suffix == '.pptx':
        made.notes = _speaker_notes(run, made.pdf)
    return made


def _speaker_notes(run, pdf):
    from .pdf_pages import LockedPdf, TooManyPages, prepared_page_count
    from .pptx_notes import read_notes

    def deadline_reached():
        if run.cancelled():
            raise SourceRefused('cancelled')
        return time.monotonic() >= run.end

    if deadline_reached():
        return None
    try:
        pages = prepared_page_count(run, pdf)
    except SourceRefused as error:
        if error.reason == 'cancelled':
            raise
        _log.warning('PPTX speaker notes omitted: PDF page count unavailable (%s)', error.reason)
        return None
    except (OSError, LockedPdf, TooManyPages):
        _log.warning('PPTX speaker notes omitted: PDF page count unavailable')
        return None
    return read_notes(run.space.input, pages, stopped=deadline_reached)


def _sheet(run):
    run.office(_CSV)
    # LibreOffice writes the sheets in the workbook's order and says that order nowhere else.
    names = sorted((name for name in os.listdir(run.space.out) if name.endswith('.csv')), key=lambda name: (os.lstat(os.path.join(run.space.out, name)).st_mtime_ns, name))
    if not names:
        raise SourceRefused('document-unreadable')
    sheets, room, cut = [], TEXT_MAX, len(names) > MAX_SHEETS
    for name in names[:MAX_SHEETS]:
        text, shortened = _text_of(os.path.join(run.space.out, name), room)
        room -= len(text.encode())
        cut = cut or shortened
        sheets.append((name[len('input-'):-len('.csv')] if name.startswith('input-') else name[:-len('.csv')], text))
        if room <= 0:
            cut = cut or len(sheets) < len(names)
            break
    return Made(text='\n\n'.join(f'## {name}\n\n{text}' for name, text in sheets), sheets=tuple(sheets), cut=cut)


def _words(run, suffix):
    tools = run.tools
    if tools.pandoc and suffix in _PANDOC_GIVEN:
        text, cut = run.pandoc(run.space.input, _PANDOC_GIVEN[suffix])
    elif tools.pandoc:
        run.office(_DOCX)
        text, cut = run.pandoc(run.only_output('.docx'), 'docx')
    else:
        run.office(_TEXT)
        text, cut = _text_of(run.only_output('.txt'))
    return Made(text=text, cut=cut)


_versions = {}


def tool_versions(tools):
    """(usable tools, versions by name), with a bounded look at each. A pandoc that does not answer in
    VERSION_SECONDS is treated as not there: one found on this Mac hangs on any argument, and the next
    location is tried. Never called on a request. Remembered per binary."""
    versions = {}
    if tools.soffice:
        versions['LibreOffice'] = _office_version(tools.soffice)
    pandocs = (tools.pandoc,) if tools.pandoc not in PANDOCS else tuple(path for path in PANDOCS if _runnable(path, True))
    for path in pandocs if tools.pandoc else ():
        found = _pandoc_version(path, tools.extra_reads)
        if found:
            versions['pandoc'] = found
            return Tools(tools.soffice, path, tools.extra_reads), versions
    return Tools(tools.soffice, None, tools.extra_reads), versions


def _office_version(soffice):
    plist = os.path.join(os.path.dirname(os.path.dirname(soffice)), 'Info.plist')
    try:
        with open(plist, 'rb') as stream:
            return str(plistlib.load(stream).get('CFBundleShortVersionString') or 'unknown version')
    except (OSError, plistlib.InvalidFileException, ValueError):
        return 'unknown version'


def _pandoc_version(path, extra_reads):
    info = os.stat(path)
    key = (path, info.st_mtime_ns, info.st_size)
    if key in _versions:
        return _versions[key]
    with workspace('.txt') as space:
        run = _Run(space, Tools(), VERSION_SECONDS, lambda: False)
        try:
            run.tool(_pandoc_profile(space.folder, path, extra_reads), [path, '--version'])
            line = _text_of(os.path.join(space.temp, 'stdout'), 4096)[0].split()
            found = line[1] if len(line) > 1 and line[0] == 'pandoc' else None
        except (SourceRefused, OSError):
            found = None
    _versions[key] = found
    return found


class _Turn:
    def __init__(self, fd):
        self.fd = fd

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        os.close(self.fd)


def libreoffice_turn(lock_path, cancelled=lambda: False, wait=TURN_WAIT):
    """Holds the one LibreOffice place, shared by the engine and job workers, until the context ends. The
    lock ends with its process. Raises SourceRefused('busy') or ('cancelled') rather than wait for ever."""
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    end = time.monotonic() + wait
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return _Turn(fd)
            except BlockingIOError:
                if cancelled():
                    raise SourceRefused('cancelled') from None
                if time.monotonic() >= end:
                    raise SourceRefused('busy') from None
                time.sleep(0.1)
    except BaseException:
        os.close(fd)
        raise

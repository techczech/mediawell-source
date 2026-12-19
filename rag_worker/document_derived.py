"""What LibreOffice and pandoc make of a file, where it is kept, and the work of making it.

`document_tools` runs the tools; this module decides what they run on and keeps the result. Nothing
here takes a path from a caller.

A conversion is a small folder, named by the original's fingerprint and the tools that were there
(`<fingerprint>-<tools>`), so opening the same file again is immediate and a file made without a tool is
made again once that tool is there. It holds `manifest.json` (tools, versions, date), `text.md` (what a
reader and a task read; a spreadsheet's sheets one after the other), `sheet-001.csv` and so on, and
`slides.pdf` and optionally `notes.json` for PPTX. The bytes are keyed on their content, so a folder says nothing about which file they came
from: two copies of a file share one. A shelf is read as untrusted: only fixed names are ever opened, sheet
files are numbered from the manifest's position and never named by it, and a manifest that does not fit
its schema is no manifest. Those folders sit on a `Shelf`:

- For a folder of a vault, under the record: `<record folder>/_multiwell/derived/` (RecordStore.derived_folder).
  This is a cache: it holds no entry and no one's knowledge.
- For a plain folder, or a vault whose record is away: a private cache in the app's data (`conversions/`,
  mode 0700). Nothing is ever beside the original. This cache is not cleaned up: see ticket 20's follow-up
  on proving ownership before deleting. Each entry is bounded by document_tools' limits.

A shelf's folder appears whole: it is built under a temporary name and renamed.

Opening a file writes no record entry, for any format. `keep_in_record` puts text into the item's
record as a machine entry, `converted-text` or `converted-sheet-<n>`, with this item's path as its source,
the tools and versions as its model, and its fingerprint as the input digest; earlier versions are kept
by the record's own rules, and a record whose fingerprint is not this file's is left alone. It runs only
from a task's item (`item_text` with `keep`).

`Conversions` is the engine's side. A request only asks: `prepare` answers at once with `preparing`,
`ready`, `needs-tool` or `failed`, and one worker thread does the work, one file at a time, without the
control lock. A released folder's work ends: `stop` says whether it has, and a stop that has not landed
stays unresolved, so the release is not reported and main's own handling of a failed revocation
applies. The source is read once to fingerprint it, again to copy it into the private folder
(proving the copy is those bytes), and not after that.

`item_text` is the job worker's side, on a record store. It keeps what it makes only when told to:
a sample writes nothing.
"""
import base64
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import errno
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import threading

from .browse_documents import CONVERT_FORMATS, DERIVE_FORMATS, HEAD_BYTES, document_format
from .browse_locations import BrowseError, REFUSALS, refusal
from .document_tools import INPUT_MAX, MAX_SHEETS, PDF_MAX, TEXT_MAX, check_source, digest_file, find_tools, libreoffice_turn, make, missing_for, tool_versions, workspace
from .pptx_notes import NOTES_FILE_MAX, read_notes, valid_notes
from .source_handles import SourceRefused
from .storage import DATA
from .vault_record import ConflictError, RecordError, RecordStore, TooLarge, _fsync

READ_MAX = 1024 * 1024
MAX_KNOWN = 4096
MAX_WAITING = 64
_STOP_WAIT = 15.0
_MANIFEST_MAX = 256 * 1024
_NAME_MAX = 1024
_FILE_OPEN = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
_KEY = re.compile(r'[0-9a-f]{64}-[a-z+]{1,32}')
_FILES = re.compile(r'manifest\.json|text\.md|slides\.pdf|notes\.json|sheet-[0-9]{3}\.csv')
_MANIFEST_KEYS = {'schema_version', 'fingerprint', 'format', 'tools', 'made_at', 'pdf', 'text', 'truncated', 'sheets'}
_DIR_OPEN = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_TEXT_READ_MAX = 2 * TEXT_MAX    # the kept text and each sheet's heading
FIELD_TEXT = 'converted-text'
CONVERSION = 'conversion-1'
_TEXT_NAME, _PDF_NAME, _NOTES_NAME = 'text.md', 'slides.pdf', 'notes.json'
OUTPUT_FILES = {'pdf': _PDF_NAME, 'text': _TEXT_NAME, 'notes': _NOTES_NAME}
_OUTPUT_MIME = {'pdf': 'application/pdf', 'text': 'text/plain', 'notes': 'application/json'}
NO_SANDBOX = 'MultiWell cannot run this conversion safely on this computer, so it did not run it.'
UNLOCKS = {'LibreOffice': 'presentations as slides, spreadsheets and old word-processor files', 'pandoc': 'clean Markdown text, and EPUB books'}


class MissingTool(Exception):
    """This file needs a tool that is not on this Mac. The text says which and what it would unlock."""

    def __init__(self, names):
        super().__init__(needs_text(names))
        self.names = tuple(names)


def needs_text(names):
    return ' '.join(f'{name} is not installed. With it, MultiWell can read {UNLOCKS[name]}.' for name in names)


def _now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _write_new(dir_fd, name, data=None, source=None):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=dir_fd)
    with os.fdopen(fd, 'wb') as stream:
        if source is not None:
            with open(source, 'rb') as origin:
                shutil.copyfileobj(origin, stream, 1024 * 1024)
        else:
            stream.write(data)
        stream.flush()
        _fsync(stream.fileno())


def valid_manifest(found, fingerprint):
    """Whether what a shelf holds is what this module writes, for these bytes. A shelf can be written by anything
    that can write the record folder, so nothing in it is taken on trust."""
    if not isinstance(found, dict) or found.get('fingerprint') != fingerprint:
        return False
    version = found.get('schema_version')
    if type(version) is not int or version not in (1, 2):
        return False
    keys = _MANIFEST_KEYS | ({'notes'} if version == 2 else set())
    if set(found) != keys or (version == 2 and not isinstance(found['notes'], bool)):
        return False
    tools, sheets = found['tools'], found['sheets']
    return (isinstance(found['format'], str) and found['format'] in DERIVE_FORMATS | CONVERT_FORMATS
            and (not found.get('notes') or (found['format'] == 'slides' and found['pdf'] is True))
            and isinstance(found['made_at'], str) and len(found['made_at']) <= 32
            and all(isinstance(found[name], bool) for name in ('pdf', 'text', 'truncated'))
            and isinstance(tools, dict) and len(tools) <= 2 and all(isinstance(name, str) and isinstance(version, str) and len(name) <= 32 and len(version) <= 64 for name, version in tools.items())
            and isinstance(sheets, list) and len(sheets) <= MAX_SHEETS
            and all(isinstance(sheet, dict) and set(sheet) == {'name'} and isinstance(sheet['name'], str) and len(sheet['name']) <= _NAME_MAX for sheet in sheets))


def _unique_object(pairs):
    found = dict(pairs)
    if len(found) != len(pairs):
        raise ValueError('duplicate JSON keys')
    return found


class Shelf:
    """A folder of finished conversions, reached only through its descriptor, which this owns."""

    def __init__(self, fd):
        self.fd = fd

    def close(self):
        os.close(self.fd)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def _open_entry(self, key):
        if not isinstance(key, str) or not (_KEY.fullmatch(key) or key.startswith(('.making-', '.rejected-'))) or '/' in key:
            raise OSError(errno.EINVAL, 'not a conversion')
        return os.open(key, _DIR_OPEN, dir_fd=self.fd)

    def _open_file(self, key, name, *, entry=None):
        """A file of a conversion, by a fixed name: an absolute or `..` name would leave the descriptor's folder."""
        if not isinstance(name, str) or not _FILES.fullmatch(name):
            raise OSError(errno.EINVAL, 'not a file of a conversion')
        folder = self._open_entry(key) if entry is None else entry
        try:
            fd = os.open(name, _FILE_OPEN, dir_fd=folder)
        finally:
            if entry is None:
                os.close(folder)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise OSError(errno.EINVAL, 'not a file')
        return fd

    def manifest(self, key, fingerprint, *, entry=None):
        """A finished conversion's manifest, or None. One that does not fit its schema is not one."""
        try:
            with os.fdopen(self._open_file(key, 'manifest.json', entry=entry), 'rb') as stream:
                data = stream.read(_MANIFEST_MAX + 1)
            found = json.loads(data, object_pairs_hook=_unique_object) if len(data) <= _MANIFEST_MAX else None
        except (OSError, ValueError, RecursionError):
            return None
        return found if valid_manifest(found, fingerprint) else None

    def read(self, key, name, offset, length, *, entry=None):
        """(bytes, size) of one file of a conversion."""
        fd = self._open_file(key, name, entry=entry)
        try:
            return os.pread(fd, length, offset), os.fstat(fd).st_size
        finally:
            os.close(fd)

    def text(self, key, name=_TEXT_NAME):
        """A text file of a conversion. One larger than this module ever writes is not one of its files."""
        data, size = self.read(key, name, 0, _TEXT_READ_MAX)
        if size > _TEXT_READ_MAX:
            raise OSError(errno.EFBIG, 'not a file of a conversion')
        return data.decode('utf-8', 'ignore')

    def notes(self, key, *, entry=None, parsed=False):
        data, size = self.read(key, _NOTES_NAME, 0, NOTES_FILE_MAX + 1, entry=entry)
        if size == len(data) and size <= NOTES_FILE_MAX:
            try:
                rows = json.loads(data, object_pairs_hook=_unique_object)
                if valid_notes(rows):
                    return rows if parsed else data
            except (ValueError, RecursionError):
                pass
        raise OSError(errno.EINVAL, 'not a notes file of a conversion')

    def publish(self, key, manifest, made, last_check=None):
        """Puts a conversion here whole. If a good one is already here, that one stands. Anything else under this
        name is moved aside, never used and never deleted."""
        temporary = f'.making-{secrets.token_hex(8)}'
        os.mkdir(temporary, 0o700, dir_fd=self.fd)
        folder = self._open_entry(temporary)
        written = []

        def add(name, **what):
            written.append(name)
            _write_new(folder, name, **what)

        def rename():
            os.rename(temporary, key, src_dir_fd=self.fd, dst_dir_fd=self.fd)   # never over a finished folder: it is not empty
        try:
            if made.text is not None:
                add(_TEXT_NAME, data=made.text.encode())
            for number, (_name, text) in enumerate(made.sheets, 1):
                add(sheet_file(number), data=text.encode())
            if made.pdf is not None:
                add(_PDF_NAME, source=made.pdf)
            if made.notes:
                add(_NOTES_NAME, data=json.dumps(made.notes, ensure_ascii=False, separators=(',', ':')).encode())
            add('manifest.json', data=json.dumps(manifest, ensure_ascii=False, indent=1).encode())
            _fsync(folder)
            if last_check is not None:
                last_check()
            try:
                rename()
            except OSError as error:
                if error.errno not in (errno.EEXIST, errno.ENOTEMPTY) or self.manifest(key, manifest['fingerprint']) is not None:
                    raise
                os.rename(key, f'.rejected-{secrets.token_hex(8)}', src_dir_fd=self.fd, dst_dir_fd=self.fd)
                rename()
            _fsync(self.fd)
        except BaseException as error:
            for name in written:
                try:
                    os.unlink(name, dir_fd=folder)
                except OSError:
                    pass
            try:
                os.rmdir(temporary, dir_fd=self.fd)
            except OSError:
                pass
            if not (isinstance(error, OSError) and error.errno in (errno.EEXIST, errno.ENOTEMPTY)):
                raise
        finally:
            os.close(folder)


def sheet_file(number):
    return f'sheet-{number:03d}.csv'


def private_cache(root):
    """The app's own cache folder, made if absent. A link, a file, or a folder anyone else can reach is refused."""
    os.makedirs(root, mode=0o700, exist_ok=True)
    fd = os.open(root, _DIR_OPEN)
    info = os.fstat(fd)
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
        os.close(fd)
        raise OSError(errno.EPERM, 'the cache folder is not private')
    return Shelf(fd)


def conversion_key(fingerprint, tools, name):
    notes = '+notes' if os.path.splitext(name)[1].lower() == '.pptx' else ''
    # Earlier Pandoc slide conversions may include notes in text.md. Keep
    # their PDFs available without reusing that text in the reader or a task.
    body = '+body' if tools.pandoc and document_format(os.path.basename(name)) == 'slides' else ''
    return f'{fingerprint}-{tools.signature}{body}{notes}'


def _manifest(fingerprint, fmt, versions, made):
    # 'notes' records only whether we publish notes.json. A missing file
    # cannot distinguish an empty deck from a failed read, even on older shelves.
    return {'schema_version': 2, 'fingerprint': fingerprint, 'format': fmt, 'tools': versions, 'made_at': _now(),
            'pdf': made.pdf is not None, 'text': made.text is not None, 'truncated': made.cut, 'notes': bool(made.notes),
            'sheets': [{'name': name} for name, _text in made.sheets]}


def tool_label(versions):
    return ', '.join(f'{name} {version}' for name, version in sorted(versions.items()))


def keep_in_record(store, identity, manifest, shelf, key, last_check=None):
    """The text of a finished conversion into the item's record, as machine entries. True if the record holds it. Its
    source is this item, not whichever copy of these bytes was converted first. Never a person's block; a record of
    other bytes stays as it is; a record that keeps moving is left for next time. Only a task's item comes here."""
    if not manifest['text']:
        return False
    entries = _entries(manifest, shelf, key)
    for _ in range(3):
        record = store.load(identity.path) or store.create(identity)
        if record.meta['fingerprint'] != identity.fingerprint:
            return False
        version = 'conversion-2' if manifest['format'] == 'slides' and 'pandoc' in manifest['tools'] else CONVERSION
        marks = dict(model=tool_label(manifest['tools']) or 'unknown tool', instruction_version=version, input_digest=identity.fingerprint)
        known = {'source': identity.path, 'tools': manifest['tools'], 'truncated': manifest['truncated']}
        changed = [record.add_machine_revision(name, text, **marks, extra={**known, **extra}) for name, text, extra in entries if text]
        if not any(changed):
            return True
        try:
            store.save(record, last_check)
            return True
        except ConflictError:
            continue
    return False


def _entries(manifest, shelf, key):
    sheets = manifest['sheets']
    if not sheets:
        return [(FIELD_TEXT, shelf.text(key), {})]
    return [(f'converted-sheet-{number}', shelf.text(key, sheet_file(number)), {'sheet': sheet['name']})
            for number, sheet in enumerate(sheets, 1)]


def item_text(store, identity, fmt, keep=False, tools=None, lock=None, deadline=None, record=True):
    """A job worker's text of an item, proven to be of the bytes fingerprinted. Stopping the worker stops the tool
    (document_tools' guard). Raises MissingTool or SourceRefused. `record` off keeps a conversion on the shelf and
    puts nothing in the record: embedding's output is vectors, not entries."""
    name = identity.path.rsplit('/', 1)[-1]
    suffix = os.path.splitext(name)[1].lower()
    tools, versions = tool_versions(tools or find_tools())
    required, _better = missing_for(fmt, suffix, tools)
    key = conversion_key(identity.fingerprint, tools, name)
    try:
        shelf = Shelf(store.derived_folder(create=keep))
    except FileNotFoundError:
        shelf = None
    try:
        manifest = shelf.manifest(key, identity.fingerprint) if shelf else None
        if manifest is None and shelf and not keep and key.endswith('+notes'):
            # Older samples may have only a pre-notes conversion. Reuse its
            # words only when they contain no Pandoc speaker-note blocks.
            legacy = key.removesuffix('+notes').removesuffix('+body')
            previous = shelf.manifest(legacy, identity.fingerprint)
            if previous and previous['text']:
                text = shelf.text(legacy)
                if '<div class="notes">' not in text:
                    return text
        if manifest is None:
            if required:
                raise MissingTool(required)
            manifest, text = _convert_item(store, identity, fmt, suffix, tools, versions, shelf if keep else None, key, lock, deadline)
            if not keep:
                if not (text or '').strip():
                    raise SourceRefused('document-unreadable')
                return text
        if keep and record:
            try:
                keep_in_record(store, identity, manifest, shelf, key)
            except (OSError, RecordError):
                pass    # the words are good; only keeping them failed, and the next run tries again
        if not manifest['text']:
            raise SourceRefused('document-unreadable')
        return shelf.text(key)
    finally:
        if shelf is not None:
            shelf.close()


def slides_pdf(store, identity, target_fd, tools=None):
    """The PDF a finished conversion holds for these slides, copied into an open file. False if there is none
    on the shelf. Read as untrusted, as all of a shelf is: only ever parsed in the sandbox (pdf_pages)."""
    return _copy_slides_pdf(store, identity, target_fd, tools) is not None


@dataclass
class _KeptSlides:
    tools: dict
    legacy: bool
    notes: list | None  # None requires recovery, [] needs no further check
    unconfirmed_absence: bool

    def search_notes(self, store, identity, pages):
        if self.notes == []:
            return []
        stamp = store.file_key(identity.path)
        if self.notes is not None and sum(row['page'] is not None for row in self.notes) == pages:
            if store.identify(identity.path).fingerprint != identity.fingerprint:
                raise SourceRefused('changed')
            notes = self.notes
        else:
            # Recover without writing through an untrusted cache entry or
            # requiring the converter that made the PDF.
            with workspace('.pptx') as space:
                _copy_original(store, identity, space)
                notes = read_notes(space.input, pages)
        if store.file_key(identity.path) != stamp:
            raise SourceRefused('changed')
        return notes


def indexed_slides_pdf(store, identity, target_fd, tools=None):
    """Copy the PDF and return its conversion's note information, or None if there is no PDF."""
    return _copy_slides_pdf(store, identity, target_fd, tools, with_notes=True)


def _copy_slides_pdf(store, identity, target_fd, tools, *, with_notes=False):
    tools, _versions = tool_versions(tools or find_tools())
    key = conversion_key(identity.fingerprint, tools, identity.path)
    try:
        shelf = Shelf(store.derived_folder())
    except FileNotFoundError:
        return None
    with shelf:
        return _copy_kept_pdf(shelf, key, identity.fingerprint, target_fd, with_notes=with_notes)


def _copy_kept_pdf(shelf, key, fingerprint, target_fd, *, with_notes, allow_legacy=True):
    """Use one entry for both PDF and notes. A text-only entry must not hide a kept PDF."""
    earlier = key.replace('+body', '')
    keys = [key, earlier]
    if key.endswith('+notes'):
        if not key.startswith(f'{fingerprint}-libreoffice'):
            # This Mac lacks LibreOffice, but the vault may have travelled with its slides.
            keys.extend(f'{fingerprint}-{suffix}+notes' for suffix in
                        ('libreoffice+pandoc+body', 'libreoffice+pandoc', 'libreoffice', 'pandoc+body', 'pandoc'))
        if allow_legacy:
            keys += [k.removesuffix('+notes') for k in keys if '+body' not in k]
    for candidate in dict.fromkeys(keys):
        try:
            entry = shelf._open_entry(candidate)
        except OSError:
            continue
        try:
            manifest = shelf.manifest(candidate, fingerprint, entry=entry)
            if manifest is None or manifest['format'] != 'slides' or not manifest['pdf']:
                continue
            notes = []
            legacy = not candidate.endswith('+notes')
            unconfirmed_absence = False
            if with_notes and not legacy and manifest.get('notes'):
                try:
                    notes = shelf.notes(candidate, entry=entry, parsed=True)
                except OSError:
                    notes = None
            elif with_notes and not legacy:
                # LibreOffice may have failed to read the notes, or a Pandoc
                # refresh may have carried the PDF without its damaged sidecar.
                unconfirmed_absence = True
                notes = None
            with os.fdopen(shelf._open_file(candidate, _PDF_NAME, entry=entry), 'rb') as pdf:
                size = os.fstat(pdf.fileno()).st_size
                if size > PDF_MAX:
                    raise SourceRefused('too-large')
                if not size:
                    continue
                remaining = size
                while remaining:
                    data = pdf.read(min(remaining, 1024 * 1024))
                    if not data:
                        raise SourceRefused('document-unreadable')
                    os.write(target_fd, data)
                    remaining -= len(data)
            return _KeptSlides(manifest['tools'], legacy, notes, unconfirmed_absence)
        finally:
            os.close(entry)
    return None


def _keep_slides(shelf, space, key, fingerprint, made, versions):
    """Carry forward a checked pair when Pandoc alone refreshed the text.
    Never promote a pre-notes PDF to a completed notes conversion."""
    if made.pdf is None and key.endswith('+body+notes'):
        path = os.path.join(space.folder, 'kept.pdf')
        try:
            with open(path, 'xb') as target:
                found = _copy_kept_pdf(shelf, key, fingerprint, target.fileno(), with_notes=True, allow_legacy=False)
        except (OSError, SourceRefused):
            return versions  # a broken cached PDF cannot invalidate freshly converted text
        if found is not None:
            made.pdf, made.notes = path, found.notes
            if 'LibreOffice' in found.tools:
                return versions | {'LibreOffice': found.tools['LibreOffice']}
    return versions


def _copy_original(store, identity, space):
    descriptor = os.open(space.input, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        copied = store.copy_original(identity.path, descriptor, INPUT_MAX)
    except TooLarge:
        raise SourceRefused('too-large') from None
    finally:
        os.close(descriptor)
    if copied != identity.fingerprint:
        raise SourceRefused('changed')


def _convert_item(store, identity, fmt, suffix, tools, versions, shelf, key, lock, deadline):
    with workspace(suffix) as space:
        _copy_original(store, identity, space)
        with open(space.input, 'rb') as stream:
            check_source(stream.read(HEAD_BYTES), suffix)
        made = _made(space, fmt, suffix, tools, identity.fingerprint, lock, deadline=deadline)
        if shelf is not None:
            versions = _keep_slides(shelf, space, key, identity.fingerprint, made, versions)
        manifest = _manifest(identity.fingerprint, fmt, versions, made)
        if shelf is not None:
            shelf.publish(key, manifest, made)
        return manifest, made.text


def _made(space, fmt, suffix, tools, fingerprint, lock, cancelled=lambda: False, deadline=None):
    """One conversion, holding LibreOffice's one place for as long as it uses it, with the input confirmed afterwards."""
    timing = {} if deadline is None else {'deadline': deadline}

    def run():
        return make(space, fmt, suffix, tools, cancelled=cancelled, **timing)
    if tools.soffice:
        with libreoffice_turn(lock or lock_in(DATA / 'conversions'), cancelled):
            made = run()
    else:
        made = run()
    if digest_file(space.input) != fingerprint:
        raise SourceRefused('changed')      # a tool wrote to it: what came out is not of these bytes
    return made


def lock_in(root):
    """The lock file for LibreOffice's one place, in the private cache folder."""
    private_cache(root).close()
    return str(os.path.join(root, '.libreoffice'))


@dataclass
class _Job:
    key: str
    location_id: str
    item_id: str
    revision: str
    cancel: threading.Event = field(default_factory=threading.Event)
    done: threading.Event = field(default_factory=threading.Event)


class Conversions:
    def __init__(self, registry, cache_root=None, *, tools=find_tools, lock=None, deadline=None):
        self.registry = registry
        self._cache_root = cache_root if cache_root is not None else DATA / 'conversions'
        self._tools, self._lock_path, self._deadline = tools, lock, deadline
        self._lock = threading.Lock()
        self._known = OrderedDict()
        self._waiting = deque()
        self._running = None
        self._thread = None
        self._closed = False

    # -- what a request may do: nothing that takes long ------------------------------------------
    def _item(self, location_id, item_id, revision):
        location, item = self.registry.resolve(location_id, item_id, revision)
        fmt = document_format(item.name) if item.kind == 'document' else None
        if fmt not in DERIVE_FORMATS:
            raise BrowseError(415, 'This file kind is not supported for this view.')
        return location, item, fmt

    def prepare(self, location_id, item_id, revision):
        """Where this file's readable form stands, starting the work if nothing has. Never waits for it."""
        location, item, fmt = self._item(location_id, item_id, revision)
        ref = {'locationId': location.id, 'itemId': item.id, 'revision': item.revision, 'format': fmt}
        key = self.registry.cache_key(item, 'derived')
        with self._lock:
            known = self._known.get(key)
            if known is None:
                if self._closed:
                    raise BrowseError(503, 'MultiWell is closing.')
                if len(self._waiting) >= MAX_WAITING:
                    raise refusal('busy')
                known = self._remember(key, {'state': 'preparing'})
                self._waiting.append(_Job(key, location.id, item.id, revision))
                self._ensure_worker()
            else:
                self._known.move_to_end(key)
        return {**ref, **{name: value for name, value in known.items() if not name.startswith('_')}}

    def read(self, location_id, item_id, revision, output, offset, length):
        """One byte range of a finished PDF or text, in the shape of the checked read. The source itself must
        still be what was listed."""
        location, item, _fmt = self._item(location_id, item_id, revision)
        if output not in OUTPUT_FILES or length < 1 or length > READ_MAX or offset < 0:
            raise BrowseError(422, 'Ask for a byte range within the file.')
        with self.registry.open_source(location_id, item_id, revision):
            pass
        with self._lock:
            known = self._known.get(self.registry.cache_key(item, 'derived'))
        if known is None or known['state'] != 'ready' or not known.get(output + 'Bytes'):
            raise BrowseError(409, 'This document is not ready yet.')
        try:
            with self._shelf(location) as shelf:
                if output == 'notes':
                    key = known['_key']
                    manifest = shelf.manifest(key, key.split('-', 1)[0])
                    if not manifest or not manifest.get('notes'):
                        raise OSError(errno.EINVAL, 'no notes for this conversion')
                    notes = shelf.notes(key)
                    data, size = notes[offset:offset + length], len(notes)
                else:
                    data, size = shelf.read(known['_key'], OUTPUT_FILES[output], offset, length)
        except (OSError, RecordError):
            raise refusal('unavailable') from None
        self.registry.ensure_granted(location_id)
        return {'locationId': location.id, 'itemId': item.id, 'revision': item.revision, 'output': output,
                'mime': _OUTPUT_MIME[output], 'offset': offset, 'length': len(data), 'sizeBytes': size,
                'eof': offset + len(data) >= size, 'data': _b64(data)}

    def stop(self, location_id):
        """Ends everything for this folder. True once nothing more of it can be written; False if its work has not
        ended yet, and then it is still `stopping`: nobody may report the folder released."""
        with self._lock:
            for job in [job for job in self._waiting if job.location_id == location_id]:
                self._waiting.remove(job)
                self._known.pop(job.key, None)
            running = self._running if self._running is not None and self._running.location_id == location_id else None
            if running is not None:
                running.cancel.set()
        return running is None or running.done.wait(_STOP_WAIT)

    def stopping(self, location_id):
        """Whether work for this folder is still running: a stop that has not landed."""
        with self._lock:
            return self._running is not None and self._running.location_id == location_id

    def close(self):
        with self._lock:
            self._closed = True
            self._waiting.clear()
            running = self._running
            if running is not None:
                running.cancel.set()
        if running is not None:
            running.done.wait(_STOP_WAIT)

    # -- the worker -----------------------------------------------------------------------------
    def _remember(self, key, state):
        """Called with the lock held. The oldest answers go first; a file asked again is simply looked up again."""
        self._known[key] = state
        self._known.move_to_end(key)
        while len(self._known) > MAX_KNOWN:
            oldest = next(iter(self._known))
            if self._known[oldest]['state'] == 'preparing':
                self._known.move_to_end(oldest)
                break
            del self._known[oldest]
        return state

    def _ensure_worker(self):
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._work, name='multiwell-conversions', daemon=True)
            self._thread.start()

    def _work(self):
        while True:
            with self._lock:
                if not self._waiting:
                    self._thread = None
                    return
                job = self._running = self._waiting.popleft()
            try:
                answer = self._answer(job)
            except BrowseError as error:
                answer = {'state': 'failed', 'message': error.detail}
            except Exception:  # noqa: BLE001 - one file must never stop the rest
                answer = {'state': 'failed', 'message': REFUSALS['document-unreadable'][1]}
            with self._lock:
                self._running = None
                if answer is None:
                    self._known.pop(job.key, None)
                else:
                    self._remember(job.key, answer)
            job.done.set()

    def _shelf(self, location):
        return _ShelfFor(self, location)

    def _answer(self, job):
        """What became of this job; None if it was stopped or may simply be asked again."""
        location, item, fmt = self._item(job.location_id, job.item_id, job.revision)

        def cancelled():
            return job.cancel.is_set() or location.revoked
        suffix = os.path.splitext(item.name)[1].lower()
        try:
            return self._convert(job, location, item, fmt, suffix, cancelled)
        except SourceRefused as error:
            if error.reason in ('cancelled', 'busy'):
                return None
            if error.reason == 'no-sandbox':
                return {'state': 'failed', 'message': NO_SANDBOX}
            return {'state': 'failed', 'message': refusal(error.reason).detail}

    def _convert(self, job, location, item, fmt, suffix, cancelled):
        tools, versions = tool_versions(self._tools() if callable(self._tools) else self._tools)
        with self.registry.open_source(job.location_id, job.item_id, job.revision) as handle:
            if handle.size > INPUT_MAX:
                raise SourceRefused('too-large')
            check_source(handle.read(0, HEAD_BYTES), suffix)
            fingerprint = handle.sha256(cancelled)
            handle.ensure_unchanged()
        key = conversion_key(fingerprint, tools, item.name)
        required, better = missing_for(fmt, suffix, tools)
        with self._shelf(location) as shelf:
            manifest = shelf.manifest(key, fingerprint)
            if manifest is None:
                if required:
                    return {'state': 'needs-tool', 'missing': list(required), 'message': needs_text(required)}
                with workspace(suffix) as space:
                    with self.registry.open_source(job.location_id, job.item_id, job.revision) as handle:
                        if _copy(handle, space.input, cancelled) != fingerprint:
                            raise SourceRefused('changed')
                        handle.ensure_unchanged()
                    made = _made(space, fmt, suffix, tools, fingerprint, self._lock_path or lock_in(self._cache_root), cancelled, self._deadline)
                    versions = _keep_slides(shelf, space, key, fingerprint, made, versions)
                    manifest = _manifest(fingerprint, fmt, versions, made)
                    shelf.publish(key, manifest, made, lambda: self._still_wanted(job, location))
                    manifest = shelf.manifest(key, fingerprint) or manifest
            sizes = {output: _size_of(shelf, key, name) for output, name in OUTPUT_FILES.items()
                     if output != 'notes' or manifest.get('notes')}
        return {'state': 'ready', '_key': key, 'pdfBytes': sizes['pdf'], 'textBytes': sizes['text'],
                'notesBytes': sizes.get('notes', 0), 'tools': manifest['tools'], 'truncated': manifest['truncated'],
                'missing': list(better), 'message': needs_text(better) if better else None,
                'sheets': [sheet['name'] for sheet in manifest['sheets']]}

    def _still_wanted(self, job, location):
        if job.cancel.is_set() or location.revoked:
            raise SourceRefused('cancelled')


def _size_of(shelf, key, name):
    try:
        return shelf.read(key, name, 0, 1)[1]
    except OSError:
        return 0


def _copy(handle, target, cancelled):
    """The checked bytes into the private folder; returns the digest of what arrived."""
    digest = hashlib.sha256()
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        offset = 0
        while True:
            if cancelled():
                raise SourceRefused('cancelled')
            part = handle.read(offset, 1024 * 1024)
            if not part:
                return digest.hexdigest()
            digest.update(part)
            stream.write(part)
            offset += len(part)


def _b64(data):
    return base64.b64encode(data).decode('ascii')


class _ShelfFor:
    """The shelf for a location: under the record when its vault's record folder is there and is still the one
    main named, otherwise the private cache."""

    def __init__(self, owner, location):
        self.owner, self.location = owner, location
        self.shelf = None

    def __enter__(self):
        vault = self.owner.registry.vault_record_of(self.location)
        store = None if vault is None else _open_store(vault[2], vault[1], self.location)
        try:
            self.shelf = private_cache(self.owner._cache_root) if store is None else Shelf(store.derived_folder(create=True))
        finally:
            if store is not None:
                store.close()
        return self.shelf

    def __exit__(self, *exc):
        self.shelf.close()


def _open_store(record, folder, location):
    try:
        store = RecordStore.for_vault(record['path'], {folder: '/' + '/'.join(location.root.parts)})
    except (OSError, RecordError):
        return None
    try:
        device, inode = store.identity_of()
        if (str(device), str(inode)) == (str(record['device']), str(record['inode'])):
            return store
    except (OSError, RecordError):
        pass
    store.close()
    return None

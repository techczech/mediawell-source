"""The record: one Markdown file per item (YAML front matter, then the person's body).

Used by the task runner (`rag_worker/task_runner.py`) and the vault index.

Format (schema_version 1), identical in both placements::

    ---
    schema_version: 1
    fingerprint: <sha256 hex of the original's bytes>
    path: <path relative to the vault, e.g. interviews/a.mp3; in a store made with `for_vault`
          the first segment is the vault folder's id, so two folders can share a name>
    kind: text|pdf|document|image|audio|video
    work_id: <optional; several files may share one>
    person:            # the person's own tags and notes (never written by machine verbs)
      tags: [...]
      notes: "..."
    machine:           # model-made entries, accepted
      entries:
        <field>:
          active: {id, text, model, provider?, instruction_version, input_digest, generated_at}
                  # the `tags` field also has `tags: [...]`, its text as a list, for finding items by tag
          earlier: [ ...kept earlier revisions... ]
    proposals: [ {id, field, text, task?, ..., state: pending|edited|rejected} ]
    ---
    <the person's free text, exactly as written>

Placements: mirrored under a record folder (``<record_root>/<rel>.md``) or beside the original
(``<original>.md``). The file is the same; moving it is a move, not a conversion.

Safety: the store opens its root folders once and keeps those descriptors; every access walks the
path component by component with O_NOFOLLOW from them, so a symlink anywhere below the root is
refused, and replacing an ancestor of the root afterwards cannot redirect a write. `save` derives
the destination from the store's own bookkeeping and validates every component (reserved folder,
supported kind, vault-file name) at the write boundary; a record not made by this store is refused.
Originals are only ever opened read-only, and only for supported item kinds (never any name with a
``.sql`` component). Unknown YAML keys and the body survive a rewrite; YAML comments do not
(safe_load drops them). Records with YAML anchors or aliases, or with a key named twice in any one mapping (a loader
would keep the last and drop the rest without a word), are refused as corrupt.
Writes are temp file + fsync + atomic replace + directory fsync (and fsync of the parent of every
directory created), under an advisory lock on the directory, and refused when the file on disk
changed since it was read.

Files too heavy or too binary for a record (the PDF of a presentation, a conversion's CSVs) sit in
`<record_root>/_multiwell/derived/`, opened with `derived_folder`, and are named by the original's
fingerprint in document_derived.py. A rebuild does not read them, and they can always be made again.

Nothing is deleted at save time. The replace is an exclusive swap (renamex_np/renameatx_np
RENAME_SWAP; RENAME_EXCL for a new file). Just before it the file is re-read and compared; after it the
swapped-out bytes are compared with what was read. If they differ they are swapped back and a ConflictError
raised. There is no plain rename fallback: where the exclusive primitive is missing or the filesystem refuses
it, the save is refused with UnsafeDisk and nothing changes. Before the swap the temporary file is ours alone
and is unlinked on failure. After the swap this module never unlinks anything: on a successful save the old
version is renamed (exclusively) to `.mw-previous-<record name>-<utc>-<random>.md` beside the record and it
and the directory are fsynced; if that rename fails the save still succeeds, the old version stays at its
temporary `.mw-*.tmp` name and a PreviousVersionNotKept warning is issued. After a failed save, bytes this
module did not write are renamed to a kept `.mw-conflict-<utc>-<random>.md` named in the ConflictError (file
and directory are fsynced; if that sync fails the ConflictError says the file may not be on disk yet), and a file holding this save's own bytes is kept under the previous-version name.
An editor holding the old file open and writing through that descriptor after the swap writes to the kept
previous version, where it is recoverable.
Nothing in this module deletes a record or a kept version after the first swap. Kept `.mw-previous-*` and
`.mw-conflict-*` files accumulate until a later clean-up exists.
Dot-files are not indexed by a rebuild.
"""
from __future__ import annotations

from collections import Counter
import errno
import fcntl
import hashlib
import os
import re
import secrets
import stat
import sys
import unicodedata
import warnings
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from itertools import takewhile
from pathlib import Path
from typing import Callable, Iterator, NamedTuple

from .recognition import READ_TEXT, is_reading_field, reading_index_entry

import yaml  # PyYAML, declared in pyproject.toml; safe_load only, and anchors/aliases are refused

from .browse_documents import DERIVE_SUFFIXES, document_format

SCHEMA_VERSION = 1
VAULT_DIR = '_multiwell'           # vault-level files live in <root>/_multiwell/
VAULT_FILES = ('selections', 'works', 'tasks')
MAX_RECORD_BYTES = 8 * 1024 * 1024
MAX_TAG_CHARS = 200                # the longest tag a scope can name
MAX_MODEL_TAGS = 100               # on one entry
_CHUNK = 1024 * 1024

KIND_EXTENSIONS = {
    'text': {'.txt', '.md', '.markdown', '.vtt', '.srt'},
    'pdf': {'.pdf'},
    'document': {'.doc', '.docx', '.rtf', '.odt', *DERIVE_SUFFIXES},   # and every name the reader takes for HTML (kind_for)
    'image': {'.jpg', '.jpeg', '.png', '.gif', '.tif', '.tiff', '.webp', '.heic', '.heif'},   # HEIC/HEIF become JPEGs at processing time, or are refused (task_models)
    'audio': {'.mp3', '.wav', '.m4a', '.flac', '.aac', '.ogg', '.aiff'},
    'video': {'.mp4', '.mov', '.m4v', '.mkv', '.avi', '.webm'},
}
_EXT_TO_KIND = {ext: kind for kind, exts in KIND_EXTENSIONS.items() for ext in exts}
_HEX64 = re.compile(r'^[0-9a-f]{64}$')
_FIELD = re.compile(r'^[a-z][a-z0-9_-]{0,63}$')


class RecordError(Exception):
    """Base class."""


class ContainmentError(RecordError):
    """A path would leave the root, cross a symlink, or overwrite an original."""


class UnsupportedKind(RecordError):
    """Not a supported item kind (this includes every .sql file); nothing was read."""


class CorruptRecord(RecordError):
    """The record cannot be parsed or fails validation; the file is left untouched."""


class FutureSchema(RecordError):
    """The record has a newer schema version: readable by name only, never written."""


class RecordChangedWhileReading(RecordError):
    pass


class ConflictError(RecordError):
    """The file on disk changed since it was read; reload and retry."""


class UnsafeDisk(RecordError):
    """This disk cannot do an exclusive swap/rename, so it cannot safely hold a record; nothing changed."""


class ProposalError(RecordError):
    pass


class RecordFull(RecordError):
    """The updated record exceeds the write size limit."""


class TooLarge(RecordError):
    """An original is larger than the caller will read; nothing was returned."""


def kind_for(name: str) -> str | None:
    """Item kind from a file name, or None. Any name with a `.sql` component (any case) is None,
    as is anything unlisted."""
    segments = name.lower().split('.')
    if 'sql' in segments[1:]:
        return None
    kind = _EXT_TO_KIND.get(os.path.splitext(name)[1].lower())
    return 'document' if kind is None and document_format(name) == 'html' else kind


def is_sidecar(name: str) -> bool:
    """Whether a kept folder reserves this leaf name for a record."""
    return name.lower().endswith('.md') and kind_for(name[:-3]) is not None


def person_tag_identity(tag: str) -> str:
    """Compare canonically equivalent Unicode spellings of a person's tag."""
    return unicodedata.normalize('NFC', tag)


def parse_tags(text: str) -> tuple[list[str], int]:
    """A model's tags, from the text it returned, separated by commas or lines and without repeats,
    and how many were dropped for being too long or past the most one entry keeps."""
    found = list(dict.fromkeys(t for t in (part.strip() for part in re.split(r'[,\n]', text)) if t))
    kept = [t for t in found if len(t) <= MAX_TAG_CHARS][:MAX_MODEL_TAGS]
    return kept, len(found) - len(kept)


def digest_of(data: bytes | str) -> str:
    return hashlib.sha256(data.encode('utf-8') if isinstance(data, str) else data).hexdigest()


def _now() -> str:
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


# ---------------------------------------------------------------- paths and descriptors

def check_rel(rel: str) -> tuple[str, ...]:
    """Validate a vault-relative path; return its components."""
    if not isinstance(rel, str) or not rel or '\x00' in rel:
        raise ContainmentError('empty or invalid path')
    if rel.startswith('/') or rel.startswith('~'):
        raise ContainmentError('absolute path refused')
    parts = tuple(rel.split('/'))
    if any(p in ('', '.', '..') for p in parts):
        raise ContainmentError('path with empty, . or .. segment refused')
    if _is_reserved(parts[0]):
        raise ContainmentError('reserved folder name')
    return parts


def _is_reserved(name: str) -> bool:
    """The vault-level folder name, however it is cased or Unicode-normalised."""
    return unicodedata.normalize('NFC', name).casefold() == VAULT_DIR


_DIRFLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, 'O_CLOEXEC', 0)


def _open_dir(name: str, dir_fd: int | None, create: bool) -> int:
    try:
        try:
            return os.open(name, _DIRFLAGS, dir_fd=dir_fd)
        except FileNotFoundError:
            if not create:
                raise
            try:
                os.mkdir(name, dir_fd=dir_fd)
            except FileExistsError:
                pass
            else:
                _fsync(dir_fd)  # the parent gained an entry; make it durable
            return os.open(name, _DIRFLAGS, dir_fd=dir_fd)
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR):
            raise ContainmentError(f'symlink or non-directory in path: {name}') from exc
        raise


def _walk(root_fd: int, parts: tuple[str, ...], create: bool = False) -> int:
    """Open the directory root/parts one component at a time, refusing symlinks. Caller closes."""
    fd = os.dup(root_fd)
    try:
        for part in parts:
            nxt = _open_dir(part, fd, create)
            os.close(fd)
            fd = nxt
        return fd
    except BaseException:
        os.close(fd)
        raise


def _fsync(fd: int) -> None:
    try:
        fcntl.fcntl(fd, fcntl.F_FULLFSYNC)
    except (AttributeError, OSError):
        os.fsync(fd)


def _step(name: str) -> None:
    """Fault-injection point; tests replace this to simulate a crash after a named step."""


def _review_stamp(st):
    return st.st_size, st.st_ctime_ns, st.st_ino, st.st_dev


def _read_at(dir_fd: int, name: str) -> bytes | None:
    """Bytes of a regular file (never following a symlink), or None if absent."""
    return _read_file(dir_fd, name, stamped=False)


def _read_file(dir_fd: int, name: str, *, stamped):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, 'O_CLOEXEC', 0), dir_fd=dir_fd)
    except FileNotFoundError:
        return None
    except OSError as exc:
        if exc.errno in (errno.ELOOP, errno.ENOTDIR, errno.EISDIR):
            raise ContainmentError(f'not a regular file: {name}') from exc
        raise
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            raise ContainmentError(f'not a regular file: {name}')
        chunks, total = [], 0
        while True:
            chunk = os.read(fd, _CHUNK)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_RECORD_BYTES:
                raise CorruptRecord('record file is too large')
            chunks.append(chunk)
        raw = b''.join(chunks)
        if stamped:
            before = _review_stamp(opened)
            if _review_stamp(os.fstat(fd)) != before:
                raise RecordChangedWhileReading('record changed during the read')
            return before, raw
        return raw
    finally:
        os.close(fd)


_RENAME_SWAP = 0x2
_RENAME_EXCL = 0x4


def _load_renameatx():
    """macOS renameatx_np through ctypes, or None where it is not reachable."""
    if sys.platform != 'darwin':
        return None
    try:
        import ctypes
        fn = ctypes.CDLL(None, use_errno=True).renameatx_np
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
    except (OSError, AttributeError, ImportError):
        return None

    def call(dir_fd: int, src: str, dst: str, flags: int) -> None:
        if fn(dir_fd, os.fsencode(src), dir_fd, os.fsencode(dst), flags) != 0:
            err = ctypes.get_errno()
            raise OSError(err, os.strerror(err))
    return call


_renameatx = _load_renameatx()


def _digest_at(dir_fd: int, name: str) -> str | None:
    data = _read_at(dir_fd, name)
    return None if data is None else hashlib.sha256(data).hexdigest()


class KeptNotSynced(OSError):
    """A file was renamed to its kept name but fsync afterwards failed; `kept` is where the bytes are."""

    def __init__(self, kept: str, cause: BaseException):
        super().__init__(getattr(cause, 'errno', None), f'{cause} (file kept as {kept}, not confirmed on disk)')
        self.kept = kept


def _keep_renamed(dir_fd: int, tmp: str, make_name) -> str:
    """Rename `tmp` exclusively (never over anything) to a name from `make_name()`, fsync that file and the
    directory, return the new name. If an fsync fails after the rename, raise KeptNotSynced carrying the new
    name, so no caller reports the old temporary name."""
    fd = os.open(tmp, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, 'O_CLOEXEC', 0), dir_fd=dir_fd)
    try:
        for _ in range(10):
            cname = make_name()
            try:
                _renameatx(dir_fd, tmp, cname, _RENAME_EXCL)
            except OSError as exc:
                if exc.errno == errno.EEXIST:
                    continue
                raise
            try:
                _fsync(fd)       # the kept bytes themselves, not only the directory entry
                _fsync(dir_fd)
            except OSError as exc:
                raise KeptNotSynced(cname, exc) from exc
            return cname
        raise OSError(errno.EEXIST, 'could not name a kept file')
    finally:
        os.close(fd)


def _stamp() -> str:
    return datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')


def _keep_as_conflict(dir_fd: int, tmp: str) -> str:
    """Rename `tmp` to a kept `.mw-conflict-*.md`; return its name."""
    stamp = _stamp()
    return _keep_renamed(dir_fd, tmp, lambda: f'.mw-conflict-{stamp}-{secrets.token_hex(4)}.md')


def _keep_previous(dir_fd: int, tmp: str, record_name: str) -> str:
    """Rename `tmp` to a kept `.mw-previous-<record name>-<utc>-<random>.md`; return its name."""
    stamp = _stamp()
    return _keep_renamed(dir_fd, tmp, lambda: f'.mw-previous-{record_name}-{stamp}-{secrets.token_hex(4)}.md')


_NOT_SYNCED_NOTE = (' (the sync failed, so this file may not have reached the disk yet; '
                    'check that it is there before relying on it)')


def _kept_name(keep, *args) -> tuple[str, str]:
    """Run a keep function; return (name, note). If only the fsync failed, the file is still kept, so return
    its name with a note saying its durability was not confirmed (empty note when the sync succeeded)."""
    try:
        return keep(*args), ''
    except KeptNotSynced as exc:
        return exc.kept, _NOT_SYNCED_NOTE


class PreviousVersionNotKept(UserWarning):
    """A save succeeded but the swapped-out old version could not be renamed to a `.mw-previous-*` file;
    it is left at its temporary `.mw-*.tmp` name in the same folder."""


def _install(dir_fd: int, tmp: str, name: str, base: str | None, own: str, last_check=None) -> None:
    """Put `tmp` in place of `name` only if `name` still holds the bytes with digest `base` (None: absent).

    `own` is the digest of the bytes this save wrote into `tmp`. Before the swap `tmp` is ours alone and is
    unlinked on any failure. After the swap nothing is ever unlinked: `tmp` holds what was at `name`, and an
    editor may still hold it open. `last_check`, if given, runs just before the swap, with the directory lock
    held: if it raises, the file is untouched."""
    try:
        if _renameatx is None:
            raise UnsafeDisk('this disk cannot safely hold a record (no exclusive rename); nothing was changed')
        if _digest_at(dir_fd, name) != base:
            raise ConflictError('the record changed on disk since it was read; reload and retry')
        _step('before_swap')
        if last_check is not None:
            last_check()
        try:
            _renameatx(dir_fd, tmp, name, _RENAME_EXCL if base is None else _RENAME_SWAP)
        except OSError as exc:
            if exc.errno == errno.EEXIST:
                raise ConflictError('the record appeared on disk since it was read; reload and retry') from exc
            if exc.errno in (errno.ENOTSUP, errno.EINVAL, errno.ENOSYS):
                raise UnsafeDisk('this disk cannot safely hold a record (exclusive rename refused); '
                                 'nothing was changed') from exc
            raise
    except BaseException:
        try:  # not swapped: nothing else can name this file yet
            os.unlink(tmp, dir_fd=dir_fd)
        except OSError:
            pass
        raise
    if base is None:
        return
    # From here `tmp` holds what was at `name`, not (necessarily) our bytes: never unlink anything.
    try:
        swapped_out = _digest_at(dir_fd, tmp)
    except Exception:  # noqa: BLE001 - anything unreadable counts as "not what we read"
        swapped_out = None
    if swapped_out == base:
        try:
            _keep_previous(dir_fd, tmp, name)
        except Exception as exc:  # noqa: BLE001 - the save itself succeeded
            where = getattr(exc, 'kept', tmp)   # the kept name if the rename happened, else the temporary one
            warnings.warn(f'the previous version of {name} was left at {where}: {exc}', PreviousVersionNotKept,
                          stacklevel=2)
        return
    try:
        _step('before_restore')
        _renameatx(dir_fd, tmp, name, _RENAME_SWAP)  # put the other writer's file back
    except Exception as exc:  # noqa: BLE001
        kept, note = _kept_name(_keep_as_conflict, dir_fd, tmp)
        raise ConflictError(f'the record changed on disk during the save and could not be restored: the record '
                            f'now holds MultiWell\'s version and the person\'s text is in {kept}{note}') from exc
    try:
        now_there = _digest_at(dir_fd, tmp)
    except Exception:  # noqa: BLE001
        now_there = None
    if now_there == own:
        # Our own bytes, but an editor may hold the file open: keep it, as a previous version.
        try:
            where = _keep_previous(dir_fd, tmp, name)
        except Exception as exc:  # noqa: BLE001
            where = getattr(exc, 'kept', tmp)
        raise ConflictError(f'the record changed on disk during the save; the other version was restored '
                            f'(this save\'s unused copy is kept in {where})')
    kept, note = _kept_name(_keep_as_conflict, dir_fd, tmp)
    raise ConflictError(f'the record changed twice during the save; the latest version was restored on the record '
                        f'and another version is kept in {kept}{note}')


def _atomic_write(dir_fd: int, name: str, data: bytes, base: str | None, last_check=None) -> None:
    """Old file or complete new file, never a partial one; refused if `name` no longer matches `base`."""
    tmp = f'.mw-{secrets.token_hex(6)}.tmp'
    own = hashlib.sha256(data).hexdigest()
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=dir_fd)
    try:
        try:
            _step('tmp_created')
            view = memoryview(data)
            while view:
                view = view[os.write(fd, view):]
            _step('tmp_written')
            _fsync(fd)
            _step('fsynced')
        finally:
            os.close(fd)
    except BaseException:
        try:  # only we have touched this file, whatever it holds so far
            os.unlink(tmp, dir_fd=dir_fd)
        except OSError:
            pass
        raise
    _install(dir_fd, tmp, name, base, own, last_check)
    _step('renamed')
    _fsync(dir_fd)
    _step('dir_synced')


# ---------------------------------------------------------------- front matter

def _split(raw: bytes) -> tuple[str, str]:
    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError as exc:
        raise CorruptRecord('not valid UTF-8') from exc
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].rstrip('\r\n') != '---':
        raise CorruptRecord('no YAML front matter')
    for i in range(1, len(lines)):
        if lines[i].rstrip('\r\n') == '---':
            return ''.join(lines[1:i]), ''.join(lines[i + 1:])
    raise CorruptRecord('front matter is not closed')


class _NoAliasDumper(getattr(yaml, 'CSafeDumper', yaml.SafeDumper)):
    def ignore_aliases(self, data):  # shared objects are written out in full, never as anchors
        return True


class _StrictLoader(getattr(yaml, 'CSafeLoader', yaml.SafeLoader)):
    """safe_load, refusing any mapping that names a key twice, at any depth, before it is built. One `<<:` merge per
    mapping is allowed, as safe_load always allowed it, and its keys may be overridden; the mappings it merges are held
    to the same rule."""

    _MERGE = 'tag:yaml.org,2002:merge'

    def _refuse_repeats(self, node):
        seen, merges = set(), 0
        for key_node, value_node in node.value:
            if key_node.tag == self._MERGE:
                merges += 1
                if merges > 1:
                    raise CorruptRecord('the merge key <<: is given twice in one mapping')
                sources = value_node.value if isinstance(value_node, yaml.SequenceNode) else [value_node]
                for source in sources:
                    if isinstance(source, yaml.MappingNode):
                        self._refuse_repeats(source)
                continue
            key = self.construct_object(key_node, deep=True)
            try:
                repeated = key in seen
            except TypeError:   # an unhashable key: the constructor refuses it
                continue
            if repeated:
                raise CorruptRecord(f'the key {str(key)[:60]!r} is given twice in one mapping')
            seen.add(key)

    def construct_mapping(self, node, deep=False):
        if isinstance(node, yaml.MappingNode):
            self._refuse_repeats(node)
        return super().construct_mapping(node, deep)


def _load_yaml(text: str) -> dict:
    try:
        for event in yaml.parse(text, Loader=_StrictLoader):
            if isinstance(event, yaml.AliasEvent) or getattr(event, 'anchor', None) is not None:
                raise CorruptRecord('YAML anchors and aliases are not allowed')
        data = yaml.load(text, Loader=_StrictLoader)  # noqa: S506 - a SafeLoader subclass
    except CorruptRecord:
        raise
    except Exception as exc:  # YAMLError, ValueError (bad dates), RecursionError ...
        first = str(exc).splitlines()[0] if str(exc) else type(exc).__name__
        raise CorruptRecord(f'invalid YAML: {first}') from exc
    if not isinstance(data, dict):
        raise CorruptRecord('front matter is not a mapping')
    return data


def _dump(meta: dict, body: str) -> bytes:
    front = yaml.dump(meta, Dumper=_NoAliasDumper, sort_keys=False, allow_unicode=True, default_flow_style=False, width=100)
    return f'---\n{front}---\n{body}'.encode('utf-8')


def _check_schema(meta: dict) -> bool:
    """Return True when the record is read-only because its schema is newer."""
    version = meta.get('schema_version')
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        raise CorruptRecord('schema_version missing or invalid')
    return version > SCHEMA_VERSION


def _validate_item(meta: dict, rel: str) -> None:
    fp = meta.get('fingerprint')
    if not isinstance(fp, str) or not _HEX64.match(fp):
        raise CorruptRecord('fingerprint missing or not a SHA-256')
    path = meta.get('path')
    if path != rel:
        raise CorruptRecord(f'path {path!r} does not match its location {rel!r}')
    if meta.get('kind') != kind_for(rel) or meta.get('kind') is None:
        raise CorruptRecord('kind missing or not a supported kind')
    work = meta.get('work_id')
    if work is not None and not isinstance(work, str):
        raise CorruptRecord('work_id must be text')
    if 'person' in meta:
        person = meta['person']
        if not isinstance(person, dict):
            raise CorruptRecord('person block must be a mapping')
        tags = person.get('tags', [])
        if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
            raise CorruptRecord('person.tags must be a list of text')
        if not isinstance(person.get('notes', ''), str):
            raise CorruptRecord('person.notes must be text')
    if 'machine' in meta:
        machine = meta['machine']
        entries = machine.get('entries', {}) if isinstance(machine, dict) else None
        if not isinstance(entries, dict):
            raise CorruptRecord('machine.entries must be a mapping')
        for name, entry in entries.items():
            if not isinstance(name, str) or not isinstance(entry, dict) or not isinstance(entry.get('active'), dict) \
                    or not isinstance(entry.get('earlier', []), list) \
                    or not all(isinstance(e, dict) for e in entry.get('earlier', [])) \
                    or not isinstance(entry['active'].get('text', ''), str):
                raise CorruptRecord(f'machine entry {name!r} is malformed')
            made_tags = entry['active'].get('tags', [])
            if not isinstance(made_tags, list) or not all(isinstance(t, str) for t in made_tags):
                raise CorruptRecord(f'machine entry {name!r} has malformed tags')
    if 'proposals' in meta:
        proposals = meta['proposals']
        if not isinstance(proposals, list) \
                or not all(isinstance(p, dict) and isinstance(p.get('id'), str) for p in proposals):
            raise CorruptRecord('proposals must be a list of mappings with ids')


def _validate_vault(meta: dict, name: str) -> None:
    if meta.get('vault_file') != name:
        raise CorruptRecord('vault_file does not match the file name')
    if not isinstance(meta.get('entries', []), list):
        raise CorruptRecord('entries must be a list')


# ---------------------------------------------------------------- identity

@dataclass(frozen=True)
class ItemIdentity:
    fingerprint: str
    path: str
    kind: str
    size: int


@dataclass(frozen=True)
class Original:
    """A file in the vault folders, as listed: nothing in it comes from reading the file."""
    path: str
    kind: str
    size: int
    mtime: float


@dataclass(frozen=True)
class IndexRow:
    fingerprint: str
    path: str
    kind: str
    work_id: str | None
    tags: tuple[str, ...]
    notes: str
    machine: dict          # field -> active text
    pending_proposals: int
    record: str            # record path relative to the store root
    machine_tags: tuple[str, ...] = ()   # accepted from a model; provenance is on the entry, apart from `tags`
    pending_tasks: tuple = ()            # (task id, proposals awaiting review) for each task that asked; a proposal with no task is not counted
    accepted_by: tuple = ()             # (task id, active machine entries) for each task that made one, from the entry's
                                         # instruction version `<task id>.<n>`. Derived from the record; nothing new is stored
    rejected_by: tuple = ()             # (task id, rejected proposals not asked again) for each task, the same way
    readings: dict = field(default_factory=dict)  # fields with a recognised-text citation for exact words


@dataclass(frozen=True)
class RebuildProblem:
    record: str
    reason: str


@dataclass(frozen=True)
class Match:
    status: str            # same | moved | changed | duplicate | unverified | new
    rows: tuple[IndexRow, ...] = ()


# ---------------------------------------------------------------- record

# Update this digest when Record.review_facts or its inputs change. The disk
# authority uses it so facts from a previous derivation are read afresh.
REVIEW_FACTS_VERSION = '88d94568cae416c262aee4f9baa7ad9c3ec5c3bac8d76a6ec9180b7c11faca69'


class ReviewFacts(NamedTuple):
    kind: str
    waiting: int
    pending: tuple
    accepted: tuple
    fields: tuple


def _proposal_id(field_: str, model: str, provider: str | None, instruction_version: str, input_digest: str) -> str:
    return digest_of('\x1f'.join([field_, model, provider or '', instruction_version, input_digest]))[:20]


def _clean_field(name: str) -> str:
    if not isinstance(name, str) or not _FIELD.match(name):
        raise ProposalError(f'invalid field name: {name!r}')
    return name


class Record:
    """One record file in memory. Edit with the verbs, persist with `RecordStore.save`."""

    def __init__(self, parts: tuple[str, ...], meta: dict, body: str, base: str | None, read_only: bool,
                 store: 'RecordStore | None' = None, vault_name: str | None = None):
        self._parts = tuple(parts)    # location under the store root (informational; save re-derives it)
        self._store = store           # the store that made this record; save refuses any other
        self._vault_name = vault_name # 'selections' / 'works' for vault-level files, else None
        self.meta = meta
        self.body = body
        self._base = base             # sha256 of the bytes read; None for a new file
        self.read_only = read_only

    @property
    def parts(self) -> tuple[str, ...]:
        return self._parts

    # -- helpers
    def _writable(self) -> None:
        if self.read_only:
            raise FutureSchema('record has a newer schema version; refusing to modify it')

    def _block(self, name: str) -> dict:
        block = self.meta.get(name)
        if block is None:
            block = self.meta[name] = {}
        return block

    # -- the person's content (machine verbs never touch these)
    @property
    def tags(self) -> list[str]:
        return list(self.meta.get('person', {}).get('tags', []))

    @property
    def notes(self) -> str:
        return self.meta.get('person', {}).get('notes', '')

    def set_tags(self, tags: list[str]) -> None:
        self._writable()
        clean = list(dict.fromkeys(t.strip() for t in tags if isinstance(t, str) and t.strip()))
        self._block('person')['tags'] = clean

    def add_tag(self, tag: str) -> None:
        self.set_tags(self.tags + [tag])

    def set_notes(self, notes: str) -> None:
        self._writable()
        self._block('person')['notes'] = str(notes)

    def set_body(self, body: str) -> None:
        self._writable()
        self.body = str(body)

    def set_work_id(self, work_id: str | None) -> None:
        self._writable()
        if work_id is None:
            self.meta.pop('work_id', None)
        else:
            self.meta['work_id'] = str(work_id)

    # -- machine-made entries
    def machine_entry(self, field_: str) -> dict | None:
        entry = self.meta.get('machine', {}).get('entries', {}).get(field_)
        return entry

    def reading_value(self, revision):
        if 'reading_body' not in revision:
            return revision
        from .recognition_storage import reading_value
        return reading_value(self, revision)

    def earlier_readings(self, field_, *, with_bodies=True):
        from .recognition_storage import earlier_readings
        _clean_field(field_)
        return earlier_readings(self, field_, self.machine_entry(field_) or {}, with_bodies=with_bodies)

    def add_machine_revision(self, field_: str, text: str, *, model: str, instruction_version: str,
                             input_digest: str, provider: str | None = None, generated_at: str | None = None,
                             extra: dict | None = None, variant: str | None = None) -> bool:
        """Add a model-made entry. The previous active one is kept in `earlier`.

        Idempotent: the same field, model, provider, instruction and input digest is never added twice,
        so a resumed write cannot duplicate revisions. `provider` is for external models only; local
        models pass None and no provider is recorded. `variant` gives an edited text its own identity.
        Returns True when something was added.
        """
        self._writable()
        _clean_field(field_)
        rev = self._make_revision(field_, text, model, provider, instruction_version, input_digest, generated_at,
                                  variant)
        if extra:
            rev.update({key: value for key, value in (extra or {}).items() if key not in ('tags', 'tags_dropped')})
        reading = is_reading_field(field_) and isinstance(rev.get('recognition'), dict)
        if reading:
            from .recognition_storage import save_body
            save_body(self, rev)
        entries = self._block('machine').setdefault('entries', {})
        entry = entries.get(field_)
        if entry is None:
            entries[field_] = {'active': rev, 'earlier': []}
            return True
        known = {entry['active'].get('id')} | {e.get('id') for e in entry.get('earlier', [])}
        if rev['id'] in known:
            return False
        if reading:
            from .recognition_storage import archive
            for earlier in [*entry.get('earlier', []), entry['active']]:
                archive(self, field_, earlier)
            entry['earlier'] = []
        else:
            entry.setdefault('earlier', []).append(entry['active'])
        entry['active'] = rev
        return True

    @staticmethod
    def _make_revision(field_, text, model, provider, instruction_version, input_digest, generated_at,
                       variant=None) -> dict:
        for label, value in (('text', text), ('model', model), ('instruction_version', instruction_version),
                             ('input_digest', input_digest)):
            if not isinstance(value, str) or (not value and not (label == 'text' and is_reading_field(field_))):
                raise ProposalError(f'{label} is required')
        if provider is not None and (not isinstance(provider, str) or not provider.strip()):
            raise ProposalError('provider, when given, must be a name (omit it for local models)')
        rev_id = _proposal_id(field_, model, provider, instruction_version, input_digest)
        if variant is not None:
            rev_id = digest_of('\x1f'.join([rev_id, variant]))[:20]
        rev = {'id': rev_id, 'text': text, 'model': model}
        if provider is not None:
            rev['provider'] = provider
        rev.update({'instruction_version': instruction_version, 'input_digest': input_digest,
                    'generated_at': generated_at or _now()})
        if field_ == 'tags':
            rev['tags'], dropped = parse_tags(text)
            if dropped:
                rev['tags_dropped'] = dropped
        return rev

    # -- proposals
    @property
    def proposals(self) -> list[dict]:
        return list(self.meta.get('proposals', []))

    def pending_proposals(self) -> list[dict]:
        return [p for p in self.proposals if p.get('state') in ('pending', 'edited')]

    def _suppressed(self, field_: str, instruction_version: str, input_digest: str) -> bool:
        for p in self.proposals:
            if (p.get('state') == 'rejected' and not p.get('reasked_at') and p.get('field') == field_
                    and p.get('instruction_version') == instruction_version
                    and p.get('input_digest') == input_digest):
                return True
        entry = self.machine_entry(field_)
        if entry:
            for e in [entry['active'], *entry.get('earlier', [])]:
                if e.get('instruction_version') == instruction_version and e.get('input_digest') == input_digest:
                    return True
        return False

    def knows(self, field_: str, instruction_version: str, input_digest: str) -> bool:
        """Whether this field, instruction and input already has a result here, waiting, accepted or
        rejected. Asking the model again could only add nothing, so a resumed run asks first."""
        return self._suppressed(field_, instruction_version, input_digest) or any(
            p.get('field') == field_ and p.get('instruction_version') == instruction_version
            and p.get('input_digest') == input_digest and not p.get('reasked_at') for p in self.proposals)

    @staticmethod
    def _task_of(proposal: dict) -> str | None:
        """The task that asked. An older proposal has no `task`; its version label is `<task id>.<n>`."""
        label = proposal.get('instruction_version')
        return proposal.get('task') or (label.rsplit('.', 1)[0] if isinstance(label, str) and '.' in label else None)

    def rejected_for(self, task: str) -> bool:
        """Whether a person rejected this task's result for this item. It holds across edits of the
        instruction, until they ask again (`reask`)."""
        return any(p.get('state') == 'rejected' and self._task_of(p) == task and not p.get('reasked_at')
                   for p in self.proposals)

    def reask(self, task: str) -> bool:
        """The person asks this task about this item again. The rejected result stays, marked, until
        an identical new one replaces it. Returns True when there was something to lift."""
        self._writable()
        found = [p for p in self.meta.get('proposals', []) if p.get('state') == 'rejected' and self._task_of(p) == task
                 and not p.get('reasked_at')]
        for p in found:
            p['reasked_at'] = _now()
        return bool(found)

    def propose(self, field_: str, text: str, *, model: str, instruction_version: str, input_digest: str,
                provider: str | None = None, generated_at: str | None = None,
                confidence: float | None = None, task: str | None = None,
                extra: dict | None = None, variant: str | None = None) -> str | None:
        """Store a proposal. Returns its id, or None if not offered (already rejected, accepted or stored).
        `confidence` is kept only when the model gave one (0 to 1). `task` names the task asking, so
        that a rejection holds for that task and item."""
        self._writable()
        _clean_field(field_)
        rev = self._make_revision(field_, text, model, provider, instruction_version, input_digest, generated_at, variant)
        if variant is None and self._suppressed(field_, instruction_version, input_digest):
            return None
        if any(p['id'] == rev['id'] and not p.get('reasked_at') for p in self.proposals):
            return None
        if self.proposals:
            self.meta['proposals'] = [p for p in self.proposals if p['id'] != rev['id']]
        if extra:
            rev.update(extra)
        rev['field'] = field_
        if task is not None:
            rev['task'] = task
        if confidence is not None:
            rev['confidence'] = confidence
        rev['state'] = 'pending'
        if is_reading_field(field_) and isinstance(rev.get('recognition'), dict):
            from .recognition_storage import save_body
            save_body(self, rev)
        self.meta.setdefault('proposals', []).append(rev)
        return rev['id']

    def _proposal(self, pid: str) -> dict:
        for p in self.meta.get('proposals', []):
            if p['id'] == pid:
                return p
        raise ProposalError(f'no such proposal: {pid}')

    def edit_proposal(self, pid: str, text: str) -> None:
        """The person edits a proposal's text; it stays a proposal, in state `edited`."""
        self._writable()
        p = self._proposal(pid)
        if p.get('state') == 'rejected':
            raise ProposalError('proposal was rejected')
        if not isinstance(text, str) or not text:
            raise ProposalError('text is required')
        p['state'] = 'edited'
        p['edited_text'] = text

    def reject_proposal(self, pid: str) -> None:
        """Keep the proposal marked rejected so it is not offered again for the same input and instruction."""
        self._writable()
        p = self._proposal(pid)
        p['state'] = 'rejected'
        p['rejected_at'] = _now()
        if is_reading_field(p.get('field')) and isinstance(p.get('recognition'), dict):
            from .recognition_storage import archive, discard_audit
            proposals = self.meta['proposals']
            for previous in self.proposals:
                if (previous is not p and previous.get('field') == p['field'] and previous.get('state') == 'rejected'
                        and isinstance(previous.get('recognition'), dict)):
                    archive(self, p['field'], previous, discarded=True)
                    proposals.remove(previous)
            proposals[proposals.index(p)] = discard_audit(p)

    def accept_proposal(self, pid: str) -> None:
        """Move a proposal into the machine entries (its edited text if edited). The person block is untouched.

        The proposal is removed only once the revision is recorded; edited text has its own revision id.
        """
        self._writable()
        p = self._proposal(pid)
        if p.get('state') == 'rejected':
            raise ProposalError('proposal was rejected')
        for key in ('field', 'model', 'instruction_version', 'input_digest', 'text'):
            if not isinstance(p.get(key), str):
                raise ProposalError(f'proposal is malformed: {key}')
        edited = p.get('state') == 'edited'
        text = p.get('edited_text') if edited else p['text']
        if not isinstance(text, str) or not (text or is_reading_field(p['field'])):
            raise ProposalError('proposal is malformed: no text')
        extra = {'from_proposal': pid}
        if edited:
            extra.update({'edited_by_person': True, 'proposed_text': p['text']})
        variant = text if edited else None
        if is_reading_field(p['field']) and p.get('recognition_run'):
            extra.update({key: p[key] for key in ('recognition', 'recognition_run', 'task', 'recognition_request', 'reading_body', 'reading_xml_ref')
                          if key in p})
            variant = p['recognition_run']
        if is_reading_field(p['field']):
            from .recognition_storage import acceptance_fields
            ident = self._make_revision(p['field'], text, p['model'], p.get('provider'), p['instruction_version'],
                                        p['input_digest'], None, variant)['id']
            extra.update(acceptance_fields(self, p['field'], ident))
        self.add_machine_revision(p['field'], text, model=p['model'], provider=p.get('provider'),
                                  instruction_version=p['instruction_version'], input_digest=p['input_digest'],
                                  generated_at=p.get('generated_at'), extra=extra, variant=variant)
        rev = self._make_revision(p['field'], text, p['model'], p.get('provider'), p['instruction_version'],
                                  p['input_digest'], None, variant)
        entry = self.machine_entry(p['field']) or {}
        recorded = {e.get('id') for e in [entry.get('active') or {}, *entry.get('earlier', [])]}
        if rev['id'] not in recorded:
            raise ProposalError('the revision could not be recorded; the proposal is kept')
        self.remove_proposal(pid)

    def remove_proposal(self, pid: str) -> None:
        """Remove a proposal after its explicit disposition."""
        self._writable()
        proposals = self.meta['proposals']
        proposals.remove(self._proposal(pid))
        if not proposals:
            del self.meta['proposals']

    # -- index view
    # Keep REVIEW_FACTS_VERSION in step with this derivation.
    def review_facts(self) -> ReviewFacts:
        """Counts for the index, Review and coverage, without loading any reading bodies."""
        entries = self.meta.get('machine', {}).get('entries', {})
        pending = self.pending_proposals()
        pending_tasks = Counter(task for proposal in pending if (task := self._task_of(proposal))) if pending else {}
        accepted_tasks = Counter(task for entry in entries.values() if (task := self._task_of(entry['active']))) if entries else {}
        fields = tuple(dict.fromkeys(READ_TEXT if is_reading_field(name) else name for name in entries)) if entries else ()
        return ReviewFacts(self.meta['kind'], len(pending), tuple(sorted(pending_tasks.items())),
                           tuple(sorted(accepted_tasks.items())), fields)

    def row(self, record_path: str) -> IndexRow:
        entries = self.meta.get('machine', {}).get('entries', {})
        active = {key: self.reading_value(entry['active']) for key, entry in entries.items()}
        facts = self.review_facts()
        return IndexRow(
            fingerprint=self.meta['fingerprint'], path=self.meta['path'], kind=self.meta['kind'],
            work_id=self.meta.get('work_id'), tags=tuple(self.tags), notes=self.notes,
            machine={key: value.get('text', '') for key, value in active.items()},
            readings={key: reading for key, value in active.items() if (reading := reading_index_entry(key, value)) is not None},
            pending_proposals=facts.waiting, record=record_path,
            pending_tasks=facts.pending,
            accepted_by=facts.accepted,
            rejected_by=tuple(sorted(Counter(t for t in (self._task_of(p) for p in self.proposals
                                                       if p.get('state') == 'rejected' and not p.get('reasked_at')) if t).items())),
            machine_tags=tuple(dict.fromkeys(t for v in entries.values() for t in v['active'].get('tags', ()))))


# ---------------------------------------------------------------- store

def _identity(path: Path) -> tuple[int, int]:
    st = os.stat(path)
    return (st.st_dev, st.st_ino)


def _chain(path: Path) -> set[tuple[int, int]]:
    """Filesystem identities of a folder and all its parents (immune to case and Unicode aliases)."""
    return {_identity(q) for q in (path, *path.parents)}


def _make_dirs(path: Path) -> None:
    """mkdir -p, fsyncing the parent of every directory it creates."""
    missing = []
    p = path
    while not p.exists():
        missing.append(p)
        p = p.parent
    for d in reversed(missing):
        try:
            d.mkdir()
        except FileExistsError:
            continue
        pfd = os.open(str(d.parent), _DIRFLAGS)
        try:
            _fsync(pfd)
        finally:
            os.close(pfd)


def _open_root(path: Path) -> int:
    """Open and verify a root folder once; the descriptor is kept for the store's lifetime."""
    fd = os.open(str(path), _DIRFLAGS)
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode) or (st.st_dev, st.st_ino) != _identity(path):
            raise ContainmentError('root folder changed while it was being opened')
        return fd
    except BaseException:
        os.close(fd)
        raise


class RecordStore:
    """Where records live. Build with `in_folder` (default) or `beside` (explicit)."""

    def __init__(self, root: Path | None, source_root: Path | None, beside: bool, folders: dict[str, Path] | None = None, beside_folders=()):
        self.root = root
        self.source_root = source_root
        self.beside = beside
        self._beside_folders = frozenset(beside_folders)
        self._folders = tuple(folders or ())   # a vault's folder ids; each is an item path's first segment
        self._fds: dict[str, int] = {}
        self._receipt_stamps = None
        if root is not None:
            self._fds['root'] = _open_root(root)
        try:
            for key, folder in (folders or {}).items():
                self._fds['folder:' + key] = _open_root(folder)
            if folders is None:
                self._fds['source'] = self._fds['root'] if beside else _open_root(source_root)
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        """Release the retained root descriptors."""
        fds, self._fds = self._fds, {}
        for fd in {*fds.values()}:
            try:
                os.close(fd)
            except OSError:
                pass

    def __del__(self):
        try:
            self.close()
        except Exception:  # noqa: BLE001
            pass

    @classmethod
    def in_folder(cls, record_root: str | os.PathLike, vault_root: str | os.PathLike) -> 'RecordStore':
        """Records mirrored under `record_root`. Refused if either folder contains the other (by identity)."""
        vault = Path(vault_root).resolve(strict=True)
        if not vault.is_dir():
            raise ContainmentError('vault root is not a folder')
        rec = Path(record_root).resolve()
        anchor = rec
        while not anchor.exists():
            anchor = anchor.parent
        if _identity(vault) in _chain(anchor):
            raise ContainmentError('a record folder inside a vault folder is refused')
        if anchor == rec and _identity(rec) in _chain(vault):
            raise ContainmentError('a vault folder inside the record folder is refused')
        _make_dirs(rec)
        return cls(rec.resolve(strict=True), vault, beside=False)

    @classmethod
    def for_vault(cls, record_root: str | os.PathLike, folders: dict[str, str | os.PathLike], *, beside_folders=()) -> 'RecordStore':
        """Records for a vault of one or more folders, in its record folder, which must already exist. An item's
        path is `<folder id>/<path inside the folder>`: the id, unlike a folder's name, is unique in the vault
        and survives the folder moving. Refused if the record folder and any vault folder contain each other."""
        if not folders or not all(isinstance(key, str) and re.fullmatch(r'[0-9a-f]{32}', key) for key in folders):
            raise ContainmentError('a vault needs at least one folder, each named by its id')
        rec = Path(record_root).resolve(strict=True)
        resolved = {key: Path(folder).resolve(strict=True) for key, folder in folders.items()}
        for folder in resolved.values():
            if not folder.is_dir():
                raise ContainmentError('vault folder is not a folder')
            if _identity(folder) in _chain(rec):
                raise ContainmentError('a record folder inside a vault folder is refused')
            if _identity(rec) in _chain(folder):
                raise ContainmentError('a vault folder inside the record folder is refused')
        if not set(beside_folders) <= resolved.keys():
            raise ContainmentError('sidecars must belong to the held copy folders')
        return cls(rec, None, False, resolved, beside_folders)

    @classmethod
    def for_kept_reads(cls, folders: dict[str, Path]) -> 'RecordStore':
        """Item reads from checked copy directories while a vault's record folder is away."""
        return cls(None, None, False, folders, beside_folders=folders)

    @classmethod
    def beside(cls, original_root: str | os.PathLike, *, confirm_write_beside_original: bool = False) -> 'RecordStore':
        """Records next to each original (`name.ext.md`). Writes into the source folder, so it must be asked for."""
        if confirm_write_beside_original is not True:
            raise ContainmentError('writing beside the originals requires confirm_write_beside_original=True')
        root = Path(original_root).resolve(strict=True)
        if not root.is_dir():
            raise ContainmentError('original root is not a folder')
        return cls(root, root, beside=True)

    # -- descriptors
    def _root_fd(self, which: str = 'root') -> int:
        """A fresh duplicate of the retained, verified root descriptor; the caller closes it."""
        if not self._fds:
            raise RecordError('store is closed')
        fd = self._fds.get('root' if which == 'root' else 'source')
        if fd is None:
            raise RecordError('the record root is not available')
        return os.dup(fd)

    def identity_of(self, folder: str | None = None) -> tuple[int, int]:
        """(device, inode) of the record root, or of one vault folder, as actually opened."""
        fd = self._fds.get('root' if folder is None else 'folder:' + folder)
        if fd is None:
            raise RecordError('no such folder')
        st = os.fstat(fd)
        return (st.st_dev, st.st_ino)

    def _source(self, parts: tuple[str, ...]) -> tuple[int, tuple[str, ...]]:
        """The folder an item lives in (a fresh descriptor the caller closes) and its path inside that folder."""
        if not self._folders:
            return self._root_fd('source'), parts
        if not self._fds:
            raise RecordError('store is closed')
        fd = self._fds.get('folder:' + parts[0])
        if fd is None or len(parts) < 2 or _is_reserved(parts[1]):
            raise ContainmentError('not in one of this vault\'s folders')
        if parts[0] in self._beside_folders and is_sidecar(parts[-1]):
            raise ContainmentError('a record is not an original')
        return os.dup(fd), parts[1:]

    def _record_base(self, parts):
        if parts[0] in self._beside_folders:
            return os.dup(self._fds['folder:' + parts[0]]), parts[1:]
        return self._root_fd(), parts

    @property
    def folders(self) -> tuple[str, ...]:
        return self._folders

    def _record_parts(self, rel: str) -> tuple[str, ...]:
        parts = check_rel(rel)
        if kind_for(parts[-1]) is None or (parts[0] in self._beside_folders and is_sidecar(parts[-1])):
            raise UnsupportedKind(f'not a supported item kind: {parts[-1]}')
        if self._folders and len(parts) > 1 and _is_reserved(parts[1]):
            raise ContainmentError('reserved folder name')
        return parts[:-1] + (parts[-1] + '.md',)

    @contextmanager
    def watch_receipt_files(self):
        """Check the directories and records seen by the upcoming walks against their later metadata."""
        stamps = {}
        self._receipt_stamps = stamps

        def unchanged(watch):
            for (root, parts), (directory, records) in stamps.items():
                watch()
                try:
                    fd = _walk(self._fds[root], parts)
                    try:
                        if self._stamp(os.fstat(fd)) != directory:
                            return False
                        for name, before in records.items():
                            watch()
                            if self._stamp(os.stat(name, dir_fd=fd, follow_symlinks=False)) != before:
                                return False
                    finally:
                        os.close(fd)
                except (OSError, ContainmentError):
                    return False
            return True

        try:
            yield unchanged
        finally:
            self._receipt_stamps = None

    @staticmethod
    def _stamp(st):
        return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns

    def _note_receipt_directory(self, root, parts, fd):
        if self._receipt_stamps is None:
            return None
        if (root, parts) in self._receipt_stamps:
            return self._receipt_stamps[(root, parts)][1]
        records = {}
        self._receipt_stamps[(root, parts)] = (self._stamp(os.fstat(fd)), records)
        return records

    # -- originals (read-only)
    @contextmanager
    def _original(self, parts: tuple[str, ...]):
        """An original opened read-only, never through a symlink: (descriptor, stat)."""
        root_fd, inside = self._source(parts)
        try:
            dir_fd = _walk(root_fd, inside[:-1])
            try:
                try:
                    # A regular file is unchanged by O_NONBLOCK. A substituted FIFO cannot hold this open.
                    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, 'O_CLOEXEC', 0)
                    fd = os.open(inside[-1], flags, dir_fd=dir_fd)
                except OSError as exc:
                    if exc.errno == errno.ELOOP:
                        raise ContainmentError('original is a symlink') from exc
                    raise
                try:
                    st = os.fstat(fd)
                    if not stat.S_ISREG(st.st_mode):
                        raise ContainmentError('original is not a regular file')
                    yield fd, st
                finally:
                    os.close(fd)
            finally:
                os.close(dir_fd)
        finally:
            os.close(root_fd)

    def read_original(self, rel: str, limit: int) -> bytes:
        """The bytes of an original of a supported kind, at most `limit`; a larger file is refused."""
        parts = check_rel(rel)
        if kind_for(parts[-1]) is None:
            raise UnsupportedKind(f'not a supported item kind: {parts[-1]}')
        with self._original(parts) as (fd, st):
            if st.st_size > limit:
                raise TooLarge('original is too large to read here')
            chunks, total = [], 0
            while total <= limit:
                chunk = os.read(fd, _CHUNK)
                if not chunk:
                    return b''.join(chunks)
                total += len(chunk)
                chunks.append(chunk)
        raise TooLarge('original is too large to read here')

    def originals(self, *, cancelled: Callable[[], bool] | None = None) -> Iterator[Original | RebuildProblem]:
        """Every file of a supported kind in the vault's folders, listed and never opened. Dot-files, symlinks
        and `.sql` names are left out; a folder that cannot be listed is a RebuildProblem and the rest go on."""
        for key in self._folders or ('',):
            if cancelled is not None and cancelled():
                return
            fd, prefix = (self._root_fd('source'), ()) if not key else (os.dup(self._fds['folder:' + key]), (key,))
            try:
                yield from self._list(fd, prefix, cancelled)
            finally:
                os.close(fd)

    def _list(self, fd: int, prefix: tuple[str, ...], cancelled) -> Iterator[Original | RebuildProblem]:
        if self._receipt_stamps is not None:
            root, parts = ('folder:' + prefix[0], prefix[1:]) if self._folders else ('source', prefix)
            self._note_receipt_directory(root, parts, fd)
        try:
            with os.scandir(fd) as it:
                entries = it if cancelled is None else takewhile(lambda _: not cancelled(), it)
                children = sorted(entries, key=lambda e: e.name)
        except OSError as exc:
            yield RebuildProblem('/'.join(prefix) or '.', f'cannot list folder: {exc.strerror}')
            return
        for entry in children:
            if cancelled is not None and cancelled():
                return
            name = entry.name
            where = prefix + (name,)
            # The reserved name is refused at the top of each folder, which is one segment down in a vault.
            if name.startswith('.') or (len(prefix) == (1 if self._folders else 0) and _is_reserved(name)):
                continue
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    sub = _open_dir(name, fd, False)
                    try:
                        yield from self._list(sub, where, cancelled)
                    finally:
                        os.close(sub)
                    continue
                kind = kind_for(name)
                if kind is not None and entry.is_file(follow_symlinks=False) and not (prefix and prefix[0] in self._beside_folders and is_sidecar(name)):
                    st = entry.stat(follow_symlinks=False)
                    yield Original('/'.join(where), kind, st.st_size, st.st_mtime)
            except (OSError, ContainmentError) as exc:
                yield RebuildProblem('/'.join(where), f'cannot read: {exc}')

    def identify(self, rel: str) -> ItemIdentity:
        """Fingerprint an original: streamed SHA-256 over a read-only descriptor. Unsupported kinds are never opened."""
        parts = check_rel(rel)
        kind = kind_for(parts[-1])
        if kind is None:
            raise UnsupportedKind(f'not a supported item kind: {parts[-1]}')
        h = hashlib.sha256()
        with self._original(parts) as (fd, st):
            while True:
                chunk = os.read(fd, _CHUNK)
                if not chunk:
                    break
                h.update(chunk)
        return ItemIdentity(h.hexdigest(), rel, kind, st.st_size)

    def copy_original(self, rel: str, target_fd: int, limit: int) -> str:
        """Copy an original of a supported kind into an open file, at most `limit` bytes; return the
        digest of what was copied."""
        parts = check_rel(rel)
        if kind_for(parts[-1]) is None:
            raise UnsupportedKind(f'not a supported item kind: {parts[-1]}')
        h = hashlib.sha256()
        total = 0
        with self._original(parts) as (fd, st):
            if st.st_size > limit:
                raise TooLarge('original is too large to read here')
            while chunk := os.read(fd, _CHUNK):
                total += len(chunk)
                if total > limit:
                    raise TooLarge('original is too large to read here')
                h.update(chunk)
                os.write(target_fd, chunk)
        return h.hexdigest()

    def derived_folder(self, create: bool = False) -> int:
        """A descriptor on `_multiwell/derived` in the record folder; the caller closes it. Raises
        FileNotFoundError when it is absent and `create` is off."""
        root_fd = self._root_fd()
        try:
            return _walk(root_fd, (VAULT_DIR, 'derived'), create)
        finally:
            os.close(root_fd)

    def size_of(self, rel: str) -> int:
        """An original's size, without reading any of it."""
        with self._original(check_rel(rel)) as (_fd, st):
            return st.st_size

    def seen(self, rel: str) -> tuple[int, float]:
        """(size, modified time) as `originals` would list them, without reading the file."""
        with self._original(check_rel(rel)) as (_fd, st):
            return st.st_size, st.st_mtime

    def file_key(self, rel: str) -> tuple[int, int, int, int, int]:
        """(size, modified ns, inode, device, changed ns) of an original: what any replacement of it, even one that
        keeps its size and modified time, changes. Nothing is read."""
        with self._original(check_rel(rel)) as (_fd, st):
            return st.st_size, st.st_mtime_ns, st.st_ino, st.st_dev, st.st_ctime_ns

    @contextmanager
    def opened(self, rel: str):
        """An original of a supported kind as a read-only descriptor, for a bounded tool that takes one:
        (descriptor, stat), closed when the block ends."""
        parts = check_rel(rel)
        if kind_for(parts[-1]) is None:
            raise UnsupportedKind(f'not a supported item kind: {parts[-1]}')
        with self._original(parts) as found:
            yield found

    def _original_exists(self, rel: str) -> bool:
        try:
            root_fd, inside = self._source(check_rel(rel))
            try:
                dir_fd = _walk(root_fd, inside[:-1])
                try:
                    os.stat(inside[-1], dir_fd=dir_fd, follow_symlinks=False)
                    return True
                finally:
                    os.close(dir_fd)
            finally:
                os.close(root_fd)
        except (OSError, RecordError):
            return False

    # -- reading and writing records
    def _read_doc(self, parts: tuple[str, ...]):
        root_fd, parts = self._record_base(parts)
        try:
            try:
                dir_fd = _walk(root_fd, parts[:-1])
            except FileNotFoundError:
                return (None,)
            try:
                return (_read_at(dir_fd, parts[-1]),)
            finally:
                os.close(dir_fd)
        finally:
            os.close(root_fd)

    def _parse_item(self, parts: tuple[str, ...], raw: bytes) -> Record:
        rel = '/'.join(parts[:-1] + (parts[-1][:-3],))
        front, body = _split(raw)
        meta = _load_yaml(front)
        read_only = _check_schema(meta)
        if read_only:
            raise FutureSchema(f'{rel}: schema_version {meta["schema_version"]} is newer than {SCHEMA_VERSION}')
        _validate_item(meta, rel)
        return Record(parts, meta, body, hashlib.sha256(raw).hexdigest(), False, self)

    def load(self, rel: str) -> Record | None:
        """Read a record by item path; None if absent. Raises CorruptRecord or FutureSchema without touching the file."""
        parts = self._record_parts(rel)
        (raw,) = self._read_doc(parts)
        if raw is None:
            return None
        return self._parse_item(parts, raw)

    def create(self, identity: ItemIdentity) -> Record:
        """A new, unsaved record for a fingerprinted original. Refused if one already exists on disk."""
        parts = self._record_parts(identity.path)
        if (self.beside or parts[0] in self._beside_folders) and not self._original_exists(identity.path):
            raise ContainmentError('no original beside which to write')
        (raw,) = self._read_doc(parts)
        if raw is not None:
            raise ConflictError('a record already exists at this location')
        meta = {'schema_version': SCHEMA_VERSION, 'fingerprint': identity.fingerprint, 'path': identity.path,
                'kind': identity.kind}
        return Record(parts, meta, '', None, False, self)

    def _destination(self, record: Record) -> tuple[str, ...]:
        """The one place this record may be written, re-derived and re-validated; anything else is refused."""
        if not isinstance(record, Record) or record._store is not self:
            raise ContainmentError('record does not belong to this store')
        if record._vault_name is not None:
            parts = self._vault_parts(record._vault_name)
        else:
            path = record.meta.get('path')
            parts = self._record_parts(path) if isinstance(path, str) else None
        if parts is None or tuple(record._parts) != parts:
            raise ContainmentError('record location does not match its identity')
        return parts

    def save(self, record: Record, last_check=None) -> None:
        """Atomically write the record; refuse if the file on disk is not the one that was read.
        `last_check` may raise to call the save off at the last moment, under the write lock."""
        parts = self._destination(record)
        record._writable()
        if _check_schema(record.meta):  # pragma: no cover - guarded by read_only
            raise FutureSchema('record has a newer schema version')
        if record._vault_name is not None:
            _validate_vault(record.meta, record._vault_name)
        else:
            _validate_item(record.meta, '/'.join(parts[:-1] + (parts[-1][:-3],)))
        data = _dump(record.meta, record.body)
        if len(data) > MAX_RECORD_BYTES:
            raise RecordFull('record is too large')
        beside_copy = parts[0] in self._beside_folders
        if beside_copy and not self._original_exists(record.meta['path']):
            raise ContainmentError('no copied file beside which to write')
        root_fd, parts = self._record_base(parts)
        try:
            dir_fd = _walk(root_fd, parts[:-1], create=not beside_copy)
            try:
                fcntl.flock(dir_fd, fcntl.LOCK_EX)
                try:
                    current = _read_at(dir_fd, parts[-1])
                    if current is not None:
                        # Never overwrite a newer-schema record, whatever else differs.
                        try:
                            newer = _check_schema(_load_yaml(_split(current)[0]))
                        except CorruptRecord:
                            newer = False   # not a record we can read: the digest check below decides
                        if newer:
                            raise FutureSchema('on-disk record has a newer schema version')
                    on_disk = None if current is None else hashlib.sha256(current).hexdigest()
                    if on_disk != record._base:
                        raise ConflictError('the record changed on disk since it was read; reload and retry')
                    _atomic_write(dir_fd, parts[-1], data, record._base, last_check)
                finally:
                    fcntl.flock(dir_fd, fcntl.LOCK_UN)
            finally:
                os.close(dir_fd)
        finally:
            os.close(root_fd)
        record._base = hashlib.sha256(data).hexdigest()

    # -- vault-level files (selections, works)
    def _vault_parts(self, name: str) -> tuple[str, ...]:
        if name not in VAULT_FILES:
            raise RecordError(f'unknown vault file: {name}')
        return (VAULT_DIR, name + '.md')

    def load_vault_file(self, name: str, limit: int | None = None) -> Record:
        """Read `selections` or `works`; a new in-memory one if absent. Entries live in `meta['entries']`.
        A file of more than `limit` bytes is refused with TooLarge before it is parsed, and left as it is."""
        parts = self._vault_parts(name)
        (raw,) = self._read_doc(parts)
        if raw is not None and limit is not None and len(raw) > limit:
            raise TooLarge(f'{name} is larger than {limit} bytes')
        if raw is None:
            return Record(parts, {'schema_version': SCHEMA_VERSION, 'vault_file': name, 'entries': []}, '', None,
                          False, self, name)
        front, body = _split(raw)
        meta = _load_yaml(front)
        read_only = _check_schema(meta)
        if not read_only:
            _validate_vault(meta, name)
        return Record(parts, meta, body, hashlib.sha256(raw).hexdigest(), read_only, self, name)

    # -- index
    def rebuild(self) -> Iterator[IndexRow | RebuildProblem]:
        """Yield an IndexRow per readable record and a RebuildProblem per unreadable one. Nothing is rewritten or deleted."""
        yield from self._record_rows()

    def _record_rows(self, stats=False, *, review=None):
        root_fd = self._root_fd()
        try:
            yield from self._scan(root_fd, (), stats, review=review)
        finally:
            os.close(root_fd)
        for folder in sorted(self._beside_folders):
            fd = os.dup(self._fds['folder:' + folder])
            try:
                yield from self._scan(fd, (folder,), stats, review=review)
            finally:
                os.close(fd)

    def record_file(self, rel: str) -> str:
        """Where an item's record is, relative to the store root, as `IndexRow.record` says it."""
        return '/'.join(self._record_parts(rel))

    def record_stats(self) -> tuple[dict[str, tuple[int, int, int]], tuple[str, ...]]:
        """({record path: (size, modified ns, inode)} of every record file `rebuild` would read, without reading one,
        the folders and files that could not be looked at). A caller may retain its knowledge of unseen records."""
        found, unseen = {}, []
        for item in self._record_rows(stats=True):
            if isinstance(item, RebuildProblem):
                unseen.append(item.record)
            else:
                found[item[0]] = item[1]
        return found, tuple(unseen)

    def scan_review(self, read):
        """Visit canonical files for Review while their checked parent descriptors are open."""
        yield from self._record_rows(review=read)

    def review_roots(self):
        """Borrow the checked descriptors for precisely the roots visited by scan_review."""
        return {'': self._fds['root']} | {folder: self._fds['folder:' + folder] for folder in self._beside_folders}

    def record_stat(self, record: str) -> tuple[int, int, int] | None:
        """`record_stats` for one record path: None if there is no such record file, OSError if it cannot be looked at."""
        parts = tuple(record.split('/'))
        if any(part in ('', '.', '..') for part in parts):
            return None
        try:
            fd, parts = self._record_base(parts)
            try:
                for name in parts[:-1]:
                    sub = _open_dir(name, fd, False)
                    os.close(fd)
                    fd = sub
                st = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
            finally:
                os.close(fd)
        except (FileNotFoundError, NotADirectoryError, ContainmentError):
            return None
        return (st.st_size, st.st_mtime_ns, st.st_ino) if stat.S_ISREG(st.st_mode) else None

    def _scan(self, fd: int, prefix: tuple[str, ...], stats: bool = False, *, review=None):
        beside = bool(prefix and prefix[0] in self._beside_folders)
        receipt_files = self._note_receipt_directory('folder:' + prefix[0] if beside else 'root', prefix[1:] if beside else prefix, fd)
        try:
            with os.scandir(fd) as it:
                children = sorted(it, key=lambda e: e.name)
        except OSError as exc:
            yield RebuildProblem('/'.join(prefix) or '.', f'cannot list folder: {exc.strerror}')
            return
        for entry in children:
            name = entry.name
            if (name.startswith('.') or (not prefix and name in self._beside_folders)
                    or ((not prefix or len(prefix) == 1 and beside) and _is_reserved(name))):
                continue
            where = '/'.join(prefix + (name,))
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    sub = _open_dir(name, fd, False)
                    try:
                        yield from self._scan(sub, prefix + (name,), stats, review=review)
                    finally:
                        os.close(sub)
                    continue
            except (OSError, ContainmentError) as exc:
                yield RebuildProblem(where, f'cannot open folder: {exc}')
                continue
            if not name.endswith('.md') or kind_for(name[:-3]) is None:
                continue  # not a record name: ordinary files, originals, and .sql never become records
            parts = prefix + (name,)
            if review is not None:
                try:
                    regular = entry.is_file(follow_symlinks=False)
                except OSError as exc:
                    yield RebuildProblem(where, f'cannot read: {exc.strerror}')
                    continue
                yield review(fd, parts, where) if regular else RebuildProblem(where, 'not a regular file')
                continue
            if stats:
                try:
                    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                except OSError as exc:
                    yield RebuildProblem(where, f'cannot read: {exc.strerror}')
                    continue
                if stat.S_ISREG(st.st_mode):
                    yield where, (st.st_size, st.st_mtime_ns, st.st_ino)
                continue
            try:
                if receipt_files is not None:
                    receipt_files[name] = self._stamp(os.stat(name, dir_fd=fd, follow_symlinks=False))
                raw = _read_at(fd, name)
                if raw is None:
                    continue
                yield self._parse_item(parts, raw).row(where)
            except FutureSchema as exc:
                yield RebuildProblem(where, f'future schema, left unchanged: {exc}')
            except Exception as exc:  # noqa: BLE001 - one bad record must never stop the rebuild
                yield RebuildProblem(where, f'corrupt: {exc}')

    def rebuild_all(self) -> tuple[list[IndexRow], list[RebuildProblem]]:
        rows, problems = [], []
        for item in self.rebuild():
            (rows if isinstance(item, IndexRow) else problems).append(item)
        return rows, problems

    def work(self, work_id: str) -> list[IndexRow]:
        """All records that carry one work id, in path order."""
        return sorted((r for r in self.rebuild_all()[0] if r.work_id == work_id), key=lambda r: r.path)

    def match(self, identity: ItemIdentity) -> Match:
        """Relate a fingerprinted original to the records: same, moved (matched by fingerprint), changed or new.

        A changed file is reported and never re-keyed. A fingerprint seen at another path whose original
        is still there with the same bytes is a duplicate, not a move; if the old path is gone or holds
        different bytes it is a move; if the old path cannot be read (not merely absent) it is `unverified`.
        """
        rows = self.rebuild_all()[0]
        exact = tuple(r for r in rows if r.fingerprint == identity.fingerprint and r.path == identity.path)
        if exact:
            return Match('same', exact)
        same_path = tuple(r for r in rows if r.path == identity.path)
        if same_path:
            return Match('changed', same_path)
        by_fp = tuple(r for r in rows if r.fingerprint == identity.fingerprint)
        if by_fp:
            states = [(r, self._original_state(r)) for r in by_fp]
            gone = tuple(r for r, st in states if st in ('gone', 'different'))
            if gone:
                return Match('moved', gone)
            unreadable = tuple(r for r, st in states if st == 'unreadable')
            return Match('unverified', unreadable) if unreadable else Match('duplicate', by_fp)
        return Match('new')

    def _original_state(self, row: IndexRow) -> str:
        """Is the record's original still at its old path? same | different | gone | unreadable."""
        try:
            current = self.identify(row.path)
        except FileNotFoundError:
            return 'gone'
        except (OSError, RecordError):
            return 'unreadable'   # an access failure is not evidence of absence
        return 'same' if current.fingerprint == row.fingerprint else 'different'

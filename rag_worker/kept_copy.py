"""Private, descriptor-bound storage for verified copies of vault folders."""
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import os
from pathlib import Path
import re
from secrets import token_hex
import stat
import threading
import unicodedata

from .kept_copy_files import (
    CHUNK, CopyError, digest_at, fd_identity, replace_json, signature, stat_at, storage_walk, write_json,
)
from .kept_copy_receipts import JOURNAL, RECEIPT, journal_key, update_receipt
from .kept_copy_sidecars import fresh_record, record_lock, rekey, sidecar, write_sidecar
from .task_scope import readable
from .vault_record import _fsync, _is_reserved, _open_dir, _open_root, _walk, digest_of, is_sidecar, RecordError

ROOT = 'kept-copies'
MARKER = '.multiwell-kept-copy'
REMOVAL = '.multiwell-remove-copy'
ID = re.compile(r'[0-9a-f]{32}\Z')
MAX_FILES = 100_000
MAX_DEPTH = 32
MAX_STORAGE_ENTRIES = 4 * MAX_FILES  # directories, copies, sidecars and recovery files share one scan budget


def free_bytes(fd):
    space = os.fstatvfs(fd)
    return space.f_bavail * space.f_frsize


@contextmanager
def checked_root(place, private=False):
    try:
        fd = _open_root(Path(place['path']))
    except OSError:
        raise CopyError('A folder is no longer connected.') from None
    try:
        info = os.fstat(fd)
        if (str(info.st_dev), str(info.st_ino)) != (place['device'], place['inode']):
            raise CopyError('A folder moved or was replaced. Open the vault again.')
        if private:
            require_private(info)
        yield fd
    finally:
        os.close(fd)


def require_private(info):
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise CopyError('MultiWell storage could not be verified.')


@contextmanager
def storage(support, create=False):
    with checked_root(support, private=True) as root:
        fd = _open_dir(ROOT, root, create)
        try:
            found = os.fstat(fd)
            require_private(found)
            if found.st_dev != os.fstat(root).st_dev:
                raise CopyError('MultiWell storage is on a different disk from its data folder.')
            yield fd
        finally:
            os.close(fd)


def marker_contents(envelope, identifier, marker):
    dev, inode = fd_identity(envelope)
    if marker == REMOVAL:
        files = stat_at(envelope, 'files')
        if not files or not stat.S_ISDIR(files.st_mode) or files.st_dev != dev:
            return None
        return f'MultiWell confirmed removal 1 {identifier} {dev} {inode} {files.st_dev} {files.st_ino}\n'.encode('ascii')
    return f'MultiWell kept copy 1 {identifier} {dev} {inode}\n'.encode('ascii')


def marked(envelope, identifier, marker=MARKER):
    expected = marker_contents(envelope, identifier, marker)
    if expected is None:
        return False
    try:
        fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=envelope)
    except OSError:
        return False
    try:
        info = os.fstat(fd)
        return (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and os.read(fd, 256) == expected)
    finally:
        os.close(fd)


def mark(envelope, identifier, marker=MARKER, *, contents=None):
    if marked(envelope, identifier, marker):
        return
    contents = marker_contents(envelope, identifier, marker) if contents is None else contents
    if contents is None:
        raise CopyError('The kept folder could not be verified for removal.')
    fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=envelope)
    with os.fdopen(fd, 'wb') as output:
        output.write(contents)
        output.flush()
        _fsync(output.fileno())
    _fsync(envelope)


def contains_ancestor(fd, expected):
    current = os.dup(fd)
    try:
        while True:
            identity = fd_identity(current)
            if identity == expected:
                return True
            parent = _open_dir('..', current, False)
            os.close(current)
            current = parent
            if fd_identity(current) == identity:
                return False
    finally:
        os.close(current)


def separate(start, target):
    if contains_ancestor(start, fd_identity(target)) or contains_ancestor(target, fd_identity(start)):
        raise CopyError('Choose a source folder separate from MultiWell storage.')


def inventory(root, watch=lambda: None, *, installed=False):
    items = {}
    root_device = fd_identity(root)[0] if installed else None

    def walk(fd, path):
        if len(path) > MAX_DEPTH:
            raise CopyError('This folder has files nested too deeply to keep a copy.')
        with os.scandir(fd) as listed:
            for entry in sorted(listed, key=lambda child: child.name):
                watch()
                name = entry.name
                where = path + (name,)
                if name.startswith('.') or _is_reserved(name):
                    continue
                if entry.is_dir(follow_symlinks=False):
                    sub = _open_dir(name, fd, False)
                    try:
                        if installed and fd_identity(sub)[0] != root_device:
                            raise CopyError('A kept folder is on a different disk from MultiWell storage.')
                        walk(sub, where)
                    finally:
                        os.close(sub)
                elif entry.is_file(follow_symlinks=False) and readable('/'.join(where)):
                    if is_sidecar(name):
                        if installed:
                            continue
                        raise CopyError('A source file has a name reserved for records beside copied files.')
                    try:
                        '/'.join(where).encode('utf-8')
                        if len((name + '.md').encode('utf-8')) > 255:
                            raise ValueError
                    except (ValueError, UnicodeEncodeError):
                        raise CopyError('A file name is too long or cannot be used for its record.') from None
                    if len(items) >= MAX_FILES:
                        raise CopyError('This folder has too many files to keep a copy.')
                    items[where] = signature(entry.stat(follow_symlinks=False))
    walk(root, ())
    return items


def plan(source, support):
    with checked_root(source) as start, checked_root(support, private=True) as target:
        separate(start, target)
        items = inventory(start)
        return {'needed': sum(value[2] for value in items.values()), 'free': free_bytes(target), 'total': len(items)}


def copy_one(source, target, parts, expected, watch=lambda: None):
    parent = _walk(source, parts[:-1])
    try:
        dest = _walk(target, parts[:-1], create=True)
        try:
            name = parts[-1]
            flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
            with os.fdopen(os.open(name, flags, dir_fd=parent), 'rb') as original:
                info = os.fstat(original.fileno())
                if not stat.S_ISREG(info.st_mode) or signature(info) != expected:
                    raise CopyError('A file changed while MultiWell was copying it.')
                create = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
                sha, size = hashlib.sha256(), 0
                with os.fdopen(os.open(name, create, 0o600, dir_fd=dest), 'wb') as copied:
                    while block := original.read(CHUNK):
                        watch()
                        size += len(block)
                        sha.update(block)
                        copied.write(block)
                    copied.flush()
                    _fsync(copied.fileno())
                if size != expected[2] or signature(os.fstat(original.fileno())) != expected:
                    raise CopyError('A file changed while MultiWell was copying it.')
            digest = sha.hexdigest()
            if digest_at(dest, name, watch) != digest:
                raise CopyError('MultiWell could not verify a copied file.')
            _fsync(dest)
            return {'bytes': size, 'sha256': digest, 'sourceMtimeNs': expected[3],
                    'keptSignature': list(signature(stat_at(dest, name)))}
        finally:
            os.close(dest)
    finally:
        os.close(parent)


def checked_id(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise CopyError('Choose a copy issued by MultiWell.')
    return value


def check_names(items):
    # Two names that differ only by case or normalisation can collide on the copy's disk.
    def folded(parts):
        return tuple(unicodedata.normalize('NFC', name).casefold() for name in parts)

    seen = {}
    for parts in items:
        for i in range(1, len(parts) + 1):
            rel = parts[:i]
            unique = folded(rel)
            if seen.setdefault(unique, rel) != rel:
                raise CopyError('Some names in this folder collide in MultiWell storage.')
    if any(folded((*parts[:-1], parts[-1] + '.md')) in seen for parts in items):
        raise CopyError('A source folder has a name reserved for records beside copied files.')


def copy_folder(source, support, identifier, progress, watch=lambda: None):
    """Publish only a complete, fsynced, SHA-verified directory. The caller registers its identity."""
    identifier = checked_id(identifier)
    pending = '.pending-' + identifier
    with checked_root(source) as start, checked_root(support, private=True) as target:
        separate(start, target)
        items = inventory(start)
        if not items:
            raise CopyError('This folder has no supported files to copy.')
        needed = sum(value[2] for value in items.values())
        if needed > free_bytes(target):
            raise CopyError('There is not enough space to keep this copy.')
        check_names(items)
        with storage(support, create=True) as root:
            os.mkdir(pending, 0o700, dir_fd=root)
            try:
                envelope = _open_dir(pending, root, False)
                try:
                    mark(envelope, identifier)
                    files = _open_dir('files', envelope, True)
                    try:
                        records, bytes_done = {}, 0
                        progress({'files': 0, 'total': len(items), 'bytes': 0, 'needed': needed})
                        for parts, expected in items.items():
                            watch()
                            result = copy_one(start, files, parts, expected, watch)
                            records['/'.join(parts)] = result
                            bytes_done += result['bytes']
                            progress({'files': len(records), 'total': len(items), 'bytes': bytes_done, 'needed': needed})
                        if items != inventory(start):
                            raise CopyError('Files changed during the copy. Try again.')
                        with checked_root(source) as current_source:
                            separate(current_source, target)
                        write_json(envelope, RECEIPT, records)
                        _fsync(files)
                        info = os.fstat(files)
                    finally:
                        os.close(files)
                    _fsync(envelope)
                finally:
                    os.close(envelope)
                # Used only to prove that the publication is still under the checked storage root.
                with storage(support) as current:
                    if signature(os.fstat(current))[:2] != signature(os.fstat(root))[:2]:
                        raise CopyError('MultiWell storage changed during the copy.')
                try:
                    os.stat(identifier, dir_fd=root, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                else:
                    raise CopyError('MultiWell already holds a copy with this identifier.')
                watch()
                os.rename(pending, identifier, src_dir_fd=root, dst_dir_fd=root)
            except BaseException:
                clear_stage(root, pending)
                raise
            _fsync(root)
    return {'path': str(Path(support['path']) / ROOT / identifier / 'files'),
            'device': str(info.st_dev), 'inode': str(info.st_ino)}


def library_records(support):
    """Create the record folder for a new My library, under the app-owned copy root."""
    with storage(support) as root:
        fd = _open_dir('library-records', root, True)
        try:
            info = os.fstat(fd)
            require_private(info)
        finally:
            os.close(fd)
    return {'path': str(Path(support['path']) / ROOT / 'library-records'),
            'device': str(info.st_dev), 'inode': str(info.st_ino)}


@contextmanager
def verified_files(support, identifier, expected):
    with storage(support) as root:
        envelope = _open_dir(checked_id(identifier), root, False)
        try:
            require_private(os.fstat(envelope))
            files = _open_dir('files', envelope, False)
            try:
                info = os.fstat(files)
                require_private(info)
                if (str(info.st_dev), str(info.st_ino)) != (expected.get('device'), expected.get('inode')):
                    raise CopyError('The copy changed. Open its vault again.')
                if info.st_dev != os.fstat(root).st_dev or info.st_dev != os.fstat(envelope).st_dev:
                    raise CopyError('The copy is on a different disk from MultiWell storage.')
                yield root, envelope, files
            finally:
                os.close(files)
        finally:
            os.close(envelope)


def rebuild_entries(files, watch):
    records = {}
    for parts, expected in inventory(files, watch, installed=True).items():
        parent = storage_walk(files, parts[:-1])
        try:
            records['/'.join(parts)] = {'bytes': expected[2], 'sha256': digest_at(parent, parts[-1], watch),
                                         'keptSignature': list(expected), 'unverified': True}
        finally:
            os.close(parent)
    return records


@dataclass(frozen=True)
class Change:
    source: tuple
    kept: tuple | None
    edited: bool
    reused_aside: str | None = None


def aside_name(dest, parts, inventory, label):
    name = parts[-1]
    suffix = Path(name).suffix
    stem = name[:-len(suffix)] if suffix else name
    reserved = {unicodedata.normalize('NFC', part[len(parts) - 1]).casefold() for part in inventory
                if len(part) >= len(parts) and part[:len(parts) - 1] == parts[:-1]}
    for number in range(1, MAX_FILES):
        tag = f' ({label})' if number == 1 else f' ({label} {number})'
        available = 252 - len((tag + suffix).encode())
        clipped = stem.encode()[:max(0, available)].decode(errors='ignore')
        candidate = clipped + tag + suffix
        if (len(candidate.encode()) <= 252 and unicodedata.normalize('NFC', candidate).casefold() not in reserved
                and stat_at(dest, candidate) is None and stat_at(dest, candidate + '.md') is None):
            return candidate
    raise CopyError('MultiWell could not find an unused name for an edited file.')



def changed_items(start, files, items, receipt, watch, *, check_every_file=False):
    records = receipt.records
    changed = {}
    for parts, expected in items.items():
        watch()
        name = parts[-1]
        parent = _walk(start, parts[:-1])
        try:
            if signature(os.stat(name, dir_fd=parent, follow_symlinks=False)) != expected:
                raise CopyError('A file changed while MultiWell was reading it.')
            try:
                dest = storage_walk(files, parts[:-1])
            except FileNotFoundError:
                changed[parts] = Change(expected, None, False)
                continue
            try:
                try:
                    info = os.stat(name, dir_fd=dest, follow_symlinks=False)
                except FileNotFoundError:
                    info = None
                existing_aside = receipt.linked_asides.get(parts)
                if info is not None and (not stat.S_ISREG(info.st_mode) or (info.st_nlink != 1 and not existing_aside)):
                    raise CopyError('A kept file was replaced. MultiWell could not update it.')
                try:
                    beside = os.stat(name + '.md', dir_fd=dest, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                else:
                    if not stat.S_ISREG(beside.st_mode):
                        raise CopyError('A record location was replaced. MultiWell could not update the copy.')
                if info is None:
                    changed[parts] = Change(expected, None, False)
                    continue
                previous = records.get('/'.join(parts), {})
                kept_snapshot = signature(info)
                baseline = previous.get('sha256')
                cached = not check_every_file and previous.get('keptSignature') == list(kept_snapshot)
                kept_digest = baseline if cached else digest_at(dest, name, watch)
                known = baseline is not None and not previous.get('unverified')
                edited = existing_aside is not None or (known and kept_digest != baseline)
                source_changed = not known or (previous.get('bytes'), previous.get('sourceMtimeNs')) != (expected[2], expected[3])
                compare = check_every_file or (not edited and source_changed)
                differs = compare and digest_at(parent, name, watch) != kept_digest
                if edited or differs:
                    changed[parts] = Change(expected, kept_snapshot, edited or not known, existing_aside)
                elif source_changed or previous.get('keptSignature') != list(kept_snapshot):
                    records['/'.join(parts)] = {'sha256': kept_digest, 'bytes': expected[2], 'sourceMtimeNs': expected[3],
                                                  'keptSignature': list(kept_snapshot)}
            finally:
                os.close(dest)
        finally:
            os.close(parent)
    return changed


def update_plan(source, support, identifier, expected, watch=lambda: None):
    with (checked_root(source) as start, checked_root(support, private=True) as target,
          verified_files(support, identifier, expected) as (root, envelope, files)):
        separate(start, target)
        items = inventory(start, watch)
        check_names(items)
        receipt = update_receipt(envelope, files, identifier, watch, rebuild_entries)
        selected = changed_items(start, files, items, receipt, watch)
        return {'needed': sum(item.source[2] for item in selected.values()), 'free': free_bytes(files),
                'total': len(selected), 'keptBytes': _storage_walk(envelope, os.fstat(root).st_dev, watch=watch),
                **({'needsReceiptRepair': True} if receipt.rebuilt or (receipt.pending and (selected or not receipt.linked_asides)) else {})}


def install_update(stage, files, journal, identifier, parts, change, record, items):
    src = _walk(stage, parts[:-1])
    try:
        dest = storage_walk(files, parts[:-1], create=True)
        try:
            with record_lock(dest):
                return install_item(src, dest, journal, identifier, parts, change, record, items)
        finally:
            os.close(dest)
    finally:
        os.close(src)


def install_item(src, dest, journal, identifier, parts, change, record, items):
    name = parts[-1]
    found = stat_at(dest, name)
    if (signature(found) if found else None) != change.kept:
        raise CopyError('A kept file changed during the update. Try again.')
    previous_record = sidecar(dest, name)
    aside = change.reused_aside
    if aside is None and (change.edited or previous_record is not None):
        label = 'edited copy' if change.edited else 'previous copy'
        aside = aside_name(dest, parts, items, label)
    relative = '/'.join(parts)
    original_path = f'{identifier}/{relative}'
    saved_record = None if previous_record is None else rekey(
        previous_record, original_path, '/'.join((identifier, *parts[:-1], aside)),
    )
    old_digest = None if previous_record is None else digest_of(previous_record)
    replace_json(journal, journal_key(relative), {
        'path': relative, 'record': record, 'previous': change.kept, 'aside': aside, 'oldRecord': old_digest,
        'asideRecord': None if saved_record is None else digest_of(saved_record),
    })
    if saved_record is not None:
        write_sidecar(dest, aside, saved_record, None)
    found = stat_at(dest, name)
    if (signature(found) if found else None) != change.kept:
        raise CopyError('A kept file changed during the update. Try again.')
    if aside and found and found.st_nlink == 1:
        os.link(name, aside, src_dir_fd=dest, dst_dir_fd=dest, follow_symlinks=False)
        _fsync(dest)
    os.replace(name, name, src_dir_fd=src, dst_dir_fd=dest)
    _fsync(dest)
    write_sidecar(dest, name, fresh_record(original_path, record['sha256']), old_digest)
    record['keptSignature'] = list(signature(stat_at(dest, name)))
    return record, '/'.join((*parts[:-1], aside)) if aside else None


def repair_sidecars(files, repairs, watch):
    for parts, (raw, base) in repairs.items():
        watch()
        dest = storage_walk(files, parts[:-1])
        try:
            with record_lock(dest):
                write_sidecar(dest, parts[-1], raw, base)
        finally:
            os.close(dest)


def update_copy(source, support, identifier, expected, progress, watch=lambda: None, *, check_every_file=False):
    """Stage changes first. Each installed path always holds its old file or a verified replacement."""
    stage_id = token_hex(16)
    pending = '.pending-' + stage_id
    with (checked_root(source) as start, checked_root(support, private=True) as target,
          verified_files(support, identifier, expected) as (root, envelope, files)):
        separate(start, target)
        items = inventory(start, watch)
        check_names(items)
        receipt = update_receipt(envelope, files, identifier, watch, rebuild_entries)
        selected = changed_items(start, files, items, receipt, watch, check_every_file=check_every_file)
        records = receipt.records
        needed = sum(item.source[2] for item in selected.values())
        if needed > free_bytes(files):
            raise CopyError('There is not enough space to update this copy.')
        progress({'files': 0, 'total': len(selected), 'bytes': 0, 'needed': needed})
        watch()
        if receipt.pending or receipt.rebuilt:
            repair_sidecars(files, receipt.sidecar_repairs, watch)
            # Preserve any reconstructed entries before a new intent can replace the old one.
            replace_json(envelope, RECEIPT, records)
        if not selected:
            if receipt.pending and not receipt.linked_asides:
                clear_stage(envelope, JOURNAL)
            return receipt.installed_asides
        kept_aside = receipt.installed_asides
        staged = {}
        os.mkdir(pending, 0o700, dir_fd=root)
        try:
            stage = _open_dir(pending, root, False)
            try:
                mark(stage, stage_id)
                bytes_done = 0
                for count, (parts, original) in enumerate(selected.items(), 1):
                    watch()
                    result = copy_one(start, stage, parts, original.source, watch)
                    staged[parts] = result
                    bytes_done += result['bytes']
                    progress({'files': count, 'total': len(selected), 'bytes': bytes_done, 'needed': needed})
                if inventory(start, watch) != items:
                    raise CopyError('Files changed during the update. Try again.')
                with checked_root(source) as current_source, verified_files(support, identifier, expected):
                    separate(current_source, target)
                    watch()
                    journal = _open_dir(JOURNAL, envelope, True)
                    try:
                        if fd_identity(journal)[0] != fd_identity(envelope)[0]:
                            raise CopyError('MultiWell could not verify the update receipt.')
                        for parts, change in selected.items():
                            watch()
                            record, aside = install_update(stage, files, journal, identifier, parts, change, staged[parts], items)
                            records['/'.join(parts)] = record
                            if aside:
                                kept_aside.append(aside)
                        replace_json(envelope, RECEIPT, records)
                    finally:
                        os.close(journal)
                    if receipt.linked_asides.keys() <= selected.keys():
                        clear_stage(envelope, JOURNAL)
            finally:
                os.close(stage)
        finally:
            clear_stage(root, pending)
            _fsync(root)
        return kept_aside


def require_current_envelope(root, name, envelope):
    info = stat_at(root, name)
    if not info or (info.st_dev, info.st_ino) != fd_identity(envelope):
        raise CopyError('A kept folder moved while MultiWell was reading it.')


def purge_envelope(root, name, envelope, marker_id, *, required_marker=None, confirmed_removal=False):
    device = os.fstat(root).st_dev
    require_current_envelope(root, name, envelope)
    _storage_walk(envelope, device, deleting=True)
    if confirmed_removal:
        mark(envelope, marker_id, REMOVAL)
    markers = {marker: marker_contents(envelope, marker_id, marker)
               for marker in (MARKER, REMOVAL) if marked(envelope, marker_id, marker)}
    if required_marker and required_marker not in markers:
        raise CopyError('The kept folder ownership marker changed during cleanup.')
    _storage_walk(envelope, device, deleting=True, remove=True, preserve=markers)
    require_current_envelope(root, name, envelope)
    deleted = []
    try:
        for marker in sorted(markers):
            os.unlink(marker, dir_fd=envelope)
            deleted.append(marker)
        os.rmdir(name, dir_fd=root)
    except OSError:
        for marker in deleted:
            mark(envelope, marker_id, marker, contents=markers[marker])
        raise
    _fsync(root)


def clear_stage(root, pending):
    try:
        stage = _open_dir(pending, root, False)
    except FileNotFoundError:
        return
    try:
        require_private(os.fstat(stage))
        identifier = pending.removeprefix('.pending-')
        if pending.startswith('.pending-') and not marked(stage, identifier):
            return
        purge_envelope(root, pending, stage, identifier, required_marker=MARKER if pending.startswith('.pending-') else None)
    finally:
        os.close(stage)


def _storage_walk(fd, device, *, deleting=False, remove=False, depth=0, watch=lambda: None, preserve=()):
    """Stay on the storage device, opening only real directories. Links are leaves."""
    if depth > MAX_DEPTH + 3 or os.fstat(fd).st_dev != device:
        raise CopyError('A kept folder could not be verified inside MultiWell storage.')
    total = 0
    for name in os.listdir(fd):
        watch()
        if name in preserve:
            continue
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            child = _open_dir(name, fd, False)
            try:
                if signature(os.fstat(child))[:2] != signature(info)[:2]:
                    raise CopyError('A kept folder moved while MultiWell was reading it.')
                total += _storage_walk(child, device, deleting=deleting, remove=remove, depth=depth + 1, watch=watch)
            finally:
                os.close(child)
            if remove:
                os.rmdir(name, dir_fd=fd)
        else:
            if stat.S_ISREG(info.st_mode):
                if deleting and info.st_nlink != 1:
                    raise CopyError('A kept file is shared with another path. MultiWell could not remove it safely.')
                total += info.st_size
            if remove:
                os.unlink(name, dir_fd=fd)
    return total


def remove_copy(support, identifier, expected, *, check_only=False):
    with verified_files(support, identifier, expected) as (root, envelope, _):
        if check_only:
            _storage_walk(envelope, os.fstat(root).st_dev, deleting=True)
        else:
            purge_envelope(root, identifier, envelope, identifier, confirmed_removal=True)


def clear_registered_notes(root, registered):
    cleared = []
    for identifier in sorted(registered):
        if not ID.fullmatch(identifier):
            continue
        try:
            envelope = _open_dir(identifier, root, False)
        except (OSError, RecordError):
            continue
        try:
            require_private(os.fstat(envelope))
            if fd_identity(envelope)[0] != fd_identity(root)[0]:
                continue
            os.unlink(REMOVAL, dir_fd=envelope)
            _fsync(envelope)
            cleared.append(identifier)
        except (OSError, CopyError):
            continue
        finally:
            os.close(envelope)
    return cleared


def sweep_unregistered(support, registered):
    removed, cleared = [], []
    # A valid store and an absent registration are necessary, but do not prove a complete copy can be deleted.
    try:
        with storage(support) as root:
            cleared = clear_registered_notes(root, registered)
            for name in sorted(os.listdir(root)):
                identifier = name.removeprefix('.pending-')
                if not ID.fullmatch(identifier) or identifier in registered:
                    continue
                try:
                    envelope = _open_dir(name, root, False)
                except (OSError, RecordError):
                    continue
                try:
                    require_private(os.fstat(envelope))
                    marker = MARKER if name.startswith('.pending-') else REMOVAL
                    if not marked(envelope, identifier, marker):
                        continue
                    purge_envelope(root, name, envelope, identifier, required_marker=marker)
                    removed.append(name)
                except (OSError, RecordError, CopyError):
                    continue  # a refused envelope stays visible to Storage
                finally:
                    os.close(envelope)
    except FileNotFoundError:
        pass
    return {'removed': removed, 'cleared': cleared}


def _measure_storage(fd, device, budget, shared, parts=()):
    """Measure one envelope, without following links or going beyond the reporting budget."""
    if len(parts) > MAX_DEPTH + 3 or os.fstat(fd).st_dev != device:
        raise CopyError('A kept folder could not be verified inside MultiWell storage.')
    logical = allocated = items = 0
    with os.scandir(fd) as listed:
        for entry in listed:
            if next(budget, None) is None:
                raise CopyError('The kept folder inventory could not be measured within the scan limit.')
            info = entry.stat(follow_symlinks=False)
            where = (*parts, entry.name)
            if stat.S_ISDIR(info.st_mode):
                child = _open_dir(entry.name, fd, False)
                try:
                    if fd_identity(child) != (info.st_dev, info.st_ino):
                        raise CopyError('A kept folder moved while MultiWell was reading it.')
                    child_logical, child_allocated, child_items = _measure_storage(child, device, budget, shared, where)
                finally:
                    os.close(child)
                logical += child_logical
                allocated += child_allocated
                items += child_items
            elif stat.S_ISREG(info.st_mode):
                logical += info.st_size
                identity = (info.st_dev, info.st_ino)
                if info.st_nlink == 1 or identity not in shared:
                    allocated += info.st_blocks * 512
                if info.st_nlink != 1:
                    shared.add(identity)
                if (parts and parts[0] == 'files' and not is_sidecar(entry.name)
                        and not any(name.startswith('.') or _is_reserved(name) for name in where[1:])
                        and readable('/'.join(where[1:]))):
                    items += 1
    return logical, allocated, items


def storage_folders(support):
    """Inventory on disk, including copies the vault store no longer knows about."""
    result = []
    budget = iter(range(MAX_STORAGE_ENTRIES))
    with checked_root(support, private=True):
        try:
            with storage(support) as root:
                device = os.fstat(root).st_dev
                for identifier in sorted(os.listdir(root)):
                    if identifier == 'library-records':
                        continue
                    info = stat_at(root, identifier)
                    if info is None or not stat.S_ISDIR(info.st_mode):
                        continue
                    try:
                        envelope = _open_dir(identifier, root, False)
                    except (OSError, RecordError):
                        result.append({'id': identifier, 'bytes': None, 'device': None, 'inode': None, 'marked': False})
                        continue
                    try:
                        bytes_used = disk_bytes = item_count = info = None
                        identifier_on_marker = identifier.removeprefix('.pending-')
                        owned = False
                        shared = set()
                        if fd_identity(envelope)[0] == device:
                            try:
                                bytes_used, disk_bytes, item_count = _measure_storage(envelope, device, budget, shared)
                            except (OSError, RecordError, CopyError):
                                pass
                            try:
                                files = _open_dir('files', envelope, False)
                            except (OSError, RecordError):
                                pass
                            else:
                                try:
                                    info = os.fstat(files)
                                finally:
                                    os.close(files)
                            owned = bool(ID.fullmatch(identifier_on_marker) and marked(envelope, identifier_on_marker))
                        result.append({'id': identifier, 'bytes': bytes_used,
                                       'diskBytes': disk_bytes, 'itemCount': item_count if info else None,
                                       'device': str(info.st_dev) if info else None,
                                       'inode': str(info.st_ino) if info else None,
                                       'marked': owned,
                                       **({'cleanupBlocked': 'shared-file'} if shared else {})})
                    finally:
                        os.close(envelope)
        except FileNotFoundError:
            pass
    return result


class CopyJobs:
    """At most one owned copy in the engine. Polling never admits a new path."""

    def __init__(self):
        self.lock = threading.Lock()
        self.id = None
        self.reply = {}
        self.cancelled = threading.Event()
        self.thread = None
        self.closed = False

    def start(self, source, support, identifier, kept=None, *, check_every_file=False):
        cancelled = threading.Event()

        def update(values):
            with self.lock:
                self.reply.update(values)

        def watch():
            if cancelled.is_set():
                raise CopyError('The copy was paused. Resume to start the copy again.')

        def work():
            try:
                if kept is None:
                    result = copy_folder(source, support, identifier, update, watch)
                    update({'state': 'complete', 'copy': result})
                else:
                    copy_id, expected = kept
                    aside = update_copy(source, support, copy_id, expected, update, watch, check_every_file=check_every_file)
                    update({'state': 'complete', 'keptAside': aside, 'checkMode': 'every-file' if check_every_file else 'quick'})
            except CopyError as error:
                update({'state': 'failed', 'detail': str(error)})
            except Exception:
                update({'state': 'failed', 'detail': 'MultiWell could not keep this copy. Check the folders and free space, then try again.'})

        with self.lock:
            if self.closed:
                raise CopyError('MultiWell is closing.')
            if self.reply.get('state') == 'copying':
                raise CopyError('A copy is already in progress.')
            self.id = checked_id(identifier)
            self.reply = {'state': 'copying'}
            self.cancelled = cancelled
            self.thread = threading.Thread(target=work, daemon=True, name='multiwell-kept-copy')
            self.thread.start()

    def close(self, timeout=5):
        """Stop the copy between files, or between blocks of one, and wait while it clears its stage.

        A copy stuck on a disk past the timeout stays cancelled and ends with the process. The next
        engine's sweep removes its stage; the next update replays its journal."""
        with self.lock:
            self.closed = True
            self.cancelled.set()
            thread = self.thread
        if thread is not None:
            thread.join(timeout)

    def pause(self, identifier):
        with self.lock:
            if self.id != identifier or self.reply.get('state') != 'copying':
                raise CopyError('This copy is no longer in progress.')
            self.cancelled.set()

    def status(self, identifier):
        with self.lock:
            if self.id != identifier:
                raise CopyError('This copy is no longer in progress.')
            return dict(self.reply)


jobs = CopyJobs()

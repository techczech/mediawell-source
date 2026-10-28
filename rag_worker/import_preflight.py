"""Bounded, read-only selection analysis. Suffix counts are not decoded media."""
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import time
import unicodedata
import zipfile

from .desktop_config import DesktopError
from .desktop_import import MEDIA, MAX_FILES, MAX_ZIP_BYTES, MAX_MEMBER_BYTES
from .media_sources import IMAGE_SUFFIXES, MAX_IMAGE_BYTES
from .storage import DATA

MAX_ENTRIES = 50000
MAX_DIRECTORY_BYTES = 16 * 1024**2
AUDIO = {'.mp3', '.wav', '.m4a', '.flac', '.ogg', '.aac'}


def real_path(path):
    return path.is_absolute() and not any(p.is_symlink() for p in (path, *path.parents))


def zip_members(source):
    """Bound the central directory before Python materialises its entry list."""
    with Path(source).open('rb') as stream:
        end = zipfile._EndRecData(stream)
    if (end is None or end[zipfile._ECD_ENTRIES_TOTAL] > MAX_FILES
            or end[zipfile._ECD_SIZE] > MAX_DIRECTORY_BYTES):
        raise DesktopError('ZIP exceeds directory or 10,000-entry limits. Select a smaller archive.')
    with zipfile.ZipFile(source) as archive:
        members = archive.infolist()
    if len(members) > MAX_FILES or sum(m.file_size for m in members) > MAX_ZIP_BYTES:
        raise DesktopError('ZIP exceeds 10,000 entries or 100 GB unpacked. Select a smaller archive.')
    seen = set()
    for member in members:
        name = member.filename
        path = PurePosixPath(name)
        kind = stat.S_IFMT(member.external_attr >> 16)
        canonical = unicodedata.normalize('NFC', str(path)).casefold().rstrip('/')
        if (not name or '\x00' in name or '\\' in name or path.is_absolute() or '..' in path.parts
                or any(':' in part for part in path.parts) or canonical in seen
                or kind not in {0, stat.S_IFREG, stat.S_IFDIR} or member.flag_bits & 1
                or member.file_size > MAX_MEMBER_BYTES
                or member.file_size > max(member.compress_size, 1) * 1000):
            raise DesktopError('ZIP contains unsafe or unsupported entries. Select original media files.')
        seen.add(canonical)
    return members


def destination_free(destination=DATA):
    path = Path(destination)
    while not path.exists() and path != path.parent:
        path = path.parent
    try:
        return shutil.disk_usage(path)[2]
    except OSError:
        return None


def require_staging_space(required, destination=DATA):
    free = destination_free(destination)
    if required and (free is None or free < required):
        raise DesktopError('ZIP staging needs more known free space in app data. Free space or select original files instead.')
    return free


def analyse_sources(paths, *, destination=DATA, cancelled=lambda: False):
    result = dict(counts=dict(audio=0, video=0, image=0), logical_bytes=0, staging_bytes=0,
                  unsupported=0, rejected=0, complete=True, can_review=False, issues=[],
                  available_bytes=destination_free(destination), entries_checked=0,
                  limits=dict(candidates=MAX_FILES, zip_bytes=MAX_ZIP_BYTES, member_bytes=MAX_MEMBER_BYTES))
    deadline = time.monotonic() + 5
    seen = set()
    blocked = False

    def issue(name, reason):
        if len(result['issues']) < 20:
            result['issues'].append(dict(name=Path(name).name[:200], reason=reason))

    def budget():
        if cancelled() or result['entries_checked'] >= MAX_ENTRIES or time.monotonic() > deadline:
            result['complete'] = False
            raise StopIteration
        result['entries_checked'] += 1

    def candidate(name, size, staged=False):
        suffix = Path(name).suffix.lower()
        if suffix not in MEDIA:
            result['unsupported'] += 1
            return
        if suffix in IMAGE_SUFFIXES and size > MAX_IMAGE_BYTES:
            result['rejected'] += 1
            issue(name, 'Image exceeds the current image size limit.')
            return
        kind = 'image' if suffix in IMAGE_SUFFIXES else 'audio' if suffix in AUDIO else 'video'
        result['counts'][kind] += 1
        result['logical_bytes'] += size
        if staged:
            result['staging_bytes'] += size
        if sum(result['counts'].values()) > MAX_FILES:
            result['complete'] = False
            issue(name, '10,000 candidate limit reached. Select a smaller folder.')
            raise StopIteration

    def visit(path, depth=0, top=False):
        nonlocal blocked
        budget()
        if str(path) in seen:
            return
        seen.add(str(path))
        try:
            info = path.lstat()
            if not real_path(path) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise ValueError('Links and special files are not imported. Select original media files.')
            if stat.S_ISDIR(info.st_mode):
                if depth >= 64:
                    result['complete'] = False
                    issue(path, 'Folder nesting limit reached. Select a subfolder.')
                    return
                with os.scandir(path) as entries:
                    for entry in entries:
                        visit(Path(entry.path), depth + 1)
            elif top and path.suffix.lower() == '.zip':
                try:
                    members = zip_members(path)
                    # Every supported entry is extracted, including one deep review may reject.
                    result['staging_bytes'] += sum(m.file_size for m in members if not m.is_dir() and Path(m.filename).suffix.lower() in MEDIA)
                    for member in members:
                        budget()
                        if not member.is_dir():
                            candidate(member.filename, member.file_size)
                except (DesktopError, zipfile.BadZipFile, OSError) as error:
                    blocked = True
                    result['rejected'] += 1
                    issue(path, str(error) if isinstance(error, DesktopError) else 'ZIP directory could not be read. Select original media files.')
            else:
                candidate(path.name, info.st_size)
        except (OSError, ValueError) as error:
            result['rejected'] += 1
            issue(path, str(error) if isinstance(error, ValueError) else 'Source metadata is unreadable. Check permissions and select it again.')

    try:
        for value in paths:
            visit(Path(value), top=True)
    except StopIteration:
        issue('', 'Analysis is incomplete; counts and bytes are at least the values shown. Select fewer files or a subfolder.')
    if result['staging_bytes'] and (result['available_bytes'] is None or result['staging_bytes'] > result['available_bytes']):
        blocked = True
        issue('', 'ZIP staging requires known sufficient free space in app data. Free space or select original files.')
    result['can_review'] = result['complete'] and not blocked and sum(result['counts'].values()) > 0
    return result

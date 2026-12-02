"""Read-only source import with content identity and bounded standard-ZIP copies."""
import hashlib
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import tempfile
import unicodedata
import zipfile

from .desktop_config import DesktopError, private_json, read_json
from .ingestion import probe
from .storage import DATA, database, initialise
from .media_sources import IMAGE_SUFFIXES, MAX_IMAGE_BYTES, image_info, source_matches

MEDIA = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mp3", ".wav", ".m4a", ".flac", ".ogg", ".aac"} | IMAGE_SUFFIXES
MAX_FILES = 10000
MAX_ZIP_BYTES = 100 * 1024**3
MAX_MEMBER_BYTES = 32 * 1024**3
EXTRACTION_MANIFEST = ".archive-extraction.json"


def cleanup_extractions():
    """Remove only manifest-owned copies absent from the catalogue, including interrupted imports."""
    root = DATA / "imports"
    if not root.is_dir():
        return
    with database() as db:
        referenced = {row[0] for row in db.execute("SELECT path FROM recordings")}
    for directory in root.iterdir():
        if directory.is_symlink() or not directory.is_dir() or not directory.name.startswith(("extract-", ".extract-")):
            continue
        marker = directory / EXTRACTION_MANIFEST
        manifest = read_json(marker, {})
        if not isinstance(manifest, dict):
            continue
        names = manifest.get("files", [])
        if manifest.get("format") != "archive-search-extraction/1" or not isinstance(names, list) or len(names) > MAX_FILES:
            continue
        if any(not isinstance(name, str) or not name or PurePosixPath(name).is_absolute()
               or ".." in PurePosixPath(name).parts or "\\" in name for name in names):
            continue
        copies = [directory / name for name in names]
        for path in copies:
            if str(path) not in referenced:
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
        parents = {p for path in copies for p in path.parents if directory == p or directory in p.parents}
        for parent in sorted(parents, key=lambda p: len(p.parts), reverse=True):
            if parent != directory:
                try:
                    parent.rmdir()
                except OSError:
                    pass
        if not any(str(path) in referenced or path.exists() or path.is_symlink() for path in copies):
            try:
                marker.unlink(missing_ok=True)
                directory.rmdir()
            except OSError:
                pass


def extract_standard_zip(source, cancelled=lambda: False):
    """Never extract links, device files, traversal paths, encrypted or bomb members."""
    from .import_preflight import zip_members, require_staging_space
    members_checked = zip_members(source)
    require_staging_space(sum(m.file_size for m in members_checked if not m.is_dir() and Path(m.filename).suffix.lower() in MEDIA))
    root = DATA / "imports"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    staging = Path(tempfile.mkdtemp(prefix=".extract-", dir=root))
    try:
        with zipfile.ZipFile(source) as archive:
            members = archive.infolist()
            if len(members) > MAX_FILES or sum(x.file_size for x in members) > MAX_ZIP_BYTES:
                raise DesktopError("ZIP exceeds import limits. Select recording files or a smaller archive.")
            seen = set()
            for member in members:
                name = member.filename
                path = PurePosixPath(name)
                mode = member.external_attr >> 16
                kind = stat.S_IFMT(mode)
                canonical = unicodedata.normalize("NFC", str(path)).casefold().rstrip("/")
                if (not name or "\x00" in name or "\\" in name or path.is_absolute() or ".." in path.parts
                        or any(":" in part for part in path.parts) or canonical in seen
                        or kind not in {0, stat.S_IFREG, stat.S_IFDIR} or member.flag_bits & 1
                        or member.file_size > MAX_MEMBER_BYTES
                        or member.file_size > max(member.compress_size, 1) * 1000):
                    raise DesktopError("ZIP contains unsafe or unsupported entries. Select the original recording files.")
                seen.add(canonical)
            private_json(staging / EXTRACTION_MANIFEST, {"format": "archive-search-extraction/1",
                         "files": [m.filename for m in members if not m.is_dir() and Path(m.filename).suffix.lower() in MEDIA]})
            copied = []
            for member in members:
                if cancelled():
                    raise InterruptedError()
                if member.is_dir() or Path(member.filename).suffix.lower() not in MEDIA:
                    continue
                dest = staging / member.filename
                dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                written = 0
                with archive.open(member) as src, dest.open("xb") as out:
                    while block := src.read(1024 * 1024):
                        if cancelled():
                            raise InterruptedError()
                        written += len(block)
                        if written > member.file_size or written > MAX_MEMBER_BYTES:
                            raise DesktopError("ZIP exceeds import limits. Select the original recording files.")
                        out.write(block)
                if written != member.file_size:
                    raise zipfile.BadZipFile()
                copied.append(dest.relative_to(staging))
        # A random private destination prevents collisions and never overwrites a prior import.
        final = root / staging.name.removeprefix(".")
        staging.rename(final)
        return [final / name for name in copied]
    except Exception:
        shutil.rmtree(staging, ignore_errors=True)
        raise


def import_sources(paths, update=lambda **_: None, cancelled=lambda: False, *, preview=False, expected=None):
    initialise()
    try:
        return _import_sources(paths, update, cancelled, preview, expected)
    finally:
        cleanup_extractions()


def _import_sources(paths, update, cancelled, preview, expected):
    report = {"imported": 0, "duplicate": 0, "repaired": 0, "rejected": 0, "errors": [], "items": []}
    prepared = []
    seen = set()
    candidates = []

    def reject(path, reason):
        report["rejected"] += 1
        if len(report["errors"]) < 100:
            report["errors"].append({"name": Path(path).name[:200], "reason": reason})

    for value in paths:
        path = Path(value)
        if not path.is_absolute() or path.is_symlink() or not path.exists():
            reject(path, "Source is missing or is a link. Select the original recording again.")
            continue
        if path.is_dir():
            for parent, dirs, files in os.walk(path, followlinks=False):
                dirs[:] = sorted(d for d in dirs if not (Path(parent) / d).is_symlink())
                for name in sorted(files):
                    source = Path(parent) / name
                    if source.suffix.lower() in MEDIA and not source.is_symlink():
                        candidates.append(source)
                        if len(candidates) > MAX_FILES:
                            raise DesktopError("Import exceeds 10,000 recordings. Select a smaller folder.")
        elif path.suffix.lower() == ".zip":
            try:
                candidates.extend(extract_standard_zip(path, cancelled))
            except InterruptedError:
                raise
            except Exception:
                reject(path, "ZIP is damaged, unsafe or exceeds limits. Select original recordings or a standard ZIP.")
        else:
            candidates.append(path)
        if len(candidates) > MAX_FILES:
            raise DesktopError("Import exceeds 10,000 recordings. Select fewer sources.")

    for n, path in enumerate(candidates):
        if cancelled():
            break
        update(state="importing", phase="hashing", completed=n, queued=len(candidates), import_report=report)
        if path.suffix.lower() not in MEDIA or path.is_symlink() or not path.is_file():
            reject(path, "Unsupported source. Select audio, video or a raster image.")
            continue
        try:
            before = path.stat()
            if path.suffix.lower() in IMAGE_SUFFIXES and before.st_size > MAX_IMAGE_BYTES:
                raise ValueError()
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                while block := stream.read(4 * 1024 * 1024):
                    if cancelled():
                        raise InterruptedError()
                    digest.update(block)
            sha = digest.hexdigest()
            update(state="importing", phase="validating", completed=n, queued=len(candidates), import_report=report)
            if path.suffix.lower() in IMAGE_SUFFIXES:
                info = image_info(path, expected_sha=sha)
            else:
                duration, video, audio = probe(path)
                if not (video or audio):
                    raise ValueError()
                import mimetypes
                info = dict(duration=duration, has_video=video, has_audio=audio,
                            media_kind="video" if video else "audio", width=None, height=None,
                            mime_type=mimetypes.guess_type(path)[0] or "application/octet-stream",
                            size_bytes=before.st_size)
            after = path.stat()
            if (before.st_size, before.st_mtime_ns, before.st_ino) != (after.st_size, after.st_mtime_ns, after.st_ino):
                raise ValueError()
            with database() as db:
                exists = db.execute("SELECT id,path FROM recordings WHERE sha256=?", (sha,)).fetchone()
            duplicate = bool(exists) or sha in seen
            repair = (bool(exists) and sha not in seen and exists["path"] != str(path.resolve())
                      and not source_matches(exists["path"], sha, recording_id=exists["id"]))
            item = dict(id=exists["id"] if exists else sha[:32], sha256=sha, name=path.name,
                        action="repair" if repair else "duplicate" if duplicate else "import", **info)
            report["items"].append(item)
            prepared.append((path.resolve(), item))
            seen.add(sha)
            report["duplicate" if duplicate else "imported"] += 1
            report["repaired"] += int(repair)
        except InterruptedError:
            break
        except Exception:
            reject(path, "Source could not be read or decoded. Check the source and retry.")
    if expected is not None and (report["items"] != expected["items"] or report["errors"] != expected["errors"]):
        raise DesktopError("Sources or catalogue changed after confirmation. Review the import again.")
    if not preview and not cancelled():
        # Validate the complete plan before writing any catalogue rows. No inference
        # starts here; each imported source remains pending until Process is chosen.
        with database() as db:
            for path, item in prepared:
                if item["action"] == "repair":
                    db.execute("UPDATE recordings SET path=?,error=NULL WHERE id=?", (str(path), item["id"]))
                elif item["action"] == "import":
                    db.execute("""INSERT INTO recordings
                        (id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,width,height,mime_type,size_bytes)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                        (item["id"], path.stem, str(path), item["sha256"], item["duration"], item["has_video"],
                         path.name, item["has_audio"], item["media_kind"], item["width"], item["height"], item["mime_type"], item["size_bytes"]))
    elif not preview:
        report["imported"] = report["duplicate"] = report["repaired"] = 0
    update(state="paused" if cancelled() else "idle", phase="import", completed=sum(report[k] for k in ("imported", "duplicate", "rejected")),
           queued=len(candidates), import_report=report)
    return report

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

MEDIA = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mp3", ".wav", ".m4a", ".flac", ".ogg", ".aac"}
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
            marker.unlink(missing_ok=True)
            try:
                directory.rmdir()
            except OSError:
                pass


def extract_standard_zip(source, cancelled=lambda: False):
    """Never extract links, device files, traversal paths, encrypted or bomb members."""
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


def import_sources(paths, update=lambda **_: None, cancelled=lambda: False):
    initialise()
    try:
        return _import_sources(paths, update, cancelled)
    finally:
        cleanup_extractions()


def _import_sources(paths, update, cancelled):
    report = {"imported": 0, "duplicate": 0, "rejected": 0, "errors": []}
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
        if path.suffix.lower() not in MEDIA or path.is_symlink():
            reject(path, "Unsupported source. Select a video or audio recording.")
            continue
        try:
            before = path.stat()
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                while block := stream.read(4 * 1024 * 1024):
                    if cancelled():
                        raise InterruptedError()
                    digest.update(block)
            sha = digest.hexdigest()
            with database() as db:
                exists = db.execute("SELECT id,path FROM recordings WHERE sha256=?", (sha,)).fetchone()
            if exists:
                # Reselecting a moved source repairs its catalogue location without reindexing.
                if not Path(exists["path"]).is_file():
                    with database() as db:
                        db.execute("UPDATE recordings SET path=?,error=NULL WHERE id=?", (str(path.resolve()), exists["id"]))
                report["duplicate"] += 1
                continue
            update(state="importing", phase="validating", completed=n, queued=len(candidates), import_report=report)
            duration, video, audio = probe(path)
            after = path.stat()
            if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns) or not (video or audio):
                raise ValueError()
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio) VALUES(?,?,?,?,?,?,?,?)",
                           (sha[:32], path.stem, str(path.resolve()), sha, duration, video, path.name, audio))
            report["imported"] += 1
        except InterruptedError:
            break
        except Exception:
            reject(path, "Recording could not be read or decoded. Check the source and retry.")
    update(state="paused" if cancelled() else "idle", phase="import", completed=sum(report[k] for k in ("imported", "duplicate", "rejected")),
           queued=len(candidates), import_report=report)
    return report

"""Recover stored streaming-ZIP entries without a central directory; never modify source.

Only entries with matching descriptor size and CRC are published. Original names are
metadata, never destination paths. This deliberately rejects compressed/encrypted ZIPs.
"""
import argparse
import hashlib
import json
import mmap
import os
from pathlib import Path
import struct
import tempfile
import zlib


def recover(source: Path, destination: Path) -> dict:
    os.umask(0o077)
    destination.mkdir(parents=True, exist_ok=True)
    output = destination.parent / "manifest-recovered-recordings.json"
    if output.is_symlink() or output.resolve() == source.resolve() or (output.exists() and os.path.samefile(output, source)):
        raise ValueError("Manifest destination aliases an existing source or symlink")
    report = {"source": str(source.resolve()), "source_bytes": source.stat().st_size,
              "entries": [], "errors": [], "original_unchanged": True}
    before = source.stat()
    with source.open("rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as data:
        report["source_sha256"] = hashlib.sha256(data).hexdigest()
        offset = 0
        while offset + 30 <= len(data) and data[offset:offset + 4] == b"PK\x03\x04":
            fields = struct.unpack_from("<4s5H3I2H", data, offset)
            flags, compression, name_len, extra_len = fields[2], fields[3], fields[-2], fields[-1]
            name_end = offset + 30 + name_len
            name = data[offset + 30:name_end].decode("utf-8" if flags & 0x800 else "cp437")
            start = name_end + extra_len
            if compression != 0 or flags & 1 or not flags & 8:
                raise ValueError(f"Unsupported ZIP record at offset {offset}")
            scan = start
            found = None
            while True:
                marker = data.find(b"PK\x07\x08", scan)
                if marker < 0:
                    break
                size = marker - start
                for fmt, width in (("<IQQ", 24), ("<III", 16)):
                    if marker + width > len(data):
                        continue
                    crc, packed, unpacked = struct.unpack_from(fmt, data, marker + 4)
                    end = marker + width
                    if packed == unpacked == size and (end == len(data) or data[end:end+4] in (b"PK\x03\x04", b"PK\x01\x02")):
                        candidate_crc = 0
                        for pos in range(start, marker, 8 * 1024 * 1024):
                            candidate_crc = zlib.crc32(data[pos:min(pos+8*1024*1024, marker)], candidate_crc)
                        if candidate_crc == crc:
                            found = (marker, end, crc)
                            break
                if found:
                    break
                scan = marker + 4
            if not found:
                report["errors"].append({"offset": offset, "reason": "No complete matching data descriptor"})
                break
            marker, end, expected_crc = found
            crc = 0
            digest = hashlib.sha256()
            identity = hashlib.sha256(f"{report['source_sha256']}:{offset}:{name}".encode()).hexdigest()[:20]
            suffix = Path(name).suffix.lower()
            target = destination / (identity + (suffix if suffix in (".mp4", ".vtt", ".srt", ".wav", ".m4a") else ".bin"))
            is_dir = name.endswith("/")
            out = None if is_dir else tempfile.NamedTemporaryFile(mode="wb", prefix=identity+"-", suffix=".partial", dir=destination, delete=False)
            temporary = Path(out.name) if out else None
            try:
                for pos in range(start, marker, 8 * 1024 * 1024):
                    block = data[pos:min(pos + 8 * 1024 * 1024, marker)]
                    crc = zlib.crc32(block, crc)
                    digest.update(block)
                    if out:
                        out.write(block)
            except BaseException:
                if out:
                    out.close()
                    temporary.unlink(missing_ok=True)
                raise
            finally:
                if out:
                    out.close()
            if crc != expected_crc:
                temporary.unlink(missing_ok=True)
                report["errors"].append({"offset": offset, "reason": "CRC mismatch"})
            elif not is_dir:
                sha = digest.hexdigest()
                if target.exists():
                    # Existing recovered files are never silently overwritten.
                    with target.open("rb") as existing:
                        existing_sha = hashlib.file_digest(existing, "sha256").hexdigest()
                    if existing_sha != sha:
                        raise ValueError("Recovered destination conflicts with existing data")
                    temporary.unlink()
                else:
                    # Hard linking is an atomic no-overwrite publication on this filesystem.
                    os.link(temporary, target)
                    temporary.unlink()
                report["entries"].append({"id": identity, "name": name, "path": str(target.resolve()),
                                          "bytes": marker - start, "sha256": sha, "crc32": f"{crc:08x}",
                                          "zip_offset": offset, "verified": True})
            offset = end
        report["scanned_bytes"] = offset
        report["has_central_directory"] = data[offset:offset+4] == b"PK\x01\x02"
    after = source.stat()
    if (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise RuntimeError("Source changed during recovery")
    if output.exists():
        if json.loads(output.read_text()) != report:
            raise ValueError("Existing recovery manifest conflicts; preserve it and choose another destination")
    else:
        with tempfile.NamedTemporaryFile(mode="w", dir=output.parent, prefix="recovery-manifest-", delete=False) as manifest:
            temp = Path(manifest.name)
            json.dump(report, manifest, indent=2)
        try:
            os.link(temp, output)
        finally:
            temp.unlink(missing_ok=True)
    after_write = source.stat()
    if (before.st_size, before.st_mtime_ns) != (after_write.st_size, after_write.st_mtime_ns):
        raise RuntimeError("Source changed during recovery publication")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    result = recover(args.source, args.destination)
    print(json.dumps({"recovered": len(result["entries"]), "errors": result["errors"],
                      "scanned_bytes": result["scanned_bytes"], "source_bytes": result["source_bytes"]}))

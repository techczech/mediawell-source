"""Resumable archive catalogue, timestamped local ASR and per-recording index transactions."""
import argparse
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time

from .storage import ASR_MODEL, DATA, DESKTOP, database, initialise, progress, write_json


def probe(path):
    result = subprocess.run(["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", str(path)],
                            capture_output=True, timeout=30, check=True)
    info = json.loads(result.stdout)
    duration = float(info["format"]["duration"])
    if not math.isfinite(duration) or duration <= 0:
        raise ValueError("Invalid duration")
    return (duration, any(s["codec_type"] == "video" for s in info["streams"]),
            any(s["codec_type"] == "audio" for s in info["streams"]))


def configured_seed():
    raw_media = os.environ.get("SESSION_SEARCH_SEED_MEDIA", "")
    if DESKTOP or not raw_media:
        return None
    seed_id = os.environ.get("SESSION_SEARCH_SEED_ID", "seed-recording")
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", seed_id):
        raise ValueError("SESSION_SEARCH_SEED_ID must contain only letters, digits, underscores or hyphens")
    media = Path(raw_media).expanduser().resolve()
    if media.suffix.lower() != ".mp4" or not media.is_file():
        raise ValueError("SESSION_SEARCH_SEED_MEDIA must name an existing MP4 recording")
    raw_transcript = os.environ.get("SESSION_SEARCH_SEED_TRANSCRIPT", "")
    transcript = Path(raw_transcript).expanduser().resolve() if raw_transcript else None
    return seed_id, media, transcript


def catalogue():
    initialise()
    entries = []
    seed = configured_seed()
    if seed:
        seed_id, media, _ = seed
        with media.open("rb") as stream:
            sha = hashlib.file_digest(stream, "sha256").hexdigest()
        with database() as db:
            existing = db.execute("SELECT path, sha256 FROM recordings WHERE id=?", (seed_id,)).fetchone()
        if existing and (Path(existing["path"]).resolve() != media or existing["sha256"] != sha):
            raise ValueError("SESSION_SEARCH_SEED_ID already identifies a different recording")
        entries.append({"id": seed_id, "name": media.name, "path": str(media), "sha256": sha})
    recovery = DATA / "manifest-recovered-recordings.json"
    if recovery.exists():
        entries += json.loads(recovery.read_text())["entries"]
    seen = set()
    rejected = []
    for entry in entries:
        if entry["sha256"] in seen:
            continue
        seen.add(entry["sha256"])
        path = Path(entry["path"])
        if path.suffix.lower() != ".mp4":
            continue
        with database() as db:
            existing = db.execute("SELECT has_audio FROM recordings WHERE id=?", (entry["id"],)).fetchone()
            if existing and existing["has_audio"] is not None:
                continue
        try:
            duration, has_video, has_audio = probe(path)
        except (subprocess.SubprocessError, ValueError, KeyError):
            rejected.append({"id": entry["id"], "reason": "Not a decodable recording"})
            continue
        title = Path(entry["name"]).stem
        with database() as db:
            if existing:
                db.execute("UPDATE recordings SET has_audio=? WHERE id=?", (has_audio, entry["id"]))
            else:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio) VALUES(?,?,?,?,?,?,?,?)",
                           (entry["id"], title, str(path.resolve()), entry["sha256"], duration, has_video, entry["name"], has_audio))
    write_json(DATA / "report-recording-inventory.json", {"entries": len(entries), "rejected": rejected})
    with database() as db:
        stats = dict(db.execute("SELECT count(*) recordings, round(sum(duration)/3600,2) hours FROM recordings").fetchone())
    print(json.dumps(stats), flush=True)
    return seed[0] if seed else None


def chunk_cues(cues, duration, target=30.0, tokenised=False):
    """Partition timestamped words/cues by time; no semantic decisions or generated summaries."""
    chunks = []
    current = []
    for cue in cues:
        start, end = float(cue["start"]), float(cue["end"])
        if not math.isfinite(start) or not math.isfinite(end):
            continue
        start, end = max(0.0, start), min(duration, end)
        text = cue["text"] if tokenised else cue["text"].strip()
        if tokenised and end == start:
            end = min(duration, start + 0.001)
        if not text or (not tokenised and not text.strip()) or not math.isfinite(start + end) or end <= start:
            continue
        if current and (end - min(c["start"] for c in current) > target or start - max(c["end"] for c in current) > 5):
            chunks.append({"start": min(c["start"] for c in current), "end": max(c["end"] for c in current),
                           "text": ("" if tokenised else " ").join(c["text"] for c in current).strip()})
            current = []
        current.append({"start": start, "end": end, "text": text})
    if current:
        chunks.append({"start": min(c["start"] for c in current), "end": max(c["end"] for c in current),
                       "text": ("" if tokenised else " ").join(c["text"] for c in current).strip()})
    return chunks


def visual_coverage(chunks, duration):
    """Add silent windows for gaps >=0.5s; shorter container tails may lack video frames."""
    result = list(chunks)
    cursor = 0.0
    for chunk in sorted(chunks, key=lambda c: c["start"]) + [{"start": duration, "end": duration}]:
        while chunk["start"] - cursor >= 0.5:
            end = min(cursor + 30, chunk["start"])
            result.append({"start": cursor, "end": end, "text": ""})
            cursor = end
        cursor = max(cursor, chunk["end"])
    return sorted(result, key=lambda c: (c["start"], c["end"]))


def transcribe(recording, asr, cancelled=None):
    from .checked_transcription import source_check
    with source_check(recording, cancelled) as bound:
        result = _transcribe(recording, asr, bound, cancelled)
    return result


def _readable_cue(cue):
    if not isinstance(cue, dict) or not isinstance(cue.get("text"), str):
        return False
    try:
        start, end = float(cue["start"]), float(cue["end"])
    except (KeyError, TypeError, ValueError, OverflowError):
        return False
    return math.isfinite(start) and math.isfinite(end)


def read_cached_transcript(path, sha256):
    try:
        cached = json.loads(path.read_bytes())
    except (FileNotFoundError, ValueError):
        return None
    if (isinstance(cached, dict) and cached.get("source_sha256") == sha256 and
            isinstance(cached.get("engine"), str) and isinstance(cached.get("cues"), list) and
            all(_readable_cue(cue) for cue in cached["cues"])):
        return cached
    return None


def _transcribe(recording, asr, bound, cancelled):
    path = DATA / "transcripts" / f"{recording['id']}.json"
    cached = read_cached_transcript(path, recording["sha256"])
    if cached is not None:
        return cached
    seed = configured_seed() if not bound and recording["has_audio"] else None
    if not recording["has_audio"]:
        cues = []
        engine = "No audio track — visual index only"
    elif DESKTOP:
        from .desktop_inference import transcribe as desktop_transcribe
        cues = desktop_transcribe(recording, cancelled=cancelled) if bound else desktop_transcribe(recording)
        engine = "Parakeet automatic transcript"
    elif bound:
        from .checked_transcription import transcribe as checked, pcm_tokens
        if not asr:
            from parakeet_mlx import from_pretrained
            os.environ["HF_HUB_OFFLINE"] = "1"
            asr.append(from_pretrained(ASR_MODEL))
        cues = checked(recording, lambda pcm: [dict(start=float(t.start), end=float(t.end), text=t.text)
                       for t in pcm_tokens(asr[0], pcm)], cancelled=cancelled)
        engine = "Parakeet local automatic transcript"
    elif seed and seed[2] and (recording["id"], Path(recording["path"]).resolve()) == seed[:2]:
        import webvtt
        cues = [{"start": c.start_in_seconds, "end": c.end_in_seconds, "text": c.text}
                for c in webvtt.read(str(seed[2]))]
        engine = "Supplied native transcript"
    else:
        if not asr:
            from parakeet_mlx import from_pretrained
            # Weights are predownloaded; this makes private-data processing offline.
            os.environ["HF_HUB_OFFLINE"] = "1"
            asr.append(from_pretrained(ASR_MODEL))
        result = asr[0].transcribe(recording["path"], chunk_duration=120, overlap_duration=15)
        # Word timestamps keep passages bounded even when ASR punctuation is sparse.
        cues = [{"start": t.start, "end": t.end, "text": t.text} for t in result.tokens]
        engine = "Parakeet local automatic transcript"
    transcript = {"source_sha256": recording["sha256"], "engine": engine, "cues": cues}
    from .checked_transcription import source_check
    with source_check(recording, cancelled):
        pass
    write_json(path, transcript)
    return transcript


def extract_frame(recording, sample_time, frame, cancelled=None):
    from .source_bindings import binding_for
    from .checked_transcription import recording_binding
    if recording_binding(recording) is not None:
        from .checked_media import extract_frame as checked_frame
        return checked_frame(recording, sample_time, frame, cancelled=cancelled)
    def valid(path):
        if not path.is_file() or not path.stat().st_size:
            return False
        if DESKTOP:
            try:
                from PIL import Image
                with Image.open(path) as image:
                    image.verify()
            except Exception:
                return False
        return True

    if valid(frame):
        return True
    frame.unlink(missing_ok=True)
    fd, name = tempfile.mkstemp(prefix=".frame-", suffix=".jpg", dir=frame.parent)
    os.close(fd)
    partial = Path(name)
    try:
        proc = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-ss", str(sample_time),
                               "-i", recording["path"], "-frames:v", "1", "-vf", "scale=768:-2", "-q:v", "4", "-y", str(partial)],
                              capture_output=True, timeout=40)
        if proc.returncode == 0 and valid(partial):
            partial.replace(frame)
            return True
        return False
    finally:
        partial.unlink(missing_ok=True)


def index_recording(recording, transcript, visual=True, cancelled=None):
    from .checked_transcription import source_check
    with source_check(recording, cancelled):
        return _index_recording(recording, transcript, visual, cancelled)


def _index_recording(recording, transcript, visual, cancelled):
    from .embedding_space import require_compatible
    if DESKTOP:
        with database() as db:
            require_compatible(db)
    if recording["media_kind"] == "image":
        return index_image(recording)
    from .embedding_space import write_snapshot
    snapshot = write_snapshot() if DESKTOP else None
    from .embeddings import encode
    chunks = chunk_cues(transcript["cues"], recording["duration"], tokenised=transcript["engine"].startswith("Parakeet"))
    if visual and recording["has_video"]:
        chunks = visual_coverage(chunks, recording["duration"])
    frames_dir = DATA / "frames" / recording["id"]
    from .checked_transcription import recording_binding
    checked_frames = recording_binding(recording) is not None
    frame_content = {}
    if not checked_frames:
        frames_dir.mkdir(parents=True, exist_ok=True)
    for i, chunk in enumerate(chunks):
        evidence_key = hashlib.sha256(json.dumps([recording["sha256"], chunk["start"], chunk["end"], chunk["text"]], ensure_ascii=False).encode()).hexdigest()[:24]
        chunk["id"] = f"{recording['id']}-{evidence_key}"
        sample_time = (chunk["start"] + chunk["end"]) / 2
        frame_key = hashlib.sha256(f"{recording['sha256']}:{sample_time:.6f}:768:q4".encode()).hexdigest()[:24]
        frame = frames_dir / f"{frame_key}.jpg"
        chunk["frame"] = None
        if visual and recording["has_video"]:
            from .source_bindings import binding_for
            extracted = (extract_frame(recording, sample_time, frame, cancelled=cancelled)
                         if binding_for(recording['id']) is not None else extract_frame(recording, sample_time, frame))
            if extracted:
                chunk["frame"] = str(frame)
                if checked_frames:
                    if not isinstance(extracted, bytes):
                        raise ValueError("Checked frame did not return immutable bytes")
                    frame_content[i] = extracted
    texts = [f"title: {recording['title']} | text: {c['text']}" for c in chunks]
    text_vectors = encode(texts) if any(c["text"] for c in chunks) else None
    visual_indices = [i for i, chunk in enumerate(chunks) if chunk["frame"]]
    frame_vectors = {}
    if visual_indices:
        by_hash = {}
        hashes = {}
        for i in visual_indices:
            content = frame_content[i] if checked_frames else Path(chunks[i]["frame"]).read_bytes()
            digest = hashlib.sha256(content).hexdigest()
            hashes[i] = digest
            by_hash.setdefault(digest, content if checked_frames else chunks[i]["frame"])
        vectors = encode([{"image": path} for path in by_hash.values()], batch_size=8)
        unique_vectors = dict(zip(by_hash, vectors))
        frame_vectors = {i: unique_vectors[hashes[i]] for i in visual_indices}
    from .embedding_space import require_compatible
    from .checked_transcription import source_check
    with source_check(recording, cancelled):
        pass
    # Readers see either the previous complete recording or this complete recording.
    with database() as db:
        if DESKTOP:
            db.execute('BEGIN IMMEDIATE')
            require_compatible(db, write=True, snapshot=snapshot)
        db.execute("DELETE FROM passages WHERE recording_id=?", (recording["id"],))
        db.executemany("INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)", [
            (c["id"], recording["id"], c["start"], c["end"], c["text"], c["frame"],
             text_vectors[i].tobytes() if text_vectors is not None and c["text"] else None,
             frame_vectors[i].tobytes() if i in frame_vectors else None)
            for i, c in enumerate(chunks)])
        all_frames = bool(visual and recording["has_video"] and len(visual_indices) == len(chunks))
        searchable = text_vectors is not None or bool(frame_vectors)
        db.execute("UPDATE recordings SET status=?,transcript_source=?,error=?,visual_complete=?,index_version=3 WHERE id=?",
                   ("indexed" if searchable else "error", transcript["engine"],
                    None if all_frames or not visual or not recording["has_video"] else "FrameExtractionIncomplete", int(all_frames), recording["id"]))
    return len(chunks)


def index_image(recording):
    from .embedding_space import write_snapshot
    snapshot = write_snapshot() if DESKTOP else None
    from .embeddings import encode
    from .media_sources import read_image, image_jpeg
    content = read_image(recording['path'], recording['sha256'], recording_id=recording['id'])
    from .checked_media import publish_image_jpeg
    frame = DATA / 'frames' / recording['id'] / 'image-v1.jpg'
    derived = publish_image_jpeg(recording, frame, image_jpeg(content, max_edge=1536))
    vector = encode([{'image': derived}])[0]
    from .embedding_space import require_compatible
    with database() as db:
        if DESKTOP:
            db.execute('BEGIN IMMEDIATE')
            require_compatible(db, write=True, snapshot=snapshot)
        db.execute('DELETE FROM passages WHERE recording_id=?', (recording['id'],))
        db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)',
                   (recording['id']+'-image', recording['id'], None, None, '', str(frame), None, vector.tobytes()))
        db.execute("UPDATE recordings SET status='indexed',transcript_source=NULL,error=NULL,visual_complete=1,index_version=3 WHERE id=?", (recording['id'],))
    return 1


def build(limit=None, visual=True):
    os.umask(0o077)
    initialise()
    with (DATA / "ingestion.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        seed_id = catalogue()
        with database() as db:
            rows = db.execute("SELECT * FROM recordings WHERE status != 'indexed' OR index_version != 3 OR (? AND visual_complete=0) ORDER BY CASE WHEN id=? THEN 0 ELSE 1 END, has_audio DESC, duration, id", (int(visual), seed_id)).fetchall()
        asr = []
        started = time.time()
        for n, recording in enumerate(rows[:limit]):
            try:
                progress(state="indexing", completed=n, queued=len(rows), recording_id=recording["id"], phase="transcription")
                transcript = transcribe(recording, asr)
                progress(state="indexing", completed=n, queued=len(rows), recording_id=recording["id"], phase="embeddings")
                count = index_recording(recording, transcript, visual)
                print(json.dumps({"completed": n+1, "queued": len(rows), "passages": count,
                                  "elapsed_s": round(time.time()-started)}), flush=True)
            except Exception as error:
                # Technical error type only: no source text in operational logs.
                with database() as db:
                    db.execute("UPDATE recordings SET status='error',error=? WHERE id=?", (type(error).__name__, recording["id"]))
                print(json.dumps({"recording_id": recording["id"], "error_type": type(error).__name__}), flush=True)
        progress(state="idle", completed=min(len(rows), limit or len(rows)), queued=len(rows))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["catalogue", "build"])
    parser.add_argument("--limit", type=int)
    parser.add_argument("--text-only", action="store_true")
    args = parser.parse_args()
    catalogue() if args.command == "catalogue" else build(args.limit, not args.text_only)

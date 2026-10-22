"""One shared text/image embedding space, using the upstream task prompt convention."""
import threading
import numpy as np
from .storage import DESKTOP, EMBED_MODEL

_model = None
_lock = threading.RLock()


def normalise(vectors, dimensions=768):
    vectors = np.asarray(vectors, dtype=np.float32)[..., :dimensions]
    norms = np.linalg.norm(vectors, axis=-1, keepdims=True)
    if not np.isfinite(vectors).all() or not np.isfinite(norms).all() or (norms <= 1e-12).any():
        raise ValueError("Embedding contains non-finite or zero vectors")
    return vectors / norms


def model():
    global _model
    with _lock:
        if _model is None:
            import torch
            from sentence_transformers import SentenceTransformer
            torch.set_num_threads(8)
            _model = SentenceTransformer(
                EMBED_MODEL, device="mps" if torch.backends.mps.is_available() else "cpu",
                model_kwargs={"dtype": torch.float32}, local_files_only=True,
            )
        return _model


def encode(inputs, query=False, batch_size=8):
    if DESKTOP:
        from .desktop_inference import encode as desktop_encode
        return desktop_encode(inputs, query, batch_size)
    with _lock:
        values = model().encode(inputs, batch_size=batch_size, convert_to_numpy=True,
                                show_progress_bar=False, **({"prompt_name": "SearchQuery"} if query else {}))
        return normalise(values)


def search(query, mode="combined", recording_id=None, limit=8, dimensions=768, internal=False):
    from .storage import database, public_passage
    query_vector = normalise(encode([query], query=True)[0], dimensions)
    with database() as db:
        rows = db.execute("""SELECT p.*, r.title, r.transcript_source FROM passages p
          JOIN recordings r ON r.id=p.recording_id WHERE r.status='indexed'
          AND (? IS NULL OR r.id=?) ORDER BY p.id""", (recording_id, recording_id)).fetchall()
    if not rows:
        return []
    scores = np.zeros(len(rows), dtype=np.float32)
    eligible = np.zeros(len(rows), dtype=bool)
    views = ("text", "frame") if mode == "combined" else (mode,)
    for view in views:
        indices = [i for i, row in enumerate(rows) if row[f"{view}_vector"]]
        if not indices:
            continue
        vectors = np.stack([np.frombuffer(rows[i][f"{view}_vector"], dtype=np.float32) for i in indices])
        similarity = normalise(vectors, dimensions) @ query_vector
        eligible[indices] = True
        if mode == "combined":
            # Reciprocal rank fusion, not averaging incompatible similarity scales.
            order = np.argsort(-similarity, kind="stable")
            for rank, local in enumerate(order):
                scores[indices[local]] += 1.0 / (60 + rank + 1)
        else:
            scores[indices] = similarity
    ordered = sorted(np.flatnonzero(eligible), key=lambda i: (-float(scores[i]), rows[i]["id"]))
    return [public_passage(rows[i]) | {"score": round(float(scores[i]), 5)} |
            ({"_frame_path": rows[i]["frame"]} if internal else {}) for i in ordered[:limit]]

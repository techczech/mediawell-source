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


def prepared_inputs(inputs):
    """Decode immutable derived bytes for the local model without reopening a path."""
    import io
    from PIL import Image
    result = []
    for item in inputs:
        if isinstance(item, dict) and isinstance(item.get('image'), bytes):
            raw = item['image']
            from .checked_media import MAX_JPEG
            if len(raw) > MAX_JPEG:
                raise ValueError('Derived image exceeds limit')
            with Image.open(io.BytesIO(raw)) as image:
                if image.format not in {'JPEG', 'PNG'} or image.width * image.height > 4096 * 4096:
                    raise ValueError('Invalid derived image')
                image.load()
                result.append(dict(item, image=image.convert('RGB')))
        else:
            result.append(item)
    return result


def encode(inputs, query=False, batch_size=8):
    if DESKTOP:
        from .desktop_inference import encode as desktop_encode
        return desktop_encode(inputs, query, batch_size)
    with _lock:
        values = model().encode(prepared_inputs(inputs), batch_size=batch_size, convert_to_numpy=True,
                                show_progress_bar=False, **({"prompt_name": "SearchQuery"} if query else {}))
        return normalise(values)


def search(query, mode="combined", recording_id=None, limit=8, dimensions=768, internal=False, media_kind=None):
    return search_result(query, mode, recording_id, limit, dimensions, internal, media_kind)['hits']


def _search_result(query, mode="combined", recording_id=None, limit=8, dimensions=768, internal=False, media_kind=None):
    from .storage import database, public_passage
    from .media_catalogue import scope_clause, coverage, SOURCE_FIELDS
    where, args = scope_clause(recording_id, media_kind)
    views = ("text", "frame") if mode == "combined" else (mode,)
    vector_clause = ' OR '.join(f'p.{view}_vector IS NOT NULL' for view in views)
    with database() as db:
        db.execute('BEGIN')
        if DESKTOP:
            from .embedding_space import require_compatible
            require_compatible(db)
            from .embedding_space import index_status
            space_snapshot = index_status(db)
        snapshot_coverage = coverage(mode, recording_id, media_kind, db)
        rows = db.execute(f"""SELECT p.*, r.title, r.transcript_source, {SOURCE_FIELDS} FROM passages p
          JOIN recordings r ON r.id=p.recording_id WHERE r.status='indexed'
          AND {where} AND ({vector_clause}) ORDER BY p.id""", args).fetchall()
    # Internal research callers bind ranked candidates to the index that ranked them.
    identity = {'index': space_snapshot} if internal and DESKTOP else {}
    if not rows:
        return {'hits': [], 'coverage': snapshot_coverage} | identity
    query_vector = normalise(encode([query], query=True)[0], dimensions)
    if DESKTOP:
        with database() as db:
            require_compatible(db, snapshot=space_snapshot)
    scores = np.zeros(len(rows), dtype=np.float32)
    eligible = np.zeros(len(rows), dtype=bool)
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
    return {'coverage': snapshot_coverage, 'hits': [public_passage(rows[i]) | {"score": round(float(scores[i]), 5)} |
            ({"_frame_path": rows[i]["frame"]} if internal else {}) for i in ordered[:limit]]} | identity


def search_result(query, mode="combined", recording_id=None, limit=8, dimensions=768, internal=False, media_kind=None):
    from .desktop_config import inference_settings
    if DESKTOP:
        with inference_settings():
            return _search_result(query, mode, recording_id, limit, dimensions, internal, media_kind)
    return _search_result(query, mode, recording_id, limit, dimensions, internal, media_kind)

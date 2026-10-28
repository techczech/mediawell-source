"""Pinned public model catalogue; downloads never execute repository code."""
import os
import importlib.util
from pathlib import Path
import signal

from .desktop_config import DesktopError, private_json, read_json
from .storage import DATA

CATALOGUE = {
    "embedding": {"name": "Recording search", "purpose": "Search speech and sampled images", "size_bytes": 1525810123,
                  "repo": "google/embeddinggemma-2", "revision": "914f7f89142e33e77833254d9c9b90c3cef7303b",
                  "licence": "Apache-2.0", "licence_url": "https://huggingface.co/google/embeddinggemma-2",
                  "files": ["1_Pooling/config.json", "2_Normalize/config.json", "chat_template.jinja", "config.json", "config_sentence_transformers.json", "model.safetensors", "modules.json", "preprocessor_config.json", "processor_config.json", "sentence_bert_config.json", "tokenizer.json", "tokenizer.model", "tokenizer_config.json"]},
    "transcription": {"name": "Speech transcription", "purpose": "Turn recording audio into timestamped text", "size_bytes": 2509044141,
                      "repo": "mlx-community/parakeet-tdt-0.6b-v3", "revision": "ed2b7e8c15f9aaa0b5772e2efb986255eaef7e15",
                      "licence": "CC-BY-4.0", "licence_url": "https://huggingface.co/mlx-community/parakeet-tdt-0.6b-v3",
                      "files": ["config.json", "model.safetensors", "tokenizer.model", "tokenizer.vocab", "vocab.txt"]},
    "generation": {"name": "Grounded answers", "purpose": "Answer questions using retrieved evidence", "size_bytes": 3089713215,
                   "repo": "mlx-community/Qwen2.5-VL-3B-Instruct-4bit", "revision": "46d4cf06a06ffc1a766c214174f9cbed2f45bcab",
                   "licence": "Qwen Research", "licence_url": "https://huggingface.co/Qwen/Qwen2.5-VL-3B-Instruct/blob/main/LICENSE",
                   "files": ["added_tokens.json", "chat_template.json", "config.json", "merges.txt", "model.safetensors", "model.safetensors.index.json", "preprocessor_config.json", "special_tokens_map.json", "tokenizer.json", "tokenizer_config.json", "vocab.json"]},
}


# Check top-level modules without importing frameworks or touching model caches.
PACKAGE_GROUPS = {
    'embedding': ('local_search', ('torch', 'torchvision', 'transformers', 'sentence_transformers')),
    'transcription': ('local_speech', ('parakeet_mlx', 'librosa', 'soundfile', 'mlx')),
    'generation': ('local_generation', ('mlx_vlm', 'mlx')),
}


def require_packages(role):
    group, modules = PACKAGE_GROUPS[role]
    missing = [name for name in modules if importlib.util.find_spec(name) is None]
    if missing:
        raise DesktopError(f"Local {role} processing packages are unavailable ({group}: {', '.join(missing)}). Prepare this local capability before retrying.")


def identity():
    return {"protocol": "archive-search/1", "dimensions": 768,
            "models": {key: {"repo": row["repo"], "revision": row["revision"]} for key, row in CATALOGUE.items()}}


def model_path(key):
    row = CATALOGUE[key]
    from huggingface_hub import snapshot_download
    # A local snapshot path pins every loader, including libraries without revision parameters.
    path = Path(snapshot_download(row["repo"], revision=row["revision"],
                                  allow_patterns=row["files"], local_files_only=True))
    if not all((path / name).is_file() for name in row["files"]):
        raise DesktopError("Download the required model in Models, then retry.")
    return str(path)


def model_state(key):
    package_detail = None
    try:
        require_packages(key)
    except DesktopError as exc:
        package_detail = str(exc)
    path = DATA / f"desktop-model-{key}.json"
    value = read_json(path, None)
    if value is None:
        # Pinned files in the shared model cache are ready for every app-owned data
        # root (library or teaching example), without a download record of their own.
        value = {"status": "ready"}
    if value.get("status") == "ready":
        try:
            model_path(key)
        except Exception:
            value = {"status": "absent"}
    row = CATALOGUE[key]
    return {"id": key, **{k: row[k] for k in ("name", "purpose", "size_bytes", "licence", "licence_url")}, **value,
            "packages_ready": package_detail is None, "package_group": PACKAGE_GROUPS[key][0], "package_detail": package_detail}


def require_models(keys):
    for key in keys:
        require_packages(key)
        try:
            model_path(key)
        except Exception:
            raise DesktopError("Download the required models, then retry processing.") from None


def download(key, state_dir=None):
    os.environ.pop("HF_HUB_OFFLINE", None)
    from huggingface_hub import hf_hub_download
    from tqdm.auto import tqdm
    row = CATALOGUE[key]
    state_path = (Path(state_dir) if state_dir else DATA) / f"desktop-model-{key}.json"
    cancelled = False

    def cancel(*_):
        nonlocal cancelled
        cancelled = True

    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGINT, cancel)
    complete = 0
    transferred = 0

    class Progress(tqdm):
        def __init__(self, *args, **kwargs):
            kwargs["disable"] = True
            super().__init__(*args, **kwargs)

        def update(self, n=1):
            nonlocal transferred
            if cancelled:
                raise InterruptedError()
            transferred += n
            private_json(state_path, {"status": "downloading", "downloaded_bytes": transferred,
                                      "completed_files": complete, "total_files": len(row["files"])})
            return super().update(n)

    try:
        os.environ.pop("HF_HUB_OFFLINE", None)
        for name in row["files"]:
            if cancelled:
                raise InterruptedError()
            private_json(state_path, {"status": "downloading", "downloaded_bytes": transferred,
                                      "completed_files": complete, "total_files": len(row["files"])})
            hf_hub_download(row["repo"], filename=name, revision=row["revision"], tqdm_class=Progress)
            complete += 1
        model_path(key)
        private_json(state_path, {"status": "ready", "completed_files": complete, "total_files": complete})
    except Exception:
        private_json(state_path, {"status": "absent" if cancelled else "error",
                                 "error": "Download cancelled. Retry to resume." if cancelled else "Download failed. Check network and free space, then retry."})

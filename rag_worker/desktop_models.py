"""Pinned public model catalogue; downloads never execute repository code."""
import os
import importlib.util
from pathlib import Path
import signal

from .desktop_config import DesktopError, private_json, read_json
from .storage import DATA

CATALOGUE = {
    "embedding": {"name": "EmbeddingGemma 2", "purpose": "Search pictures, documents and recordings by meaning", "size_bytes": 1525810123,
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
    return snapshot_path(CATALOGUE[key])


def snapshot_path(row, **options):
    from huggingface_hub import snapshot_download
    # A local snapshot path pins every loader, including libraries without revision parameters.
    path = Path(snapshot_download(row["repo"], revision=row["revision"],
                                  allow_patterns=row["files"], local_files_only=True, **options))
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


REMOVE_REFUSED = "MultiWell did not remove this model: its files in the shared cache are not laid out as expected. Nothing was changed."


def _unread(_error):
    """A folder that cannot be read could hide an entry or a use of a blob, so the whole removal stops first."""
    raise DesktopError(REMOVE_REFUSED)


def _links_of(folder):
    """Every entry under a snapshot folder, never following one: (the entry, what it points at once resolved). A real
    file or folder is not a link and has no target; folders are returned so they can be removed once empty."""
    links, folders = [], []
    for here, names, files in os.walk(folder, followlinks=False, onerror=_unread):
        for name in files + [n for n in names if os.path.islink(os.path.join(here, n))]:
            path = os.path.join(here, name)
            links.append((path, os.path.realpath(path) if os.path.islink(path) else None))
        folders += [os.path.join(here, n) for n in names if not os.path.islink(os.path.join(here, n))]
    return links, folders


def remove(key, cache_dir=None):
    """Takes MultiWell's pinned copy of one model off this Mac. It lives in the shared Hugging Face cache, so other
    tools that use it would have to download it again. Only this catalogue's repository and its pinned revision are
    touched, written out here and not left to the cache scanner: the revision's snapshot folder is walked without
    following anything out of it; every entry must be a link to a file inside this repository's own `blobs` folder,
    or nothing is removed; a blob goes only if no other snapshot of this repository uses it; then the snapshot folder
    and any ref naming this revision go. The repository's folder is never removed, nor is any other repository, even
    one that holds the same revision hash. Records, vaults and indexes are not touched. Returns the bytes freed."""
    row = CATALOGUE[key]
    if cache_dir is None:
        from huggingface_hub.constants import HF_HUB_CACHE as cache_dir
    repo = os.path.join(os.path.realpath(cache_dir), "models--" + row["repo"].replace("/", "--"))
    revision = row["revision"]
    snapshots = os.path.join(repo, "snapshots")
    snapshot = os.path.join(snapshots, revision)
    freed = 0
    if os.path.lexists(snapshot):
        blobs, refs = os.path.join(repo, "blobs"), os.path.join(repo, "refs")
        if any(os.path.islink(path) for path in (repo, snapshots, snapshot, blobs, refs)) or not os.path.isdir(snapshot):
            raise DesktopError(REMOVE_REFUSED)
        inside = os.path.realpath(blobs) + os.sep
        links, folders = _links_of(snapshot)
        for path, target in links:
            if target is None or not target.startswith(inside) or not os.path.isfile(target):
                raise DesktopError(REMOVE_REFUSED)
        used = set()
        for other in os.listdir(snapshots):
            if other != revision and os.path.isdir(os.path.join(snapshots, other)) and not os.path.islink(os.path.join(snapshots, other)):
                used |= {target for _, target in _links_of(os.path.join(snapshots, other))[0] if target}
        named = []
        for here, _, files in os.walk(refs, followlinks=False, onerror=_unread):
            for name in files:
                path = os.path.join(here, name)
                if os.path.islink(path):
                    continue
                try:
                    with open(path) as stream:
                        if stream.read(200).strip() == revision:
                            named.append(path)
                except (OSError, UnicodeDecodeError):
                    raise DesktopError(REMOVE_REFUSED) from None
        for path, target in links:
            os.unlink(path)
            if target not in used and os.path.isfile(target):
                freed += os.path.getsize(target)
                os.unlink(target)
                used.add(target)
        for folder in sorted(folders, key=len, reverse=True) + [snapshot]:
            os.rmdir(folder)
        for path in named:
            os.unlink(path)
    private_json(DATA / f"desktop-model-{key}.json", {"status": "absent"})
    return freed


def require_models(keys):
    for key in keys:
        require_packages(key)
        try:
            model_path(key)
        except Exception:
            raise DesktopError("Download the required models, then retry processing.") from None


def download(key, state_dir=None):
    download_files(CATALOGUE[key], (Path(state_dir) if state_dir else DATA) / f"desktop-model-{key}.json")


def download_files(row, state_path, **options):
    os.environ.pop("HF_HUB_OFFLINE", None)
    from huggingface_hub import hf_hub_download
    from tqdm.auto import tqdm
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
            hf_hub_download(row["repo"], filename=name, revision=row["revision"], tqdm_class=Progress, **options)
            complete += 1
        snapshot_path(row, **{key: value for key, value in options.items() if key != 'endpoint'})
        private_json(state_path, {"status": "ready", "completed_files": complete, "total_files": complete})
    except Exception:
        private_json(state_path, {"status": "absent" if cancelled else "error",
                                 "error": "Download cancelled. Retry to resume." if cancelled else "Download failed. Check network and free space, then retry."})

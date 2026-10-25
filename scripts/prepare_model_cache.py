"""Verified, reusable copy of the pinned catalogue models for hidden real-model checks.

Builds .build/cache/models/hub in the Hugging Face cache layout from an existing local
cache (APFS clones of exact files only) and verifies every pinned file of every model:
its bytes and size against the content address Hugging Face publishes for that exact
revision (LFS SHA-256, or the git blob SHA-1 for small files). The published entries of
the pinned files are saved once fetched (published/<model>@<revision>.json) and are the
authority when the tree cannot be fetched later; with neither, the cache is unverified.
Success (exit 0) requires every pinned file present and verified. The catalogue's
size_bytes is a display size and is only reported. Never packaged; never used by
production code paths. Standard library only.

    python3 scripts/prepare_model_cache.py [--from ~/.cache/huggingface/hub] [--verify-only]
"""
import argparse
import ast
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / '.build/cache/models'


def catalogue():
    tree = ast.parse((ROOT / 'rag_worker/desktop_models.py').read_text())
    for node in tree.body:
        if isinstance(node, ast.Assign) and getattr(node.targets[0], 'id', '') == 'CATALOGUE':
            return ast.literal_eval(node.value)
    raise SystemExit('Catalogue not found')


def published(repo, revision):
    """Path → (kind, oid, size) for one exact revision, from the public tree API."""
    url = f'https://huggingface.co/api/models/{repo}/tree/{revision}?recursive=true'
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'mediawell-model-cache'}), timeout=60) as response:
            entries = json.load(response)
    except Exception as error:  # gated, offline or changed API: reported, not hidden
        return None, f'{type(error).__name__}: {getattr(error, "code", "")}'.strip()
    files = {}
    for entry in entries:
        if entry.get('type') == 'file':
            lfs = entry.get('lfs')
            files[entry['path']] = ('sha256', lfs['oid'], lfs['size']) if lfs else ('git-sha1', entry['oid'], entry['size'])
    return files, None


def content_address(path, kind):
    data_hash = hashlib.sha256() if kind == 'sha256' else hashlib.sha1()
    size = path.stat().st_size
    if kind == 'git-sha1':
        data_hash.update(f'blob {size}\0'.encode())
    with path.open('rb') as stream:
        while block := stream.read(8 * 1024 * 1024):
            data_hash.update(block)
    return data_hash.hexdigest(), size


def folder(repo):
    return 'models--' + repo.replace('/', '--')


def authority(cache, repo, revision, names, fetch=published):
    """Published (kind, oid, size) of each pinned file, and where it came from. A fresh
    fetch is saved; a saved copy is used only when the tree cannot be fetched. A pinned
    file the revision does not publish has no entry (and so cannot verify)."""
    saved = cache / 'published' / f'{folder(repo)}@{revision}.json'
    remote, problem = fetch(repo, revision)
    stored = None
    if saved.exists():
        data = json.loads(saved.read_text())
        if data.get('repo') == repo and data.get('revision') == revision:
            stored = {name: tuple(value) for name, value in data['files'].items()}
    if remote is not None:
        files = {name: tuple(remote[name]) for name in names if name in remote}
        if stored is not None and any(stored.get(name) != value for name, value in files.items()):
            return {}, 'the published revision differs from its saved copy'
        if len(files) == len(names):
            saved.parent.mkdir(parents=True, exist_ok=True)
            temporary = saved.with_suffix('.tmp')
            temporary.write_text(json.dumps({'repo': repo, 'revision': revision, 'source': f'https://huggingface.co/api/models/{repo}/tree/{revision}',
                                             'fetchedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'files': files}, indent=2) + '\n')
            temporary.replace(saved)
        return files, 'published revision tree'
    if stored is not None and len(stored) == len(names):
        return stored, f'saved published revision tree ({problem})'
    return None, f'unverifiable: {problem}'


def main(argv=None, cache=CACHE, fetch=published, rows=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--from', dest='source', type=Path, default=Path.home() / '.cache/huggingface/hub')
    parser.add_argument('--verify-only', action='store_true')
    args = parser.parse_args(argv)
    report = {'verifiedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'models': {}}
    ok = True
    for key, row in (rows or catalogue()).items():
        repo, revision = row['repo'], row['revision']
        target = cache / 'hub' / folder(repo)
        snapshot = target / 'snapshots' / revision
        expected, source = authority(cache, repo, revision, row['files'], fetch)
        entry = {'repo': repo, 'revision': revision, 'licence': row['licence'], 'catalogue_size_bytes': row['size_bytes'],
                 'authority': source, 'files': {}}
        total = 0
        for name in row['files']:
            local = snapshot / name
            if not local.exists() and not args.verify_only:
                found = args.source / folder(repo) / 'snapshots' / revision / name
                if found.exists():
                    # Named by the snapshot's own content address; bytes from wherever it resolves.
                    blob = found.resolve()
                    stored = target / 'blobs' / Path(os.readlink(found)).name
                    stored.parent.mkdir(parents=True, exist_ok=True)
                    if not stored.exists():
                        subprocess.run(['/bin/cp', '-c', str(blob), str(stored)], check=True)
                    local.parent.mkdir(parents=True, exist_ok=True)
                    local.symlink_to(os.path.relpath(stored, local.parent))
            if not local.exists():
                entry['files'][name] = {'verified': False, 'problem': 'absent'}
                continue
            published_entry = (expected or {}).get(name)
            if published_entry is None:
                entry['files'][name] = {'verified': False, 'problem': 'no published entry for this revision'}
                continue
            kind, oid, published_size = published_entry
            digest, size = content_address(local.resolve(), kind)
            total += size
            # The bytes, their size and the cache's content-addressed blob name all match the
            # published revision: no other bytes, and no other revision, can pass.
            verified = digest == oid and size == published_size and local.resolve().name == oid
            entry['files'][name] = {'kind': kind, 'digest': digest, 'size': size, 'verified': verified}
        entry['total_bytes'] = total
        entry['complete'] = all(v['verified'] for v in entry['files'].values())
        entry['catalogue_display_size_matches'] = total == row['size_bytes']
        ok &= entry['complete']
        report['models'][key] = entry
    cache.mkdir(parents=True, exist_ok=True)
    (cache / 'provenance-model-cache.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({k: {'complete': v['complete'], 'bytes': v['total_bytes'], 'catalogue_display_size_matches': v['catalogue_display_size_matches'], 'authority': v['authority']} for k, v in report['models'].items()}))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())

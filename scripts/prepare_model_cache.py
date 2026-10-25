"""Verified, reusable copy of the pinned catalogue models for hidden real-model checks.

Builds .build/cache/models/hub in the Hugging Face cache layout from an existing local
cache (APFS clones of exact files only) and verifies every pinned file of every model:
its bytes against the content address Hugging Face publishes for that revision (LFS
SHA-256, or the git blob SHA-1 for small files) and the total against the catalogue size.
Never packaged; never used by production code paths. Standard library only.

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


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--from', dest='source', type=Path, default=Path.home() / '.cache/huggingface/hub')
    parser.add_argument('--verify-only', action='store_true')
    args = parser.parse_args()
    report = {'verifiedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'models': {}}
    ok = True
    for key, row in catalogue().items():
        repo, revision = row['repo'], row['revision']
        target = CACHE / 'hub' / folder(repo)
        snapshot = target / 'snapshots' / revision
        remote, problem = published(repo, revision)
        entry = {'repo': repo, 'revision': revision, 'licence': row['licence'], 'catalogue_size_bytes': row['size_bytes'],
                 'published_metadata': problem or 'ok', 'files': {}}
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
                entry['files'][name] = 'absent'
                continue
            blob_name = local.resolve().name
            kind = remote[name][0] if remote and name in remote else ('sha256' if len(blob_name) == 64 else 'git-sha1')
            digest, size = content_address(local.resolve(), kind)
            total += size
            expected = remote[name][1] if remote and name in remote else blob_name
            verified = digest == expected == blob_name or (remote is None and digest == blob_name)
            entry['files'][name] = {'kind': kind, 'digest': digest, 'size': size, 'verified': verified,
                                    'against': 'published revision tree' if remote else 'content-addressed blob name only'}
            ok &= verified
        entry['total_bytes'] = total
        entry['complete'] = all(isinstance(v, dict) and v['verified'] for v in entry['files'].values())
        entry['matches_catalogue_size'] = total == row['size_bytes']
        report['models'][key] = entry
    CACHE.mkdir(parents=True, exist_ok=True)
    (CACHE / 'provenance-model-cache.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({k: {'complete': v['complete'], 'bytes': v['total_bytes'], 'catalogue': v['matches_catalogue_size'], 'metadata': v['published_metadata']} for k, v in report['models'].items()}))
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()

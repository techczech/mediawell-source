"""Export existing locked Mac closures; qualify a disposable base, never activate it.

Run with bundled CPython (pip's vendored packaging is used only by this build tool).
No resolver, package index query, source build, model download or existing venv reuse.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import signal
import subprocess
import sys
import tempfile
import tomllib
import urllib.request
from urllib.parse import urlsplit

try:
    from packaging.markers import Marker
    from packaging.tags import cpython_tags, compatible_tags, mac_platforms
    from packaging.utils import parse_wheel_filename
except ImportError:
    from pip._vendor.packaging.markers import Marker
    from pip._vendor.packaging.tags import cpython_tags, compatible_tags, mac_platforms
    from pip._vendor.packaging.utils import parse_wheel_filename

ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / 'desktop-runtime'
# MEDIAWELL_QUALIFICATION_SCRATCH selects another directory beneath .build; the default is unchanged.
SCRATCH = Path(os.environ.get('MEDIAWELL_QUALIFICATION_SCRATCH') or ROOT / '.build/runtime-base-qualification').resolve()
if (ROOT / '.build').resolve() not in SCRATCH.parents:
    raise SystemExit('Qualification scratch must be beneath .build')
BUNDLED = ROOT / 'desktop/resources/runtime'
HEAVY = {'torch', 'torchvision', 'transformers', 'sentence-transformers', 'mlx', 'mlx-vlm', 'parakeet-mlx', 'librosa', 'soundfile'}
TARGET = dict(os_name='posix', sys_platform='darwin', platform_machine='arm64',
              platform_system='Darwin', platform_release='23.0.0', platform_version='',
              platform_python_implementation='CPython', implementation_name='cpython',
              implementation_version='3.12.12', python_version='3.12', python_full_version='3.12.12', extra='')


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def export_manifest():
    lock = tomllib.loads((RUNTIME / 'uv.lock').read_text())
    packages = {p['name']: p for p in lock['package']}
    if len(packages) != len(lock['package']):
        raise ValueError('Multiple locked versions require an explicit fork selection')
    roots = tomllib.loads((RUNTIME / 'pyproject.toml').read_text())['tool']['mediawell']['runtime-groups']
    platforms = list(mac_platforms((14, 0), 'arm64'))
    tags = list(cpython_tags((3, 12), platforms=platforms)) + list(compatible_tags((3, 12), 'cp312', platforms))
    ranks = {tag: n for n, tag in reversed(list(enumerate(tags)))}
    groups = {}
    for group, names in roots.items():
        visited = set()
        pending = [(name, ()) for name in names]
        while pending:
            name, extras = pending.pop()
            if (name, extras) in visited:
                continue
            visited.add((name, extras))
            package = packages[name]
            edges = list(package.get('dependencies', []))
            for extra in extras:
                edges += package.get('optional-dependencies', {}).get(extra, [])
            for edge in edges:
                if 'marker' not in edge or any(Marker(edge['marker']).evaluate(TARGET | {'extra': e}) for e in ('', *extras)):
                    pending.append((edge['name'], tuple(sorted(edge.get('extra', [])))))
        groups[group] = {'roots': {name: packages[name]['version'] for name in names},
                         'packages': sorted({name for name, _ in visited})}
    if HEAVY.intersection(groups['base']['packages']):
        raise ValueError('Heavy inference dependency entered the base')
    artifacts = []
    for name in sorted({name for g in groups.values() for name in g['packages']}):
        package = packages[name]
        candidates = []
        for wheel in package.get('wheels', []):
            filename = Path(urlsplit(wheel['url']).path).name
            wheel_tags = parse_wheel_filename(filename)[3]
            matched = [ranks[tag] for tag in wheel_tags if tag in ranks]
            if matched:
                candidates.append((min(matched), filename, wheel, wheel_tags))
        if not candidates:
            raise ValueError('No locked cp312 macOS 14 arm64 wheel: ' + name)
        _, filename, wheel, wheel_tags = min(candidates, key=lambda c: (c[0], c[1]))
        artifacts.append(dict(name=name, version=package['version'], filename=filename,
                              source=wheel['url'], sha256=wheel['hash'].removeprefix('sha256:'),
                              download_bytes=wheel['size'], installed_bytes=None,
                              tags=sorted(str(tag) for tag in wheel_tags), ownership='MediaWell staged runtime',
                              groups=[g for g in groups if name in groups[g]['packages']]))
    return dict(schema_version=1, target={'os': 'darwin', 'architecture': 'arm64', 'python_abi': 'cp312', 'minimum_os': '14.0'},
                lock_sha256=digest(RUNTIME / 'uv.lock'), groups=groups, artifacts=artifacts,
                peak_setup_bytes=None, size_state='archive sizes from lock; expanded and peak require measurement',
                optional_qualification='membership only; optional combinations not executed')


def requirements(manifest, group):
    return '# Generated by desktop/tools/prepare-mediawell-base-runtime.py --export; do not resolve.\n' + ''.join(
        f"{a['name']} @ {a['source']} --hash=sha256:{a['sha256']}\n"
        for a in manifest['artifacts'] if group in a['groups'])


def export():
    manifest = export_manifest()
    (RUNTIME / 'manifest-mediawell-runtime-groups.json').write_text(json.dumps(manifest, indent=2) + '\n')
    for group in manifest['groups']:
        (RUNTIME / f'requirements-mediawell-{group.replace("_", "-")}.txt').write_text(requirements(manifest, group))
    return manifest


def isolated_env(work):
    env = {'PATH': str(BUNDLED / 'bin') + ':/usr/bin:/bin', 'HOME': str(work / 'home'),
           'TMPDIR': str(work / 'tmp'), 'XDG_CACHE_HOME': str(work / 'cache'),
           'UV_CACHE_DIR': str(work / 'uv-cache'), 'UV_NO_CONFIG': '1', 'UV_PYTHON_DOWNLOADS': 'never',
           'PYTHONPATH': str(ROOT), 'PYTHONDONTWRITEBYTECODE': '1',
           'SESSION_SEARCH_DESKTOP': '1', 'SESSION_SEARCH_DATA': str(work / 'data'),
           'SESSION_SEARCH_TOKEN': 'synthetic-base-qualification', 'SESSION_SEARCH_PORT': '19876',
           'HF_HOME': str(work / 'models'), 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1',
           'HF_HUB_DISABLE_TELEMETRY': '1', 'DO_NOT_TRACK': '1'}
    for key in ('HOME', 'TMPDIR', 'XDG_CACHE_HOME', 'SESSION_SEARCH_DATA', 'HF_HOME'):
        Path(env[key]).mkdir(parents=True, exist_ok=True)
    return env


def tree_bytes(path):
    return sum(p.stat().st_size for p in path.rglob('*') if p.is_file() and not p.is_symlink())


def qualify(manifest, allow_download=False, unit_tests=False):
    if platform.system() != 'Darwin' or platform.machine() != 'arm64' or sys.version_info[:2] != (3, 12):
        raise ValueError('Qualification requires bundled CPython 3.12 on Apple Silicon macOS')
    SCRATCH.mkdir(parents=True, exist_ok=True)
    receipt = dict(lock_sha256=manifest['lock_sha256'], artifacts=[], downloaded_bytes=0, reused_archive_bytes=0,
                   installed_bytes=None, peak_setup_bytes=None, success=False)
    # mkdtemp is beneath the repository and always removed, including failures.
    with tempfile.TemporaryDirectory(prefix='run-', dir=SCRATCH) as directory:
        work = Path(directory)
        env = isolated_env(work)
        try:
            wheels = work / 'wheels'
            wheels.mkdir()
            # Only intact wheel archives can be reused with their original SHA-256.
            # uv's unpacked archive-v0 cache is not an original wheel artifact.
            cache = ROOT / '.build/cache/uv-wheels'
            for artifact in manifest['artifacts']:
                if 'base' not in artifact['groups']:
                    continue
                target = wheels / artifact['filename']
                existing = next((p for p in cache.rglob(artifact['filename']) if p.is_file() and digest(p) == artifact['sha256']), None)
                if existing:
                    shutil.copyfile(existing, target)
                    mode = 'reused_archive'
                else:
                    if not allow_download:
                        raise ValueError('Missing verified wheel; use --allow-download: ' + artifact['filename'])
                    url = artifact['source']
                    if urlsplit(url).scheme != 'https' or urlsplit(url).hostname != 'files.pythonhosted.org':
                        raise ValueError('Unexpected locked source')
                    with urllib.request.urlopen(url, timeout=60) as source, target.open('xb') as out:
                        shutil.copyfileobj(source, out)
                    mode = 'downloaded'
                if target.stat().st_size != artifact['download_bytes'] or digest(target) != artifact['sha256']:
                    raise ValueError('Wheel checksum/size mismatch: ' + target.name)
                receipt[mode + '_bytes'] += target.stat().st_size
                receipt['artifacts'].append(artifact | {'preparation': mode})
            req = work / 'requirements-base.txt'
            req.write_text(''.join(f"{a['name']}=={a['version']} --hash=sha256:{a['sha256']}\n" for a in receipt['artifacts']))
            uv = BUNDLED / 'bin/uv'
            python = BUNDLED / 'python/bin/python3'
            venv = work / 'venv'
            commands = [[uv, 'venv', '--python', python, venv],
                        [uv, 'pip', 'install', '--python', venv / 'bin/python', '--offline', '--no-index', '--find-links', wheels,
                         '--require-hashes', '--only-binary', ':all:', '--link-mode', 'copy', '-r', req],
                        [uv, 'pip', 'check', '--python', venv / 'bin/python']]
            with (SCRATCH / 'preparation.log').open('w') as log:
                for command in commands:
                    print('COMMAND', ' '.join(map(str, command)), file=log, flush=True)
                    subprocess.run(list(map(str, command)), env=env, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, check=True)
            receipt['installed_bytes'] = tree_bytes(venv)
            receipt['installed_byte_scope'] = 'venv regular files; bundled Python is linked, not included'
            receipt['bundled_python_regular_file_bytes'] = tree_bytes(BUNDLED / 'python')
            receipt['python_version'] = subprocess.check_output([str(python), '--version'], env=env, text=True).strip()
            receipt['uv_version'] = subprocess.check_output([str(uv), '--version'], env=env, text=True).strip()
            receipt['wheel_archive_bytes'] = tree_bytes(wheels)
            receipt['tools'] = {str(p.relative_to(BUNDLED)): {'sha256': digest(p), 'bytes': p.stat().st_size} for p in
                                (uv, python.resolve(), BUNDLED / 'bin/ffmpeg', BUNDLED / 'bin/ffprobe')}
            profile = '(version 1)(allow default)(deny network*)(allow network* (local unix-socket) (remote unix-socket))'
            (SCRATCH / 'network-denial.sb').write_text(profile + '\n')
            receipt['network_sandbox'] = profile
            with (SCRATCH / 'qualification.log').open('w') as log:
                command = ['/usr/bin/sandbox-exec', '-p', profile, str(venv / 'bin/python'), str(ROOT / 'desktop/tools/qualify-mediawell-base-runtime.py')]
                probe = subprocess.Popen(command, env=env, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
                try:
                    result = probe.wait(timeout=180)
                    if result:
                        raise subprocess.CalledProcessError(result, command)
                except BaseException:
                    # This newly created process group belongs solely to this probe.
                    try:
                        os.killpg(probe.pid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    try:
                        probe.wait(timeout=15)
                    except subprocess.TimeoutExpired:
                        os.killpg(probe.pid, signal.SIGKILL)
                        probe.wait(timeout=5)
                    raise
            test_guard = work / 'test-environment'
            test_guard.mkdir()
            (test_guard / 'sitecustomize.py').write_text(
                'import tempfile\nfrom pathlib import Path\noriginal = tempfile.mkdtemp\n'
                'def owned_mkdtemp(suffix=None, prefix=None, dir=None):\n'
                f'    if dir is not None and Path(dir).resolve() == Path({str(ROOT / ".build")!r}):\n'
                f'        dir = {str(work / "tmp")!r}\n'
                '    return original(suffix=suffix, prefix=prefix, dir=dir)\n'
                'tempfile.mkdtemp = owned_mkdtemp\n')
            test_env = env | {'PYTHONPATH': str(test_guard) + os.pathsep + str(ROOT / 'tests') + os.pathsep + str(ROOT)}
            with (SCRATCH / 'focused-python.log').open('w') as log:
                subprocess.run([str(venv / 'bin/python'), '-m', 'unittest', 'tests.test_base_runtime',
                                'tests.test_teaching_engine', 'tests.test_grounded_generation_protocol',
                                'tests.test_role_inference.RoleInferenceTests.test_explicit_unsupported_roles_and_readiness_only_require_selected_media_roles',
                                'tests.test_role_inference.RoleInferenceTests.test_cached_transcript_does_not_require_an_unused_speech_provider', '-v'],
                               env=test_env, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=180)
            if unit_tests:
                with (SCRATCH / 'full-python.log').open('w') as log:
                    # Demo API tests expect demo mode; redirect DATA before importing
                    # the API so even that mode has no access to the real demo data.
                    suite = ("from pathlib import Path; import os; import rag_worker.storage as storage; "
                             "storage.DATA=Path(os.environ['SESSION_SEARCH_DATA']); import unittest; "
                             "result=unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.discover('tests')); "
                             "raise SystemExit(not result.wasSuccessful())")
                    subprocess.run([str(venv / 'bin/python'), '-c', suite],
                                   env=test_env | {'SESSION_SEARCH_DESKTOP': '0'}, cwd=ROOT,
                                   stdout=log, stderr=subprocess.STDOUT, check=True, timeout=600)
            receipt['success'] = True
        finally:
            receipt['disposable_fixture_removed_on_exit'] = True
            (SCRATCH / 'receipt-mediawell-base-runtime.json').write_text(json.dumps(receipt, indent=2) + '\n')
    print(json.dumps({k: v for k, v in receipt.items() if k not in ('artifacts', 'tools')}, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--export', action='store_true')
    parser.add_argument('--qualify', action='store_true')
    parser.add_argument('--allow-download', action='store_true')
    parser.add_argument('--unit-tests', action='store_true', help='Run the full Python unit suite once after qualification')
    args = parser.parse_args()
    manifest = export() if args.export else export_manifest()
    if args.qualify:
        qualify(manifest, args.allow_download, args.unit_tests)
    elif not args.export:
        parser.error('Choose --export or --qualify')

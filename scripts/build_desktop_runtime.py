"""Stage an allowlisted, relocatable macOS ARM64 runtime; never package corpus data."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD = ROOT / '.build'
RESOURCES = ROOT / 'desktop/resources'
PACKAGE = json.loads((ROOT / 'package.json').read_text())
# Reusable verified build inputs live in the ignored project cache, never in packages.
CACHE = BUILD / 'cache'
UV_VERSION = '0.9.5'
UV_URL = f'https://github.com/astral-sh/uv/releases/download/{UV_VERSION}/uv-aarch64-apple-darwin.tar.gz'
UV_SHA256 = 'dc098ff224d78ed418e121fd374f655949d2c7031a70f6f6604eaf016a130433'
UV_LICENCES = {'LICENSE-MIT': '860e3d7a86b84e6a7012c7a635fc64df475cebc6cce34dfeb73a5982ec58176c',
               'LICENSE-APACHE': 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4'}
PYTHON_VERSION, PYTHON_BUILD = '3.12.12', '20251014'
PYTHON_FILE = f'cpython-{PYTHON_VERSION}+{PYTHON_BUILD}-aarch64-apple-darwin-install_only_stripped.tar.gz'
PYTHON_URL = f'https://github.com/astral-sh/python-build-standalone/releases/download/{PYTHON_BUILD}/' + PYTHON_FILE.replace('+', '%2B')
PYTHON_SHA256 = '84cb7acbf75264982c8bdd818bfa1ff0f1eb76007b48a5f3e01d28633b46afdf'
UV_TOOL = CACHE / f'tools/uv-{UV_VERSION}/bin/uv'
PYTHON_ROOT = CACHE / f'python/cpython-{PYTHON_VERSION}-macos-aarch64-none'
FFMPEG_VERSION = '8.0.1'
FFMPEG_URL = 'https://codeload.github.com/FFmpeg/FFmpeg/tar.gz/refs/tags/n8.0.1'
FFMPEG_SHA256 = '679aa13a19415d5ddab91e580084e3ab20c963c8240001e5cbb955a97bdd81b1'
CONFIGURE = ['--prefix=/usr/local', '--disable-autodetect', '--disable-shared', '--enable-static',
             '--disable-doc', '--disable-debug', '--disable-ffplay', '--disable-network',
             '--disable-avdevice', '--enable-videotoolbox', '--enable-audiotoolbox',
             '--extra-cflags=-mmacosx-version-min=14.0', '--extra-ldflags=-mmacosx-version-min=14.0']


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def run(args, **kwargs):
    return subprocess.run([str(a) for a in args], check=True, **kwargs)


def fetch(url, target, sha256):
    """An official pinned download, kept only if its SHA-256 matches."""
    if target.exists() and digest(target) == sha256:
        return target
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + '.download')
    with urllib.request.urlopen(url, timeout=300) as source, partial.open('wb') as out:
        shutil.copyfileobj(source, out)
    if digest(partial) != sha256:
        partial.unlink()
        raise ValueError(f'Checksum mismatch for {url}')
    partial.replace(target)
    return target


def pinned_tools():
    """uv and python-build-standalone CPython at their recorded versions and hashes."""
    downloads = CACHE / 'downloads'
    if not UV_TOOL.is_file():
        archive = fetch(UV_URL, downloads / f'uv-{UV_VERSION}/uv-aarch64-apple-darwin.tar.gz', UV_SHA256)
        extract = CACHE / f'tools/uv-{UV_VERSION}/extract'
        shutil.rmtree(extract, ignore_errors=True)
        extract.mkdir(parents=True)
        with tarfile.open(archive) as tar:
            tar.extractall(extract, filter='data')
        UV_TOOL.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(extract / 'uv-aarch64-apple-darwin/uv', UV_TOOL)
        shutil.rmtree(extract)
    for name, sha256 in UV_LICENCES.items():
        fetch(f'https://raw.githubusercontent.com/astral-sh/uv/{UV_VERSION}/{name}', UV_TOOL.parent.parent / name, sha256)
    if not (PYTHON_ROOT / 'BUILD').is_file():
        fetch(PYTHON_URL, downloads / f'python-build-standalone/{PYTHON_BUILD}/{PYTHON_FILE}', PYTHON_SHA256)
        # uv installs from the verified local mirror and checks its own pinned hash too.
        env = {'HOME': os.environ['HOME'], 'PATH': '/usr/bin:/bin', 'UV_NO_CONFIG': '1', 'UV_CACHE_DIR': str(CACHE / 'uv-tool-cache'),
               'UV_PYTHON_INSTALL_DIR': str(CACHE / 'python'), 'UV_PYTHON_INSTALL_MIRROR': (downloads / 'python-build-standalone').as_uri()}
        run([UV_TOOL, 'python', 'install', PYTHON_VERSION, '--no-bin'], env=env)
    if (PYTHON_ROOT / 'BUILD').read_text().strip() != PYTHON_BUILD:
        raise ValueError('Unexpected python-build-standalone build')
    return PYTHON_ROOT, UV_TOOL


def base_engine():
    """desktop/tools/stage-mediawell-base-engine.py, loaded by path (hyphenated name)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location('stage_base_engine', ROOT / 'desktop/tools/stage-mediawell-base-engine.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def runtime_catalogue():
    """Pinned package groups and model identities the app's runtime planner reads."""
    groups = json.loads((ROOT / 'desktop-runtime/manifest-mediawell-runtime-groups.json').read_text())
    models = json.loads((ROOT / 'docs/design/2026-10-26-mediawell-runtime-setup/spec-mediawell-runtime-groups.json').read_text())['models']
    return {'manifest': groups, 'models': models}


def empty_generated(path):
    # Only these two generated directories are replaceable by this script.
    if path not in (RESOURCES / 'engine', RESOURCES / 'runtime') or path.is_symlink():
        raise ValueError('Refusing unsafe staging target')
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True)


def media_tools():
    archive = BUILD / 'sources/ffmpeg-n8.0.1.tar.gz'
    archive.parent.mkdir(parents=True, exist_ok=True)
    if not archive.exists():
        partial = archive.with_suffix('.download')
        with urllib.request.urlopen(FFMPEG_URL, timeout=120) as source, partial.open('wb') as out:
            shutil.copyfileobj(source, out)
        if digest(partial) != FFMPEG_SHA256:
            partial.unlink()
            raise ValueError('FFmpeg source checksum mismatch')
        partial.replace(archive)
    if digest(archive) != FFMPEG_SHA256:
        raise ValueError('FFmpeg source checksum mismatch')
    source = archive.parent / 'FFmpeg-n8.0.1'
    if not source.exists():
        with tarfile.open(archive) as tar:
            tar.extractall(archive.parent, filter='data')
    build = BUILD / 'ffmpeg-static'
    build.mkdir(exist_ok=True)
    if not all((build / name).exists() for name in ('ffmpeg', 'ffprobe')):
        with (build / 'configure-summary.txt').open('w') as log:
            run([source / 'configure', *CONFIGURE], cwd=build, stdout=log, stderr=subprocess.STDOUT)
        with (build / 'build-output.txt').open('w') as log:
            run(['make', '-j8'], cwd=build, stdout=log, stderr=subprocess.STDOUT)
    for name in ('ffmpeg', 'ffprobe'):
        dependencies = subprocess.check_output(['otool', '-L', str(build / name)], text=True)
        for line in dependencies.splitlines()[1:]:
            dependency = line.strip().split(' (')[0]
            if not dependency.startswith(('/usr/lib/', '/System/Library/')):
                raise ValueError(f'{name} is not standalone: {dependency}')
    licence = subprocess.check_output([str(build / 'ffmpeg'), '-L'], stderr=subprocess.STDOUT, text=True)
    if '--enable-gpl' in licence or '--enable-nonfree' in licence:
        raise ValueError('Expected LGPL-only media build')
    return build, source, archive


def stage_runtime(python_root, uv):
    target = RESOURCES / 'runtime'
    empty_generated(target)
    bin_dir = target / 'bin'
    bin_dir.mkdir()
    # Copy only the managed base interpreter, never a developer virtualenv.
    if not (python_root / 'BUILD').is_file() or (python_root / 'pyvenv.cfg').exists():
        raise ValueError('Supply a python-build-standalone installation root')
    for link in python_root.rglob('*'):
        if link.is_symlink() and not link.resolve().is_relative_to(python_root.resolve()):
            raise ValueError('Python installation contains an external symlink')
    shutil.copytree(python_root, target / 'python', symlinks=True,
                    ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    shutil.copy2(uv.resolve(), bin_dir / 'uv')
    media, source, archive = media_tools()
    for name in ('ffmpeg', 'ffprobe'):
        shutil.copy2(media / name, bin_dir / name)
        run(['strip', '-x', bin_dir / name], stdout=subprocess.DEVNULL)
        run(['codesign', '--force', '--sign', '-', bin_dir / name], capture_output=True)
    notices = target / 'notices'
    notices.mkdir()
    for name in ('COPYING.LGPLv2.1', 'COPYING.LGPLv3', 'LICENSE.md'):
        shutil.copy2(source / name, notices / ('ffmpeg-' + name))
    shutil.copy2(archive, notices / archive.name)
    (notices / 'ffmpeg-build.txt').write_text('Version: '+FFMPEG_VERSION+'\nSource: '+FFMPEG_URL+'\nSHA256: '+FFMPEG_SHA256+'\nConfigure: '+' '.join(CONFIGURE)+'\nBuild: make -j8\nStandalone command-line tools; no external third-party libraries.\n')
    for name in ('LICENSE-MIT', 'LICENSE-APACHE'):
        path = uv.resolve().parent.parent / name
        if not path.exists():
            raise ValueError('uv licence files must accompany the build tool')
        shutil.copy2(path, notices / ('uv-' + name))
    shutil.copy2(target / 'python/lib/python3.12/LICENSE.txt', notices / 'python-LICENSE.txt')
    # The basic engine (base closure only) starts the library offline; optional groups are
    # prepared later in app-owned environments. Its files are in the manifest below.
    base_engine().stage(target / 'base-engine', CACHE / 'base-engine-wheels', target / 'python/bin/python3', bin_dir / 'uv',
                        allow_download=True, python_identity={'version': PYTHON_VERSION, 'build': PYTHON_BUILD, 'archive_sha256': PYTHON_SHA256})
    # Validate relocation before packaging; never inherit Homebrew discovery.
    run([target / 'python/bin/python3', '-I', '-c', 'import ssl,sqlite3,venv; print("Bundled Python ready")'])
    run([bin_dir / 'ffprobe', '-version'], stdout=subprocess.DEVNULL)
    manifest = {'python_version': PYTHON_VERSION, 'python_build': (python_root / 'BUILD').read_text().strip(),
                'python_source': PYTHON_URL, 'python_archive_sha256': PYTHON_SHA256, 'uv_source': UV_URL, 'uv_archive_sha256': UV_SHA256,
                'uv_version': subprocess.check_output([str(bin_dir/'uv'),'--version'], text=True).strip(),
                'ffmpeg_version': FFMPEG_VERSION, 'ffmpeg_source_sha256': FFMPEG_SHA256,
                'files': {str(p.relative_to(target)):digest(p) for p in sorted(target.rglob('*')) if p.is_file() and not p.is_symlink()}}
    (target / 'manifest-runtime.json').write_text(json.dumps(manifest, indent=2)+'\n')


def stage_engine():
    target = RESOURCES / 'engine'
    empty_generated(target)
    (target / 'rag_worker').mkdir()
    for path in (ROOT / 'rag_worker').glob('*.py'):
        if path.is_symlink():
            raise ValueError('Engine source symlinks are not allowed')
        shutil.copy2(path, target / 'rag_worker' / path.name)
    web = ROOT / 'web/dist'
    if not (web / 'index.html').is_file():
        raise ValueError('Build the frontend before staging the engine')
    for path in web.rglob('*'):
        if path.is_symlink():
            raise ValueError('Web build symlinks are not allowed')
    shutil.copytree(web, target / 'web/dist')
    shutil.copy2(ROOT / 'desktop-runtime/requirements-desktop.txt', target / 'requirements-desktop.txt')
    (target / 'runtime-catalogue-mediawell.json').write_text(json.dumps(runtime_catalogue(), indent=1) + '\n')
    (target / 'release-mediawell.json').write_text(json.dumps({'product': PACKAGE['productName'], 'version': PACKAGE['version'],
                                                            'app_id': 'uk.org.mediawell.desktop', 'contains_private_data': False}) + '\n')
    for forbidden in ('.data', '.venv', 'node_modules', 'session-search.sqlite3'):
        if any(p.name == forbidden for p in target.rglob('*')):
            raise ValueError('Forbidden build input')
    print('Engine staged from allowlisted Python sources, web assets and dependency hashes.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--python-root', type=Path, help='python-build-standalone root (default: pinned project cache)')
    parser.add_argument('--uv', type=Path, help='uv binary with LICENSE files two levels up (default: pinned project cache)')
    build_mode = parser.add_mutually_exclusive_group()
    build_mode.add_argument('--engine-only', action='store_true')
    build_mode.add_argument('--runtime-only', action='store_true')
    args = parser.parse_args()
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        parser.error('Build on Apple Silicon macOS')
    RESOURCES.mkdir(parents=True, exist_ok=True)
    if not args.engine_only:
        python_root, uv = (args.python_root, args.uv) if args.python_root and args.uv else pinned_tools()
        stage_runtime(python_root.resolve(), uv)
    if not args.runtime_only:
        stage_engine()

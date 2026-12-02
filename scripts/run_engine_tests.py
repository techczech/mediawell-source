"""Prepare a fresh worktree for full engine unittest discovery."""
import argparse
import os
from collections import Counter
from contextlib import ExitStack
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
BUNDLED_BIN = Path('desktop/resources/runtime/bin')
TEST_BIN_ENV = 'MULTIWELL_TEST_RUNTIME_BIN'
COMMAND = '~/.local/bin/agent-run -- python3 scripts/run_engine_tests.py'
MEDIA_TOOLS = ('ffmpeg', 'ffprobe')


def media_source():
    local = ROOT / BUNDLED_BIN
    if all(shutil.which(str(local / name)) for name in MEDIA_TOOLS):
        return local
    worktrees = subprocess.check_output(['git', 'worktree', 'list', '--porcelain', '-z'], cwd=ROOT, text=True)
    main = Path(worktrees.split('\0', 1)[0].removeprefix('worktree '))
    directory = main / BUNDLED_BIN
    missing = [name for name in MEDIA_TOOLS if not shutil.which(str(directory / name))]
    if not missing:
        return directory
    raise SystemExit(f'Missing bundled {", ".join(missing)} in {directory}. Use an already staged bundle and run {COMMAND}.')


def discover():
    import unittest

    result = unittest.main(module=None, argv=['unittest', 'discover', '-s', 'tests', '--durations', '10'],
                           exit=False).result
    print(f'Engine suite: {result.testsRun} tests, {len(result.failures)} failures, '
          f'{len(result.errors)} errors, {len(result.skipped)} skipped', flush=True)
    for reason, count in sorted(Counter(reason for _, reason in result.skipped).items()):
        print(f'Engine skip: {count} × {reason}', flush=True)
    return 0 if result.wasSuccessful() else 1


def run(*, staged=False, media_tools=None):
    for name in ('uv', 'node', 'npm'):
        if not shutil.which(name):
            raise SystemExit(f'Missing {name}. Install it and run {COMMAND}.')
    if os.path.lexists(ROOT / '.data'):
        raise SystemExit(f'Use a worktree without .data and run {COMMAND}.')
    if media_tools is not None:
        tools = media_tools.resolve()
        for name in MEDIA_TOOLS:
            if not shutil.which(str(tools / name)):
                raise SystemExit(f'Missing required media tool {tools / name}.')
    else:
        source = media_source()
    build = ROOT / '.build'
    if build.is_symlink():
        raise SystemExit(f'Use a checkout with a local .build directory and run {COMMAND}.')
    build.mkdir(exist_ok=True)
    with ExitStack() as cleanup:
        scratch = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix='e-', dir=build)))
        if media_tools is None:
            tools = scratch / 'bin'
            tools.mkdir()
            for name in MEDIA_TOOLS:
                shutil.copy2(source / name, tools / name)
            print(f'Engine test media tools staged from {source}', flush=True)
        else:
            print(f'Engine test media tools supplied from {tools}', flush=True)

        venv = ROOT / '.venv' if staged else scratch / 'venv'
        env = {key: value for key, value in os.environ.items()
               if not key.startswith('SESSION_SEARCH_') and key != 'PYTHONPATH'}
        env.update(TMPDIR=str(scratch), TMP=str(scratch), TEMP=str(scratch),
                   UV_PROJECT_ENVIRONMENT=str(venv), PYTHONDONTWRITEBYTECODE='1')
        if not staged:
            subprocess.run(['uv', 'sync', '--frozen'], cwd=ROOT, env=env, check=True)

        modules = ROOT / 'node_modules'
        if not os.path.lexists(modules):
            if staged:
                raise SystemExit('Staged engine checks need the desktop dependencies.')
            # The real broker's ES module imports resolve from the checkout.
            def remove_modules():
                if modules.is_dir():
                    shutil.rmtree(modules)

            cleanup.callback(remove_modules)
            subprocess.run(['npm', 'ci', '--ignore-scripts', '--omit=dev'], cwd=ROOT, env=env, check=True)

        env[TEST_BIN_ENV] = str(tools)
        env['SESSION_SEARCH_FFMPEG'] = str(tools / 'ffmpeg')
        if media_tools is not None:
            env['SESSION_SEARCH_FFPROBE'] = str(tools / 'ffprobe')
        env['PATH'] = os.pathsep.join((str(tools), env.get('PATH', os.defpath)))
        return subprocess.run([venv / 'bin/python', '-c',
                               'from scripts.run_engine_tests import discover; raise SystemExit(discover())'],
                              cwd=ROOT, env=env).returncode


def terminate(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--staged', action='store_true', help='Use the existing project test venv and Node modules.')
    parser.add_argument('--media-tools', type=Path, metavar='BIN_DIR',
                        help='Use ffmpeg and ffprobe from this directory without searching other worktrees.')
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, terminate)
    try:
        raise SystemExit(run(staged=args.staged, media_tools=args.media_tools))
    except subprocess.CalledProcessError as error:
        print(f'Engine test setup failed while running {error.cmd[0]} (exit {error.returncode}).', file=sys.stderr)
        raise SystemExit(error.returncode)

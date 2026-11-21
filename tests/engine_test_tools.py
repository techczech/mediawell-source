"""Resolve fixture tools without failing during test discovery."""
import os
from pathlib import Path
import shutil

from scripts.run_engine_tests import BUNDLED_BIN, COMMAND, ROOT, TEST_BIN_ENV


def bundled_tool(name):
    return Path(os.environ.get(TEST_BIN_ENV, ROOT / BUNDLED_BIN)) / name


def require_tool(test, name, path=None):
    executable = shutil.which(str(path) if path is not None else name)
    if not executable:
        test.fail(f'Missing {name}. Run {COMMAND}.')
    return executable

"""Measure public Browse appends: python -m tests.perf.browse_append SCRATCH.

SCRATCH must be an existing disposable directory. Each run leaves its own
synthetic fixtures there. Remembering the first page and discovery are untimed.
"""
import argparse
import os
from pathlib import Path
import tempfile
import time
from unittest.mock import patch


def measure(base, appends):
    from fastapi.testclient import TestClient
    from rag_worker.api import app
    from rag_worker.browse_store import BrowseStore, PAGE_ITEMS

    root = base / 'source'
    root.mkdir()
    for index in range((appends + 1) * PAGE_ITEMS):
        (root / f'{index:05}.txt').write_text('synthetic')
    url = 'http://127.0.0.1:19876'
    auth = {'Authorization': 'Bearer synthetic-launch-token', 'Origin': url}
    st = root.stat()
    pages_read = 0
    read = BrowseStore._read

    def count_read(store, name, *args, **kwargs):
        nonlocal pages_read
        data = read(store, name, *args, **kwargs)
        if name.startswith('page-'):
            pages_read += 1
        return data

    def checked(response):
        response.raise_for_status()
        return response.json()

    with TestClient(app, base_url=url, headers=auth) as client:
        grant = checked(client.post('/api/browse-control/grant',
                                    json={'path': str(root), 'device': str(st.st_dev), 'inode': str(st.st_ino)},
                                    headers={'X-MediaWell-Browse-Control': 'c' * 64}))
        location = grant['locationId']
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            state = checked(client.get(f'/api/browse/locations/{location}'))
            if state['discovery'] == 'complete':
                break
            if state['discovery'] in ('failed', 'stopped'):
                raise RuntimeError(state)
            time.sleep(0.02)
        else:
            raise RuntimeError('Discovery did not complete')

        body = {'locationId': location}
        saved = checked(client.post('/api/browse/remember', json=body))
        route = '/api/browse/workspaces/' + saved['workspaceId'] + '/append'
        with patch.object(BrowseStore, '_read', count_read):
            start = time.perf_counter()
            for index in range(appends):
                saved = checked(client.post(route, json=body))
                expected = (index + 2) * PAGE_ITEMS if index + 1 < appends else None
                if saved['inventoryNextOffset'] != expected:
                    raise RuntimeError(f'Unexpected append offset at append {index + 1}: {saved}')
            elapsed = time.perf_counter() - start
        print(f'{appends:>3} appends  {pages_read:>6} page reads  {elapsed:8.3f} s  {base}', flush=True)


def main():
    import subprocess
    import sys

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('scratch', type=Path)
    parser.add_argument('--appends', type=int, nargs='+', default=[10, 40, 160])
    args = parser.parse_args()
    worker = ('from pathlib import Path; import sys; from tests.perf.browse_append import measure; '
              'measure(Path(sys.argv[1]), int(sys.argv[2]))')
    for appends in args.appends:
        base = Path(tempfile.mkdtemp(prefix=f'append-{appends}-', dir=args.scratch)).resolve()
        data = base / 'data'
        data.mkdir(mode=0o700)
        env = {key: value for key, value in os.environ.items() if not key.startswith('SESSION_SEARCH_')}
        env.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(data), SESSION_SEARCH_PORT='19876',
                   SESSION_SEARCH_TOKEN='synthetic-launch-token', SESSION_SEARCH_BROWSE_CONTROL='c' * 64,
                   HF_HOME=str(base / 'models'))
        subprocess.run([sys.executable, '-B', '-c', worker, str(base), str(appends)], env=env, check=True)


if __name__ == '__main__':
    main()

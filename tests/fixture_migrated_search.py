"""Made-up data in the layout migration leaves: for desktop/tests/mediawell-migrated-search.test.cjs.

`make <base>` builds a vault whose index is at vaults/indexes/<id>, holding a recording bound inside that
index, with an empty folder at vaults/kept/<id>, as migration registers it. `find <base>` is the engine:
the body main sends arrives on stdin and the answer leaves on stdout. No model runs.
"""
import hashlib
import json
import os
from pathlib import Path
import sys

base = Path(sys.argv[2])
VAULT = 'a' * 32
os.environ.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(base / 'data'), SESSION_SEARCH_VAULT_INDEXES=str(base / 'vaults' / 'indexes'),
                  SESSION_SEARCH_TOKEN='synthetic', SESSION_SEARCH_PORT='8765', SESSION_SEARCH_VERSION='fixture')
(base / 'data').mkdir(exist_ok=True)
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np  # noqa: E402
from rag_worker import browse_api, catalogue_copy, desktop_inference, embedding_space  # noqa: E402
from rag_worker.storage import database, index_root  # noqa: E402
from rag_worker.vault_index import indexes  # noqa: E402


def vector(_text):
    values = np.zeros(768, dtype=np.float32)
    values[0] = 1
    return values


desktop_inference.local_encode = lambda inputs, query=False, batch_size=8: np.stack([vector(item) for item in inputs])
indexes.open(VAULT)
if sys.argv[1] == 'make':
    (base / 'outside').mkdir()
    with indexes.using(VAULT):
        root = Path(index_root())
        (root / 'imports').mkdir()
        rows = {'kept': root / 'imports' / 'talk.mp3', 'outside': base / 'outside' / 'talk.mp3'}
        with database() as db:
            db.execute('INSERT OR REPLACE INTO metadata VALUES(?,?)', (embedding_space.KEY, json.dumps(embedding_space.embedding_identity(), sort_keys=True)))
            for name, path in rows.items():
                data = f'made-up audio of {name}'.encode()
                path.write_bytes(data)
                sha = hashlib.sha256(data).hexdigest()
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,media_kind,status,index_version) VALUES(?,?,?,?,10,0,'t',1,'audio','indexed',3)",
                           (name, name, str(path), sha))
                db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)', (f'p-{name}', name, 1.0, 2.0, f'words of {name}', None, vector('').tobytes(), None))
                binding = catalogue_copy._fresh_binding(str(path.parent), str(path.parent), path.name, sha)
                db.execute('INSERT INTO canonical_source_bindings VALUES(?,?,?)', (name, sha, json.dumps(binding)))
else:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    app = FastAPI()
    app.include_router(browse_api.control)
    browse_api.CONTROL = 'made-up-control'
    answer = TestClient(app).post('/api/browse-control/find', content=sys.stdin.buffer.read(), headers={browse_api.CONTROL_HEADER: 'made-up-control'})
    print(json.dumps({'status': answer.status_code, 'body': answer.json()}))

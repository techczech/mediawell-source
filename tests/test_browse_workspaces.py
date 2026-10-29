"""Public engine routes; synthetic fixtures only in the owned operation test home."""
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_browse_access as access
access.SCRATCH = access.ROOT / '.build/ticket04/engine-operations/fixtures'


class WorkspaceRoutes(__import__("unittest").TestCase):
    CONTROL = access.EngineRouteTests.CONTROL
    run_engine = access.EngineRouteTests.run_engine
    def test_workspace_restart_and_view(self):
        self.run_engine('''
from rag_worker import browse_api
base = Path(os.environ['TEST_BASE'])
store = base / 'data/browse-workspaces'
assert get('/api/browse/workspaces').status_code == 200
assert not store.exists()
location = grant(base / 'granted').json()['locationId']
settle(location)
rows = get(f'/api/browse/locations/{location}/items').json()['items']
assert not store.exists()
def post(route, body):
    return client.post(route, json=body, headers=AUTH)
ref = {k: rows[0][k] for k in ('locationId', 'itemId', 'revision')}
saved = post('/api/browse/remember', {'locationId': location, 'view': {'selection': [ref], 'layout': 'grid'}})
assert saved.status_code == 200, saved.text
workspace = saved.json()['workspaceId']
route = '/api/browse/workspaces/' + workspace
loaded = get(route).json()
assert len(loaded['items']) == len(rows)
assert loaded['sourceBindingValidationNeeded'] and loaded['availability'] == 'offline'
assert loaded['root']['inventoryComplete']
pages = {p.name: p.read_bytes() for p in store.glob('page-*')}
assert post(route + '/view', {'view': {'layout': 'picture'}}).status_code == 200
assert pages == {p.name: p.read_bytes() for p in store.glob('page-*')}
from rag_worker.browse_workspaces import WorkspaceOperations
browse_api.workspaces.close()
browse_api.registry.close()
from rag_worker.browse_locations import LocationRegistry
browse_api.registry = LocationRegistry()
browse_api.workspaces = WorkspaceOperations(base / 'data', browse_api.registry, browse_api.associations)
assert get(route).json()['view']['layout'] == 'picture'
assert get('/api/browse/workspaces').json()['workspaces'][0]['workspaceId'] == workspace
assert get(f"/api/browse/items/{ref['locationId']}/{ref['itemId']}", revision=ref['revision']).status_code == 404
browse_api.close()
''')

    def test_refusals_and_failure_preserve_saved(self):
        self.run_engine('''
from rag_worker import browse_api
from unittest.mock import patch
base = Path(os.environ['TEST_BASE'])
location = grant(base / 'granted').json()['locationId']
settle(location)
def post(body):
    return client.post('/api/browse/remember', json=body, headers=AUTH)
assert post({'locationId': '0'*32}).status_code == 404
assert post({'locationId': location, 'path': str(base)}).status_code == 422
assert post({'locationId': location, 'view': {'selection': [{'locationId': location, 'itemId': '0'*32, 'revision': '0'*64}]}}).status_code == 404
assert post({'locationId': location, 'view': {'filter': 'x'*2000}}).status_code == 422
assert client.post('/api/browse/remember', content=b'x'*131073, headers=AUTH).status_code == 413
assert client.post('/api/browse/remember', content=b'{', headers=AUTH).status_code == 422
assert client.post('/api/browse/remember', json={'locationId': location}).status_code in (401,403)
saved = post({'locationId': location})
assert saved.status_code == 200, saved.text
route = '/api/browse/workspaces/' + saved.json()['workspaceId']
before = get(route).json()
with patch('rag_worker.browse_store.os.write', side_effect=OSError(28, 'synthetic disk full')):
    assert client.post(route+'/view', json={'view': {'layout': 'picture'}}, headers=AUTH).status_code == 409
assert get(route).json() == before
(base/'granted').rename(base/'old-root')
(base/'granted').mkdir()
assert post({'locationId': location}).status_code == 409
assert get(route).json() == before
browse_api.close()
''')

    def test_partial_associations_and_integrity(self):
        self.run_engine('''
from rag_worker import browse_api
base = Path(os.environ['TEST_BASE'])
(base/'granted/notes.txt').write_text('Synthetic notes')
location = grant(base/'granted').json()['locationId']
settle(location)
rows = get(f'/api/browse/locations/{location}/items').json()['items']
refs = {r['name']: {k:r[k] for k in ('locationId','itemId','revision')} for r in rows}
assert client.post('/api/browse/associations', json={'target':refs['a.png'], 'text':refs['notes.txt'], 'confirmed':True}, headers=AUTH).status_code == 200
# A stopped inventory remains partial, even with known rows.
loc = browse_api.registry._location(location)
with loc.lock:
    loc.discovery = 'stopped'
saved = client.post('/api/browse/remember', json={'locationId':location}, headers=AUTH)
assert saved.status_code == 200, saved.text
route = '/api/browse/workspaces/'+saved.json()['workspaceId']
loaded = get(route).json()
assert not loaded['root']['inventoryComplete']
assert len(loaded['associations']) == 1
assert loaded['associations'][0]['sourceBindingValidationNeeded']
assert str(base) not in str(loaded)
store = base/'data/browse-workspaces'
page = next(store.glob('page-*'))
page.write_bytes(b'[]')
assert get(route).status_code == 409
browse_api.close()
''')

    def test_entry_bound_and_malformed_manifest(self):
        self.run_engine('''
from rag_worker import browse_api
base = Path(os.environ['TEST_BASE'])
location = grant(base/'granted').json()['locationId']
settle(location)
saved = client.post('/api/browse/remember', json={'locationId':location}, headers=AUTH)
assert saved.status_code == 200
route = '/api/browse/workspaces/'+saved.json()['workspaceId']
store = base/'data/browse-workspaces'
from unittest.mock import patch
with patch('rag_worker.browse_workspaces.MAX_ENTRIES', 1):
    assert client.post(route+'/view', json={'view':{}}, headers=AUTH).status_code == 409
manifest = next(store.glob('manifest-*'))
manifest_data = json.loads(manifest.read_bytes())
manifest_data['pages'] = ['0'*64]*100000
manifest.write_text(json.dumps(manifest_data))
assert get(route).status_code == 409
browse_api.close()
''')

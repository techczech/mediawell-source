"""Regression contracts for saved metadata authority, paging and typed refusals."""
import unittest
from test_browse_workspaces import WorkspaceRoutes

class EngineRepairs(unittest.TestCase):
    CONTROL = WorkspaceRoutes.CONTROL
    run_engine = WorkspaceRoutes.run_engine
    def test_replaced_key_never_grants_or_reads(self):
        self.run_engine('''
from rag_worker import browse_api
from rag_worker.browse_store import _json
from unittest.mock import patch
import hmac,hashlib
base=Path(os.environ['TEST_BASE'])
location=grant(base/'granted').json()['locationId'];settle(location)
w=client.post('/api/browse/remember',json={'locationId':location},headers=AUTH).json()['workspaceId']
s=browse_api.workspaces._store
v=s._record(w);other=base/'never-granted';other.mkdir();(other/'private.txt').write_text('synthetic confidential bytes')
st=other.stat();v['root'].update(parts=list(other.parts[1:]),device=str(st.st_dev),inode=str(st.st_ino))
v={k:x for k,x in v.items() if k not in ('_generation','_authenticated','authentication')}
key=b'X'*32;folder=base/'data/browse-workspaces';(folder/'workspace-key').write_bytes(key)
v['authentication']=hmac.new(key,_json(v),'sha256').hexdigest();(folder/s._manifests()[w]).write_bytes(_json(v))
headers={**AUTH,'x-mediawell-browse-control':CONTROL};route='/api/browse-control/workspaces/'+w
from test_browse_access import Spy
with patch.object(browse_api.registry,'grant',wraps=browse_api.registry.grant) as grants, Spy() as spy:
    r=client.post(route+'/reopen',json={},headers=headers)
    assert r.status_code==200,r.text
    assert r.json()=={'workspaceId':w,'availability':'needs-native-choice','locationId':None},r.text
    assert grants.call_count==0,grants.call_count
    assert not spy.read,spy.read
assert client.post(route+'/reopen',json={},headers=AUTH).status_code==403
assert str(other) not in get('/api/browse/workspaces/'+w).text
# Explicit fresh main grant still maps the unchanged saved rows despite forged root metadata.
fresh=grant(base/'granted').json()['locationId'];settle(fresh)
r=client.post(route+'/recover',json={'locationId':fresh},headers=headers)
assert r.status_code==200,r.text
assert len(r.json()['bindings'])==2,r.text
browse_api.close()
''')

    def test_page_before_decode(self):
        self.run_engine('''
from rag_worker import browse_api
from unittest.mock import patch
base=Path(os.environ['TEST_BASE']);location=grant(base/'granted').json()['locationId'];settle(location)
for i in range(21):
    assert client.post('/api/browse/remember',json={'locationId':location},headers=AUTH).status_code==200
s=browse_api.workspaces._store
for offset,limit in ((0,1),(9,3),(20,1)):
    with patch.object(s,'_read',wraps=s._read) as reads, patch.object(s,'_record',wraps=s._record) as decoded, patch.object(s,'_manifests',wraps=s._manifests) as scans:
        r=get('/api/browse/workspaces',offset=offset,limit=limit)
        assert r.status_code==200,r.text
        assert len(r.json()['workspaces'])==limit
        assert len([c for c in reads.call_args_list if c.args[0].startswith('manifest-')])==limit,reads.call_args_list
        assert decoded.call_count==limit,decoded.call_count
        assert scans.call_count==1,scans.call_count
        assert r.json()['nextOffset']==(offset+limit if offset+limit<21 else None)
browse_api.close()
''')

    def test_malformed_public_paths_preserve(self):
        self.run_engine('''
from rag_worker import browse_api
from rag_worker.browse_store import _json
import hmac,hashlib
base=Path(os.environ['TEST_BASE']);location=grant(base/'granted').json()['locationId'];settle(location)
w=client.post('/api/browse/remember',json={'locationId':location},headers=AUTH).json()['workspaceId']
s=browse_api.workspaces._store;folder=base/'data/browse-workspaces';manifest=folder/s._manifests()[w];original=manifest.read_bytes();valid=json.loads(original)
route='/api/browse/workspaces/'+w;control='/api/browse-control/workspaces/'+w;headers={**AUTH,'x-mediawell-browse-control':CONTROL}
values=[[],None,1,'string',True]
for field,value in [('root',[]),('root',None),('associations',[None]),('associations',[{'target':[],'text':{}}]),('pages',[{}]),('pageCounts',1),('previews',[])]:
    v=json.loads(original);v[field]=value;v.pop('authentication');v['authentication']=hmac.new((folder/'workspace-key').read_bytes(),_json(v),'sha256').hexdigest();values.append(v)
for value in values:
    data=_json(value);manifest.write_bytes(data)
    for r in (get(route),get('/api/browse/workspaces'),client.post(control+'/reopen',json={},headers=headers),client.post(control+'/recover',json={'locationId':location},headers=headers)):
        assert r.status_code==409,(value,r.status_code,r.text)
    assert manifest.read_bytes()==data
manifest.write_bytes(original)
for rows in ([None], [{}], [{"sourceNames": []}]):
    data=_json(rows);key=hashlib.sha256(data).hexdigest();page=folder/('page-'+key);page.write_bytes(data);page.chmod(0o600)
    v=json.loads(original);v['pages']=[key];v['pageCounts']=[1];v['itemCount']=1;v.pop('authentication');v['authentication']=hmac.new((folder/'workspace-key').read_bytes(),_json(v),'sha256').hexdigest();manifest.write_bytes(_json(v))
    for r in (get(route),client.post(control+'/recover',json={'locationId':location},headers=headers),get(route+'/previews/'+'0'*32)):
        assert r.status_code==409,(rows,r.status_code,r.text)
    assert page.read_bytes()==data
manifest.write_bytes(original)
assert get(route).status_code==200
browse_api.close()
''')


class SavedRowShapeTests(unittest.TestCase):
    def test_complete_row_shape(self):
        from rag_worker.browse_workspaces import WorkspaceOperations
        from rag_worker.browse_locations import BrowseError
        row = dict(locationId='a'*32, itemId='b'*32, revision='c'*64,
                   sourceNames=['picture.png'], contentHash='d'*64, name='picture.png', folder='',
                   kind='image', availability='available', sizeBytes=10, width=None, height=None,
                   duration=None, catalogueId=None, previewState='not-prepared')
        self.assertEqual(WorkspaceOperations._validate_row(row), row)
        self.assertEqual(WorkspaceOperations._validate_row({**row, 'kind': 'unsupported'})['kind'], 'unsupported')
        for key, value in [('name', {}), ('folder', []), ('kind', []), ('kind', 'invented'),
                           ('availability', 'invented'), ('sizeBytes', {}), ('sizeBytes', float('nan')),
                           ('sizeBytes', True), ('width', -1), ('height', '10'), ('duration', float('inf')), ('duration', 10**400),
                           ('catalogueId', {}), ('previewState', [])]:
            with self.subTest(key=key, value=value):
                with self.assertRaises(BrowseError):
                    WorkspaceOperations._validate_row({**row, key: value})

    def test_persistence_json_refuses_non_finite(self):
        from rag_worker.browse_store import _decode
        for value in ('NaN', 'Infinity', '-Infinity', '{"x": NaN}'):
            with self.assertRaises(ValueError):
                _decode(value)

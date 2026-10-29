"""Synthetic public route recovery contracts."""
from test_browse_workspaces import WorkspaceRoutes

class RecoveryRoutes(WorkspaceRoutes):
    def test_recovery_control_and_changed_content(self):
        self.run_engine('''
from rag_worker import browse_api
base = Path(os.environ['TEST_BASE'])
location = grant(base/'granted').json()['locationId']
settle(location)
saved = client.post('/api/browse/remember', json={'locationId':location}, headers=AUTH)
assert saved.status_code == 200, saved.text
workspace = saved.json()['workspaceId']
route = '/api/browse-control/workspaces/'+workspace+'/recover'
assert client.post(route, json={'locationId':location}, headers=AUTH).status_code == 403
result = client.post(route, json={'locationId':location}, headers={**AUTH, 'x-mediawell-browse-control':CONTROL})
assert result.status_code == 200, result.text
assert result.json()['bindings']
(base/'granted/a.png').write_bytes(b'changed')
result = client.post(route, json={'locationId':location}, headers={**AUTH, 'x-mediawell-browse-control':CONTROL})
assert result.status_code == 200, result.text
assert not any(b['saved']['itemId'] == saved_id for b in result.json()['bindings'] for saved_id in [next(r['itemId'] for r in get('/api/browse/workspaces/'+workspace).json()['items'] if r['name']=='a.png')])
browse_api.close()
''')

    def test_saved_preview_and_confirmed_association(self):
        self.run_engine('''
from rag_worker import browse_api
base = Path(os.environ['TEST_BASE'])
(base/'granted/notes.txt').write_text('Confirmed synthetic notes')
location = grant(base/'granted').json()['locationId']
settle(location)
rows = get(f'/api/browse/locations/{location}/items').json()['items']
refs = {r['name']:{k:r[k] for k in ('locationId','itemId','revision')} for r in rows}
assert client.post('/api/browse/associations', json={'target':refs['a.png'],'text':refs['notes.txt'],'confirmed':True},headers=AUTH).status_code == 200
saved = client.post('/api/browse/remember',json={'locationId':location},headers=AUTH).json()['workspaceId']
route='/api/browse/workspaces/'+saved
preview=route+'/previews/'+refs['a.png']['itemId']
response=client.post(preview,json={'locationId':location},headers=AUTH)
assert response.status_code == 200,response.text
jpeg=response.content
assert get(preview).content == jpeg
browse_api.associations.clear()
control='/api/browse-control/workspaces/'+saved+'/recover'
response=client.post(control,json={'locationId':location},headers={**AUTH,'x-mediawell-browse-control':CONTROL})
assert response.status_code == 200,response.text
assert response.json()['associationsRestored'] == 1,response.text
assert client.post('/api/browse-control/revoke',json={'locationId':location},headers={**AUTH,'x-mediawell-browse-control':CONTROL}).status_code==200
assert get(preview).content==jpeg
assert get(f"/api/browse/items/{location}/{refs['a.png']['itemId']}/associated-text",revision=refs['a.png']['revision']).status_code==404
# A private, regular file with the right name is insufficient cache integrity.
cache=next((base/'data/browse-workspaces').glob('preview-*'))
cache.write_bytes(b'wrong bytes')
assert get(preview).status_code in (404,409)
browse_api.close()
''')

    def test_bounded_inventory_append(self):
        self.run_engine('''
from rag_worker import browse_api
base=Path(os.environ['TEST_BASE'])
for i in range(520):
    (base/'granted'/f'{i:04}.txt').write_text('synthetic')
location=grant(base/'granted').json()['locationId']
settle(location)
r=client.post('/api/browse/remember',json={'locationId':location},headers=AUTH)
assert r.status_code==200,r.text
assert r.json()['inventoryNextOffset']==250,r.text
workspace=r.json()['workspaceId']
route='/api/browse/workspaces/'+workspace
while r.json()['inventoryNextOffset'] is not None:
    r=client.post(route+'/append',json={'locationId':location},headers=AUTH)
    assert r.status_code==200,r.text
saved_rows=[]
offset=0
while True:
    page=get(route,offset=offset,limit=113)
    assert page.status_code==200,page.text
    saved_rows+=page.json()['items']
    offset=page.json()['nextOffset']
    if offset is None: break
assert len(saved_rows)==522,len(saved_rows)
assert len({r['itemId'] for r in saved_rows})==522
browse_api.close()
''')

    def test_real_process_restart_offline_and_reopen(self):
        from test_browse_access import ENGINE_PREAMBLE
        import json
        second = ENGINE_PREAMBLE + '''
workspace=os.environ['SAVED_WORKSPACE']
route='/api/browse/workspaces/'+workspace
assert get(route).status_code==200
assert get(route).json()['availability']=='offline'
response=client.post('/api/browse-control/workspaces/'+workspace+'/reopen',json={},headers={**AUTH,'x-mediawell-browse-control':CONTROL})
assert response.status_code==200,response.text
if os.environ.get('SOURCE_MISSING'):
    assert response.json()['availability']=='needs-native-choice',response.text
    assert response.json()['locationId'] is None,response.text
else:
    assert response.json()['availability']=='needs-native-choice',response.text
    assert response.json()['locationId'] is None,response.text
    location=grant(Path(os.environ['TEST_BASE'])/'granted').json()['locationId']
    settle(location)
    response=client.post('/api/browse-control/workspaces/'+workspace+'/recover',json={'locationId':location},headers={**AUTH,'x-mediawell-browse-control':CONTROL})
    assert response.status_code==200,response.text
    assert len(response.json()['bindings'])==2,response.text
from rag_worker import browse_api
browse_api.close()
'''
        self.run_engine('''
from rag_worker import browse_api
import subprocess
base=Path(os.environ['TEST_BASE'])
location=grant(base/'granted').json()['locationId']
settle(location)
response=client.post('/api/browse/remember',json={'locationId':location},headers=AUTH)
assert response.status_code==200,response.text
workspace=response.json()['workspaceId']
browse_api.close()
env=dict(os.environ,SESSION_SEARCH_BROWSE_CONTROL=CONTROL,SAVED_WORKSPACE=workspace)
code=''' + repr(second) + '''
for missing in (False,True):
    if missing:
        (base/'granted').rename(base/'offline')
        env['SOURCE_MISSING']='1'
    result=subprocess.run([sys.executable,'-B','-c',code],env=env,capture_output=True,text=True,timeout=30)
    assert result.returncode==0,result.stdout+result.stderr
''')

    def test_manifest_tampering_cannot_grant(self):
        self.run_engine('''
from rag_worker import browse_api
base=Path(os.environ['TEST_BASE'])
location=grant(base/'granted').json()['locationId']
settle(location)
response=client.post('/api/browse/remember',json={'locationId':location},headers=AUTH)
workspace=response.json()['workspaceId']
manifest=next((base/'data/browse-workspaces').glob('manifest-*'))
original=manifest.read_bytes()
value=json.loads(original)
value['root']['parts']=str(base/'outside').split('/')[1:]
manifest.write_text(json.dumps(value))
route='/api/browse-control/workspaces/'+workspace+'/reopen'
headers={**AUTH,'x-mediawell-browse-control':CONTROL}
assert client.post(route,json={},headers=headers).status_code==409
value.pop('authentication')
manifest.write_text(json.dumps(value))
assert client.post(route,json={},headers=headers).status_code==409
assert client.post('/api/browse/workspaces/'+workspace+'/view',json={'view':{}},headers=AUTH).status_code==409
manifest.write_bytes(original)
assert get('/api/browse/workspaces/'+workspace).status_code==200
browse_api.close()
''')

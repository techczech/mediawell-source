"""Synthetic paging, wire, crash and physical-budget public contracts."""
from pathlib import Path
from tempfile import gettempdir
from test_browse_workspaces import WorkspaceRoutes

class PagingRoutes(WorkspaceRoutes):
    def probe_original_paging(self):
        try:
            self.run_engine('''
from rag_worker import browse_api
from rag_worker.browse_store import BrowseStore
from collections import Counter
import time

profile=Path(os.environ['TMPDIR'])/'paging-profile.jsonl'
started=time.monotonic()
started_cpu=time.process_time()
cost=Counter()
calls=Counter()

def timed(label, method):
    def call(*args, **kwargs):
        t=time.monotonic()
        try: return method(*args, **kwargs)
        finally:
            cost[label]+=time.monotonic()-t
            calls[label]+=1
    return call

for name in ('_guard','_read','_publish','_page','_record'):
    setattr(BrowseStore,name,timed(name,getattr(BrowseStore,name)))

def mark(phase):
    with profile.open('a') as sink:
        print(json.dumps({'phase':phase,'wall':round(time.monotonic()-started,3),
              'cpu':round(time.process_time()-started_cpu,3),
              'load':os.getloadavg()[0],'calls':dict(calls),
              'seconds':{k:round(v,3) for k,v in cost.items()}}),file=sink)
    calls.clear(); cost.clear()

mark('start')
base=Path(os.environ['TEST_BASE'])
for i in range(10020):
    (base/'granted'/f'{i:05}.txt').write_text('synthetic')
mark('files created')
location=grant(base/'granted').json()['locationId']
settle(location)
mark('grant and discovery')
def post(route, body): return client.post(route,json=body,headers=AUTH)
r=post('/api/browse/remember',{'locationId':location})
assert r.status_code==200,r.text
workspace=r.json()['workspaceId']; route='/api/browse/workspaces/'+workspace
first=get(route).json(); old_generation=first['generation']
mark('first page saved')
appends=0
while r.json()['inventoryNextOffset'] is not None:
    r=post(route+'/append',{'locationId':location})
    assert r.status_code==200,r.text
    appends+=1
    if appends%10==0: mark('append '+str(appends))
mark('append finished')
ids=set(); selection=[]; offset=0
while True:
    response=get(route,offset=offset,limit=250)
    assert response.status_code==200,response.text
    assert len(response.content)<=4*1024*1024
    value=response.json(); assert len(value['items'])<=250
    for row in value['items']:
        assert row['itemId'] not in ids
        ids.add(row['itemId'])
        if len(selection)<512: selection.append({k:row[k] for k in ('locationId','itemId','revision')})
    offset=value['nextOffset']
    if offset is None: break
assert len(ids)==10022,len(ids)
mark('read paging finished')
assert get(route,generation=old_generation).status_code==409
assert get(route,generation='../../x').status_code==422
assert get(route,limit=251).status_code==422
assert get(route,offset=1000000).status_code==409
assert post(route+'/view',{'view':{'selection':selection}}).status_code==200
assert post(route+'/view',{'view':{'selection':selection+[selection[0]]}}).status_code==422
selection[-1]['revision']='0'*64
assert post(route+'/view',{'view':{'selection':selection}}).status_code==404
assert client.post(route+'/view',content=b'x'*131073,headers=AUTH).status_code==413
assert post(route+'/append',{'locationId':location,'path':'/'}).status_code==422
# Prefix mutation refuses without changing the saved generation.
before=get(route).json()
loc=browse_api.registry._location(location)
with loc.lock: loc.order.reverse()
assert post(route+'/append',{'locationId':location}).status_code==409
assert get(route).json()==before
mark('selection and refusal finished')
browse_api.close()
mark('closed')
''')
        finally:
            profile=Path(gettempdir())/'paging-profile.jsonl'
            if profile.is_file():
                print('PAGING_PROFILE '+profile.read_text().strip().replace('\n','\nPAGING_PROFILE '),flush=True)
                profile.rename(profile.with_name('paging-profile-complete.jsonl'))


    def test_large_append_selection_and_forged_pages(self):
        try:
            self.run_engine('''
from hashlib import sha256
from rag_worker import browse_api
from rag_worker.browse_store import PAGE_ITEMS, _json
from rag_worker.browse_store import BrowseStore
from collections import Counter
import time

profile=Path(os.environ['TMPDIR'])/'paging-profile.jsonl'
started=time.monotonic()
started_cpu=time.process_time()
cost=Counter()
calls=Counter()

def timed(label, method):
    def call(*args, **kwargs):
        t=time.monotonic()
        try: return method(*args, **kwargs)
        finally:
            cost[label]+=time.monotonic()-t
            calls[label]+=1
    return call

for name in ('_guard','_read','_publish','_page','_record'):
    setattr(BrowseStore,name,timed(name,getattr(BrowseStore,name)))

def mark(phase):
    with profile.open('a') as sink:
        print(json.dumps({'phase':phase,'wall':round(time.monotonic()-started,3),
              'cpu':round(time.process_time()-started_cpu,3),
              'load':os.getloadavg()[0],'calls':dict(calls),
              'seconds':{k:round(v,3) for k,v in cost.items()}}),file=sink)
    calls.clear(); cost.clear()

mark('start')
base=Path(os.environ['TEST_BASE'])
for i in range(10020):
    (base/'granted'/f'{i:05}.txt').write_text('synthetic')
mark('files created')
location=grant(base/'granted').json()['locationId']
settle(location)
mark('grant and discovery')
def post(route, body): return client.post(route,json=body,headers=AUTH)
r=post('/api/browse/remember',{'locationId':location})
assert r.status_code==200,r.text
workspace=r.json()['workspaceId']; route='/api/browse/workspaces/'+workspace
loc=browse_api.registry._location(location)
store=browse_api.workspaces._store

# Prepare one authenticated 39-page prefix. Every public append revalidates
# all previous rows, so building the prefix via that route repeats the same
# check hundreds of times before we exercise the large-workspace boundaries.
def seed_prefix():
    record=store._record(workspace)
    end=39*PAGE_ITEMS
    with loc.lock:
        for start in range(record['itemCount'],end,PAGE_ITEMS):
            rows=[]
            for item_id in loc.order[start:start+PAGE_ITEMS]:
                item=loc.items[item_id]
                row=browse_api.registry.public(loc,item)
                row.update(browse_api.workspaces.recovery.capture(loc,item))
                rows.append(row)
            assert len(rows)==PAGE_ITEMS
            data=_json(rows)
            key=sha256(data).hexdigest()
            store._publish('page-'+key,data)
            record['pages'].append(key)
            record['pageCounts'].append(len(rows))
    record['itemCount']=record['root']['foundCount']=end
    store._commit(record)

mark('first page saved')
store._guard(seed_prefix)
mark('prefix seeded')
first=get(route).json(); old_generation=first['generation']
# Still append both a full page and the short final page through the API.
offsets=[]
while r.json()['inventoryNextOffset'] is not None:
    r=post(route+'/append',{'locationId':location})
    assert r.status_code==200,r.text
    offsets.append(r.json()['inventoryNextOffset'])
assert offsets==[40*PAGE_ITEMS,None]
mark('append finished')
ids=set(); selection=[]; offset=0
while True:
    response=get(route,offset=offset,limit=250)
    assert response.status_code==200,response.text
    assert len(response.content)<=4*1024*1024
    value=response.json(); assert len(value['items'])<=250
    for row in value['items']:
        assert row['itemId'] not in ids
        ids.add(row['itemId'])
        if len(selection)<512: selection.append({k:row[k] for k in ('locationId','itemId','revision')})
    offset=value['nextOffset']
    if offset is None: break
assert len(ids)==10022,len(ids)
mark('read paging finished')
assert get(route,generation=old_generation).status_code==409
assert get(route,generation='../../x').status_code==422
assert get(route,limit=251).status_code==422
assert get(route,offset=1000000).status_code==409
assert post(route+'/view',{'view':{'selection':selection}}).status_code==200
assert post(route+'/view',{'view':{'selection':selection+[selection[0]]}}).status_code==422
selection[-1]['revision']='0'*64
assert post(route+'/view',{'view':{'selection':selection}}).status_code==404
assert client.post(route+'/view',content=b'x'*131073,headers=AUTH).status_code==413
assert post(route+'/append',{'locationId':location,'path':'/'}).status_code==422
# Prefix mutation refuses without changing the saved generation.
before=get(route).json()
with loc.lock: loc.order.reverse()
assert post(route+'/append',{'locationId':location}).status_code==409
assert get(route).json()==before
mark('selection and refusal finished')
browse_api.close()
mark('closed')
''')
        finally:
            cost[label]+=time.monotonic()-t
            calls[label]+=1
    return call

for name in ('_guard','_read','_publish','_page','_record'):
    setattr(BrowseStore,name,timed(name,getattr(BrowseStore,name)))

def mark(phase):
    with profile.open('a') as sink:
        print(json.dumps({'phase':phase,'wall':round(time.monotonic()-started,3),
              'cpu':round(time.process_time()-started_cpu,3),
              'load':os.getloadavg()[0],'calls':dict(calls),
              'seconds':{k:round(v,3) for k,v in cost.items()}}),file=sink)
    calls.clear(); cost.clear()

mark('start')
base=Path(os.environ['TEST_BASE'])
for i in range(10020):
    (base/'granted'/f'{i:05}.txt').write_text('synthetic')
mark('files created')
location=grant(base/'granted').json()['locationId']
settle(location)
mark('grant and discovery')
def post(route, body): return client.post(route,json=body,headers=AUTH)
r=post('/api/browse/remember',{'locationId':location})
assert r.status_code==200,r.text
workspace=r.json()['workspaceId']; route='/api/browse/workspaces/'+workspace
first=get(route).json(); old_generation=first['generation']
mark('first page saved')
appends=0
while r.json()['inventoryNextOffset'] is not None:
    r=post(route+'/append',{'locationId':location})
    assert r.status_code==200,r.text
    appends+=1
    if appends%10==0: mark('append '+str(appends))
mark('append finished')
ids=set(); selection=[]; offset=0
while True:
    response=get(route,offset=offset,limit=250)
    assert response.status_code==200,response.text
    assert len(response.content)<=4*1024*1024
    value=response.json(); assert len(value['items'])<=250
    for row in value['items']:
        assert row['itemId'] not in ids
        ids.add(row['itemId'])
        if len(selection)<512: selection.append({k:row[k] for k in ('locationId','itemId','revision')})
    offset=value['nextOffset']
    if offset is None: break
assert len(ids)==10022,len(ids)
mark('read paging finished')
assert get(route,generation=old_generation).status_code==409
assert get(route,generation='../../x').status_code==422
assert get(route,limit=251).status_code==422
assert get(route,offset=1000000).status_code==409
assert post(route+'/view',{'view':{'selection':selection}}).status_code==200
assert post(route+'/view',{'view':{'selection':selection+[selection[0]]}}).status_code==422
selection[-1]['revision']='0'*64
assert post(route+'/view',{'view':{'selection':selection}}).status_code==404
assert client.post(route+'/view',content=b'x'*131073,headers=AUTH).status_code==413
assert post(route+'/append',{'locationId':location,'path':'/'}).status_code==422
# Prefix mutation refuses without changing the saved generation.
before=get(route).json()
loc=browse_api.registry._location(location)
with loc.lock: loc.order.reverse()
assert post(route+'/append',{'locationId':location}).status_code==409
assert get(route).json()==before
mark('selection and refusal finished')
browse_api.close()
mark('closed')
''')
        finally:
            profile=Path(gettempdir())/'paging-profile.jsonl'
            if profile.is_file():
                print('PAGING_PROFILE '+profile.read_text().strip().replace('\n','\nPAGING_PROFILE '),flush=True)
                profile.rename(profile.with_name('paging-profile-complete.jsonl'))


    def test_cross_page_association_and_preview_entry_guard(self):
        self.run_engine('''
from rag_worker import browse_api
from unittest.mock import patch
base=Path(os.environ['TEST_BASE'])
for i in range(270): (base/'granted'/f'{i:04}.txt').write_text('notes')
location=grant(base/'granted').json()['locationId']; settle(location)
loc=browse_api.registry._location(location)
# Pin append order so confirmed endpoints lie on distinct saved pages.
with loc.lock:
    image=next(i for i in loc.items.values() if i.names==('a.png',))
    text=next(i for i in loc.items.values() if i.names==('0269.txt',))
    loc.order=[image.id]+[i for i in loc.order if i not in (image.id,text.id)]+[text.id]
def ref(i): return {'locationId':location,'itemId':i.id,'revision':i.revision}
def post(route,body): return client.post(route,json=body,headers=AUTH)
assert post('/api/browse/associations',{'target':ref(image),'text':ref(text),'confirmed':True}).status_code==200
r=post('/api/browse/remember',{'locationId':location}); workspace=r.json()['workspaceId']
route='/api/browse/workspaces/'+workspace
assert post(route+'/append',{'locationId':location}).status_code==200
browse_api.associations.clear()
recover='/api/browse-control/workspaces/'+workspace+'/recover'
headers={**AUTH,'x-mediawell-browse-control':CONTROL}
a=client.post(recover,json={'locationId':location,'offset':0},headers=headers)
assert a.json()['associationsRestored']==0,a.text
b=client.post(recover,json={'locationId':location,'offset':250},headers=headers)
assert b.json()['associationsRestored']==1,b.text
preview=route+'/previews/'+image.id
with patch('rag_worker.browse_store.MAX_ENTRIES',1):
    assert post(preview,{'locationId':location}).status_code==409
assert post(preview,{'locationId':location}).status_code==200
browse_api.close()
''')

    def test_child_exit_during_manifest_publication(self):
        self.run_engine('''
from rag_worker import browse_api
import subprocess
base=Path(os.environ['TEST_BASE'])
location=grant(base/'granted').json()['locationId']; settle(location)
workspace=client.post('/api/browse/remember',json={'locationId':location},headers=AUTH).json()['workspaceId']
route='/api/browse/workspaces/'+workspace
before=get(route).json()
browse_api.workspaces.close()
code="""
import os
from pathlib import Path
from rag_worker.browse_store import BrowseStore
s=BrowseStore(str(Path(os.environ['TEST_BASE'])/'data'))
original=os.link
def crash(source,target,**kw):
    if target.startswith('manifest-'): os._exit(73)
    return original(source,target,**kw)
os.link=crash
s.view(os.environ['WORKSPACE'],{'layout':'picture'})
"""
r=subprocess.run([sys.executable,'-B','-c',code],env={**os.environ,'WORKSPACE':workspace},capture_output=True,timeout=20)
assert r.returncode==73,r.stderr
assert get(route).json()==before
# Actual fresh engine process reads the old complete generation after crash.
code="""
import os
from pathlib import Path
from rag_worker.browse_store import BrowseStore
s=BrowseStore(str(Path(os.environ['TEST_BASE'])/'data'))
assert s.load(os.environ['WORKSPACE'])['view']['layout']=='grid'
s.close()
"""
r=subprocess.run([sys.executable,'-B','-c',code],env={**os.environ,'WORKSPACE':workspace},capture_output=True,timeout=20)
assert r.returncode==0,r.stderr
browse_api.close()
''')

    def test_partial_append_restart(self):
        self.run_engine('''
from rag_worker import browse_api
from rag_worker.browse_workspaces import WorkspaceOperations
base=Path(os.environ['TEST_BASE'])
location=grant(base/'granted').json()['locationId']; settle(location)
loc=browse_api.registry._location(location)
with loc.lock: loc.discovery='stopped'
r=client.post('/api/browse/remember',json={'locationId':location},headers=AUTH)
assert r.status_code==200,r.text
workspace=r.json()['workspaceId']; route='/api/browse/workspaces/'+workspace
assert not get(route).json()['root']['inventoryComplete']
# A fresh engine must require an existing native grant and validate saved content.
browse_api.workspaces.close(); browse_api.registry.close()
from rag_worker.browse_locations import LocationRegistry
browse_api.registry=LocationRegistry()
browse_api.workspaces=WorkspaceOperations(base/'data',browse_api.registry,browse_api.associations)
fresh=grant(base/'granted').json()['locationId']; settle(fresh)
r=client.post(route+'/append',json={'locationId':fresh},headers=AUTH)
assert r.status_code==200,r.text
assert get(route).json()['root']['inventoryComplete']
assert len(get(route).json()['items'])==2
browse_api.close()
''')

    def test_serialized_page_and_available_blocks_refuse_preserve(self):
        self.run_engine('''
from rag_worker import browse_api
from unittest.mock import patch
from rag_worker.browse_locations import BrowseError
base=Path(os.environ['TEST_BASE'])
location=grant(base/'granted').json()['locationId']; settle(location)
r=client.post('/api/browse/remember',json={'locationId':location},headers=AUTH)
workspace=r.json()['workspaceId']; route='/api/browse/workspaces/'+workspace
before=get(route).json(); store=browse_api.workspaces._store
manifest_record=store._guard(lambda:store._record(workspace))
try:
    store.append(workspace,manifest_record['root'],[{'escaped':'\\x00'*800000}],manifest_record['_generation'])
    raise AssertionError('escaped oversized page published')
except BrowseError: pass
assert get(route).json()==before
class Full:
    f_frsize=4096
    f_bavail=0
with patch('rag_worker.browse_store.os.fstatvfs',return_value=Full()):
    assert client.post(route+'/view',json={'view':{'layout':'picture'}},headers=AUTH).status_code==409
assert get(route).json()==before
browse_api.close()
''')

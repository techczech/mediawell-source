"""Real base-engine qualification using only synthetic data and Unix-domain HTTP.

AF_INET/AF_INET6 creation and DNS are denied by a process audit hook, inherited
by Python children through an owned sitecustomize. No mock API or model is used.
"""
import hashlib
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import wave

ROOT = Path(__file__).resolve().parents[2]
WORK = Path(os.environ['SESSION_SEARCH_DATA']).parent
LOGS = ROOT / '.build/runtime-base-qualification'
TOKEN = os.environ['SESSION_SEARCH_TOKEN']
GUARD = """import socket, sys

def deny_network(event, args):
    if event == 'socket.__new__' and args[1] in (socket.AF_INET, socket.AF_INET6):
        raise PermissionError('Qualification denies IP networking')
    if event in ('socket.getaddrinfo', 'socket.gethostbyname', 'socket.gethostbyaddr'):
        raise PermissionError('Qualification denies DNS')

sys.addaudithook(deny_network)
"""
exec(GUARD)

if '--server' in sys.argv:
    import uvicorn
    uvicorn.run('rag_worker.api:app', uds='s.sock', log_level='info', access_log=False)
    raise SystemExit

# The guard is inherited by Python job/supervisor children too.
guards = WORK / 'network-guard'
guards.mkdir()
(guards / 'sitecustomize.py').write_text(GUARD)
os.environ['PYTHONPATH'] = str(guards) + os.pathsep + str(ROOT)
for family in (socket.AF_INET, socket.AF_INET6):
    try:
        socket.socket(family)
    except PermissionError:
        pass
    else:
        raise AssertionError('IP networking was not denied')
print('IP socket creation denied for IPv4 and IPv6; DNS denied; Unix-domain HTTP only.', flush=True)

heavy = ('torch', 'torchvision', 'transformers', 'sentence_transformers', 'mlx', 'mlx_vlm',
         'parakeet_mlx', 'librosa', 'soundfile', 'scipy', 'sklearn', 'tokenizers')
installed = {d.metadata['Name'].lower().replace('_', '-') for d in importlib.metadata.distributions()}
for name in heavy:
    assert importlib.util.find_spec(name) is None, name
    assert name.replace('_', '-') not in installed, name
print('Absent by import discovery AND distribution metadata:', ', '.join(heavy), flush=True)

import httpx
import numpy as np
from PIL import Image
from rag_worker.storage import DATA, initialise, database
from rag_worker.desktop_config import DesktopError, config
from rag_worker.desktop_inference import local_encode, local_transcribe, local_generate, test_connection
from rag_worker.research_evidence import snapshot_scope
from rag_worker.research_storage import save_result
from rag_worker.research_types import ResearchInput, ResearchResult
initialise()
image = WORK / 'synthetic.png'
Image.new('RGB', (24, 16), 'blue').save(image)
audio = WORK / 'synthetic.wav'
with wave.open(str(audio), 'wb') as out:
    out.setnchannels(1); out.setsampwidth(2); out.setframerate(16000)
    out.writeframes(b'\x00\x00' * 32000)
vtt = WORK / 'synthetic.vtt'
vtt.write_text('WEBVTT\n\n00:00.000 --> 00:02.000\nSynthetic supplied transcript.\n')
import webvtt
cues = list(webvtt.read(str(vtt)))
assert len(cues) == 1 and cues[0].text == 'Synthetic supplied transcript.'
print('Supplied WebVTT parsed without speech packages.', flush=True)

# Import through the real authenticated API, including its owned subprocess.
server = None
with (LOGS / 'server.log').open('w') as output:
    try:
        server = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), '--server'], cwd=WORK,
                                  env=os.environ.copy(), stdout=output, stderr=subprocess.STDOUT)
        # A relative socket keeps sockaddr_un short even when the checkout path is long.
        prior = Path.cwd()
        os.chdir(WORK)
        try:
            transport = httpx.HTTPTransport(uds='s.sock')
            with httpx.Client(transport=transport, base_url='http://127.0.0.1:19876',
                              headers={'Authorization': 'Bearer ' + TOKEN}, trust_env=False) as client:
                def request(method, path, expected=200, **kwargs):
                    response = client.request(method, path, **kwargs)
                    assert response.status_code == expected, (method, path, response.status_code, response.text)
                    print(method, path, response.status_code, flush=True)
                    return response
                deadline = time.monotonic() + 20
                while True:
                    try:
                        request('GET', '/api/status')
                        break
                    except httpx.TransportError:
                        if server.poll() is not None or time.monotonic() > deadline:
                            raise
                        time.sleep(.05)
                preview = request('POST', '/api/desktop/import/preview', json={'paths': [str(image), str(audio)]}).json()
                assert preview['imported'] == 2 and preview['rejected'] == 0, preview
                assert request('GET', '/api/recordings').json() == []
                request('POST', '/api/desktop/import', json={'confirmation_id': preview['confirmation_id']})
                deadline = time.monotonic() + 20
                while True:
                    state = request('GET', '/api/desktop/state').json()
                    rows = request('GET', '/api/recordings').json()
                    if len(rows) == 2 and state['job']['state'] == 'idle':
                        break
                    if time.monotonic() > deadline:
                        raise AssertionError(state)
                    time.sleep(.1)
                sid = next(r['id'] for r in rows if r['media_kind'] == 'image')
                aid = next(r['id'] for r in rows if r['media_kind'] == 'audio')
                assert len(request('GET', '/api/recordings?media_kind=image').json()) == 1
                assert request('GET', f'/api/recordings/{sid}/source').json()['width'] == 24
                assert request('GET', f'/api/images/{sid}').headers['content-type'].startswith('image/')
                assert request('GET', f'/api/media/{aid}').content == audio.read_bytes()
                # Seed a synthetic saved/indexed transcript and vector, not computed inference.
                with database() as db:
                    from rag_worker.embedding_space import require_compatible
                    require_compatible(db, write=True)
                    db.execute("UPDATE recordings SET status='indexed',transcript_source='Supplied synthetic WebVTT',index_version=3 WHERE id=?", (aid,))
                    db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)',
                               ('synthetic-passage', aid, 0, 2, cues[0].text, None, np.ones(768, dtype=np.float32).tobytes(), None))
                passages = request('GET', f'/api/recordings/{aid}/passages').json()
                assert passages[0]['text'] == cues[0].text
                req = ResearchInput(operation='summarise-source', source_ids=[aid], agent='synthetic-fixture')
                snapshot, coverage = snapshot_scope(req)
                evidence = [c['public'] for c in snapshot['chunks']]
                assert len(evidence) == 1, coverage
                now = time.time()
                saved = ResearchResult(id='synthetic-saved', state='complete', created=now, updated=now,
                    request=req, claims=[dict(text='Synthetic saved interpretation.', evidence_ids=[evidence[0]['id']], confidence='low', uncertainty='Authored fixture, no model execution.')],
                    evidence=evidence, judgements=[], coverage=coverage, provenance={'fixture': True}, message='Synthetic saved result.')
                save_result(saved.model_dump(), snapshot)
                assert request('GET', '/api/research/results').json()[0]['id'] == saved.id
                assert request('GET', f'/api/research/results/{saved.id}').json()['claims'][0]['text'] == 'Synthetic saved interpretation.'
                assert request('GET', f'/api/research/results/{saved.id}/evidence/{evidence[0]["id"]}').json()['current']
                assert 'Synthetic supplied transcript.' in request('GET', f'/api/research/results/{saved.id}/markdown').json()['markdown']
                state = request('GET', '/api/desktop/state').json()
                assert not state['processing_ready'], state
                assert all(not r['packages_ready'] for r in state['models']), state
                refused = request('POST', '/api/search', expected=409, json={'query': 'synthetic'}).json()
                assert 'processing packages are unavailable' in refused['detail'], refused
                refused = request('POST', '/api/desktop/process', expected=409, json={'action': 'start'}).json()
                assert 'processing packages are unavailable' in refused['detail'], refused
                print('Real uvicorn API: import review/commit, catalogue/filter, metadata/image/audio, supplied/saved transcript, saved research/evidence/export and readiness verified.', flush=True)
        finally:
            os.chdir(prior)
    finally:
        if server is not None:
            server.terminate()
            try:
                server.wait(timeout=15)
            except subprocess.TimeoutExpired:
                server.kill(); server.wait(timeout=5)

for operation, args in ((local_encode, (['synthetic'],)), (local_transcribe, (audio,)), (local_generate, ([], []))):
    try:
        operation(*args)
    except DesktopError as exc:
        assert 'processing packages are unavailable' in str(exc), str(exc)
        print(operation.__name__, str(exc), flush=True)
    else:
        raise AssertionError('Missing local capability executed')
assert not test_connection(config())['ok']
assert not any(name in sys.modules for name in heavy)
assert not list(Path(os.environ['HF_HOME']).rglob('*.safetensors'))
print('QUALIFIED: real base server; no heavy package imports, models, remote fallback or IP network.', flush=True)

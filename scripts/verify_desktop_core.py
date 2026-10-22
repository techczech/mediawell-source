"""Opt-in live inference check using generated fixtures and isolated data, never the archive."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time

import httpx

ROOT = Path(__file__).resolve().parent.parent


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def wait(check, timeout=180):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(.3)
    raise TimeoutError('Desktop verification did not reach its expected state')


@contextlib.contextmanager
def service(module, env, args=()):
    proc = subprocess.Popen([sys.executable, '-m', module, *args], cwd=ROOT, env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        yield proc
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=12)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def run(args):
    if not args.fixture.is_file() or not args.fixture.resolve().is_relative_to(ROOT / '.build'):
        raise ValueError('Supply a synthetic fixture from this repository’s ignored .build folder')
    records = {}
    with tempfile.TemporaryDirectory(prefix='archive-core-test-') as temp:
        base = Path(temp)
        port, worker_port = free_port(), free_port()
        token, worker_token = secrets.token_hex(32), secrets.token_hex(32)
        env = {**os.environ, 'SESSION_SEARCH_DESKTOP':'1', 'SESSION_SEARCH_DATA':str(base / 'client'),
               'SESSION_SEARCH_PORT':str(port), 'SESSION_SEARCH_TOKEN':token, 'SESSION_SEARCH_VERSION':'0.2.0',
               'PATH':str(ROOT / 'desktop/resources/runtime/bin') + os.pathsep + os.environ.get('PATH',''),
               'HF_HUB_DISABLE_TELEMETRY':'1', 'DO_NOT_TRACK':'1'}
        if args.hf_home:
            env['HF_HOME'] = str(args.hf_home)
        with service('rag_worker.api', env) as proc, httpx.Client(base_url=f'http://127.0.0.1:{port}',
                headers={'Authorization':'Bearer '+token}, timeout=180, trust_env=False) as client:
            def alive():
                if proc.poll() is not None:
                    raise RuntimeError('Desktop engine exited')
                try:
                    return client.get('/api/desktop/state').status_code == 200
                except httpx.TransportError:
                    return False
            wait(alive, 30)
            def post(path, body):
                r = client.post('/api/'+path, json=body)
                if r.status_code != 200:
                    raise AssertionError(f'{path}: HTTP {r.status_code}')
                return r.json()
            def state():
                r = client.get('/api/desktop/state'); r.raise_for_status(); return r.json()
            def idle():
                s = state()
                if s['job']['state'] == 'error':
                    raise AssertionError('Processing reported an error')
                return s if s['job']['state'] in ('idle','paused') else None
            for model in ('embedding','transcription','generation'):
                post('desktop/models/download', {'id':model})
                def ready():
                    row = next(m for m in state()['models'] if m['id']==model)
                    if row['status']=='error':
                        raise AssertionError(f'{model} download failed')
                    return row['status']=='ready'
                wait(ready, 600)
            records['model_catalogue_downloads'] = 3
            post('desktop/import', {'paths':[str(args.fixture.resolve())]})
            report = wait(idle)['import_report']
            assert report['imported']==1, report
            post('desktop/import', {'paths':[str(args.fixture.resolve())]})
            assert wait(idle)['import_report']['duplicate']==1
            records['import_and_deduplication'] = True
            post('desktop/process', {'action':'start'})
            wait(idle, 300)
            inventory=client.get('/api/recordings').json()
            assert len(inventory)==1 and inventory[0]['status']=='indexed' and inventory[0]['passages']>0
            records['local_recording_indexed']=True
            result=post('search',{'query':'Where are the recordings stored?','mode':'combined','limit':2})
            assert result['hits'] and any(h['text'].strip() for h in result['hits'])
            hit=result['hits'][0]
            media=client.get(hit['media_url'],headers={'Range':'bytes=0-63'})
            assert media.status_code==206 and len(media.content)==64
            answer=post('ask',{'query':'Where are the recordings stored?','mode':'combined','limit':2,'include_frames':True})
            assert answer['answer'] and answer['hits'] and answer['citations']
            records['local_search_answer_and_media']=True
            exported=client.get('/api/desktop/export');exported.raise_for_status()
            assert token not in exported.text and str(args.fixture.parent.resolve()) not in exported.text
            records['redacted_export']=True
            worker_env={**env,'SESSION_SEARCH_DATA':str(base/'worker'),'SESSION_SEARCH_WORKER_TOKEN':worker_token}
            with service('rag_worker.worker',worker_env,('--bind','127.0.0.1','--port',str(worker_port))) as worker:
                candidate={'inference_mode':'remote','remote_url':f'http://127.0.0.1:{worker_port}',
                           'remote_token':worker_token,'remote_consent':True}
                wait(lambda: post('desktop/test-connection',candidate)['ok'],60)
                post('desktop/settings',candidate)
                assert worker_token not in json.dumps(state())
                # Re-run all three remote inference operations on a new copy with changed bytes.
                changed=base/'remote-fixture.mp4'
                subprocess.run(['ffmpeg','-v','error','-i',str(args.fixture),'-map','0','-c','copy',
                                '-metadata','comment=remote synthetic verification','-y',str(changed)],
                               env=env,check=True,capture_output=True)
                post('desktop/import',{'paths':[str(changed)]});wait(idle)
                post('desktop/process',{'action':'start'});wait(idle,300)
                inv=client.get('/api/recordings').json()
                assert len(inv)==2 and all(r['status']=='indexed' for r in inv)
                remote=post('ask',{'query':'What does the application do with speech?','mode':'combined','limit':2,'include_frames':True})
                assert remote['answer'] and remote['hits']
                assert remote['citations'] or remote['citation_warning']
                records['remote_inline_citations'] = bool(remote['citations'])
                records['remote_citation_warning'] = remote['citation_warning']
                records['remote_asr_embeddings_and_answer']=True
            post('desktop/settings',{'inference_mode':'local','remote_url':'','remote_token':'','remote_consent':False})
            records['return_to_local']=True
    print(json.dumps(records,indent=2),flush=True)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--fixture',required=True,type=Path)
    parser.add_argument('--hf-home',type=Path)
    run(parser.parse_args())

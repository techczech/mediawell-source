"""Real isolated HTTP engine and worker, synthetic sources and inference."""
import os
import pathlib
import queue
import sysconfig
assert os.environ['SESSION_SEARCH_DESKTOP'] == '1'
assert pathlib.Path(queue.__file__).resolve() == pathlib.Path(sysconfig.get_path('stdlib')).resolve() / 'queue.py'
from rag_worker import storage
from PIL import Image
import hashlib
import json
import math
import struct
import subprocess
import wave
storage.initialise()
folder = storage.DATA / 'sources'
folder.mkdir()
with wave.open(str(folder/'A.wav'), 'wb') as stream:
    stream.setparams((1,2,16000,0,'NONE','not compressed'))
    stream.writeframes(b''.join(struct.pack('<h', int(10000*math.sin(i*.17))) for i in range(32000)))
subprocess.run([os.environ['SESSION_SEARCH_FFMPEG'],'-nostdin','-v','error','-f','rawvideo','-pix_fmt','rgb24','-s','128x96','-r','10','-i','pipe:0','-c:v','mpeg4',str(folder/'B.mp4')],input=bytes([255,0,0])*128*96*20,check=True,timeout=20)
Image.new('RGB',(8,6),'green').save(folder/'C.png')
before={}
for ident, filename, kind, video, audio in [('A','A.wav','audio',0,1),('B','B.mp4','video',1,0),('C','C.png','image',0,0)]:
    source=folder/filename
    before[ident]={'sha256':hashlib.sha256(source.read_bytes()).hexdigest(),'inode':source.stat().st_ino}
from rag_worker.browse_locations import LocationRegistry
from rag_worker.browse_registration import RegistrationOperations
import contextlib
import time
joined = os.environ.get('MEDIAWELL_REGISTRATION_JOURNEY') == '1'
if joined:
    import shutil
    shutil.copyfile(folder/'A.wav', folder/'A-copy.wav')
    (storage.DATA/'fixture-ids.json').write_text(json.dumps({'folder':str(folder)}))
else:
    registry=LocationRegistry()
    info=folder.stat()
    location=registry.grant(str(folder),str(info.st_dev),str(info.st_ino))['locationId']
    while registry.state(location)['discovery']!='complete':time.sleep(.01)
    refs=[{key:item[key] for key in ('locationId','itemId','revision')} for item in registry.page(location)['items']]
    operations=RegistrationOperations(registry,ffprobe=str(pathlib.Path(os.environ['SESSION_SEARCH_FFMPEG']).with_name('ffprobe')),admission=contextlib.nullcontext)
    review=operations.review(refs)
    registered=operations.confirm(review['operationId'],review['confirmation'])
    assert registered['state']=='committed', registered
    with storage.database() as db:
        canonical={pathlib.Path(row['source_name']).stem:row['id'] for row in db.execute('SELECT id,source_name FROM recordings')}
    (storage.DATA/'fixture-ids.json').write_text(json.dumps([canonical[key] for key in ('A','B','C')]))
    registry.close()
try:
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from fastapi.testclient import TestClient
    import signal
    def stop(signum, frame):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM, stop)
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def handle_request(self):
            if self.path == '/fixture/settled':
                from rag_worker.desktop_api import manager
                value=json.dumps({'settled':not manager.busy()}).encode()
                self.send_response(200)
                self.send_header('Content-Length',str(len(value)))
                self.end_headers()
                self.wfile.write(value)
                return
            body = self.rfile.read(int(self.headers.get('Content-Length', '0')))
            response = client.request(self.command, self.path, content=body, headers=dict(self.headers))
            self.send_response(response.status_code)
            self.send_header('Content-Type', response.headers.get('content-type','application/json'))
            self.send_header('Content-Length', str(len(response.content)))
            self.end_headers()
            self.wfile.write(response.content)
        do_GET = handle_request
        do_POST = handle_request
    with HTTPServer(('127.0.0.1', int(os.environ['SESSION_SEARCH_PORT'])), Handler) as server:
        # The desktop API validates the Origin against this port at import time.
        os.environ['SESSION_SEARCH_PORT'] = str(server.server_port)
        from rag_worker.api import app
        with TestClient(app) as client:
            print(f'SELECTED_FIXTURE_PORT={server.server_port}', flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass
finally:
    for ident, filename in [('A','A.wav'),('B','B.mp4'),('C','C.png')]:
        source=folder/filename
        assert before[ident] == {'sha256':hashlib.sha256(source.read_bytes()).hexdigest(),'inode':source.stat().st_ino}
    with storage.database() as db:
        if joined:
            canonical={pathlib.Path(row['source_name']).stem:row['id'] for row in db.execute('SELECT id,source_name FROM recordings')}
        assert db.execute("SELECT status FROM recordings WHERE id=?",(canonical['C'],)).fetchone()[0]=='pending'
        assert not db.execute("SELECT 1 FROM passages WHERE recording_id=?",(canonical['C'],)).fetchone()
    print('SYNTHETIC_SOURCES_PRESERVED_C_PENDING',flush=True)

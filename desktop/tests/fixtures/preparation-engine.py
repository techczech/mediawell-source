"""Owned synthetic engine for preparation continuation; real API and job manager."""
import os, pathlib, queue, sysconfig
assert os.environ['SESSION_SEARCH_DESKTOP']=='1'
assert pathlib.Path(queue.__file__).resolve()==pathlib.Path(sysconfig.get_path('stdlib')).resolve()/'queue.py'
from rag_worker import storage
from PIL import Image
import hashlib, json, signal
storage.initialise()
folder=storage.DATA/'sources'; folder.mkdir(exist_ok=True)
for ident in ['A','B','C']:
    source=folder/(ident+'.png')
    if not source.exists(): Image.new('RGB',(8,8), 'green').save(source)
    with storage.database() as db:
        db.execute('INSERT OR IGNORE INTO recordings(id,title,path,sha256,has_video,has_audio,source_name,media_kind,width,height) VALUES(?,?,?,?,0,0,?,?,8,8)',(ident,ident,str(source),hashlib.sha256(source.read_bytes()).hexdigest(),ident,'image'))
from http.server import BaseHTTPRequestHandler, HTTPServer
from fastapi.testclient import TestClient
signal.signal(signal.SIGTERM,lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def handle_request(self):
        response=client.request(self.command,self.path,content=self.rfile.read(int(self.headers.get('Content-Length','0'))),headers=dict(self.headers))
        self.send_response(response.status_code); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(response.content))); self.end_headers(); self.wfile.write(response.content)
    do_POST=handle_request
    do_GET=handle_request

with HTTPServer(('127.0.0.1', int(os.environ['SESSION_SEARCH_PORT'])), Handler) as server:
    # Bind before API import so its Origin check sees the port our own server holds.
    os.environ['SESSION_SEARCH_PORT'] = str(server.server_port)
    from rag_worker.api import app
    with TestClient(app) as client:
        print(f'PREPARATION_FIXTURE_PORT={server.server_port}', flush=True)
        try: server.serve_forever()
        except KeyboardInterrupt: pass

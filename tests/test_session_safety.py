import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch
import zlib

import numpy as np
from fastapi.testclient import TestClient
from rag_worker import storage
from rag_worker.embeddings import normalise, search
from rag_worker.ingestion import chunk_cues, visual_coverage, index_recording
from rag_worker.api import app


def load_demo_api(host):
    source = Path(__file__).resolve().parents[1] / "rag_worker" / "api.py"
    spec = importlib.util.spec_from_file_location("rag_worker._test_demo_api", source)
    module = importlib.util.module_from_spec(spec)
    with patch.dict(os.environ, {"SESSION_SEARCH_TAILNET_HOST": host}):
        spec.loader.exec_module(module)
    return module

spec = importlib.util.spec_from_file_location("recovery", Path(__file__).parents[1]/"scripts/recover_recordings.py")
recovery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recovery)


def zip_entry(name, payload, crc=None):
    name = name.encode()
    header = struct.pack("<4s5H3I2H", b"PK\x03\x04", 20, 0x808, 0, 0, 0, 0, 0, 0, len(name), 0)
    descriptor = struct.pack("<4sIQQ", b"PK\x07\x08", zlib.crc32(payload) if crc is None else crc, len(payload), len(payload))
    return header + name + payload + descriptor


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.source=self.root/"original.zip"
        self.dest=self.root/"work"/"recovered"

    def test_signed_zip64_duplicate_names_and_path_traversal(self):
        data=zip_entry("../../escape.mp4",b"one")+zip_entry("../../escape.mp4",b"two")
        self.source.write_bytes(data)
        r=recovery.recover(self.source,self.dest)
        self.assertEqual(len(r['entries']),2)
        self.assertEqual(self.source.read_bytes(),data)
        self.assertEqual(len({e['path'] for e in r['entries']}),2)
        self.assertTrue(all(Path(e['path']).parent==self.dest.resolve() for e in r['entries']))
        self.assertEqual(recovery.recover(self.source,self.dest),r)

    def test_false_descriptor_in_payload_does_not_hide_real_member(self):
        payload=b'x'+struct.pack('<4sIQQ',b'PK\x07\x08',0,1,1)+b'PK\x03\x04'+b'not a real header'
        self.source.write_bytes(zip_entry('a.mp4',payload)+zip_entry('b.mp4',b'valid'))
        r=recovery.recover(self.source,self.dest)
        self.assertEqual(len(r['entries']),2)
        self.assertEqual(Path(r['entries'][0]['path']).read_bytes(),payload)

    def test_bad_crc_is_never_published(self):
        self.source.write_bytes(zip_entry('bad.mp4',b'bad',crc=0))
        r=recovery.recover(self.source,self.dest)
        self.assertEqual(r['entries'],[]);self.assertTrue(r['errors'])

    def test_stale_partials_do_not_block_resume(self):
        self.source.write_bytes(zip_entry('a.mp4',b'ok'))
        self.dest.mkdir(parents=True);(self.dest/'abandoned.partial').write_bytes(b'old')
        self.assertEqual(len(recovery.recover(self.source,self.dest)['entries']),1)

    def test_manifest_symlink_and_source_alias_refused(self):
        data=zip_entry('a.mp4',b'ok');self.source.write_bytes(data)
        self.dest.mkdir(parents=True)
        output=self.dest.parent/'manifest-recovered-recordings.json'
        output.symlink_to(self.source)
        with self.assertRaises(ValueError):recovery.recover(self.source,self.dest)
        self.assertEqual(self.source.read_bytes(),data)
        output.unlink();output.write_bytes(data)
        with self.assertRaises(ValueError):recovery.recover(output,self.dest)
        self.assertEqual(output.read_bytes(),data)


class DemoLauncherTests(unittest.TestCase):
    def test_process_record_survives_worker_package_rename(self):
        from scripts import run_session_search as launcher

        with tempfile.TemporaryDirectory() as directory, patch.object(launcher, "DATA", Path(directory)):
            record = Path(directory) / "process-session-app.json"
            record.write_text(json.dumps({"pid": 1234, "module": "previous_worker.api"}))
            python = launcher.ROOT / ".venv/bin/python"
            with patch.object(launcher.subprocess, "run") as ps:
                ps.return_value.returncode = 0
                ps.return_value.stdout = f"{python} -m previous_worker.api\n"
                self.assertEqual(launcher.running("app"), 1234)
                ps.return_value.stdout = f"{python} -m previous_worker.api_extra\n"
                self.assertIsNone(launcher.running("app"))


class TimestampTests(unittest.TestCase):
    def test_overlapping_cues_use_enclosing_interval(self):
        chunks=chunk_cues([{'start':0,'end':20,'text':'first'},{'start':10,'end':15,'text':'second'}],100)
        self.assertEqual((chunks[0]['start'],chunks[0]['end']),(0,20))

    def test_visual_coverage_includes_silent_gaps(self):
        chunks=visual_coverage([{'start':10,'end':20,'text':'hello'},{'start':100,'end':110,'text':'bye'}],120)
        self.assertEqual(chunks[0]['start'],0);self.assertEqual(chunks[-1]['end'],120)
        self.assertTrue(any(c['start']<=50<c['end'] and not c['text'] for c in chunks))
        self.assertTrue(all(c['end']-c['start']<=30 for c in chunks))
        self.assertAlmostEqual(sum(c['end']-c['start'] for c in chunks),120)

    def test_subwords_and_zero_duration_tokens_preserved(self):
        cues=[{'start':0.,'end':0.,'text':' Emb'},{'start':0.,'end':.2,'text':'edding'},
              {'start':.2,'end':.3,'text':' model'},{'start':.3,'end':.4,'text':'s.'}]
        result=chunk_cues(cues,10,tokenised=True)
        self.assertEqual(result[0]['text'],'Embedding models.')

    def test_temporal_boundaries_and_invalid_cues(self):
        cues=[{'start':-1,'end':3,'text':'first'},{'start':29,'end':31,'text':'second'},
              {'start':35,'end':40,'text':'third'},{'start':float('nan'),'end':50,'text':'bad'}]
        chunks=chunk_cues(cues,38)
        self.assertEqual([c['text'] for c in chunks],['first','second third'])
        self.assertTrue(all(0<=c['start']<c['end']<=38 for c in chunks))

    def test_vector_validation_and_truncation(self):
        for n in (768,512,256,128):
            result=normalise(np.arange(1,769),n)
            self.assertEqual(result.shape,(n,));self.assertAlmostEqual(float(np.linalg.norm(result)),1,places=5)
        for v in (np.zeros(768),np.full(768,np.nan),np.full(768,np.inf)):
            with self.assertRaises(ValueError):normalise(v)


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)
        self.patcher=patch.object(storage,'DATA',self.root);self.patcher.start();self.addCleanup(self.patcher.stop)
        from rag_worker import api
        p=patch.object(api,'DATA',self.root);p.start();self.addCleanup(p.stop)
        storage.initialise()
        media=self.root/'fixture.mp4';media.write_bytes(bytes(range(256))*8)
        v=np.zeros(768,dtype=np.float32);v[0]=1
        with storage.database() as db:
            for id_,audio in [('spoken',1),('silent',0)]:
                db.execute('INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,has_audio) VALUES(?,?,?,?,?,?,?,?,?)',
                           (id_,id_,str(media),'fixture',100,1,'indexed','fixture',audio))
                db.execute('INSERT INTO passages VALUES(?,?,?,?,?,?,?,?)',(id_+'-1',id_,10,40,'Synthetic words' if audio else '',None,v.tobytes() if audio else None,v.tobytes()))
        self.client=TestClient(app)

    def test_status_returns_coverage(self):
        response=self.client.get('/api/status');self.assertEqual(response.status_code,200)
        self.assertEqual(response.json()['indexed'],2);self.assertEqual(response.json()['silent_recordings'],1)

    def test_speech_mode_excludes_silent_sources(self):
        q=np.zeros((1,768),dtype=np.float32);q[0,0]=1
        with patch('rag_worker.embeddings.encode',return_value=q):
            self.assertEqual([h['recording_id'] for h in search('hello','text')],['spoken'])
            self.assertEqual(len(search('hello','frame')),2)
            self.assertEqual(len(search('hello','combined','silent')),1)

    def test_media_range_and_path_safety(self):
        response=self.client.get('/api/media/spoken',headers={'Range':'bytes=10-29'})
        self.assertEqual(response.status_code,206);self.assertEqual(len(response.content),20)
        self.assertEqual(response.content,bytes(range(10,30)))
        self.assertEqual(self.client.get('/api/media/not-an-id').status_code,404)
        self.assertEqual(self.client.get('/api/media/..%2F..%2Fetc%2Fpasswd').status_code,404)

    def test_external_origin_and_dns_rebinding_rejected(self):
        self.assertEqual(self.client.get('/api/status',headers={'Host':'attacker.example'}).status_code,400)
        self.assertEqual(self.client.get('/api/status',headers={'Origin':'https://attacker.example'}).status_code,403)
        self.assertEqual(self.client.get('/api/status').headers['cache-control'],'no-store')

    def test_invalid_inference_inputs_fail_before_model(self):
        for payload in ({'query':' '},{'query':'x','limit':0},{'query':'x','limit':100},
                        {'query':'x','dimensions':7},{'query':'x','mode':'remote'}):
            self.assertEqual(self.client.post('/api/search',json=payload).status_code,422)

    def test_demo_defaults_to_loopback_and_rejects_wildcard_configuration(self):
        client = TestClient(load_demo_api("").app)
        hostname = "demo.example-tailnet.ts.net"
        self.assertEqual(client.get("/api/status", headers={"Host": hostname}).status_code, 400)
        self.assertEqual(client.get("/api/status", headers={"Origin": f"http://{hostname}:8765"}).status_code, 403)
        with self.assertRaisesRegex(RuntimeError, "single Tailscale hostname"):
            load_demo_api("*.example-tailnet.ts.net")

    def test_exact_tailnet_origin_supports_search_and_media(self):
        host = "demo.example-tailnet.ts.net"
        origin = f"http://{host}:8765"
        configured_api = load_demo_api(host)
        configured_api.DATA = self.root
        client = TestClient(configured_api.app)
        headers = {"Host": f"{host}:8765", "Origin": origin}
        with patch("rag_worker.embeddings.encode", return_value=np.ones((1, 768), dtype=np.float32)):
            response = client.post("/api/search", headers=headers, json={"query": "Synthetic question"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        response = client.get("/api/media/spoken", headers={**headers, "Range": "bytes=10-29"})
        self.assertEqual(response.status_code, 206)
        self.assertEqual(response.content, bytes(range(10, 30)))
        for rejected in (origin + ".attacker.example", "http://other.example-tailnet.ts.net:8765",
                         f"https://{host}", f"http://{host}:9999", "null"):
            self.assertEqual(client.post("/api/search", headers={**headers, "Origin": rejected},
                                         json={"query": "Synthetic question"}).status_code, 403)
        self.assertEqual(client.get("/api/status", headers={"Host": "other.example-tailnet.ts.net"}).status_code, 400)

    def test_explicit_seed_keeps_existing_identity_and_uses_supplied_transcript(self):
        from rag_worker import ingestion

        media = Path(__file__).parents[1] / "desktop" / "teaching-example" / "synthetic-lighthouse-walkthrough.mp4"
        transcript = self.root / "seed.vtt"
        transcript.write_text("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nFixture transcript\n")
        config = {
            "SESSION_SEARCH_SEED_MEDIA": str(media.resolve()),
            "SESSION_SEARCH_SEED_ID": "previous-recording-id",
            "SESSION_SEARCH_SEED_TRANSCRIPT": str(transcript),
        }
        with patch.dict(os.environ, config), patch.object(ingestion, "DATA", self.root):
            self.assertEqual(ingestion.catalogue(), "previous-recording-id")
            with storage.database() as db:
                recording = dict(db.execute("SELECT * FROM recordings WHERE id='previous-recording-id'").fetchone())
            imported = ingestion.transcribe(recording, [])
            self.assertEqual(imported["engine"], "Supplied native transcript")
            self.assertEqual(imported["cues"], [{"start": 0.0, "end": 1.0, "text": "Fixture transcript"}])
            self.assertEqual(ingestion.catalogue(), "previous-recording-id")
            different_media = self.root / "other.mp4"
            different_media.write_bytes(b"another source")
            with patch.dict(os.environ, {"SESSION_SEARCH_SEED_MEDIA": str(different_media)}):
                with self.assertRaisesRegex(ValueError, "already identifies a different recording"):
                    ingestion.catalogue()

    def test_text_only_build_can_upgrade_to_visual_and_frame_cache_is_time_sensitive(self):
        from rag_worker import ingestion
        with storage.database() as db:
            recording=dict(db.execute("SELECT * FROM recordings WHERE id='spoken'").fetchone())
        transcript={'engine':'Native Teams transcript','cues':[{'start':0,'end':10,'text':'Words'}]}
        def encode(inputs,**kwargs):
            v=np.zeros((len(inputs),768),dtype=np.float32);v[:,0]=1;return v
        frames=[]
        def fake_ffmpeg(args,**kwargs):
            Path(args[-1]).write_bytes(b'synthetic image');frames.append(args)
            return type('Result',(),{'returncode':0})()
        with patch.object(ingestion,'DATA',self.root),patch('rag_worker.embeddings.encode',side_effect=encode),patch.object(ingestion.subprocess,'run',side_effect=fake_ffmpeg):
            index_recording(recording,transcript,visual=False)
            with storage.database() as db:
                self.assertEqual(db.execute("SELECT visual_complete FROM recordings WHERE id='spoken'").fetchone()[0],0)
            index_recording(recording,transcript,visual=True)
            with storage.database() as db:
                old_ids={r[0] for r in db.execute("SELECT id FROM passages WHERE recording_id='spoken'")}
            old_paths={a[-1] for a in frames};frames.clear()
            transcript['cues']=[{'start':60,'end':70,'text':'Words'}]
            index_recording(recording,transcript,visual=True)
            self.assertTrue(any(float(a[a.index('-ss')+1])==65 for a in frames))
            self.assertTrue(any(a[-1] not in old_paths for a in frames))
            with storage.database() as db:
                self.assertEqual(db.execute("SELECT visual_complete FROM recordings WHERE id='spoken'").fetchone()[0],1)
                new_ids={r[0] for r in db.execute("SELECT id FROM passages WHERE recording_id='spoken'")}
                self.assertNotEqual(old_ids,new_ids)
                for old_id in old_ids-new_ids:
                    self.assertEqual(self.client.get('/api/frames/'+old_id).status_code,404)

    def test_failed_visual_extraction_remains_retryable(self):
        from rag_worker import ingestion
        with storage.database() as db:
            recording=dict(db.execute("SELECT * FROM recordings WHERE id='silent'").fetchone())
        with patch.object(ingestion,'DATA',self.root),patch.object(ingestion.subprocess,'run',return_value=type('Result',(),{'returncode':1})()):
            index_recording(recording,{'engine':'No audio track','cues':[]},visual=True)
        with storage.database() as db:
            row=db.execute("SELECT status,visual_complete FROM recordings WHERE id='silent'").fetchone()
        self.assertEqual(row['status'],'error');self.assertEqual(row['visual_complete'],0)


if __name__=='__main__':unittest.main()

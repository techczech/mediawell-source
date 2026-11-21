"""Mixed-media behaviour over real synthetic sources and isolated databases."""
import os
import unittest
import textwrap
import test_desktop_engine
from tests.engine_test_tools import require_tool


class MixedMediaTests(unittest.TestCase):
    run_engine = test_desktop_engine.DesktopEngineTests.run_engine

    def test_explicit_legacy_migration_preserves_references_and_vectors(self):
        self.run_engine('''
            import sqlite3
            path=DATA / "session-search.sqlite3"
            path.unlink()
            db=sqlite3.connect(path)
            db.executescript("""
                CREATE TABLE recordings(id TEXT PRIMARY KEY,title TEXT NOT NULL,path TEXT NOT NULL,sha256 TEXT NOT NULL,duration REAL NOT NULL,has_video INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'pending',transcript_source TEXT,error TEXT,source_name TEXT NOT NULL);
                CREATE TABLE passages(id TEXT PRIMARY KEY,recording_id TEXT NOT NULL REFERENCES recordings(id),start REAL NOT NULL,end REAL NOT NULL,text TEXT NOT NULL,frame TEXT,text_vector BLOB,frame_vector BLOB,CHECK(start>=0 AND end>start));
                CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
                INSERT INTO recordings VALUES('old-a','Audio','/synthetic/audio','hash-a',3,0,'indexed','Native',NULL,'audio.wav');
                INSERT INTO recordings VALUES('old-v','Video','/synthetic/video','hash-v',7,1,'indexed','Native',NULL,'video.mp4');
                INSERT INTO passages VALUES('old-ref','old-v',1,2,'Synthetic',NULL,x'01020304',x'05060708');
                INSERT INTO metadata VALUES('retained','yes');
            """)
            db.close()
            initialise(); initialise()
            with database() as db:
                assert db.execute("PRAGMA user_version").fetchone()[0]==1
                assert not db.execute("PRAGMA foreign_key_check").fetchall()
                assert dict(db.execute("SELECT * FROM passages WHERE id='old-ref'").fetchone())["text_vector"]==bytes([1,2,3,4])
                assert db.execute("SELECT media_kind FROM recordings WHERE id='old-a'").fetchone()[0]=='audio'
                assert db.execute("SELECT media_kind FROM recordings WHERE id='old-v'").fetchone()[0]=='video'
                assert db.execute("SELECT value FROM metadata WHERE key='retained'").fetchone()[0]=='yes'
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,media_kind,width,height,mime_type,source_name) VALUES('still','Still','/synthetic/still','hash-i',NULL,0,0,'image',12,9,'image/png','still.png')")
                db.execute("INSERT INTO passages VALUES('still-ref','still',NULL,NULL,'',NULL,NULL,x'01020304')")
                try:
                    db.execute("INSERT INTO passages VALUES('bad-ref','old-a',NULL,NULL,'',NULL,NULL,NULL)")
                    raise AssertionError('Timed source accepted null interval')
                except sqlite3.IntegrityError: pass
                try:
                    db.execute("UPDATE recordings SET duration=1 WHERE id='still'")
                    raise AssertionError('Image accepted fabricated duration')
                except sqlite3.IntegrityError: pass
                try:
                    db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,has_audio,media_kind,source_name) VALUES('invalid-image','Invalid','/synthetic/invalid','invalid',NULL,0,0,'image','invalid.png')")
                    raise AssertionError('Image accepted unknown dimensions')
                except sqlite3.IntegrityError: pass
        ''')

    def test_real_mixed_import_deduplication_repair_and_typed_catalogue(self):
        require_tool(self, 'ffmpeg')
        require_tool(self, 'ffprobe')
        self.run_engine('''
            import hashlib, subprocess, wave
            from PIL import Image
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_import import import_sources
            folder=DATA / 'sources'; folder.mkdir()
            image=folder/'still.png'; Image.new('RGB',(19,13),'red').save(image)
            audio=folder/'audio.wav'
            with wave.open(str(audio),'wb') as out:
                out.setparams((1,2,16000,0,'NONE','not compressed')); out.writeframes(bytes(32000))
            video=folder/'video.mp4'
            subprocess.run(['ffmpeg','-nostdin','-v','error','-f','rawvideo','-pixel_format','rgb24','-video_size','32x24','-framerate','1','-i','pipe:0','-c:v','mpeg4',str(video)],input=bytes([0,0,255])*32*24,check=True)
            original={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in folder.iterdir()}
            report=import_sources([str(folder)])
            assert report['imported']==3 and report['rejected']==0, report
            assert import_sources([str(folder)])['duplicate']==3
            moved=DATA/'moved.png'; image.rename(moved)
            repaired=import_sources([str(moved)])
            assert repaired['duplicate']==1 and repaired['repaired']==1
            with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
                rows=client.get('/api/recordings').json()
                by_kind={r['media_kind']:r for r in rows}
                assert set(by_kind)=={'audio','video','image'},rows
                still=by_kind['image']; assert still['duration'] is None and (still['width'],still['height'])==(19,13)
                assert still['mime_type']=='image/png' and not still['has_video'] and not still['has_audio']
                assert client.get('/api/recordings/'+still['id']+'/source').json()['start'] is None
                exported=client.get('/api/desktop/export').json()
                assert next(r for r in exported['recordings'] if r['id']==still['id'])['media_kind']=='image'
            for p in [audio,video,moved]: assert hashlib.sha256(p.read_bytes()).hexdigest()==original['still.png' if p==moved else p.name]
        ''')

    def test_image_index_search_scope_and_truthful_coverage(self):
        self.run_engine('''
            import numpy as np
            from PIL import Image
            from unittest.mock import patch
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_jobs import run_processing
            image=DATA/'still.png'; Image.new('RGB',(17,11),'red').save(image)
            import_sources([str(image)])
            calls=[]
            def encode(inputs,*_,**kwargs):
                calls.extend(inputs); return np.ones((len(inputs),768),dtype=np.float32)
            with patch('rag_worker.desktop_inference.local_encode',side_effect=encode), patch('rag_worker.desktop_inference.local_transcribe',side_effect=AssertionError('Image reached ASR')):
                run_processing(lambda:False,lambda **_:None)
                with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
                    row=client.get('/api/recordings').json()[0]
                    assert row['status']=='indexed',row
                    source=client.get('/api/recordings/'+row['id']+'/passages').json()[0]
                    assert source['start'] is None and source['end'] is None and source['media_kind']=='image'
                    assert (source['width'],source['height'])==(17,11)
                    assert client.get(source['frame_url']).status_code==200
                    for mode,count in [('combined',1),('frame',1),('text',0)]:
                        response=client.post('/api/search',json={'query':'Synthetic','mode':mode,'media_kind':'image'}); assert response.status_code==200,response.text
                        result=response.json(); assert len(result['hits'])==count,result
                        assert result['coverage']['searchable']==count and result['coverage']['omitted']==1-count,result
                    result=client.post('/api/search',json={'query':'Synthetic','media_kind':'audio'}).json()
                    assert result['hits']==[] and result['coverage']['total']==0,result
                    status=client.get('/api/status?media_kind=image').json()
                    assert status['coverage']['searchable']==1 and status['images']==1,status
                    assert not client.post('/api/search',json={'query':'Synthetic','recording_id':'missing'}).json()['hits']
            assert any(isinstance(value,dict) and 'image' in value for value in calls)
            with database() as db:
                assert db.execute('SELECT duration FROM recordings').fetchone()[0] is None
                assert not db.execute('SELECT 1 FROM passages WHERE text_vector IS NOT NULL').fetchone()
        ''')

    @unittest.skipUnless(os.path.isfile('/usr/bin/sips'), 'macOS HEIC conversion unavailable')
    def test_rotated_heic_uses_original_portrait_dimensions_in_the_catalogue(self):
        self.run_engine('''
            import io, subprocess
            from PIL import Image
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_import import import_sources

            unencoded = DATA / 'landscape-with-rotation.jpg'
            orientation = Image.Exif()
            orientation[274] = 6
            Image.new('RGB', (4200, 3000), 'red').save(unencoded, exif=orientation)
            portrait = DATA / 'portrait.heic'
            subprocess.run(['/usr/bin/sips', '-s', 'format', 'heic', str(unencoded), '--out', str(portrait)], check=True, capture_output=True)
            original = portrait.read_bytes()
            assert original[4:12] == b'ftypheic' and b'irot' in original
            assert import_sources([str(portrait)])['imported'] == 1
            with TestClient(app, base_url='http://127.0.0.1:19876', headers={'Authorization': 'Bearer synthetic-launch-token'}) as client:
                row = client.get('/api/recordings').json()[0]
                assert (row['width'], row['height']) == (3000, 4200), (row['width'], row['height'])
                preview = client.get('/api/images/' + row['id'])
                assert preview.status_code == 200, preview.status_code
                with Image.open(io.BytesIO(preview.content)) as image:
                    assert image.format == 'JPEG' and image.height == 2048 and image.width < image.height, image.size
            assert portrait.read_bytes() == original
        ''')

    @unittest.skipUnless(os.path.isfile('/usr/bin/sips'), 'macOS HEIC conversion unavailable')
    def test_heic_import_confirmation_keeps_the_original_and_indexes_a_jpeg(self):
        self.run_engine('''
            import hashlib, io, subprocess, time
            import numpy as np
            from PIL import Image
            from unittest.mock import patch
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_api import manager
            from rag_worker.desktop_jobs import run_processing

            png = DATA / 'same.png'
            Image.new('RGB', (32, 24), 'red').save(png)
            source = DATA / 'phone.HEIC'
            subprocess.run(['/usr/bin/sips', '-s', 'format', 'heic', str(png), '--out', str(source)], check=True, capture_output=True)
            impostor = DATA / 'wrong.heic'
            impostor.write_bytes(png.read_bytes())
            original = source.read_bytes()
            paths = {'paths': [str(source), str(impostor)]}
            root = 'http://127.0.0.1:19876'
            headers = {'Authorization': 'Bearer synthetic-launch-token', 'Origin': root}
            with TestClient(app, base_url=root, headers=headers) as client:
                result = client.post('/api/desktop/import/analyse', json=paths)
                assert result.status_code == 200 and result.json()['counts']['image'] == 2, result.text
                review = client.post('/api/desktop/import/preview', json=paths)
                assert review.status_code == 200, review.text
                plan = review.json()
                assert (plan['imported'], plan['rejected']) == (1, 1), (plan['imported'], plan['rejected'], plan['errors'])
                with database() as db:
                    assert db.execute('SELECT count(*) FROM recordings').fetchone()[0] == 0
                started = client.post('/api/desktop/import', json={'confirmation_id': plan['confirmation_id']})
                assert started.status_code == 200, started.text
                deadline = time.monotonic() + 10
                while manager.busy() and time.monotonic() < deadline:
                    time.sleep(.05)
                assert not manager.busy() and manager.job()['import_report']['imported'] == 1, manager.job()
                with database() as db:
                    row = dict(db.execute('SELECT * FROM recordings').fetchone())
                assert (row['media_kind'], row['mime_type'], row['width'], row['height']) == ('image', 'image/heic', 32, 24), row
                assert row['sha256'] == hashlib.sha256(original).hexdigest()
                served = client.get('/api/media/' + row['id'])
                assert served.headers['content-type'] == 'image/heic' and served.content == original
                preview = client.get('/api/images/' + row['id'])
                assert preview.status_code == 200 and Image.open(io.BytesIO(preview.content)).format == 'JPEG', preview.status_code

                def encode(inputs, query=False, batch_size=8):
                    assert Image.open(io.BytesIO(inputs[0]['image'])).format == 'JPEG'
                    return np.ones((1, 768), dtype=np.float32)

                with patch('rag_worker.desktop_inference.local_encode', side_effect=encode) as model:
                    run_processing(lambda: False, lambda **_: None)
                    assert model.call_count == 1
                with database() as db:
                    assert db.execute('SELECT status FROM recordings').fetchone()[0] == 'indexed'
            assert source.read_bytes() == original
            assert not list(DATA.glob('.convert-*'))
        ''')

    def test_authenticated_bounded_immutable_image_reads(self):
        self.run_engine('''
            from PIL import Image
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_import import import_sources
            image=DATA/'still.png'; Image.new('RGB',(17,11),'red').save(image)
            original=image.read_bytes(); import_sources([str(image)])
            with TestClient(app,base_url='http://127.0.0.1:19876') as client:
                with database() as db: key=db.execute('SELECT id FROM recordings').fetchone()[0]
                url='/api/media/'+key
                assert client.get(url).status_code==401
                client.headers['Authorization']='Bearer synthetic-launch-token'
                response=client.get(url); assert response.status_code==200 and response.content==original
                assert response.headers['content-type']=='image/png' and response.headers['x-content-type-options']=='nosniff'
                assert str(DATA) not in client.get('/api/recordings/'+key+'/source').text
                image.write_bytes(b'changed'); assert client.get(url).status_code==409
                image.unlink(); assert client.get(url).status_code==404
                other=DATA/'other.png'; other.write_bytes(original); image.symlink_to(other)
                assert client.get(url).status_code==404
                assert client.get('/api/media/not-a-catalogue-id').status_code==404
        ''')

    def test_import_preview_requires_explicit_confirmation_before_catalogue_write(self):
        self.run_engine('''
            from PIL import Image
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            image=DATA/'still.png'; Image.new('RGB',(17,11),'red').save(image)
            with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
                preview=client.post('/api/desktop/import/preview',json={'paths':[str(image)]})
                assert preview.status_code==200,preview.text
                plan=preview.json(); assert plan['imported']==1 and plan['items'][0]['media_kind']=='image',plan
                assert client.get('/api/recordings').json()==[]
                assert client.post('/api/desktop/import',json={'paths':[str(image)]}).status_code==409
                result=client.post('/api/desktop/import',json={'confirmation_id':plan['confirmation_id']})
                assert result.status_code==200,result.text
                from rag_worker.desktop_api import manager
                import time
                for _ in range(100):
                    state=client.get('/api/desktop/state').json()
                    if state['job']['state'] not in {'importing','pausing'}: break
                    time.sleep(.05)
                rows=client.get('/api/recordings').json(); assert len(rows)==1 and rows[0]['status']=='pending',rows
                assert client.post('/api/desktop/import',json={'confirmation_id':plan['confirmation_id']}).status_code==409
        ''')

    def test_changed_confirmation_is_rejected_atomically_and_zip_preview_leaves_no_copies(self):
        self.run_engine('''
            import zipfile
            from PIL import Image
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_config import DesktopError
            image=DATA/'still.png'; Image.new('RGB',(17,11),'red').save(image)
            archive=DATA/'images.zip'
            with zipfile.ZipFile(archive,'w') as out:
                out.write(image,'nested/still.png'); out.writestr('nested/invalid.png',b'not an image')
            original=archive.read_bytes()
            plan=import_sources([str(archive)],preview=True)
            assert plan['imported']==1 and plan['rejected']==1,plan
            assert not list((DATA/'imports').iterdir())
            result=import_sources([str(archive)],expected=plan)
            assert result['imported']==1 and result['rejected']==1,result
            assert len(list((DATA/'imports').rglob('*.png')))==1
            duplicate=import_sources([str(archive)])
            assert duplicate['duplicate']==1 and len(list((DATA/'imports').rglob('*.png')))==1
            assert archive.read_bytes()==original
            next_image=DATA/'next.png'; Image.new('RGB',(9,8),'blue').save(next_image)
            preview=import_sources([str(image),str(next_image)],preview=True)
            Image.new('RGB',(10,8),'blue').save(next_image)
            try: import_sources([str(image),str(next_image)],expected=preview); raise AssertionError('Changed confirmation accepted')
            except DesktopError: pass
            with database() as db: assert db.execute('SELECT count(*) FROM recordings').fetchone()[0]==1
        ''')

    def test_formats_orientation_corrupt_and_oversized_sources(self):
        self.run_engine('''
            import struct,zlib
            from PIL import Image
            from rag_worker.desktop_import import import_sources
            for fmt,suffix in [('JPEG','jpg'),('PNG','png'),('WEBP','webp'),('GIF','gif'),('BMP','bmp'),('TIFF','tif')]:
                source=DATA/f'valid.{suffix}'; Image.new('RGB',(13,9),'red').save(source,format=fmt)
                assert import_sources([str(source)])['imported']==1,fmt
            oriented=DATA/'rotated.jpg'; image=Image.new('RGB',(20,10),'red'); exif=Image.Exif(); exif[274]=6
            image.save(oriented,exif=exif)
            assert import_sources([str(oriented)])['imported']==1
            with database() as db:
                row=db.execute("SELECT * FROM recordings WHERE source_name='rotated.jpg'").fetchone()
                assert (row['width'],row['height'])==(10,20)
            corrupt=DATA/'corrupt.png'; corrupt.write_bytes(b'not a raster')
            oversized=DATA/'oversized.png'
            with oversized.open('wb') as out: out.truncate(32*1024*1024+1)
            pixels=DATA/'pixels.png'
            def chunk(kind,body): return struct.pack('>I',len(body))+kind+body+struct.pack('>I',zlib.crc32(kind+body))
            pixels.write_bytes(bytes([137,80,78,71,13,10,26,10])+chunk(b'IHDR',struct.pack('>IIBBBBB',100000,100000,8,2,0,0,0))+chunk(b'IEND',b''))
            svg=DATA/'active.svg'; svg.write_text('<svg onload="alert(1)"/>')
            assert import_sources([str(corrupt),str(oversized),str(pixels),str(svg)])['rejected']==4
        ''')

    def check_tiff_orientation_matches_metadata_and_derivative(self, orientation):
        self.run_engine("ORIENTATION = " + repr(orientation) + "\n" + textwrap.dedent('''
            import hashlib, io
            from PIL import Image
            from rag_worker.media_sources import image_info, image_jpeg
            from rag_worker.desktop_import import import_sources
            path = DATA / 'oriented.tif'
            exif = Image.Exif(); exif[274] = ORIENTATION
            Image.new('RGB', (20, 10), 'red').save(path, exif=exif)
            original = path.read_bytes(); sha = hashlib.sha256(original).hexdigest()
            metadata = image_info(path)
            with Image.open(io.BytesIO(image_jpeg(original))) as derivative:
                assert derivative.size == (10, 20), derivative.size
                assert (metadata['width'], metadata['height']) == derivative.size, metadata
            assert metadata['duration'] is None and not metadata['has_audio'] and not metadata['has_video']
            plan = import_sources([str(path)], preview=True)
            item = plan['items'][0]
            assert (item['width'], item['height']) == (10, 20), item
            assert import_sources([str(path)], expected=plan)['imported'] == 1
            with database() as db:
                row = db.execute('SELECT * FROM recordings').fetchone()
                assert (row['width'], row['height']) == (10, 20)
                assert row['duration'] is None and row['sha256'] == sha and row['id'] == sha[:32]
            assert path.read_bytes() == original
        '''))

    def test_tiff_orientation_six_matches_metadata_and_derivative(self):
        self.check_tiff_orientation_matches_metadata_and_derivative(6)

    def test_tiff_orientation_eight_matches_metadata_and_derivative(self):
        self.check_tiff_orientation_matches_metadata_and_derivative(8)

    def test_rgba_derivative_keeps_visible_foreground_and_composites_onto_white(self):
        self.run_engine('''
            import io
            from PIL import Image
            from rag_worker.media_sources import image_info, image_jpeg
            path = DATA / 'transparent.png'
            image = Image.new('RGBA', (96, 64), (0, 0, 0, 0))
            image.paste((0, 0, 0, 255), (32, 16, 64, 48))
            image.paste((255, 0, 0, 128), (72, 16, 88, 48))
            exif = Image.Exif(); exif[274] = 6
            image.save(path, exif=exif)
            original = path.read_bytes()
            metadata = image_info(path)
            for edge in (1536, 2048):
                with Image.open(io.BytesIO(image_jpeg(original, max_edge=edge))) as derivative:
                    assert derivative.size == (64, 96)
                    assert (metadata['width'], metadata['height']) == derivative.size
                    assert min(derivative.getpixel((32, 8))) > 245, 'Transparent black must become white'
                    assert max(derivative.getpixel((32, 48))) < 10, 'Opaque black foreground must remain visible'
                    r, g, b = derivative.getpixel((32, 80))
                    assert r > 240 and 110 < g < 145 and 110 < b < 145, (r, g, b)
            assert path.read_bytes() == original
        ''')

    def test_palette_derivative_hides_transparent_palette_colour(self):
        self.run_engine('''
            import io
            from PIL import Image
            from rag_worker.media_sources import image_jpeg
            path = DATA / 'transparent.gif'
            image = Image.new('P', (96, 64), 0)
            image.putpalette([255, 0, 0, 0, 0, 0] + [0] * 762)
            image.paste(1, (32, 16, 64, 48))
            image.save(path, transparency=0, optimize=False)
            original = path.read_bytes()
            for edge in (1536, 2048):
                with Image.open(io.BytesIO(image_jpeg(original, max_edge=edge))) as derivative:
                    assert derivative.size == (96, 64)
                    assert min(derivative.getpixel((8, 32))) > 245, 'Hidden red palette colour must become white'
                    assert max(derivative.getpixel((48, 32))) < 10, 'Black foreground must remain visible'
            assert path.read_bytes() == original
        ''')

    def test_image_failure_retry_keeps_finished_work_and_reports_pending_failed_coverage(self):
        self.run_engine('''
            import numpy as np
            from PIL import Image
            from unittest.mock import patch
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_jobs import run_processing
            from rag_worker.media_catalogue import coverage
            for colour in ['red','blue','green']:
                path=DATA/f'{colour}.png'; Image.new('RGB',(7,5),colour).save(path); import_sources([str(path)])
            done=[]
            def encode(inputs,*_,**kwargs): done.append(inputs); return np.ones((len(inputs),768),dtype=np.float32)
            with patch('rag_worker.desktop_inference.local_encode',side_effect=encode):
                run_processing(lambda:bool(done),lambda **_:None)
            first=coverage(media_kind='image'); assert first['searchable']==1 and first['pending']==2,first
            with database() as db:
                previous=db.execute('SELECT id,frame_vector FROM passages').fetchone()
            with patch('rag_worker.desktop_inference.local_encode',side_effect=RuntimeError('synthetic inference failure')):
                run_processing(lambda:False,lambda **_:None)
            failed=coverage(media_kind='image'); assert failed['searchable']==1 and failed['failed']==2 and failed['omitted']==2,failed
            with patch('rag_worker.desktop_inference.local_encode',side_effect=encode):
                run_processing(lambda:False,lambda **_:None)
            assert coverage(media_kind='image')['searchable']==3
            with database() as db:
                assert db.execute('SELECT frame_vector FROM passages WHERE id=?',(previous['id'],)).fetchone()[0]==previous['frame_vector']
        ''')

    def test_image_inspection_derivative_is_bounded_and_supports_tiff_before_processing(self):
        self.run_engine('''
            import io
            from PIL import Image
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_import import import_sources
            path=DATA/'still.tif'; Image.new('RGB',(3000,100),'red').save(path)
            original=path.read_bytes(); import_sources([str(path)])
            with TestClient(app,base_url='http://127.0.0.1:19876') as client:
                with database() as db: key=db.execute('SELECT id FROM recordings').fetchone()[0]
                assert client.get('/api/images/'+key).status_code==401
                client.headers['Authorization']='Bearer synthetic-launch-token'
                source=client.get('/api/recordings/'+key+'/source').json()
                assert source['image_url']=='/api/images/'+key,source
                response=client.get(source['image_url']); assert response.status_code==200,response.text
                assert response.headers['content-type']=='image/jpeg' and len(response.content)<32*1024*1024
                with Image.open(io.BytesIO(response.content)) as preview: assert preview.width<=2048 and preview.height<=2048
                assert client.get('/api/media/'+key).content==original
                assert client.get('/api/desktop/state').json()['required_processing_models']==['embedding']
        ''')

    def test_answers_accept_image_evidence_without_formatting_a_time(self):
        self.run_engine('''
            import numpy as np
            from PIL import Image
            from unittest.mock import patch
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_jobs import run_processing
            image=DATA/'still.png'; Image.new('RGB',(17,11),'red').save(image); import_sources([str(image)])
            def encode(inputs,*_,**kwargs): return np.ones((len(inputs),768),dtype=np.float32)
            prompts=[]
            # The legacy cited-answer route is never schema-constrained.
            def generate(prompt,images,response_schema=None): assert response_schema is None; prompts.append(prompt); return {'text':'Synthetic image evidence [1].','truncated':False}
            with patch('rag_worker.desktop_inference.local_encode',side_effect=encode),patch('rag_worker.desktop_inference.local_generate',side_effect=generate):
                run_processing(lambda:False,lambda **_:None)
                with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
                    response=client.post('/api/ask',json={'query':'Synthetic','media_kind':'image'})
                    assert response.status_code==200,response.text
                    result=response.json(); assert result['hits'][0]['start'] is None and result['citations']==[1],result
            assert 'Still image (no time interval)' in prompts[0][1]['content']
        ''')

    def test_cancelled_preview_cannot_be_confirmed(self):
        self.run_engine('''
            from PIL import Image
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            path=DATA/'still.png'; Image.new('RGB',(3,2),'red').save(path)
            with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
                plan=client.post('/api/desktop/import/preview',json={'paths':[str(path)]}).json()
                assert client.post('/api/desktop/import/cancel',json={'confirmation_id':plan['confirmation_id']}).status_code==200
                assert client.post('/api/desktop/import',json={'confirmation_id':plan['confirmation_id']}).status_code==409
                assert client.get('/api/recordings').json()==[]
        ''')

    def test_search_coverage_uses_the_same_snapshot_as_retrieved_vectors(self):
        self.run_engine('''
            import numpy as np
            from PIL import Image
            from unittest.mock import patch
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_jobs import run_processing
            first=DATA/'first.png'; Image.new('RGB',(3,2),'red').save(first); import_sources([str(first)])
            added=False
            def encode(inputs,query=False,*_,**kwargs):
                global added
                if query and not added:
                    added=True
                    second=DATA/'second.png'; Image.new('RGB',(3,2),'blue').save(second); import_sources([str(second)])
                    run_processing(lambda:False,lambda **_:None)
                return np.ones((len(inputs),768),dtype=np.float32)
            with patch('rag_worker.desktop_inference.local_encode',side_effect=encode):
                run_processing(lambda:False,lambda **_:None)
                with TestClient(app,base_url='http://127.0.0.1:19876',headers={'Authorization':'Bearer synthetic-launch-token'}) as client:
                    result=client.post('/api/search',json={'query':'Synthetic','media_kind':'image'}).json()
                    assert len(result['hits'])==1 and result['coverage']['searchable']==1,result
                    assert client.get('/api/status').json()['coverage']['searchable']==2
        ''')

    def test_failed_migration_rolls_back_schema_ids_vectors_and_version(self):
        self.run_engine('''
            import sqlite3
            from rag_worker.storage_migrations import migrate_mixed_media
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name) VALUES('old','Old','/synthetic/source','old',1,0,'old.wav')")
                db.execute("INSERT INTO passages VALUES('old-ref','old',0,1,'Synthetic',NULL,x'01020304',NULL)")
                db.execute('PRAGMA user_version=0'); db.commit()
                def authorise(action,arg1,arg2,database,trigger):
                    return sqlite3.SQLITE_DENY if action==sqlite3.SQLITE_DROP_TABLE else sqlite3.SQLITE_OK
                db.set_authorizer(authorise)
                try: migrate_mixed_media(db); raise AssertionError('Denied migration succeeded')
                except sqlite3.DatabaseError: pass
                db.set_authorizer(None)
                assert db.execute('PRAGMA user_version').fetchone()[0]==0
                assert db.execute('PRAGMA foreign_keys').fetchone()[0]==1
                assert not db.execute('PRAGMA foreign_key_check').fetchall()
                assert db.execute('SELECT text_vector FROM passages WHERE id="old-ref"').fetchone()[0]==bytes([1,2,3,4])
                assert not db.execute("SELECT name FROM sqlite_master WHERE name LIKE '%_mixed'").fetchall()
                migrate_mixed_media(db)
                assert db.execute('PRAGMA user_version').fetchone()[0]==1
                assert db.execute('SELECT id FROM recordings').fetchone()[0]=='old'
        ''')

    def test_reselecting_original_repairs_a_replaced_source_without_changing_evidence(self):
        self.run_engine('''
            import numpy as np
            from PIL import Image
            from unittest.mock import patch
            from rag_worker.desktop_import import import_sources
            from rag_worker.desktop_jobs import run_processing
            image=DATA/'still.png'; Image.new('RGB',(17,11),'red').save(image); import_sources([str(image)])
            def encode(inputs,*_,**kwargs): return np.ones((len(inputs),768),dtype=np.float32)
            with patch('rag_worker.desktop_inference.local_encode',side_effect=encode): run_processing(lambda:False,lambda **_:None)
            with database() as db: previous=dict(db.execute('SELECT * FROM passages').fetchone())
            moved=DATA/'original.png'; image.rename(moved); Image.new('RGB',(7,5),'blue').save(image)
            repaired=import_sources([str(moved)])
            assert repaired['duplicate']==1 and repaired['repaired']==1,repaired
            with database() as db:
                assert dict(db.execute('SELECT * FROM passages').fetchone())==previous
                assert db.execute('SELECT path FROM recordings').fetchone()[0]==str(moved)
        ''')


if __name__ == '__main__': unittest.main()

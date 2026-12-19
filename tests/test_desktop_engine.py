"""Synthetic desktop/worker checks run in isolated interpreters and private temp folders."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).parents[1]


class DesktopEngineTests(unittest.TestCase):
    def run_engine(self, body):
        with tempfile.TemporaryDirectory(prefix="archive-engine-test-") as directory:
            env = os.environ.copy()
            env.update(SESSION_SEARCH_DESKTOP="1", SESSION_SEARCH_DATA=directory,
                       SESSION_SEARCH_PORT="19876", SESSION_SEARCH_TOKEN="synthetic-launch-token",
                       SESSION_SEARCH_VERSION="test-version", HF_HOME=str(Path(directory) / "models"),
                       PYTHONPATH=str(ROOT))
            script = "from pathlib import Path\nfrom rag_worker.storage import DATA, initialise, database\ninitialise()\n" + textwrap.dedent(body)
            result = subprocess.run([sys.executable, "-c", script], cwd=ROOT, env=env,
                                    text=True, capture_output=True, timeout=40)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_denied_group_probe_still_checks_for_live_descendants(self):
        import errno
        from unittest.mock import patch
        from rag_worker.desktop_supervisor import group_running

        with patch("os.killpg", side_effect=PermissionError(errno.EPERM, "Operation not permitted")), \
                patch("subprocess.run") as ps:
            ps.return_value.stdout = "42 Z+\n42 S\n"
            self.assertTrue(group_running(42))
            ps.return_value.stdout = "42 Z+\n43 S\n"
            self.assertFalse(group_running(42))
            ps.side_effect = OSError("ps unavailable")
            self.assertTrue(group_running(42))

    def test_denied_shutdown_signals_keep_lease_until_group_stops(self):
        self.run_engine('''
            import errno, os, signal
            from unittest.mock import call, patch
            from rag_worker import desktop_supervisor as supervisor

            lease = os.open(os.devnull, os.O_RDONLY)
            def running(pgid):
                os.fstat(lease)  # The lease must still be open at every check.
                return next(states)

            states = iter([True, True, False])
            with (
                patch("subprocess.Popen") as spawn,
                patch("os.killpg", side_effect=PermissionError(errno.EPERM, "Operation not permitted")) as send,
                patch.object(supervisor, "group_running", running),
                patch("time.monotonic", side_effect=[0, 0, 5]),  # expire grace after one check
                patch("os.close", wraps=os.close) as close,
            ):
                spawn.return_value.pid = 42
                spawn.return_value.poll.return_value = 0
                supervisor.supervise(["worker"], lease)
                assert send.call_args_list == [call(42, signal.SIGTERM), call(42, signal.SIGKILL), call(42, signal.SIGKILL)]
                close.assert_called_once_with(lease)
        ''')

    def check_owned_descendant(self, abrupt):
        self.run_engine("ABRUPT = " + repr(abrupt) + "\n" + textwrap.dedent('''
            import contextlib, json, os, signal, subprocess, sys, time
            from rag_worker.desktop_config import DesktopError
            from rag_worker.desktop_jobs import JobManager
            from rag_worker.desktop_supervisor import group_running
            marker=DATA / "descendant.json"
            source=DATA / "synthetic.wav"; source.write_bytes(b"synthetic")
            binary=DATA / "bin"; binary.mkdir()
            child_code=("import json,os,signal,time; from pathlib import Path; "
                        "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                        f"Path({str(marker)!r}).write_text(json.dumps(dict(pid=os.getpid(),pgid=os.getpgrp()))); "
                        "time.sleep(120)")
            stub=binary / "ffprobe"
            stub.write_text("#!"+sys.executable+"\\nimport subprocess,sys,time\\n"+
                            "subprocess.Popen([sys.executable, '-c', "+repr(child_code)+"])\\ntime.sleep(120)\\n")
            stub.chmod(0o700)
            os.environ["PATH"]=str(binary)+os.pathsep+os.environ["PATH"]
            controller=None; manager=None; info=None
            try:
                if ABRUPT:
                    code=("from rag_worker.desktop_jobs import JobManager; import time; "
                          "manager=JobManager(); manager.start('import', ["+repr(str(source))+"]); time.sleep(120)")
                    controller=subprocess.Popen([sys.executable,"-c",code], stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                else:
                    manager=JobManager(); manager.start("import",[str(source)])
                deadline=time.monotonic()+8
                while not marker.exists() and time.monotonic()<deadline: time.sleep(.02)
                assert marker.exists(), "Owned stubborn descendant did not start"
                info=json.loads(marker.read_text())
                assert info["pgid"]!=os.getpgrp() and group_running(info["pgid"])
                if ABRUPT:
                    controller.kill(); controller.wait(timeout=3)
                    manager=JobManager()
                    try:
                        manager.claim()
                        raise AssertionError("New controller acquired lease while old descendant survived")
                    except DesktopError: pass
                    deadline=time.monotonic()+10
                    while time.monotonic()<deadline:
                        try: manager.claim(); break
                        except DesktopError: time.sleep(.05)
                    assert manager.file_lock is not None, "Controller lease was not released after cleanup"
                else:
                    manager.stop()
                    assert manager.process is None
                assert not group_running(info["pgid"]), "Descendant survived its leader and controller cleanup"
            finally:
                if controller is not None and controller.poll() is None:
                    controller.kill(); controller.wait(timeout=3)
                if info is not None and info["pgid"]!=os.getpgrp():
                    with contextlib.suppress(ProcessLookupError): os.killpg(info["pgid"],signal.SIGKILL)
                if manager is not None: manager.close()
        '''))

    def test_abrupt_controller_death_retains_lease_until_descendants_stop(self):
        self.check_owned_descendant(True)

    def test_stop_kills_descendant_that_ignores_term_after_leader_exits(self):
        self.check_owned_descendant(False)

    def test_zip_repeat_rejection_cancellation_and_recovery_remove_only_owned_unreferenced_copies(self):
        self.run_engine('''
            import zipfile
            from unittest.mock import patch
            from rag_worker.desktop_import import import_sources, extract_standard_zip
            from rag_worker.desktop_jobs import JobManager
            archive=DATA / "synthetic.zip"
            original=DATA / "original.wav"; original.write_bytes(b"original")
            with zipfile.ZipFile(archive,"w") as z:
                z.writestr("nested/good.wav",b"original")
                z.writestr("nested/rejected.wav",b"invalid")
            before=archive.read_bytes()
            def probe(path):
                if path.name=="rejected.wav": raise ValueError("synthetic decode failure")
                return (1.,False,True)
            def copies(): return list((DATA / "imports").rglob("*.wav"))
            with patch("rag_worker.desktop_import.probe",side_effect=probe):
                first=import_sources([str(archive)])
                assert first["imported"]==1 and first["rejected"]==1 and len(copies())==1, first
                retained=copies()[0]
                second=import_sources([str(archive)])
                assert second["duplicate"]==1 and second["rejected"]==1 and copies()==[retained], second
                cancelled=False
                def update(**fields):
                    global cancelled
                    if fields.get("phase")=="hashing": cancelled=True
                result=import_sources([str(archive)],update,lambda:cancelled)
                assert result["imported"]==0 and copies()==[retained]
                abandoned=extract_standard_zip(archive)
                assert len(copies())==3
                manager=JobManager(); manager.claim(); manager.close()
                assert copies()==[retained]
            assert retained.read_bytes()==b"original" and original.read_bytes()==b"original"
            assert archive.read_bytes()==before
        ''')

    def test_recording_errors_are_allowlisted_and_pending_count_uses_processing_predicate(self):
        self.run_engine('''
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_config import private_json
            missing="Source is missing. Select the recording again in Add recordings."
            raw="private-credential /private/source/path stack trace"
            rows=[("ready","indexed",3,1,1,None), ("missing","error",3,1,1,missing),
                  ("raw","error",3,1,1,raw), ("upgrade","indexed",2,1,1,None),
                  ("incomplete","indexed",3,1,0,"FrameExtractionIncomplete"), ("audio","indexed",3,0,0,None)]
            with database() as db:
                for key,status,version,video,complete,error in rows:
                    db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,has_audio,index_version,visual_complete,error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                               (key,key,"/synthetic/source",key,1.,video,status,"synthetic",1,version,complete,error))
            private_json(DATA / "desktop-job.json",{"state":"idle","completed":123,"queued":123})
            with TestClient(app,base_url="http://127.0.0.1:19876",headers={"Authorization":"Bearer synthetic-launch-token"}) as client:
                response=client.get("/api/recordings"); assert response.status_code==200
                assert raw not in response.text and "/private/source/path" not in response.text
                recordings={r["id"]:r for r in response.json()}
                assert recordings["ready"]["error"] is None
                assert recordings["missing"]["error"]==missing
                assert "retry" in recordings["raw"]["error"].lower()
                assert "frames" in recordings["incomplete"]["error"]
                state=client.get("/api/desktop/state").json()
                assert state["pending_recordings"]==4 and state["job"]["queued"]==123, state
        ''')

    def test_atomic_frame_extraction_retries_corrupt_cache_and_discards_failed_partial(self):
        self.run_engine('''
            import subprocess
            from unittest.mock import patch
            from PIL import Image
            from rag_worker.ingestion import extract_frame
            frame=DATA / "frame.jpg"; frame.write_bytes(b"old corrupt cached image")
            recording={"path":"/synthetic/source.mp4"}
            def fail(args,**kwargs):
                partial=Path(args[-1]); assert partial!=frame and not frame.exists()
                partial.write_bytes(b"unfinished")
                raise subprocess.TimeoutExpired("ffmpeg",40)
            with patch("rag_worker.ingestion.subprocess.run",side_effect=fail):
                try: extract_frame(recording,1.,frame); raise AssertionError("Expected interruption")
                except subprocess.TimeoutExpired: pass
            assert not frame.exists() and not list(DATA.glob(".frame-*.jpg"))
            def success(args,**kwargs):
                partial=Path(args[-1]); assert partial!=frame and not frame.exists()
                Image.new("RGB",(8,8),"blue").save(partial,"JPEG")
                return subprocess.CompletedProcess(args,0)
            with patch("rag_worker.ingestion.subprocess.run",side_effect=success) as ffmpeg:
                assert extract_frame(recording,1.,frame)
                assert extract_frame(recording,1.,frame)
                assert ffmpeg.call_count==1
            with Image.open(frame) as image: image.verify()
            assert not list(DATA.glob(".frame-*.jpg"))
        ''')

    def test_every_route_requires_token_and_exact_local_host_origin(self):
        self.run_engine('''
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            with TestClient(app, base_url="http://127.0.0.1:19876") as client:
                for path in ["/", "/api/status", "/api/recordings", "/api/media/no-source", "/api/frames/no-frame", "/api/desktop/state", "/api/desktop/export", "/openapi.json", "/missing"]:
                    assert client.get(path).status_code == 401, path
                client.headers["Authorization"] = "Bearer synthetic-launch-token"
                response = client.get("/api/desktop/state")
                assert response.status_code == 200, response.text
                assert response.json()["version"] == "test-version"
                assert response.headers["Cache-Control"] == "no-store"
                for host in ["127.0.0.1:8765", "localhost", "attacker.example:19876", "demo.example-tailnet.ts.net:19876"]:
                    assert client.get("/api/status", headers={"Host": host}).status_code == 403
                for origin in ["null", "https://evil.example", "http://localhost:8765"]:
                    assert client.get("/api/status", headers={"Origin": origin}).status_code == 403
                assert client.get("/api/status", headers={"Origin": "http://localhost:19876"}).status_code == 200
        ''')

    def test_import_owned_child_duplicates_export_and_shutdown(self):
        self.run_engine('''
            import wave, time, hashlib, json
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_api import manager
            source = DATA / "synthetic.wav"
            with wave.open(str(source), "wb") as audio:
                audio.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                audio.writeframes(b"\\x00\\x00" * 16000)
            original = source.read_bytes()
            with TestClient(app, base_url="http://127.0.0.1:19876", headers={"Authorization":"Bearer synthetic-launch-token"}) as client:
                preview = client.post("/api/desktop/import/preview", json={"paths": [str(source), str(source)]})
                assert preview.status_code == 200, preview.text
                response = client.post("/api/desktop/import", json={"confirmation_id": preview.json()["confirmation_id"]})
                assert response.status_code == 200, response.text
                assert manager.process is not None
                for _ in range(100):
                    state = client.get("/api/desktop/state").json()
                    if state["job"]["state"] not in {"importing", "pausing"}: break
                    time.sleep(.05)
                assert state["import_report"]["imported"] == 1, state
                assert state["import_report"]["duplicate"] == 1, state
                assert source.read_bytes() == original
                row = client.get("/api/recordings").json()[0]
                media = client.get("/api/media/" + row["id"], headers={"Range":"bytes=0-9"})
                assert media.headers["content-type"].startswith("audio/"), media.headers
                assert media.status_code == 206 and len(media.content) == 10
                exported = client.get("/api/desktop/export").text
                assert str(DATA) not in exported and "synthetic-launch-token" not in exported
                assert json.loads(exported)["recordings"][0]["sha256"] == hashlib.sha256(original).hexdigest()
            assert manager.process is None
            assert manager.file_lock is None
        ''')

    def test_settings_redaction_permissions_and_destination_credential_reset(self):
        self.run_engine('''
            import json, stat
            from fastapi.testclient import TestClient
            from rag_worker.api import app
            from rag_worker.desktop_config import candidate_settings, config, save_settings, DesktopError
            secret = "synthetic-worker-private-credential"
            save_settings({"inference_mode":"local", "remote_url":"http://127.0.0.1:8876", "remote_token":secret, "remote_consent":False})
            assert stat.S_IMODE((DATA / "private-desktop-config.json").stat().st_mode) == 0o600
            assert candidate_settings({"inference_mode":"local"})["remote_token"] == secret
            assert candidate_settings({"remote_url":"http://127.0.0.1:8877"})["remote_token"] == ""
            assert candidate_settings({"remote_token":""})["remote_token"] == ""
            with TestClient(app, base_url="http://127.0.0.1:19876", headers={"Authorization":"Bearer synthetic-launch-token"}) as client:
                state = client.get("/api/desktop/state")
                assert state.json()["settings"]["remote_token_set"]
                assert secret not in state.text
                assert secret not in client.get("/api/desktop/export").text
                invalid = client.post("/api/desktop/settings", json={"inference_mode":"local", "remote_token":[secret]})
                assert invalid.status_code == 422 and secret not in invalid.text
                failure = client.post("/api/desktop/settings", json={"inference_mode":"remote", "remote_url":"http://127.0.0.1:8876", "remote_consent":False})
                assert failure.status_code == 409 and secret not in failure.text
                result = client.post("/api/desktop/test-connection", json={"inference_mode":"remote", "remote_url":"http://user:contact@example.invalid:8876", "remote_consent":True})
                assert not result.json()["ok"] and "user:private" not in result.text
            assert secret not in (DATA / "desktop-settings-history.json").read_text()
        ''')

    def test_worker_endpoint_normalisation_preserves_credentials_for_connection_testing(self):
        self.run_engine('''
            import httpx
            from unittest.mock import patch
            from rag_worker.desktop_config import candidate_settings, save_settings, DesktopError, public_settings, config, private_json, remote_url
            from rag_worker.desktop_api import test_connection, SettingsRequest
            from rag_worker.desktop_models import identity
            saved = {"inference_mode":"remote", "remote_url":"https://WORKER.example:443/", "remote_token":"synthetic-worker-token", "remote_consent":True}
            save_settings(saved)
            assert config()["remote_url"] == "https://worker.example"
            # Exercise an unnormalised file from the old application too.
            private_json(DATA / "private-desktop-config.json", saved)
            address = [(2, 1, 6, "", ("8.8.8.8", 443))]
            requests = []
            def worker(request):
                requests.append(request)
                assert str(request.url) == "https://worker.example/api/worker/identity"
                assert request.headers["Authorization"] == "Bearer synthetic-worker-token"
                return httpx.Response(200, json={"identity":identity(), "ready":{key: True for key in identity()["models"]}})
            real_client = httpx.Client
            def client(**kwargs):
                assert kwargs["follow_redirects"] is False and kwargs["trust_env"] is False
                return real_client(**kwargs, transport=httpx.MockTransport(worker))
            with patch("rag_worker.desktop_config.socket.getaddrinfo", return_value=address), patch("rag_worker.desktop_inference.httpx.Client", side_effect=client):
                for spelling in ["https://worker.example", "https://WORKER.example:443/"]:
                    candidate = candidate_settings({"remote_url":spelling})
                    assert candidate["remote_token"] == saved["remote_token"]
                    assert candidate["remote_url"] == "https://worker.example"
                    result = test_connection(SettingsRequest(inference_mode="remote", remote_url=spelling, remote_consent=True))
                    assert result["ok"], result
                changed = candidate_settings({"inference_mode":"local", "remote_url":"https://different.example"})
                assert changed["remote_token"] == "" and changed["remote_consent"] is False
                try:
                    candidate_settings({"remote_url":"https://different.example"})
                    raise AssertionError("Different endpoint inherited credentials or consent")
                except DesktopError: pass
            assert len(requests) == 2
            assert public_settings(saved)["remote_url"] == "https://worker.example"
            with patch("rag_worker.desktop_config.socket.getaddrinfo", return_value=address):
                for invalid in ["", "http://public.example", "https://user:contact@example.invalid", "https://worker.example/path", "https://worker.example?next=elsewhere"]:
                    try:
                        remote_url(invalid)
                        raise AssertionError("Unsafe worker address accepted")
                    except DesktopError: pass
        ''')

    def test_unicode_worker_destination_keeps_modern_idna_identity(self):
        self.run_engine('''
            import httpx
            from unittest.mock import patch
            from rag_worker.desktop_config import candidate_settings, private_json, DesktopError
            from rag_worker.desktop_inference import remote_client
            saved = {"inference_mode":"remote", "remote_url":"https://faß.example/", "remote_token":"synthetic-idna-token", "remote_consent":True}
            private_json(DATA / "private-desktop-config.json", saved)
            requests, lookups = [], []
            def dns(host, port, **kwargs):
                lookups.append(host)
                return [(2, 1, 6, "", ("8.8.8.8", port))]
            def worker(request):
                requests.append((str(request.url), request.headers.get("Authorization")))
                return httpx.Response(200, json={"ok":True})
            real_client = httpx.Client
            def client(**kwargs):
                assert kwargs["follow_redirects"] is False and kwargs["trust_env"] is False
                return real_client(**kwargs, transport=httpx.MockTransport(worker))
            with patch("rag_worker.desktop_config.socket.getaddrinfo", side_effect=dns), patch("rag_worker.desktop_inference.httpx.Client", side_effect=client):
                # Raw persisted Unicode must not send its bearer to the distinct ss hostname.
                with remote_client(saved) as outgoing:
                    outgoing.get("/api/worker/identity")
                assert requests == [("https://xn--fa-hia.example/api/worker/identity", "Bearer synthetic-idna-token")], requests
                assert lookups == ["xn--fa-hia.example"], lookups
                for equivalent in ["https://faß.example", "https://xn--fa-hia.example:443/"]:
                    value = candidate_settings({"remote_url":equivalent})
                    assert value["remote_url"] == "https://xn--fa-hia.example"
                    assert value["remote_token"] == saved["remote_token"] and value["remote_consent"] is True
                changed = candidate_settings({"inference_mode":"local", "remote_url":"https://fass.example"})
                assert changed["remote_token"] == "" and changed["remote_consent"] is False, changed
                try:
                    candidate_settings({"remote_url":"https://fass.example"})
                    raise AssertionError("Different hostname inherited consent and credential")
                except DesktopError: pass
                # Reverse comparison must withhold too, not just the Unicode-to-ASCII direction.
                private_json(DATA / "private-desktop-config.json", saved | {"remote_url":"https://fass.example"})
                changed = candidate_settings({"inference_mode":"local", "remote_url":"https://faß.example"})
                assert changed["remote_token"] == "" and changed["remote_consent"] is False
        ''')

    def test_safe_zip_rejects_traversal_links_case_aliases_and_bombs(self):
        self.run_engine('''
            import zipfile, stat
            from unittest.mock import patch
            from rag_worker.desktop_import import extract_standard_zip
            archive = DATA / "sources.zip"
            cases = [[("../outside.mp4", b"x")], [("/tmp/outside.mp4", b"x")], [("A.mp4", b"x"),("a.mp4",b"y")], [("x\\\\..\\\\outside.mp4", b"x")]]
            for members in cases:
                with zipfile.ZipFile(archive, "w") as z:
                    for name, data in members: z.writestr(name, data)
                try: extract_standard_zip(archive); raise AssertionError("Unsafe ZIP was accepted")
                except Exception as error: assert not isinstance(error, AssertionError)
                assert not (DATA / "imports").exists() or not list((DATA / "imports").iterdir())
            entry = zipfile.ZipInfo("link.mp4"); entry.create_system=3; entry.external_attr=(stat.S_IFLNK|0o777)<<16
            with zipfile.ZipFile(archive, "w") as z: z.writestr(entry, "../../outside")
            try: extract_standard_zip(archive); raise AssertionError("Link accepted")
            except Exception as error: assert not isinstance(error, AssertionError)
            with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as z: z.writestr("bomb.mp4", b"0"*1000000)
            with patch("rag_worker.desktop_import.MAX_MEMBER_BYTES", 100):
                try: extract_standard_zip(archive); raise AssertionError("Bomb accepted")
                except Exception as error: assert not isinstance(error, AssertionError)
            with zipfile.ZipFile(archive, "w") as z: z.writestr("folder/recording.mp4", b"synthetic")
            before = archive.read_bytes()
            paths = extract_standard_zip(archive)
            assert len(paths)==1 and paths[0].read_bytes()==b"synthetic"
            assert archive.read_bytes()==before
        ''')

    def test_model_lookup_uses_fixed_allowlist_and_offline_snapshots(self):
        self.run_engine('''
            from unittest.mock import patch
            from rag_worker.desktop_models import model_path, CATALOGUE
            row = CATALOGUE["generation"]
            folder = DATA / "snapshot"
            for name in row["files"]:
                path = folder / name; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(b"synthetic")
            with patch("huggingface_hub.snapshot_download", return_value=str(folder)) as download:
                assert model_path("generation") == str(folder)
                kwargs = download.call_args.kwargs
                assert kwargs["allow_patterns"] == row["files"]
                assert kwargs["revision"] == row["revision"] and kwargs["local_files_only"] is True
        ''')

    def test_download_pause_cleanup_failure_is_retryable_before_recovery(self):
        self.run_engine("""
            import json
            from unittest.mock import patch
            from rag_worker.desktop_jobs import JobManager, DesktopError
            manager = JobManager()
            (DATA / 'desktop-pause-request').mkdir()
            try:
                with patch('subprocess.Popen') as spawn:
                    try:
                        manager.start('download', 'embedding')
                    except (DesktopError, OSError):
                        pass
                    else:
                        raise AssertionError('download admitted')
                    spawn.assert_not_called()
                saved = json.loads((DATA / 'desktop-model-embedding.json').read_text())
                assert saved['status'] == 'error', saved
            finally:
                manager.close()
            next_manager = JobManager()
            try:
                next_manager.claim()
            finally:
                next_manager.close()
        """)

    def test_interrupted_job_and_download_recover_without_deleting_cache(self):
        self.run_engine('''
            from rag_worker.desktop_config import private_json
            from rag_worker.desktop_jobs import JobManager
            from rag_worker.desktop_models import model_state
            cached = DATA / "partial-model-cache"; cached.write_bytes(b"partial")
            private_json(DATA / "desktop-job.json", {"state":"processing","phase":"embeddings","completed":2,"queued":3})
            private_json(DATA / "desktop-model-generation.json", {"status":"downloading"})
            manager = JobManager(); manager.claim()
            assert manager.job()["state"] == "paused" and manager.job()["completed"] == 2
            assert model_state("generation")["status"] == "error"
            assert cached.read_bytes() == b"partial"
            manager.close()
        ''')

    def test_pause_at_recording_boundary_and_retry_incomplete_visual(self):
        self.run_engine('''
            import hashlib
            from unittest.mock import patch
            from rag_worker.desktop_jobs import run_processing
            for n in [1,2]:
                source=DATA / f"source-{n}.mp4"; source.write_bytes(f"synthetic-{n}".encode())
                with database() as db:
                    db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,has_audio,index_version,visual_complete) VALUES(?,?,?,?,?,?,?,?,?,?,?)", (str(n),"Synthetic",str(source),hashlib.sha256(source.read_bytes()).hexdigest(),1,1,"indexed","synthetic",0,3,0))
            states=[]; calls=[]
            def index(recording, transcript):
                calls.append(recording["id"])
                with database() as db: db.execute("UPDATE recordings SET visual_complete=1 WHERE id=?",(recording["id"],))
            with patch("rag_worker.ingestion.transcribe",return_value={"cues":[],"engine":"synthetic"}), patch("rag_worker.ingestion.index_recording",side_effect=index):
                run_processing(lambda: bool(calls), lambda **s: states.append(s))
            assert calls==["1"] and states[-1]["state"]=="paused" and states[-1]["completed"]==1
            calls.clear(); states.clear()
            with patch("rag_worker.ingestion.transcribe",return_value={"cues":[],"engine":"synthetic"}), patch("rag_worker.ingestion.index_recording",side_effect=index):
                run_processing(lambda:False, lambda **s:states.append(s))
            assert calls==["2"] and states[-1]["state"]=="idle"
        ''')

    def test_source_hash_change_rejected_before_cached_transcription(self):
        self.run_engine('''
            from unittest.mock import patch
            from rag_worker.desktop_jobs import run_processing
            source=DATA / "changed.wav"; source.write_bytes(b"changed")
            with database() as db:
                db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio) VALUES(?,?,?,?,?,?,?,?)",("source","Synthetic",str(source),"original-sha",1,0,"Synthetic",1))
            states=[]
            with patch("rag_worker.ingestion.transcribe") as transcribe:
                run_processing(lambda:False,lambda **s:states.append(s))
                transcribe.assert_not_called()
            assert states[-1]["state"]=="error"
            with database() as db: assert db.execute("SELECT status FROM recordings").fetchone()[0]=="error"
        ''')

    def test_subframe_container_tail_does_not_create_an_unextractable_window(self):
        self.run_engine('''
            from rag_worker.ingestion import visual_coverage
            speech=[{"start":0.,"end":16.24,"text":"Synthetic words"}]
            windows=visual_coverage(speech,16.299002)
            assert windows==speech, windows
            windows=visual_coverage(speech,17.24)
            assert len(windows)==2 and windows[-1]["start"]==16.24 and windows[-1]["end"]==17.24
            assert all(row["start"] < row["end"] for row in windows)
        ''')

    def test_worker_auth_identity_media_bounds_and_mocked_operations(self):
        self.run_engine('''
            import base64, io, wave
            import numpy as np
            from fastapi.testclient import TestClient
            from unittest.mock import patch
            from rag_worker.worker import create_app
            from rag_worker.desktop_models import identity
            client=TestClient(create_app("synthetic-worker-token"))
            assert client.get("/api/worker/identity").status_code==401
            client.headers["Authorization"]="Bearer synthetic-worker-token"
            with patch("rag_worker.worker.model_path",return_value="synthetic"):
                assert client.get("/api/worker/identity").json()["identity"]==identity()
            with patch("rag_worker.desktop_inference.local_encode",return_value=np.ones((1,768))) as encode:
                assert client.post("/api/worker/embed",json={"identity":{},"inputs":[{"text":"Synthetic"}]}).status_code==409
                encode.assert_not_called()
                result=client.post("/api/worker/embed",json={"identity":identity(),"inputs":[{"text":"Synthetic"}]})
                assert result.status_code==200 and len(result.json()["vectors"][0])==768
                result=client.post("/api/worker/embed",json={"identity":identity(),"inputs":[{"image":"not base64"}]})
                assert result.status_code==422
            audio=io.BytesIO()
            with wave.open(audio,"wb") as wav:
                wav.setparams((1,2,16000,0,"NONE","not compressed")); wav.writeframes(b"\\x00\\x00"*16000)
            with patch("rag_worker.desktop_inference.local_transcribe",return_value=[{"start":0.,"end":1.,"text":"Synthetic"}]):
                result=client.post("/api/worker/transcribe",json={"identity":identity(),"audio":base64.b64encode(audio.getvalue()).decode()})
                assert result.status_code==200 and result.json()["cues"][0]["end"]==1.
            with patch("rag_worker.desktop_inference.local_generate",return_value={"text":"Synthetic [1]","truncated":False}):
                result=client.post("/api/worker/generate",json={"identity":identity(),"prompt":[{"role":"user","content":"Synthetic"}]})
                assert result.status_code==200 and result.json()["text"]=="Synthetic [1]"
            secret="synthetic-credential-must-not-echo"
            invalid=client.post("/api/worker/embed",json={"identity":identity(),"inputs":secret})
            assert invalid.status_code==422 and secret not in invalid.text
        ''')

    def test_remote_consent_compatibility_no_redirects_and_no_fallback(self):
        self.run_engine('''
            import httpx
            from unittest.mock import patch
            from rag_worker.desktop_config import save_settings, DesktopError
            from rag_worker.desktop_inference import encode, test_connection
            value={"inference_mode":"remote","remote_url":"http://127.0.0.1:8876","remote_token":"synthetic-worker-token","remote_consent":True}
            save_settings(value)
            requests=[]
            def mismatch(request):
                requests.append(request)
                return httpx.Response(200,json={"identity":{},"ready":{}})
            real_client=httpx.Client
            def client(**kwargs):
                assert kwargs["follow_redirects"] is False and kwargs["trust_env"] is False
                return real_client(**kwargs,transport=httpx.MockTransport(mismatch))
            with patch("rag_worker.desktop_inference.httpx.Client",side_effect=client), patch("rag_worker.desktop_inference.local_encode") as local:
                result=test_connection(value)
                assert not result["ok"] and "incompatible" in result["detail"]
                try: encode(["Synthetic"]); raise AssertionError("Mismatch accepted")
                except DesktopError: pass
                local.assert_not_called()
            assert all(r.url.path=="/api/worker/identity" for r in requests)
            assert all(r.headers["Authorization"]=="Bearer synthetic-worker-token" for r in requests)
            save_settings(value | {"remote_consent":False})
            with patch("rag_worker.desktop_inference.httpx.Client") as client:
                try: encode(["Synthetic"]); raise AssertionError("No consent accepted")
                except DesktopError: pass
                client.assert_not_called()
        ''')


    def test_managed_settings_fail_closed_and_never_write_worker_credentials(self):
        self.run_engine('''
            import json, os
            from unittest.mock import patch
            from rag_worker.desktop_config import config, public_settings, save_settings, DesktopError
            os.environ["SESSION_SEARCH_SETTINGS_ORIGIN"]="http://127.0.0.1:19877"
            os.environ["SESSION_SEARCH_SETTINGS_TOKEN"]="synthetic-host-token"
            with patch("rag_worker.desktop_config.managed_settings", return_value={"inference_mode":"remote", "remote_url":"https://worker.example", "remote_consent":True,"remote_token":"synthetic-worker-secret"}):
                assert config()["remote_token"]=="synthetic-worker-secret"
                assert "synthetic-worker-secret" not in json.dumps(public_settings())
                try: save_settings(config()); raise AssertionError("Managed settings wrote credentials")
                except DesktopError: pass
            assert not (DATA / "private-desktop-config.json").exists()
            with patch("rag_worker.desktop_config.managed_settings", side_effect=DesktopError("Settings unavailable")):
                try: config(); raise AssertionError("Broker failure silently fell back")
                except DesktopError: pass
        ''')


    def test_managed_inference_pins_one_destination_and_clears_busy_markers(self):
        self.run_engine('''
            import json, os
            from unittest.mock import patch
            from rag_worker.desktop_config import config, inference_activity
            os.environ["SESSION_SEARCH_SETTINGS_ORIGIN"]="http://127.0.0.1:19877"
            first={"inference_mode":"remote","remote_url":"https://first.example","remote_consent":True,"remote_token":"synthetic-first"}
            second=first | {"remote_url":"https://second.example","remote_token":"synthetic-second"}
            marker=DATA / "desktop-inference-active.json"
            with patch("rag_worker.desktop_config.managed_settings", return_value=first) as broker:
                with inference_activity():
                    assert json.loads(marker.read_text())["count"]==1
                    broker.return_value=second
                    assert config()["remote_url"]==first["remote_url"], "Destination changed mid-operation"
                    with inference_activity():
                        assert json.loads(marker.read_text())["count"]==2
                        assert config()["remote_token"]==first["remote_token"]
                    assert json.loads(marker.read_text())["count"]==1
                assert json.loads(marker.read_text())["count"]==0
                assert config()["remote_url"]==second["remote_url"]
                try:
                    with inference_activity(): raise RuntimeError("synthetic failure")
                except RuntimeError: pass
                assert json.loads(marker.read_text())["count"]==0
        ''')


class DesktopClaimRecoveryTests(unittest.TestCase):
    run_engine = DesktopEngineTests.run_engine

    def test_failed_recovery_releases_the_lease_for_another_controller(self):
        self.run_engine("""
            from unittest.mock import patch
            from rag_worker.desktop_jobs import JobManager

            failing = JobManager()
            waiter = JobManager()
            try:
                patch_name = 'rag_worker.desktop_import.cleanup_extractions'
                with patch(patch_name, side_effect=OSError('injected recovery failure')):
                    try:
                        failing.claim()
                    except OSError as error:
                        assert str(error) == 'injected recovery failure'
                    else:
                        raise AssertionError('startup recovery did not reach the test failure')

                waiter.claim()
                assert failing.file_lock is None
                assert waiter.file_lock is not None
                assert waiter.job()['state'] == 'idle'
                waiter.close()
                with patch.object(failing, 'recover', wraps=failing.recover) as retry:
                    failing.claim()
                    failing.claim()
                    retry.assert_called_once_with()
                assert failing.file_lock is not None
            finally:
                waiter.close()
                failing.close()
        """)


if __name__ == "__main__":
    unittest.main()

"""Selected authority seams; app imports occur only inside isolated children."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[1]
OWNED = ROOT / '.build/selected-task-foundation-repairs'
PRELUDE = '''
import queue, sysconfig, pathlib, hashlib, json, threading
assert pathlib.Path(queue.__file__).resolve() == pathlib.Path(sysconfig.get_path('stdlib')).resolve() / 'queue.py'
from unittest.mock import patch, MagicMock
from rag_worker import storage as s, desktop_jobs as j, desktop_task_plans as t, embeddings, embedding_space as e
from rag_worker.desktop_config import DesktopError
from PIL import Image
import numpy as np
s.initialise()
for ident in ['A','B','C']:
    p=s.DATA/(ident+'.png'); Image.new('RGB',(8,8)).save(p)
    with s.database() as db:
        db.execute('INSERT INTO recordings(id,title,path,sha256,has_video,has_audio,source_name,media_kind,width,height) VALUES(?,?,?,?,0,0,?,?,8,8)',(ident,ident,str(p),hashlib.sha256(p.read_bytes()).hexdigest(),ident,'image'))
def run(op, cancel=lambda:False):
    with patch.object(embeddings,'encode',return_value=np.ones((1,768),dtype=np.float32)/np.sqrt(768)):
        j.run_processing(cancel,lambda **kw:None,op)
def ids(op): return t.status(op)['outcome']['completedIds']
'''


class SelectedFoundationTests(unittest.TestCase):
    def isolated(self, body):
        OWNED.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='case-', dir=OWNED) as directory:
            env=os.environ.copy()
            env.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=directory,
                       HOME=directory, TMPDIR=directory, PYTHONPYCACHEPREFIX=directory,
                       PYTHONDONTWRITEBYTECODE='1', PYTHONPATH=str(ROOT / 'tests') + os.pathsep + str(ROOT),
                       SESSION_SEARCH_TOKEN='synthetic-selected-foundation', SESSION_SEARCH_PORT='19876',
                       SESSION_SEARCH_VERSION='foundation-test')
            result=subprocess.run([sys.executable,'-B','-c',PRELUDE+textwrap.dedent(body)],cwd=ROOT,env=env,text=True,capture_output=True,timeout=50)
            self.assertEqual(result.returncode,0,result.stdout+result.stderr)

    def test_reviewed_status_refuses_source_drift_before_preparation(self):
        self.isolated('''
        import os, inspect
        if os.environ.get('MEDIAWELL_PREP_STATUS_MUTATION') == '1':
            code=inspect.getsource(t.status).replace("if current_runtime and row['state'] == 'reviewed':", "if False and row['state'] == 'reviewed':")
            exec(code, t.__dict__)
        op=t.plan(['A'])['operationId']; before=t.load(op)
        (s.DATA/'A.png').write_bytes(b'changed synthetic source')
        manager=j.JobManager()
        with patch.object(manager,'start') as start:
            try: t.action(manager,op,'status'); raise AssertionError('stale reviewed task accepted')
            except DesktopError: pass
            start.assert_not_called()
        assert t.load(op)==before
        manager.close()
        ''')

    def test_runtime_restart_revokes_authority_but_keeps_recovery_identity(self):
        self.isolated('''
        import os
        op=t.plan(['B','A'])['operationId']
        before=t.load(op)
        with patch.dict(os.environ, SESSION_SEARCH_TOKEN='synthetic-next-runtime'):
            manager=j.JobManager()
            with patch.object(manager,'start') as start:
                for action in ['start','resume']:
                    try: t.action(manager,op,action); raise AssertionError('old runtime admitted')
                    except DesktopError: pass
                start.assert_not_called()
            recovery=t.action(manager,op,'status')
            assert recovery['operationId']==op and recovery['catalogueIds']==['B','A']
            assert recovery['state']=='paused'
            assert t.load(op)==before, 'recovery must not rewrite durable result identity'
            fresh=t.plan(['B','A'])
            assert fresh['state']=='reviewed' and fresh['operationId']!=op
            manager.close()
        run(op)
        completed=t.load(op)
        with patch.dict(os.environ, SESSION_SEARCH_TOKEN='synthetic-third-runtime'):
            recovered=t.status(op)
            assert recovered['state']=='complete' and recovered['outcome']['completedIds']==['B','A']
            assert t.load(op)==completed
        ''')

    def test_queued_close_is_terminal_and_stop_failure_retains_lease(self):
        self.isolated('''
        manager=j.JobManager(); op=t.plan(['A'])['operationId']; errors=[]; entered=threading.Event()
        def queued():
            entered.set()
            try: t.action(manager,op,'start')
            except DesktopError: errors.append('closed')
        with patch.object(j.subprocess,'Popen') as spawn:
            with manager.lock:
                th=threading.Thread(target=queued); th.start(); assert entered.wait(2); manager.close()
            th.join(3); assert not th.is_alive(); assert errors==['closed']; spawn.assert_not_called()
            for fn in [manager.claim, lambda:manager.start('import',[]),lambda:t.action(manager,op,'resume')]:
                try: fn(); raise AssertionError('closed admission')
                except DesktopError: pass
            manager.close(); assert manager.file_lock is None
        manager=j.JobManager(); manager.claim()
        with patch.object(manager,'stop',side_effect=DesktopError('still stopping')):
            try: manager.close()
            except DesktopError: pass
        assert manager.closed and manager.file_lock is not None
        try: manager.claim(); raise AssertionError('lease admission after failed close')
        except DesktopError: pass
        manager.close(); assert manager.file_lock is None
        ''')

    def test_output_publication_gap_and_already_indexed_mapping(self):
        self.isolated('''
        op=t.plan(['B','A'])['operationId']
        class Death(BaseException): pass
        original=t.reconcile
        def publication_death(*args,**kwargs):
            if kwargs.get('publish_state') is not None: raise Death()
            return original(*args,**kwargs)
        with patch.object(t,'reconcile',side_effect=publication_death):
            try: run(op)
            except Death: pass
        with s.database() as db: assert db.execute("SELECT status FROM recordings WHERE id='A'").fetchone()[0]=='indexed'
        run(op); assert ids(op)==['B','A']; assert t.status(op)['state']=='complete'
        op2=t.plan(['A'])['operationId']; run(op2); assert ids(op2)==['A']
        with s.database() as db:
            assert db.execute("SELECT status FROM recordings WHERE id='C'").fetchone()[0]=='pending'
            assert not db.execute("SELECT 1 FROM passages WHERE recording_id='C'").fetchone()
        ''')

    def test_pause_resume_prior_failure_and_stale_receipt(self):
        self.isolated('''
        op=t.plan(['A','B'])['operationId']; calls=[0]
        def cancel():
            calls[0]+=1
            return calls[0]>1
        run(op,cancel); assert t.status(op)['state']=='paused'
        t.transition(op,'failed',completedIds=['C'],failedIds=['A','C'])
        run(op); assert ids(op)==['A','B']; assert t.status(op)['outcome']['failedIds']==[]
        with s.database() as db: db.execute("UPDATE recordings SET index_version=0 WHERE id='A'")
        manager=j.JobManager()
        try:
            status=t.action(manager,op,'status'); assert status['state']=='failed'; assert status['outcome']['completedIds']==['B']
        finally: manager.close()
        ''')

    def test_source_model_route_readiness_and_worker_refusals(self):
        self.isolated('''
        from rag_worker.desktop_models import CATALOGUE
        op=t.plan(['A'])['operationId']; manager=j.JobManager()
        def refuses():
            try: t.action(manager,op,'start'); raise AssertionError('accepted drift')
            except DesktopError: pass
        try:
            with patch.object(j.subprocess,'Popen') as spawn:
                with patch.dict(CATALOGUE['embedding'],revision='changed'): refuses()
                with patch.object(t,'config',return_value={'inference':{}}), patch('rag_worker.inference_routes.route_for',return_value={'provider':'worker','consent':True,'url':'http://changed','token':'changed'}): refuses()
                with patch.object(j,'require_models',side_effect=DesktopError('missing')): refuses()
                assert t.status(op)['attempts']==0; spawn.assert_not_called()
            with patch.dict(CATALOGUE['embedding'],revision='changed'):
                try: run(op); raise AssertionError('worker drift')
                except DesktopError: pass
            (s.DATA/'A.png').write_bytes(b'changed')
            refuses()
            try: run(op); raise AssertionError('worker source drift')
            except DesktopError: pass
        finally: manager.close()
        ''')

    def test_concurrent_start_lost_reply_and_lost_spawn(self):
        self.isolated('''
        op=t.plan(['A'])['operationId']; manager=j.JobManager(); fake=MagicMock(); fake.poll.return_value=None
        errors=[]
        def start():
            try: t.action(manager,op,'start')
            except Exception as exc: errors.append(exc)
        try:
            with patch.object(j,'require_models'),patch('rag_worker.desktop_inference.test_connection',return_value={'ok':True}),patch.object(j.subprocess,'Popen',return_value=fake) as spawn:
                threads=[threading.Thread(target=start) for _ in range(2)]
                for th in threads: th.start()
                for th in threads: th.join(5); assert not th.is_alive()
                assert not errors; assert spawn.call_count==1; assert t.status(op)['attempts']==1
                manager.process=None
                assert t.action(manager,op,'start')['state']=='paused'
                t.action(manager,op,'start'); assert spawn.call_count==1
            with patch.object(j,'require_models'),patch('rag_worker.desktop_inference.test_connection',return_value={'ok':True}),patch.object(j.subprocess,'Popen',side_effect=OSError('lost spawn')):
                try: t.action(manager,op,'resume')
                except DesktopError: pass
            assert t.status(op)['attempts']==2
            assert t.action(manager,op,'status')['state']=='paused'
        finally: manager.process=None; manager.close()
        ''')

    def test_failed_admission_pauses_before_status_and_resume_launches_once(self):
        for fault in ('marker', 'pause', 'spawn'):
            with self.subTest(fault=fault):
                self.isolated(f'fault = {fault!r}\n' + textwrap.dedent("""
                    import os
                    from contextlib import ExitStack
                    # Give the real worker indexed input so it needs no model or network.
                    run(t.plan(['A'])['operationId'])
                    op = t.plan(['A'])['operationId']
                    manager = j.JobManager()
                    marker = s.DATA / j.JOB
                    previous = {'state': 'idle', 'import_report': {'added': 3}}
                    j.private_json(marker, previous)
                    pause = s.DATA / 'desktop-pause-request'
                    replace = os.replace
                    def publish(source, target):
                        if target == marker:
                            raise OSError('cannot publish marker')
                        return replace(source, target)
                    try:
                        with ExitStack() as stack:
                            stack.enter_context(patch.object(j, 'require_models'))
                            stack.enter_context(patch('rag_worker.desktop_inference.test_connection', return_value={'ok': True}))
                            spawn = stack.enter_context(patch.object(j.subprocess, 'Popen', wraps=j.subprocess.Popen))
                            with ExitStack() as failures:
                                if fault == 'marker':
                                    failures.enter_context(patch.object(os, 'replace', side_effect=publish))
                                elif fault == 'pause':
                                    pause.mkdir()
                                else:
                                    spawn.side_effect = OSError('cannot spawn')
                                try:
                                    t.action(manager, op, 'start')
                                except (DesktopError, OSError) as exc:
                                    error = exc
                                else:
                                    raise AssertionError('failed admission accepted')

                            row = t.load(op)
                            saved = json.loads(marker.read_text())
                            assert (row['state'], row['attempts']) == ('paused', 1), (row['state'], row['attempts'], saved)
                            assert isinstance(error, DesktopError), error
                            if fault == 'marker':
                                assert saved == previous
                            else:
                                assert saved['state'] == 'error' and saved['import_report'] == previous['import_report']
                            assert manager.process is None and spawn.call_count == int(fault == 'spawn')
                            if fault == 'pause':
                                pause.rmdir()
                            spawn.side_effect = None
                            spawn.reset_mock()
                            assert t.action(manager, op, 'start')['state'] == 'paused'
                            spawn.assert_not_called()
                            t.action(manager, op, 'resume')
                            t.action(manager, op, 'start')
                            if manager.process is not None:
                                manager.process.wait(timeout=15)
                            manager.reap()
                            assert t.load(op)['state'] == 'complete', t.load(op)['state']
                            assert t.action(manager, op, 'start')['attempts'] == 2
                            spawn.assert_called_once()
                            assert 'rag_worker.desktop_supervisor' in spawn.call_args.args[0]
                    finally:
                        manager.close()
                """))

    def test_failed_spawn_does_not_reconcile_a_replacement_attempt(self):
        self.isolated("""
        op = t.plan(['A'])['operationId']
        manager = j.JobManager()
        replacement = {'state': 'processing', 'task_operation_id': op, 'task_attempt': 2}
        def supersede(*args, **kwargs):
            with s.database() as db:
                db.execute('UPDATE selected_task_operations SET attempts=2 WHERE operation_id=?', (op,))
            j.private_json(s.DATA / j.JOB, replacement)
            raise OSError('lost spawn')
        try:
            with (patch.object(j, 'require_models'),
                  patch('rag_worker.desktop_inference.test_connection', return_value={'ok': True}),
                  patch.object(j.subprocess, 'Popen', side_effect=supersede)):
                try:
                    t.action(manager, op, 'start')
                except DesktopError:
                    pass
            assert t.load(op)['state'] == 'running' and t.load(op)['attempts'] == 2
            assert json.loads((s.DATA / j.JOB).read_text()) == replacement
        finally:
            manager.close()
        """)

    def test_damaged_receipt_still_stops_real_owner_without_rewriting_it(self):
        self.isolated("""
        import sys
        manager = j.JobManager()
        op = t.plan(['A'])['operationId']
        popen = j.subprocess.Popen
        def hold_worker(command, **kwargs):
            # Keep the real supervisor and lease. Only replace its workload.
            worker = command.index('--') + 1
            return popen(command[:worker] + [sys.executable, '-c', 'import time; time.sleep(60)'], **kwargs)
        try:
            with (patch.object(j, 'require_models'),
                  patch('rag_worker.desktop_inference.test_connection', return_value={'ok': True}),
                  patch.object(j.subprocess, 'Popen', side_effect=hold_worker)):
                t.action(manager, op, 'start')
            owner = manager.process
            assert owner.poll() is None
            with s.database() as db:
                db.execute("UPDATE selected_task_operations SET outcome='{' WHERE operation_id=?", (op,))
            before = t.load(op)
            try:
                t.action(manager, op, 'cancel')
            except DesktopError:
                pass
            else:
                raise AssertionError('damaged receipt accepted')
            assert owner.poll() is not None and manager.process is None
            assert t.load(op) == before, t.load(op)['state']
        finally:
            manager.close()
        """)

    def test_reap_and_restart_pause_only_the_interrupted_attempt(self):
        self.isolated("""
        op = t.plan(['A'])['operationId']
        manager = j.JobManager()
        exited = MagicMock()
        exited.poll.return_value = 1
        try:
            with (patch.object(j, 'require_models'),
                  patch('rag_worker.desktop_inference.test_connection', return_value={'ok': True}),
                  patch.object(j.subprocess, 'Popen', return_value=exited)):
                t.action(manager, op, 'start')
                manager.reap()
                assert t.load(op)['state'] == 'paused'
                t.action(manager, op, 'resume')
            with s.database() as db:
                db.execute("UPDATE selected_task_operations SET attempts=3 WHERE operation_id=?", (op,))
            replacement = {'state': 'processing', 'task_operation_id': op, 'task_attempt': 3}
            j.private_json(s.DATA / j.JOB, replacement)
            manager.reap()
            assert t.load(op)['state'] == 'running'
            assert json.loads((s.DATA / j.JOB).read_text()) == replacement
            manager.close()
            manager = j.JobManager()
            manager.claim()
            assert t.load(op)['state'] == 'paused'
        finally:
            manager.close()
        """)

    def test_fresh_manager_reaps_using_the_saved_attempt(self):
        self.isolated("""
        op = t.plan(['A'])['operationId']
        with s.database() as db:
            db.execute("UPDATE selected_task_operations SET state='running', attempts=1 WHERE operation_id=?", (op,))
        marker = s.DATA / j.JOB
        j.private_json(marker, {'state': 'processing', 'task_operation_id': op, 'task_attempt': 1})
        manager = j.JobManager()
        try:
            manager.reap()
            assert t.load(op)['state'] == 'running'
            manager.process = MagicMock(stdin=None)
            manager.process.poll.return_value = 1
            manager.operation = 'process'
            manager.reap()
            assert manager.process is None
            assert t.load(op)['state'] == 'paused'
            assert json.loads(marker.read_text())['state'] == 'paused'
        finally:
            manager.close()
        """)

    def test_failed_receipt_repair_keeps_launch_error_and_repairs_marker(self):
        self.isolated("""
        import sqlite3
        op = t.plan(['A'])['operationId']
        with s.database() as db:
            db.execute('''CREATE TRIGGER refuse_pause BEFORE UPDATE ON selected_task_operations
                          WHEN NEW.state='paused' BEGIN SELECT RAISE(ABORT, 'pause failed'); END''')
        manager = j.JobManager()
        try:
            with (patch.object(j, 'require_models'),
                  patch('rag_worker.desktop_inference.test_connection', return_value={'ok': True}),
                  patch.object(j.subprocess, 'Popen', side_effect=OSError('lost spawn'))):
                try:
                    t.action(manager, op, 'start')
                except DesktopError as exc:
                    assert str(exc).startswith('Worker could not start')
                    assert isinstance(exc.__cause__, sqlite3.IntegrityError)
                else:
                    raise AssertionError('failed launch accepted')
            marker = json.loads((s.DATA / j.JOB).read_text())
            assert marker['state'] == 'error' and marker['error'].startswith('Worker could not start')
            assert manager.process is None
        finally:
            manager.close()
        """)

    def test_failed_worker_start_can_be_resumed_at_once(self):
        self.isolated('''
        op=t.plan(['A'])['operationId']; manager=j.JobManager(); fake=MagicMock(); fake.poll.return_value=None
        model=s.DATA/'desktop-model-embedding.json'
        try:
            with patch.object(j,'require_models'),patch('rag_worker.desktop_inference.test_connection',return_value={'ok':True}):
                with patch.object(j.subprocess,'Popen',side_effect=OSError('lost spawn')):
                    for start in [lambda: t.action(manager,op,'start'), lambda: manager.start('download','embedding')]:
                        try: start(); raise AssertionError('failed start accepted')
                        except DesktopError: pass
                assert t.load(op)['state']=='paused', t.load(op)
                assert json.loads(model.read_text())=={'status':'error','error':'Worker could not start. Restart the app and retry.'}
                with patch.object(j.subprocess,'Popen',return_value=fake) as spawn:
                    assert t.action(manager,op,'resume')['state']=='running'
                    assert spawn.call_count==1
                    manager.process=None
                    manager.start('download','embedding')
                    assert json.loads(model.read_text())['status']=='downloading'
        finally: manager.process=None; manager.close()
        ''')

    def test_real_worker_selected_pause_resume(self):
        self.isolated('from rag_worker.storage import DATA, database\nimport os,time\nhook=DATA/\'hooks\';hook.mkdir()\n(hook/\'sitecustomize.py\').write_text(\'\'\'import os,queue,pathlib,sysconfig\nassert os.environ["SESSION_SEARCH_DESKTOP"]=="1" and pathlib.Path(os.environ["SESSION_SEARCH_DATA"]).is_absolute()\nassert pathlib.Path(queue.__file__).resolve()==pathlib.Path(sysconfig.get_path("stdlib")).resolve()/"queue.py"\nimport numpy as np,time\nfrom rag_worker import ingestion\nfrom rag_worker import desktop_inference\nfrom rag_worker.storage import DATA\n\ndef embed(*a,**kw):\n time.sleep(.4)\n return np.ones(768,dtype=np.float32)/np.sqrt(768)\nfrom rag_worker import embeddings\nembeddings.encode=lambda items: np.stack([embed() for item in items])\n\'\'\')\nos.environ[\'PYTHONPATH\']=str(hook)+os.pathsep+os.environ[\'PYTHONPATH\']\nmanager=j.JobManager()\nop=t.plan([\'A\',\'B\'])[\'operationId\']\ndef settle():\n deadline=time.monotonic()+15\n while manager.busy() and time.monotonic()<deadline:time.sleep(.03)\n assert not manager.busy(),\'worker timeout\'\ntry:\n with patch.object(j,\'require_models\'),patch(\'rag_worker.desktop_inference.test_connection\',return_value={\'ok\':True}),patch(\'rag_worker.embedding_space.require_compatible\'):\n  t.action(manager,op,\'start\');assert manager.job()[\'task_operation_id\']==op\n  t.action(manager,op,\'start\');assert t.status(op)[\'attempts\']==1\n  t.action(manager,op,\'pause\');settle()\n  assert t.status(op)[\'catalogueIds\']==[\'A\',\'B\']\n  t.action(manager,op,\'resume\');settle()\n  assert t.status(op)[\'state\']==\'complete\'\n with database() as db:\n  rows={r[\'id\']:r[\'status\'] for r in db.execute(\'SELECT id,status FROM recordings\')}\n  assert rows[\'C\']==\'pending\',rows\n  assert db.execute("SELECT count(*) FROM passages WHERE recording_id=\'C\'").fetchone()[0]==0\nfinally:manager.close()\n')

    def test_superseding_epoch_and_readiness_frontier(self):
        self.isolated('''
        from rag_worker.desktop_models import CATALOGUE
        op=t.plan(['A'])['operationId']; manager=j.JobManager()
        def drift(*args,**kwargs):
            CATALOGUE['embedding']['revision']='changed-after-readiness'
            return {'ok':True}
        try:
            with patch.object(j,'require_models'),patch('rag_worker.desktop_inference.test_connection',side_effect=drift),patch.object(j.subprocess,'Popen') as spawn:
                try: t.action(manager,op,'start'); raise AssertionError('readiness drift accepted')
                except DesktopError: pass
                spawn.assert_not_called(); assert t.load(op)['attempts']==0
        finally: manager.close()
        ''')
        self.isolated('''
        op=t.plan(['A'])['operationId']; run(op); assert ids(op)==['A']
        e.request_reindex()
        try: t.status(op); raise AssertionError('superseded index accepted')
        except DesktopError: pass
        ''')

    def test_close_during_readiness_and_cancel_retry_bound(self):
        self.isolated('''
        op=t.plan(['A'])['operationId']; manager=j.JobManager()
        def close_at_frontier(*args,**kwargs):
            manager.close()
            return {'ok':True}
        with patch.object(j,'require_models'),patch('rag_worker.desktop_inference.test_connection',side_effect=close_at_frontier),patch.object(j.subprocess,'Popen') as spawn:
            try: t.action(manager,op,'start'); raise AssertionError('admitted after close')
            except DesktopError: pass
            assert manager.file_lock is None; spawn.assert_not_called(); assert t.load(op)['attempts']==0
        manager.close()
        manager=j.JobManager()
        try:
            with s.database() as db: db.execute('UPDATE selected_task_operations SET attempts=3 WHERE operation_id=?',(op,))
            try: t.action(manager,op,'resume'); raise AssertionError('fourth admission')
            except DesktopError: pass
            t.action(manager,op,'cancel')
            with patch.object(j.subprocess,'Popen') as spawn:
                assert t.action(manager,op,'resume')['state']=='cancelled'; spawn.assert_not_called()
        finally: manager.close()
        ''')

    def test_epoch_change_after_validation_refuses_terminal_proof(self):
        self.isolated("""
        op=t.plan(['A'])['operationId'];run(op);old=t.validate
        def move_epoch(ident):
            snapshot=old(ident)
            e.request_reindex()
            with patch.object(t,'validate',old):
                newer=t.plan(['A'])['operationId'];run(newer)
            return snapshot
        with patch.object(t,'validate',side_effect=move_epoch):
            try: t.status(op);raise AssertionError('stale complete accepted')
            except DesktopError: pass
        try: t.status(op);raise AssertionError('stale terminal accepted')
        except DesktopError: pass
        """)

    def test_reindex_cannot_enter_between_proof_and_receipt(self):
        self.isolated("""
        from contextlib import contextmanager
        op=t.plan(['A'])['operationId'];run(op)
        original=t.database;entered=threading.Event();done=threading.Event();errors=[];threads=[]
        def writer():
            entered.set()
            try: e.request_reindex()
            except Exception as exc: errors.append(exc)
            finally: done.set()
        class Connection:
            def __init__(self,db): self.db=db
            def execute(self,sql,*args):
                if sql.startswith('UPDATE selected_task_operations') and not threads:
                    th=threading.Thread(target=writer);threads.append(th);th.start()
                    assert entered.wait(2)
                    assert not done.wait(.2),'reindex committed before receipt publication'
                return self.db.execute(sql,*args)
        @contextmanager
        def interleave():
            with original() as db: yield Connection(db)
        try:
            with patch.object(t,'database',interleave):
                result=t.status(op)
            assert result['outcome']['completedIds']==['A']
        finally:
            for th in threads: th.join(5);assert not th.is_alive()
        assert done.is_set() and not errors
        try: t.status(op);raise AssertionError('post-commit epoch accepted')
        except DesktopError: pass
        """)

    def test_terminal_publication_preserves_newer_receipt(self):
        self.isolated("""
        op=t.plan(['A'])['operationId'];run(op);old=t.validate
        def admission(ident):
            snapshot=old(ident)
            with s.database() as db:
                db.execute("UPDATE selected_task_operations SET state='running',attempts=attempts+1,outcome=? WHERE operation_id=?",(json.dumps({'newer':True}),ident))
            return snapshot
        with patch.object(t,'validate',side_effect=admission): result=t.status(op)
        assert result['state']=='running' and result['attempts']==1
        assert result['outcome']=={'newer':True}
        """)

    def test_worker_final_proof_refuses_epoch_change(self):
        self.isolated("""
        op=t.plan(['A'])['operationId'];original=t.reconcile;old=t.validate;calls=[0]
        def move_epoch(ident):
            snapshot=old(ident);e.request_reindex()
            with patch.object(t,'validate',old),patch.object(t,'reconcile',original):
                newer=t.plan(['A'])['operationId'];run(newer)
            return snapshot
        def interleave(*args,**kwargs):
            calls[0]+=1
            if calls[0]==3:
                with patch.object(t,'validate',side_effect=move_epoch): return original(*args,**kwargs)
            return original(*args,**kwargs)
        with patch.object(t,'reconcile',side_effect=interleave):
            try: run(op);raise AssertionError('worker published superseding output')
            except DesktopError: pass
        assert t.load(op)['state']!='complete'
        """)

    def test_worker_final_publication_preserves_cancel_and_new_attempt(self):
        self.isolated("""
        for newer_state,newer_attempt in [('cancelled',0),('running',1),('running',0)]:
            op=t.plan(['A'])['operationId'];original=t.reconcile;old=t.validate
            def admission(ident):
                snapshot=old(ident)
                with s.database() as db:
                    db.execute('UPDATE selected_task_operations SET state=?,attempts=?,outcome=? WHERE operation_id=?',
                               (newer_state,newer_attempt,json.dumps({'newer':True}),ident))
                return snapshot
            def interleave(*args,**kwargs):
                if kwargs.get('publish_state')=='finished':
                    with patch.object(t,'validate',side_effect=admission): return original(*args,**kwargs)
                return original(*args,**kwargs)
            with patch.object(t,'reconcile',side_effect=interleave): run(op)
            row=t.load(op)
            assert row['state']==newer_state and row['attempts']==newer_attempt
            assert json.loads(row['outcome'])=={'newer':True}
        """)

    def test_worker_final_reindex_waits_for_receipt_commit(self):
        self.isolated("""
        from contextlib import contextmanager
        op=t.plan(['A'])['operationId'];run(op)
        original=t.database;entered=threading.Event();done=threading.Event();errors=[];threads=[]
        def writer():
            entered.set()
            try: e.request_reindex()
            except Exception as exc: errors.append(exc)
            finally: done.set()
        class Connection:
            def __init__(self,db): self.db=db
            def execute(self,sql,*args):
                if sql.startswith('UPDATE selected_task_operations') and args[0][0]=='complete' and not threads:
                    th=threading.Thread(target=writer);threads.append(th);th.start()
                    assert entered.wait(2)
                    assert not done.wait(.2),'reindex committed before receipt publication'
                return self.db.execute(sql,*args)
        @contextmanager
        def interleave():
            with original() as db: yield Connection(db)
        try:
            with patch.object(t,'database',interleave):
                run(op);result={'outcome':json.loads(t.load(op)['outcome'])}
            assert result['outcome']['completedIds']==['A']
        finally:
            for th in threads: th.join(5);assert not th.is_alive()
        assert done.is_set() and not errors
        try: t.status(op);raise AssertionError('post-commit epoch accepted')
        except DesktopError: pass
        """)


    def test_resource_remote_consent_and_protocol_refusals(self):
        self.isolated('''
        import httpx, copy
        from rag_worker import desktop_inference as inference
        value={'inference_mode':'remote','remote_url':'http://127.0.0.1:8876','remote_token':'synthetic-resource-token','remote_consent':True}
        manager=j.JobManager()
        try:
            with patch.object(t,'config',return_value=value):
                op=t.plan(['A'])['operationId']
                assert t.status(op)['destinations']['embedding']['provider']=='worker'
                before=t.load(op)
                value['remote_consent']=False
                with patch.object(manager,'start') as start, patch.object(inference.httpx,'Client') as network:
                    for work in [lambda:t.plan(['A']),lambda:t.action(manager,op,'start')]:
                        try:work();raise AssertionError('unconsented selected task admitted')
                        except DesktopError:pass
                    start.assert_not_called();network.assert_not_called()
                assert t.load(op)==before and value['remote_token']=='synthetic-resource-token'
                value['remote_consent']=True
                requests=[];real_client=httpx.Client;incompatible=False
                def fake(request):
                    requests.append(request)
                    return httpx.Response(200,json={'identity':{} if incompatible else inference.identity(),'ready':{'embedding':False}})
                def client(**kw):
                    assert kw['trust_env'] is False and kw['follow_redirects'] is False
                    return real_client(**kw,transport=httpx.MockTransport(fake))
                with patch.object(inference.httpx,'Client',side_effect=client),patch.object(inference,'local_encode') as local:
                    result=inference.test_connection(value,roles=['embedding'])
                    assert not result['ok'] and 'missing' in result['detail']
                    incompatible=True
                    result=inference.test_connection(value,roles=['embedding'])
                    assert not result['ok'] and 'incompatible' in result['detail']
                    local.assert_not_called()
                assert len(requests)==2 and all(request.url.path=='/api/worker/identity' for request in requests)
                assert t.load(op)==before
        finally:manager.close()
        ''')

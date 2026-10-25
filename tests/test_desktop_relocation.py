"""Relocating a copied catalogue into MediaWell support, judged by the engine's own checks.

Synthetic sources and authored provider judgements only. The copy is made with new
inodes, as the support migration makes it; the original data folder is not changed."""
import unittest
from tests import test_grounded_research


class DesktopRelocationTests(unittest.TestCase):
    run_engine = test_grounded_research.GroundedResearchTests.run_engine

    def test_relocated_copy_keeps_research_current_and_original_unchanged(self):
        self.run_engine(test_grounded_research.GroundedResearchTests.FIXTURE + '''
import os, shutil, subprocess, sys, tempfile
from rag_worker.research_storage import load_result
from rag_worker.research_evidence import snapshot_current
from rag_worker.desktop_relocation import relocate, Refused
import atexit
# Beside the data folder (a copy may not sit inside its original), removed on any outcome.
scratch = Path(tempfile.mkdtemp(prefix='relocation-', dir=DATA.parent)).resolve()
atexit.register(shutil.rmtree, scratch, True)
external = scratch / 'external'; external.mkdir()
outside = external / 'talk.wav'; outside.write_bytes(b'synthetic external original')
still = source('still', kind='image')
with database() as db:
    digest = hashlib.sha256(outside.read_bytes()).hexdigest()
    db.execute("INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,media_kind,has_audio,index_version,visual_complete) VALUES('talk','talk',?,?,10,0,'indexed','talk.wav','audio',1,3,1)", (str(outside), digest))
    db.execute("INSERT INTO passages(id,recording_id,start,end,text,frame) VALUES('talk0','talk',0,10,'The grant was refused.',NULL)")
done = service.run(ResearchInput(operation='summarise-selected', source_ids=['still', 'talk'], agent='fixture'))
stale = service.run(ResearchInput(operation='summarise-source', source_ids=['talk'], agent='fixture'))
assert done['state'] == 'complete' and stale['state'] == 'complete', (done.get('state'), done.get('error'), stale.get('state'), stale.get('error'))
with database() as db:
    db.execute("UPDATE passages SET text='Edited after the summary.' WHERE id='talk0'")
assert snapshot_current(load_result(done['id'])[1]) is False  # both now mention edited talk0
with database() as db:
    db.execute("UPDATE passages SET text='The grant was refused.' WHERE id='talk0'")
assert snapshot_current(load_result(done['id'])[1]) is True
# Make one snapshot genuinely stale before the move; it must stay stale after it.
with database() as db:
    row = db.execute('SELECT snapshot FROM research_operations WHERE id=?', (stale['id'],)).fetchone()
    old = json.loads(row[0]); old['scope_fingerprint'] = '0' * 64
    db.execute('UPDATE research_operations SET snapshot=? WHERE id=?', (json.dumps(old), stale['id']))
database_file = DATA / 'session-search.sqlite3'
original = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in DATA.iterdir() if p.is_file()}
new = scratch / 'support'
shutil.copytree(DATA, new, ignore=shutil.ignore_patterns('*-shm'))
result = relocate(str(new / 'session-search.sqlite3'), [str(DATA)], str(new))
assert result['sources'] == 1 and result['frames'] == 1 and result['recertified'] == 1, result
assert result['recordings'] == 2 and result['passages'] == 2 and result['research'] == 2, result
assert original == {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in DATA.iterdir() if p.is_file() and p.name in original}
assert not (new / 'session-search.sqlite3-wal').exists() or (new / 'session-search.sqlite3-wal').stat().st_size == 0
try:
    relocate(str(new / 'session-search.sqlite3'), [str(new)], str(new))
    raise AssertionError('a relocation onto itself was accepted')
except Refused:
    pass
check = """
import json, sys
from rag_worker.storage import database, initialise
from rag_worker.research_storage import load_result
from rag_worker.research_evidence import snapshot_current
initialise()
done, stale, new, external, still = sys.argv[1:6]
result, snapshot = load_result(done)
assert snapshot_current(snapshot) is True, 'relocated research is no longer current'
with database() as db:
    rows = {r['id']: r for r in db.execute('SELECT id,path FROM recordings')}
    frame = db.execute("SELECT frame FROM passages WHERE recording_id='still'").fetchone()[0]
assert rows['talk']['path'] == external and rows['still']['path'] == new + '/' + still
assert frame == new + '/' + still
assert all(c['frame'] is None or (c['frame'].startswith(new) and c['frame_stat'] is None) for c in snapshot['chunks'])
assert snapshot_current(load_result(stale)[1]) is False, 'a stale snapshot became current'
open(new + '/' + still, 'ab').write(b'changed')
assert snapshot_current(snapshot) is False, 'a changed relocated frame was accepted'
"""
env = dict(os.environ, SESSION_SEARCH_DATA=str(new))
run = subprocess.run([sys.executable, '-c', check, done['id'], stale['id'], str(new), str(outside), still.name], env=env, capture_output=True, text=True)
assert run.returncode == 0, run.stdout + run.stderr
''')


if __name__ == '__main__':
    unittest.main()

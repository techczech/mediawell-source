"""Synthetic research scaling probe: persistence and freshness-check cost per accepted reading.

No models. A fixed authored judgement stands in for generation so only MediaWell's own
snapshot, freshness and checkpoint work is timed. Not part of the unit suite (no test_ prefix).

    .build/engine-tests/bin/python tests/probe_research_scaling.py 256 1024 4096

Each size runs in a fresh engine process with its own data folder under .build, removed after.
"""
import json
import os
import subprocess
import sys
import tempfile
import textwrap
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

CASE = '''
import hashlib, json, time
from rag_worker.research_types import ResearchInput
from rag_worker import research_operations, research_storage
from rag_worker.research_operations import ResearchService
SPANS = int(__import__('os').environ['PROBE_SPANS'])
SOURCES = max(1, min(512, SPANS // 8))
ids = []
with database() as db:
    for s in range(SOURCES):
        sid = 'src%03d' % s; ids.append(sid)
        path = DATA / (sid + '.wav'); path.write_bytes(b'synthetic immutable audio ' + sid.encode())
        db.execute('INSERT INTO recordings(id,title,path,sha256,duration,has_video,status,source_name,media_kind,has_audio,index_version,visual_complete) VALUES(?,?,?,?,?,?,?,?,?,?,3,1)',
                   (sid, sid, str(path), hashlib.sha256(path.read_bytes()).hexdigest(), 10.0, 0, 'indexed', path.name, 'audio', 1))
    for n in range(SPANS):
        sid = ids[n % SOURCES]
        db.execute('INSERT INTO passages(id,recording_id,start,end,text,frame) VALUES(?,?,?,?,?,?)',
                   ('%sp%05d' % (sid, n), sid, n, n + 1, ('Synthetic transcript sentence %d. ' % n) * 12, None))
timers = {}
def timed(module, name):
    original = getattr(module, name, None)
    if original is None:
        return
    def wrapper(*args, **kwargs):
        start = time.perf_counter()
        try:
            return original(*args, **kwargs)
        finally:
            entry = timers.setdefault(name, [0, 0.0])
            entry[0] += 1; entry[1] += time.perf_counter() - start
    setattr(module, name, wrapper)
for name in ('save_result', 'append_judgement', 'snapshot_current', 'snapshot_scope'):
    timed(research_operations, name)
def authored(prompt, images):
    data = json.loads(prompt[-1]['content'])
    return {'text': json.dumps({'claims': [{'text': 'Synthetic reading.', 'evidence_ids': data['allowed_evidence_ids'][-1:],
            'confidence': 'low', 'uncertainty': 'Synthetic.'}], 'abstention': None,
            'consumed_judgement_ids': data.get('judgement_ids', [])}), 'truncated': False}
started = time.perf_counter()
result = ResearchService(generator=authored).run(ResearchInput(operation='summarise-selected', source_ids=ids))
total = time.perf_counter() - started
assert result['state'] == 'complete', result['state'] + ': ' + result['message']
size = (DATA / 'session-search.sqlite3').stat().st_size + sum(p.stat().st_size for p in DATA.glob('session-search.sqlite3-*'))
print('PROBE ' + json.dumps(dict(spans=SPANS, sources=SOURCES, readings=len(result['judgements']), seconds=round(total, 2),
      database_bytes=size, timers={k: dict(calls=v[0], seconds=round(v[1], 2), ms_per_call=round(1000 * v[1] / max(v[0], 1), 2)) for k, v in timers.items()})))
'''


def main(sizes):
    for spans in sizes:
        with tempfile.TemporaryDirectory(prefix='research-scaling-', dir=ROOT / '.build') as directory:
            env = os.environ.copy()
            env.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=directory, SESSION_SEARCH_PORT='19876',
                       SESSION_SEARCH_TOKEN='synthetic-launch-token', HF_HOME=str(Path(directory) / 'models'),
                       PYTHONPATH=str(ROOT), PROBE_SPANS=str(spans))
            script = 'from pathlib import Path\nfrom rag_worker.storage import DATA, initialise, database\ninitialise()\n' + textwrap.dedent(CASE)
            done = subprocess.run([sys.executable, '-c', script], cwd=ROOT, env=env, text=True, capture_output=True)
            line = next((l for l in done.stdout.splitlines() if l.startswith('PROBE ')), None)
            if done.returncode or not line:
                sys.stderr.write(done.stdout + done.stderr)
                raise SystemExit(1)
            print(json.dumps(json.loads(line[6:])))


if __name__ == '__main__':
    main([int(n) for n in sys.argv[1:]] or [256, 1024])

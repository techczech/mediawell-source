"""Seed a made-up legacy failure with the selected older bundle’s own engine."""
import json
import os
from pathlib import Path
import sys

root, resources = map(Path, sys.argv[1:])
state = json.loads((root / 'walk-state.json').read_text())
support = root / 'support'
assert Path(sys.executable).resolve().is_relative_to(resources.resolve())
os.environ.update(SESSION_SEARCH_DESKTOP='1', SESSION_SEARCH_DATA=str(support / 'data'),
                  SESSION_SEARCH_VAULT_INDEXES=str(support / 'vaults/indexes'))
sys.path[:0] = [str(resources / 'engine'), str(resources / 'runtime/base-engine/site-packages')]

from rag_worker import task_ledger
from rag_worker.storage import database
try:
    from rag_worker.task_execution import _current, _plan_of
except ImportError:
    from rag_worker.task_runner import _current, _plan_of
from rag_worker.vault_index import indexes
from rag_worker.vault_record import Original, RecordStore

v, folder, task = state['vault'], state['folder'], state['task']
good = f'{folder}/Old recording.m4a'
bad = f'{folder}/Old unreadable recording.m4a'
record = RecordStore.for_vault(state['record'], {folder: state['input']})
try:
    identity = record.identify(good)
    entry = record.create(identity)
    entry.add_machine_revision('transcript', 'WEBVTT\n\n00:00:08.000 --> 00:00:11.500\nLegacy sample lantern.\n',
                               model='Synthetic packaged upgrade fixture', instruction_version=task['label'], input_digest=identity.fingerprint)
    record.save(entry)
finally:
    record.close()

indexes.open(v)
with indexes.using(v):
    plan = _plan_of(v, task, [_current(task)])
    run = task_ledger.new_run(task['id'], 'run', plan, 'running')
    task_ledger.plan_items(run, [Original(good, 'audio', 0, 0), Original(bad, 'audio', 0, 0)], 1)
    task_ledger.finish_item({'run_id': run, 'seq': 0, 'candidate': 0}, 'done', None)
    task_ledger.finish_item({'run_id': run, 'seq': 1, 'candidate': 0}, 'failed', 'Legacy synthetic failure.')
    task_ledger.set_state(run, 'finished')
    # Simulate a plan created before the vault ID was recorded, in its actual per-vault ledger.
    plan.pop('vault_id', None)
    with database() as db:
        db.execute('UPDATE task_runs SET plan=?, created_at=?, finished_at=? WHERE id=?',
                   (json.dumps(plan), '2026-10-30T12:00:00Z', '2026-10-30T12:01:00Z', run))
    assert task_ledger.run(run)['plan'] == plan
(root / 'old-seed.json').write_text(json.dumps({'run': run, 'legacyPlan': plan})+'\n')
print('Legacy task and transcript seeded with the earlier package', run)

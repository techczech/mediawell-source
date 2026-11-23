"""Accept one completed reading from the sample ledger into the item's record."""
from . import task_ledger as ledger
from .recognition import READ_TEXT
from .task_store import TaskError
from .vault_index import indexes


def accept_sample(store, vault_id, run, watch):
    if (run['mode'] != 'sample' or run['state'] != 'finished' or
            run['plan']['candidates'][0]['output']['kind'] != READ_TEXT):
        raise TaskError('Choose a finished Read text sample.')
    rows = ledger.items(run['id'])
    if len(rows) != 1 or rows[0]['state'] != 'done' or not rows[0]['result']:
        raise TaskError('This sample has no complete reading to accept.')
    row = rows[0]
    path, result = row['path'], row['result']
    if result.get('recognitionState') != 'complete':
        raise TaskError('This sample has no complete reading to accept.')
    watch()
    provenance = result['recognition']
    identity = store.identify(path)
    if identity.kind != 'image' or identity.fingerprint != provenance['source_revision']:
        raise TaskError('The original changed. Try Read text again.')
    record = store.load(path) or store.create(identity)
    if record.meta['fingerprint'] != identity.fingerprint:
        raise TaskError('The original changed. Try Read text again.')
    entry = record.machine_entry(READ_TEXT) or {}
    active = entry.get('active') or {}
    known = [active, *entry.get('earlier', [])]
    if not any(revision.get('recognition_run') == run['id'] for revision in known):
        if active.get('id') != result['expectedActive']:
            raise TaskError('The accepted reading changed. Try Read text again before replacing it.')
        label = run['plan']['candidates'][0]['label']
        record.add_machine_revision(READ_TEXT, result['text'], model=result['model'], instruction_version=label,
                                    input_digest=identity.fingerprint, generated_at=provenance['completed_at'],
                                    extra={'recognition': provenance | {'method': result['method']},
                                           'recognition_run': run['id'], 'task': run['task_id']}, variant=run['id'])
        if result.get('layout') is not None:
            record.machine_entry(READ_TEXT)['active']['layout'] = result['layout']

        def still_current():
            watch()
            if store.identify(path).fingerprint != identity.fingerprint:
                raise TaskError('The original changed during acceptance. Try Read text again.')
        store.save(record, still_current)
    indexes.refresh_record_item(vault_id, store, path)
    return {'saved': True}

"""Accept one completed reading from the sample ledger into the item’s record."""
from . import task_ledger as ledger
from .recognition import READ_TEXT, reading_field
from .recognition_work import request_key
from .task_store import TaskError
from .vault_index import indexes


def accept_sample(store, vault_id, run, watch):
    candidate = run['plan']['candidates'][0]
    if run['plan'].get('compare_readings') or candidate['model']['source'] == 'transkribus':
        raise TaskError('Run on this page, then accept the reading in Review.')
    if (run['mode'] != 'sample' or run['state'] != 'finished' or
            candidate['output']['kind'] != READ_TEXT):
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
    if result.get('layout') is not None:
        provenance = provenance | {'layout': result['layout']}
    identity = store.identify(path)
    page = row.get('page')
    field = reading_field(page)
    if identity.kind != ('image' if page is None else 'pdf') or identity.fingerprint != provenance['source_revision']:
        raise TaskError('The original changed. Try Read text again.')
    record = store.load(path) or store.create(identity)
    entry = record.machine_entry(field) or {}
    active = entry.get('active') or {}
    known = [active, *record.earlier_readings(field, with_bodies=False)]
    if not any(revision.get('recognition_run') == run['id'] for revision in known):
        if active.get('id') != result['expectedActive']:
            raise TaskError('The accepted reading changed. Try Read text again before replacing it.')
        label = candidate['label']
        record.add_machine_revision(field, result['text'], model=result['model'], instruction_version=label,
                                    input_digest=identity.fingerprint, generated_at=provenance['completed_at'],
                                    extra={'recognition': provenance | {'method': result['method'], 'page': page},
                                           'recognition_run': run['id'], 'task': run['task_id'],
                                           'recognition_request': request_key(candidate)}, variant=run['id'])

        def still_current():
            watch()
            if store.identify(path).fingerprint != identity.fingerprint:
                raise TaskError('The original changed during acceptance. Try Read text again.')
        store.save(record, still_current)
    indexed = indexes.refresh_record_item(vault_id, store, path)
    return {'saved': True, 'indexPending': not indexed}

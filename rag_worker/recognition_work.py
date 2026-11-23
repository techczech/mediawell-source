"""Plan independently reviewable recognition inputs and keep completed proposals."""
from dataclasses import dataclass

from .pdf_pages import MAX_PAGES
from .task_input import check_size, open_pdf
from .task_models import ItemFailed
from .task_scope import listed, resolve
from .task_store import TaskError, clean_scope
from .vault_record import ConflictError, kind_for


@dataclass(frozen=True)
class Target:
    path: str
    kind: str
    page: int | None = None
    source_revision: str | None = None
    reason: str | None = None


def sample_target(value):
    if not isinstance(value, dict) or not {'path'} <= set(value) <= {'path', 'page'}:
        raise TaskError('Choose a picture or PDF page for this sample.')
    path = clean_scope({'type': 'item', 'path': value['path']})['path']
    kind = kind_for(path.rsplit('/', 1)[-1])
    page = value.get('page')
    if kind == 'image' and page is None or kind == 'pdf' and type(page) is int and 1 <= page <= MAX_PAGES:
        return {'path': path, 'page': page}
    raise TaskError('Choose a picture or enter a PDF page number from 1 to 10,000.')


def targets(store, run, halted, reason_of):
    plan = run['plan']
    scope = plan['scope']
    chosen = plan.get('sample_target')
    selected = scope.get('pages')
    entries = resolve(store, scope, items=listed(store, halted))
    found = []
    for entry in entries:
        halted()
        if entry.kind not in ('image', 'pdf') or chosen and entry.path != chosen['path']:
            continue
        if entry.kind == 'image':
            found.append(Target(entry.path, 'image'))
        elif run['mode'] != 'sample':
            try:
                check_size('pdf', entry.path, store.size_of(entry.path))
                identity = store.identify(entry.path)
                with open_pdf(store, identity, text=False) as pages:
                    count = pages.count
            except Exception as error:  # one unreadable PDF must not stop the other originals
                found.append(Target(entry.path, 'pdf', reason=reason_of(error)))
                continue
            halted()
            if not count and not selected:
                found.append(Target(entry.path, 'pdf', reason='This PDF has no pages to read.'))
            found.extend(Target(entry.path, 'pdf', page, identity.fingerprint,
                                'This PDF has no page with that number.' if page > count else None)
                         for page in selected or range(1, count + 1))
        elif chosen and (selected is None or chosen['page'] in selected):
            found.append(Target(entry.path, 'pdf', chosen['page']))
        if run['mode'] == 'sample' and found:
            break
    return found


def active_reading(record, field):
    return ((record.machine_entry(field) or {}).get('active') or {}) if record else {}


def run_kept(record, field, run_id):
    entry = (record.machine_entry(field) or {}) if record else {}
    return any(candidate.get('recognition_run') == run_id and candidate.get('field', field) == field
               for candidate in [entry.get('active') or {}, *entry.get('earlier', []), *(record.proposals if record else [])])


def keep_proposal(store, identity, run, field, result, check):
    candidate = run['plan']['candidates'][0]
    provenance = result['recognition'] | {'method': result['method'], 'page': result['page']}
    if result['layout'] is not None:
        provenance['layout'] = result['layout']
    for _ in range(3):
        record = store.load(identity.path) or store.create(identity)
        if run_kept(record, field, run['id']):
            return
        record.propose(field, result['text'], model=result['model'], instruction_version=candidate['label'],
                       input_digest=identity.fingerprint, generated_at=provenance['completed_at'], task=run['task_id'],
                       extra={'recognition': provenance, 'recognition_run': run['id'],
                              'expected_active': result['expectedActive']}, variant=run['id'])
        try:
            store.save(record, check)
            return
        except ConflictError:
            continue
    raise ItemFailed('The record kept changing. Run Read text again for this page.')

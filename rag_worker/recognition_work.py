"""Plan independently reviewable recognition inputs and keep completed proposals."""
from collections import defaultdict
from contextlib import ExitStack
from dataclasses import dataclass
from hashlib import sha256
import json

from . import task_ledger as ledger
from .recognition import READ_TEXT, VISION_REVISION
from .pdf_pages import MAX_PAGES
from .task_input import _reason_for, check_size, open_pdf
from .source_handles import SourceRefused
from .desktop_config import DesktopError
from .task_models import ItemFailed, ModelUnavailable
from .task_scope import listed, resolve
from .task_store import TaskError, clean_scope
from .vault_record import ConflictError, RecordError, kind_for

# What keeps one item out of a question or a plan: its own file, record, size or reader. Each has a
# reason written for the person. Anything else is a fault in MultiWell, not in the item.
LEFT_OUT = (ItemFailed, DesktopError, ModelUnavailable, OSError, MemoryError, RecordError)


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


def comparison_page(identity, run_id, *, first_side=False):
    saved = ledger.comparison_page(run_id)
    if saved is None:
        # A refused first candidate may have ended before a page was prepared.
        # A completed candidate must still have the exact raster it saw.
        first = next((row for row in ledger.items(run_id) if row['candidate'] == 0), None)
        if first_side or (first is not None and first['state'] == 'failed' and first['result'] is None):
            return None
        raise ItemFailed('The sample page is no longer ready. Try the sample again.')
    fingerprint, prepared = saved
    if fingerprint != identity.fingerprint:
        raise ItemFailed('The original changed during Read text. Try again.')
    return prepared


class PdfRun:
    """Keep one checked PDF copy open, with bounded raster read-ahead on requested pages."""
    def __init__(self, store):
        self.store = store
        self.stack = ExitStack()
        self.current = None
        self.pages = None
        self.selected = {}
        self.identities = {}

    def close(self):
        self.current, self.pages = None, None
        self.stack.close()

    def identity(self, path):
        key = self.store.file_key(path)
        held = self.identities.get(path)
        if held is not None and held[0] == key:
            return held[1]
        identity = self.store.identify(path)
        self.check(path, key)
        self.identities[path] = (key, identity)
        return identity

    def check(self, path, key=None):
        if key is None:
            key = self.identities[path][0]
        if self.store.file_key(path) != key:
            raise ItemFailed('The original changed during Read text. Try again.')

    def plan(self, rows):
        numbers = defaultdict(list)
        for row in rows:
            if row['page'] is not None and not row['reason']:
                numbers[row['path']].append(row['page'])
        self.selected = numbers

    def open(self, identity, count=None):
        key = (identity.path, identity.fingerprint)
        if self.current != key:
            self.close()
            self.pages = self.stack.enter_context(open_pdf(self.store, identity, text=False, count=count))
            self.current = key
        return self.pages

    def count(self, identity):
        known = ledger.pdf_count(identity.path, identity.fingerprint)
        if type(known) is int and 0 <= known <= MAX_PAGES:
            return known
        count = self.open(identity).count
        ledger.remember_pdf_count(identity.path, identity.fingerprint, count)
        return count

    def picture(self, identity, page):
        if self.current == (identity.path, identity.fingerprint):
            pages = self.pages
        else:
            known = ledger.pdf_count(identity.path, identity.fingerprint)
            pages = self.open(identity, known if type(known) is int and 0 <= known <= MAX_PAGES else None)
        if not 1 <= page <= pages.count:
            raise ItemFailed('This PDF has no page with that number. Choose another page.')
        try:
            return pages.picture(page, selected=self.selected[identity.path])
        except SourceRefused as error:
            raise ItemFailed(_reason_for(error)) from None


class ReadTextRun:
    """What a Read text run carries through preparation and work. Its presence is the run mode: every
    choice that belongs to Read text as a whole (planning that can stop, page authority on the send, the
    egress gate, uncertainty after a send) asks whether there is one. Which file, page and identity check
    applies is decided per row. The PDF page source exists for pictures-only runs too, and is only that."""

    def __init__(self, store):
        self.pdf = PdfRun(store)
        self.resolutions = {}   # destination origin -> resolved addresses, while preparing

    def close(self):
        self.pdf.close()


def read_text_run(store, run):
    """The run's Read text context, or None for any other output. Every candidate has the task's output."""
    return ReadTextRun(store) if run['plan']['candidates'][0]['output']['kind'] == READ_TEXT else None


def targets(store, run, halted, reason_of, pdf):
    plan = run['plan']
    scope = plan['scope']
    chosen = plan.get('sample_target')
    selected = scope.get('pages')
    source_revision = plan.get('sample_revision')
    entries = resolve(store, scope, items=listed(store, halted))
    found = []
    for entry in entries:
        halted()
        if entry.kind not in ('image', 'pdf') or chosen and entry.path != chosen['path']:
            continue
        if entry.kind == 'image':
            found.append(Target(entry.path, 'image', source_revision=source_revision))
        elif chosen and (selected is None or chosen['page'] in selected):
            found.append(Target(entry.path, 'pdf', chosen['page'], source_revision))
        elif run['mode'] != 'sample' and not chosen:
            try:
                check_size('pdf', entry.path, store.size_of(entry.path))
                identity = pdf.identity(entry.path)
                count = pdf.count(identity)
            except LEFT_OUT as error:  # one unreadable PDF must not stop the other originals
                found.append(Target(entry.path, 'pdf', reason=reason_of(error)))
                continue
            halted()
            if not count and not selected:
                found.append(Target(entry.path, 'pdf', reason='This PDF has no pages to read.'))
            found.extend(Target(entry.path, 'pdf', page, identity.fingerprint,
                                'This PDF has no page with that number.' if page > count else None)
                         for page in selected or range(1, count + 1))
        if (run['mode'] == 'sample' or chosen) and found:
            break
    return found


ALREADY_READ = 'This page already has an accepted reading from this model. It was not read again.'


def request_key(candidate):
    request = [candidate['model'], candidate['instruction'], VISION_REVISION]
    return sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()


def same_reading(active, candidate, identity, version):
    provenance = active.get('recognition') or {}
    return (active.get('input_digest') == identity.fingerprint
            and provenance.get('source_revision') == identity.fingerprint
            and active.get('recognition_request') == request_key(candidate)
            and provenance.get('model_version') == version)


def active_reading(record, field):
    return ((record.machine_entry(field) or {}).get('active') or {}) if record else {}


def run_kept(record, field, run_id, *, resumed=False):
    entry = (record.machine_entry(field) or {}) if record else {}
    found = any(candidate.get('recognition_run') == run_id and candidate.get('field', field) == field
                for candidate in [entry.get('active') or {}, *entry.get('earlier', []), *(record.proposals if record else [])])
    if found or not resumed or record is None:
        return found
    from .recognition_storage import archived_run
    return archived_run(record, field, run_id)


def keep_proposal(store, identity, run, field, result, check, record=None):
    candidate = run['plan']['candidates'][0]
    provenance = result['recognition'] | {'method': result['method'], 'page': result['page']}
    if result['layout'] is not None:
        provenance['layout'] = result['layout']
    for _ in range(3):
        record = record or store.load(identity.path) or store.create(identity)
        if run_kept(record, field, run['id']):
            return
        check()
        record.propose(field, result['text'], model=result['model'], instruction_version=candidate['label'],
                       input_digest=identity.fingerprint, generated_at=provenance['completed_at'], task=run['task_id'],
                       extra={'recognition': provenance, 'recognition_run': run['id'],
                              'expected_active': result['expectedActive'],
                              'recognition_request': request_key(candidate),
                              **({'reading_xml': result['pageXmlEvidence']} if 'pageXmlEvidence' in result else {})},
                       variant=run['id'])
        try:
            store.save(record, check)
            return
        except ConflictError:
            record = None
    raise ItemFailed('The record kept changing. Run Read text again for this page.')

"""Tasks: a vault's saved instructions, in the record (`_multiwell/tasks.md`).

A task belongs in the record, not the index: the index can be rebuilt and a person's instructions
cannot. It holds the current name, scope, schedule and review setting, and one version for each
instruction, model and output it has had. Editing any of those three adds a version, so an earlier
one is never lost and a result always names what made it.

A version label is `<task id>.<n>`, unique in the vault: the record treats a label as the identity
of an instruction, so two tasks that both had a plain "1" would suppress each other's results.
"""
import re
import secrets
import unicodedata

from .desktop_config import DesktopError
from .embedding_space import makes_vectors
from .vault_record import KIND_EXTENSIONS, MAX_TAG_CHARS, CorruptRecord, check_rel, kind_for, _now

from .recognition import READ_TEXT, VISION_INSTRUCTION, is_reading_field

SCHEDULES = ('now', 'idle', 'arrival', 'manual')
SCOPES = ('vault', 'folder', 'kind', 'tag', 'selection', 'item')
FIXED_FIELDS = {'description': 'description', 'tags': 'tags', 'transcript': 'transcript', 'embedding': 'embedding'}
# Each output says which kind of work makes it (task_runner.WORK).
OUTPUTS = {READ_TEXT: 'record', 'description': 'record', 'tags': 'record', 'field': 'record', 'match': 'record', 'transcript': 'record', 'embedding': 'embedding'}
MIN_FRAME_SECONDS, MAX_FRAME_SECONDS = 1, 3600
MAX_NAME = 120
MAX_INSTRUCTION = 20_000


class TaskError(DesktopError):
    """Fixed, plain text for the person."""


def _text(value, limit, message):
    clean = value.strip() if isinstance(value, str) else ''
    if not clean or len(clean) > limit or (limit == MAX_NAME and any(unicodedata.category(c) == 'Cc' for c in clean)):
        raise TaskError(message)
    return clean


def valid_media_kinds(kinds):
    return (isinstance(kinds, list) and bool(kinds)
            and all(isinstance(kind, str) and kind in KIND_EXTENSIONS for kind in kinds))


def clean_scope(scope):
    if not isinstance(scope, dict) or scope.get('type') not in SCOPES:
        raise TaskError('Choose what this task works on.')
    kind = scope['type']
    try:
        if kind == 'vault':
            return {'type': kind}
        if kind == 'folder':
            folder = scope.get('path')
            check_rel(folder)
            return {'type': kind, 'path': folder}
        if kind == 'kind':
            kinds = scope.get('kinds')
            if not valid_media_kinds(kinds):
                raise TaskError('Choose a kind of file.')
            return {'type': kind, 'kinds': list(dict.fromkeys(kinds))}
        if kind == 'tag':
            return {'type': kind, 'tag': _text(scope.get('tag'), MAX_TAG_CHARS, 'Choose a tag.')}
        if kind == 'item':
            path = scope.get('path')
            check_rel(path)
            pages = scope.get('pages')
            if pages is None:
                return {'type': kind, 'path': path}
            from .pdf_pages import MAX_PAGES
            if (kind_for(path.rsplit('/', 1)[-1]) != 'pdf' or not isinstance(pages, list)
                    or not 1 <= len(pages) <= MAX_PAGES
                    or any(type(page) is not int or not 1 <= page <= MAX_PAGES for page in pages)):
                raise TaskError('Choose PDF page numbers from 1 to 10,000.')
            return {'type': kind, 'path': path, 'pages': sorted(set(pages))}
        paths = scope.get('paths')
        if not isinstance(paths, list) or not paths:
            raise TaskError('Choose some items.')
        for path in paths:
            check_rel(path)
        return {'type': kind, 'paths': list(dict.fromkeys(paths))}
    except TaskError:
        raise
    except Exception:
        raise TaskError('This task can only work on items in this vault.') from None


def _model(value):
    if not isinstance(value, dict) or set(value) != {'source', 'id'} or not all(isinstance(v, str) and v for v in value.values()):
        raise TaskError('Choose a model.')
    return dict(value)


def _slug(name):
    plain = unicodedata.normalize('NFKD', name).encode('ascii', 'ignore').decode().lower()
    return re.sub(r'[^a-z0-9]+', '-', plain).strip('-')[:40].rstrip('-')


def clean_candidate(value):
    """One column of a sample: a model and an instruction, neither saved."""
    if not isinstance(value, dict) or set(value) != {'model', 'instruction'}:
        raise TaskError('Choose a model and an instruction to try.')
    return {'model': _model(value['model']), 'instruction': _text(value['instruction'], MAX_INSTRUCTION, 'Say what this task should do.')}


def _output(value, task_id):
    """What a task makes, with the record field it goes in. A yes-or-no match belongs to its own
    task; a named field is shared by every task that names it."""
    kind = value.get('kind') if isinstance(value, dict) else None
    if not isinstance(kind, str) or kind not in OUTPUTS:
        raise TaskError('Choose what this task makes.')
    frames = _frames(value)
    if kind == 'match':
        return {'kind': kind, 'field': f'match-{task_id}'} | frames
    if kind != 'field':
        return {'kind': kind, 'field': FIXED_FIELDS.get(kind, kind)} | frames
    name = _text(value.get('name'), MAX_NAME, 'Give the field a name.')
    slug = _slug(name)
    field = slug if slug[:1].isalpha() else f'field-{task_id}'
    if is_reading_field(field):
        raise TaskError('Choose another name for this field. Read text uses that name.')
    return {'kind': kind, 'name': name, 'field': field} | frames


def _frames(value):
    """The interval a task states for a video's frames. It goes with the output, so a new interval
    is a new version, and a run says which it used."""
    if 'frame_seconds' not in value:
        return {}
    seconds = value['frame_seconds']
    if type(seconds) is not int or not MIN_FRAME_SECONDS <= seconds <= MAX_FRAME_SECONDS:
        raise TaskError('Choose how many seconds apart the frames are, from 1 to 3600.')
    return {'frame_seconds': seconds}


def _paired(model, output):
    """A model that makes vectors makes nothing else, and nothing else makes vectors."""
    if makes_vectors(model) != (output['kind'] == 'embedding'):
        raise TaskError('Search needs MultiWell\'s own search model, and that model does nothing else.')
    if model == {'source': 'multiwell', 'id': 'transcription'} and output['kind'] != 'transcript':
        raise TaskError('Parakeet only transcribes recordings.')


def view(task):
    """A task with its current version's instruction, model and output on top."""
    current = task['versions'][-1]
    return task | {'version': current['version'], 'instruction': current['instruction'], 'model': current['model'],
                   'output': current['output'], 'label': label(task, current['version'])}


def label(task, version):
    return f"{task['id']}.{version}"


def _checked(entry):
    try:
        clean_scope(entry['scope'])
        versions = entry['versions']
        good = (isinstance(entry['id'], str) and entry['schedule'] in SCHEDULES and type(entry['review']) is bool and
                isinstance(entry['name'], str) and isinstance(versions, list) and versions and
                all(isinstance(v['instruction'], str) and type(v['version']) is int and v['version'] > 0 and
                    v['output']['kind'] in OUTPUTS and isinstance(v['output']['field'], str) and
                    _model(v['model']) for v in versions) and
                len({v['version'] for v in versions}) == len(versions))
    except (KeyError, TypeError, TaskError):
        good = False
    if not good:
        raise CorruptRecord('a saved task is malformed')
    return entry


class TaskStore:
    """The verbs. Each reads the file, changes it and saves it; a change on disk in between is
    refused by the record's own save, and a damaged file is refused and left as it is."""

    def __init__(self, store):
        self.store = store

    def _file(self):
        file = self.store.load_vault_file('tasks')
        identities = set()
        for entry in file.meta.get('entries', []):
            _checked(entry)
            if entry['id'] in identities:
                raise CorruptRecord('a saved task identity is ambiguous')
            identities.add(entry['id'])
        return file

    def list(self):
        return [view(entry) for entry in self._file().meta['entries']]

    def get(self, task_id):
        for entry in self._file().meta['entries']:
            if entry['id'] == task_id:
                return view(entry)
        raise TaskError('This task no longer exists.')

    def create(self, spec):
        if not isinstance(spec, dict):
            raise TaskError('Fill in the task.')
        task_id = secrets.token_hex(8)
        schedule, review = spec.get('schedule', 'manual'), spec.get('review', True)
        if schedule not in SCHEDULES:
            raise TaskError('Choose when this task runs.')
        if type(review) is not bool:
            raise TaskError('Choose whether results are reviewed.')
        task = {'id': task_id, 'name': _text(spec.get('name'), MAX_NAME, 'Name this task.'), 'scope': clean_scope(spec.get('scope')),
                'schedule': schedule, 'review': review, 'created_at': _now(),
                'versions': [self._version(1, spec.get('instruction'), spec.get('model'), _output(spec.get('output'), task_id))]}
        self._recognition_scope(task)
        file = self._file()
        file.meta['entries'].append(task)
        self.store.save(file)
        return view(task)

    @staticmethod
    def _recognition_scope(task):
        if task['versions'][-1]['output']['kind'] == READ_TEXT:
            if task['schedule'] != 'manual':
                raise TaskError('Start Read text manually when you are ready.')
            task['review'] = True
        elif task['scope'].get('pages') is not None:
            raise TaskError('Only Read text can work on individual PDF pages.')

    @staticmethod
    def _version(number, instruction, model, output):
        chosen = _model(model)
        if output['kind'] == READ_TEXT:
            instruction = VISION_INSTRUCTION
        _paired(chosen, output)
        return {'version': number, 'instruction': _text(instruction, MAX_INSTRUCTION, 'Say what this task should do.'),
                'model': chosen, 'output': output, 'created_at': _now()}

    def edit(self, task_id, changes):
        """Change a task. Only the fields named change."""
        if not isinstance(changes, dict) or not set(changes) <= {'name', 'scope', 'schedule', 'review', 'instruction', 'model', 'output'}:
            raise TaskError('This change cannot be made to a task.')
        file = self._file()
        task = next((entry for entry in file.meta['entries'] if entry['id'] == task_id), None)
        if task is None:
            raise TaskError('This task no longer exists.')
        if 'schedule' in changes and changes['schedule'] not in SCHEDULES:
            raise TaskError('Choose when this task runs.')
        if 'review' in changes and type(changes['review']) is not bool:
            raise TaskError('Choose whether results are reviewed.')
        current = task['versions'][-1]
        next_version = self._version(
            current['version'] + 1, changes.get('instruction', current['instruction']), changes.get('model', current['model']),
            _output(changes['output'], task_id) if 'output' in changes else current['output'])
        if any(next_version[key] != current[key] for key in ('instruction', 'model', 'output')):
            task['versions'].append(next_version)
        if 'name' in changes:
            task['name'] = _text(changes['name'], MAX_NAME, 'Name this task.')
        if 'scope' in changes:
            task['scope'] = clean_scope(changes['scope'])
        task.update({key: changes[key] for key in ('schedule', 'review') if key in changes})
        self._recognition_scope(task)
        self.store.save(file)
        return view(task)

"""Saved organisation: a vault's named galleries, playlists, links and Selections, and a person's categories on an item.

Galleries, playlists, links and Selections live in the vault file `_multiwell/selections.md` in the record folder (the
reserved `selections` vault file of vault_record.py), never in the index: the index can be rebuilt and a
person's way into the archive cannot. Categories are the person's own tags in each item's record.

Format (schema_version 1, the record's own)::

    ---
    schema_version: 1
    vault_file: selections
    entries: [...]                                      # existing galleries, playlists and links
    saved_selections:
    - id: <16 hex, made here>
      type: selection
      name: <1 to 120 characters>
      vault_id: <owning vault>
      created_at: <UTC>
      updated_at: <UTC>
      items:                                            # at most 500
      - path: <folder id>/<path inside the folder>
        fingerprint: <sha256 of the original when it was added>
        place: {start: <s>, end: <s>} | {page: <n>} | {slide: <n>} | {page: <n>, figure: <n>}
        source_stamp: <digest of the observed file identity, for Selections>
    ---
    <a readable list of the entries, made again from the front matter on every save>

Writes go through `RecordStore.save`, the record folder's atomic, descriptor-relative writer, which refuses a
file that changed on disk since it was read. On top of that each write names the revision (the sha256 of the
file's bytes) the window was shown, as `decideProposal` does, and a different one is a conflict, said in words.
Every field is checked here before a save, and every entry when the file is read: a file with one malformed
entry is reported and left as it is, never silently dropped or overwritten (as `_multiwell/tasks.md` is). Item
paths are vault paths whose first segment is one of the vault's stored folders (main sends their ids). This store
opens originals only to fingerprint new Selection references or an item that needs a record for its categories.
Older organisation writers read and change `entries` and carry `saved_selections` through their writes.
"""
import json
import re
import secrets
import unicodedata

from .source_handles import source_stamp
from .storage import current_vault
from .task_store import TaskError
from .vault_record import (KIND_EXTENSIONS, MAX_TAG_CHARS, ConflictError, ContainmentError, CorruptRecord, FutureSchema,
                           RecordError, TooLarge, check_rel, kind_for, _dump, _now)

TYPES = ('gallery', 'playlist', 'link', 'selection')
LAYOUTS = ('gallery', 'list')
MAX_NAME = 120
MAX_ITEMS = 500
MAX_ENTRIES = 1000
MAX_PATH = 4096
MAX_CATEGORIES = 200          # on one item, as Files shows at most (task_runner.ITEM_TAGS)
MAX_PLACE = 10_000_000        # seconds, pages or slides
MAX_FILE_BYTES = 3 * 1024 * 1024   # the file, read or written, and what a verb answers, measured as escaped JSON:
                                   # under the bridge's 4 MiB ceiling with room for the rest of the reply
_DATE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$')
_VAULT_ID = re.compile(r'^[0-9a-f]{32}$')
_ID = re.compile(r'^[0-9a-f]{16}$')
_HEX64 = re.compile(r'^[0-9a-f]{64}$')
ENTRY_KEYS = {'id', 'type', 'name', 'created_at', 'updated_at', 'filter', 'layout', 'items'}
WORDS = {'gallery': ('gallery', 'galleries'), 'playlist': ('playlist', 'playlists'), 'link': ('link', 'links'), 'selection': ('selection', 'selections')}
KIND_WORDS = {'image': 'pictures', 'pdf': 'PDFs', 'document': 'documents', 'text': 'text files', 'audio': 'audio', 'video': 'video'}

CHANGED = 'Your saved organisation changed since it was shown, so nothing was saved. Reload it and try again.'
UNREADABLE = ("This vault's saved organisation could not be read, so MultiWell has not changed it. "
              'It is the file _multiwell/selections.md in the record folder.')
NEWER = "This vault's saved organisation was made by a newer version of MultiWell, so this version cannot change it."
TOO_BIG = 'There is too much saved organisation in this vault to keep. Remove a gallery or playlist first.'
NO_DISK = 'The record folder could not be used. Check that its disk is connected.'
TOO_BIG_TO_OPEN = ("This vault's saved organisation is larger than MultiWell can open, so it has not been read or changed. "
                   'It is the file _multiwell/selections.md in the record folder.')
OUTSIDE = "An item is not in this vault's folders, so nothing was saved."
SOURCE_CHANGED = 'This original changed before it could be saved to the selection. Open it again and retry.'
SOURCE_MISSING = 'This original could not be read, so it was not added to the selection.'
GONE = 'This saved organisation no longer exists. Reload and try again.'
NAME = 'Give it a name of up to 120 characters.'
RECORD_CHANGED = "This item's record changed since it was shown, so its categories were not saved. Reload it and try again."
RECORD_UNREADABLE = "This item's record could not be read. MultiWell has not changed it."
FOLDER_AWAY = "This item's folder is not connected, so its categories cannot be saved now."


def _answer_bytes(entries, copies=1):
    """The size of a verb's answer as JSON with every non-ASCII character escaped (the largest it can be); a save
    answers its entry as well, so the largest entry is counted twice."""
    size = len(json.dumps(entries).encode())
    return size + (max((len(json.dumps(entry).encode()) for entry in entries), default=0) if copies > 1 else 0) + 256


class _Malformed(Exception):
    """An entry that does not fit the schema; the message is the person's sentence."""


def _name(value):
    clean = value.strip() if isinstance(value, str) else ''
    if not clean or len(clean) > MAX_NAME or any(unicodedata.category(c) in ('Cc', 'Cf') for c in clean):
        raise _Malformed(NAME)
    return clean


def _category(value, *, canonical=False):
    clean = value.strip() if isinstance(value, str) else ''
    if canonical:
        clean = unicodedata.normalize('NFC', clean)
    if not clean or len(clean) > MAX_TAG_CHARS or any(unicodedata.category(c) == 'Cc' for c in clean):
        raise _Malformed(f'A category is 1 to {MAX_TAG_CHARS} characters, on one line.')
    return clean


def _number(value, whole):
    if isinstance(value, bool) or not isinstance(value, int if whole else (int, float)):
        return None
    return value if (1 if whole else 0) <= value <= MAX_PLACE else None


def _place(value, selection=False):
    """A source anchor: a moment {start, end} in seconds, a {page} or a {slide}."""
    if not isinstance(value, dict):
        raise _Malformed('A place in a source is a moment, a page or a slide.')
    if set(value) == {'start', 'end'}:
        start, end = _number(value['start'], False), _number(value['end'], False)
        if start is None or end is None or end < start:
            raise _Malformed('A moment runs from its start to an end no earlier than it.')
        return {'start': start, 'end': end}
    if selection and set(value) == {'page', 'figure'}:
        if _number(value['page'], True) is None or _number(value['figure'], True) is None:
            raise _Malformed('A page and figure are numbers from 1.')
        return {'page': value['page'], 'figure': value['figure']}
    if len(value) == 1 and next(iter(value)) in ('page', 'slide'):
        key = next(iter(value))
        if _number(value[key], True) is None:
            raise _Malformed(f'A {key} is a number from 1.')
        return {key: value[key]}
    raise _Malformed('A place in a source is a moment, a page or a slide.')


def item_path(path, members):
    """A vault path in one of the vault's stored folders, or refused. Nothing reserved one segment down."""
    if not isinstance(path, str) or len(path) > MAX_PATH:
        raise _Malformed(OUTSIDE)
    try:
        parts = check_rel(path)
        check_rel('/'.join(parts[1:]) or '.')
    except ContainmentError:
        raise _Malformed(OUTSIDE) from None
    if len(parts) < 2 or (members is not None and parts[0] not in members) or kind_for(parts[-1]) is None:
        raise _Malformed(OUTSIDE)
    return path


def _item(value, members, selection=False):
    keys = {'path', 'fingerprint', 'place'}
    if selection:
        keys.add('source_stamp')
    if not isinstance(value, dict) or not {'path'} <= set(value) <= keys:
        raise _Malformed('Each item names its file.')
    item = {'path': item_path(value['path'], members)}
    if 'fingerprint' in value:
        if not isinstance(value['fingerprint'], str) or not _HEX64.match(value['fingerprint']):
            raise _Malformed('An item names its original by its fingerprint.')
        item['fingerprint'] = value['fingerprint']
    if 'source_stamp' in value:
        if not isinstance(value['source_stamp'], str) or not _HEX64.fullmatch(value['source_stamp']):
            raise _Malformed(SOURCE_CHANGED)
        item['source_stamp'] = value['source_stamp']
    if 'place' in value:
        place = _place(value['place'], selection)
        if selection:
            kind = kind_for(item['path'])
            if (('start' in place and kind not in ('audio', 'video'))
                    or ('figure' in place and kind != 'pdf')
                    or ('slide' in place and kind != 'document')
                    or ('page' in place and kind not in ('pdf', 'document'))):
                raise _Malformed('Choose a place in this kind of file.')
        item['place'] = place
    return item


def _filter(value):
    if not isinstance(value, dict) or not set(value) <= {'category', 'kinds'}:
        raise _Malformed('Choose a category or a kind of file.')
    shown = {}
    if 'category' in value:
        shown['category'] = _category(value['category'])
    if 'kinds' in value:
        kinds = value['kinds']
        if (not isinstance(kinds, list) or not 1 <= len(kinds) <= len(KIND_EXTENSIONS)
                or any(not isinstance(kind, str) or kind not in KIND_EXTENSIONS for kind in kinds)):
            raise _Malformed('Choose a kind of file.')
        shown['kinds'] = list(dict.fromkeys(kinds))
    return shown


def clean_entry(value, members=None, *, stored=False):
    """One entry, every field checked. `stored` entries (read from the file) must already carry their id, dates
    and fingerprints; an entry from the window may leave those to this module. Returns a new dict."""
    keys = ENTRY_KEYS | {'vault_id'} if stored else ENTRY_KEYS
    if not isinstance(value, dict) or not set(value) <= keys:
        raise _Malformed('This cannot be saved as a gallery, playlist or link.')
    if value.get('type') not in TYPES:
        raise _Malformed('Choose a gallery, playlist or link.')
    entry = {}
    if 'id' in value or stored:
        if not isinstance(value.get('id'), str) or not _ID.match(value['id']):
            raise _Malformed(GONE)
        entry['id'] = value['id']
    entry['type'] = value['type']
    entry['name'] = _name(value.get('name'))
    if stored:
        for key in ('created_at', 'updated_at'):
            if not isinstance(value.get(key), str) or not _DATE.match(value[key]):
                raise _Malformed('A saved entry has lost its dates.')
            entry[key] = value[key]
    selection = entry['type'] == 'selection'
    if stored and selection:
        owner = value.get('vault_id')
        if not isinstance(owner, str) or not _VAULT_ID.fullmatch(owner):
            raise _Malformed('A selection needs its owning vault.')
        entry['vault_id'] = owner
    elif 'vault_id' in value:
        raise _Malformed('Only a selection names its owning vault.')
    if selection and {'filter', 'layout'} & set(value):
        raise _Malformed('A selection keeps an ordered list of places.')
    if 'filter' in value:
        entry['filter'] = _filter(value['filter'])
    if 'layout' in value:
        if value['layout'] not in LAYOUTS:
            raise _Malformed('Choose a gallery or a list.')
        entry['layout'] = value['layout']
    if 'items' in value:
        items = value['items']
        if not isinstance(items, list):
            raise _Malformed('Each item names its file.')
        if len(items) > MAX_ITEMS:
            raise _Malformed(f'A {WORDS[entry["type"]][0]} holds at most {MAX_ITEMS} items.')
        entry['items'] = [_item(item, None if selection else members, selection) for item in items]
        if stored and any('fingerprint' not in item for item in entry['items']):
            raise _Malformed('An item names its original by its fingerprint.')
    if selection:
        entry.setdefault('items', [])
        if stored and any('source_stamp' not in item for item in entry['items']):
            raise _Malformed('A selection item needs the identity of its original.')
    if entry['type'] == 'link' and len(entry.get('items', ())) != 2:
        raise _Malformed('A link joins two places in the sources.')
    return entry


# ---------------------------------------------------------------- the readable body

# Inline marks only: every item sits after its own list marker, so a hyphen or a full stop in a name is just text.
_MARKDOWN = re.compile(r'([\\`*_{}\[\]#<>|~])')


def _md(text):
    """A person's text inside the list, as text: Markdown punctuation escaped, line breaks made spaces, so no name,
    category or path can add a heading, a link or a list item of its own."""
    return _MARKDOWN.sub(r'\\\1', re.sub(r'[\r\n\u2028\u2029]+', ' ', str(text)))

def _kinds_words(kinds):
    words = [KIND_WORDS.get(kind, kind) for kind in kinds]
    return words[0] if len(words) == 1 else ', '.join(words[:-1]) + ' and ' + words[-1]


def _clock(seconds):
    whole = int(seconds)
    return f'{whole // 3600}:{whole // 60 % 60:02d}:{whole % 60:02d}' if whole >= 3600 else f'{whole // 60}:{whole % 60:02d}'


def _anchor(item):
    place = item.get('place') or {}
    if 'start' in place:
        return f"{_md(item['path'])} from {_clock(place['start'])} to {_clock(place['end'])}"
    if 'page' in place:
        figure = f", Figure {place['figure']}" if 'figure' in place else ''
        return f"{_md(item['path'])}, page {place['page']}{figure}"
    if 'slide' in place:
        return f"{_md(item['path'])}, slide {place['slide']}"
    return _md(item['path'])


def _summary(entry):
    shown = entry.get('filter') or {}
    what = _kinds_words(shown['kinds']) if shown.get('kinds') else 'all media'
    bits = [what + (f' in the category “{_md(shown["category"])}”' if 'category' in shown else '')] if shown or entry['type'] == 'gallery' else []
    if 'layout' in entry:
        bits.append('shown as a gallery' if entry['layout'] == 'gallery' else 'shown as a list')
    count = len(entry.get('items', ()))
    if count or entry['type'] != 'gallery':
        bits.append(f'{count} {"item" if count == 1 else "items"}')
    return ', '.join(bits)


def render_body(entries):
    """The Markdown under the front matter: a list a person can read without MultiWell."""
    lines = ['# Saved organisation', '',
             'MultiWell writes this list from the front matter above and writes it again on every save. '
             'The originals stay where they are; each item is a path in one of the vault\'s folders.', '']
    if not entries:
        lines += ['Nothing is saved yet.', '']
    for kind in TYPES:
        mine = [entry for entry in entries if entry['type'] == kind]
        if not mine:
            continue
        lines += [f'## {WORDS[kind][1].capitalize()}', '']
        for entry in mine:
            summary = _summary(entry)
            lines.append(f"- **{_md(entry['name'])}**" + (f': {summary}' if summary else ''))
            lines += [f'  {n}. {_anchor(item)}' if kind in ('playlist', 'selection') else f'  - {_anchor(item)}' for n, item in enumerate(entry.get('items', ()), 1)]
        lines.append('')
    return '\n'.join(lines)


# ---------------------------------------------------------------- the verbs

class Organisation:
    """The verbs for one vault's record folder, for the length of one call."""

    def __init__(self, store, members, refresh=None):
        self.store = store
        self.members = tuple(members)
        # The existing record-operation scope already names which vault main granted.
        self.vault = current_vault()
        self._refresh = refresh or (lambda path: None)   # after a person's categories are saved: the index row

    def _file(self):
        try:
            file = self.store.load_vault_file('selections', MAX_FILE_BYTES)
        except TooLarge:
            raise TaskError(TOO_BIG_TO_OPEN) from None
        except CorruptRecord:
            raise TaskError(UNREADABLE) from None
        except (OSError, RecordError):
            raise TaskError(NO_DISK) from None
        if file.read_only:
            raise TaskError(NEWER)
        selections = file.meta.get('saved_selections', [])
        if not isinstance(selections, list):
            raise TaskError(UNREADABLE)
        try:
            # A stored entry is checked as fully as a new one; any one that does not fit and the file is not used.
            legacy_entries = [clean_entry(entry, stored=True) for entry in file.meta.get('entries', [])]
            selections = [clean_entry(entry, stored=True) for entry in selections]
        except _Malformed:
            raise TaskError(UNREADABLE) from None
        if any(entry['type'] != 'selection' for entry in selections):
            raise TaskError(UNREADABLE)
        entries = legacy_entries + selections
        if len({entry['id'] for entry in entries}) != len(entries):
            raise TaskError(UNREADABLE)
        if _answer_bytes(entries) > MAX_FILE_BYTES:   # escaped, it would not fit the bridge
            raise TaskError(TOO_BIG_TO_OPEN)
        self._set_entries(file, entries)
        return file

    @staticmethod
    def _entries(file):
        return file.meta['entries'] + file.meta.get('saved_selections', [])

    @staticmethod
    def _set_entries(file, entries):
        file.meta['entries'] = [entry for entry in entries if entry['type'] != 'selection']
        selections = [entry for entry in entries if entry['type'] == 'selection']
        if selections or 'saved_selections' in file.meta:
            file.meta['saved_selections'] = selections

    @staticmethod
    def _revision(file, revision):
        if revision != file._base:
            raise TaskError(CHANGED)

    def _visible(self, entry):
        return entry['type'] != 'selection' or entry['vault_id'] == self.vault

    def _answer(self, file):
        entries = [{key: value for key, value in entry.items() if key != 'vault_id'}
                   for entry in self._entries(file) if self._visible(entry)]
        return {'entries': entries, 'revision': file._base}

    def _save(self, file, entries):
        self._set_entries(file, entries)
        file.body = render_body(entries)
        if len(_dump(file.meta, file.body)) > MAX_FILE_BYTES or _answer_bytes(entries, 2) > MAX_FILE_BYTES:
            raise TaskError(TOO_BIG)
        try:
            self.store.save(file)
        except ConflictError:
            raise TaskError(CHANGED) from None
        except FutureSchema:
            raise TaskError(NEWER) from None
        except RecordError as error:
            raise TaskError(TOO_BIG if 'too large' in str(error) else NO_DISK) from None
        except OSError:
            raise TaskError(NO_DISK) from None
        return self._answer(file)

    def list(self):
        """What is saved, and the revision a change must name. An absent file is no organisation, revision None."""
        file = self._file()
        answer = self._answer(file)
        selections = [entry for entry in answer['entries'] if entry['type'] == 'selection']
        if not selections:
            return answer
        stamps = {}
        for entry in selections:
            for item in entry['items']:
                path = item['path']
                if path in stamps:
                    continue
                try:
                    stamps[path] = self.selection_stamp(path) if path.split('/', 1)[0] in self.store.folders else None
                except (OSError, RecordError):
                    stamps[path] = None
        states = {entry['id']: [
            'missing' if stamps[item['path']] is None else
            'available' if stamps[item['path']] == item['source_stamp'] else 'changed'
            for item in entry['items']] for entry in selections}
        return {**answer, 'selection_states': states}

    def save(self, entry, revision):
        """Add an entry (no id) or replace the one with this id. Its id and dates are made here."""
        file = self._file()
        self._revision(file, revision)
        try:
            clean = clean_entry(entry, self.members)
        except _Malformed as error:
            raise TaskError(str(error)) from None
        entries = self._entries(file)
        at = None
        if 'id' in clean:
            at = next((n for n, old in enumerate(entries) if old['id'] == clean['id'] and self._visible(old)), None)
            if at is None:
                raise TaskError(GONE)
        if any(self._visible(old) and n != at and old['type'] == clean['type'] and old['name'].casefold() == clean['name'].casefold() for n, old in enumerate(entries)):
            raise TaskError(f'A {WORDS[clean["type"]][0]} called “{clean["name"]}” is already saved. Choose another name.')
        if at is not None and entries[at]['type'] != clean['type']:
            raise TaskError('A saved entry keeps its type. Save a new one instead.')
        try:
            if clean['type'] == 'selection':
                if not isinstance(self.vault, str) or not _VAULT_ID.fullmatch(self.vault):
                    raise _Malformed('Open a vault before saving a selection.')
                previous = entries[at]['items'] if at is not None else ()
                clean['items'] = [self._selection_item(item, previous) for item in clean['items']]
            elif 'items' in clean:
                clean['items'] = [self._fingerprinted(item) for item in clean['items']]
        except _Malformed as error:
            raise TaskError(str(error)) from None
        now = _now()
        if at is None:
            if len(entries) >= MAX_ENTRIES:
                raise TaskError(TOO_BIG)
            made = {'id': secrets.token_hex(8), 'type': clean['type'], 'name': clean['name'], 'created_at': now, 'updated_at': now} | \
                {key: clean[key] for key in ('filter', 'layout', 'items') if key in clean}
            entries.append(made)
        else:
            old = entries[at]
            entries[at] = {'id': old['id'], 'type': old['type'], 'name': clean['name'], 'created_at': old['created_at'], 'updated_at': now} | \
                {key: clean[key] for key in ('filter', 'layout', 'items') if key in clean}
            made = entries[at]
        if made['type'] == 'selection':
            made['vault_id'] = self.vault
        saved = self._save(file, entries)
        return {**saved, 'entry': {key: value for key, value in made.items() if key != 'vault_id'}}

    def selection_stamp(self, path):
        with self.store.opened(path) as (_fd, info):
            return source_stamp(info)

    def _selection_item(self, item, previous):
        # Existing references survive a move, disconnection or replacement. A new reference must
        # name a readable original in the vault, even if the caller supplies a fingerprint.
        if item in previous:
            return item
        path = item_path(item['path'], self.members)
        try:
            stamp = self.selection_stamp(path)
            if item.get('source_stamp', stamp) != stamp:
                raise _Malformed(SOURCE_CHANGED)
            fingerprint = self.store.identify(path).fingerprint
            if self.selection_stamp(path) != stamp:
                raise _Malformed(SOURCE_CHANGED)
        except (OSError, RecordError):
            raise _Malformed(SOURCE_MISSING) from None
        if item.get('fingerprint', fingerprint) != fingerprint:
            raise _Malformed(SOURCE_CHANGED)
        return item | {'fingerprint': fingerprint, 'source_stamp': stamp}

    def _fingerprinted(self, item):
        """An item keeps the fingerprint it came with; one without takes it from its record, which must exist."""
        if 'fingerprint' in item:
            return item
        try:
            record = self.store.load(item['path'])
        except (OSError, RecordError):
            record = None
        if record is None:
            raise _Malformed(f"{item['path'].split('/', 1)[-1]} has no record yet, so it cannot be kept here.")
        return {'path': item['path'], 'fingerprint': record.meta['fingerprint'], **({'place': item['place']} if 'place' in item else {})}

    def remove(self, entry_id, revision):
        file = self._file()
        self._revision(file, revision)
        entries = self._entries(file)
        kept = [entry for entry in entries if entry['id'] != entry_id or not self._visible(entry)] if isinstance(entry_id, str) else entries
        if len(kept) == len(entries):
            raise TaskError(GONE)
        return self._save(file, kept)

    def set_categories(self, path, tags, revision):
        """The person's own categories on one item: its record's person tags, and nothing else in the record.
        An item without a record gets one, if its folder is here to fingerprint the original."""
        try:
            item_path(path, self.members)
            if not isinstance(tags, list) or len(tags) > MAX_CATEGORIES:
                raise _Malformed(f'An item has at most {MAX_CATEGORIES} categories.')
            clean = list(dict.fromkeys(_category(tag, canonical=True) for tag in tags))
        except _Malformed as error:
            raise TaskError(str(error)) from None
        try:
            record = self.store.load(path)
        except FutureSchema:
            raise TaskError("This item's record was made by a newer version of MultiWell, so this version cannot change it.") from None
        except (OSError, RecordError):
            raise TaskError(RECORD_UNREADABLE) from None
        if record is None:
            if revision is not None:
                raise TaskError(RECORD_CHANGED)
            if path.split('/', 1)[0] not in self.store.folders:
                raise TaskError(FOLDER_AWAY)
            try:
                record = self.store.create(self.store.identify(path))
            except ConflictError:
                raise TaskError(RECORD_CHANGED) from None
            except (OSError, RecordError):
                raise TaskError("This item's original could not be read, so its categories were not saved.") from None
        elif revision != record._base:
            raise TaskError(RECORD_CHANGED)
        record.set_tags(clean)
        try:
            self.store.save(record)
        except ConflictError:
            raise TaskError(RECORD_CHANGED) from None
        except (OSError, RecordError):
            raise TaskError(NO_DISK) from None
        self._refresh(path)
        machine = (record.meta.get('machine') or {}).get('entries') or {}
        return {'saved': True, 'path': path, 'revision': record._base, 'tags': {'person': record.tags,
                'machine': list(dict.fromkeys(t for entry in machine.values() for t in (entry.get('active') or {}).get('tags', ())))}}

"""Person-confirmed links between a browsed source and an accompanying plain-text file.

A link names two references the running engine issued (location, item and observed
revision): a target source (picture, sound, video or document) and a text item ('.txt',
'.md', '.vtt', '.srt'). It is made only on an explicit confirmation; nothing here infers a
relationship from names, folders or proximity. Links live in this engine's memory only:
they are not remembered, they end with the engine (restart, library or runtime switch) and
with either folder's grant, and they are never evidence of what the source contains.

Both references are resolved through the location registry and opened through the
checked source handle, so a link never reaches a path the person did not grant. The text
is read as at most 512 KiB of strict UTF-8 at the revision observed when the link was
made: a changed, replaced, missing or unreadable text file is refused, not followed. Text
is returned as plain text for display; markup in it is never interpreted here.
"""
import hmac
import threading
import time

from .browse_locations import REFUSALS, BrowseError
from .browse_sources import BrowseSources

MAX_LINKS = 4096
TARGET_KINDS = {'image', 'audio', 'video', 'document'}
ORIGIN = 'associated-source-text'
NOT_LINKABLE = (415, 'Link accompanying text to a picture, recording or document.')
NOT_TEXT = (415, 'Choose a plain-text file (.txt, .md, .vtt or .srt) to link.')
SAME = (422, 'Choose a different file as the accompanying text.')
UNCONFIRMED = (422, 'Confirm the link between these two files first.')
FULL = (409, 'Too many linked texts are open. Close a folder before linking more.')
NO_LINK = (404, 'No accompanying text is linked to this source.')
TEXT_GONE = (404, 'The linked text is no longer open in MultiWell. Open its folder again and link it again.')
TEXT_CHANGED = (409, 'The linked text changed after it was linked, so MultiWell does not show it. Link it again to use the new version.')


class _Link:
    __slots__ = ('target', 'text', 'linked_at', 'remembered')

    def __init__(self, target, text, remembered=False, linked_at=None):
        self.target, self.text = target, text  # (location id, item id, revision)
        self.remembered = remembered
        self.linked_at = linked_at or time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


class TextAssociations:
    def __init__(self, registry, sources: BrowseSources, *, max_links=MAX_LINKS):
        self.registry, self.sources = registry, sources
        self._links = {}
        self._lock = threading.Lock()
        self._max = max_links

    # Links ---------------------------------------------------------------------------------
    def link(self, target, text, confirmed, *, remembered=False, linked_at=None):
        """Links `text` to `target` after an explicit confirmation; replaces an earlier link."""
        if confirmed is not True:
            raise BrowseError(*UNCONFIRMED)
        target_location, target_item = self.registry.resolve(*target)
        text_location, text_item = self.registry.resolve(*text)
        if target_item.kind not in TARGET_KINDS:
            raise BrowseError(*NOT_LINKABLE)
        if text_item.kind != 'text':
            raise BrowseError(*NOT_TEXT)
        if target_location.id == text_location.id and target_item.id == text_item.id:
            raise BrowseError(*SAME)
        # The target must still be the source that was listed, and the text must be readable
        # plain text now: a link to something that cannot be shown is refused, not stored.
        with self.registry.open_source(*target):
            pass
        self.sources.text(*text)
        key = (target_location.id, target_item.id)
        record = _Link((target_location.id, target_item.id, target_item.revision), (text_location.id, text_item.id, text_item.revision), remembered, linked_at)
        with self._lock:
            self._prune()
            if key not in self._links and len(self._links) >= self._max:
                raise BrowseError(*FULL)
            # Confirmation publishes only a pair still valid after the bounded text read.
            # Forget/unlink share this mutation lock; ended grants cannot be reinserted.
            with self.registry.open_source(*record.target), self.registry.open_source(*record.text):
                result = self._public(record, 'available')
                self._links[key] = record
                return result

    def unlink(self, target):
        target_location, target_item = self.registry.resolve(*target)
        with self._lock:
            removed = self._links.pop((target_location.id, target_item.id), None) is not None
        return {'target': self._ref(target_location.id, target_item.id, target_item.revision), 'removed': removed}

    def association(self, target):
        """The link for one target, with the text file's current availability; reads no text."""
        record = self._record(target)
        return {'target': self._ref(*record.target) if record else self._target_ref(target),
                'association': self._public(record) if record else None}

    def text(self, target):
        """The linked text at the revision observed when it was linked, as plain text."""
        record = self._record(target)
        if record is None:
            raise BrowseError(*NO_LINK)
        try:
            body = self.sources.text(*record.text)
        except BrowseError as error:
            if error.status == 404:
                raise BrowseError(*TEXT_GONE) from None
            if error.detail == REFUSALS['changed'][1]:
                raise BrowseError(*TEXT_CHANGED) from None
            raise
        # Linearize attribution after the potentially slow text read. Unlink/relink and
        # forget share this lock; neither can leave a captured, superseded record current.
        with self._lock:
            if self._links.get(record.target[:2]) is not record:
                raise BrowseError(*NO_LINK)
            with self.registry.open_source(*record.target), self.registry.open_source(*record.text):
                return {'association': self._public(record, 'available'), 'mime': 'text/plain', 'text': body['text']}

    def forget(self, location_id):
        """Drops every link that names a folder whose grant ended."""
        with self._lock:
            for key in [key for key, record in self._links.items() if location_id in (record.target[0], record.text[0])]:
                del self._links[key]

    def clear(self):
        with self._lock:
            self._links.clear()

    # Internals -----------------------------------------------------------------------------
    def _record(self, target):
        target_location, target_item = self.registry.resolve(*target)
        with self._lock:
            record = self._links.get((target_location.id, target_item.id))
        # The link belongs to the target revision it was made for; a re-listed source starts without one.
        if record is not None and not hmac.compare_digest(record.target[2], target_item.revision):
            return None
        if record is not None:
            # Discovery metadata can outlive the original. Revalidate the target too before
            # attributing linked text to it; never transfer a link to a replacement file.
            with self.registry.open_source(*record.target):
                pass
        return record

    def _target_ref(self, target):
        location, item = self.registry.resolve(*target)
        return self._ref(location.id, item.id, item.revision)

    def _prune(self):
        """Links whose folders are no longer granted cannot be resolved again; drop them."""
        for key in [key for key, record in self._links.items() if not (self._known(record.target[0]) and self._known(record.text[0]))]:
            del self._links[key]

    def _known(self, location_id):
        try:
            self.registry.state(location_id)
            return True
        except BrowseError:
            return False

    @staticmethod
    def _ref(location_id, item_id, revision):
        return {'locationId': location_id, 'itemId': item_id, 'revision': revision}

    def _availability(self, record):
        try:
            with self.registry.open_source(*record.text):
                return 'available'
        except BrowseError as error:
            return 'missing' if error.status == 404 else 'changed' if error.detail == REFUSALS['changed'][1] else 'unreadable'

    def _public(self, record, availability=None):
        text_location, text_item = None, None
        try:
            text_location, text_item = self.registry.resolve(*record.text[:2], record.text[2])
        except BrowseError:
            pass
        state = availability or (self._availability(record) if text_item is not None else 'missing')
        return {'target': self._ref(*record.target),
                'text': {**self._ref(*record.text), 'name': text_item.name if text_item else None,
                         'folder': text_item.folder if text_item else None,
                         'locationName': text_location.root.name if text_location else None},
                'origin': ORIGIN, 'confirmedBy': 'person', 'remembered': record.remembered,
                'linkedAt': record.linked_at, 'availability': state}

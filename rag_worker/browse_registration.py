"""Fixed-selection registration; canonical rows and receipt have one commit point.

Confirmation runs synchronously under the desktop writer lease. The operation is durable
before work starts. No job-status file is authoritative for this operation's outcome.
"""
from contextlib import contextmanager
import hashlib
import hmac
import io
import json
import secrets
import threading
import time
import warnings

from pydantic import BaseModel, ConfigDict, Field, StrictStr
from .browse_locations import BrowseError
from .browse_workspaces import SavedRef
from .source_handles import SourceRefused, probe_media
from .media_sources import IMAGE_FORMATS, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS


class RegistrationReviewRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    selection: list[SavedRef] = Field(min_length=1, max_length=512)


class RegistrationAuthorityRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    operationId: StrictStr = Field(pattern=r'^[0-9a-f]{32}$')
    confirmation: StrictStr = Field(pattern=r'^[0-9a-f]{64}$')


def encoded(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=True, allow_nan=False)


@contextmanager
def desktop_admission():
    from .desktop_api import manager
    from .desktop_config import DesktopError
    try:
        with manager.lock:
            if manager.busy():
                raise BrowseError(409, 'Wait for the current archive job before registering this selection.')
            manager.claim()
            yield
    except DesktopError:
        raise BrowseError(409, 'The archive writer lease is unavailable.') from None


class RegistrationOperations:
    def __init__(self, registry, *, database=None, admission=desktop_admission, ffprobe=None):
        from .storage import database as default_database
        self.registry, self.database = registry, database or default_database
        self.admission, self.ffprobe = admission, ffprobe
        self.clock = time.time
        self.checkpoint = lambda phase: None
        self._lock = threading.RLock()
        self._local = threading.local()
        self._active = set()
        self._cancel_lock = threading.Lock()
        self._cancellations, self._tokens = {}, {}

    def _schema(self, db):
        from .storage_migrations import migrate_browse_registration
        migrate_browse_registration(db)

    def _read(self, ref):
        location, item = self.registry.resolve(ref.locationId, ref.itemId, ref.revision)
        if item.kind not in ('image', 'audio', 'video'):
            raise BrowseError(415, 'Select supported pictures, sound or video for registration.')
        with self.registry.open_source(ref.locationId, ref.itemId, ref.revision) as handle:
            cancelled = getattr(self._local, "cancelled", lambda: False)
            digest = handle.sha256(cancelled)
            if item.kind == 'image':
                from PIL import Image, ImageOps
                content = handle.read_all(MAX_IMAGE_BYTES)
                with warnings.catch_warnings():
                    warnings.simplefilter('error', Image.DecompressionBombWarning)
                    with Image.open(io.BytesIO(content)) as image:
                        if image.format not in IMAGE_FORMATS or image.width * image.height > MAX_IMAGE_PIXELS:
                            raise SourceRefused('unsupported')
                        mime = IMAGE_FORMATS[image.format]
                        with ImageOps.exif_transpose(image) as oriented:
                            width, height = oriented.size
                    try:
                        with Image.open(io.BytesIO(content)) as image:
                            image.verify()
                    except SyntaxError as error:
                        raise SourceRefused('unsupported') from error
                info = dict(duration=None, has_video=0, has_audio=0, media_kind='image',
                            width=width, height=height, mime_type=mime, size_bytes=handle.size)
            else:
                result = probe_media(handle, self.ffprobe, cancelled=lambda: location.revoked or cancelled())
                duration = result['duration']
                if not duration or not (result['has_video'] or result['has_audio']):
                    raise SourceRefused('unsupported')
                from .browse_content import media_type
                mime = media_type(handle, item.kind, lambda _: result)
                info = dict(duration=duration, has_video=int(result['has_video']), has_audio=int(result['has_audio']),
                            media_kind='video' if result['has_video'] else 'audio', width=None, height=None,
                            mime_type=mime, size_bytes=handle.size)
            handle.ensure_unchanged()
        # Reopen after hashing/decoding: a renamed/replaced leaf cannot be committed using
        # only the still-open old inode. Binding bytes remain engine-private.
        with self.registry.open_source(ref.locationId, ref.itemId, ref.revision):
            pass
        binding = dict(root='/' + '/'.join(location.root.parts), device=location.root.identity[0],
                       inode=location.root.identity[1], key=location.root._key.hex(),
                       names=list(item.names), ancestors=[list(x) for x in item.ancestors], revision=item.revision)
        return dict(ref=ref.model_dump(), sha256=digest, name=item.name, info=info, binding=binding)

    def review(self, selection):
        request = RegistrationReviewRequest(selection=selection)
        refs = [tuple(ref.model_dump().values()) for ref in request.selection]
        if len(set(refs)) != len(refs):
            raise BrowseError(422, 'Select each source only once.')
        prepared, failures = [], []
        for ref in request.selection:
            try:
                prepared.append(self._read(ref))
            except (BrowseError, SourceRefused, OSError, ValueError):
                failures.append({'source': ref.model_dump(), 'reason': 'Source could not be checked safely.'})
        operation, confirmation = secrets.token_hex(16), secrets.token_hex(32)
        expires = self.clock() + 300
        with self._lock, self.database() as db:
            self._schema(db)
            db.execute('INSERT INTO import_operations VALUES(?,?,?,?,?,?,?,?,?)',
                       (operation, self.registry.epoch, hashlib.sha256(confirmation.encode()).hexdigest(),
                        expires, 'reviewed', encoded(prepared), encoded(failures), None, None))
        return {'operationId': operation, 'confirmation': confirmation, 'expiresAt': expires,
                'selection': [ref.model_dump() for ref in request.selection],
                'ready': len(prepared), 'failures': failures}

    def _row(self, db, operation):
        if not isinstance(operation, str) or len(operation) != 32 or any(c not in '0123456789abcdef' for c in operation):
            raise BrowseError(404, 'Registration operation is unavailable.')
        row = db.execute('SELECT * FROM import_operations WHERE operation_id=?', (operation,)).fetchone()
        if row is None:
            raise BrowseError(404, 'Registration operation is unavailable.')
        return row

    def _authority(self, row, confirmation):
        if not isinstance(confirmation, str) or not hmac.compare_digest(
                hashlib.sha256(confirmation.encode()).hexdigest(), row['token_hash']):
            raise BrowseError(409, 'This registration confirmation is unavailable.')

    def _public(self, row):
        if row['outcome'] is not None:
            return json.loads(row['outcome'])
        return {'operationId': row['operation_id'], 'state': row['state'], 'jobId': row['job_id'],
                'mapping': [], 'counts': {'added': 0, 'duplicates': 0, 'repaired': 0}, 'failures': json.loads(row['failures'])}

    def outcome(self, operation):
        with self._lock, self.database() as db:
            self._schema(db)
            row = self._row(db, operation)
            if row['state'] == 'admitted' and operation not in self._active:
                db.execute("UPDATE import_operations SET state='interrupted' WHERE operation_id=?", (operation,))
                row = self._row(db, operation)
            return self._public(row)

    def cancel(self, operation, confirmation):
        with self._cancel_lock:
            event = self._cancellations.get(operation)
            token = self._tokens.get(operation)
            if event is not None and isinstance(confirmation, str) and hmac.compare_digest(
                    hashlib.sha256(confirmation.encode()).hexdigest(), token):
                event.set()
        with self._lock, self.database() as db:
            self._schema(db)
            row = self._row(db, operation)
            self._authority(row, confirmation)
            if row['state'] == 'reviewed':
                db.execute("UPDATE import_operations SET state='cancelled',prepared='[]' WHERE operation_id=?", (operation,))
            return self._public(self._row(db, operation))

    def confirm(self, operation, confirmation):
        with self._lock:
            with self.database() as db:
                self._schema(db)
                row = self._row(db, operation)
                self._authority(row, confirmation)
                if row['state'] in ('committed', 'failed', 'interrupted', 'admitted'):
                    return self._public(row)
                if row['state'] != 'reviewed' or row['engine_epoch'] != self.registry.epoch or row['expires'] <= self.clock():
                    raise BrowseError(409, 'Review this selection again before registering it.')
            with self.admission():
                with self.database() as db:
                    db.execute('BEGIN IMMEDIATE')
                    row = self._row(db, operation)
                    if row['state'] != 'reviewed':
                        return self._public(row)
                    if row['engine_epoch'] != self.registry.epoch or row['expires'] <= self.clock():
                        raise BrowseError(409, 'Review this selection again before registering it.')
                    job = secrets.token_hex(16)
                    db.execute("UPDATE import_operations SET state='admitted',job_id=? WHERE operation_id=?", (job, operation))
                self._active.add(operation)
                with self._cancel_lock:
                    self._cancellations[operation] = threading.Event()
                    self._tokens[operation] = row['token_hash']
                self._local.cancelled = self._cancellations[operation].is_set
                try:
                    return self._commit(operation, row, job)
                except SourceRefused as error:
                    if error.reason != 'cancelled':
                        raise
                    with self.database() as db:
                        db.execute("UPDATE import_operations SET state='cancelled',prepared='[]' WHERE operation_id=?", (operation,))
                        return self._public(self._row(db, operation))
                finally:
                    self._local.cancelled = lambda: False
                    with self._cancel_lock:
                        self._cancellations.pop(operation, None)
                        self._tokens.pop(operation, None)
                    self._active.discard(operation)

    def _commit(self, operation, row, job):
        prepared, failed = json.loads(row['prepared']), json.loads(row['failures'])
        checked = []
        for item in prepared:
            try:
                fresh = self._read(SavedRef.model_validate(item['ref']))
                if fresh != item:
                    raise SourceRefused('changed')
                checked.append(item)
            except (BrowseError, SourceRefused, OSError, ValueError):
                failed.append({'source': item['ref'], 'reason': 'Source changed or could not be checked safely.'})
        with self._cancel_lock:
            if self._cancellations[operation].is_set():
                raise SourceRefused('cancelled')
            return self._publish(operation, job, checked, failed)

    def _publish(self, operation, job, checked, failed):
        # Cancel and commit serialize here. A cancel that reaches this lock first voids
        # the operation; a cancel after this transaction reports the committed outcome.
        with self.database() as db:
            db.execute('BEGIN IMMEDIATE')
            mapping, added, duplicates, repaired = [], 0, 0, 0
            for item in checked:
                # The last checked reopen is inside the transaction; no unchecked path read.
                ref = SavedRef.model_validate(item['ref'])
                with self.registry.open_source(ref.locationId, ref.itemId, ref.revision):
                    pass
                existing = db.execute('SELECT id,path FROM recordings WHERE sha256=? ORDER BY id LIMIT 1', (item['sha256'],)).fetchone()
                canonical = existing['id'] if existing else item['sha256'][:32]
                action = 'duplicate' if existing else 'added'
                if not existing:
                    info = item['info']
                    display = item['binding']['root'] + '/' + '/'.join(item['binding']['names'])
                    db.execute('''INSERT INTO recordings(id,title,path,sha256,duration,has_video,source_name,has_audio,
                        media_kind,width,height,mime_type,size_bytes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                        (canonical, item['name'].rsplit('.',1)[0], display, item['sha256'], info['duration'],
                         info['has_video'], item['name'], info['has_audio'], info['media_kind'], info['width'],
                         info['height'], info['mime_type'], info['size_bytes']))
                    db.execute('INSERT INTO canonical_source_bindings VALUES(?,?,?)',
                               (canonical, item['sha256'], encoded(item['binding'])))
                    added += 1
                else:
                    duplicates += 1
                    from .source_bindings import binding_for, open_bound
                    binding = binding_for(canonical, database=self.database)
                    broken = False
                    if binding is not None:
                        try:
                            with open_bound(binding):
                                pass
                        except (SourceRefused, OSError):
                            broken = True
                    else:
                        # Metadata only for a legacy source; no loose-path content read.
                        import os
                        broken = not os.path.isfile(existing['path']) or os.path.islink(existing['path'])
                    if broken:
                        display = item['binding']['root'] + '/' + '/'.join(item['binding']['names'])
                        db.execute('UPDATE recordings SET path=?,error=NULL WHERE id=?', (display, canonical))
                        db.execute('''INSERT INTO canonical_source_bindings VALUES(?,?,?)
                            ON CONFLICT(recording_id) DO UPDATE SET sha256=excluded.sha256,binding=excluded.binding''',
                            (canonical, item['sha256'], encoded(item['binding'])))
                        action = 'repaired'
                        repaired += 1
                mapping.append({'source': item['ref'], 'catalogueId': canonical, 'action': action})
            outcome = {'operationId': operation, 'state': 'committed' if mapping else 'failed', 'jobId': job,
                       'mapping': mapping, 'counts': {'added': added, 'duplicates': duplicates, 'repaired': repaired}, 'failures': failed}
            db.execute('UPDATE import_operations SET state=?,outcome=?,prepared=? WHERE operation_id=?',
                       (outcome['state'], encoded(outcome), '[]', operation))
            self.checkpoint('before_commit')
        self.checkpoint('after_commit')
        return outcome

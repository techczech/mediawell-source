"""Page-scoped use of the native task confirmation at the transport boundary."""
from dataclasses import asdict
from hashlib import sha256
import json

from . import task_ledger as ledger
from .recognition import READ_TEXT, VISION_INSTRUCTION, VISION_REVISION
from .task_models import LOCAL_ONLY, NOT_CONFIRMED, ItemFailed, ModelRefused, ModelUnavailable
from . import task_models

AMBIGUOUS = 'The server did not confirm whether it received this page or started a job. Sending again may duplicate work or charges.'
REMOTE_UNCONFIRMED = 'Remote completion or deletion could not be confirmed.'


class StopRequested(Exception):
    """The controller has closed this grant to further reading."""


def policy(vault_id):
    access = task_models.vault_access(vault_id, 'read-text-policy')
    if access.local_only or not access.revision:
        raise ModelRefused(LOCAL_ONLY)
    return access.revision


def unsolicited_location(answer):
    """These protocols use their configured origin and fixed routes, never supplied URLs."""
    locations = {'location', 'url', 'links', 'resulturl', 'statusurl', 'uploadurl', 'pollurl'}
    return isinstance(answer, dict) and any(key.lower().replace('_', '') in locations for key in answer)


def scope_for(info, page, revision):
    destination = info.read_text_destination
    if destination is None:
        raise ModelRefused(NOT_CONFIRMED)
    return json.dumps({
        'connection': asdict(destination), 'label': info.provider, 'policy': revision,
        'output': READ_TEXT, 'page': page.page_number, 'source': page.source_revision,
        'raster': page.raster_revision, 'mime': page.mime, 'size': [page.width_px, page.height_px],
        'instruction': [VISION_REVISION, sha256(VISION_INSTRUCTION.encode()).hexdigest()] if destination.instruction else None,
    }, sort_keys=True)


class PagePermit:
    """One approved raster, then only operations belonging to its provider job."""

    def __init__(self, use, request):
        self.use, self.page, self.checkpoint = use, request.page, request.checkpoint
        self.send = use.send
        self.destination = use.info.read_text_destination
        if getattr(self.send, 'row', None) is None:
            raise ModelRefused(NOT_CONFIRMED)
        self.revision = policy(use.vault_id)
        self.scope = scope_for(use.info, self.page, self.revision)
        self.check(self.destination)

    def check(self, destination):
        self.checkpoint()
        self.send.unchanged()
        row = self.send.row
        if (destination != self.destination or row['path'] != self.page.item_id
                or row['page'] != self.page.page_number or policy(self.use.vault_id) != self.revision):
            raise ModelRefused(NOT_CONFIRMED)
        slot = ledger.page_send(row, self.use.ref, self.scope)
        if slot is None:
            if ledger.send_state(row['run_id']) == 'stopping':
                raise StopRequested
            raise ModelRefused(NOT_CONFIRMED)
        return slot

    def job(self, destination):
        slot = self.check(destination)
        if slot['job_id']:
            return slot['image_id'], slot['job_id']
        if slot['sent']:
            raise ItemFailed(AMBIGUOUS)
        return None

    def upload(self, destination, raster):
        key = None
        if self.destination.vault_key:
            access = task_models.vault_access(self.use.vault_id, self.use.ref.source)
            if access.local_only:
                raise ModelRefused(LOCAL_ONLY)
            if not access.key:
                raise ModelUnavailable('The key for this service is unavailable. Check it in Settings.')
            key = access.key
        self.check(destination)
        if sha256(raster).hexdigest() != self.page.raster_revision or not ledger.advance_page_send(
                self.send.row, self.use.ref, self.scope, 'upload'):
            raise ModelRefused(NOT_CONFIRMED)
        return key

    def submit(self, destination, image_id):
        self.check(destination)
        if not ledger.advance_page_send(self.send.row, self.use.ref, self.scope, 'submit', image_id=image_id):
            raise ModelRefused(NOT_CONFIRMED)

    def bind(self, image_id, job_id):
        # Store an ID already received even if cancellation arrived during submission.
        if not ledger.advance_page_send(self.send.row, self.use.ref, self.scope, 'bind', image_id=image_id, job_id=job_id):
            raise ModelRefused(NOT_CONFIRMED)

    def follow(self, destination, image_id, job_id):
        require_job(self.check(destination), image_id, job_id)


def require_job(slot, image_id, job_id):
    if slot is None or (slot['image_id'], slot['job_id']) != (image_id, job_id):
        raise ModelRefused(NOT_CONFIRMED)

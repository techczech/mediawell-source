"""Page-scoped use of the native task confirmation at the transport boundary."""
from dataclasses import asdict
from hashlib import sha256
import ipaddress
import json
import socket
from urllib.parse import urlsplit

import httpx

from . import task_ledger as ledger
from .recognition import READ_TEXT, VISION_INSTRUCTION, VISION_REVISION
from .task_models import LOCAL_ONLY, NOT_CONFIRMED, ItemFailed, ModelRefused, ModelUnavailable
from . import task_models

AMBIGUOUS = 'The server did not confirm whether it received this page or started a job. Sending again may duplicate work or charges.'
REJECTED = 'The service refused this submission. Start a new Read text run to send the page again.'
DESTINATION_CHANGED = 'The server now resolves to a different kind of network address. Start a new Read text run to confirm where the page will go.'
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


_PRIVATE_NETWORKS = tuple(map(ipaddress.ip_network, (
    '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7',
)))


def _address_class(address):
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if ip.is_unspecified or ip.is_multicast:
        raise ValueError
    if ip.is_loopback:
        return 'loopback'
    if ip.is_link_local or any(ip in network for network in _PRIVATE_NETWORKS):
        return 'private'
    return 'public'


def resolve_destination(origin):
    """Snapshot numeric destinations separately from the configured HTTP origin."""
    parts = urlsplit(origin)
    try:
        port = parts.port or (443 if parts.scheme == 'https' else 80)
        answers = socket.getaddrinfo(parts.hostname, port, type=socket.SOCK_STREAM, proto=socket.IPPROTO_TCP)
        addresses = list(dict.fromkeys(
            socket.getnameinfo(answer[4], socket.NI_NUMERICHOST | socket.NI_NUMERICSERV)[0] for answer in answers
        ))
        classes = sorted({_address_class(address) for address in addresses})
        if classes:
            return {'addresses': addresses, 'classes': classes}
    except (ValueError, OSError):
        pass
    raise ModelRefused('MultiWell could not resolve the address for this Read text server. Check the connection and try again.')


def check_resolution(origin, approved):
    resolved = resolve_destination(origin)
    if not approved or resolved['classes'] != approved['classes']:
        raise ModelRefused(DESTINATION_CHANGED)
    return resolved['addresses']


def _pinned_request(request, address, *, has_fallback=False):
    # Only the transport sees the numeric host. HTTP Host, TLS verification,
    # the client's cookie jar and the reported origin all keep the configured name.
    extensions = request.extensions | {'sni_hostname': request.url.host}
    if has_fallback:
        # Leave time to try the other checked addresses within the exchange deadline.
        timeout = extensions['timeout']
        connect = timeout['connect']
        extensions['timeout'] = timeout | {'connect': min(connect, 0.5) if connect is not None else 0.5}
    return httpx.Request(request.method, request.url.copy_with(host=address), headers=request.headers,
                         stream=request.stream, extensions=extensions)


class ReadTextTransport(httpx.HTTPTransport):
    def __init__(self, addresses):
        super().__init__(trust_env=False)
        self.addresses = addresses

    def handle_request(self, request):
        for address in self.addresses[:-1]:
            try:
                return super().handle_request(_pinned_request(request, address, has_fallback=True))
            except (httpx.ConnectError, httpx.ConnectTimeout):
                pass  # No request was sent. Try another approved address.
        return super().handle_request(_pinned_request(request, self.addresses[-1]))


class AsyncReadTextTransport(httpx.AsyncHTTPTransport):
    def __init__(self, addresses):
        super().__init__(trust_env=False)
        self.addresses = addresses

    async def handle_async_request(self, request):
        for address in self.addresses[:-1]:
            try:
                response = await super().handle_async_request(_pinned_request(request, address, has_fallback=True))
            except (httpx.ConnectError, httpx.ConnectTimeout):
                continue
            # Subsequent operations carry session state for this same server.
            self.addresses = [address]
            return response
        address = self.addresses[-1]
        response = await super().handle_async_request(_pinned_request(request, address))
        self.addresses = [address]
        return response


def scope_for(info, page, revision, resolution):
    destination = info.read_text_destination
    if destination is None:
        raise ModelRefused(NOT_CONFIRMED)
    return json.dumps({
        'connection': asdict(destination), 'label': info.provider, 'policy': revision, 'resolution': resolution,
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
        saved = ledger.page_scope(self.send.row)
        if saved is None:
            raise ModelRefused(NOT_CONFIRMED)
        approved = json.loads(saved).get('resolution')
        self.scope = scope_for(use.info, self.page, self.revision, approved)
        self.check(self.destination)
        self.addresses = check_resolution(self.destination.origin, approved)

    def check(self, destination):
        self.checkpoint()
        self.send.unchanged()
        row = self.send.row
        if (destination != self.destination or row['path'] != self.page.item_id
                or row['page'] != self.page.page_number or policy(self.use.vault_id) != self.revision):
            raise ModelRefused(NOT_CONFIRMED)
        slot = ledger.page_send(row, self.use.ref, self.scope, state=self.send.needs)
        if slot is None:
            if ledger.send_state(row['run_id']) == 'stopping':
                raise StopRequested
            raise ModelRefused(NOT_CONFIRMED)
        return slot

    def job(self, destination):
        slot = self.check(destination)
        if slot['submission_rejected']:
            raise ItemFailed(REJECTED)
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

    def reject(self):
        # Record a definitive response even if Stop arrived while it was on the wire.
        ledger.advance_page_send(self.send.row, self.use.ref, self.scope, 'reject')

    def bind(self, image_id, job_id):
        # Store an ID already received even if cancellation arrived during submission.
        if not ledger.advance_page_send(self.send.row, self.use.ref, self.scope, 'bind', image_id=image_id, job_id=job_id):
            raise ModelRefused(NOT_CONFIRMED)

    def follow(self, destination, image_id, job_id):
        require_job(self.check(destination), image_id, job_id)


def require_job(slot, image_id, job_id):
    if slot is None or (slot['image_id'], slot['job_id']) != (image_id, job_id):
        raise ModelRefused(NOT_CONFIRMED)

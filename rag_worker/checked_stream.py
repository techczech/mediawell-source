"""Keep a checked original open for one range response, including its final check."""
import asyncio
from contextlib import suppress
from enum import Enum, auto
import sys
import threading

import anyio

from .checked_media import CHUNK, open_canonical
from .source_handles import SourceRefused

# Both checks read the whole source. Queued seeks wait without occupying a thread,
# leaving the normal thread pool available for short reads and other requests.
_checksums = anyio.CapacityLimiter(2)


class PlaybackFailure(Enum):
    REFUSED = auto()
    DISCONNECTED_BEFORE_START = auto()


async def serve_checked(recording_id, database, receive, send, send_range):
    """Run send_range(size, read, respond) with exclusive ownership of ASGI receive.

    Await read(offset, length) for at most one chunk. Send every message through
    respond. Only failures before headers need a response from the caller.
    """
    failure = None
    started = False
    disconnected = threading.Event()
    with anyio.CancelScope() as playback:
        async def listen():
            while (await receive())['type'] != 'http.disconnect':
                pass
            disconnected.set()
            playback.cancel()

        async def respond(message):
            nonlocal started
            started = True
            # A server can report disconnect as soon as it gets the last message.
            # Stop listening first so a completed range still gets its second check.
            if message['type'] == 'http.response.body' and not message.get('more_body'):
                monitor.cancel()
            await send(message)

        # Listen before waiting for a slot. Cancellation removes a queued seek and
        # the event stops an active checksum between blocks without detaching its thread.
        monitor = asyncio.create_task(listen())
        try:
            failure = await _stream(recording_id, database, disconnected, respond, send_range)
        finally:
            monitor.cancel()
            with anyio.CancelScope(shield=True), suppress(asyncio.CancelledError):
                await monitor
    if disconnected.is_set() and not started:
        return PlaybackFailure.DISCONNECTED_BEFORE_START
    return failure


async def _stream(recording_id, database, disconnected, respond, send_range):
    source = open_canonical(recording_id, database=database, cancelled=disconnected.is_set)
    try:
        handle = await anyio.to_thread.run_sync(source.__enter__, limiter=_checksums)
    except asyncio.CancelledError:
        disconnected.set()
        raise
    except (SourceRefused, OSError, ValueError):
        return PlaybackFailure.REFUSED

    async def read(offset, length):
        return await anyio.to_thread.run_sync(_read, handle, offset, length)

    exc = (None, None, None)
    try:
        await anyio.lowlevel.checkpoint_if_cancelled()
        await send_range(handle.size, read, respond)
    except BaseException:
        # Only normal exit from open_canonical should run the closing checksum.
        exc = sys.exc_info()
        raise
    finally:
        with anyio.CancelScope(shield=True):
            await anyio.to_thread.run_sync(source.__exit__, *exc, limiter=_checksums)


def _read(handle, offset, length):
    handle.ensure_unchanged()
    block = handle.read(offset, min(CHUNK, length))
    handle.ensure_unchanged()
    if not block:
        raise SourceRefused('changed')
    return block

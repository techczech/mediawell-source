"""Canonical checked streaming whose response owns the handle across disconnects."""
import asyncio
from contextlib import suppress
import re
import sys
import threading
import anyio
from fastapi.responses import Response, StreamingResponse
from .checked_media import open_canonical, CHUNK
from .source_handles import SourceRefused

# Opening and closing a source read all of it for its checksum, so few run at once. The rest wait
# their turn without holding a thread, and short reads for a recording already playing pass them.
_checksums = anyio.CapacityLimiter(2)


class CheckedPlayback(Response):
    def __init__(self, recording_id, mime, range_header=None, *, database=None):
        super().__init__()
        self.recording_id, self.mime, self.range_header, self.database = recording_id, mime, range_header, database

    async def __call__(self, scope, receive, send):
        # Listen before taking a checksum slot. A cancelled scope removes queued seeks,
        # and the event stops an active reader between blocks without abandoning its thread.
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
                # Servers also report disconnect after the last ASGI message. A
                # completed range still needs the closing checksum.
                if message['type'] == 'http.response.body' and not message.get('more_body'):
                    monitor.cancel()
                await send(message)

            monitor = asyncio.create_task(listen())
            try:
                await self._play(scope, receive, respond, disconnected)
            finally:
                monitor.cancel()
                with anyio.CancelScope(shield=True), suppress(asyncio.CancelledError):
                    await monitor
        if disconnected.is_set() and not started:
            # The HTTP middleware still expects a response when the client left before headers.
            with suppress(OSError):
                await Response(status_code=499)(scope, receive, send)

    async def _play(self, scope, receive, send, disconnected):
        with_context = open_canonical(self.recording_id, database=self.database, cancelled=disconnected.is_set)
        try:
            # Off the event loop: every other request to the engine waits for whatever runs on it.
            handle = await anyio.to_thread.run_sync(with_context.__enter__, limiter=_checksums)
        except asyncio.CancelledError:
            disconnected.set()
            raise
        except (SourceRefused, OSError, ValueError):
            if disconnected.is_set():
                return
            return await Response(status_code=409)(scope, receive, send)
        exc = (None, None, None)
        try:
            await anyio.lowlevel.checkpoint_if_cancelled()
            size = handle.size
            start, end, status = 0, size - 1, 200
            headers = {'Accept-Ranges': 'bytes', 'Content-Length': str(size)}
            if self.range_header:
                match = re.fullmatch(r'bytes=(\d*)-(\d*)', self.range_header)
                try:
                    if not match or not any(match.groups()):
                        raise ValueError()
                    left, right = match.groups()
                    if left:
                        start = int(left)
                        end = min(int(right), size-1) if right else size-1
                    else:
                        start = max(0, size-int(right))
                    if start > end or start >= size:
                        raise ValueError()
                except ValueError:
                    return await Response(status_code=416, headers={'Content-Range': f'bytes */{size}'})(scope, receive, send)
                status = 206
                headers.update({'Content-Range': f'bytes {start}-{end}/{size}', 'Content-Length': str(end-start+1)})
            def read(position):
                handle.ensure_unchanged()
                block = handle.read(position, min(CHUNK, end-position+1))
                handle.ensure_unchanged()
                if not block:
                    raise SourceRefused('changed')
                return block
            async def chunks():
                position = start
                while position <= end:
                    block = await anyio.to_thread.run_sync(read, position)
                    position += len(block)
                    yield block
            response = StreamingResponse(chunks(), status_code=status, headers=headers, media_type=self.mime)
            # We already own the ASGI receive channel, so only run the send half.
            await response.stream_response(send)
        except BaseException:
            # Unwind an interrupted stream as an exception so the context closes the
            # descriptor without running the successful stream's second checksum.
            exc = sys.exc_info()
            raise
        finally:
            with anyio.CancelScope(shield=True):
                await anyio.to_thread.run_sync(with_context.__exit__, *exc, limiter=_checksums)

"""Canonical checked streaming whose response owns the handle across disconnects."""
import re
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
        with_context = open_canonical(self.recording_id, database=self.database)
        try:
            # Off the event loop: every other request to the engine waits for whatever runs on it.
            handle = await anyio.to_thread.run_sync(with_context.__enter__, limiter=_checksums)
        except (SourceRefused, OSError, ValueError):
            return await Response(status_code=409)(scope, receive, send)
        try:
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
            await StreamingResponse(chunks(), status_code=status, headers=headers, media_type=self.mime)(scope, receive, send)
        finally:
            # Shielded: a listener who has gone must not leave the source open or unchecked.
            with anyio.CancelScope(shield=True):
                await anyio.to_thread.run_sync(with_context.__exit__, None, None, None, limiter=_checksums)

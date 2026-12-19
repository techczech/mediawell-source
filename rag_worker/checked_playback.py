"""HTTP byte ranges over checked originals."""
from contextlib import suppress
from functools import partial
import re

from fastapi.responses import Response, StreamingResponse

from .checked_stream import PlaybackFailure, serve_checked


async def _no_receive():
    return {'type': 'http.disconnect'}


class CheckedPlayback(Response):
    def __init__(self, recording_id, mime, range_header=None, *, database=None):
        super().__init__()
        self.recording_id, self.mime, self.range_header, self.database = recording_id, mime, range_header, database

    async def __call__(self, scope, receive, send):
        failure = await serve_checked(self.recording_id, self.database, receive, send, partial(self._send_range, scope))
        if failure is PlaybackFailure.REFUSED:
            await Response(status_code=409)(scope, receive, send)
        elif failure is PlaybackFailure.DISCONNECTED_BEFORE_START:
            # The middleware expects a response even if the client left before headers.
            with suppress(OSError):
                await Response(status_code=499)(scope, receive, send)

    async def _send_range(self, scope, size, read, send):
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
                response = Response(status_code=416, headers={'Content-Range': f'bytes */{size}'})
                return await response(scope, _no_receive, send)
            status = 206
            headers.update({'Content-Range': f'bytes {start}-{end}/{size}', 'Content-Length': str(end-start+1)})

        async def chunks():
            position = start
            while position <= end:
                block = await read(position, end - position + 1)
                position += len(block)
                yield block

        response = StreamingResponse(chunks(), status_code=status, headers=headers, media_type=self.mime)
        # serve_checked owns receive. Only run the send half of StreamingResponse.
        await response.stream_response(send)

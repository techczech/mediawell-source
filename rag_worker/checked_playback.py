"""Canonical checked streaming whose response owns the handle across disconnects."""
import re
from fastapi.responses import Response, StreamingResponse
from .checked_media import open_canonical, CHUNK
from .source_handles import SourceRefused


class CheckedPlayback(Response):
    def __init__(self, recording_id, mime, range_header=None, *, database=None):
        super().__init__()
        self.recording_id, self.mime, self.range_header, self.database = recording_id, mime, range_header, database

    async def __call__(self, scope, receive, send):
        with_context = open_canonical(self.recording_id, database=self.database)
        try:
            handle = with_context.__enter__()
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
            async def chunks():
                position = start
                while position <= end:
                    handle.ensure_unchanged()
                    block = handle.read(position, min(CHUNK, end-position+1))
                    handle.ensure_unchanged()
                    if not block:
                        raise SourceRefused('changed')
                    position += len(block)
                    yield block
            await StreamingResponse(chunks(), status_code=status, headers=headers, media_type=self.mime)(scope, receive, send)
        finally:
            with_context.__exit__(None, None, None)

"""What an opened browse source actually contains, before any of its bytes are returned.

The original-byte reader calls `media_type` on the checked descriptor before every range it
admits, whatever the requested offset. The file's leading structure must be one of the
supported picture, sound or video containers, consistent with the kind its name lists it
as; the MIME type returned is the detected container's, not the name's. HTML, scripts,
executables and every other content are refused because they are not on this list.

Limits, stated plainly: this is a structural check of the container header (signature and
the first box, chunk, frame or element), not a demux or decode of the whole file. A file
that starts with a valid container header and carries other bytes later (a polyglot) is
served as that media type; the response is never labelled or delivered as HTML or as an
executable. Nothing here runs a decoder, a demuxer or an external tool, and nothing opens
another file.
"""
import struct

from .source_handles import SourceRefused

HEADER_BYTES = 4096
ID3_FOLLOW_BYTES = 16
AUDIO_BRANDS = {b'M4A ', b'M4B ', b'M4P ', b'F4A ', b'F4B '}
IMAGE_BRANDS = {b'heic', b'heix', b'hevc', b'hevx', b'heim', b'heis', b'mif1', b'msf1', b'avif', b'avis', b'jpgs'}
QUICKTIME_ATOMS = {b'moov', b'mdat', b'wide', b'free', b'skip', b'pnot'}
BMP_HEADERS = {12, 16, 40, 52, 56, 64, 108, 124}


def _image(head, size):
    if head.startswith(b'\x89PNG\r\n\x1a\n'):
        if len(head) >= 24 and head[8:16] == b'\x00\x00\x00\x0dIHDR' and min(struct.unpack('>II', head[16:24])) > 0:
            return 'image/png'
        return None
    if head[:3] == b'\xff\xd8\xff' and len(head) >= 4 and (0xe0 <= head[3] <= 0xef or head[3] in (0xdb, 0xfe, 0xc0, 0xc1, 0xc2, 0xc4, 0xdd, 0xee)):
        return 'image/jpeg'
    if head[:6] in (b'GIF87a', b'GIF89a') and len(head) >= 10 and min(struct.unpack('<HH', head[6:10])) > 0:
        return 'image/gif'
    if head[:4] == b'RIFF' and head[8:12] == b'WEBP' and head[12:16] in (b'VP8 ', b'VP8L', b'VP8X'):
        return 'image/webp'
    if head[:2] == b'BM' and len(head) >= 18:
        offset, header = struct.unpack('<I', head[10:14])[0], struct.unpack('<I', head[14:18])[0]
        if header in BMP_HEADERS and 14 + header <= offset <= size:
            return 'image/bmp'
        return None
    if head[:4] in (b'II*\x00', b'MM\x00*') and len(head) >= 8:
        first = struct.unpack('<I' if head[:2] == b'II' else '>I', head[4:8])[0]
        return 'image/tiff' if 8 <= first < size else None
    if head[:4] in (b'II+\x00', b'MM\x00+') and len(head) >= 16:
        first = struct.unpack('<Q' if head[:2] == b'II' else '>Q', head[8:16])[0]
        return 'image/tiff' if 16 <= first < size else None
    return None


def _mpeg_frame(head):
    """An MPEG audio frame header (layers I-III) with no reserved field values."""
    if len(head) < 4 or head[0] != 0xff or head[1] & 0xe0 != 0xe0:
        return False
    version, layer = (head[1] >> 3) & 3, (head[1] >> 1) & 3
    bitrate, rate = head[2] >> 4, (head[2] >> 2) & 3
    return version != 1 and layer != 0 and bitrate != 0xf and rate != 3


def _adts(head):
    return len(head) >= 4 and head[0] == 0xff and head[1] & 0xf6 == 0xf0 and ((head[2] >> 2) & 0xf) < 13


def _id3_end(head):
    """Offset just after a valid ID3v2 tag at the start, else None."""
    if len(head) < 10 or head[:3] != b'ID3' or head[3] not in (2, 3, 4) or head[4] == 0xff or any(b & 0x80 for b in head[6:10]):
        return None
    length = (head[6] << 21) | (head[7] << 14) | (head[8] << 7) | head[9]
    return 10 + length + (10 if head[5] & 0x10 else 0)


def _audio(head, follow):
    """`follow` is the content just after a leading ID3 tag (or None when there is none)."""
    if follow is not None:
        if _mpeg_frame(follow):
            return 'audio/mpeg'
        if _adts(follow):
            return 'audio/aac'
        if follow[:4] == b'fLaC':
            return 'audio/flac'
        return None
    if head[:4] == b'fLaC' and len(head) >= 8 and head[4] & 0x7f == 0 and head[5:8] == b'\x00\x00\x22':
        return 'audio/flac'
    if head[:4] == b'RIFF' and head[8:12] == b'WAVE' and head[12:16] in (b'fmt ', b'JUNK', b'bext', b'LIST', b'fact', b'PAD '):
        return 'audio/wav'
    if head[:4] == b'OggS' and len(head) >= 6 and head[4] == 0 and head[5] & 0x02:
        return 'audio/ogg'
    if head[:4] == b'ADIF' or _adts(head):
        return 'audio/aac'
    if _mpeg_frame(head):
        return 'audio/mpeg'
    return None


def _iso(head, size, kind):
    """ISO base media (MP4/M4A/MOV) files, from their leading box."""
    if len(head) < 8:
        return None
    length, box = struct.unpack('>I', head[:4])[0], head[4:8]
    if box == b'ftyp':
        if not 16 <= length <= min(size, HEADER_BYTES) or len(head) < length or (length - 16) % 4:
            return None
        brands = {head[8:12]} | {head[index:index + 4] for index in range(16, length, 4)}
        if any(not all(32 <= value < 127 for value in brand) for brand in brands):
            return None
        major = head[8:12]
        if major in IMAGE_BRANDS:  # HEIF/AVIF still images are not sound or video
            return None
        if kind == 'audio':
            return 'audio/mp4'
        if major == b'qt  ':
            return 'video/quicktime'
        if major in (b'M4V ', b'M4VH', b'M4VP'):
            return 'video/x-m4v'
        return 'video/mp4' if major not in AUDIO_BRANDS else 'audio/mp4'
    if kind == 'video' and box in QUICKTIME_ATOMS and (length in (0, 1) or 8 <= length <= size):
        return 'video/quicktime'
    return None


def _ebml(head):
    """Matroska/WebM: EBML header carrying a DocType element."""
    if head[:4] != b'\x1a\x45\xdf\xa3':
        return None
    index = head.find(b'\x42\x82', 4, 64)
    if index < 0 or index + 3 > len(head):
        return None
    marker = head[index + 2]
    if marker & 0x80 == 0:
        return None
    doctype = head[index + 3:index + 3 + (marker & 0x7f)]
    return {b'webm': 'video/webm', b'matroska': 'video/x-matroska'}.get(doctype)


def _video(head, size, kind):
    if head[:4] == b'RIFF' and head[8:12] == b'AVI ' and head[12:16] == b'LIST':
        return 'video/x-msvideo'
    return _ebml(head) or _iso(head, size, kind)


def media_type(handle, kind):
    """The detected MIME type of the open source if it is supported media of `kind`; else refused.

    Reads only the source's own leading bytes through its checked descriptor (and the bytes
    just after a leading ID3 tag), never a path.
    """
    size = handle.size
    head = handle.read(0, HEADER_BYTES)
    if kind == 'image':
        mime = _image(head, size)
    elif kind == 'audio':
        follow = None
        end = _id3_end(head)
        if end is not None:
            if end + 4 > size:
                raise SourceRefused('not-media')
            follow = handle.read(end, ID3_FOLLOW_BYTES)
        mime = _audio(head, follow) or (_iso(head, size, kind) if follow is None else None)
    elif kind == 'video':
        mime = _video(head, size, kind)
    else:
        mime = None
    if mime is None:
        raise SourceRefused('not-media')
    return mime

"""What an opened browse source actually contains, before any of its bytes are returned.

The original-byte reader calls `media_type` on the checked descriptor before every range it
admits, whatever the requested offset. Two separate questions are answered:

1. Which container is this? Recognised from the file's own leading bytes alone, never from
   its name: a picture format, a sound-only format (MP3, AAC, FLAC, WAV), or a container
   that can carry sound, video or both (ISO base media: MP4/M4A/MOV; Matroska/WebM; AVI;
   Ogg).
2. Does that content match the kind the name lists it as? A picture or sound-only format
   must match directly. For a mixed container the header cannot tell, so the bounded
   descriptor probe (bundled ffprobe through the same descriptor, `probe_media`) reports
   its streams: sound requires a sound stream and no video stream (cover art is not
   video); video requires a video stream. If no probe is available, such a file is refused
   with that reason rather than guessed from its name.

3. A document is read only if it is a PDF: `%PDF-` near the start of the file (`PDF_HEADER_BYTES`,
   as PDF readers accept). Nothing is parsed here; the reader treats the bytes as untrusted.

The MIME type returned is the detected one. HTML, scripts, executables and every other
content are refused because they are not on this list.

Limits, stated plainly: this is a check of the container header plus, for mixed containers,
the probe's stream list; it is not a decode of the whole file. A file that starts with a
valid container header and carries other bytes later (a polyglot) is served as that media
type; the response is never labelled or delivered as HTML or as an executable. Nothing here
opens another file or takes a path.
"""
import struct

from .source_handles import SourceRefused

HEADER_BYTES = 4096
PDF_HEADER_BYTES = 1024
ID3_FOLLOW_BYTES = 16
HEIC_BRANDS = {b'heic', b'heix', b'hevc', b'hevx', b'heim', b'heis'}
HEIF_BRANDS = {b'mif1', b'msf1'}
IMAGE_BRANDS = HEIC_BRANDS | HEIF_BRANDS | {b'avif', b'avis', b'jpgs'}
QUICKTIME_ATOMS = {b'moov', b'mdat', b'wide', b'free', b'skip', b'pnot'}
BMP_HEADERS = {12, 16, 40, 52, 56, 64, 108, 124}
# Mixed containers: the kinds a name may list them as, and the probe's format name for each.
MIXED_KINDS = {'iso': {'audio', 'video'}, 'ebml': {'video'}, 'avi': {'video'}, 'ogg': {'audio'}}
PROBE_FORMATS = {'iso': 'mov,mp4,m4a,3gp,3g2,mj2', 'ebml': 'matroska,webm', 'avi': 'avi', 'ogg': 'ogg'}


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
    """Sound-only formats. `follow` is the content just after a leading ID3 tag (or None)."""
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
    if head[:4] == b'ADIF' or _adts(head):
        return 'audio/aac'
    if _mpeg_frame(head):
        return 'audio/mpeg'
    return None


def _iso(head, size):
    """ISO base media (MP4/M4A/MOV) from its leading box: the major brand, b'' for a legacy
    QuickTime atom without `ftyp`, else None. A brand names the container, not its streams."""
    if len(head) < 8:
        return None
    length, box = struct.unpack('>I', head[:4])[0], head[4:8]
    if box == b'ftyp':
        if not 16 <= length <= min(size, HEADER_BYTES) or len(head) < length or (length - 16) % 4:
            return None
        brands = {head[8:12]} | {head[index:index + 4] for index in range(16, length, 4)}
        if any(not all(32 <= value < 127 for value in brand) for brand in brands):
            return None
        return head[8:12]
    if box in QUICKTIME_ATOMS and (length in (0, 1) or 8 <= length <= size):
        return b''
    return None


def heif_type(content):
    """HEIC or HEIF identified by a bounded file-type box before invoking the converter."""
    brand = _iso(content[:HEADER_BYTES], len(content))
    if brand in HEIC_BRANDS:
        return 'image/heic'
    if brand in HEIF_BRANDS:
        return 'image/heif'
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


def _container(head, size, follow):
    """(family, detail) recognised from the leading bytes alone, whatever the file's name says.

    'image' and 'audio' are single-kind families (detail: MIME type). 'iso', 'ebml', 'avi'
    and 'ogg' can carry sound, video or both (detail: MIME type, or the ISO major brand).
    """
    if follow is not None:
        mime = _audio(head, follow)
        return ('audio', mime) if mime else None
    mime = _image(head, size)
    if mime:
        return 'image', mime
    if head[:4] == b'OggS' and len(head) >= 6 and head[4] == 0 and head[5] & 0x02:
        return 'ogg', 'audio/ogg'
    if head[:4] == b'RIFF' and head[8:12] == b'AVI ' and head[12:16] == b'LIST':
        return 'avi', 'video/x-msvideo'
    mime = _ebml(head)
    if mime:
        return 'ebml', mime
    brand = _iso(head, size)
    if brand is not None:
        return 'iso', brand
    mime = _audio(head, None)
    return ('audio', mime) if mime else None


def _iso_mime(brand, kind):
    if kind == 'audio':
        return 'audio/mp4'
    if brand in (b'qt  ', b''):
        return 'video/quicktime'
    if brand in (b'M4V ', b'M4VH', b'M4VP'):
        return 'video/x-m4v'
    return 'video/mp4'


def media_type(handle, kind, probe=None):
    """The detected MIME type of the open source if it is supported media of `kind`; else refused.

    Reads the source's own leading bytes through its checked descriptor (and the bytes just
    after a leading ID3 tag), never a path. `probe(handle)` reports the streams of a mixed
    container (`probe_media` result); without it such a file is refused as unconfirmed.
    """
    size = handle.size
    head = handle.read(0, HEADER_BYTES)
    if kind == 'document':
        if b'%PDF-' not in head[:PDF_HEADER_BYTES]:
            raise SourceRefused('not-pdf')
        return 'application/pdf'
    follow = None
    end = _id3_end(head)
    if end is not None:
        if end + 4 > size:
            raise SourceRefused('not-media')
        follow = handle.read(end, ID3_FOLLOW_BYTES)
    recognised = _container(head, size, follow)
    if recognised is None:
        raise SourceRefused('not-media')
    family, detail = recognised
    if family in ('image', 'audio'):
        if family != kind:
            raise SourceRefused('not-media')
        return detail
    if kind not in MIXED_KINDS[family] or (family == 'iso' and detail in IMAGE_BRANDS):
        raise SourceRefused('not-media')  # e.g. Matroska named as sound, HEIF/AVIF stills
    if probe is None:
        raise SourceRefused('unconfirmed')
    try:
        streams = probe(handle)
    except SourceRefused as error:
        if error.reason == 'unsupported':
            raise SourceRefused('not-media') from None
        raise
    if streams.get('format') != PROBE_FORMATS[family]:
        raise SourceRefused('not-media')
    matches = streams['has_audio'] and not streams['has_video'] if kind == 'audio' else streams['has_video']
    if not matches:
        raise SourceRefused('wrong-kind')
    accept = getattr(probe, 'accept', None)
    if accept is not None:
        accept(streams)  # only a validated, accepted result is ever remembered
    return _iso_mime(detail, kind) if family == 'iso' else detail

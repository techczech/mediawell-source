"""Timed speech kept as plain WebVTT in the existing transcript field."""
import re

HEADER = 'WEBVTT\n\n'
STAMP = r'([0-9]{2,3}):([0-5][0-9]):([0-5][0-9])\.([0-9]{3})'
TIMING = re.compile(f'{STAMP} --> {STAMP}')
# Cue-like spoken words would be parsed as a timing line by the recording screen.
_TIMING_LINE = re.compile(r'^(?:[0-9]{1,3}:)?[0-9]{1,2}:[0-9]{2}(?:[.,][0-9]{1,3})?\s+--> ')
_CONTROL_TEXT = re.compile(r'[\x00-\x1f\x7f-\x9f\ud800-\udfff]')
_MAX_STAMP_MS = 1000 * 3600 * 1000 - 1
MAX_TEXT = 512 * 1024


def _stamp(seconds):
    return _stamp_ms(round(seconds * 1000))


def _stamp_ms(milliseconds):
    whole, ms = divmod(milliseconds, 1000)
    minutes, second = divmod(whole, 60)
    hours, minute = divmod(minutes, 60)
    return f'{hours:02d}:{minute:02d}:{second:02d}.{ms:03d}'


def _seconds(values):
    hours, minutes, seconds, ms = map(int, values)
    return (hours * 3600 + minutes * 60 + seconds) + ms / 1000


def cues_of(text):
    """Read the app's one-line cues. Other transcript text remains searchable as before."""
    if not text.startswith(HEADER):
        return []
    cues = []
    for block in text[len(HEADER):].strip().split('\n\n'):
        stamp, _, words = block.partition('\n')
        matched = TIMING.fullmatch(stamp)
        if matched is None or not words.strip() or '\n' in words:
            return []
        start = _seconds(matched.groups()[:4])
        end = _seconds(matched.groups()[4:])
        if end <= start or cues and start < cues[-1]['start']:
            return []
        cues.append({'start': start, 'end': end, 'text': words})
    return cues


def legacy_vtt(cues):
    """Encode validated legacy cues in the same one-line format as native transcription."""
    if not isinstance(cues, list) or not cues:
        raise ValueError('at least one timed cue is required')
    lines, total = [], len(HEADER)
    previous, latest_end = -1, 0
    for number, cue in enumerate(cues, 1):
        if not isinstance(cue, dict):
            raise ValueError(f'cue {number} must be an object')
        start, end, words = (cue.get(key) for key in ('start', 'end', 'text'))
        if not all(type(value) in (float, int) and 0 <= value <= _MAX_STAMP_MS / 1000 for value in (start, end)):
            raise ValueError(f'cue {number} has invalid timestamps')
        start_ms, end_ms = round(start * 1000), round(end * 1000)
        if start < previous or end_ms <= start_ms:
            raise ValueError(f'cue {number} is out of order or has no duration')
        words = ' '.join(words.split()) if isinstance(words, str) else ''
        if not words or _CONTROL_TEXT.search(words) or _TIMING_LINE.match(words):
            raise ValueError(f'cue {number} has invalid text')
        line = f'{_stamp_ms(start_ms)} --> {_stamp_ms(end_ms)}\n{words}\n'
        total += len(line.encode('utf-8')) + bool(lines)
        if total > MAX_TEXT:
            raise ValueError('the timed transcript exceeds 512 KiB')
        lines.append(line)
        previous, latest_end = start, max(latest_end, end_ms)
    return HEADER + '\n'.join(lines), latest_end


def transcribe(job, decoder):
    from .checked_media import waveform_at
    from .checked_transcription import windowed
    from .ingestion import chunk_cues
    from .task_input import open_video
    from .task_models import ItemFailed

    def check():
        job.halt()
        return False

    with open_video(job.store, job.identity) as recording:
        if not recording.has_audio:
            raise ItemFailed('This recording has no audio track to transcribe.')

        def read(**window):
            return waveform_at(recording.handle, **window)

        cues = windowed(recording.duration, read, decoder, cancelled=check)
        recording.handle.ensure_unchanged()
    chunks = chunk_cues(cues, recording.duration, target=12.0, tokenised=True)
    lines = [f"{_stamp(cue['start'])} --> {_stamp(cue['end'])}\n{' '.join(cue['text'].split())}"
             for cue in chunks if cue['text'].strip()]
    if not lines:
        raise ItemFailed('Parakeet did not find speech in this recording.')
    text = HEADER + '\n\n'.join(lines) + '\n'
    if len(text) > MAX_TEXT:
        raise ItemFailed('This transcript is too long to keep in one record.')
    return text

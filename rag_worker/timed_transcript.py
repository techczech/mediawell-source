"""Timed speech kept as plain WebVTT in the existing transcript field."""
import re

HEADER = 'WEBVTT\n\n'
STAMP = r'([0-9]{2,3}):([0-5][0-9]):([0-5][0-9])\.([0-9]{3})'
TIMING = re.compile(f'{STAMP} --> {STAMP}')
MAX_TEXT = 512 * 1024


def _stamp(seconds):
    whole, ms = divmod(round(seconds * 1000), 1000)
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

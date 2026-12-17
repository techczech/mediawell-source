"""Checked canonical PCM transcription; heavy providers are imported only on use."""
from contextlib import contextmanager
import io
import math
import struct
import wave

from .source_bindings import binding_for, still_bound
from .source_handles import SourceRefused


def recording_binding(recording):
    if 'id' in recording.keys():
        return binding_for(recording['id'])
    binding = binding_for(path=recording['path'], expected_sha=recording['sha256'] if 'sha256' in recording.keys() else None)
    if binding is not None:
        # Bound originals require canonical identity; path-only compatibility is
        # exclusively for legacy unbound callers.
        raise SourceRefused('ambiguous')
    return None


def poll(cancelled):
    if cancelled and cancelled():
        raise SourceRefused('cancelled')


@contextmanager
def source_check(recording, cancelled=None):
    """Yields the open checked handle, or None for a legacy source without a binding."""
    from .checked_media import open_canonical
    poll(cancelled)
    binding = recording_binding(recording)
    if binding is None:
        yield None
    else:
        if binding[0] != recording['sha256']:
            raise SourceRefused('changed')
        with open_canonical(recording['id']) as handle:
            yield handle
            poll(cancelled)
    poll(cancelled)


def pcm_tokens(model, pcm):
    # Locked parakeet-mlx 0.5.3 filename wrapper uses exactly this seam.
    import numpy as np
    import mlx.core as mx
    from parakeet_mlx.audio import get_logmel
    from parakeet_mlx.parakeet import DecodingConfig
    audio = np.frombuffer(pcm, dtype='<f4')
    if not np.isfinite(audio).all() or len(audio) < model.preprocessor_config.hop_length:
        raise SourceRefused('unsupported')
    if model.preprocessor_config.sample_rate != 16000:
        raise SourceRefused('unsupported')
    mel = get_logmel(mx.array(audio, dtype=mx.float32), model.preprocessor_config)
    return model.generate(mel, decoding_config=DecodingConfig())[0].tokens


def wav_bytes(pcm):
    output = io.BytesIO()
    samples = bytearray()
    for (value,) in struct.iter_unpack('<f', pcm):
        if not math.isfinite(value):
            raise SourceRefused('unsupported')
        samples.extend(struct.pack('<h', max(-32768, min(32767, round(value * 32768)))))
    with wave.open(output, 'wb') as stream:
        stream.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        stream.writeframes(samples)
    return output.getvalue()


def transcribe(recording, decode, *, overlap=15, cancelled=None, remote=False):
    """Transcribe from one open handle. source_check hashes the whole source before the first window
    and after the last, so no cue from a changed source is returned. With `remote`, `decode` sends the
    audio away, so the source is also hashed after each window is read and before it is sent."""
    from .checked_media import waveform_at
    with source_check(recording, cancelled) as handle:
        if handle is None:
            raise SourceRefused('unavailable')

        def read(**window):
            # Without reading the file: the binding must still name this revision at its path.
            binding = recording_binding(recording)
            if binding is None or binding[0] != recording['sha256'] or not still_bound(binding):
                raise SourceRefused('changed')
            pcm = waveform_at(handle, **window)
            if remote and handle.sha256(cancelled) != recording['sha256']:
                raise SourceRefused('changed')
            return pcm

        return windowed(float(recording['duration']), read, decode, overlap=overlap, cancelled=cancelled)


def windowed(duration, read, decode, *, overlap=15, cancelled=None):
    """Decode overlapping PCM windows and keep each word in exactly one window."""
    if not math.isfinite(duration) or duration <= 0:
        raise SourceRefused('unsupported')
    cues = []
    start = 0.0
    while start < duration:
        poll(cancelled)
        length = min(120, duration - start)
        pcm = read(start=start, duration=length, cancelled=cancelled, allow_empty=True)
        if not pcm:
            if start == 0:
                raise SourceRefused('unsupported')
            # A container can outlast its audio track. Prior PCM has already been processed.
            break
        actual = len(pcm) / (16000 * 4)
        rows = decode(pcm)
        poll(cancelled)
        # Midpoint ownership splits the overlap once, independent of punctuation
        # or repeated words. Provider timestamps are local to each decoded window.
        left = start + (overlap / 2 if start else 0)
        right = start + length - (overlap / 2 if start + length < duration else 0)
        for row in rows:
            a, b, text = float(row['start']), float(row['end']), row['text']
            if not math.isfinite(a) or not math.isfinite(b) or not 0 <= a <= b <= min(length, actual) + .001 or not isinstance(text, str):
                raise SourceRefused('unsupported')
            midpoint = start + (a + b) / 2
            if left <= midpoint and (midpoint < right or start + length >= duration):
                cues.append(dict(start=start+a, end=min(duration,start+b), text=text))
        if start + length >= duration:
            break
        start += 120 - overlap
    return sorted(cues, key=lambda cue: (cue['start'], cue['end']))

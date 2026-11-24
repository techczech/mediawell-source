"""Synthetic inference only; loaded exclusively by the owned interface runner."""
import os
import pathlib
import queue
import sysconfig
assert os.environ['SESSION_SEARCH_DESKTOP'] == '1'
assert pathlib.Path(os.environ['SESSION_SEARCH_DATA']).is_absolute()
assert pathlib.Path(queue.__file__).resolve() == pathlib.Path(sysconfig.get_path('stdlib')).resolve() / 'queue.py'
owned = pathlib.Path(__file__).resolve().parents[4] / '.build' / 'ticket06'
assert any(pathlib.Path(os.environ['SESSION_SEARCH_DATA']).resolve().is_relative_to(owned / name) for name in ('interface', 'panel-qualification', 'registration-journey'))
import time
import numpy as np
from rag_worker import embeddings, desktop_jobs, desktop_inference, checked_transcription
# Readiness is synthetic. Source, route, epoch, consent, selection and admission checks remain real.
desktop_jobs.require_models = lambda *args, **kwargs: None
desktop_inference.test_connection = lambda *args, **kwargs: {'ok': True}
def encode(items, **kwargs):
    time.sleep(.15)
    return np.stack([np.ones(768, dtype=np.float32) / np.sqrt(768) for _ in items])
embeddings.encode = encode
def transcribe(recording, cancelled=None):
    return checked_transcription.transcribe(recording, lambda pcm: [dict(start=0,end=1.5,text='synthetic tone')], cancelled=cancelled)
desktop_inference.local_checked_transcribe = transcribe

# Match the synthetic require_models admission above in the public task projection.
from rag_worker import desktop_models
_original_model_state = desktop_models.model_state
def _synthetic_model_state(key):
    return {**_original_model_state(key), 'status': 'ready', 'packages_ready': True}
desktop_models.model_state = _synthetic_model_state

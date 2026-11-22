"""Opt-in live Read text with existing MLX weights. Never downloads a checkpoint.

Set MULTIWELL_MLX_OCR_PATH to a snapshot of PaddleOCR-VL-4bit. For another
qualified checkpoint, also set MULTIWELL_MLX_OCR_REPO to its Hugging Face ID.
"""
import os
from pathlib import Path
import unittest
from unittest import mock

from PIL import Image, ImageDraw, ImageFont

from rag_worker import mlx_recognition, recognition_models
from tests.test_task_runner import Base, ONE, spec

SNAPSHOT = os.environ.get('MULTIWELL_MLX_OCR_PATH')


@unittest.skipUnless(SNAPSHOT, 'MLX recognition live check needs an existing snapshot')
class MLXRecognitionLiveTests(Base):
    def test_local_model_reads_and_saves_synthetic_photo(self):
        snapshot = Path(SNAPSHOT).resolve(strict=True)
        repo = os.environ.get('MULTIWELL_MLX_OCR_REPO', recognition_models.SUGGESTIONS[0][0])
        revision = next(rev for model, rev, _ in recognition_models.SUGGESTIONS if model == repo)
        key = recognition_models._key(repo, revision)
        photo = self.one / 'sign.png'
        image = Image.new('RGB', (640, 220), '#fffdfa')
        draw = ImageDraw.Draw(image)
        draw.text((36, 38), 'AMBER LIGHTHOUSE\nPAPER BOAT', fill='black', font=ImageFont.load_default(size=45), spacing=12)
        image.save(photo)
        original = photo.read_bytes()
        path = f'{ONE}/{photo.name}'
        row = {'id': key, 'repo': repo, 'name': repo.split('/')[1], 'revision': revision}
        with mock.patch.object(recognition_models, 'catalogue', return_value={key: row}), \
                mock.patch.object(recognition_models, 'path_of', return_value=str(snapshot)), \
                mock.patch('rag_worker.storage.DATA', self.base_path):
            task = self.verb('create', spec=spec(name='Read synthetic sign', scope={'type': 'item', 'path': path},
                             output={'kind': 'read_text'}, model={'source': mlx_recognition.SOURCE, 'id': key}))
            run = self.verb('sample', taskId=task['id'])
            settled = self.work()
            sample = self.verb('sampleResults', runId=run['runId'])
            self.assertEqual(settled['done'], 1, sample['items'][0]['reason'])
            self.verb('acceptSample', runId=run['runId'])
        entry = self.store().load(path).machine_entry('read_text')['active']
        self.assertIn('AMBER LIGHTHOUSE', entry['text'].upper())
        self.assertIn('PAPER BOAT', entry['text'].upper())
        self.assertEqual(entry['recognition']['model_version'], revision)
        self.assertEqual(photo.read_bytes(), original)

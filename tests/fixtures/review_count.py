"""Write synthetic canonical records for Review acceptance and timing fixtures."""
from hashlib import sha256
from io import BytesIO

from PIL import Image

from rag_worker.vault_record import SCHEMA_VERSION, _dump


def seed_records(record_root, originals, folder, records, pending, task):
    """Every record has a tiny original, and the pending subset holds legacy inline readings."""
    image = BytesIO()
    Image.new('RGB', (8, 8), 'white').save(image, format='PNG')
    pixels = image.getvalue()
    digest = sha256(pixels).hexdigest()
    record_folder = record_root / folder
    record_folder.mkdir(exist_ok=True)
    first = min(20, pending)
    last = records - (pending - first)
    for ordinal in range(records):
        name = f'Z-review-{ordinal:06}.png'
        meta = {'schema_version': SCHEMA_VERSION, 'path': f'{folder}/{name}',
                'kind': 'image', 'fingerprint': digest}
        if ordinal < first or ordinal >= last:
            meta['proposals'] = [{
                'id': f'{ordinal:064x}', 'field': 'read_text', 'text': 'A synthetic reading.',
                'state': 'pending', 'model': 'Fixture reader', 'task': task,
                'instruction_version': f'{task}.1', 'input_digest': digest,
                'generated_at': '2026-01-01T00:00:00Z',
                'recognition': {'source_revision': digest, 'page': None},
            }]
        with (originals / name).open('xb') as original:
            original.write(pixels)
        with (record_folder / f'{name}.md').open('xb') as record:
            record.write(_dump(meta, ''))

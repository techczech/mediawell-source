"""Offline recognition over a locally installed MLX-VLM checkpoint."""
from importlib.metadata import version
import json
import os
from pathlib import Path
import re
import shutil

from . import recognition_models
from .desktop_config import DesktopError
from .desktop_models import require_packages
from .recognition import PAGE_TOKENS, READ_TEXT, VISION_INSTRUCTION, VISION_REVISION, recognition_result
from .task_models import (
    THIS_MAC, ItemFailed, ModelInfo, ModelRef, ModelRefused, ModelUnavailable, _private_folder,
    item_pictures, local_pictures,
)

SOURCE = 'mlx-recognition'
PROMPTS = {'paddleocr_vl': 'OCR:', 'deepseekocr': 'Free OCR.', 'dots_ocr': 'Extract the text content from this image.',
           'glm_ocr': 'Text Recognition:'}


def read_photo(snapshot, repo, picture):
    """Return generated text, completeness and the instruction identity.

    Only compiled-in architectures may load. MLX-VLM's model_file hook is independent of
    Transformers' trust_remote_code option.
    """
    with (Path(snapshot) / 'config.json').open('rb') as stream:
        config = json.loads(stream.read(4 * 1024 * 1024))
    family = config.get('model_type')
    if (not isinstance(family, str) or not re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', family)
            or config.get('model_file')):
        raise ItemFailed('Choose an MLX model that uses a built-in architecture.')
    lighton = family == 'mistral3' and repo.split('/')[-1].lower().startswith('lightonocr-')
    is_engine = lighton or family in PROMPTS
    prompt = '' if lighton else PROMPTS.get(family, VISION_INSTRUCTION)
    revision = ('lightonocr-text-1' if lighton else f'{family}-text-1') if is_engine else VISION_REVISION

    os.environ['HF_HUB_OFFLINE'] = '1'
    os.environ['TRANSFORMERS_OFFLINE'] = '1'
    from huggingface_hub import constants
    constants.HF_HUB_OFFLINE = True  # readiness may already have imported the Hub in this worker
    from mlx_vlm import generate, load
    from mlx_vlm.prompt_utils import apply_chat_template
    from mlx_vlm.utils import prepare_inputs, should_add_special_tokens

    model, processor = load(str(snapshot), trust_remote_code=False, local_files_only=True)
    if family == 'paddleocr_vl' and version('mlx-vlm') == '0.7.8':
        _batch_paddle_patches(model)
    if lighton:
        index = model.config.image_token_index
        token = processor.tokenizer.convert_ids_to_tokens(index)
        if token != '<|image_pad|>':
            raise ItemFailed('This LightOnOCR model uses a different image token. Choose a compatible checkpoint.')
        processor.image_token, processor.image_token_id = token, index
    formatted = apply_chat_template(processor, model.config, prompt, num_images=1)
    if lighton:
        formatted = formatted.replace(r'\n', '\n')
    inputs = prepare_inputs(processor, images=[str(picture)], prompts=formatted,
                            image_token_index=getattr(model.config, 'image_token_index', None),
                            add_special_tokens=should_add_special_tokens(model.config.model_type, processor))
    # Use the expanded image tokens as well as the prompt. LightOnOCR and DeepSeek-OCR
    # have 8192 positions in total, while other qualified models have more.
    max_tokens = _output_budget(config, inputs['input_ids'].shape[-1])
    mask = inputs.pop('attention_mask', None)
    result = generate(model, processor, formatted, max_tokens=max_tokens, temperature=0.0, verbose=False,
                      mask=mask, **inputs)
    cut = result.finish_reason != 'stop'
    return result.text, cut, ('engine' if is_engine else 'vision_transcription'), revision


def _output_budget(config, prompt_tokens):
    text = config.get('text_config') or config.get('language_config')
    context = text.get('max_position_embeddings') if isinstance(text, dict) else None
    if type(context) is not int or context <= 0:
        context = config.get('max_position_embeddings')
    if type(context) is not int or context <= 0:
        return PAGE_TOKENS
    available = context - prompt_tokens
    if available <= 0:
        raise ItemFailed('The picture fills this model’s context. Try a smaller picture or another model.')
    return min(PAGE_TOKENS, available)


def _batch_paddle_patches(model):
    """MLX-VLM 0.7.8 expects a batch axis on the processor's packed patches."""
    from mlx.core import expand_dims

    embeddings = model.get_input_embeddings

    def with_batch(input_ids, pixel_values=None, **kwargs):
        if pixel_values is not None and pixel_values.ndim == 4:
            pixel_values = expand_dims(pixel_values, axis=0)
        return embeddings(input_ids, pixel_values=pixel_values, **kwargs)

    model.get_input_embeddings = with_batch


class MLXRecognitionSource:
    def listing(self, vault_id):
        return [ModelRef(SOURCE, key) for key in recognition_models.catalogue()]

    def info(self, ref):
        try:
            row = recognition_models.lookup(ref.id)
        except DesktopError as error:
            raise ModelRefused(str(error)) from None
        return ModelInfo(row['name'], frozenset({'image'}), THIS_MAC, pictures=local_pictures(),
                         outputs=frozenset({READ_TEXT}), packages_ready=self._packages_ready(), recognition_version=row['revision'])

    @staticmethod
    def _packages_ready():
        try:
            require_packages('generation')
        except DesktopError:
            return False
        return True

    def ready(self, ref):
        try:
            row = recognition_models.lookup(ref.id)
        except DesktopError as error:
            return str(error)
        if not self._packages_ready():
            return 'Prepare the local MLX packages for this task.'
        try:
            recognition_models.path_of(row)
        except Exception:
            return 'Download this Read text model in Models, then try again.'
        return None

    def call(self, ref, request):
        row = recognition_models.lookup(ref.id)
        try:
            snapshot = recognition_models.path_of(row)
        except Exception:
            raise ModelUnavailable('Download this Read text model in Models, then try again.') from None
        picture, = item_pictures(request)
        folder = _private_folder('task')
        try:
            path = Path(folder) / f'image{picture.suffix}'
            path.write_bytes(picture.data)
            try:
                text, cut, method, instruction = read_photo(snapshot, row['repo'], path)
            except ItemFailed:
                raise
            except Exception:
                raise ItemFailed('MLX could not read this picture with the selected checkpoint. Try another model.') from None
        finally:
            shutil.rmtree(folder)
        return recognition_result(request, text, engine='MLX-VLM', engine_version=version('mlx-vlm'),
                                  model_id=row['repo'], model_name=row['name'], model_version=row['revision'],
                                  method=method, instruction_revision=instruction, truncated=cut)

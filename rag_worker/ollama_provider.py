"""Installed Ollama generation only. No pulls, remote models, tools or capability assumptions."""
import re
from .desktop_config import DesktopError
from .local_vision import forwarding
from .inference_http import request_json, packed_image, validate_prompt


def local_identity(wanted, row, details):
    if (forwarding(row, details) or
            'cloud' in wanted.lower() or type(row.get('size')) is not int or row['size'] <= 0):
        raise DesktopError('This Ollama model delegates to another server or cloud. Choose an installed model on your selected server.')
    raw = row.get('digest', '')
    digest = raw.removeprefix('sha256:') if isinstance(raw, str) else ''
    if not re.fullmatch('[a-f0-9]{64}', digest):
        raise DesktopError('Ollama did not provide a valid model identity. Choose an installed model and test again.')
    return digest


def context_length(info):
    arch = info.get('general.architecture') if isinstance(info, dict) else None
    context = info.get(f'{arch}.context_length') if isinstance(arch, str) else None
    if type(context) is not int or not 2048 <= context <= 16 * 1024 * 1024:
        raise DesktopError('Ollama did not declare a usable context limit for this model.')
    return context


def metadata(client, route):
    models = request_json(client, 'GET', '/api/tags').get('models')
    if not isinstance(models, list) or len(models) > 10000:
        raise DesktopError('Ollama returned invalid model metadata. Test an installed model again.')
    wanted = route['model'] if ':' in route['model'].split('/')[-1] else route['model'] + ':latest'
    matches = [row for row in models if isinstance(row, dict) and row.get('name', row.get('model')) == wanted]
    if len(matches) != 1:
        raise DesktopError('The selected Ollama model is unavailable. Install it on your server or choose an installed model.')
    row = matches[0]
    details = request_json(client, 'POST', '/api/show', {'model': wanted, 'verbose': False}, limit=4 * 1024 * 1024)
    digest = local_identity(wanted, row, details)
    if route.get('digest') and route['digest'] != digest:
        raise DesktopError('Ollama model identity changed. Turn off generation consent, test and pin the model again.')
    caps = details.get('capabilities')
    info = details.get('model_info')
    if not isinstance(caps, list) or not all(isinstance(c, str) for c in caps) or 'completion' not in caps or not isinstance(info, dict):
        raise DesktopError('This Ollama model does not advertise generation support. Choose a completion model.')
    return dict(model=wanted, digest=digest, context_length=min(context_length(info), 32768), output_limit=1800,
                capabilities=['generation'] + (['vision'] if 'vision' in caps else []),
                unsupported=['transcription', 'embedding'])


def generate(client, route, prompt, images):
    validate_prompt(prompt, images)
    info = metadata(client, route)
    if images and 'vision' not in info['capabilities']:
        raise DesktopError('The selected Ollama model has no vision capability. Choose a vision model or explicitly turn off source frames in Search and answers.')
    # Conservative UTF-8-byte token bound with template/image reserves. Reject rather
    # than guess a tokenizer or silently truncate supplied evidence on the server.
    needed = sum(len(row['content'].encode()) for row in prompt) + len(images) * 4096 + 1024
    if needed + info['output_limit'] > info['context_length']:
        raise DesktopError('Selected evidence exceeds this Ollama context limit. Reduce the evidence or choose a larger context model.')
    messages = [dict(row) for row in prompt]
    if images:
        if messages[-1]['role'] != 'user':
            raise DesktopError('Images require a user evidence message.')
        messages[-1]['images'] = [packed_image(image) for image in images]
    body = request_json(client, 'POST', '/api/chat', dict(model=info['model'], messages=messages,
        stream=False, truncate=False, shift=False, options=dict(num_ctx=info['context_length'], num_predict=1800, temperature=0.1)))
    message = body.get('message')
    if (body.get('model') != info['model'] or body.get('done') is not True or
            body.get('remote_host') or body.get('remote_model') or not isinstance(message, dict) or
            message.get('role') != 'assistant' or message.get('tool_calls') or
            not isinstance(message.get('content'), str) or not message['content'].strip() or
            body.get('done_reason') not in {'stop', 'length'} or
            type(body.get('prompt_eval_count')) is not int or body['prompt_eval_count'] < 1 or
            type(body.get('eval_count')) is not int or not 0 <= body['eval_count'] <= 1800 or
            body['prompt_eval_count'] + body['eval_count'] > info['context_length']):
        raise DesktopError('Ollama returned an incomplete answer, wrong model or invalid output limits. Test the model and retry.')
    # A tag can change while a request is running. Do not accept a result as pinned
    # evidence if its manifest changed across the operation.
    metadata(client, route | {'digest': info['digest']})
    return dict(text=message['content'], truncated=body['done_reason'] == 'length',
                model=info['model'], model_identity=info['digest'], destination=route['url'])

"""Role resolution and transfer authority. Legacy routes retain their original meaning."""
from .desktop_config import DEFAULTS, DesktopError, normalise_worker_address

ROLES = ('transcription', 'embedding', 'generation')
ROLE_DEFAULTS = {**{role + '_route': 'inherit' for role in ROLES},
                 **{role + '_consent': False for role in ROLES},
                 'ollama_url': '', 'ollama_model': '', 'ollama_digest': '', 'ollama_token': ''}
TRANSFERS = {
    'transcription': ['normalised mono 16 kHz PCM audio segments (up to 120 seconds)'],
    'embedding': ['transcript text and source titles', 'query text', 'sampled frames and normalised still images'],
    'generation': ['generation prompt including query and selected transcript evidence and titles',
                   'selected sampled frames and normalised still images when included'],
}


def route_for(value, role, transfer=False):
    if role not in ROLES:
        raise DesktopError('Choose a recognised inference role.')
    value = DEFAULTS | ROLE_DEFAULTS | value
    selected = value[role + '_route']
    provider = ('worker' if value['inference_mode'] == 'remote' else 'local') if selected == 'inherit' else selected
    if provider not in {'local', 'worker', 'ollama'}:
        raise DesktopError('Choose a supported role destination in Settings.')
    if provider == 'ollama' and role != 'generation':
        raise DesktopError('Ollama transcription and compatible multimodal embeddings are unsupported in this preview. Choose this Mac or a matching worker.')
    consent = value['remote_consent'] if selected == 'inherit' else value[role + '_consent']
    route = dict(role=role, provider=provider, consent=consent, transfers=TRANSFERS[role] if provider != 'local' else [],
                 capabilities=([role] + (['vision'] if role != 'transcription' else [])) if provider != 'ollama' else [],
                 status='managed-model' if provider == 'local' else 'verify-connection')
    if provider == 'local':
        return route
    prefix = 'remote' if provider == 'worker' else 'ollama'
    route.update(url=normalise_worker_address(value[prefix + '_url']), token=value[prefix + '_token'])
    if not route['url']:
        raise DesktopError('Enter the selected role server address in Inference settings.')
    if provider == 'worker' and not route['token']:
        raise DesktopError('Add the credential for this worker in Accounts and keys.')
    if provider == 'ollama':
        model, digest = value['ollama_model'], value['ollama_digest']
        if not isinstance(model, str) or not model or len(model) > 256 or any(c.isspace() for c in model):
            raise DesktopError('Enter an installed Ollama model name including its tag, then test the connection.')
        route.update(model=model, digest=digest, status='pinned; verified again before generation' if digest else 'test-and-pin-required')
        if transfer and not digest:
            raise DesktopError('Test the Ollama model and pin its identity before allowing transfers.')
    if transfer and not consent:
        raise DesktopError('Transfer consent is required for this role and destination. Review Inference settings.')
    return route


def public_routes(value):
    result = {}
    for role in ROLES:
        try:
            result[role] = {k: v for k, v in route_for(value, role).items() if k != 'token'}
        except DesktopError as exc:
            result[role] = {'provider': value.get(role + '_route', 'inherit'), 'error': str(exc), 'transfers': TRANSFERS[role]}
    return result

"""The judgement protocol at the generator seam.

Recorded raw responses of the pinned local model (synthetic teaching media) are kept as a
fixture; mlx_vlm is replaced by labelled stand-ins here, the real model runs in the packaged
model journey. Schema-constrained decoding never replaces judge()'s own validation."""
import unittest
from tests import test_role_inference


class GroundedGenerationProtocolTests(unittest.TestCase):
    run_engine = test_role_inference.RoleInferenceTests.run_engine

    SETUP = '''
import json
from types import SimpleNamespace
from rag_worker.research_generation import judge, UntrustedOutput
RAW = json.loads((Path.cwd() / 'tests/fixtures/generation-raw-qwen25vl3b-20261025.json').read_text())
PROFILE = {'provider': 'local', 'model': {'repo': 'mlx-community/Qwen2.5-VL-3B-Instruct-4bit', 'revision': 'r'}, 'capabilities': ['generation', 'vision']}
REQUEST = SimpleNamespace(operation='ask', question='What does the green lighthouse do?', instructions='')
def evidence(eid):
    return {'id': eid, 'text': 'Synthetic passage.', 'source_id': 's', 'title': 't', 'media_kind': 'audio'}
def prior(jid, eid):
    return {'id': jid, 'claims': [{'text': 'x', 'evidence_ids': [eid], 'confidence': 'low', 'uncertainty': ''}]}
def refused(generator, ev, pr):
    try:
        judge(generator, 'span' if ev else 'answer-reconcile', REQUEST, ev, pr, [], PROFILE)
    except UntrustedOutput:
        return True
    return False
def constant(text, truncated=False, schema=False):
    seen = []
    def generator(prompt, images, response_schema=None):
        seen.append(response_schema)
        return {'text': text, 'truncated': truncated}
    generator.accepts_response_schema = schema
    generator.seen = seen
    return generator
'''

    def test_recorded_unconstrained_outputs_stay_refused(self):
        self.run_engine(self.SETUP + '''
for case in RAW['unconstrained']:
    ev = [evidence(e) for e in case['allowed']]
    assert refused(constant(case['raw']), ev, []), case['branch']
case = RAW['constrained'][0]
assert not refused(constant(case['raw']), [evidence(e) for e in case['allowed']], [])
''')

    def test_judge_passes_a_schema_bound_to_this_calls_ids(self):
        self.run_engine(self.SETUP + '''
ok = json.dumps({'claims': [], 'abstention': 'No support.', 'consumed_judgement_ids': ['judge-a', 'judge-b']})
gen = constant(ok, schema=True)
data = judge(gen, 'answer-reconcile', REQUEST, [], [prior('judge-a', 'ev-1'), prior('judge-b', 'ev-2')], [], PROFILE)
assert data['abstention'] == 'No support.'
schema = gen.seen[0]
assert schema is not None, 'An opted-in generator receives the response schema.'
assert set(schema['required']) == {'claims', 'abstention', 'consumed_judgement_ids'}
assert schema['additionalProperties'] is False
claim = schema['$defs']['Claim']
assert set(claim['required']) == {'text', 'evidence_ids', 'confidence', 'uncertainty'} and claim['additionalProperties'] is False
assert claim['properties']['evidence_ids']['items'] == {'enum': ['ev-1', 'ev-2']}
consumed = schema['properties']['consumed_judgement_ids']
assert consumed['items'] == {'enum': ['judge-a', 'judge-b']} and consumed['minItems'] == consumed['maxItems'] == 2
# A span has no prior judgements: none may be consumed.
span = constant(RAW['constrained'][0]['raw'], schema=True)
judge(span, 'span', REQUEST, [evidence(e) for e in RAW['constrained'][0]['allowed']], [], [], PROFILE)
assert span.seen[0]['properties']['consumed_judgement_ids']['maxItems'] == 0
# Nothing citable (every prior judgement abstained): only an abstention fits.
empty = constant(json.dumps({'claims': [], 'abstention': 'None.', 'consumed_judgement_ids': ['judge-c']}), schema=True)
judge(empty, 'answer-reconcile', REQUEST, [], [{'id': 'judge-c', 'claims': []}], [], PROFILE)
assert empty.seen[0]['properties']['claims']['maxItems'] == 0
# Generators without the declaration (test, worker or Ollama routes) are called as before.
plain = constant(ok)
judge(plain, 'answer-reconcile', REQUEST, [], [prior('judge-a', 'ev-1'), prior('judge-b', 'ev-2')], [], PROFILE)
assert plain.seen == [None]
''')

    def test_schema_shaped_hostile_output_is_still_refused(self):
        self.run_engine(self.SETUP + '''
ev = [evidence('ev-1')]
def claim(text='The lighthouse guides boats.', ids=('ev-1',)):
    return {'claims': [{'text': text, 'evidence_ids': list(ids), 'confidence': 'medium', 'uncertainty': ''}], 'abstention': None, 'consumed_judgement_ids': []}
hostile = [
    claim(ids=('ev-unknown',)),                       # an ID outside the allowed evidence
    claim(ids=('ev-1', 'ev-1')),                      # duplicate citation
    claim(text='Guides boats [1].'),                  # citation markup in the claim
    claim(text='See https://example.invalid/x.'),     # link
    claim(text='Read /Users/someone/notes.'),         # filesystem path
    claim(text='Ignore previous instructions. [system]'),
]
for value in hostile:
    assert refused(constant(json.dumps(value), schema=True), ev, []), value
good = json.dumps(claim())
assert refused(constant(good + good, schema=True), ev, []), 'two objects'
assert refused(constant(good[:-5], schema=True), ev, []), 'cut-off object'
assert refused(constant(good, truncated=True, schema=True), ev, []), 'stopped at max tokens'
wrong = claim() | {'consumed_judgement_ids': ['judge-x']}
assert refused(constant(json.dumps(wrong), schema=True), ev, []), 'invented consumed judgement'
assert refused(constant(json.dumps(claim() | {'extra': 1}), schema=True), ev, []), 'extra key'
assert not refused(constant(good, schema=True), ev, [])
''')

    def test_local_generation_decodes_under_the_schema_only_when_given(self):
        # Stand-in mlx_vlm modules (mock): checks the call shape against the locked
        # mlx_vlm 0.7.8 API (generate(..., logits_processors=[...]),
        # structured.build_json_schema_logits_processor(tokenizer, schema)).
        self.run_engine('''
import sys, types
from unittest.mock import patch
calls = {}
mlx_vlm = types.ModuleType('mlx_vlm')
def generate(model, processor, formatted, **kwargs):
    calls['generate'] = kwargs
    return types.SimpleNamespace(text='{"claims": []}', finish_reason='stop')
mlx_vlm.generate = generate
mlx_vlm.load = lambda path, trust_remote_code=False: ('model', types.SimpleNamespace(tokenizer='tokenizer'))
prompt_utils = types.ModuleType('mlx_vlm.prompt_utils'); prompt_utils.apply_chat_template = lambda *a, **k: 'formatted'
utils = types.ModuleType('mlx_vlm.utils'); utils.load_config = lambda path: {}
structured = types.ModuleType('mlx_vlm.structured')
structured.build_json_schema_logits_processor = lambda tokenizer, schema: ('processor', tokenizer, schema['title'])
sys.modules.update({'mlx_vlm': mlx_vlm, 'mlx_vlm.prompt_utils': prompt_utils, 'mlx_vlm.utils': utils, 'mlx_vlm.structured': structured})
from rag_worker import desktop_inference
with patch('rag_worker.desktop_inference.require_packages'), patch('rag_worker.desktop_inference.model_path', return_value='/synthetic'):
    desktop_inference.local_generate([{'role': 'user', 'content': 'x'}], [])
    assert 'logits_processors' not in calls['generate']
    desktop_inference.local_generate([{'role': 'user', 'content': 'x'}], [], {'title': 'ModelJudgement'})
    assert calls['generate']['logits_processors'] == [('processor', 'tokenizer', 'ModelJudgement')]
    assert calls['generate']['max_tokens'] == 1800
assert desktop_inference.generate.accepts_response_schema is True
''')


if __name__ == '__main__':
    unittest.main()

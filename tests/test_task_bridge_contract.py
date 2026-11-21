import json
from pathlib import Path
import unittest

from rag_worker.task_runner import READ_ONLY_VERBS, RECORD_VERBS, VERBS


class TaskBridgeContractTests(unittest.TestCase):
    def test_engine_verbs_and_policies_match_the_bridge_contract(self):
        path = Path(__file__).resolve().parents[1] / 'desktop' / 'mediawell-task-bridge-contract.json'
        contract = json.loads(path.read_text(encoding='utf-8'))
        self.assertSetEqual(
            set(VERBS),
            {verb for verb, entry in contract.items() if entry['surface'] in ('shared', 'engine')},
            'Engine VERBS',
        )
        self.assertSetEqual(
            set(READ_ONLY_VERBS),
            {verb for verb, entry in contract.items() if entry['lockFree']},
            'Engine READ_ONLY_VERBS',
        )
        self.assertSetEqual(
            set(RECORD_VERBS),
            {verb for verb, entry in contract.items() if entry.get('recordPlace') is True},
            'Engine RECORD_VERBS',
        )

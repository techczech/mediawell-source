"""Ranked answers and exhaustive declared-coverage summaries, with durable per-span judgements."""
import copy
import tempfile
import time
from pathlib import Path
from uuid import uuid4
from .desktop_config import DesktopError, inference_activity
from .research_types import ResearchInput
from .research_storage import save_result, load_result, append_judgement
from .research_evidence import snapshot_scope, snapshot_current, digest, ScopeLimit, SnapshotChanged, file_hash
from .research_generation import (PROMPT_VERSION, judge, generation_profile,
                                  authority_fingerprint, UntrustedOutput)
from .storage import DATA


class Cancelled(Exception):
    pass


class Invalidated(Exception):
    pass


class ResearchService:
    def __init__(self, generator=None):
        self.generator = generator

    def create(self, request):
        request = ResearchInput.model_validate(request)
        result = dict(id='research-' + uuid4().hex, state='queued', created=time.time(),
                      request=request.model_dump(), claims=[], evidence=[], judgements=[],
                      coverage=dict(eligible_chunks=0, judged_chunks=0, omissions=[]),
                      provenance=dict(prompt_version=PROMPT_VERSION), message='Waiting to snapshot research scope.')
        save_result(result, {})
        return result

    def run(self, request, cancelled=lambda: False):
        result = self.create(request)
        return self.execute(result['id'], cancelled)

    def resume(self, result_id, cancelled=lambda: False):
        result, _ = load_result(result_id)
        if result['state'] not in {'interrupted', 'cancelled', 'partial'}:
            raise DesktopError('Only interrupted, cancelled or partial research can resume. Start a new operation for changed scope or settings.')
        return self.execute(result_id, cancelled, resume=True)

    def execute(self, result_id, cancelled=lambda: False, resume=False):
        result, snapshot = load_result(result_id)
        request = ResearchInput.model_validate(result['request'])
        started = time.monotonic()
        result['state'] = 'running'
        result['claims'] = []
        save_result(result)
        try:
            with inference_activity():
                if not snapshot:
                    retrieved = None
                    if request.operation == 'ask':
                        from .embeddings import search_result
                        # Retrieval is an explicitly incomplete candidate generator.
                        if len(request.source_ids) > 1:
                            # The engine supports a single source filter. Avoid a top-K
                            # from all sources falsely presented as selected-only retrieval.
                            raise ScopeLimit('Ranked answers support the whole library or one source. Use a selected-library summary to read several explicit sources.')
                        retrieved = search_result(request.question, request.mode,
                            request.source_ids[0] if request.source_ids else None,
                            request.limit, request.dimensions, internal=True, media_kind=request.media_kind)
                    # Ask: snapshot refuses unless the ranking index and every hit are unchanged.
                    snapshot, coverage = snapshot_scope(request, retrieved)
                    result['coverage'] = coverage
                    result['evidence'] = [c['public'] for c in snapshot['chunks']]
                    result['provenance'].update(index=snapshot['index'], scope_fingerprint=snapshot['scope_fingerprint'],
                        evidence_digest=digest(result['evidence']), started=time.time(),
                        support='Provisional model judgements of meaning and support; structural reference checks are not factual verification.')
                    snapshot['authority'] = authority_fingerprint(request.operation)
                    save_result(result, snapshot)
                elif not resume:
                    raise DesktopError('This research operation has already started.')
                if snapshot['authority'] != authority_fingerprint(request.operation) or not snapshot_current(snapshot):
                    raise Invalidated()
                if not snapshot['chunks']:
                    result.update(state='no-evidence', message='No eligible indexed evidence is available in this scope. Inspect coverage and process or reconnect sources before retrying.')
                    return self._save(result, snapshot, started)
                profile = generation_profile()
                # The profile is recorded before the first reading. A run stopped before
                # that has no readings to protect and resumes under the fixed authority.
                if resume and 'inference' in result['provenance'] and result['provenance']['inference'] != profile:
                    raise Invalidated()
                result['provenance']['inference'] = profile
                if any(c['frame'] for c in snapshot['chunks']) and 'vision' not in profile['capabilities']:
                    result['coverage']['unsupported'] += len({c['public']['source_id'] for c in snapshot['chunks'] if c['frame']})
                    result.update(state='unsupported', message='This scope includes image evidence, but the selected generation model has no vision capability. Choose a vision model for a new operation.')
                    return self._save(result, snapshot, started)
                generator = self.generator
                if generator is None:
                    from .desktop_inference import generate
                    generator = generate
                self._process(result, snapshot, request, generator, profile, cancelled)
                self._check(snapshot, cancelled)
                if not result['claims']:
                    result.update(state='no-answer', message='The model found insufficient support in the supplied evidence. Read the recorded abstentions and sources.')
                else:
                    omitted = result['coverage']['omissions']
                    result.update(state='partial' if omitted else 'complete', message=(
                        'All eligible spans were judged and reconciled; some requested evidence was omitted. Review coverage.' if omitted else
                        'All declared eligible evidence was judged and reconciled. Check the cited sources and uncertainty.'))
        except Cancelled:
            result.update(state='cancelled', claims=[], message='Research cancelled between model calls. Completed judgements are kept; resume checks the same evidence and destination.')
        except Invalidated:
            result.update(state='invalidated', claims=[], message='Sources, evidence, index or inference authority changed. Completed judgements describe the original snapshot only. Start a new operation.')
        except SnapshotChanged as exc:
            result.update(state='invalidated', claims=[], message=str(exc))
        except UntrustedOutput as exc:
            result.update(state='untrusted', claims=[], message=str(exc))
        except ScopeLimit as exc:
            result.update(state='unsupported', claims=[], message=str(exc))
        except DesktopError as exc:
            result.update(state='partial' if result['judgements'] else 'unsupported', claims=[], message=str(exc))
        except Exception:
            result.update(state='partial' if result['judgements'] else 'failed', claims=[],
                          message='Research could not finish. Completed judgements are kept. Check the selected model and source availability, then resume or start again.')
        return self._save(result, snapshot, started)

    def _save(self, result, snapshot, started):
        result['seconds'] = round(time.monotonic() - started + result.get('seconds', 0), 2)
        result['coverage']['judged_chunks'] = sum(j['stage'] == 'span' for j in result['judgements'])
        result['provenance']['finished'] = time.time()
        save_result(result)
        return copy.deepcopy(result)

    def _check(self, snapshot, cancelled):
        if not snapshot_current(snapshot):
            raise Invalidated()
        if cancelled():
            raise Cancelled()

    def _process(self, result, snapshot, request, generator, profile, cancelled):
        cache = {j['id']: j for j in result['judgements']}
        def perform(stage, evidence, prior, frame=None):
            jid = 'judge-' + digest([stage, [e['id'] for e in evidence], [j['id'] for j in prior], PROMPT_VERSION])
            if jid in cache:
                return cache[jid]
            self._check(snapshot, cancelled)
            with tempfile.TemporaryDirectory(prefix='.research-batch-', dir=DATA) as folder:
                images = []
                if frame:
                    # Inference gets an owned immutable copy of the checked derivative.
                    target = Path(folder) / 'evidence.jpg'
                    target.write_bytes(Path(frame).read_bytes())
                    if file_hash(target) != evidence[0]['frame_hash']:
                        raise Invalidated()
                    images.append(str(target))
                judged = judge(generator, stage, request, evidence, prior, images, profile)
            # Do not attribute a response to evidence that changed in flight.
            if not snapshot_current(snapshot):
                raise Invalidated()
            value = dict(id=jid, stage=stage, evidence_ids=[e['id'] for e in evidence],
                         input_judgement_ids=[j['id'] for j in prior], created=time.time(),
                         **judged)
            result['judgements'].append(value)
            result['coverage']['judged_chunks'] = sum(j['stage'] == 'span' for j in result['judgements'])
            result['message'] = f"Read {result['coverage']['judged_chunks']} of {len(snapshot['chunks'])} eligible spans; {stage}."
            # Append only this reading; the snapshot and earlier readings are already stored.
            append_judgement(result, value)
            cache[jid] = value
            return value

        def reconcile(items, stage, force=False):
            if not items:
                return None
            if len(items) == 1 and not force:
                return items[0]
            # Pairwise tree keeps bounded prompts and carries every input judgement
            # through semantic reconciliation. An odd last node carries to next level.
            level = items
            while len(level) > 1:
                next_level = []
                for n in range(0, len(level), 2):
                    group = level[n:n + 2]
                    next_level.append(perform(stage, [], group) if len(group) > 1 else group[0])
                level = next_level
            return perform(stage, [], level) if force and len(items) == 1 else level[0]

        source_judgements = {}
        for chunk in snapshot['chunks']:
            evidence = chunk['public']
            j = perform('span', [evidence], [], chunk['frame'])
            source_judgements.setdefault(evidence['source_id'], []).append(j)
        if request.operation == 'ask':
            final = reconcile([j for group in source_judgements.values() for j in group], 'answer-reconcile', force=True)
        else:
            reconciled = [reconcile(group, 'source-reconcile', force=True) for group in source_judgements.values()]
            final = reconcile(reconciled, 'library-reconcile', force=request.operation == 'summarise-selected')
        result['claims'] = final['claims'] if final else []
        result['abstention'] = final['abstention'] if final else 'No evidence.'

"""Typed research routes share desktop authentication and owned engine lifecycle."""
from fastapi import APIRouter, HTTPException
from .desktop_config import DesktopError
from .research_types import ResearchInput, ResearchControl, ResearchSearchInput, ResearchResult, IDENTIFIER
from .research_jobs import ResearchJobs
from .research_storage import load_result, inspect_result, list_results, inspect_progress
from .research_evidence import current_evidence
from .research_markdown import build_export

router = APIRouter(prefix='/api/research')
manager = ResearchJobs()


def result(result_id):
    if not IDENTIFIER.fullmatch(result_id):
        raise HTTPException(404, 'Research result is unavailable.')
    try:
        return load_result(result_id)
    except DesktopError:
        raise HTTPException(404, 'Research result is unavailable.') from None


@router.get('/results')
def results():
    return [manager.live(value) for value in list_results()]


@router.post('/operations', status_code=202, response_model=ResearchResult, response_model_exclude_unset=True)
def start(request: ResearchInput):
    try:
        return manager.submit(request=request)
    except DesktopError as exc:
        raise HTTPException(409, str(exc)) from None


@router.get('/results/{result_id}', response_model=ResearchResult, response_model_exclude_unset=True)
def inspect(result_id: str):
    return manager.live(result(result_id)[0])


@router.get('/results/{result_id}/markdown')
def markdown(result_id: str):
    value, snapshot = result(result_id)
    try:
        return build_export(value, snapshot)
    except DesktopError as exc:
        raise HTTPException(409, str(exc)) from None


@router.get('/results/{result_id}/evidence/{evidence_id}')
def evidence(result_id: str, evidence_id: str):
    value, snapshot = result(result_id)
    item = next((e for e in value['evidence'] if e['id'] == evidence_id), None)
    if item is None:
        raise HTTPException(404, 'Evidence is unavailable in this result.')
    # One read transaction checks the snapshot and fetches the live passage, which must
    # still carry the saved span; otherwise only the saved evidence is returned.
    passage = current_evidence(snapshot, item)
    current = passage is not None
    return dict(evidence=item, current=current, passage=passage,
                message='Original research snapshot.' if current else 'Source or index changed. This saved evidence describes the earlier snapshot; live evidence is unavailable.')


@router.post('/results/{result_id}/control', status_code=202)
def control(result_id: str, request: ResearchControl):
    result(result_id)
    try:
        if request.action == 'cancel':
            return manager.cancel(result_id, request.agent)
        return manager.submit(result_id=result_id, agent=request.agent)
    except DesktopError as exc:
        raise HTTPException(409, str(exc)) from None


@router.post('/search')
def search(request: ResearchSearchInput):
    from .api import search as retrieve, SearchRequest
    payload = request.model_dump(exclude={'agent'})
    return retrieve(SearchRequest(**payload)) | {'agent': request.agent}


@router.get('/results/{result_id}/progress')
def progress(result_id: str):
    if not IDENTIFIER.fullmatch(result_id):
        raise HTTPException(404, 'Research result is unavailable.')
    try:
        return manager.live(inspect_progress(result_id))
    except DesktopError:
        raise HTTPException(404, 'Research result is unavailable.') from None

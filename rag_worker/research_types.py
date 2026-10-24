"""Strict public research operations; no filesystem or inference authority in requests."""
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, StrictStr, field_validator, model_validator
import re

IDENTIFIER = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,99}\Z')


class ResearchInput(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    operation: Literal['ask', 'summarise-source', 'summarise-selected']
    question: StrictStr = Field(default='', max_length=2000)
    instructions: StrictStr = Field(default='', max_length=2000)
    source_ids: list[StrictStr] = Field(default_factory=list, max_length=512)
    mode: Literal['text', 'frame', 'combined'] = 'combined'
    media_kind: Literal['audio', 'video', 'image'] | None = None
    limit: int = Field(default=4, ge=1, le=6)
    dimensions: Literal[768, 512, 256, 128] = 768
    include_frames: bool = True
    agent: StrictStr = Field(default='human', min_length=1, max_length=120)

    @field_validator('source_ids')
    @classmethod
    def valid_ids(cls, value):
        if any(not IDENTIFIER.fullmatch(v) for v in value) or len(set(value)) != len(value):
            raise ValueError('Choose distinct catalogue source identifiers.')
        return value

    @field_validator('agent')
    @classmethod
    def attribution(cls, value):
        if not value.strip() or any(ord(c) < 32 for c in value):
            raise ValueError('Supply caller attribution.')
        return value

    @model_validator(mode='after')
    def scope(self):
        if self.operation == 'ask' and not self.question.strip():
            raise ValueError('Enter a question.')
        if self.operation == 'summarise-source' and len(self.source_ids) != 1:
            raise ValueError('Select exactly one source.')
        if self.operation == 'summarise-selected' and not self.source_ids:
            raise ValueError('Select sources explicitly.')
        return self


class ResearchControl(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    action: Literal['cancel', 'resume']
    agent: StrictStr = Field(default='human', min_length=1, max_length=120)

    @field_validator('agent')
    @classmethod
    def attribution(cls, value):
        return ResearchInput.attribution(value)


class Claim(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    text: StrictStr = Field(min_length=1, max_length=1600)
    evidence_ids: list[StrictStr] = Field(min_length=1, max_length=24)
    confidence: Literal['low', 'medium', 'high']
    uncertainty: StrictStr = Field(max_length=1200)


class ModelJudgement(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    claims: list[Claim] = Field(max_length=8)
    abstention: StrictStr | None = Field(max_length=2000)
    consumed_judgement_ids: list[StrictStr] = Field(max_length=4)

    @model_validator(mode='after')
    def determinate(self):
        if not self.claims and not self.abstention:
            raise ValueError('Empty judgement must abstain.')
        return self


class ResearchSearchInput(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    query: StrictStr = Field(min_length=1, max_length=2000)
    mode: Literal['text', 'frame', 'combined'] = 'combined'
    recording_id: StrictStr | None = None
    media_kind: Literal['audio', 'video', 'image'] | None = None
    limit: int = Field(default=8, ge=1, le=20)
    dimensions: Literal[768, 512, 256, 128] = 768
    agent: StrictStr = Field(default='human', min_length=1, max_length=120)

    @model_validator(mode='after')
    def valid_scope(self):
        if not self.query.strip() or self.recording_id is not None and not IDENTIFIER.fullmatch(self.recording_id):
            raise ValueError('Enter a query and a catalogue source identifier.')
        ResearchInput.attribution(self.agent)
        return self


class ResearchEvidence(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str
    passage_id: str
    source_id: str
    title: str
    media_kind: Literal['audio', 'video', 'image']
    start: float | None
    end: float | None
    text: str
    char_start: int
    char_end: int
    source_hash: str
    transcript_source: str | None
    frame_hash: str | None
    image_url: str | None
    frame_url: str | None
    media_url: str


class ResearchCoverage(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    eligible_chunks: int
    judged_chunks: int
    omissions: list[dict[str, str]]
    requested_source_ids: list[str] = Field(default_factory=list)
    resolved_source_ids: list[str] = Field(default_factory=list)
    indexed: int = 0
    pending: int = 0
    failed: int = 0
    missing: int = 0
    unsupported: int = 0
    eligible_sources: int = 0
    # Requested sources outside an explicit media filter: declared, never "missing".
    filtered: int = 0
    exclusions: list[dict[str, str]] = Field(default_factory=list)
    limitation: str = ''
    retrieval: dict | None = None


class ResearchJudgement(ModelJudgement):
    id: str
    stage: Literal['span', 'source-reconcile', 'library-reconcile', 'answer-reconcile']
    evidence_ids: list[str]
    input_judgement_ids: list[str]
    created: float


class ResearchResult(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    id: str
    state: Literal['queued', 'running', 'complete', 'partial', 'no-answer', 'no-evidence',
                   'cancelled', 'interrupted', 'invalidated', 'unsupported', 'untrusted', 'failed']
    created: float
    updated: float
    request: ResearchInput
    claims: list[Claim]
    evidence: list[ResearchEvidence]
    judgements: list[ResearchJudgement]
    coverage: ResearchCoverage
    provenance: dict
    message: str
    seconds: float = 0
    abstention: str | None = None
    events: list[dict[str, str]] = Field(default_factory=list)

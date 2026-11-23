"""Settings-only engine-server operations through the desktop control API."""
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictStr

from . import polyscriptor
from .desktop_config import DesktopError

router = APIRouter(prefix='/polyscriptor')


class Draft(BaseModel):
    model_config = ConfigDict(extra='forbid')
    label: StrictStr = Field(max_length=80)
    origin: StrictStr = Field(max_length=64)
    local: StrictBool


class Probe(Draft):
    key: StrictStr | None = Field(default=None, pattern=r'^[A-Za-z0-9._~+/=:-]{8,1024}$')


class SavedID(BaseModel):
    model_config = ConfigDict(extra='forbid')
    id: StrictStr = Field(pattern=r'^ps-[a-f0-9]{32}$')


class Save(Draft, SavedID):
    has_key: StrictBool = False


@router.get('')
def connections():
    return polyscriptor.saved_connections()


@router.post('/check')
def check(request: Probe):
    try:
        return polyscriptor.check(**request.model_dump())
    except DesktopError as error:
        raise HTTPException(409, str(error)) from None


def control(operation):
    # Share the settings/history write lock with the existing Read text model catalogue.
    from .desktop_api import safe_control
    return safe_control(operation)


@router.post('/save')
def save(request: Save):
    return control(lambda: polyscriptor.save(**request.model_dump()))


@router.post('/refresh')
def refresh(request: SavedID):
    return control(lambda: polyscriptor.refresh(request.id))


@router.post('/remove')
def remove(request: SavedID):
    return control(lambda: polyscriptor.remove(request.id))

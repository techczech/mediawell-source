"""Select slide text and carry a PDF with its own converter and sidecar evidence.

Only a sample can reuse pre-notes Markdown. A PDF can outlive its text, but a
pre-notes PDF must never become evidence of a notes read. Search owns retries.
"""
from dataclasses import dataclass
from enum import Enum, auto
import os
from typing import Literal, TYPE_CHECKING

from .document_tools import Made, PDF_MAX, Workspace
from .source_handles import SourceRefused

if TYPE_CHECKING:
    from .document_derived import Shelf


class Sidecar(Enum):
    UNCHECKED = auto()  # PDF-only caller
    LEGACY = auto()     # no attempt to read notes
    ABSENT = auto()     # no file published, not proof of an empty deck
    DAMAGED = auto()
    CHECKED = auto()


@dataclass(frozen=True)
class KeptPDF:
    tools: dict
    sidecar: Sidecar
    notes: list | None


@dataclass(frozen=True)
class Refresh:
    shelf: 'Shelf'
    key: str
    fingerprint: str
    space: Workspace
    versions: dict
    made: Made


def _key(fingerprint, tools, name):
    notes = '+notes' if os.path.splitext(name)[1].lower() == '.pptx' else ''
    body = '+body' if tools.pandoc else ''
    return f'{fingerprint}-{tools.signature}{body}{notes}'


def record_version(versions):
    # A clean rendering must supersede even a record made by the same Pandoc.
    return 'conversion-2' if 'pandoc' in versions else 'conversion-1'


def resolve(identity, tools, purpose: Literal['current', 'sample', 'pdf', 'index'], *, shelf, target_fd=None):
    """For text return (key, current manifest, optional sample-only words).
    For pages copy to target_fd and return the PDF evidence, or None on a miss.
    """
    fingerprint = identity.fingerprint
    key = _key(fingerprint, tools, identity.path)
    if purpose in ('pdf', 'index'):
        return _copy_pdf(shelf, key, fingerprint, target_fd, with_notes=purpose == 'index')

    manifest = shelf.manifest(key, fingerprint) if shelf else None
    if purpose == 'sample' and shelf and manifest is None and key.endswith('+notes'):
        legacy = key.removesuffix('+notes').removesuffix('+body')
        previous = shelf.manifest(legacy, fingerprint)
        if previous and previous['text']:
            text = shelf.text(legacy)
            if '<div class="notes">' not in text:
                return key, None, text
    return key, manifest, None


def _pdf_keys(key, fingerprint, allow_legacy):
    keys = [key, key.replace('+body', '')]
    if key.endswith('+notes'):
        if not key.startswith(f'{fingerprint}-libreoffice'):
            # This Mac lacks LibreOffice, but the vault may have travelled with its slides.
            keys.extend(f'{fingerprint}-{suffix}+notes' for suffix in
                        ('libreoffice+pandoc+body', 'libreoffice+pandoc', 'libreoffice', 'pandoc+body', 'pandoc'))
        if allow_legacy:
            keys += [k.removesuffix('+notes') for k in keys if '+body' not in k]
    return dict.fromkeys(keys)


def _evidence(shelf, key, entry, manifest):
    if not key.endswith('+notes'):
        return Sidecar.LEGACY, None
    if not manifest.get('notes'):
        return Sidecar.ABSENT, None
    try:
        return Sidecar.CHECKED, shelf.notes(key, entry=entry, parsed=True)
    except OSError:
        return Sidecar.DAMAGED, None


def _copy_pdf(shelf, key, fingerprint, target_fd, *, with_notes, allow_legacy=True):
    """Keep the same directory open for the manifest, sidecar and PDF even across a rename."""
    for candidate in _pdf_keys(key, fingerprint, allow_legacy):
        try:
            entry = shelf._open_entry(candidate)
        except OSError:
            continue
        try:
            manifest = shelf.manifest(candidate, fingerprint, entry=entry)
            if manifest is None or manifest['format'] != 'slides' or not manifest['pdf']:
                continue
            evidence, notes = (_evidence(shelf, candidate, entry, manifest) if with_notes
                               else (Sidecar.UNCHECKED, None))
            with os.fdopen(shelf._open_file(candidate, 'slides.pdf', entry=entry), 'rb') as pdf:
                size = os.fstat(pdf.fileno()).st_size
                if size > PDF_MAX:
                    raise SourceRefused('too-large')
                if not size:
                    continue
                remaining = size
                while remaining:
                    data = pdf.read(min(remaining, 1024 * 1024))
                    if not data:
                        raise SourceRefused('document-unreadable')
                    os.write(target_fd, data)
                    remaining -= len(data)
            return KeptPDF(manifest['tools'], evidence, notes)
        finally:
            os.close(entry)
    return None


def publish(conversion: Refresh, still_wanted=None):
    """Finish a conversion in its live workspace. Only a checked pair can be carried forward."""
    shelf, key, fingerprint = conversion.shelf, conversion.key, conversion.fingerprint
    made, versions = conversion.made, conversion.versions
    if made.pdf is None and key.endswith('+body+notes'):
        path = os.path.join(conversion.space.folder, 'kept.pdf')
        try:
            with open(path, 'xb') as target:
                found = _copy_pdf(shelf, key, fingerprint, target.fileno(), with_notes=True, allow_legacy=False)
        except (OSError, SourceRefused):
            found = None  # a broken cached PDF cannot invalidate freshly converted text
        if found is not None:
            made.pdf, made.notes = path, found.notes
            if 'LibreOffice' in found.tools:
                versions = versions | {'LibreOffice': found.tools['LibreOffice']}
    return shelf.finish(key, fingerprint, 'slides', versions, made, still_wanted)

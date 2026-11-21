"""Read a kept-copy receipt and replay the durable per-file update intents."""
from dataclasses import dataclass, field
import hashlib
import os
import re
import stat

from .kept_copy_files import CopyError, digest_at, fd_identity, read_json, signature, stat_at, storage_walk
from .kept_copy_sidecars import fresh_record, sidecar_digest
from .vault_record import _open_dir, check_rel, digest_of

RECEIPT = '.receipt.json'
JOURNAL = '.update-journal'


def receipt_entry(entry):
    return isinstance(entry, dict) and re.fullmatch(r'[0-9a-f]{64}', str(entry.get('sha256')))


def journal_key(relative):
    return hashlib.sha256(relative.encode()).hexdigest()


def report_aside(parent, parts, aside):
    if aside and stat_at(parent, aside) is not None:
        return '/'.join((*parts[:-1], aside))
    return None


@dataclass
class UpdateReceipt:
    records: dict
    linked_asides: dict
    installed_asides: list
    pending: bool = False
    rebuilt: bool = False
    sidecar_repairs: dict = field(default_factory=dict)


def update_receipt(envelope, files, identifier, watch, rebuild_entries):
    try:
        records = read_json(envelope, RECEIPT, 128 * 1024 * 1024)
    except FileNotFoundError:
        records = None
    if records is None:
        records = rebuild_entries(files, watch)
        rebuilt = True
    else:
        rebuilt = False
    if not isinstance(records, dict) or not all(map(receipt_entry, records.values())):
        raise CopyError('The copy receipt could not be read.')
    state = UpdateReceipt(records, {}, [], rebuilt=rebuilt)
    try:
        journal = _open_dir(JOURNAL, envelope, False)
    except FileNotFoundError:
        return state

    try:
        if fd_identity(journal)[0] != fd_identity(envelope)[0]:
            raise CopyError('MultiWell could not verify the update receipt.')
        state.pending = True
        for name in sorted(os.listdir(journal)):
            watch()
            if name.startswith('.save-'):
                continue  # an atomic journal write that did not finish
            intent = read_json(journal, name, 8192)
            relative, record, aside = intent['path'], intent['record'], intent['aside']
            parts = check_rel(relative)
            if name != journal_key(relative) or not receipt_entry(record) or (
                aside is not None and (len(check_rel(aside)) != 1 or aside == parts[-1])
            ):
                raise CopyError('MultiWell could not verify the update receipt.')
            try:
                dest = storage_walk(files, parts[:-1])
            except FileNotFoundError:
                continue
            try:
                found = stat_at(dest, parts[-1])
                if found and not stat.S_ISREG(found.st_mode):
                    continue
                identity = [found.st_dev, found.st_ino] if found else None
                if identity == record['keptSignature'][:2]:
                    record['keptSignature'] = (list(signature(found))
                                               if digest_at(dest, parts[-1], watch) == record['sha256'] else None)
                    records[relative] = record
                    name_aside = report_aside(dest, parts, aside)
                    if name_aside:
                        state.installed_asides.append(name_aside)
                    if 'oldRecord' in intent:
                        raw = fresh_record(f'{identifier}/{relative}', record['sha256'])
                        if sidecar_digest(dest, parts[-1]) != digest_of(raw):
                            state.sidecar_repairs[parts] = (raw, intent['oldRecord'])
                elif aside:
                    previous = intent['previous']
                    if identity != (previous[:2] if previous else None):
                        continue
                    saved = stat_at(dest, aside)
                    linked = found and found.st_nlink == 2 and saved and [saved.st_dev, saved.st_ino] == identity
                    saved_record = intent.get('asideRecord')
                    if linked or (saved_record and not saved and sidecar_digest(dest, aside) == saved_record):
                        state.linked_asides[parts] = aside
            finally:
                os.close(dest)
    finally:
        os.close(journal)
    return state

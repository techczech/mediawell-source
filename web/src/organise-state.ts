// A vault's saved organisation in the window (organise-view.tsx): what is saved, its revision, and the verbs that
// change it. Kept apart so it runs with plain fakes (desktop/tests/mediawell-organise-state.test.cjs).
import { useCallback, useEffect, useRef, useState } from 'react';
import { taskBridge, type Organisation, type OrganisationDraft, type Organisations } from './tasks-api';
import { vaultRefusal } from './vault-api';

export type OrganiseState = ReturnType<typeof useOrganisations>;
const OLD_ENGINE = 'Saved organisation cannot be changed by this version of the engine.';
/** The vault's saved organisation and its revision. A change names the revision shown; the answer replaces both,
 *  but only for the vault it was asked for, and only if nothing was read or changed there since it was asked: an
 *  answer that arrives after a switch to another vault is never shown there, and one overtaken by a later read or
 *  change makes the file be read again. The caller always gets its own outcome. */
export function useOrganisations(vault: string) {
  const bridge = taskBridge();
  const [saved, setSaved] = useState<Organisations | null>(null);
  const [error, setError] = useState('');
  const savedFor = useRef<string | null>(null);
  const turn = useRef(0);
  const here = useRef(vault); here.current = vault;
  const available = !!bridge?.organisations && !!bridge.saveOrganisation;
  const reload = useCallback(async () => {
    const mine = ++turn.current;
    if (!bridge?.organisations) return;
    try { const found = await bridge.organisations(vault); if (mine === turn.current && here.current === vault) { savedFor.current = vault; setSaved(found); setError(''); } }
    catch (failure) { if (mine === turn.current && here.current === vault) { setSaved(null); setError(vaultRefusal(failure, "MultiWell could not read this vault's saved organisation. Nothing was changed.")); } }
  }, [bridge, vault]);
  useEffect(() => {
    setSaved(null); setError(''); void reload();
    return () => { turn.current++; savedFor.current = null; };
  }, [reload]);
  /** A change's answer, for the vault and generation it was asked under. */
  const settle = useCallback((asked: string, mine: number, answer: Organisations) => {
    if (here.current !== asked) return;                          // another vault is shown now: not its answer
    if (turn.current !== mine) { void reload(); return; }        // read or changed since: read the file again
    turn.current++;
    setSaved({ entries: answer.entries, revision: answer.revision, selection_states: answer.selection_states }); setError('');
  }, [reload]);
  /** Save an entry; the saved entry, or the person's sentence for why not. */
  const save = useCallback(async (entry: OrganisationDraft): Promise<Organisation | string> => {
    if (!bridge?.saveOrganisation || !saved || here.current !== vault || savedFor.current !== vault) return OLD_ENGINE;
    const asked = vault, mine = ++turn.current;
    try { const answer = await bridge.saveOrganisation(asked, entry, saved.revision); settle(asked, mine, answer); return answer.entry; }
    catch (failure) { return vaultRefusal(failure, 'MultiWell could not save this. Nothing was changed.'); }
  }, [bridge, vault, saved, settle]);
  const remove = useCallback(async (id: string): Promise<string | null> => {
    if (!bridge?.removeOrganisation || !saved) return OLD_ENGINE;
    const asked = vault, mine = ++turn.current;
    try { const answer = await bridge.removeOrganisation(asked, id, saved.revision); settle(asked, mine, answer); return null; }
    catch (failure) { return vaultRefusal(failure, 'MultiWell could not remove this. Nothing was changed.'); }
  }, [bridge, vault, saved, settle]);
  return { saved: savedFor.current === vault ? saved : null, error, available, reload, save, remove, galleries: (saved?.entries ?? []).filter(entry => entry.type === 'gallery') };
}

// What the Models place reads and does for one open vault. Each read goes through `archiveDesktop.tasks` (a
// vault id and the verb's values, never a path) and the engine's own model state. A read that fails says so in
// words; nothing is guessed. A run that sends anything off this Mac is asked about in main's own dialog, so
// `run` can come back cancelled and nothing here can say yes for the person.
import { useCallback, useEffect, useRef, useState } from 'react';
import { desktopApi } from './archive-desktop-api';
import { vaultRefusal } from './vault-api';
import { ACTIVE, STARTERS, taskBridge, workView, type Coverage, type DesktopModelRow, type EmbedCover, type OfferedModel, type SearchPlan, type Starter, type TaskRow, type WorkView } from './tasks-api';

const POLL_MS = 3000;
const EMPTY: Coverage = { kinds: {}, unreadable_records: 0 };

export function useModelWork(vaultId: string) {
  const bridge = taskBridge();
  const [cover, setCover] = useState<Coverage | null>(null);
  const [searched, setSearched] = useState<EmbedCover | null>(null);
  const [plan, setPlan] = useState<SearchPlan | null>(null);
  const [planError, setPlanError] = useState('');
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [models, setModels] = useState<DesktopModelRow[]>([]);
  const [offered, setOffered] = useState<OfferedModel[]>([]);
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');   // what an action refused: a refresh does not clear it
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);
  const loadId = useRef(0);
  const actionLock = useRef(false);
  const currentVault = useRef(vaultId); currentVault.current = vaultId;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  /** `full` also asks for the search coverage and plan, which list the folders; a poll only asks for the task states. */
  const load = useCallback(async (full = true) => {
    if (!bridge || !vaultId) return;
    const turn = ++loadId.current;
    const [list, covered, state, offers, searchedNow, planned] = await Promise.allSettled([
      bridge.list(vaultId), bridge.coverage(vaultId), desktopApi.state(), full ? bridge.models(vaultId) : Promise.resolve(null),
      full ? bridge.searchCoverage(vaultId) : Promise.resolve(null), full ? bridge.searchPlan(vaultId) : Promise.resolve(null)]);
    if (!alive.current || currentVault.current !== vaultId || turn !== loadId.current) return;
    if (list.status === 'fulfilled' && covered.status === 'fulfilled') { setTasks(list.value); setCover(covered.value); setReadError(''); }
    else setReadError(vaultRefusal(list.status === 'rejected' ? list.reason : covered.status === 'rejected' ? covered.reason : null, 'MultiWell could not read the model work of this vault.'));
    if (state.status === 'fulfilled') setModels(state.value.models as DesktopModelRow[]);
    if (offers.status === 'fulfilled' && offers.value) setOffered(offers.value.models);
    if (searchedNow.status === 'fulfilled' && searchedNow.value) setSearched(searchedNow.value);
    if (planned.status === 'fulfilled' && planned.value) { setPlan(planned.value); setPlanError(''); }
    else if (planned.status === 'rejected') setPlanError(vaultRefusal(planned.reason, 'MultiWell could not work out what making this vault searchable would take.'));
  }, [bridge, vaultId]);

  useEffect(() => { setCover(null); setTasks([]); setSearched(null); setPlan(null); setNote(''); setError(''); setReadError(''); setOffered([]); setBusy(null); actionLock.current=false; void load(true); }, [load]);

  const view: WorkView | null = cover ? workView({ cover: cover ?? EMPTY, searched, tasks, models, offered }) : null;
  const running = tasks.some(task => task.lastRun && [...ACTIVE, 'queued'].includes(task.lastRun.state));
  const wasRunning = useRef(false);
  useEffect(() => {const finished = wasRunning.current && !running;wasRunning.current=running;if(finished)void load(true);},[running,load]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => { void load(false); }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  /** One change at a time; its failure is said in the page's own words. */
  const act = useCallback(async (label: string, work: () => Promise<unknown>, after = true) => {
    if (!bridge || actionLock.current || currentVault.current !== vaultId) return;
    actionLock.current=true;
    setBusy(label); setNote(''); setError('');
    try { await work(); }
    catch (failure) { if (alive.current && currentVault.current === vaultId) setError(vaultRefusal(failure, 'MultiWell could not do that. Nothing was changed.')); }
    finally { if (alive.current && currentVault.current === vaultId) {actionLock.current=false;setBusy(null);} }
    if (after && currentVault.current === vaultId) await load(true);
  }, [bridge, vaultId, load]);

  const run = (task: TaskRow) => act(`run:${task.id}`, async () => {
    const answer = await bridge!.run(vaultId, task.id);
    if (currentVault.current === vaultId && answer.cancelled) setNote('Nothing was sent, and the task did not run.');
  });
  const pause = (runId: string) => act('pause', () => bridge!.pause(vaultId, runId));
  const stop = (runId: string) => act('stop', () => bridge!.stop(vaultId, runId));
  /** A starter fills a task and saves it. It runs only when the person presses Run. */
  const useStarter = (starter: Starter) => act(`starter:${starter.id}`, async () => {
    if (!starter.spec) return;
    await bridge!.create(vaultId, starter.spec);
    setNote(`${starter.name} is in this vault's tasks. Nothing has run yet.`);
  });
  const makeSearchable = () => act('searchable', async () => {
    const answer = await bridge!.makeSearchable(vaultId);
    if(currentVault.current === vaultId) setNote(answer.state ? 'MultiWell is making this vault searchable. You can keep browsing.' : '');
  });
  return { available: !!bridge, view, cover: cover ?? EMPTY, loaded: !!cover, plan, planError, models, offered, tasks, searched, error, readError, note, busy, run, pause, stop, useStarter, makeSearchable, reload: () => load(true), starters: STARTERS };
}
export type ModelWork = ReturnType<typeof useModelWork>;

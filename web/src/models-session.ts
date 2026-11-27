// What the Models place reads and does for one open vault. Each read goes through `archiveDesktop.tasks` (a
// vault id and the verb's values, never a path) and the engine's own model state. A read that fails says so in
// words; nothing is guessed. A run that sends anything off this Mac is asked about in main's own dialog, so
// `run` can come back cancelled and nothing here can say yes for the person.
import { useCallback, useEffect, useRef, useState } from 'react';
import { desktopApi } from './archive-desktop-api';
import { vaultRefusal } from './vault-api';
import { ACTIVE, STARTERS, taskBridge, workView, type Coverage, type DesktopModelRow, type EmbedCover, type OfferedModel, type SearchPlan, type Starter, type TaskRow, type WithheldModel, type WorkView } from './tasks-api';

const POLL_MS = 3000;
const EMPTY: Coverage = { kinds: {}, unreadable_records: 0 };

export function useModelWork(vaultId: string, localOnly?: boolean) {
  const bridge = taskBridge();
  const [cover, setCover] = useState<Coverage | null>(null);
  const [searched, setSearched] = useState<EmbedCover | null>(null);
  const [plan, setPlan] = useState<SearchPlan | null>(null);
  const [planError, setPlanError] = useState('');
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [models, setModels] = useState<DesktopModelRow[]>([]);
  const [offered, setOffered] = useState<OfferedModel[]>([]);
  const [withheld, setWithheld] = useState<WithheldModel[]>([]);
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');   // what an action refused: a refresh does not clear it
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);
  const loadId = useRef(0);
  const fullLoads = useRef(0);
  const actionLock = useRef(false);
  const currentVault = useRef(vaultId); currentVault.current = vaultId;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  /** Full reads list the folders; polls read task states, admission gates and active downloads. */
  const load = useCallback(async (full = true, checkDownload = false) => {
    // A load asked for by a screen of a vault that has since closed would only discard the open vault's answer.
    if (!bridge || !vaultId || currentVault.current !== vaultId) return;
    const turn = ++loadId.current;
    if (full) fullLoads.current++;
    const [list, covered, state, offers, planned] = await Promise.allSettled([
      bridge.list(vaultId), full ? bridge.coverage(vaultId) : Promise.resolve(null), full || checkDownload ? desktopApi.state() : Promise.resolve(null), full ? bridge.models(vaultId) : Promise.resolve(null),
      full ? bridge.searchPlan(vaultId) : bridge.searchReadiness(vaultId)]);
    // A full plan already counted this exact scope. Keep the standalone read as a fallback if the plan fails.
    const planCoverage = full && planned.status === 'fulfilled' ? (planned.value as SearchPlan).coverage : null;
    const coverage = full ? planCoverage ?? await bridge.searchCoverage(vaultId).catch(() => null) : null;
    if (full) fullLoads.current--;
    if (!alive.current || currentVault.current !== vaultId || turn !== loadId.current) return;
    if (list.status === 'fulfilled' && covered.status === 'fulfilled') { setTasks(list.value); if (covered.value) setCover(covered.value); setReadError(''); }
    else setReadError(vaultRefusal(list.status === 'rejected' ? list.reason : covered.status === 'rejected' ? covered.reason : null, 'MultiWell could not read the model work of this vault.'));
    if (state.status === 'fulfilled' && state.value) setModels(state.value.models as DesktopModelRow[]);
    if (offers.status === 'fulfilled' && offers.value) {
      setOffered(offers.value.models);
      setWithheld(offers.value.withheld ?? []);
    }
    if (coverage) setSearched(coverage);
    if (planned.status === 'fulfilled' && planned.value) { setPlan(previous => full ? planned.value as SearchPlan : previous ? { ...previous, ...planned.value } : null); setPlanError(''); }
    else if (planned.status === 'rejected') {
      const message = vaultRefusal(planned.reason, 'MultiWell could not check search readiness. It will check again automatically.');
      setPlanError(message);
      // Unknown is not idle: nothing the last read allowed (a queue, a pause) survives a failed one.
      setPlan(previous => previous ? { ...previous, blocked: message, blocker: null, queueable: false } : null);
    }
  }, [bridge, vaultId]);

  useEffect(() => { setCover(null); setTasks([]); setSearched(null); setPlan(null); setPlanError(''); setNote(''); setError(''); setReadError(''); setBusy(null); actionLock.current=false; }, [load]);

  // The saved vault policy changes which engines are offered, even while this vault stays open.
  useEffect(() => { setOffered([]); setWithheld([]); void load(true); }, [load, localOnly]);

  useEffect(() => window.archiveDesktop?.onModelsChanged?.(() => void load(true)), [load]);

  const view: WorkView | null = cover ? workView({ cover: cover ?? EMPTY, searched, tasks, models, offered, withheld, plan }) : null;
  const running = tasks.some(task => task.lastRun && [...ACTIVE, 'queued'].includes(task.lastRun.state));
  const wasRunning = useRef(false);
  useEffect(() => {const finished = wasRunning.current && !running;wasRunning.current=running;if(finished)void load(true);},[running,load]);
  // Settings can close while a model is arriving. Keep reading that download until it settles.
  const downloading = models.some(model => model.status === 'downloading');
  useEffect(() => {
    if (!running && !downloading && !plan?.blocked && !planError) return;
    let pending = false;
    const timer = setInterval(() => {
      if (pending || fullLoads.current) return;
      pending = true;
      void load(!plan, downloading).finally(() => { pending = false; });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, downloading, !!plan?.blocked, !!planError, load]);

  useEffect(() => {
    const focus = () => { if (!fullLoads.current) void load(!plan); };
    const visible = () => { if (document.visibilityState === 'visible') focus(); };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', visible);
    return () => { window.removeEventListener('focus', focus); document.removeEventListener('visibilitychange', visible); };
  }, [load, !!plan]);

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

  /** Run the task's whole scope, or with `runId` resume only that run of it (a recovery view's Resume). */
  const run = (task: TaskRow, runId?: string) => act(`run:${task.id}`, async () => {
    const answer = runId === undefined ? await bridge!.run(vaultId, task.id) : await bridge!.run(vaultId, task.id, runId);
    if (currentVault.current === vaultId && answer.cancelled) setNote('Nothing was sent, and the task did not run.');
  });
  /** Retry exactly these failed items of one run, after the person reviewed them in Choose files. */
  const retry = (taskId: string, runId: string | null, paths: string[]) => act(`retry:${taskId}`, async () => {
    if (!bridge!.retryItems) throw new Error('Retrying is unavailable in this window.');
    const task = { name: tasks.find(entry => entry.id === taskId)?.name ?? 'This task' };
    const answer = await bridge!.retryItems(vaultId, taskId, runId, paths);
    if (currentVault.current !== vaultId) return;
    const items = paths.length === 1 ? 'one item' : `${paths.length.toLocaleString('en-GB')} items`;
    setNote(answer.cancelled ? 'Nothing was sent, and the retry did not run.'
      : answer.preparing ? `${task.name}: finding out what retrying ${items} would send. You are asked before anything leaves this Mac.`
      : answer.state === 'queued' ? `${task.name}: retry of ${items} is queued. It starts when the worker is free. Other results are kept.`
      : answer.state && !ACTIVE.includes(answer.state) ? `${task.name}: the retry did not start. ${answer.reason ?? 'The reason was not reported.'}`
      : `${task.name}: retrying ${items}. Other results are kept.`);
  });
  const pause = (runId: string) => act('pause', () => bridge!.pause(vaultId, runId));
  const stop = (runId: string) => act('stop', () => bridge!.stop(vaultId, runId));
  /** A starter fills a task and saves it. It runs only when the person presses Run. */
  const useStarter = (starter: Starter) => act(`starter:${starter.id}`, async () => {
    if (!starter.spec) return;
    await bridge!.create(vaultId, starter.spec);
    setNote(`${starter.name} is in this vault's tasks. Nothing has run yet.`);
  });
  /** Unknown worker status starts nothing, and a requirement still missing is not something to wait behind. */
  const mayStart = !planError && !!plan && (!plan.blocked || !!plan.queueable);
  const makeSearchable = () => mayStart ? act('searchable', async () => {
    const answer = await bridge!.makeSearchable(vaultId);
    if(currentVault.current === vaultId) setNote(answer.state === 'queued' ? 'Make searchable is queued. It starts when the worker is free; it is not running yet.' : answer.state ? 'MultiWell is making this vault searchable. You can keep browsing.' : '');
  }) : Promise.resolve();
  /** Pause the job holding the worker. Main decides which job that is; only a confirmed blocker can be paused.
   * Resolves to main's answer when the pause was asked for, and null when it was not. */
  const pauseBlocking = async () => {
    if (planError || !plan?.blocker || !bridge?.pauseBlocking) return null;
    let paused: Awaited<ReturnType<NonNullable<typeof bridge.pauseBlocking>>> | null = null;
    await act('pauseBlocking', async () => {
      const answer = await bridge!.pauseBlocking!(vaultId);
      paused = answer;
      if(currentVault.current === vaultId) setNote(`Asked the job in ${answer.vaultName} to pause after the item it is on. Its results so far are kept.`);
    });
    return paused as Awaited<ReturnType<NonNullable<typeof bridge.pauseBlocking>>> | null;
  };
  return { available: !!bridge, view, cover: cover ?? EMPTY, loaded: !!cover, plan, planError, models, offered, withheld, tasks, searched, error, readError, note, busy, run, retry, pause, stop, useStarter, makeSearchable, pauseBlocking, mayStart, reload: () => load(true), starters: STARTERS };
}
export type ModelWork = ReturnType<typeof useModelWork>;

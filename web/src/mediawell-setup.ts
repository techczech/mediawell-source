// State for the Processing setup panel. The backend owns every path, plan and job; this hook
// only forwards the typed operations, keeps one operation in flight, and refuses to let a
// slow answer overwrite a newer choice. It subscribes once for the life of the window, so a
// job keeps being tracked while the panel is closed.
import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_ROLES, activationText, canBegin, isRefused, isRunning, visibleJobs, type ActivationOutcome, type JobProgress, type PlanView, type Refused, type Role, type SetupState } from './mediawell-setup-model';

export type Notice = { kind: 'info' | 'error'; text: string } | null;
export type Availability = 'checking' | 'available' | 'unavailable';
const UNAVAILABLE = 'Processing setup is not available in this copy of MultiWell. The library and your saved work are unaffected.';

export function useRuntimeSetup(afterSwitch: () => void) {
  const bridge = window.archiveDesktop?.runtimeSetup;
  const [open, setOpen] = useState(false);
  const [availability, setAvailability] = useState<Availability>(bridge ? 'checking' : 'unavailable');
  const [setup, setSetup] = useState<SetupState | null>(null);
  const [roles, setRolesState] = useState<Role[]>(DEFAULT_ROLES);
  const [plan, setPlan] = useState<PlanView | null>(null);
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState<Notice>(null);
  const [outcome, setOutcome] = useState<ActivationOutcome | null>(null);
  const [removal, setRemoval] = useState<{ job: string; text: string } | null>(null);
  const lock = useRef(false);        // one begin/resume/cancel/discard/activate/inspect/recheck at a time
  const pausing = useRef(false);
  const planEpoch = useRef(0);       // bumped whenever the choice or plan is replaced
  const outcomeRef = useRef<ActivationOutcome | null>(null);
  const outcomeSeq = useRef(0);      // accepted backend snapshots outrank an older operation reply
  const eventSeq = useRef(0);        // bumped by every pushed state
  const stateReq = useRef(0);        // latest state() request wins
  const alive = useRef(true);
  const afterSwitchRef = useRef(afterSwitch); afterSwitchRef.current = afterSwitch;

  const acceptOutcome = useCallback((next: ActivationOutcome | null) => {
    const previous = outcomeRef.current;
    // A snapshot can have been captured before a completed reply; no outcome is not a newer result.
    if (previous && (!next || Date.parse(next.at) < Date.parse(previous.at))) return;
    outcomeRef.current = next; setOutcome(next);
  }, []);

  const refreshState = useCallback(async () => {
    if (!bridge) return;
    const request = ++stateReq.current, seen = eventSeq.current;
    try {
      const next = await bridge.state();
      if (!alive.current || request !== stateReq.current || seen !== eventSeq.current) return;
      if (isRefused(next)) { setNotice({ kind: 'error', text: next.refused.message }); return; }
      outcomeSeq.current++; acceptOutcome(next.lastOutcome);
      setSetup(next); setAvailability('available');
    } catch {
      if (alive.current && request === stateReq.current) setAvailability(previous => previous === 'available' ? previous : 'unavailable');
    }
  }, [bridge, acceptOutcome]);

  useEffect(() => {
    alive.current = true;
    if (!bridge) return;
    const off = bridge.onChanged(next => { if (!alive.current) return; eventSeq.current++; outcomeSeq.current++; acceptOutcome(next.lastOutcome); setSetup(next); setAvailability('available'); });
    void refreshState();
    return () => { alive.current = false; off(); };
  }, [bridge, refreshState, acceptOutcome]);

  const resetPlan = () => { planEpoch.current++; setPlan(null); setAcknowledged([]); setNotice(null); };
  function setRoles(next: Role[]) { setRolesState(next); resetPlan(); setNotice(null); }
  const toggleRole = (role: Role) => setRoles(roles.includes(role) ? roles.filter(r => r !== role) : [...roles, role]);
  const toggleAcknowledge = (code: string) => setAcknowledged(list => list.includes(code) ? list.filter(c => c !== code) : [...list, code]);

  /** Adopt a plan. A different review means the person must read and acknowledge again. */
  function adopt(next: PlanView, keepAcknowledged: boolean) {
    planEpoch.current++;
    setPlan(next);
    setAcknowledged(list => keepAcknowledged ? list.filter(code => next.acknowledge.includes(code)) : []);
  }

  function refuse(refused: Refused['refused']) {
    if (refused.plan) { adopt(refused.plan, false); setNotice({ kind: 'info', text: 'Something changed since you reviewed this plan. Read the new plan below, then acknowledge it again.' }); return; }
    if (refused.code === 'planUnknown') resetPlan();
    setNotice({ kind: 'error', text: refused.message });
  }

  async function run(name: string, work: () => Promise<void>) {
    if (!bridge || lock.current) return;
    lock.current = true; setBusy(name); setNotice(null);
    try { await work(); }
    catch {
      await refreshState();
      if (alive.current) setNotice({ kind: 'error', text: 'MultiWell could not confirm whether that step completed. Check the preparation status before trying again.' });
    }
    finally { lock.current = false; if (alive.current) setBusy(''); }
  }

  const check = () => {
    if (!roles.length) return;
    const requested = [...roles];
    return run('inspect', async () => {
      const epoch = ++planEpoch.current;
      setRemoval(null);
      const result = await bridge!.inspect(requested);
      if (!alive.current || epoch !== planEpoch.current) return;
      if (isRefused(result)) { refuse(result.refused); return; }
      adopt(result, false);
    });
  };

  const recheck = () => {
    if (!plan) return;
    const previous = plan;
    return run('recheck', async () => {
      const epoch = ++planEpoch.current;
      const result = await bridge!.recheck(previous.plan);
      if (!alive.current || epoch !== planEpoch.current) return;
      if (isRefused(result)) { refuse(result.refused); return; }
      const changed = result.changed || result.review !== previous.review;
      adopt(result, !changed);
      setNotice(changed ? { kind: 'info', text: 'The plan changed since you reviewed it. Read it again and acknowledge it again before preparing.' } : { kind: 'info', text: 'Checked again: nothing changed.' });
    });
  };

  const begin = () => {
    const current = plan;
    if (!current || !canBegin(current, acknowledged, !!setup?.jobs.some(isRunning))) return;
    return run('begin', async () => {
      const result = await bridge!.begin(current.plan, current.review, current.acknowledge);
      if (!alive.current) return;
      if (isRefused(result)) { refuse(result.refused); return; }
      resetPlan();
      setNotice({ kind: 'info', text: 'Preparation started. You can close this panel; it keeps going.' });
      await refreshState();
    });
  };

  async function pause(job: JobProgress) {
    if (!bridge || pausing.current) return;
    pausing.current = true;
    try {
      const result = await bridge.pause(job.job);
      if (isRefused(result)) setNotice({ kind: 'error', text: result.refused.message });
      await refreshState();
    } catch {
      await refreshState();
      if (alive.current) setNotice({ kind: 'error', text: 'MultiWell could not confirm whether that preparation paused. Check its status before trying again.' });
    }
    finally { pausing.current = false; }
  }

  const resume = (job: JobProgress) => run('resume', async () => {
    const result = await bridge!.resume(job.job);
    if (isRefused(result)) setNotice({ kind: 'error', text: result.refused.message });
    await refreshState();
  });

  /** cancel and discard both return what was removed and what MediaWell kept. */
  const remove = (job: JobProgress, how: 'cancel' | 'discard') => run(how, async () => {
    const result = await bridge![how](job.job);
    if (isRefused(result)) setNotice({ kind: 'error', text: result.refused.message });
    else setRemoval({ job: job.job, text: result.removed && !result.retained.length ? 'Removed. Nothing was kept.' : result.removed ? `Removed, except ${result.retained.length} item${result.retained.length === 1 ? '' : 's'} MultiWell kept.` : `Nothing was removed. MultiWell kept ${result.retained.length} item${result.retained.length === 1 ? '' : 's'} it did not create or that changed.` });
    await refreshState();
  });

  const activate = (job: JobProgress) => run('activate', async () => {
    setOutcome(null);
    const seen = outcomeSeq.current;
    const result = await bridge!.activate(job.job);
    if (!alive.current) return;
    if (isRefused(result)) { setNotice({ kind: 'error', text: `${result.refused.message} Your current Library is unchanged.` }); await refreshState(); return; }
    // The response may trail a newer event or snapshot from another admitted client.
    const latest = outcomeRef.current;
    if (seen === outcomeSeq.current || !latest || Date.parse(result.at) > Date.parse(latest.at)) {
      outcomeSeq.current++; acceptOutcome(result);
    }
    stateReq.current++; // invalidate any state read begun before this reply
    // A new engine is serving the library: reload it and the engine status once.
    if (result.outcome !== 'failed') afterSwitchRef.current();
    await refreshState();
  });

  function openPanel() { setOpen(true); setNotice(null); void refreshState(); }
  function closePanel() { setOpen(false); }
  const jobs = visibleJobs(setup);
  const running = jobs.find(isRunning) ?? null;
  return { available: availability, open, openPanel, closePanel, setup, jobs, running, roles, toggleRole, plan, acknowledged, toggleAcknowledge,
    busy, notice, outcome, outcomeText: outcome ? activationText(outcome) : null,
    removal, unavailableText: UNAVAILABLE, dismissPlan: resetPlan, check, recheck, begin, pause, resume, remove, activate,
    canBegin: canBegin(plan, acknowledged, !!running) };
}
export type RuntimeSetup = ReturnType<typeof useRuntimeSetup>;

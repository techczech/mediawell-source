// Processing setup: a temporary panel beside the Library. The Library stays open and usable;
// closing the panel never cancels a preparation. Destinations are read from the existing
// Settings; this panel changes none of them.
import { useEffect, useRef } from 'react';
import { Server, Wrench, X } from 'lucide-react';
import type { DesktopState } from './archive-desktop-api';
import { PROVIDER_TEXT, ROLES, ROLE_TEXT, isRunning, type Role } from './mediawell-setup-model';
import type { RuntimeSetup } from './mediawell-setup';
import { SetupJobs, SetupModels } from './mediawell-setup-jobs';
import { SetupReview } from './mediawell-setup-review';
import './mediawell-setup.css';

function destinationText(state: DesktopState | null, role: Role): string {
  const route = state?.role_destinations?.[role];
  if (!route) return state ? 'Not reported by the engine' : 'Waiting for the engine';
  if (route.error) return `Needs attention: ${route.error}`;
  const where = PROVIDER_TEXT[route.provider] ?? 'A destination chosen in Settings';
  return route.provider === 'local' ? where : `${where}${route.model ? ` · ${route.model}` : ''}${route.consent ? '' : ' · transfer consent not given'}`;
}

export function SetupPanel({ setup, desktopState, openSettings, openModels, workBlock }: { setup: RuntimeSetup; desktopState: DesktopState | null; openSettings: (section?: string) => void; openModels: () => void; workBlock: string | null }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (setup.open) heading.current?.focus();
    // Later hands focus back to the entry that opened the panel.
    else if (wasOpen.current) document.querySelector<HTMLElement>('[data-setup-trigger]')?.focus();
    wasOpen.current = setup.open;
  }, [setup.open]);
  if (!setup.open) return null;
  const unavailable = setup.available === 'unavailable';
  const running = !!setup.running;
  return <aside className="mw-setup" aria-label="Processing setup" onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); setup.closePanel(); } }}>
    <header className="mw-setup-head">
      <h2 ref={heading} tabIndex={-1}><Wrench size={16} />Processing setup</h2>
      <button onClick={setup.closePanel} aria-label="Close processing setup and carry on in the library"><X size={14} />Later</button>
    </header>
    <div className="mw-setup-body">
      <p className="small">Your library is open and usable. Preparing local processing is optional and starts only when you choose it. Closing this panel does not stop a preparation.</p>
      {unavailable && <section role="status" className="mw-setup-blocked"><p>{setup.unavailableText}</p>
        <div className="mw-setup-actions"><button onClick={() => openSettings('inference')}><Server size={14} />Open inference Settings</button></div></section>}
      {setup.available === 'checking' && <p role="status" className="small muted">Checking what this copy of MediaWell can prepare…</p>}
      {setup.notice && <p className={`mw-setup-notice mw-setup-notice-${setup.notice.kind}`} role={setup.notice.kind === 'error' ? 'alert' : 'status'}>{setup.notice.text}</p>}
      {setup.busy && <p className="small muted" role="status">{{ inspect: 'Checking this Mac…', recheck: 'Checking this Mac again…', begin: 'Starting preparation…', activate: 'Switching packages…', resume: 'Resuming…', cancel: 'Removing…', discard: 'Removing…' }[setup.busy]}</p>}
      {!unavailable && <>
        <SetupJobs setup={setup} workBlock={workBlock} />
        {!running && <section className="mw-setup-choose" aria-labelledby="mw-setup-choose-title">
          <h3 id="mw-setup-choose-title">What would you like to prepare?</h3>
          <p className="small muted">Choose tasks to check. Nothing is downloaded until you review and confirm.</p>
          <fieldset disabled={!!setup.busy}>
            <legend className="mw-sr-only">Tasks to check</legend>
            {ROLES.map(role => <label key={role}>
              <input type="checkbox" checked={setup.roles.includes(role)} onChange={() => setup.toggleRole(role)} />
              <span><strong>{ROLE_TEXT[role].label}</strong><small>{ROLE_TEXT[role].purpose}</small><small>Runs on: {destinationText(desktopState, role)}</small></span>
            </label>)}
          </fieldset>
          <p className="small muted">Destinations come from Settings. A task sent to a server needs no packages here.</p>
          <div className="mw-setup-actions">
            <button className="mw-setup-primary" disabled={!setup.roles.length || !!setup.busy || setup.available !== 'available'} onClick={() => void setup.check()}>Check what is needed</button>
            <button onClick={() => openSettings('inference')}><Server size={14} />Change a destination in Settings</button>
          </div>
        </section>}
        {running && <p className="small muted" role="status">Another preparation is running, so a new check waits until it finishes or you pause it.</p>}
        {!running && <SetupReview setup={setup} openSettings={openSettings} />}
        <SetupModels state={desktopState} openModels={openModels} openSettings={openSettings} />
      </>}
    </div>
  </aside>;
}

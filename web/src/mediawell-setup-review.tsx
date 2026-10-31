import { AlertTriangle, Check, RefreshCw, Server } from 'lucide-react';
import { ROLE_TEXT, ROLES, ackCopy, approximate, blockCopy, componentState, exactBytes, formatBytes, issues, modelInventoryText, planKind, provider, totalText, type PlanView, type Role } from './mediawell-setup-model';
import type { RuntimeSetup } from './mediawell-setup';

const roleList = (roles: Role[]) => roles.map(role => ROLE_TEXT[role].label).join(', ');

function RoleRows({ plan }: { plan: PlanView }) {
  return <ul className="mw-setup-roles" aria-label="Where each task runs">
    {ROLES.filter(role => plan.roles[role]).map(role => {
      const entry = plan.roles[role];
      return <li key={role}>
        <strong>{ROLE_TEXT[role].label}</strong>
        <span>{entry.provider === 'local' ? 'Will run on this Mac' : `Settings sends this to ${provider(entry.provider)}`}</span>
        {entry.provider !== 'local' && <small>Nothing is prepared on this Mac for it. Changing the destination happens in Settings and needs your consent.</small>}
      </li>;
    })}
  </ul>;
}

function Figures({ plan }: { plan: PlanView }) {
  const archive = totalText(plan.packages.archiveBytes), installed = totalText(plan.totals.additionalInstalledBytes), peak = totalText(plan.totals.peakAdditionalBytes);
  const network = totalText(plan.totals.networkBytes);
  const memory = plan.memory;
  return <section aria-label="Download and disk figures">
    <h4>Packages and disk</h4>
    <dl className="mw-setup-figures">
      <div><dt>Packages to download now</dt><dd>{formatBytes(plan.packages.downloadBytes)} <small>exact · {exactBytes(plan.packages.downloadBytes)}</small></dd></div>
      <div><dt>Packages already here and verified</dt><dd>{formatBytes(plan.packages.reusedBytes)} <small>{exactBytes(plan.packages.reusedBytes)}</small></dd></div>
      <div><dt>All package archives</dt><dd>{archive.text}{archive.exact && <small> exact</small>}</dd></div>
      <div><dt>Extra installed space</dt><dd>{installed.text}</dd></div>
      <div><dt>Most extra space needed at one time</dt><dd>{peak.text}</dd></div>
      <div><dt>Where it goes</dt><dd>{plan.destination.label} <small>{plan.destination.writable ? 'writable' : 'not writable'}</small></dd></div>
      <div><dt>This Mac’s memory</dt><dd>{memory.physicalBytes === null ? 'Not reported' : `${formatBytes(memory.physicalBytes)} in total`}{memory.pressure && <small> · memory pressure {memory.pressure}</small>}
        <small className="mw-setup-block">{memory.qualification === 'no-local-inference-selected' ? 'No local task is selected, so this plan does not depend on memory.' : 'Total memory is not a test. MultiWell has not qualified how much memory these tasks need.'}</small></dd></div>
    </dl>
    <details className="mw-setup-details">
      <summary>How these figures are counted</summary>
      <p>The download figure is exact because every package has a pinned size. Installed and peak space cover the whole plan and can include model files, which this step does not download. Unknown means not measured, not zero.</p>
      <p>All downloads in the plan, including model files that are fetched later: {network.text}.</p>
    </details>
  </section>;
}

function Packages({ plan }: { plan: PlanView }) {
  if (!plan.packages.count) return null;
  return <details className="mw-setup-details" aria-label="Packages in this plan">
    <summary>{plan.packages.count} package{plan.packages.count === 1 ? '' : 's'}: names, versions and sizes</summary>
    <ul className="mw-setup-packages">
      {plan.packages.components.map(component => <li key={`${component.name}-${component.version}`}>
        <div><strong>{component.name}</strong> <small>{component.version}</small></div>
        <p>{component.purpose}</p>
        <small>{formatBytes(component.bytes)} · {exactBytes(component.bytes)} · {componentState(component.state, component.reused)}</small>
      </li>)}
    </ul>
  </details>;
}

function Models({ plan }: { plan: PlanView }) {
  const rows = ROLES.filter(role => plan.models[role]);
  if (!rows.length) return null;
  return <section aria-label="Models for these tasks">
    <h4>Models: a separate step</h4>
    <p className="muted small">This step does not download model files. Setup checks only its preparation inventory, not the complete model store. Models and readiness below reports the engine’s existing copies. Missing models can be downloaded in Models after you read and accept their licences.</p>
    <ul className="mw-setup-packages">
      {rows.map(role => {
        const model = plan.models[role];
        return <li key={role}>
          <div><strong>{ROLE_TEXT[role].label}</strong> <small>{model.repo}</small></div>
          <small>{approximate(model.catalogueEstimateBytes)} · {model.licence ? `Licence: ${model.licence}` : 'Licence not recorded in the plan'} · {modelInventoryText(model.state)}</small>
        </li>;
      })}
    </ul>
  </section>;
}

export function SetupReview({ setup, openSettings }: { setup: RuntimeSetup; openSettings: (section?: string) => void }) {
  const plan = setup.plan;
  if (!plan) return null;
  const kind = planKind(plan), blockers = issues(plan, 'blocking'), notes = issues(plan, 'uncertainty');
  const waiting = plan.acknowledge.filter(code => !setup.acknowledged.includes(code)).length;
  const allElsewhere = ROLES.filter(role => plan.roles[role]).every(role => plan.roles[role].provider !== 'local');
  return <section className="mw-setup-review" aria-labelledby="mw-setup-review-title">
    <h3 id="mw-setup-review-title">Review before preparing</h3>
    <p className="muted small">Nothing has been downloaded. This is what MultiWell found on this Mac just now.</p>
    <RoleRows plan={plan} />
    {kind === 'covered' && <p className="mw-setup-result" role="status"><Check size={15} />The running engine already includes these packages. There is nothing to prepare.</p>}
    {kind === 'nothing' && <p className="mw-setup-result" role="status"><Check size={15} />{allElsewhere ? 'These tasks run on the destinations you chose in Settings, so no local packages are added. ' : ''}They need nothing beyond the basic engine included with MultiWell. There is nothing to prepare.</p>}
    {kind !== 'covered' && kind !== 'nothing' && <Figures plan={plan} />}
    <Models plan={plan} />
    {blockers.length > 0 && <section className="mw-setup-blocked" role="alert" aria-label="Why this cannot start">
      <h4><AlertTriangle size={15} />Cannot prepare this on this Mac yet</h4>
      {blockers.map(item => { const copy = blockCopy(item.code, item.detail); return <div key={item.code}>
        <strong>{copy.title}</strong>{item.roles.length > 0 && <small> · {roleList(item.roles)}</small>}
        <p>{copy.body}</p>
        {copy.server && <p className="small">MultiWell never sends your media anywhere by itself. If you want a task handled elsewhere, choose a server for it in Settings and give consent there.</p>}
      </div>; })}
      <div className="mw-setup-actions"><button onClick={() => openSettings('inference')}><Server size={14} />Open inference Settings</button></div>
    </section>}
    {kind === 'start' && notes.length > 0 && <fieldset className="mw-setup-ack">
      <legend>Confirm what is not established</legend>
      <p className="small muted">Preparation starts only after you confirm each of these.</p>
      {notes.map(item => { const copy = ackCopy(item.code, item.detail); return <label key={item.code}>
        <input type="checkbox" checked={setup.acknowledged.includes(item.code)} onChange={() => setup.toggleAcknowledge(item.code)} />
        <span><strong>{copy.title}</strong>{item.roles.length > 0 && <small> · {roleList(item.roles)}</small>}<span className="mw-setup-block">{copy.body}</span></span>
      </label>; })}
    </fieldset>}
    <div className="mw-setup-actions">
      {kind === 'start' && <button className="mw-setup-primary" disabled={!setup.canBegin || !!setup.busy} onClick={() => void setup.begin()}>Prepare packages</button>}
      <button disabled={!!setup.busy} onClick={() => void setup.recheck()}><RefreshCw size={14} />Check again</button>
      <button disabled={!!setup.busy} onClick={setup.dismissPlan}>Change choices</button>
    </div>
    {kind === 'start' && !setup.canBegin && <p className="small muted" role="status">{setup.running ? 'Another preparation is running. Pause or finish it first.' : waiting ? `Confirm ${waiting} more item${waiting === 1 ? '' : 's'} above to continue.` : 'Review the plan again.'}</p>}
    {kind === 'start' && <p className="small muted">This prepares packages only. It does not process your media and does not download models.</p>}
    {kind !== 'covered' && kind !== 'nothing' && <Packages plan={plan} />}
  </section>;
}

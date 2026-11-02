// The Models place of a vault (contracts: modelwork). What is known per kind of file, the starter tasks, this
// vault's tasks with Run, Pause and Stop, the running, waiting and review banners, and the Local only setting.
// It reads everything from `useModelWork` and draws it; it decides nothing about what a number means.
// The questions that matter are main's own native dialogs, so none is drawn here: Run on a task that sends items
// off this Mac, and turning Local only off. A control no contract draws is not here: see the report.
import { FileText, Image as ImageIcon, Mic, Pause, Play, ShieldCheck, Square, TriangleAlert, Check, X, Download, Cpu } from 'lucide-react';
import type { ReactNode } from 'react';
import { AppWindow } from './app-window';
import type { FolderShell } from './folder-screen';
import type { VaultSession } from './vault-session';
import { PlaceSwitch, Switcher } from './vault-frame';
import type { ModelWork } from './models-session';
import { downloadWords, noun, starterCount, timeWords, type Card, type Starter, type TaskLine } from './tasks-api';
import './folder-screen.css';
import './vault-screens.css';
import './models-screens.css';

const ICONS = { mic: Mic, image: ImageIcon, file: FileText } as const;
const count = (value: number) => value.toLocaleString('en-GB');

function Meter({ done, of }: { done: number; of: number }) {
  return <span className="mx-meter" aria-hidden="true"><i style={{ width: `${of ? Math.min(100, (done / of) * 100) : 0}%` }} /></span>;
}

function KindCard({ card, work, onStarter, onShelf }: { card: Card; work: ModelWork; onStarter: (starter: Starter) => void; onShelf: (modelId?: string) => void }) {
  const Icon = ICONS[card.icon];
  const starter = card.next?.starter ? work.starters.find(entry => entry.id === card.next!.starter) : null;
  return <section className="mx-kind" data-part={`kind${card.id}`} aria-label={card.title}>
    <div className="mx-h"><span className="mx-ico"><Icon size={17} aria-hidden="true" /></span><div><b>{card.title}</b><br /><span className="mx-n">{card.about}</span></div></div>
    {card.meters.map(meter => <div className="mx-m" key={meter.label}>
      <span>{meter.label}</span><Meter done={meter.done} of={meter.of} /><span className="mx-v">{count(meter.done)} of {count(meter.of)}{meter.unit ? ` ${meter.unit}` : ''}</span>
    </div>)}
    {card.next && <div className="mx-nx">
      {card.next.shelf ? <button type="button" className="vs-btn sm pri" onClick={() => onShelf('generation')}>{card.next.label}</button>
        : starter ? <button type="button" className="vs-btn sm pri" disabled={!!work.busy} onClick={() => onStarter(starter)}>{card.next.label}</button> : null}
    </div>}
  </section>;
}

function StarterCard({ starter, work, existing, onUse, onShelf, cover }: { starter: Starter; work: ModelWork; existing: boolean; onUse: (starter: Starter) => void; onShelf: (modelId?: string) => void; cover: ModelWork['cover'] }) {
  return <div className={`mx-sc${starter.unavailable ? ' na' : ''}`} data-part={starter.id === 'faces' ? 'starterfaces' : 'starter'}>
    <b>{starter.name}</b>
    <span>{starter.says}</span>
    <span className="mx-k">{starterCount(starter, cover)}</span>
    <span className="mx-k">{starter.unavailable ?? `${starter.model}, runs on this Mac`}</span>
    {starter.unavailable ? <button type="button" className="vs-btn sm" onClick={() => onShelf()}>See models</button>
      : existing ? <span className="mx-k">Already in this vault's tasks.</span>
        : <button type="button" className="vs-btn sm pri" disabled={!!work.busy} onClick={() => onUse(starter)}>Use this task</button>}
  </div>;
}

/** Making the vault searchable, said from the engine's own plan: what is done, what is not, what it needs first. */
function SearchPanel({ work, onShelf }: { work: ModelWork; onShelf: (modelId?: string) => void }) {
  const { plan, planError } = work;
  if (!plan) return planError ? <div className="mx-search"><b>Find things in this vault</b><span className="mx-warn" role="alert">{planError}</span></div> : null;
  const total = plan.coverage.total;
  const left = Object.values(plan.toDo).reduce((sum, value) => sum + (value ?? 0), 0);
  const missing = plan.model.status !== 'ready';
  return <section className="mx-search" data-part="searchplan" aria-label="Find things in this vault">
    <div className="mx-h"><span className="mx-ico"><Cpu size={17} aria-hidden="true" /></span><div><b>Find things in this vault</b><br />
      <span className="mx-n">{total.items === 0 ? 'Nothing in this vault to search yet.' : `${count(total.embedded)} of ${noun(total.items, 'item')} can be found by meaning${left ? `. ${count(left)} not yet.` : '.'}`}</span></div></div>
    {plan.rebuild.needed && <p className="mx-warn" role="status">{`This vault's search index was made by a different model, so it cannot be searched until it is rebuilt. Nothing is mixed in the meantime.`}</p>}
    {missing && <p className="mx-warn" role="status">{plan.model.name} is not on this Mac yet. {plan.model.status === 'downloading' ? 'It is still downloading.' : `Getting it downloads ${(plan.model.downloadBytes / 1e9).toFixed(1)} GB once.`}</p>}
    {!missing && left > 0 && !plan.rebuild.needed && <p className="mx-k">Runs on this Mac. Nothing leaves it. Time: {timeWords(plan.time)}.</p>}
    {plan.blocked && !missing && !plan.rebuild.needed && <p className="mx-warn" role="status">{plan.blocked}</p>}
    <div className="mx-nx">
      {missing ? <button type="button" className="vs-btn sm pri" onClick={() => onShelf('embedding')}>Get this model</button>
        : left > 0 && !plan.blocked ? <button type="button" className="vs-btn sm pri" disabled={!!work.busy} onClick={() => void work.makeSearchable()}>Make this vault searchable</button> : null}
    </div>
  </section>;
}

function RowButtons({ line, work, onShelf }: { line: TaskLine; work: ModelWork; onShelf: (modelId?: string) => void }) {
  const run = line.task.lastRun;
  if (line.state === 'running' && run) return <button type="button" className="vs-btn sm" disabled={!!work.busy} onClick={() => void work.pause(run.runId)}>Pause</button>;
  if (line.state === 'waiting' && line.task.model.source === 'multiwell' && line.waitingFor) return <button type="button" className="vs-btn sm pri" onClick={() => onShelf(line.task.model.id)}>Get this model</button>;
  return <button type="button" className="vs-btn sm pri" disabled={!!work.busy} onClick={() => void work.run(line.task)}>Run</button>;
}

function TaskTable({ work, onShelf }: { work: ModelWork; onShelf: (modelId?: string) => void }) {
  const lines = work.view!.lines;
  if (!lines.length) return null;
  return <>
    <div className="mx-sh" data-part="tasks"><span>This vault's tasks</span><span className="mx-sp" /><span className="mx-mut">A task is an instruction you wrote, saved with its model and when it runs.</span></div>
    <div className="mx-tbl" role="table" aria-label="This vault's tasks">
      <div className="mx-tr hd" role="row"><div role="columnheader">Task</div><div role="columnheader">Works on</div><div role="columnheader">Model</div><div role="columnheader">Runs</div><div role="columnheader">Last run and what it made</div><div role="columnheader" /></div>
      {lines.map(line => <div className="mx-tr" role="row" key={line.task.id}>
        <div role="cell"><b>{line.task.name}</b><span className="mx-sub">{line.task.instruction.length > 90 ? `${line.task.instruction.slice(0, 90)}…` : line.task.instruction}</span>{!line.task.review && <span className="mx-pill ok">No review needed</span>}</div>
        <div role="cell">{line.works}</div>
        <div role="cell" className="mx-mod">{line.modelName}{line.leaves && <span className="mx-pill warn">{line.leaves}</span>}</div>
        <div role="cell">{line.runs}</div>
        <div role="cell">{line.state === 'running' && line.progress ? <>Running now: {count(line.progress.done)} of {count(line.progress.of)}<Meter done={line.progress.done} of={line.progress.of} /></>
          : line.state === 'waiting' && line.waitingFor ? <span className="mx-warnt">Waiting for {line.waitingFor}.</span>
            : line.state === 'paused' ? <>Paused. {line.last}</>
              : line.state === 'review' ? <>{line.last} <b>{count(line.waitingCount)} waiting for review</b>.</> : line.last}</div>
        <div role="cell" className="mx-acts"><RowButtons line={line} work={work} onShelf={onShelf} /></div>
      </div>)}
    </div>
  </>;
}

function Banners({ work, onShelf }: { work: ModelWork; onShelf: (modelId?: string) => void }) {
  const view = work.view!;
  return <>
    {view.running && <div className="mx-ban run" data-part="runbanner" role="status">
      <Play size={15} aria-hidden="true" />
      <span><b>Running:</b> {view.running.task.name}, {count(view.running.run.done)} of {noun(view.running.of, 'item')}. You can keep browsing.</span>
      <Meter done={view.running.run.done} of={view.running.of} /><span className="mx-sp" />
      <button type="button" className="vs-btn sm" disabled={!!work.busy} onClick={() => void work.pause(view.running!.run.runId)}><Pause size={13} aria-hidden="true" />Pause</button>
      <button type="button" className="vs-btn sm" disabled={!!work.busy} onClick={() => void work.stop(view.running!.run.runId)}><Square size={13} aria-hidden="true" />Stop</button>
    </div>}
    {view.waiting && <div className="mx-ban warn" data-part="waitbanner" role="status">
      <TriangleAlert size={15} aria-hidden="true" />
      <span><b>{noun(view.waiting.tasks, 'task')} {view.waiting.tasks === 1 ? 'is' : 'are'} waiting for a model that is not on this Mac:</b> {view.waiting.names.join(', ')} ({downloadWords(view.waiting.model)}).</span><span className="mx-sp" />
      <button type="button" className="vs-btn sm pri" onClick={() => onShelf(view.waiting!.model?.id)}><Download size={13} aria-hidden="true" />Get this model</button>
    </div>}
    {view.review && <div className="mx-ban rev" data-part="reviewbanner" role="status">
      <Check size={15} aria-hidden="true" />
      <span><b>{view.review.task.name} has finished.</b> {noun(view.review.results, 'result')} {view.review.results === 1 ? 'is' : 'are'} waiting for you. Nothing has entered the record yet.</span>
    </div>}
  </>;
}

function LocalOnly({ on, busy, onToggle }: { on: boolean; busy: boolean; onToggle: () => void }) {
  return <div className={`mx-note${on ? '' : ' warn'}`} data-part="localonly">
    {on ? <ShieldCheck size={16} aria-hidden="true" /> : <TriangleAlert size={16} aria-hidden="true" />}
    <span>{on ? <><b>Local only is on for this vault.</b> Nothing from it leaves this Mac, and only models on this Mac are used. This is the default.</>
      : <><b>Local only is off for this vault.</b> Tasks here can use an external service you have added a key for. Each run asks first and says what will leave this Mac.</>}</span>
    <span className="mx-sp" />
    <button type="button" role="checkbox" aria-checked={on} className={`mx-opt${on ? ' on' : ''}`} data-part="localtoggle" disabled={busy} onClick={onToggle}>
      <span className="mx-bx">{on && <Check size={12} strokeWidth={3.5} aria-hidden="true" />}</span><span>Local only</span>
    </button>
  </div>;
}

export function ModelsScreen({ session, shell, work, itemsLine, onVaults, onNew, onSwitch, onFiles, onShelf, onProcessing }: {
  session: VaultSession; shell: FolderShell; work: ModelWork; itemsLine: string | null;
  onVaults: () => void; onNew: () => void; onSwitch: (id: string) => void; onFiles: () => void; onShelf: (modelId?: string) => void;
  /** Transcription is not yet a task of the engine: this opens the processing that does it today. */
  onProcessing: () => void;
}) {
  const open = session.current!.view;
  const view = work.view;
  const localOnly = open.localOnly;
  const use = (starter: Starter) => { if (starter.viaProcessing) onProcessing(); else void work.useStarter(starter); };
  const existing = (starter: Starter) => work.tasks.some(task => task.name === starter.name);
  let body: ReactNode;
  if (!work.available) body = <div className="mx-note warn" role="alert"><TriangleAlert size={16} aria-hidden="true" /><span>Model work is not available in this window.</span></div>;
  else if (!view) body = work.readError || work.error ? <div className="mx-note warn" role="alert"><TriangleAlert size={16} aria-hidden="true" /><span>{work.readError || work.error}</span></div> : <p className="mx-mut" role="status">Counting what is in this vault…</p>;
  else body = <>
    <Banners work={work} onShelf={onShelf} />
    <div className="mx-wrap">
      <LocalOnly on={localOnly} busy={!!session.opening} onToggle={() => void session.setLocalOnly(!localOnly)} />
      {[work.readError, work.error].filter(Boolean).map(text => <div className="mx-note warn" role="alert" key={text}><TriangleAlert size={16} aria-hidden="true" /><span>{text}</span></div>)}
      {work.note && <div className="mx-note" role="status"><span>{work.note}</span></div>}
      <div className="mx-sh" data-part="known"><span>What is known about this archive</span></div>
      <div className="mx-kinds">{view.cards.map(card => <KindCard key={card.id} card={card} work={work} onStarter={use} onShelf={onShelf} />)}</div>
      <SearchPanel work={work} onShelf={onShelf} />
      {view.empty && <>
        <div className="mx-sh" data-part="starters"><span>Starter tasks. Pick one to fill in a task, then run it when you are ready.</span></div>
        <div className="mx-start">{work.starters.map(starter => <StarterCard key={starter.id} starter={starter} work={work} cover={work.cover} existing={existing(starter)} onUse={use} onShelf={() => onShelf()} />)}</div>
      </>}
      <TaskTable work={work} onShelf={onShelf} />
    </div>
  </>;
  return <AppWindow
    back={{ label: 'Your vaults', onBack: onVaults }}
    location={<><h1 ref={shell.heading} tabIndex={-1} className="fo-name vf-h1"><Switcher name={open.name} session={session} onVaults={onVaults} onNew={onNew} onSwitch={onSwitch} /></h1>{itemsLine && <span className="fo-count">, {itemsLine}</span>}</>}
    find={null}
    bindings={shell.bindings} onPalette={shell.onPalette} onCheat={shell.onCheat} onSettings={shell.onSettings}
    status={work.busy ? <span role="status">Working…</span> : null}>
    <div className="mx-stage">
      <div className="mx-fbar">
        <PlaceSwitch place="models" onFiles={onFiles} onModels={() => {}} />
        <span className="mx-mut">What MultiWell and its models have done with this archive</span>
        <span className="mx-sp" />
        <button type="button" className="vs-btn" data-part="shelf" onClick={() => onShelf()}><Cpu size={14} aria-hidden="true" /><span>Model shelf</span></button>
      </div>
      {session.error && <div className="mw-banner warning" role="alert"><span>{session.error}</span><button type="button" onClick={session.clearError}>Dismiss</button></div>}
      {session.notes.map(item => <div key={item.id} className="mw-banner" role="status"><span>{item.text}</span><button type="button" aria-label="Dismiss note" onClick={() => session.dismiss(item.id)}><X size={12} aria-hidden="true" /></button></div>)}
      {body}
    </div>
  </AppWindow>;
}

// Standalone renderer fixture. All records and bridge replies are invented.
// #check runs the assertions. #row-refused, #reasons-refused and #empty draw those states.
import { createRoot } from 'react-dom/client';
import { useEffect } from 'react';
import type { ModelWork } from './models-session';
import { FailuresView } from './process-failures';
import type { ProcessView } from './process-worklist';
import type { FailedItem, FailureReason, ReasonFilter, TaskBridge, TaskRow } from './tasks-api';
import './session-styles.css';
import './archive-desktop.css';
import './mediawell-views.css';
import './models-screens.css';
import './process-triage.css';

const vault = 'fixture-vault';
const taskId = 'fixture-task';
const runId = 'fixture-run';
const taskView: ProcessView = { at: 'failures', taskId };
const runView: ProcessView = { ...taskView, runId };
const reason = 'Original changed.';
const other = 'Original unavailable.';
const firstPage = Array.from({ length: 200 }, (_, index): FailedItem => ({
  path: `invented/Estuary-${index + 1}.jpg`, kind: 'image', reason,
}));
const allFirstPage: FailedItem[] = [{ path: 'invented/Caldera.jpg', kind: 'image', reason: other }, ...firstPage.slice(0, 199)];
const secondPage: FailedItem[] = [{ path: 'invented/Estuary-201.jpg', kind: 'image', reason }];
const reasons: FailureReason[] = [{ reason, count: 201 }, { reason: other, count: 1 }];
const task: TaskRow = {
  id: taskId, name: 'Describe fixture pictures', instruction: 'Describe this picture.',
  scope: { type: 'kind', kinds: ['image'] }, schedule: 'manual', review: true,
  created_at: '2026-12-06', version: 1, model: { source: 'multiwell', id: 'generation' },
  output: { kind: 'description', field: 'description' }, lastRun: null, outstandingFailed: 202,
};
const root = createRoot(document.querySelector('#root')!);
const result = document.querySelector('#result')!;
const faults: string[] = [];
let assertions = 0;

function check(condition: unknown, message: string) {
  assertions++;
  if (!condition) faults.push(message);
}

async function waitFor(condition: () => boolean, message: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

const rows = () => [...document.querySelectorAll('[data-failure-row]')];
const firstRowIs = (name: string) => rows()[0]?.querySelector('.mw-name')?.textContent === name;
const alerts = () => [...document.querySelectorAll('[data-failures] [role="alert"]')].map(alert => alert.textContent ?? '');
const readChecks = () => document.querySelectorAll('[data-retry-item]:checked').length;
const review = () => document.querySelector<HTMLButtonElement>('[data-retry-confirm]')!;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[data-failures] button')]
  .find(entry => entry.textContent?.trim() === label);
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

type Read = [route: 'task' | 'run', vault: string, id: string, offset: number, filter?: ReasonFilter];
type ReasonsRead = [route: Read[0], vault: string, id: string];

type Fixture = {
  page: (read: Read) => Promise<FailedItem[]>;
  reasons: (read: ReasonsRead) => Promise<FailureReason[]>;
};

function CommitReceipt({ done }: { done: () => void }) {
  useEffect(done, [done]);
  return null;
}

function mount(key: string, fixture: Fixture, failedCount = 202, view = taskView) {
  const pages: Read[] = [];
  const lists: ReasonsRead[] = [];
  const taskRetries: unknown[][] = [];
  const taskRuns: unknown[][] = [];
  const readPage = async (...read: Read) => {
    pages.push(read);
    return { failures: await fixture.page(read) };
  };
  const readReasons = (...read: ReasonsRead) => {
    lists.push(read);
    return fixture.reasons(read);
  };
  const tasks = {
    outstandingFailures: (vault, task, offset = 0, filter) => readPage('task', vault, task, offset, filter),
    failures: (vault, run, offset = 0, filter) => readPage('run', vault, run, offset, filter),
    outstandingReasons: (vault, task) => readReasons('task', vault, task),
    failureReasons: (vault, run) => readReasons('run', vault, run),
    retryItems: async (...args) => { taskRetries.push(args); return {}; },
    run: async (...args) => { taskRuns.push(args); return {}; },
  } satisfies Pick<TaskBridge, 'outstandingFailures' | 'failures' | 'outstandingReasons' | 'failureReasons' | 'retryItems' | 'run'>;
  window.archiveDesktop = { tasks } as unknown as typeof window.archiveDesktop;
  const work = { available: true, tasks: [{ ...task, outstandingFailed: failedCount }], busy: null } as ModelWork;
  let currentVault = vault;
  let currentView = view;
  const draw = (onCommit?: () => void) => root.render(
    <main className="mw-app pt-body">
      <FailuresView key={key} vault={currentVault} work={work} view={currentView}
        back={() => {}} onRetry={ask => void tasks.retryItems(currentVault, ask.taskId, ask.runId, ask.paths)} />
      {onCommit && <CommitReceipt done={onCommit} />}
    </main>);
  const show = (nextVault: string, nextView: ProcessView) => {
    currentVault = nextVault;
    currentView = nextView;
    draw();
  };
  // Request a commit in the next browser task, after the reply's promise callbacks have run.
  const afterReply = () => new Promise<void>(resolve => setTimeout(() => draw(resolve), 0));
  draw();
  return { pages, lists, taskRetries, taskRuns, show, afterReply };
}

const scopeOf = (view: ProcessView, from = vault): ReasonsRead => view.runId ? ['run', from, view.runId] : ['task', from, view.taskId!];

async function rowRefused(assert: boolean, view = taskView) {
  let refuse = true;
  const scope = scopeOf(view);
  const calls = mount(`row-refused-${scope[0]}`, {
    page: async ([, , , offset, filter]) => {
      if (filter === reason && offset === 200 && refuse) throw new Error('fixture row read refused');
      if (offset === 200) return secondPage;
      return filter === reason ? firstPage : allFirstPage;
    },
    reasons: async () => reasons,
  }, 202, view);
  await waitFor(() => rows().length === 200 && !!button('Original changed 201'), 'Initial rows and chips did not load');
  button('Original changed 201')!.click();
  const filteredFirst: Read = [...scope, 0, reason];
  await waitFor(() => same(calls.pages.at(-1), filteredFirst) && firstRowIs('Estuary-1.jpg'), 'Selected reason did not load');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1 && !review().disabled, 'Checking a row did not enable review');
  button('Next')!.click();
  await waitFor(() => alerts().some(text => text.includes('could not read the failed items')), 'Refused page did not produce a row alert');
  if (!assert) return;

  const filteredSecond: Read = [...scope, 200, reason];
  check(same(calls.pages.at(-1), filteredSecond), 'The refused page must be the second page of the selected reason');
  check(rows().length === 0 && review().disabled && !document.body.textContent?.includes('No failed items'), 'A refused page must clear rows and checks and must not claim the page is empty');
  const retry = button('Reload failed items');
  check(retry, 'A refused row page needs an in-place Reload failed items button');
  if (retry) {
    const before = calls.pages.length;
    refuse = false;
    retry.click();
    await waitFor(() => firstRowIs('Estuary-201.jpg'), 'Retry did not restore the selected row page');
    check(same(calls.pages.slice(before), [filteredSecond]), 'Retry must read exactly the same scope, reason and offset');
    check(same(calls.lists, [scope]), 'Retrying rows must leave the reason-list read alone');
    check(button('Original changed 201')?.getAttribute('aria-pressed') === 'true' && document.querySelector('ol')?.start === 201, 'Retry must keep the selected chip and page position');
    check(readChecks() === 0 && review().disabled && alerts().length === 0, 'Recovered rows must be unchecked and the row alert cleared');
    button('Previous')!.click();
    await waitFor(() => firstRowIs('Estuary-1.jpg') && !!button('Next'), 'Previous did not return to the first page of the selected reason');
    button('Next')!.click();
    await waitFor(() => firstRowIs('Estuary-201.jpg'), 'Next did not return to the recovered page');
    check(same(calls.pages.slice(before + 1), [filteredFirst, filteredSecond]), 'Healthy paging after retry must retain the reason and route');
  }
  check(calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Retrying a row read must make zero task-retry and task-run calls');
}

async function reasonsRefused(assert: boolean, view = taskView) {
  let refuse = true;
  const scope = scopeOf(view);
  const calls = mount(`reasons-refused-${scope[0]}`, {
    page: async () => [{ path: 'invented/Basin.jpg', kind: 'image', reason }],
    reasons: async () => {
      if (refuse) throw new Error('fixture reasons read refused');
      return [{ reason, count: 1 }];
    },
  }, 1, view);
  await waitFor(() => firstRowIs('Basin.jpg'), 'Available rows did not load after a reason-list refusal');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1 && !review().disabled, 'Rows were unusable after a reason-list refusal');
  if (!assert) return;

  check(alerts().some(text => text.includes('could not read the failure reasons')), 'A refused reason list must show its own alert while rows remain usable');
  const retry = button('Reload failure reasons');
  check(retry, 'A refused reason list needs its own in-place retry button');
  if (retry) {
    refuse = false;
    retry.click();
    await waitFor(() => !!button('Original changed 1'), 'Retry did not restore the reason chips');
    check(same(calls.lists, [scope, scope]), 'Retry must read the same reason list exactly once');
    check(same(calls.pages, [[...scope, 0, undefined]]) && readChecks() === 1 && !review().disabled, 'Reason-list retry must keep available rows and their checks usable');
    check(alerts().length === 0, 'Recovering the reason list must clear its alert');
  }
  check(calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Retrying a reason read must make zero task-retry and task-run calls');
}

async function empty(assert: boolean) {
  const calls = mount('empty', { page: async () => [], reasons: async () => [] }, 0);
  await waitFor(() => document.body.textContent?.includes('No failed items that have not been done since.') === true, 'Genuine empty page did not show the empty status');
  if (!assert) return;
  check(alerts().length === 0 && !button('Reload failed items') && !button('Reload failure reasons'), 'A successful empty page must not show a read error or a retry button');
  check(calls.pages.length === 1 && calls.lists.length === 1 && calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'A genuine empty result must use only the two read calls');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function lateRowReplies() {
  const oldRetry = deferred<FailedItem[]>();
  const oldFilter = deferred<FailedItem[]>();
  let refuse = true;
  const calls = mount('late-row-replies', {
    page: async ([, , , offset, filter]) => {
      if (filter === other) return oldFilter.promise;
      if (filter !== reason) return allFirstPage;
      if (offset === 0) return firstPage;
      if (refuse) { refuse = false; throw new Error('fixture page refused'); }
      return oldRetry.promise;
    },
    reasons: async () => reasons,
  }, 202, runView);
  const scope = scopeOf(runView);
  await waitFor(() => firstRowIs('Caldera.jpg') && !!button('Original changed 201'), 'Run page did not open');
  button('Original changed 201')!.click();
  await waitFor(() => firstRowIs('Estuary-1.jpg') && !!button('Next'), 'Run filter did not open');
  button('Next')!.click();
  await waitFor(() => !!button('Reload failed items'), 'Refused run page had no reload control');
  button('Reload failed items')!.click();
  await waitFor(() => calls.pages.filter(read => same(read, [...scope, 200, reason])).length === 2, 'Run page retry was not requested');
  button('Original unavailable 1')!.click();
  await waitFor(() => same(calls.pages.at(-1), [...scope, 0, other]), 'Second run filter did not request its page');
  button('All failures 202')!.click();
  await waitFor(() => firstRowIs('Caldera.jpg'), 'Current unfiltered run page did not load');

  oldRetry.resolve(secondPage);
  await calls.afterReply();
  check(firstRowIs('Caldera.jpg'), 'A late retry result must not replace the current run page');
  oldFilter.reject(new Error('old filter refused'));
  await calls.afterReply();
  check(alerts().length === 0, 'A late filter refusal must not add an alert to the current run page');
  check(calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Superseded reads must make zero task-retry and task-run calls');
}

async function switchScopeDuringReads(nextVault: string, nextView: ProcessView) {
  const nextScope = scopeOf(nextView, nextVault);
  const oldPage = deferred<FailedItem[]>();
  const oldReasons = deferred<FailureReason[]>();
  let refuseReasons = true;
  const calls = mount(`changed-scope-${nextVault}-${nextScope[0]}`, {
    page: async ([route, from, id, offset]) => {
      if (same([route, from, id], nextScope)) return [{ path: 'invented/Summit.jpg', kind: 'image', reason: other }];
      return offset === 0 ? allFirstPage : oldPage.promise;
    },
    reasons: async read => {
      if (same(read, nextScope)) return [{ reason: other, count: 1 }];
      if (refuseReasons) { refuseReasons = false; throw new Error('fixture reason list refused'); }
      return oldReasons.promise;
    },
  });
  await waitFor(() => !!button('Reload failure reasons') && !!button('Next'), 'Task scope did not show the reason refusal alongside its rows');
  button('Reload failure reasons')!.click();
  await waitFor(() => calls.lists.length === 2, 'Task reason retry was not requested');
  button('Next')!.click();
  await waitFor(() => same(calls.pages.at(-1), ['task', vault, taskId, 200, undefined]), 'The old task page was not pending');

  calls.show(nextVault, nextView);
  await waitFor(() => firstRowIs('Summit.jpg') && !!button('Original unavailable 1'), 'New scope did not open with its own rows and chips');
  check(same(calls.pages.at(-1), [...nextScope, 0, undefined]) && document.querySelector('ol')?.start === 1,
    'A new scope must start at its unfiltered first page');
  check(same(calls.lists.at(-1), nextScope), 'The new scope must read its own reason list');

  oldReasons.resolve(reasons);
  oldPage.reject(new Error('old task page refused'));
  await calls.afterReply();
  check(firstRowIs('Summit.jpg') && !!button('Original unavailable 1') && !button('Original changed 201') && alerts().length === 0,
    'Late task replies must leave the new scope’s rows, chips and alerts alone');
  check(calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Changing scope must make zero task-retry and task-run calls');
}

async function checkAll() {
  const scenarios = [
    ['task row read', () => rowRefused(true, taskView)],
    ['task reason list', () => reasonsRefused(true, taskView)],
    ['run row read', () => rowRefused(true, runView)],
    ['run reason list', () => reasonsRefused(true, runView)],
    ['genuine empty result', () => empty(true)],
    ['superseded row replies', lateRowReplies],
    ['vault change', () => switchScopeDuringReads('fixture-second-vault', taskView)],
    ['route change', () => switchScopeDuringReads(vault, runView)],
  ] as const;
  for (const [name, scenario] of scenarios) {
    const before = faults.length;
    try { await scenario(); }
    catch (error) { faults.push(String(error)); }
    for (let index = before; index < faults.length; index++) faults[index] = `${name}: ${faults[index]}`;
  }
  result.textContent = faults.length ? `FAIL\n${faults.join('\n')}` : `PASS ${assertions}`;
}

const scene = location.hash.slice(1);
if (scene === 'check') void checkAll();
else void (scene === 'reasons-refused' ? reasonsRefused(false) : scene === 'empty' ? empty(false) : rowRefused(false))
  .catch(error => { result.textContent = String(error); });

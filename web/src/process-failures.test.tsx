// Standalone renderer fixture. All records and bridge replies are invented.
// #check runs the assertions. #row-refused, #reasons-refused and #empty draw those states.
import { createRoot } from 'react-dom/client';
import { useEffect } from 'react';
import type { ModelWork } from './models-session';
import { FailuresView, type RetryAsk } from './process-failures';
import type { ProcessView } from './process-worklist';
import { GENERIC_REASON, UNKNOWN_REASON } from './tasks-api';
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
const retryNotice = () => [...document.querySelectorAll('[data-failures] [role="status"]')]
  .map(status => status.textContent ?? '').find(text => text.startsWith('Retry checks were cleared'));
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
  const reviewRequests: RetryAsk[] = [];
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
        back={() => {}} onRetry={ask => { reviewRequests.push(ask); }} />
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
  return { pages, lists, taskRetries, taskRuns, reviewRequests, show, afterReply };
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
  check(calls.reviewRequests.length === 0 && calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Retrying a row read must make zero task-retry and task-run calls');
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
  check(calls.reviewRequests.length === 0 && calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Retrying a reason read must make zero task-retry and task-run calls');
}

async function refreshSelectedReason() {
  let reportedCount = 201;
  const scope = scopeOf(taskView);
  const calls = mount('refresh-selected-reason', {
    page: async ([, , , offset, filter]) => {
      if (offset === 200) return secondPage;
      return filter === reason ? firstPage : allFirstPage;
    },
    reasons: async () => [{ reason, count: reportedCount }, { reason: other, count: 1 }],
  });
  await waitFor(() => firstRowIs('Caldera.jpg') && !!button('Original changed 201'), 'Task page did not open');
  button('Original changed 201')!.click();
  await waitFor(() => firstRowIs('Estuary-1.jpg') && !!button('Next'), 'Task reason did not open');
  button('Next')!.click();
  await waitFor(() => firstRowIs('Estuary-201.jpg') && !!button('Previous'), 'Task reason did not reach the next page');
  button('Previous')!.click();
  await waitFor(() => firstRowIs('Estuary-1.jpg') && !!button('Next'), 'Task reason did not return to the first page');
  check(same(calls.lists, [scope]), 'Selecting a reason and paging must not request fresh reasons');

  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1, 'Task row could not be checked');
  reportedCount = 200;
  const refresh = button('Refresh failure reasons');
  check(refresh, 'A selected reason needs an explicit Refresh failure reasons control');
  if (!refresh) return;
  refresh.click();

  await waitFor(() => !!button('Original changed 200') && firstRowIs('Estuary-1.jpg'), 'The refreshed task page did not load');
  check(same(calls.lists, [scope, scope]), 'Refresh must read the same reason list exactly once');
  check(button('Original changed 200')?.getAttribute('aria-pressed') === 'true', 'Refresh must retain the selected reason');
  check(!button('Next'), 'The refreshed count of 200 must hide Next without reselecting the reason');
  check(readChecks() === 1 && !review().disabled && !retryNotice(), 'A count-only task refresh on a valid page must keep its checks without a notice');
  check(same(calls.pages, [[...scope, 0, undefined], [...scope, 0, reason], [...scope, 200, reason], [...scope, 0, reason], [...scope, 0, reason]]),
    'A count-only task refresh must reread the current page once');
}

async function empty(assert: boolean) {
  const calls = mount('empty', { page: async () => [], reasons: async () => [] }, 0);
  await waitFor(() => document.body.textContent?.includes('No failed items that have not been done since.') === true, 'Genuine empty page did not show the empty status');
  if (!assert) return;
  check(alerts().length === 0 && !button('Reload failed items') && !button('Reload failure reasons'), 'A successful empty page must not show a read error or a retry button');
  check(calls.pages.length === 1 && calls.lists.length === 1 && calls.reviewRequests.length === 0 && calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'A genuine empty result must use only the two read calls');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function refreshWithDepartedCheck(view: ProcessView) {
  const scope = scopeOf(view);
  const replacement = deferred<FailedItem[]>();
  const [departed, remaining, unchecked] = [201, 202, 203].map(index => ({
    path: `invented/Estuary-${index}.jpg`, kind: 'image', reason,
  } satisfies FailedItem));
  let reported = 203;
  const calls = mount(`refresh-with-departed-check-${scope[0]}`, {
    page: async ([, , , offset, filter]) => offset === 200
      ? reported === 203 ? [departed, remaining, unchecked] : replacement.promise
      : filter === reason ? firstPage : allFirstPage,
    reasons: async () => [{ reason, count: reported }, { reason: other, count: 1 }],
  }, 204, view);
  await waitFor(() => firstRowIs('Caldera.jpg') && !!button('Original changed 203'), 'Initial page did not open');
  button('Original changed 203')!.click();
  await waitFor(() => firstRowIs('Estuary-1.jpg') && !!button('Next'), 'The selected first page did not open');
  button('Next')!.click();
  await waitFor(() => firstRowIs('Estuary-201.jpg'), 'The selected second page did not open');

  const checkedNames = () => rows().filter(row => row.querySelector('input:checked')).map(row => row.querySelector('.mw-name')?.textContent);
  rows()[0].querySelector('input')!.click();
  rows()[1].querySelector('input')!.click();
  await waitFor(() => readChecks() === 2 && !review().disabled, 'Both original checks were not ready for review');
  check(same(checkedNames(), ['Estuary-201.jpg', 'Estuary-202.jpg'])
    && document.querySelector('ol')?.start === 201 && !!button('Previous') && !button('Next'),
    'The original second page must have both eligible checks and only Previous');
  review().click();
  const before = { taskId, runId: view.runId ?? null, paths: [departed.path, remaining.path] };
  check(same(calls.reviewRequests, [before]), 'The original review must propose both checked paths');

  reported = 202;
  button('Refresh failure reasons')!.click();
  await waitFor(() => !!button('Original changed 202'), 'The refreshed chip did not show the new count');
  await calls.afterReply();
  const refreshedRead: Read = [...scope, 200, reason];
  check(same(calls.lists, [scope, scope])
    && same(calls.pages, [[...scope, 0, undefined], [...scope, 0, reason], refreshedRead, refreshedRead]),
    'A changed count must reread exactly the same scope, reason and offset once');
  check(review().disabled, 'Retry review must wait for refreshed rows');
  review().click();
  check(same(calls.reviewRequests, [before]), 'A pending row refresh must not open a retry review');

  replacement.resolve([remaining, unchecked]);
  await calls.afterReply();
  check(firstRowIs('Estuary-202.jpg') && rows().length === 2
    && button('Original changed 202')?.getAttribute('aria-pressed') === 'true'
    && document.querySelector('ol')?.start === 201 && !!button('Previous') && !button('Next'),
    'The refreshed second page must remove the departed row and retain its filter and page position');
  check(same(checkedNames(), ['Estuary-202.jpg']) && !review().disabled
    && !!retryNotice()?.includes('no longer on this page'),
    'The surviving check must stay selected and the departed check must be visibly cleared');
  review().click();
  const after = { ...before, paths: [remaining.path] };
  check(same(calls.reviewRequests, [before, after]),
    `The refreshed review must propose only the surviving checked path (received ${JSON.stringify(calls.reviewRequests)})`);
  check(calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Refresh and review must issue zero task retries or runs');
}

async function refreshRefusalAndRecovery() {
  const scope = scopeOf(taskView);
  const [departed, remaining] = firstPage;
  const sameReasons = deferred<FailureReason[]>();
  let count = 2;
  let holdReasons = false;
  let refuse = false;
  const calls = mount('refused-count-refresh', {
    page: async () => {
      if (refuse) throw new Error('fixture refresh refused');
      return count === 2 ? [departed, remaining] : [remaining];
    },
    reasons: async () => holdReasons ? sameReasons.promise : [{ reason, count }],
  }, 2);
  await waitFor(() => rows().length === 2 && !!button('Original changed 2'), 'Initial task rows did not load');
  button('Original changed 2')!.click();
  const pageRead: Read = [...scope, 0, reason];
  await waitFor(() => same(calls.pages.at(-1), pageRead) && rows().length === 2, 'Selected task rows did not load');
  rows()[0].querySelector('input')!.click();
  rows()[1].querySelector('input')!.click();
  await waitFor(() => readChecks() === 2 && !review().disabled, 'Both task checks were not ready');

  holdReasons = true;
  button('Refresh failure reasons')!.click();
  await waitFor(() => calls.lists.length === 2, 'Unchanged reason read did not start');
  check(review().disabled, 'Retry review must wait for the pending count reply');
  sameReasons.resolve([{ reason, count }, { reason: other, count: 1 }]);
  await waitFor(() => !!button('All failures 3') && !review().disabled, 'The unchanged selected count did not re-enable review');
  check(same(calls.pages, [[...scope, 0, undefined], pageRead]) && rows().length === 2 && readChecks() === 2 && !retryNotice(),
    'An unchanged count must keep the existing rows and checks without another page read');

  holdReasons = false;
  count = 1;
  refuse = true;
  button('Refresh failure reasons')!.click();
  await waitFor(() => !!button('Reload failed items'), 'A refused refreshed page did not offer a reload');
  check(same(calls.pages.slice(2), [pageRead]) && !!button('Original changed 1')
    && rows().length === 0 && review().disabled && alerts().length === 1,
    'A refused refreshed page must hide stale rows and keep review locked');
  review().click();
  check(calls.reviewRequests.length === 0, 'Review must refuse a stale selection after a failed read');

  refuse = false;
  button('Reload failed items')!.click();
  await waitFor(() => firstRowIs('Estuary-2.jpg') && !review().disabled, 'Reload did not restore the surviving check');
  check(same(calls.pages.slice(2), [pageRead, pageRead]) && same(calls.lists, [scope, scope, scope])
    && alerts().length === 0 && readChecks() === 1 && !!retryNotice()?.includes('no longer on this page'),
    'Reload must read the same page, clear its refusal, and visibly reconcile the retained checks');
  review().click();
  check(same(calls.reviewRequests, [{ taskId, runId: null, paths: [remaining.path] }]),
    'Review after a refused read and reload must receive only the surviving checked path');

  button('Refresh failure reasons')!.click();
  await waitFor(() => calls.lists.length === 4 && !review().disabled, 'An unchanged count after recovery did not re-enable review');
  check(same(calls.pages.slice(2), [pageRead, pageRead]) && firstRowIs('Estuary-2.jpg') && readChecks() === 1,
    'Compare with the latest count so an unchanged refresh after recovery preserves the page and check');

  count = 2;
  button('Refresh failure reasons')!.click();
  await waitFor(() => firstRowIs('Estuary-1.jpg') && !review().disabled, 'The next refresh did not put the departed item back on the page');
  check(!rows()[0].querySelector('input:checked') && !!rows()[1].querySelector('input:checked') && !retryNotice()
    && same(calls.pages.slice(2), [pageRead, pageRead, pageRead]),
    'A removed check must stay cleared even if that item appears on a later read');
}

async function lateRefreshPage(destination: 'scope' | 'filter' | 'offset') {
  const stale = deferred<FailedItem[]>();
  const scope = scopeOf(taskView);
  const changedScope = scopeOf(runView);
  const summit = { path: 'invented/Summit.jpg', kind: 'image', reason: other } satisfies FailedItem;
  let count = 202;
  const calls = mount(`late-refresh-page-${destination}`, {
    page: async ([route, , , offset, filter]) => {
      if (route === 'run' || filter === other) return [summit];
      if (offset === 200) return count === 202 ? [...secondPage, { ...secondPage[0], path: 'invented/Estuary-202.jpg' }] : stale.promise;
      return filter === reason ? firstPage : allFirstPage;
    },
    reasons: async ([route]) => route === 'run' ? [{ reason: other, count: 1 }] : [{ reason, count }, { reason: other, count: 1 }],
  }, 203);
  await waitFor(() => firstRowIs('Caldera.jpg') && !!button('Original changed 202'), 'Initial scope did not load');
  button('Original changed 202')!.click();
  await waitFor(() => firstRowIs('Estuary-1.jpg') && !!button('Next'), 'First filtered task page did not load');
  button('Next')!.click();
  await waitFor(() => firstRowIs('Estuary-201.jpg'), 'Second filtered task page did not load');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1, 'Old page could not be checked');

  count = 201;
  button('Refresh failure reasons')!.click();
  const staleRead: Read = [...scope, 200, reason];
  await waitFor(() => calls.pages.filter(read => same(read, staleRead)).length === 2, 'The refreshed second page was not pending');

  let read: Read;
  if (destination === 'scope') {
    calls.show(vault, runView);
    read = [...changedScope, 0, undefined];
  } else if (destination === 'filter') {
    button('Original unavailable 1')!.click();
    read = [...scope, 0, other];
  } else {
    button('Previous')!.click();
    read = [...scope, 0, reason];
  }
  const expected = destination === 'offset' ? 'Estuary-1.jpg' : 'Summit.jpg';
  const chip = destination === 'scope' ? 'All failures 1' : destination === 'filter' ? 'Original unavailable 1' : 'Original changed 201';
  await waitFor(() => same(calls.pages.at(-1), read) && firstRowIs(expected), 'The new selection did not load');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1 && !review().disabled, 'The new selection could not be checked');

  if (destination === 'filter') stale.reject(new Error('old filter refresh refused'));
  else stale.resolve(secondPage);
  await calls.afterReply();
  check(firstRowIs(expected) && document.querySelector('ol')?.start === 1 && readChecks() === 1 && !review().disabled
    && button(chip)?.getAttribute('aria-pressed') === 'true' && !!button('Next') === (destination === 'offset')
    && alerts().length === 0 && !retryNotice() && same(calls.pages.at(-1), read),
    `A late refreshed page must leave the new ${destination}, rows and check untouched`);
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
  check(calls.reviewRequests.length === 0 && calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Superseded reads must make zero task-retry and task-run calls');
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
  check(calls.reviewRequests.length === 0 && calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Changing scope must make zero task-retry and task-run calls');
}

async function refreshRunBoundary() {
  let reportedCount = 200;
  let refuse = false;
  const scope = scopeOf(runView);
  const calls = mount('refresh-run-boundary', {
    page: async ([, , , offset, filter]) => {
      if (offset === 200) return secondPage;
      return filter === reason ? firstPage : allFirstPage;
    },
    reasons: async () => {
      if (refuse) throw new Error('fixture reason refresh refused');
      return [{ reason, count: reportedCount }, { reason: other, count: 1 }];
    },
  }, 202, runView);
  await waitFor(() => firstRowIs('Caldera.jpg') && !!button('Original changed 200'), 'Run failure reasons did not load');
  button('Original changed 200')!.click();
  await waitFor(() => firstRowIs('Estuary-1.jpg'), 'Run reason did not open');
  check(!button('Next'), 'A count of 200 must not offer Next on a full first page');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1 && !review().disabled, 'Run row could not be checked');

  refuse = true;
  button('Refresh failure reasons')!.click();
  await waitFor(() => !!button('Reload failure reasons'), 'Refusing a selected refresh did not offer a reload');
  check(button('Original changed 200')?.getAttribute('aria-pressed') === 'true' && readChecks() === 1 && !review().disabled,
    'Refusing a reason refresh must keep the existing filter and usable rows');
  check(same(calls.pages, [[...scope, 0, undefined], [...scope, 0, reason]]), 'A reason refusal must leave the page reads alone');

  refuse = false;
  reportedCount = 201;
  button('Reload failure reasons')!.click();
  await waitFor(() => !!button('Original changed 201') && firstRowIs('Estuary-1.jpg'), 'The refreshed run page did not load');
  check(alerts().length === 0 && button('Original changed 201')?.getAttribute('aria-pressed') === 'true' && !!button('Next'),
    'The refreshed count of 201 must offer Next without reselecting the reason');
  check(readChecks() === 1 && !review().disabled && !retryNotice(), 'A count-only run refresh on a valid page must keep its checks without a notice');
  if (!button('Next')) return;
  button('Next')!.click();
  await waitFor(() => firstRowIs('Estuary-201.jpg'), 'Next did not open the new page');
  check(same(calls.pages.at(-1), [...scope, 200, reason]), 'The new page must use the selected run reason');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1, 'The second page row could not be checked');

  reportedCount = 200;
  button('Refresh failure reasons')!.click();
  await waitFor(() => firstRowIs('Estuary-1.jpg'), 'Shrinking the count did not recover from an invalid offset');
  check(same(calls.pages.at(-1), [...scope, 0, reason]) && !button('Previous') && !button('Next')
    && button('Original changed 200')?.getAttribute('aria-pressed') === 'true',
    'An invalid offset must return to the first page of the same run reason');
  check(readChecks() === 0 && review().disabled, 'Recovering an invalid offset must clear the old page checks');
  check(retryNotice()?.includes('page is no longer available'), 'The notice must explain why refresh cleared checks from the vanished page');
  check(same(calls.lists, [scope, scope, scope, scope]), 'Every reason read must name the same run');
  check(calls.reviewRequests.length === 0 && calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Run reason refresh and recovery must issue zero task retries or runs');
}

async function refreshGroupedReason(view: ProcessView) {
  const updatedPage = deferred<FailedItem[]>();
  const recoveredPage = deferred<FailedItem[]>();
  const scope = scopeOf(view);
  const previousMembers = [null, GENERIC_REASON];
  const currentMembers = [null, UNKNOWN_REASON];
  const unreported = (members: (string | null)[]): FailureReason[] => members.map(reason => ({ reason, count: 1 }));
  const near = { path: 'invented/Ridge.jpg', kind: 'image', reason: GENERIC_REASON } satisfies FailedItem;
  const far = { path: 'invented/Valley.jpg', kind: 'image', reason: UNKNOWN_REASON } satisfies FailedItem;
  const remaining = { path: 'invented/Summit.jpg', kind: 'image', reason: other } satisfies FailedItem;
  let reported = [...unreported(previousMembers), { reason: other, count: 1 }];
  let vanished = false;
  const calls = mount(`refresh-grouped-reason-${scope[0]}`, {
    page: async ([, , , , filter]) => {
      if (same(filter, previousMembers)) return [near];
      if (same(filter, currentMembers)) return updatedPage.promise;
      if (filter === other) return [remaining];
      if (filter === undefined) return vanished ? recoveredPage.promise : [remaining, near];
      throw new Error('fixture received an unexpected grouped filter');
    },
    reasons: async () => reported,
  }, 202, view);
  await waitFor(() => firstRowIs('Summit.jpg') && !!button('Cause not reported 2'), 'Grouped reasons did not load');
  button('Cause not reported 2')!.click();
  await waitFor(() => firstRowIs('Ridge.jpg'), 'Original reason group did not open');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1 && !review().disabled, 'Original group row could not be checked');

  reported = [...unreported(currentMembers), { reason: other, count: 1 }];
  button('Refresh failure reasons')!.click();
  await waitFor(() => same(calls.pages.at(-1), [...scope, 0, currentMembers]), 'Changed group members did not request the new filter');
  check(button('Cause not reported 2')?.getAttribute('aria-pressed') === 'true', 'Changed membership must keep the same group selected');
  check(rows().length === 0 && readChecks() === 0 && review().disabled, 'Old rows and checks must be cleared before the new filter reply');
  check(retryNotice()?.includes('selected failure reason changed'), 'The notice must explain that the selected reason changed');
  updatedPage.resolve([far]);
  await waitFor(() => firstRowIs('Valley.jpg'), 'Updated group did not show its row');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1 && !review().disabled, 'Updated group row could not be checked');

  vanished = true;
  reported = [{ reason: other, count: 1 }];
  button('Refresh failure reasons')!.click();
  await waitFor(() => same(calls.pages.at(-1)?.slice(0, 4), [...scope, 0]) && calls.pages.at(-1)?.[4] === undefined,
    'A vanished group did not request the first unfiltered page');
  check(!button('Cause not reported 2') && button('All failures 1')?.getAttribute('aria-pressed') === 'true',
    'A vanished group must leave All failures selected');
  check(rows().length === 0 && readChecks() === 0 && review().disabled, 'A vanished group must clear its retry selection immediately');
  check(retryNotice()?.includes('selected failure reason is no longer listed'), 'The notice must explain that the selected reason disappeared');
  recoveredPage.resolve([remaining]);
  await waitFor(() => firstRowIs('Summit.jpg'), 'The remaining failure did not appear');
  check(document.querySelector('ol')?.start === 1 && readChecks() === 0 && review().disabled,
    'The unfiltered page must start at the first row with nothing checked');
  check(retryNotice()?.includes('selected failure reason is no longer listed'), 'The explanation must remain visible once the replacement rows arrive');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => !review().disabled, 'Checking the current row did not enable review');
  review().click();
  check(same(calls.reviewRequests, [{ taskId, runId: view.runId ?? null, paths: [remaining.path] }]),
    'Review must receive only the newly checked item in the current scope');

  button('Original unavailable 1')!.click();
  await waitFor(() => readChecks() === 0 && same(calls.pages.at(-1), [...scope, 0, other]) && firstRowIs('Summit.jpg'),
    'Selecting another reason did not clear the current checks');
  check(!retryNotice(), 'Selecting another reason must dismiss the previous refresh notice');
  reported = [];
  button('Refresh failure reasons')!.click();
  await waitFor(() => !button('Original unavailable 1') && firstRowIs('Summit.jpg'), 'An unchecked reason did not disappear');
  check(!retryNotice(), 'Losing a reason with nothing checked must leave the notice empty');
  check(same(calls.lists, [scope, scope, scope, scope]), 'Grouped refreshes must read only the original scope');
  check(calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Refresh and review must issue zero task retries or runs');
}

async function refreshAcrossScopes(from: ProcessView, to: ProcessView, refuse: boolean) {
  const prior = scopeOf(from);
  const current = scopeOf(to);
  const oldReasons = deferred<FailureReason[]>();
  let priorReads = 0;
  const calls = mount(`refresh-from-${prior[0]}`, {
    page: async ([route]) => route === prior[0]
      ? [{ path: 'invented/Delta.jpg', kind: 'image', reason }]
      : [{ path: 'invented/Dune.jpg', kind: 'image', reason: other }],
    reasons: async read => {
      if (same(read, current)) return [{ reason: other, count: 1 }];
      return ++priorReads > 1 ? oldReasons.promise : [{ reason, count: 1 }];
    },
  }, 1, from);
  await waitFor(() => firstRowIs('Delta.jpg') && !!button('Original changed 1'), 'Prior scope did not open');
  button('Original changed 1')!.click();
  await waitFor(() => same(calls.pages.at(-1), [...prior, 0, reason]) && firstRowIs('Delta.jpg'), 'Prior scope could not select its reason');
  rows()[0].querySelector('input')!.click();
  await waitFor(() => readChecks() === 1, 'Prior scope row could not be checked');
  button('Refresh failure reasons')!.click();
  await waitFor(() => same(calls.lists, [prior, prior]) && !!button('Refresh failure reasons')?.disabled, 'Prior scope refresh was not pending');

  calls.show(vault, to);
  await waitFor(() => firstRowIs('Dune.jpg') && !!button('Original unavailable 1'), 'New scope did not open');
  button('Original unavailable 1')!.click();
  await waitFor(() => same(calls.pages.at(-1), [...current, 0, other]) && firstRowIs('Dune.jpg'), 'New scope could not select its own reason');

  if (refuse) oldReasons.reject(new Error('old scope refresh refused'));
  else oldReasons.resolve([]);
  await calls.afterReply();
  check(firstRowIs('Dune.jpg') && button('Original unavailable 1')?.getAttribute('aria-pressed') === 'true'
    && !button('Original changed 1') && !button('Next') && alerts().length === 0 && !retryNotice(),
    'The prior refresh must not change the current scope’s chips, selection, paging or notices');
  check(same(calls.lists, [prior, prior, current]), 'Each reason request must use its own scope');
  check(same(calls.pages, [[...prior, 0, undefined], [...prior, 0, reason], [...current, 0, undefined], [...current, 0, other]]),
    'A prior reason reply must not request any replacement rows');
  check(calls.reviewRequests.length === 0 && calls.taskRetries.length === 0 && calls.taskRuns.length === 0, 'Scope changes and prior replies must issue zero task retries or runs');
}

async function checkAll() {
  const scenarios = [
    ['task row read', () => rowRefused(true, taskView)],
    ['task reason list', () => reasonsRefused(true, taskView)],
    ['run row read', () => rowRefused(true, runView)],
    ['run reason list', () => reasonsRefused(true, runView)],
    ['refresh selected reason', refreshSelectedReason],
    ['refresh run boundary', refreshRunBoundary],
    ['changed count drops task row', () => refreshWithDepartedCheck(taskView)],
    ['changed count drops run row', () => refreshWithDepartedCheck(runView)],
    ['same count and refused refreshed page', refreshRefusalAndRecovery],
    ['refreshed page superseded by scope', () => lateRefreshPage('scope')],
    ['refreshed page superseded by filter', () => lateRefreshPage('filter')],
    ['refreshed page superseded by offset', () => lateRefreshPage('offset')],
    ['refresh grouped task reason', () => refreshGroupedReason(taskView)],
    ['refresh grouped run reason', () => refreshGroupedReason(runView)],
    ['late task refresh in run scope', () => refreshAcrossScopes(taskView, runView, false)],
    ['late run refusal in task scope', () => refreshAcrossScopes(runView, taskView, true)],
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

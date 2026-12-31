// Check the DOM at commit, before passive effects can hide a stale picture or refusal.
import { useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { FilesInspector } from './files-record';
import { SourceInspector } from './mediawell-source-inspector';
import { PreviewQueue, PreviewRefused, browserPreviewDeps } from './mediawell-browse-previews';
import type { CollectionItem } from './mediawell-browse-state';

export async function checkPreviewIdentity() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const failures: string[] = [];
  const loads: string[] = [];
  const refusal = 'Changed since listed';
  const deps = { ...browserPreviewDeps, fetchImage: async (url: string) => {
    loads.push(url);
    if (url === '/B') throw new PreviewRefused(409, refusal);
    return new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'], { type: 'image/svg+xml' });
  } };
  const first = new PreviewQueue(deps), second = new PreviewQueue(deps);
  const a: CollectionItem = { id: 'A', name: 'A.jpg', source: 'catalogue', catalogueId: 'A', folder: '', kind: 'image',
    availability: 'available', previewState: 'available', previewUrl: '/A', locationId: null, revision: null,
    sizeBytes: null, width: null, height: null, duration: null, status: null };
  const noop = () => {};
  function Inspectors({ item, queue, change }: { item: CollectionItem; queue: PreviewQueue; change: string }) {
    useLayoutEffect(() => {
      const hit = item.previewUrl ? queue.peek(item.id + item.previewUrl) : null;
      for (const panel of host.querySelectorAll('aside')) {
        const name = panel.getAttribute('aria-label');
        const image = panel.querySelector('img');
        if (image && (hit?.state !== 'ready' || image.src !== hit.url)) failures.push(change + ': previous image in ' + name);
        if (panel.textContent?.includes(refusal)) failures.push(change + ': previous refusal in ' + name);
      }
    }, [item, queue]);
    return <>
      <SourceInspector items={[item]} active={item} queue={queue} view="text" outside={false}
        text={{ text: { state: 'idle' }, link: null, linkError: null, refresh: noop }}
        actions={{ onView: noop, onClose: noop, onClearSelection: noop }} />
      <FilesInspector items={[item]} item={item} queue={queue} read={{ state: 'none' }} away={null} work={null}
        canOpen={false} onOpen={noop} onReconnect={noop} reconnecting={false} onClose={noop} />
    </>;
  }
  const show = (change: string, item: CollectionItem, queue = first) =>
    flushSync(() => root.render(<Inspectors change={change} item={item} queue={queue} />));
  async function settled(failed = false) {
    const ready = () => failed ? [...host.querySelectorAll('aside')].filter(panel => panel.textContent?.includes(refusal)).length === 2
      : host.querySelectorAll('aside img').length === 2;
    for (let frame = 0; !ready() && frame < 60; frame++) await new Promise(requestAnimationFrame);
    if (!ready()) throw new Error('Both inspectors must show the fixture result before switching');
  }
  try {
    show('initial', a);
    await settled();
    const tab = host.querySelector<HTMLButtonElement>('[role=tab][aria-selected=true]')!;
    tab.focus();
    const b = { ...a, id: 'B', catalogueId: 'B', name: 'B.jpg', previewUrl: '/B' };
    show('new picture', b);
    await settled(true);
    show('refusal to new picture', a);
    await settled();
    const revised = { ...a, previewUrl: '/A2' };
    show('new revision', revised);
    await settled();
    show('new queue', revised, second);
    await settled();
    show('no longer eligible', { ...revised, previewUrl: null }, second);
    if (document.activeElement !== tab || tab.textContent !== 'Text') failures.push('Lost the focused Text tab');
    if (loads.join(',') !== '/A,/B,/A2,/A2') failures.push('Unexpected preview requests: ' + loads);
    return failures;
  } finally {
    root.unmount(); host.remove(); first.dispose(); second.dispose();
  }
}

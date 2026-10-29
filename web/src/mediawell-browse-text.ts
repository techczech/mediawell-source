// Text shown beside one source, with where it came from. Three origins stay distinct:
//   source     – the selected file is itself a plain-text file;
//   associated – text the person linked to this source (or a native transcript the library
//                imported with a recording);
//   extracted  – text the library produced from the media (an automatic transcript).
// 'generated' (a model's description or summary) is reserved for later results; nothing here
// produces one. Nothing is matched by filename or folder: a folder source has text only when
// the person linked it, through the engine's association routes the CLI also uses.
import { useCallback, useEffect, useState } from 'react';
import { browseApi, BrowseRequestError } from './mediawell-browse-api';
import type { CollectionItem } from './mediawell-browse-state';
import type { BrowseItemRef, TextLink } from './mediawell-browse-types';
import { api, stamp, type Passage } from './session-types';

export type TextOrigin = 'source' | 'associated' | 'extracted' | 'generated';
export const ORIGIN_LABEL: Record<TextOrigin, string> = { source: 'Source text', associated: 'Associated source text', extracted: 'Extracted text', generated: 'Generated interpretation' };

export type SourceText =
  | { state: 'idle' | 'loading' }
  | { state: 'none'; message: string }
  | { state: 'refused'; message: string }
  | { state: 'ready'; origin: TextOrigin; method: string; body: string; truncated: boolean };

/** Library passages shown as text; bounded like a linked text file. */
const PASSAGE_CHARS = 512 * 1024;

export const refOf = (item: CollectionItem): BrowseItemRef | null =>
  item.source === 'folder' && item.locationId && item.revision ? { locationId: item.locationId, itemId: item.id, revision: item.revision } : null;

function catalogueText(item: CollectionItem, transcriptSource: string | null, passages: Passage[]): SourceText {
  const lines = passages.filter(passage => passage.text?.trim()).map(passage => (passage.start === null ? '' : `[${stamp(passage.start)}] `) + passage.text.trim());
  if (!lines.length || transcriptSource?.startsWith('No audio'))
    return { state: 'none', message: item.kind === 'image' ? 'No text is attached to this picture in the library.' : 'The library holds no transcript for this source.' };
  let body = lines.join('\n'), truncated = false;
  if (body.length > PASSAGE_CHARS) { body = body.slice(0, PASSAGE_CHARS); truncated = true; }
  const native = !!transcriptSource?.startsWith('Native');
  return { state: 'ready', origin: native ? 'associated' : 'extracted', body, truncated,
    method: native ? `Transcript supplied with the recording${transcriptSource ? ` · ${transcriptSource}` : ''}` : `Automatic transcript${transcriptSource ? ` · ${transcriptSource}` : ''} · may mishear names` };
}

const message = (error: unknown) => error instanceof BrowseRequestError ? error.message : 'MediaWell could not read this text.';

/** The active single source's link and text. `wantText` loads the text itself (Text tab or the
 *  text beside the picture); the link alone is cheap and shown in Details. */
export function useSourceText(item: CollectionItem | null, wantText: boolean) {
  const ref = item ? refOf(item) : null;
  const key = item ? `${item.source}:${item.id}:${item.revision ?? ''}` : '';
  const [link, setLink] = useState<{ key: string; value: TextLink | null; error: string | null } | null>(null);
  const [text, setText] = useState<{ key: string; value: SourceText }>({ key: '', value: { state: 'idle' } });
  const [generation, setGeneration] = useState(0);

  // Link state for a folder source that is not itself text.
  useEffect(() => {
    if (!item || !ref || item.kind === 'text' || item.kind === 'unsupported') { setLink(null); return; }
    const controller = new AbortController();
    setLink(current => current?.key === key ? current : null);
    browseApi.association(ref, controller.signal)
      .then(result => setLink({ key, value: result.association, error: null }))
      .catch(error => { if (!controller.signal.aborted) setLink({ key, value: null, error: message(error) }); });
    return () => controller.abort();
  }, [key, generation]); // eslint-disable-line react-hooks/exhaustive-deps

  const currentLink = link?.key === key ? link.value : null;
  const linkKnown = link?.key === key;
  const linkKey = currentLink ? `${currentLink.text.itemId}:${currentLink.text.revision}` : '';

  useEffect(() => {
    if (!item || !wantText) return;
    const controller = new AbortController();
    const done = (value: SourceText) => { if (!controller.signal.aborted) setText({ key, value }); };
    setText(current => current.key === key && current.value.state !== 'idle' ? current : { key, value: { state: 'loading' } });
    if (item.source === 'catalogue') {
      api<Passage[]>(`recordings/${encodeURIComponent(item.catalogueId ?? item.id)}/passages`)
        .then(passages => done(catalogueText(item, passages[0]?.transcript_source ?? null, passages)))
        .catch(error => done({ state: 'refused', message: error instanceof Error ? error.message : 'The library text could not be read.' }));
    } else if (ref && item.kind === 'text') {
      browseApi.text(ref, controller.signal)
        .then(result => done({ state: 'ready', origin: 'source', method: 'This file is plain text', body: result.text, truncated: false }))
        .catch(error => done({ state: 'refused', message: message(error) }));
    } else if (!linkKnown) {
      // waiting for the link state
    } else if (!currentLink) {
      done({ state: 'none', message: link?.error ?? 'No accompanying text is linked to this source.' });
    } else if (ref) {
      browseApi.linkedText(ref, controller.signal)
        .then(result => done({ state: 'ready', origin: 'associated', method: `${result.association.text.name ?? 'Linked text'} · ${result.association.remembered ? 'Remembered association · freshly validated sources' : 'Linked by you · Not remembered'}`, body: result.text, truncated: false }))
        .catch(error => done({ state: 'refused', message: message(error) }));
    }
    return () => controller.abort();
  }, [key, wantText, linkKnown, linkKey, generation]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = useCallback(() => setGeneration(value => value + 1), []);
  return { link: currentLink, linkError: link?.key === key ? link.error : null, text: text.key === key ? text.value : { state: 'idle' } as SourceText, refresh };
}
export type SourceTextState = ReturnType<typeof useSourceText>;

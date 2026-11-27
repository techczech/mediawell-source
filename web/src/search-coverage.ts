// What a search covered, in the words Explore and Make searchable show (contracts `explore` and `searchable`; C3, C5).
// Every number here is the engine's: what each vault has made searchable by meaning (`searchCoverage`), what exact
// words looked in (`FindVault.words`), what the record holds (`coverage`), or the items the folders list. A number the
// engine does not give is said to be not counted, never estimated. Nothing here says that something is absent.
import { plural } from './vault-api';
import type { Coverage, EmbedCover, FindAnswer, FindHit, FindVault, Kind, WordCover } from './tasks-api';

/** How a search finds: related meaning, the words as typed, or file names in the chosen vaults. */
export type SearchMethod = 'meaning' | 'words' | 'names';
export const METHODS: { id: SearchMethod; label: string; reads: string }[] = [
  { id: 'meaning', label: 'By meaning', reads: 'Find related ideas in indexed text, pictures, sampled video frames and transcripts.' },
  { id: 'words', label: 'Exact words', reads: 'The words as typed, in descriptions, recognised text, notes, tags and transcripts of the records. Field coverage is reported with the results.' },
  { id: 'names', label: 'File names', reads: 'File names in the chosen vaults. No text inside records is searched in this mode.' },
];

/** The media filter. A kind left out by the filter is neither searched nor counted. */
export type Filter = 'all' | 'picture' | 'document' | 'recording';
export const FILTERS: { id: Filter; label: string; kinds: Kind[] | undefined; one: string; many: string }[] = [
  { id: 'all', label: 'All media', kinds: undefined, one: 'item', many: 'items' },
  { id: 'picture', label: 'Pictures', kinds: ['image'], one: 'picture', many: 'pictures' },
  { id: 'document', label: 'Documents and slides', kinds: ['document', 'pdf', 'text'], one: 'document', many: 'documents' },
  { id: 'recording', label: 'Recordings', kinds: ['audio', 'video'], one: 'recording', many: 'recordings' },
];
export const filterOf = (id: Filter) => FILTERS.find(entry => entry.id === id)!;
export const inFilter = (id: Filter, kind: string) => { const kinds = filterOf(id).kinds; return !kinds || kinds.includes(kind as Kind); };

const clock = (seconds: number) => `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`;
/** Where a hit is, in the words a person says it: a moment, a page, a slide. */
export const placeWords = (hit: Pick<FindHit, 'place'>) => hit.place.start !== undefined ? `at ${clock(hit.place.start)}` : hit.place.page !== undefined ? `page ${hit.place.page}` : hit.place.slide !== undefined ? `slide ${hit.place.slide}` : '';
/** The explicit action that opens a result where it was found: its moment, page or slide, or the item itself. */
export function anchorLabel(kind: string, place?: FindHit['place']): string {
  if (place?.start !== undefined) return `Open at ${clock(place.start)}`;
  if (place?.page !== undefined) return `Open page ${place.page}`;
  if (place?.slide !== undefined) return `Open slide ${place.slide}`;
  return kind === 'image' ? 'Open picture' : kind === 'audio' || kind === 'video' ? 'Open recording' : 'Open document';
}

/** What exact words looked in, as a person says it: the record fields by name, then the passages. */
const FIELD_WORDS: Record<string, [string, string]> = { 'record:read_text': ['recognised text', 'recognised text'], 'record:description': ['descriptions', 'description'], 'record:transcript': ['transcripts', 'transcript'],
  'record:tags': ['category tags', 'category tags'], note: ['notes', 'notes'], tag: ['tags', 'tags'] };
export const fieldWords = (source: string, one = false) => FIELD_WORDS[source]?.[one ? 1 : 0] ?? `${source.replace(/^record:/, '')}${one ? '' : ' entries'}`;
export const listed = (words: string[]) => words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0] ?? '';

/** The coverage line beside the results of one search, and the vaults it did not cover. */
export type CoverLine = {
  /** Method, where and which media, e.g. "By meaning · Housing histories · all media". */
  scope: string;
  /** What was searched, in counts. Empty before an answer. */
  summary: string;
  /** Vaults searched in part: how much of each is not searchable yet. */
  partial: { vaultId: string; text: string }[];
  /** Vaults not searched, each with its reason. */
  notSearched: { vaultId: string; text: string }[];
  /** Results left out because their file changed or moved, said in words, or ''. */
  dropped: string;
  /** Said when nothing was found: what was searched, and that it does not show absence. */
  none: string;
};

type Input = {
  method: SearchMethod; filter: Filter; answer: FindAnswer | null;
  /** Meaning: what each searched vault has made searchable, read after the search. */
  covers: Record<string, EmbedCover | null>;
  nameOf: (vaultId: string) => string;
  /** The scope in words: one vault's name, "all vaults" or "N chosen vaults". */
  where: string;
};

export function coverLine(input: Input): CoverLine {
  const { method, filter, answer, covers, nameOf } = input;
  const media = filterOf(filter);
  const scope = `${METHODS.find(entry => entry.id === method)!.label} · ${input.where} · ${filter === 'all' ? 'all media' : media.label.toLowerCase()}`;
  const count = (value: number) => `${value.toLocaleString('en-GB')} ${value === 1 ? media.one : media.many}`;
  const empty: CoverLine = { scope, summary: '', partial: [], notSearched: [], dropped: '', none: '' };

  if (method === 'names' && answer) {
    const searched = answer.vaults.filter(vault => vault.searched && vault.names);
    const checked = searched.reduce((sum, vault) => sum + vault.names!.checked, 0);
    const where = searched.length === 1 ? nameOf(searched[0].vault_id) : plural(searched.length, 'vault');
    const summary = searched.length ? `File names of ${count(checked)} in ${where} checked. No text inside records was searched.` : '';
    const partial = searched.flatMap(vault => {
      const { incomplete, unlistedFolders } = vault.names!;
      const detail = [incomplete && 'The file name listing did not finish.', unlistedFolders && `${plural(unlistedFolders, 'folder')} ${unlistedFolders === 1 ? 'is' : 'are'} not connected.`].filter(Boolean).join(' ');
      return detail ? [{ vaultId: vault.vault_id, text: `${nameOf(vault.vault_id)}: ${detail}` }] : [];
    });
    const notSearched = answer.vaults.filter(vault => !searched.includes(vault)).map(vault => ({ vaultId: vault.vault_id,
      text: `${nameOf(vault.vault_id)} is not searched: ${vault.message ?? 'Its file names could not be checked.'}` }));
    const none = answer.hits.length || !searched.length ? '' : `No matching file name was returned from the ${count(checked)} checked. The item may have a different name, or its words may be inside it.`;
    return { ...empty, summary, partial, notSearched, none };
  }
  if (!answer) return empty;
  const lines = answer.vaults;
  const exact = method === 'words';
  const searchedOf = (line: FindVault) => { const cover = covers[line.vault_id]; return cover ? Object.entries(cover.kinds).reduce((sum, [kind, value]) => sum + (inFilter(filter, kind) ? value!.embedded : 0), 0)
    : Object.entries(line.kinds ?? {}).reduce((sum, [kind, value]) => sum + (inFilter(filter, kind) ? value!.items : 0), 0); };
  const notYetOf = (line: FindVault) => { const cover = covers[line.vault_id]; return cover ? Object.entries(cover.kinds).reduce((sum, [kind, value]) => sum + (inFilter(filter, kind) ? value!.changed + value!.waiting : 0), 0) : null; };
  const searched = exact ? lines.filter(line => line.searched && line.words) : lines.filter(line => line.searched && !line.rebuild && searchedOf(line) > 0);
  const why = (line: FindVault) => line.message ?? (line.rebuild ? 'Its search index has to be rebuilt first.' : filter === 'all' ? 'Only its file names can be found until it is made searchable.' : 'Nothing of this kind in it is searchable yet. Only file names can be found until it is made searchable.');
  const notSearched = lines.filter(line => !searched.includes(line)).map(line => ({ vaultId: line.vault_id, text: `${nameOf(line.vault_id)} is not searched: ${why(line)}` }));
  const droppedCount = lines.reduce((sum, line) => sum + (line.dropped ?? 0), 0);
  const dropped = droppedCount > 0 ? `${plural(droppedCount, 'result')} left out because the file changed or moved since it was searched.` : '';

  if (exact) {
    // Which fields and how many records and passages were looked in. Never a claim that the words are absent.
    const looked = searched.reduce((sum, line) => { const words = line.words as WordCover; return { records: sum.records + words.records, passages: sum.passages + words.places + words.passages,
      fields: [...new Set([...sum.fields, ...Object.entries(words.fields).filter(([, n]) => n > 0).map(([source]) => source)])] }; }, { records: 0, passages: 0, fields: [] as string[] });
    const lookedWords = [looked.records ? `${listed(looked.fields.map(source => fieldWords(source)).sort())} of ${plural(looked.records, 'record')}` : '', looked.passages ? `${plural(looked.passages, 'passage')} of text and transcripts` : ''].filter(Boolean);
    const at = searched.length === 1 ? nameOf(searched[0].vault_id) : plural(searched.length, 'vault');
    return { ...empty, notSearched, dropped,
      summary: lookedWords.length ? `Exact words searched in ${listed(lookedWords)}, in ${at}.` : 'Nothing was searched: no record or passage holds words yet.',
      none: answer.hits.length || !lookedWords.length ? '' : `No exact match in ${listed(lookedWords)}. That does not show the words are not there: other items may not have records or transcripts yet.` };
  }
  const total = searched.reduce((sum, line) => sum + searchedOf(line), 0);
  const partial = searched.map(line => ({ line, left: notYetOf(line) })).filter((entry): entry is { line: FindVault; left: number } => !!entry.left)
    .map(({ line, left }) => ({ vaultId: line.vault_id, text: `${nameOf(line.vault_id)}: ${count(left)} ${left === 1 ? 'is' : 'are'} not searchable yet.` }));
  const one = searched.length === 1 && partial.length <= 1 && covers[searched[0].vault_id];
  const summary = one ? `Searched ${count(searchedOf(searched[0]))} of ${(searchedOf(searched[0]) + (notYetOf(searched[0]) ?? 0)).toLocaleString('en-GB')} in ${nameOf(searched[0].vault_id)}.`
    : searched.length ? `Searched ${count(total)} in ${plural(searched.length, 'vault')}.` : 'Nothing was searched inside the files.';
  return { ...empty, summary, partial, notSearched, dropped,
    none: answer.hits.length || !searched.length ? '' : `Nothing found in the ${plural(total, 'item')} searched. That does not show it is not there.` };
}

// ---- Make searchable: what each way of finding reads now ----
/** Items of a kind whose record does not hold a field yet: from the record's own counts, per kind. */
const lacking = (cover: Coverage, kinds: Kind[], field: string) => kinds.reduce((sum, kind) => { const line = cover.kinds[kind]; return sum + (line ? Math.max(0, line.items - (line.fields[field] ?? 0)) : 0); }, 0);
/** What Make searchable must say is missing before it runs: pictures without a description, recordings without a transcript. */
export function missingWords(cover: Coverage, describedField = 'description'): string[] {
  const pictures = lacking(cover, ['image'], describedField), recordings = lacking(cover, ['audio', 'video'], 'transcript');
  return [pictures ? `${plural(pictures, 'picture')} need${pictures === 1 ? 's' : ''} usable descriptions` : '', recordings ? `${plural(recordings, 'recording')} need${recordings === 1 ? 's' : ''} transcripts` : ''].filter(Boolean);
}
/** What exact words read now, from what the record holds (by field) and the items with words in the index. Notes and
 * tags are counted only by a search, so they are said to be not counted here. */
export function wordsHeld(cover: Coverage, searched: EmbedCover | null): { fields: string; inside: string } {
  const fields: Record<string, number> = {};
  for (const line of Object.values(cover.kinds)) for (const [field, n] of Object.entries(line!.fields)) fields[field] = (fields[field] ?? 0) + n;
  const named = Object.entries(fields).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)).map(([field, n]) => `${fieldWords(`record:${field}`)} in ${plural(n, 'record')}`);
  return {
    fields: named.length ? `Record text: ${listed(named)}. Notes and tags: not counted until you search.` : 'Record text: no record holds a description or transcript yet. Notes and tags: not counted until you search.',
    inside: searched ? `Text inside items: ${searched.total.words.toLocaleString('en-GB')} of ${plural(searched.total.items, 'item')} have words in the search index.` : 'Text inside items: not counted yet.',
  };
}

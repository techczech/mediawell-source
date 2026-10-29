// Selection over one collection, shared by the gallery, the picture strip, Previous/Next and
// the inspector. Pure: ids in, ids out. Order is always the caller's current visible order
// (filtered and sorted once, in mediawell-browse-state), so a range or a step follows what the
// person sees; ids that a filter hides stay selected and are never swapped for others.

export type Selection = {
  /** Selected ids in the order they were added. Never derived from positions. */
  selectedIds: readonly string[];
  /** Where a Shift range starts: the last item chosen by a plain click or Command-click. */
  anchorId: string | null;
  /** The item the inspector, the picture and Previous/Next refer to. */
  activeId: string | null;
};

export const noSelection: Selection = { selectedIds: [], anchorId: null, activeId: null };

export const selectOne = (id: string): Selection => ({ selectedIds: [id], anchorId: id, activeId: id });

/** Command-click: adds or removes one id; the rest of the selection is untouched. */
export function toggle(current: Selection, id: string): Selection {
  if (!current.selectedIds.includes(id)) return { selectedIds: [...current.selectedIds, id], anchorId: id, activeId: id };
  const selectedIds = current.selectedIds.filter(other => other !== id);
  return { selectedIds, anchorId: selectedIds.length ? id : null, activeId: current.activeId === id ? selectedIds.at(-1) ?? null : current.activeId };
}

/** Shift-click: the contiguous run from the anchor to `id` in the visible order replaces the
 *  selection. An anchor that is not visible (filtered out, or none) starts a new selection at `id`. */
export function extend(current: Selection, id: string, order: readonly string[]): Selection {
  const to = order.indexOf(id);
  const from = current.anchorId === null ? -1 : order.indexOf(current.anchorId);
  if (to < 0) return current;
  if (from < 0) return selectOne(id);
  const [start, end] = from <= to ? [from, to] : [to, from];
  return { selectedIds: order.slice(start, end + 1), anchorId: current.anchorId, activeId: id };
}

/** Previous/Next: one step along the visible order from the active item. An active item outside
 *  the visible order moves to its first (Next) or last (Previous) item: an explicit move, never
 *  a silent swap. Returns null when there is nothing to move to. */
export function step(current: Selection, order: readonly string[], delta: number): Selection | null {
  if (!order.length) return null;
  const at = current.activeId === null ? -1 : order.indexOf(current.activeId);
  const next = at < 0 ? (delta > 0 ? 0 : order.length - 1) : Math.min(order.length - 1, Math.max(0, at + delta));
  return at === next ? null : selectOne(order[next]);
}

/** Keeps only ids the collection still holds (after a refresh); never substitutes others. */
export function retain(current: Selection, holds: (id: string) => boolean): Selection {
  const selectedIds = current.selectedIds.filter(holds);
  if (selectedIds.length === current.selectedIds.length) return current;
  return { selectedIds, anchorId: current.anchorId && holds(current.anchorId) ? current.anchorId : null,
    activeId: current.activeId && holds(current.activeId) ? current.activeId : selectedIds.at(-1) ?? null };
}

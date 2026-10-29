// Fixed-geometry windowing for the gallery. Cards have a measured size, so the mounted
// range follows from scroll position alone; the mounted count never grows with the inventory.
export const MAX_MOUNTED_CARDS = 200;

export type Geometry = { columns: number; rowHeight: number; gap: number };
export type Range = { start: number; end: number; padTop: number; padBottom: number; totalHeight: number };

export function columnsFor(width: number, minCard: number, gap: number): number {
  return Math.max(1, Math.floor((width + gap) / (minCard + gap)));
}

/** Items [start, end) to mount for `count` items; overscan is in whole rows. */
export function windowRange(count: number, geometry: Geometry, scrollTop: number, viewport: number, overscanRows = 2): Range {
  const { columns, rowHeight, gap } = geometry;
  const pitch = rowHeight + gap;
  const rows = Math.ceil(count / columns);
  const totalHeight = rows ? rows * pitch - gap : 0;
  const first = Math.max(0, Math.floor(scrollTop / pitch) - overscanRows);
  const last = Math.min(rows, Math.ceil((scrollTop + viewport) / pitch) + overscanRows);
  let start = Math.min(count, first * columns);
  let end = Math.min(count, Math.max(start, last * columns));
  // Whatever the viewport, the cap holds; surplus rows beyond it are dropped from the far end.
  if (end - start > MAX_MOUNTED_CARDS) end = start + Math.floor(MAX_MOUNTED_CARDS / columns) * columns || start + MAX_MOUNTED_CARDS;
  const firstRow = Math.floor(start / columns), lastRow = Math.ceil(end / columns);
  return { start, end, padTop: firstRow * pitch, padBottom: Math.max(0, (rows - lastRow) * pitch), totalHeight };
}

/** Scroll offset that brings the item's row into view when it is outside [scrollTop, scrollTop + viewport]. */
export function scrollToIndex(index: number, geometry: Geometry, scrollTop: number, viewport: number): number {
  const pitch = geometry.rowHeight + geometry.gap;
  const top = Math.floor(index / geometry.columns) * pitch;
  if (top < scrollTop) return top;
  if (top + geometry.rowHeight > scrollTop + viewport) return top + geometry.rowHeight - viewport;
  return scrollTop;
}

/** The first item in view and how far its row is scrolled past: a position kept by identity. */
export function anchorAt(scrollTop: number, geometry: Geometry): { index: number; offset: number } {
  const pitch = geometry.rowHeight + geometry.gap;
  const row = Math.max(0, Math.floor(scrollTop / pitch));
  return { index: row * geometry.columns, offset: Math.max(0, scrollTop - row * pitch) };
}

/** Scroll offset that puts the item's row at the top, plus a remembered offset into it. */
export function topFor(index: number, offset: number, geometry: Geometry): number {
  const pitch = geometry.rowHeight + geometry.gap;
  return Math.floor(index / geometry.columns) * pitch + Math.min(Math.max(0, offset), pitch);
}

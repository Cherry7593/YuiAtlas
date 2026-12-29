/**
 * Keeps the map's own top row clear of whatever extensions mount in `.ext-overlay`, without knowing or touching
 * them: only the boxes of the overlay's direct children are measured. A bar beside the brand caps the width of
 * the top-left group (the search box then wraps below the brand); a wide bar right under the top row pushes the
 * panel and notices down.
 */
interface Box { left: number; top: number; right: number; bottom: number }
interface Row { left: number; top: number; height: number; viewport: number }

/** Taller elements are opened panels or full-size layers, not bars. */
const MAX_BAR = 72;
const GAP = 12;
/** The brand always keeps this much, even under an extension that covers it. */
const MIN_CORNER = 160;

export function topClearance(boxes: readonly Box[], row: Row): { corner: number | null; below: number } {
  const end = row.top + row.height;
  let corner: number | null = null, below = 0;
  for (const b of boxes) {
    const width = b.right - b.left, height = b.bottom - b.top;
    if (width <= 0 || height <= 0 || height > MAX_BAR) continue;
    if (b.top < end - 4 && b.bottom > row.top + 4) {
      const room = Math.floor(b.left - row.left - GAP);
      if (room >= MIN_CORNER) corner = Math.min(corner ?? Infinity, room);
    } else if (b.top >= end - 4 && b.top < end + 24 && width >= row.viewport * 0.4) {
      below = Math.max(below, Math.ceil(b.bottom - end));
    }
  }
  return { corner, below };
}

/** Measures when children come, go or resize and when the window does; never per frame. */
export function watchClearance(overlay: HTMLElement, bar: HTMLElement, signal: AbortSignal): void {
  if (typeof ResizeObserver === 'undefined' || typeof MutationObserver === 'undefined') return;
  const style = document.documentElement.style;
  let timer: number | undefined;
  const measure = () => {
    timer = undefined;
    const own = bar.getBoundingClientRect();
    const { corner, below } = topClearance(Array.from(overlay.children, c => c.getBoundingClientRect()),
      { left: own.left, top: own.top, height: own.height, viewport: window.innerWidth });
    if (corner === null) style.removeProperty('--corner-max'); else style.setProperty('--corner-max', `${corner}px`);
    if (below) style.setProperty('--ext-top', `${below}px`); else style.removeProperty('--ext-top');
  };
  const schedule = () => { timer ??= window.setTimeout(measure, 60); };
  const sizes = new ResizeObserver(schedule);
  const children = new MutationObserver(records => {
    for (const r of records) {
      for (const n of r.addedNodes) if (n instanceof Element) sizes.observe(n);
      for (const n of r.removedNodes) if (n instanceof Element) sizes.unobserve(n);
    }
    schedule();
  });
  children.observe(overlay, { childList: true });
  window.addEventListener('resize', schedule, { signal });
  signal.addEventListener('abort', () => { clearTimeout(timer); sizes.disconnect(); children.disconnect(); }, { once: true });
}

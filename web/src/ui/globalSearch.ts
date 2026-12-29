import { t, type MessageKey } from './i18n';
import type { Place, PlaceIndex, PlaceKind } from './placeIndex';

export interface Coords { x: number; y: number | null; z: number }

/** Minecraft's own world limit; anything beyond is a typo. */
const XZ_LIMIT = 30_000_000, Y_LIMIT = 32_768;
const MAX_RESULTS = 12;

/** `x z` or `x y z`, separated by spaces or commas; null when the text is anything else. */
export function parseCoords(text: string): Coords | null {
  const parts = text.replace(/[−－]/g, '-').trim().split(/\s*[,，]\s*|\s+/);
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (!parts.every(p => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(p))) return null;
  const n = parts.map(Number), x = n[0]!, z = n[n.length - 1]!, y = n.length === 3 ? n[1]! : null;
  return Math.abs(x) <= XZ_LIMIT && Math.abs(z) <= XZ_LIMIT && Math.abs(y ?? 0) <= Y_LIMIT ? { x, y, z } : null;
}

export function formatCoords(c: Coords): string {
  return (c.y === null ? [c.x, c.z] : [c.x, c.y, c.z]).join(' ');
}

/** Players, then markers whose name contains `query`; within a kind, names starting with it come first. */
export function searchPlaces(index: PlaceIndex, query: string, kinds: Readonly<Record<PlaceKind, boolean>>, limit = MAX_RESULTS): Place[] {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return [];
  const out: Place[] = [];
  for (const kind of ['player', 'marker'] as const) {
    if (!kinds[kind]) continue;
    const starts: Place[] = [], rest: Place[] = [];
    for (const p of index.filtered(kind, q)) {
      const into = p.search.startsWith(q) ? starts : rest;
      if (into.length < limit) into.push(p);
    }
    out.push(...starts, ...rest);
  }
  return out.slice(0, limit);
}

interface SearchHost {
  find(query: string): Place[];
  place(place: Place): void;
  coords(coords: Coords): void;
  /** Hands keyboard focus back to the map. */
  leave(): void;
}
type Result = { key: string; kind: MessageKey; name: string; detail: string; run(): void };

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = className; if (text) node.textContent = text; return node;
}

/** The search box next to the world picker (an ARIA combobox). Names are only ever written as text. */
export class GlobalSearch {
  private readonly box = byId('global-search');
  private readonly input = byId<HTMLInputElement>('global-search-input');
  private readonly clear = byId<HTMLButtonElement>('global-search-clear');
  private readonly popup = byId('global-search-results');
  private readonly list = byId('global-search-list');
  private readonly empty = byId('global-search-empty');
  private results: Result[] = [];
  private active = 0;
  private open = false;
  private shown = '';

  constructor(private readonly host: SearchHost, signal: AbortSignal) {
    const events = { signal };
    this.input.addEventListener('input', () => { this.active = 0; this.show(); }, events);
    this.input.addEventListener('focus', () => { this.input.select(); this.show(); }, events);
    this.input.addEventListener('keydown', e => this.key(e), events);
    this.box.addEventListener('focusout', e => {
      if (!(e.relatedTarget instanceof Node && this.box.contains(e.relatedTarget))) this.hide();
    }, events);
    // Keep focus in the field while a result is pressed.
    this.popup.addEventListener('pointerdown', e => e.preventDefault(), events);
    this.clear.addEventListener('click', () => { this.reset(); this.input.focus(); }, events);
    // After a lost graphics context the page may stay up: no result may still move the camera.
    signal.addEventListener('abort', () => { this.reset(); this.list.replaceChildren(); }, { once: true });
  }

  set enabled(on: boolean) {
    this.box.hidden = !on;
    if (!on) this.reset();
  }

  focus(): void { this.input.focus(); }

  /** Live data or the language changed. */
  refresh(): void { if (this.open) this.show(); }

  private reset(): void { this.input.value = ''; this.hide(); this.clear.hidden = true; }

  private hide(): void {
    this.open = false; this.shown = ''; this.results = [];
    this.popup.hidden = true;
    this.input.setAttribute('aria-expanded', 'false');
    this.input.removeAttribute('aria-activedescendant');
  }

  private collect(query: string): Result[] {
    const coords = parseCoords(query);
    const jump: Result[] = coords ? [{
      key: 'coords', kind: 'kindCoord', name: t('globalSearchCoord'), detail: formatCoords(coords), run: () => this.host.coords(coords),
    }] : [];
    return [...jump, ...this.host.find(query).map((p): Result => ({
      key: p.key, kind: p.kind === 'player' ? 'kindPlayer' : 'kindMarker', name: p.name,
      detail: p.point.map(Math.floor).join(' / '), run: () => this.host.place(p),
    }))];
  }

  private show(): void {
    const query = this.input.value.trim();
    this.clear.hidden = !this.input.value;
    if (!query) { this.hide(); return; }
    const selected = this.open ? this.results[this.active]?.key : undefined;
    this.results = this.collect(query);
    // A live update may reorder the results: stay on the same entry.
    const kept = selected === undefined ? -1 : this.results.findIndex(r => r.key === selected);
    this.active = this.active === 0 ? 0 : Math.max(0, kept);
    this.open = true;
    this.popup.hidden = false;
    this.input.setAttribute('aria-expanded', 'true');
    // Players move several times a second: replacing a row under a press would swallow the click.
    const signature = JSON.stringify([t('globalSearchCoord'), this.results.map(r => [r.key, r.name])]);
    if (signature !== this.shown) {
      this.shown = signature;
      this.list.replaceChildren(...this.results.map((r, i) => {
        const row = el('li', 'gs-row'), text = el('span', 'name');
        row.id = `global-search-option-${i}`; row.setAttribute('role', 'option');
        text.append(el('span', 'label', r.name), el('small', 'at'));
        row.append(text, el('span', 'kind', t(r.kind)));
        row.onclick = () => this.pick(i);
        return row;
      }));
    }
    this.list.querySelectorAll('.at').forEach((at, i) => {
      const detail = this.results[i]!.detail;
      if (at.textContent !== detail) at.textContent = detail;
    });
    this.list.hidden = !this.results.length;
    this.empty.hidden = this.results.length > 0;
    // Live updates leave the scroll position alone unless the selected entry changed.
    this.mark(this.results[this.active]?.key !== selected);
  }

  private mark(scroll = true): void {
    Array.from(this.list.children).forEach((row, i) => {
      row.setAttribute('aria-selected', String(i === this.active));
      if (scroll && i === this.active) row.scrollIntoView({ block: 'nearest' });
    });
    if (this.results.length) this.input.setAttribute('aria-activedescendant', `global-search-option-${this.active}`);
    else this.input.removeAttribute('aria-activedescendant');
  }

  private pick(i: number): void {
    const result = this.results[i];
    if (!result) return;
    this.hide(); this.host.leave();
    result.run();
  }

  private key(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); this.reset(); this.host.leave(); return; }
    if (e.key === 'Enter') { e.preventDefault(); if (!this.open) this.show(); this.pick(this.active); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if (!this.open) { this.show(); return; }
    const n = this.results.length;
    if (!n) return;
    this.active = (this.active + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    this.mark();
  }
}

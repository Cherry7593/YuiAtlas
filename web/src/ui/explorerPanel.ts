import type { MarkerSetSpec } from '../ext/markerSets';
import { entryColor, displayName, KINDS, pointDistance, rectCenter, rectDistance, rectView, searchEntries, type ExplorerEntry, type ExplorerKind, type ExplorerSource as Origin } from '../explorer/data';
import { ExplorerSession, MAX_SELECTED, type ExplorerSource, type Selected } from '../explorer/session';
import { copyText } from './clipboard';
import { byId, el, setText } from './dom';
import { locale, t } from './i18n';

/** Server access and the map layer. */
export interface ExplorerHost extends ExplorerSource { layer(spec: MarkerSetSpec | null): void }
interface Shell {
  view(): { x: number; z: number; distance: number };
  /** `y` null: the height is unknown, keep the current one. */
  go(x: number, y: number | null, z: number, distance: number): void;
  toast(text: string): void;
  /** The panel is about to cover the drawer. */
  opened(): void;
}
interface Row { el: HTMLLIElement; entry: ExplorerEntry; box: HTMLInputElement; name: HTMLElement; note: HTMLElement; count: HTMLElement; retry: HTMLButtonElement; coords: HTMLButtonElement }
/** A list of positions is a snapshot: flying to one of them must not reorder it under the pointer. */
interface Detail { item: Selected; rows: { x: number; y: number | null; z: number; size: string; distance: number }[]; loaded: number; total: number; limit: number }

const PAGE = 50;
/** Distance to a structure after flying there, as for other places. */
export const STRUCTURE_VIEW = 140;

const amount = (n: number) => n.toLocaleString(locale());

/** The 群系与结构 button and panel. Names and ids from the server are only ever written as text. */
export class ExplorerPanel {
  readonly session: ExplorerSession;
  private kind: ExplorerKind = 'structures';
  private origin: Origin | null = null;
  private limit = PAGE;
  private detail: Detail | null = null;
  private rows = new Map<string, Row>();
  private readonly panel = byId('explorer');
  private readonly toggle = byId<HTMLButtonElement>('explorer-toggle');
  private readonly badge = byId('explorer-badge');
  private readonly search = byId<HTMLInputElement>('explorer-search');
  private readonly list = byId('explorer-list');
  private readonly notes = byId('explorer-notes');
  private readonly main = byId('explorer-main');
  private readonly detailView = byId('explorer-detail');
  private readonly places = byId('explorer-places');
  private readonly more = byId<HTMLButtonElement>('explorer-more');
  private readonly morePlaces = byId<HTMLButtonElement>('explorer-more-places');
  private readonly empty = byId('explorer-empty');
  private readonly reload = byId<HTMLButtonElement>('explorer-reload');
  private open = false;

  constructor(host: ExplorerHost, private readonly shell: Shell, private readonly signal: AbortSignal) {
    this.session = new ExplorerSession({
      catalog: (world, abort) => host.catalog(world, abort),
      positions: (world, kind, id, query, abort) => host.positions(world, kind, id, query, abort),
      layer: spec => host.layer(spec),
      view: () => shell.view(),
      changed: () => this.render(),
    });
    const events = { signal };
    const on = (id: string, run: () => void) => byId(id).addEventListener('click', run, events);
    this.toggle.addEventListener('click', () => this.setOpen(!this.open), events);
    on('explorer-close', () => { this.setOpen(false); this.toggle.focus({ preventScroll: true }); });
    for (const kind of KINDS) on(`explorer-${kind}`, () => { this.kind = kind; this.refilter(); });
    for (const origin of ['all', 'vanilla', 'datapack'] as const) on(`explorer-${origin}`, () => { this.origin = origin === 'all' ? null : origin; this.refilter(); });
    this.search.addEventListener('input', () => this.refilter(), events);
    on('explorer-select-all', () => {
      if (!this.session.select(this.matches())) shell.toast(t('explorerLimit', { n: MAX_SELECTED }));
    });
    on('explorer-clear', () => this.session.clear());
    on('explorer-back', () => this.back());
    // A button that disappears hands its keyboard focus on, or the next key would move the map.
    on('explorer-more', () => {
      const first = this.list.childElementCount;
      this.limit += PAGE; this.render();
      if (this.more.hidden) this.list.children[first]?.querySelector('input')?.focus();
    });
    on('explorer-more-places', () => {
      if (!this.detail) return;
      const first = this.places.childElementCount;
      this.detail.limit += PAGE; this.renderPlaces();
      if (this.morePlaces.hidden) this.places.children[first]?.querySelector('button')?.focus();
    });
    on('explorer-reload', () => { this.search.focus({ preventScroll: true }); void this.session.refresh(); });
    this.panel.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopPropagation();
      if (e.target === this.search && this.search.value) { this.search.value = ''; this.refilter(); }
      else if (this.detail) this.back(); else { this.setOpen(false); this.toggle.focus({ preventScroll: true }); }
    }, events);
    // Without its handlers an open panel could neither be used nor closed.
    signal.addEventListener('abort', () => { this.setOpen(false); this.session.dispose(); }, { once: true });
  }

  setEnabled(on: boolean): void {
    this.toggle.hidden = !on;
    if (!on) this.setOpen(false);
    this.session.setEnabled(on);
  }

  setOpen(open: boolean): void {
    if (open === this.open || (open && this.signal.aborted)) return;
    this.open = open;
    if (open) this.shell.opened();
    this.panel.dataset.open = String(open);
    this.panel.inert = !open;
    this.toggle.setAttribute('aria-expanded', String(open));
    this.session.setActive(open);
    this.render();
    // On touch screens the keyboard would cover the list before it was even seen.
    if (open && !this.detail && !window.matchMedia('(pointer: coarse)').matches) this.search.focus({ preventScroll: true });
  }

  /** Texts after a language switch, on the map as well. */
  refreshText(): void { if (this.detail) this.back(false); this.session.draw(true); this.render(); }

  private refilter(): void { this.limit = PAGE; this.list.parentElement!.scrollTop = 0; this.render(); }

  private matches(): ExplorerEntry[] {
    const all = this.session.catalog?.[this.kind];
    return all ? searchEntries(all, this.search.value, this.origin) : [];
  }

  private render(): void {
    const { session } = this, { count } = session;
    this.badge.hidden = !count;
    setText(this.badge, String(count));
    if (!this.open) return;
    if (this.detail && session.get(this.detail.item.entry) !== this.detail.item) {
      const focused = this.detailView.contains(document.activeElement);
      this.back(false);
      if (focused) byId(`explorer-${this.kind}`).focus({ preventScroll: true }); // the entry's own row is about to go as well
    }
    for (const kind of KINDS) {
      byId(`explorer-${kind}`).setAttribute('aria-pressed', String(kind === this.kind));
      setText(byId(`explorer-${kind}-count`), session.catalog ? amount(session.catalog[kind].length) : '');
    }
    for (const origin of ['all', 'vanilla', 'datapack']) byId(`explorer-${origin}`).setAttribute('aria-pressed', String(origin === (this.origin ?? 'all')));
    const matches = this.matches();
    setText(byId('explorer-picked'), count ? t('explorerSelected', { n: count }) : t('explorerNone'));
    byId<HTMLButtonElement>('explorer-select-all').disabled = matches.every(e => session.get(e));
    byId<HTMLButtonElement>('explorer-clear').disabled = !count;
    this.renderNotes();
    this.renderList(matches);
  }

  private renderNotes(): void {
    const { catalog, plan } = this.session, lines: [string, string][] = [];
    if (catalog && !catalog.complete && catalog.structures.length + catalog.biomes.length) lines.push(['', t('explorerPartial')]);
    for (const kind of KINDS) {
      const { shown, total } = plan.amount[kind];
      if (shown < total) lines.push([t(kind === 'structures' ? 'explorerStructures' : 'explorerBiomes'), t('explorerCapped', { n: amount(shown), total: amount(total) })]);
    }
    const text = JSON.stringify(lines);
    if (this.notes.dataset.text === text) return; // a live region: unchanged notes are not read out again
    this.notes.dataset.text = text;
    this.notes.replaceChildren(...lines.map(([kind, line]) => {
      const p = el('p');
      if (kind) p.append(el('b', '', kind), ' ');
      p.append(line);
      return p;
    }));
  }

  private renderList(matches: readonly ExplorerEntry[]): void {
    const { session } = this, { status, catalog } = session;
    const page = matches.slice(0, this.limit), keys = new Set(page.map(e => `${e.kind}/${e.id}`));
    for (const [key, row] of this.rows) if (!keys.has(key)) { row.el.remove(); this.rows.delete(key); }
    page.forEach((entry, i) => {
      const key = `${entry.kind}/${entry.id}`;
      let row = this.rows.get(key);
      if (!row) this.rows.set(key, row = this.row(entry));
      row.entry = entry;
      this.updateRow(row, session.get(entry));
      if (this.list.children[i] !== row.el) this.list.insertBefore(row.el, this.list.children[i] ?? null);
    });
    this.more.hidden = matches.length <= page.length;
    this.empty.hidden = matches.length > 0;
    this.reload.hidden = matches.length > 0 || (status !== 'error' && status !== 'missing');
    if (matches.length) return;
    const nothing = !catalog || !(catalog.structures.length + catalog.biomes.length);
    setText(this.empty, status === 'error' ? t('explorerFailed') : status === 'missing' || (catalog && !catalog.complete && nothing) ? t('explorerNotReady')
      : catalog ? t('explorerNoMatch') : t('worldLoading'));
  }

  private row(entry: ExplorerEntry): Row {
    const li = el('li', 'ex-row'), main = el('label', 'ex-pick'), box = el('input'), text = el('span', 'name'), name = el('span', 'label'), note = el('small');
    const mark = el('i', 'ex-mark'), count = el('span', 'ex-count'), retry = el('button', 'ex-action'), coords = el('button', 'ex-action');
    box.type = 'checkbox'; retry.type = coords.type = 'button';
    mark.style.background = entryColor(entry.id);
    text.append(name, note); main.append(box, mark, text, count); li.append(main, retry, coords);
    const row: Row = { el: li, entry, box, name, note, count, retry, coords };
    box.onchange = () => {
      if (!box.checked) this.session.deselect(row.entry);
      else if (!this.session.select([row.entry])) this.shell.toast(t('explorerLimit', { n: MAX_SELECTED }));
    };
    retry.onclick = () => { box.focus({ preventScroll: true }); this.session.retry(row.entry); };
    coords.onclick = () => this.show(row.entry);
    return row;
  }

  private updateRow(row: Row, item: Selected | undefined): void {
    const { entry } = row, name = displayName(entry), failed = !!item && (item.stale || item.status === 'error'), status = failed ? 'error' : item?.status ?? '';
    row.el.dataset.status = status;
    row.box.checked = !!item;
    setText(row.name, name); row.name.title = name;
    setText(row.note, status === 'loading' ? t('worldLoading') : status === 'error' ? t('explorerFailed') : entry.id);
    row.note.title = entry.id;
    setText(row.count, amount(entry.count));
    setText(row.retry, t('explorerRetry')); setText(row.coords, t('kindCoord'));
    row.retry.setAttribute('aria-label', `${t('explorerRetry')} ${name}`);
    row.coords.setAttribute('aria-label', `${t('kindCoord')} ${name}`);
    row.retry.hidden = !failed; row.coords.hidden = !item?.data;
  }

  // ── Positions of one entry ─────────────────────────────────────────────

  private show(entry: ExplorerEntry): void {
    const item = this.session.get(entry), data = item?.data;
    if (!item || !data) return;
    const { x, z } = this.shell.view();
    const rows = [
      ...data.points.map(p => ({ x: p[0], y: p[1] as number | null, z: p[2], size: '', distance: STRUCTURE_VIEW, far: pointDistance(p, x, z) })),
      ...data.rects.map(r => {
        const [cx, cz] = rectCenter(r), w = r.x1 - r.x0, d = r.z1 - r.z0;
        return { x: cx, y: null, z: cz, size: `${w} × ${d}`, distance: rectView(w, d), far: rectDistance(r, x, z) };
      }),
    ].sort((a, b) => a.far - b.far);
    this.detail = { item, rows, loaded: data.loaded, total: data.total, limit: PAGE };
    this.main.hidden = true; this.detailView.hidden = false;
    this.places.replaceChildren(); this.places.parentElement!.scrollTop = 0;
    setText(byId('explorer-name'), displayName(entry)); setText(byId('explorer-id'), entry.id);
    this.renderPlaces();
    byId('explorer-back').focus({ preventScroll: true });
  }

  private back(focus = true): void {
    const key = this.detail && `${this.detail.item.entry.kind}/${this.detail.item.entry.id}`;
    this.detail = null;
    this.detailView.hidden = true; this.main.hidden = false;
    this.places.replaceChildren();
    if (focus && this.open) ((key && this.rows.get(key)?.coords) || byId(`explorer-${this.kind}`)).focus({ preventScroll: true });
  }

  private renderPlaces(): void {
    const { rows, loaded, total, limit } = this.detail!;
    const note = byId('explorer-detail-note');
    note.hidden = loaded >= total;
    setText(note, loaded < total ? t('explorerCapped', { n: amount(loaded), total: amount(total) }) : '');
    for (const r of rows.slice(this.places.childElementCount, limit)) {
      const li = el('li', 'ex-row'), text = el('span', 'name'), coords = [r.x, r.y === null ? '~' : r.y, r.z].join(' ');
      text.append(el('span', 'xyz', coords));
      if (r.size) text.append(el('small', '', r.size));
      const go = this.action('#locate', t('explorerGo'), coords), copy = this.action('#copy-icon', t('explorerCopy'), coords);
      go.onclick = () => { if (!this.signal.aborted) this.shell.go(r.x, r.y, r.z, r.distance); };
      copy.onclick = async () => {
        try { await copyText(coords); this.shell.toast(t('explorerCopied', { coords })); }
        catch { this.shell.toast(t('explorerCopyFailed', { coords })); }
      };
      li.append(text, go, copy); this.places.append(li);
    }
    this.morePlaces.hidden = rows.length <= limit;
  }

  private action(icon: string, label: string, coords: string): HTMLButtonElement {
    const button = el('button', 'ex-action'), ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg'), use = document.createElementNS(ns, 'use');
    svg.setAttribute('aria-hidden', 'true'); use.setAttribute('href', icon); svg.append(use);
    button.type = 'button'; button.title = label; button.setAttribute('aria-label', `${label} ${coords}`);
    button.append(svg);
    return button;
  }
}

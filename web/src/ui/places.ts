import type { Marker, Player } from '../net/api';
import type { Vec3 } from '../render/math';
import { searchPlaces } from './globalSearch';
import { t, type MessageKey } from './i18n';
import { PlaceIndex, type Place, type PlaceKind as Kind } from './placeIndex';

type Pin = { el: HTMLSpanElement; name: HTMLSpanElement; dir: HTMLElement | null; x: number; y: number; heading: number };
const PAGE = 50, MAX_PINS = 120, DEG = Math.PI / 180;
const EMPTY: Record<Kind, MessageKey> = { player: 'playersEmpty', marker: 'markersEmpty' };
const NO_MATCH: Record<Kind, MessageKey> = { player: 'playersNoMatch', marker: 'markersNoMatch' };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag); n.className = className; if (text) n.textContent = text; return n;
}
function setText(node: Element, text: string): void { if (node.textContent !== text) node.textContent = text; }

function initial(name: string): string { return (Array.from(name.trim())[0] ?? '?').toUpperCase(); }

/** Screen rotation (deg, clockwise from up) of a Minecraft facing, relative to the camera heading. */
function headingOnScreen(playerYawDeg: number, cameraYaw: number): number {
  const deg = (Math.PI - cameraYaw + playerYawDeg * DEG) / DEG;
  return Math.round(((deg % 360) + 360) % 360);
}

export function avatarSrc(template: string, uuid: string, name: string): string {
  const compact = uuid.replaceAll('-', '');
  const dashed = compact.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return template.replaceAll('{uuid}', compact).replaceAll('{uuid-dashed}', dashed).replaceAll('{name}', encodeURIComponent(name));
}

/** Bound the sort workspace to two pages of pins, preserving input order for ties. */
export function nearestPins(source: Place[], center: Vec3): Place[] {
  if (source.length <= MAX_PINS) return source;
  const distance = (p: Place) => (p.point[0] - center[0]) ** 2 + (p.point[2] - center[2]) ** 2;
  const near: Place[] = [];
  const trim = () => {
    near.sort((a, b) => distance(a) - distance(b));
    near.length = MAX_PINS;
    return distance(near[MAX_PINS - 1]!);
  };
  let limit = Infinity;
  for (const p of source) {
    if (near.length >= MAX_PINS && distance(p) >= limit) continue;
    near.push(p);
    if (near.length === 2 * MAX_PINS) limit = trim();
  }
  if (near.length >= MAX_PINS) trim();
  return near;
}

/** Both the accessible index and the lightweight visual labels use the same current-world snapshot. */
export class Places {
  avatarUrl = '';
  private failedAvatars = new Set<string>();
  private index = new PlaceIndex();
  private tab: Kind = 'player';
  private limit = PAGE;
  private query = '';
  private list = document.getElementById('places-list')!;
  private readonly pane = document.getElementById('pane-find')!;
  private readonly pixel: [number, number] = [0, 0];
  private panel = document.getElementById('panel')!;
  private layer = document.getElementById('pins')!;
  private players = document.getElementById('players-tab')!;
  private markers = document.getElementById('markers-tab')!;
  private search = document.getElementById('places-search') as HTMLInputElement;
  private pins = new Map<string, Pin>();
  private readonly point: Vec3 = [0, 0, 0];
  private candidates: Place[] = [];
  get needsProjection(): boolean { return this.dirty; }

  private dirty = true;
  private centerX = NaN;
  private centerZ = NaN;
  private markerVersion = -1;
  private nearby: Place[] = [];
  private rows = new Map<string, HTMLButtonElement>();
  private more = el('button', 'more', t('showMore'));
  private empty = el('p', 'empty');
  private showPlayers = document.getElementById('show-players') as HTMLInputElement;
  private showMarkers = document.getElementById('show-markers') as HTMLInputElement;

  /** Modules the server switched off are neither listed, searched nor pinned. */
  private kinds: Record<Kind, boolean> = { player: true, marker: true };

  constructor(private go: (place: Place) => void, signal?: AbortSignal) {
    this.more.onclick = () => { this.limit += PAGE; this.renderList(); };
    this.players.onclick = () => this.select('player'); this.markers.onclick = () => this.select('marker');
    this.showPlayers.onchange = this.showMarkers.onchange = () => { this.dirty = true; };
    this.search.addEventListener('input', () => {
      this.query = this.search.value.trim().toLocaleLowerCase(); this.limit = PAGE; this.list.scrollTop = 0; this.renderList();
    }, { signal });
    this.search.addEventListener('keydown', e => {
      // Enter jumps to the first match, the fastest path from "type a name" to "look at it".
      if (e.key === 'Enter') { const first = this.filtered()[0]; if (first) { e.preventDefault(); this.go(first); } }
    }, { signal });
  }

  dispose(): void {
    this.players.onclick = this.markers.onclick = this.more.onclick = null;
    this.showPlayers.onchange = this.showMarkers.onchange = null;
    for (const node of [this.list, this.layer]) {
      for (const img of node.querySelectorAll('img')) img.onload = img.onerror = null;
      node.replaceChildren();
    }
    this.pins.clear();
    this.rows.clear();
  }

  configure(kinds: Record<Kind, boolean>): void {
    if (kinds.player === this.kinds.player && kinds.marker === this.kinds.marker) return;
    this.kinds = kinds; this.dirty = true;
    this.players.hidden = !kinds.player; this.markers.hidden = !kinds.marker;
    document.getElementById('find-count')!.hidden = !kinds.player;
    if (!kinds[this.tab]) this.select(kinds.player ? 'player' : 'marker');
  }

  /** Matches of the global search box, from the same index as the list. */
  find(query: string): Place[] { return searchPlaces(this.index, query, this.kinds); }

  /** Script-written texts after a language switch. */
  refreshText(): void {
    this.more.textContent = t('showMore');
    this.badge(this.index.groups.player.length);
    this.renderList();
  }

  private badge(online: number): void {
    const badge = document.getElementById('find-count');
    if (!badge) return;
    setText(badge, String(online));
    badge.dataset.zero = String(!online); badge.title = t('onlineCount', { n: online });
  }

  private get open(): boolean { return this.panel.dataset.open !== 'false' && !this.pane.hidden; }

  /**
   * `markers` and `listed` are the static half: pass the same arrays again while they are unchanged and only the
   * players are refreshed (see `PlaceIndex`).
   */
  live(players: readonly Player[], markers: readonly Marker[], world: string, listed?: readonly Marker[]): void {
    const rebuilt = this.index.update(players, markers, world, listed);
    this.dirty = true;
    const online = String(this.index.groups.player.length);
    setText(document.getElementById('players-count')!, online);
    // 查找 tab badge: who is online is readable before the pane is even opened.
    this.badge(this.index.groups.player.length);
    setText(document.getElementById('markers-count')!, String(this.index.groups.marker.length));
    // The marker list shows nothing a player update can change.
    if (this.open && (rebuilt || this.tab === 'player')) this.renderList();
  }

  private select(kind: Kind): void {
    this.tab = kind; this.limit = PAGE; this.list.scrollTop = 0;
    this.players.setAttribute('aria-pressed', String(kind === 'player'));
    this.markers.setAttribute('aria-pressed', String(kind === 'marker'));
    this.renderList();
  }

  private filtered(): Place[] {
    return this.index.filtered(this.tab, this.query);
  }

  // Rows and pins are keyed by player UUID. Set src only when creating the node.
  private avatar(p: Place): HTMLElement {
    const a = el('i', 'avatar'); a.style.background = p.color;
    const fallback = el('span', 'initial', initial(p.name)); a.append(fallback);
    const key = p.key;
    if (!this.avatarUrl || this.failedAvatars.has(key)) return a;
    const img = el('img', 'face');
    img.loading = 'lazy'; img.decoding = 'async'; img.alt = ''; img.referrerPolicy = 'no-referrer';
    img.onload = () => { fallback.hidden = true; };
    img.onerror = () => {
      this.failedAvatars.add(key);
      // The other copy may still be waiting for lazy loading.
      for (const node of [this.rows.get(key), this.pins.get(key)?.el]) {
        const face = node?.querySelector('img');
        if (!face) continue;
        face.onload = face.onerror = null;
        face.removeAttribute('src'); face.remove();
        node!.querySelector<HTMLElement>('.initial')!.hidden = false;
      }
    };
    img.src = avatarSrc(this.avatarUrl, key.slice('player:'.length), p.name);
    a.append(img);
    return a;
  }

  // Keyed rows preserve keyboard focus and scroll position during player position updates.
  renderList(): void {
    const places = this.filtered();
    const page = places.slice(0, this.limit), keys = new Set(page.map(p => p.key));
    for (const [key, row] of this.rows) if (!keys.has(key)) { row.remove(); this.rows.delete(key); }
    if (places.length && this.empty.isConnected) this.empty.remove();
    for (let i = 0; i < page.length; i++) {
      const p = page[i]!; let row = this.rows.get(p.key);
      if (!row) {
        row = el('button', `place-row ${p.kind}`);
        const text = el('span', 'name'); text.append(el('span', 'label'), el('small', 'xyz'));
        row.append(p.kind === 'player' ? this.avatar(p) : el('i', 'avatar marker', '◆'), text);
        const key = p.key;
        row.onclick = () => { const place = this.index.get(key); if (place) this.go(place); };
        this.rows.set(key, row);
      }
      if (p.kind === 'player') setText(row.firstElementChild!.firstElementChild!, initial(p.name));
      const name = row.lastElementChild!;
      setText(name.firstElementChild!, p.name);
      setText(name.lastElementChild!, p.point.map(Math.floor).join(' / '));
      if (this.list.children[i] !== row) this.list.insertBefore(row, this.list.children[i] ?? null);
    }
    if (!places.length) {
      setText(this.empty, this.query && this.index.groups[this.tab].length ? t(NO_MATCH[this.tab]) : t(EMPTY[this.tab]));
      if (!this.empty.isConnected) this.list.append(this.empty);
    }
    if (places.length > page.length) { if (!this.more.isConnected) this.list.append(this.more); } else this.more.remove();
  }

  private pin(p: Place): Pin {
    const node = el('span', `pin ${p.kind}`), name = el('span', 'pin-name');
    let dir: HTMLElement | null = null;
    if (p.kind === 'player') {
      const a = this.avatar(p); dir = el('i', 'dir'); a.append(dir); node.append(a);
    }
    node.append(name); this.layer.append(node);
    const key = p.key;
    node.onclick = () => { const place = this.index.get(key); if (place) this.go(place); };
    return { el: node, name, dir, x: NaN, y: NaN, heading: NaN };
  }

  project(center: Vec3, project: (p: Vec3, out?: [number, number]) => [number, number] | null, cameraYaw = 0): void {
    // Listed extension markers never consume HUD pin slots. Reuse the static shortlist on player updates.
    const players = this.index.groups.player, markers = this.index.pinnedMarkers;
    const crowded = players.length + markers.length > MAX_PINS;
    const moved = crowded && (center[0] - this.centerX) ** 2 + (center[2] - this.centerZ) ** 2 > 24 ** 2;
    if (this.dirty || moved) {
      if (moved || this.markerVersion !== this.index.markerVersion) {
        this.nearby = nearestPins(markers, center);
        this.markerVersion = this.index.markerVersion;
        this.centerX = center[0]; this.centerZ = center[2];
      }
      const pool = this.kinds.player && this.showPlayers.checked ? players.slice() : [];
      if (this.kinds.marker && this.showMarkers.checked) pool.push(...this.nearby);
      this.candidates = nearestPins(pool, center);
      this.dirty = false;
      const keys = new Set(this.candidates.map(p => p.key));
      for (const [key, pin] of this.pins) if (!keys.has(key)) { pin.el.remove(); this.pins.delete(key); }
    }
    for (const p of this.candidates) {
      const point = this.point;
      point[0] = p.point[0]; point[1] = p.point[1] + (p.kind === 'player' ? 2.3 : .8); point[2] = p.point[2];
      const pos = project(point, this.pixel);
      let pin = this.pins.get(p.key);
      if (!pos) { // renderer.project already clips to the canvas
        if (pin && !pin.el.hidden) pin.el.hidden = true; continue;
      }
      if (!pin) { pin = this.pin(p); this.pins.set(p.key, pin); }
      if (pin.el.hidden) pin.el.hidden = false;
      if (pin.name.textContent !== p.name) {
        pin.name.textContent = p.name;
        if (pin.dir) setText(pin.el.firstElementChild!.firstElementChild!, initial(p.name));
      }
      if (pin.dir) {
        if (p.yaw === null) { if (!pin.dir.hidden) pin.dir.hidden = true; }
        else {
          if (pin.dir.hidden) pin.dir.hidden = false;
          const heading = headingOnScreen(p.yaw, cameraYaw);
          if (pin.heading !== heading) {
            pin.dir.style.transform = `rotate(${heading}deg)`;
            pin.heading = heading;
          }
        }
      }
      const x = Math.round(pos[0]), y = Math.round(pos[1]);
      if (pin.x !== x || pin.y !== y) {
        pin.el.style.transform = `translate(${x}px,${y}px) translate(-50%,-100%)`;
        pin.x = x; pin.y = y;
      }
    }
  }
}

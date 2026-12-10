import type { Marker, Player } from '../net/api';
import type { Vec3 } from '../render/math';

type Kind = 'player' | 'marker';
/** `yaw` is the Minecraft body yaw in degrees (0 = south/+Z, 90 = west/−X); null for markers. */
/** `pinned`: false for extension markers, which the extension layer draws itself (they are only indexed here). */
type Place = { key: string; kind: Kind; name: string; search: string; point: Vec3; yaw: number | null; color: string; pinned: boolean };
type Pin = { el: HTMLSpanElement; name: HTMLSpanElement; dir: HTMLElement | null };
const PAGE = 50, MAX_PINS = 120, DEG = Math.PI / 180;
const EMPTY: Record<Kind, string> = { player: '当前暂无在线玩家', marker: '当前世界还没有地标' };
const NO_MATCH: Record<Kind, string> = { player: '没有找到匹配的玩家', marker: '没有找到匹配的地标' };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag); n.className = className; if (text) n.textContent = text; return n;
}
function setText(node: Element, text: string): void { if (node.textContent !== text) node.textContent = text; }

/** Stable per-player colour so the avatar block, pin and list row agree across reconnects. */
export function avatarColor(id: string): string {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return `hsl(${(h >>> 0) % 360} 46% 40%)`;
}
function initial(name: string): string { return (Array.from(name.trim())[0] ?? '?').toUpperCase(); }

/** Screen rotation (deg, clockwise from up) of a Minecraft facing, relative to the camera heading. */
export function headingOnScreen(playerYawDeg: number, cameraYaw: number): number {
  const deg = (Math.PI - cameraYaw + playerYawDeg * DEG) / DEG;
  return Math.round(((deg % 360) + 360) % 360);
}

function avatar(p: Place): HTMLElement {
  const a = el('i', 'avatar', initial(p.name)); a.style.background = p.color; return a;
}

/** Both the accessible index and the lightweight visual labels use the same current-world snapshot. */
export class Places {
  private entries = new Map<string, Place>();
  private groups: Record<Kind, Place[]> = { player: [], marker: [] };
  private tab: Kind = 'player';
  private limit = PAGE;
  private query = '';
  private list = document.getElementById('places-list')!;
  private panel = document.getElementById('panel')!;
  private layer = document.getElementById('pins')!;
  private players = document.getElementById('players-tab')!;
  private markers = document.getElementById('markers-tab')!;
  private search = document.getElementById('places-search') as HTMLInputElement;
  private pins = new Map<string, Pin>();
  private candidates: Place[] = [];
  private dirty = true;
  private lastCenter: Vec3 | null = null;
  private rows = new Map<string, HTMLButtonElement>();
  private more = el('button', 'more', '显示更多');
  private empty = el('p', 'empty');
  private showPlayers = document.getElementById('show-players') as HTMLInputElement;
  private showMarkers = document.getElementById('show-markers') as HTMLInputElement;

  constructor(private go: (p: Vec3) => void) {
    this.more.onclick = () => { this.limit += PAGE; this.renderList(); };
    this.players.onclick = () => this.select('player'); this.markers.onclick = () => this.select('marker');
    this.showPlayers.onchange = this.showMarkers.onchange = () => { this.dirty = true; };
    this.search.addEventListener('input', () => {
      this.query = this.search.value.trim().toLocaleLowerCase(); this.limit = PAGE; this.list.scrollTop = 0; this.renderList();
    });
    this.search.addEventListener('keydown', e => {
      // Enter jumps to the first match, the fastest path from "type a name" to "look at it".
      if (e.key === 'Enter') { const first = this.filtered()[0]; if (first) { e.preventDefault(); this.go(first.point); } }
    });
  }

  private get open(): boolean { return this.panel.dataset.open !== 'false'; }

  live(players: Player[], markers: Marker[], world: string, listed: readonly Marker[] = []): void {
    this.entries.clear(); this.groups = { player: [], marker: [] };
    const add = (kind: Kind, id: string, name: string, point: Vec3, yaw: number | null, pinned = true) => {
      const key = `${kind}:${id}`;
      if (this.entries.has(key) || !point.every(Number.isFinite)) return;
      const entry: Place = { key, kind, name, search: name.toLocaleLowerCase(), point, yaw: yaw !== null && Number.isFinite(yaw) ? yaw : null, color: avatarColor(id), pinned };
      this.entries.set(key, entry); this.groups[kind].push(entry);
    };
    for (const p of players) if (p.world === world) add('player', p.uuid, p.name, [p.x, p.y, p.z], p.yaw);
    for (const m of markers) add('marker', m.id, m.label, [m.x, m.y, m.z], null);
    for (const m of listed) add('marker', m.id, m.label, [m.x, m.y, m.z], null, false);
    this.dirty = true;
    setText(document.getElementById('players-count')!, String(this.groups.player.length));
    setText(document.getElementById('markers-count')!, String(this.groups.marker.length));
    if (this.open) this.renderList();
  }

  private select(kind: Kind): void {
    this.tab = kind; this.limit = PAGE; this.list.scrollTop = 0;
    this.players.setAttribute('aria-pressed', String(kind === 'player'));
    this.markers.setAttribute('aria-pressed', String(kind === 'marker'));
    this.renderList();
  }

  private filtered(): Place[] {
    const all = this.groups[this.tab];
    return this.query ? all.filter(p => p.search.includes(this.query)) : all;
  }

  // Keyed rows preserve keyboard focus and scroll position during player position updates.
  renderList(): void {
    const places = this.filtered();
    const page = places.slice(0, this.limit), keys = new Set(page.map(p => p.key));
    for (const [key, row] of this.rows) if (!keys.has(key)) { row.remove(); this.rows.delete(key); }
    this.empty.remove();
    for (let i = 0; i < page.length; i++) {
      const p = page[i]!; let row = this.rows.get(p.key);
      if (!row) {
        row = el('button', `place-row ${p.kind}`);
        const text = el('span', 'name'); text.append(el('span', 'label'), el('small', 'xyz'));
        row.append(p.kind === 'player' ? avatar(p) : el('i', 'avatar marker', '◆'), text);
        const key = p.key;
        row.onclick = () => { const place = this.entries.get(key); if (place) this.go(place.point); };
        this.rows.set(key, row);
      }
      if (p.kind === 'player') setText(row.firstElementChild!, initial(p.name));
      const name = row.lastElementChild!;
      setText(name.firstElementChild!, p.name);
      setText(name.lastElementChild!, p.point.map(Math.floor).join(' / '));
      if (this.list.children[i] !== row) this.list.insertBefore(row, this.list.children[i] ?? null);
    }
    if (!places.length) {
      setText(this.empty, this.query && this.groups[this.tab].length ? NO_MATCH[this.tab] : EMPTY[this.tab]);
      this.list.append(this.empty);
    }
    if (places.length > page.length) { if (!this.more.isConnected) this.list.append(this.more); } else this.more.remove();
  }

  private pin(p: Place): Pin {
    const node = el('span', `pin ${p.kind}`), name = el('span', 'pin-name');
    let dir: HTMLElement | null = null;
    if (p.kind === 'player') {
      const a = avatar(p); dir = el('i', 'dir'); a.append(dir); node.append(a);
    }
    node.append(name); this.layer.append(node);
    const key = p.key;
    node.onclick = () => { const place = this.entries.get(key); if (place) this.go(place.point); };
    return { el: node, name, dir };
  }

  project(center: Vec3, project: (p: Vec3) => [number, number] | null, cameraYaw = 0): void {
    // Do not create thousands of label nodes for a marker-heavy world. Keep all entries in the index.
    if (this.dirty || (!this.lastCenter || Math.hypot(center[0] - this.lastCenter[0], center[2] - this.lastCenter[2]) > 24) && this.entries.size > MAX_PINS) {
      const pool = [...(this.showPlayers.checked ? this.groups.player : []), ...(this.showMarkers.checked ? this.groups.marker : [])].filter(p => p.pinned);
      const distance = (p: Place) => (p.point[0] - center[0]) ** 2 + (p.point[2] - center[2]) ** 2;
      if (pool.length > MAX_PINS) pool.sort((a, b) => distance(a) - distance(b));
      this.candidates = pool.slice(0, MAX_PINS); this.lastCenter = [...center]; this.dirty = false;
      const keys = new Set(this.candidates.map(p => p.key));
      for (const [key, pin] of this.pins) if (!keys.has(key)) { pin.el.remove(); this.pins.delete(key); }
    }
    for (const p of this.candidates) {
      const pos = project([p.point[0], p.point[1] + (p.kind === 'player' ? 2.3 : .8), p.point[2]]);
      let pin = this.pins.get(p.key);
      if (!pos || !(pos[0] >= 0 && pos[1] >= 0 && pos[0] <= window.innerWidth && pos[1] <= window.innerHeight)) {
        if (pin && !pin.el.hidden) pin.el.hidden = true; continue;
      }
      if (!pin) { pin = this.pin(p); this.pins.set(p.key, pin); }
      if (pin.el.hidden) pin.el.hidden = false;
      setText(pin.name, p.name);
      if (pin.dir) {
        if (p.yaw === null) { if (!pin.dir.hidden) pin.dir.hidden = true; }
        else {
          if (pin.dir.hidden) pin.dir.hidden = false;
          const rotate = `rotate(${headingOnScreen(p.yaw, cameraYaw)}deg)`;
          if (pin.dir.style.transform !== rotate) pin.dir.style.transform = rotate;
        }
      }
      const transform = `translate(${Math.round(pos[0])}px,${Math.round(pos[1])}px) translate(-50%,-100%)`;
      if (pin.el.style.transform !== transform) pin.el.style.transform = transform;
    }
  }
}

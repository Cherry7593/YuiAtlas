/**
 * DOM side of extension layers: a DPR-synced vector canvas and POI pins stacked right above the map
 * canvas, a plain-text popup, the 图层 toggles in the side panel and a safe root for third-party UI.
 * Work happens only when the camera pose, viewport or layer data changed since the last frame.
 */
import type { Marker } from '../net/api';
import type { Camera } from '../render/camera';
import type { Vec3 } from '../render/math';
import type { Ray } from '../render/pick';
import { copyText } from '../ui/clipboard';
import { el as node } from '../ui/dom';
import { localized, onLocale, t } from '../ui/i18n';
import type { LayerStore } from './layers';
import { anchorOf, inRange, poiInRange, safeLink, shapeContains, type MapMarker, type PoiMarker, type ShapeMarker, type VectorMarker } from './markerSets';
import { drawVectors, mayShow } from './vectorLayer';
import { clipView, type Clip, type ClipView } from './vectorProjection';

/**
 * At most this many POI elements are placed per frame (distance culling normally keeps far fewer). The built-in
 * layer of `PopupActions` has as many of its own, so neither it nor an extension can push the other off the map.
 */
const MAX_PINS = 400;
const DOT_ANCHOR = 7;
/** Popup clearance: to its point, to the viewport sides, and to the HUD rows along the top and bottom. */
const POPUP_GAP = 14, POPUP_SIDE = 8, POPUP_BAR = 72;

type Pin = { el: HTMLButtonElement; marker: PoiMarker; x: number; y: number; frame: number };
type Project = (p: Vec3, out?: [number, number]) => [number, number] | null;
/**
 * The popup's subject: a marker (`key`) or, without one, a picked ground block. `byId`: asked for from the search or a
 * list, so it stays on the marker's anchor and shows even where the marker itself is culled by distance.
 */
type Open = { key: string | null; marker: MapMarker | null; point: Vec3; byId: boolean };
/** What the popups of one built-in client layer offer on top: a button to fly there and that layer's own wording. */
export interface PopupActions { layer: string; go(marker: MapMarker, point: Vec3): void }
type Toggle = { row: HTMLLabelElement; name: HTMLSpanElement; input: HTMLInputElement };

const sameListed = (a: readonly Marker[], b: readonly Marker[]) => a.length === b.length && a.every((m, i) => {
  const n = b[i]!;
  return m.id === n.id && m.label === n.label && m.x === n.x && m.y === n.y && m.z === n.z;
});

/** Top-left corner of a w×h popup for the point (x, y): above it, else below, always inside the viewport. */
export function popupCorner(x: number, y: number, w: number, h: number, viewW: number, viewH: number): [number, number] {
  const above = y - h - POPUP_GAP;
  const top = above >= POPUP_BAR ? above : y + POPUP_GAP;
  return [Math.round(Math.max(POPUP_SIDE, Math.min(x - w / 2, viewW - w - POPUP_SIDE))),
    Math.round(Math.max(POPUP_SIDE, Math.min(top, viewH - h - POPUP_BAR)))];
}

export class ExtOverlay {
  /** Container for third-party buttons and panels (`window.yuiAtlas.getOverlayRoot()`). */
  readonly root = node('div', 'ext-overlay');
  private layer = node('div', 'ext-layer');
  private canvas = node('canvas', 'ext-vectors');
  private ctx = this.canvas.getContext('2d');
  private pinLayer = node('div', 'ext-pins');
  /** Above the player and marker labels, so they never cover the popup's buttons, but below third-party UI. */
  private popupLayer = node('div', 'ext-layer');
  private popup = node('div', 'ext-popup glass');
  private popupTitle = node('strong', '');
  private popupDetail = node('p', '');
  /** Axis letters are CSS content, so selecting the values by hand copies just the coordinate. */
  private popupXyz = node('div', 'ext-xyz');
  private axes = ['X', 'Y', 'Z'].map(axis => { const n = node('b', ''); n.dataset.axis = axis; return n; });
  private popupLink = node('a', 'ext-link');
  private popupGo = localized(node('button', 'ext-go'), 'explorerGo');
  private popupCopy = localized(node('button', 'ext-copy'), 'extPopupCopy');
  private popupSize: [number, number] = [0, 0];
  private toggles: HTMLElement;
  private toggleRows = new Map<string, Toggle>();
  private pins = new Map<string, Pin>();
  private pois: { key: string; m: PoiMarker; own: number }[] = [];
  private vectors: VectorMarker[] = [];
  /** Clickable regions: flat outlines, in drawing order. */
  private areas: { key: string; m: ShapeMarker }[] = [];
  /** Every marker of the visible layers by `<layer key>/<marker id>`. */
  private markers = new Map<string, MapMarker>();
  private listedPlaces: Marker[] = [];
  private open: Open | null = null;
  /** A ground pick still loading the exact blocks. */
  private pending: AbortController | null = null;
  private version = -1;
  private popupDirty = false;
  private readonly eye: Vec3 = [0, 0, 0];
  private painted = false;
  private readonly events = new AbortController();
  private readonly point: Vec3 = [0, 0, 0];
  private readonly visible: VectorMarker[] = [];
  private pinFrame = 0;
  private readonly pixel: [number, number] = [0, 0];

  constructor(private readonly store: LayerStore, private readonly listedChanged: () => void,
    private readonly toast: (text: string) => void = () => {}, private readonly actions?: PopupActions) {
    const map = document.getElementById('map')!;
    this.root.id = 'ext-overlay';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.popup.setAttribute('role', 'dialog');
    this.popup.hidden = true;
    const close = node('button', 'close');
    close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', t('close')); close.dataset.i18nAria = 'close';
    const refocus = () => map.focus({ preventScroll: true });
    close.onclick = () => { this.close(); refocus(); };
    const foot = node('div', 'ext-foot'), copy = this.popupCopy, go = this.popupGo;
    copy.type = 'button';
    copy.onclick = () => { refocus(); void this.copy(); };
    go.type = 'button';
    go.onclick = () => { const { open } = this; refocus(); if (open?.marker) this.actions?.go(open.marker, open.point); };
    localized(this.popupLink, 'extPopupLink');
    this.popupLink.target = '_blank'; this.popupLink.rel = 'noopener noreferrer';
    this.popupXyz.append(this.axes[0]!, ' ', this.axes[1]!, ' ', this.axes[2]!);
    foot.append(go, copy, this.popupLink);
    this.popup.append(this.popupTitle, this.popupDetail, this.popupXyz, foot, close);
    this.popupLayer.append(this.popup);
    this.layer.append(this.canvas, this.pinLayer);
    map.after(this.layer);
    (document.getElementById('pins') ?? this.layer).after(this.popupLayer, this.root);
    this.toggles = document.getElementById('ext-layers')!;
    const { signal } = this.events;
    map.addEventListener('pointerdown', () => this.close(), { signal });
    map.addEventListener('dblclick', () => this.close(), { signal });
    onLocale(() => { if (this.open) this.measure(); }, signal);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') this.close(); }, { signal });
  }

  /** Release map-owned content only. The extension mount belongs to the page, not the GL session. */
  dispose(): void {
    this.events.abort();
    this.close();
    this.layer.remove(); this.popupLayer.remove();
    this.toggles.replaceChildren();
    this.canvas.width = this.canvas.height = 0;
    this.pins.clear();
    this.toggleRows.clear();
  }

  /** Listed markers of visible layers, in the shape of the 查找 · 地标 index (not pinned there). */
  listed(): Marker[] { return this.listedPlaces; }

  get needsUpdate(): boolean { return this.store.version !== this.version || this.popupDirty; }

  update(camera: Camera, clip: Clip, project: Project, w: number, h: number): void {
    if (this.store.version !== this.version) this.rebuild();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.popupDirty = false;
    const eye = camera.eye(this.eye);
    const view = this.pois.length || this.vectors.length ? clipView(clip, w, h, eye) : null;
    this.paint(eye, clip, w, h, dpr, view);
    this.place(eye, view, project, w, h);
  }

  private rebuild(): void {
    this.version = this.store.version;
    const layers = this.store.layers();
    const pois: { key: string; m: PoiMarker; own: number }[] = [], vectors: VectorMarker[] = [], listed: Marker[] = [];
    const areas: { key: string; m: ShapeMarker }[] = [];
    const live = new Map<string, MapMarker>();
    for (const l of layers) {
      if (!l.visible) continue;
      for (const m of l.set.markers) {
        const key = `${l.key}/${m.id}`;
        live.set(key, m);
        if (m.type === 'poi') pois.push({ key, m, own: Number(this.own(key)) }); else vectors.push(m);
        if (m.type === 'shape' && m.maxY === null) areas.push({ key, m });
        if (m.listed) { const [x, y, z] = anchorOf(m); listed.push({ id: `ext:${key}`, label: m.label, x, y, z }); }
      }
    }
    this.pois = pois; this.vectors = vectors; this.areas = areas; this.markers = live;
    const changed = !sameListed(this.listedPlaces, listed);
    // The same array while nothing changed: the place index is rebuilt per array (see PlaceIndex).
    if (changed) this.listedPlaces = listed;
    for (const [key, pin] of this.pins) if (live.get(key) !== pin.marker) { pin.el.remove(); this.pins.delete(key); }
    if (this.open?.key) {
      const { key, marker, point, byId } = this.open, m = live.get(key);
      const clicked = !byId && m?.type === 'shape';
      if (!m || (clicked && !shapeContains(m, point[0], point[2]))) this.close();
      else if (m !== marker) this.show(key, m, clicked ? [point[0], m.minY, point[2]] : anchorOf(m), byId);
    }
    this.renderToggles();
    if (changed) this.listedChanged();
  }

  private renderToggles(): void {
    const list = this.store.layers().filter(l => l.set.toggleable);
    const keys = new Set(list.map(l => l.key));
    for (const [key, t] of this.toggleRows) if (!keys.has(key)) { t.row.remove(); this.toggleRows.delete(key); }
    list.forEach((l, i) => {
      let t = this.toggleRows.get(l.key);
      if (!t) {
        const row = node('label', 'switch'), name = node('span', ''), input = node('input', '');
        input.type = 'checkbox'; input.setAttribute('role', 'switch');
        const key = l.key;
        input.onchange = () => this.store.setVisible(key, input.checked);
        row.append(name, input);
        t = { row, name, input };
        this.toggleRows.set(l.key, t);
      }
      if (t.name.textContent !== l.set.label) t.name.textContent = l.set.label;
      t.input.checked = l.visible;
      if (this.toggles.children[i] !== t.row) this.toggles.insertBefore(t.row, this.toggles.children[i] ?? null);
    });
    this.toggles.hidden = !list.length;
  }

  private paint(eye: Vec3, clip: Clip, w: number, h: number, dpr: number, view: ClipView | null): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const visible = this.visible;
    let n = 0;
    for (const m of this.vectors) if (inRange(m, eye)) visible[n++] = m;
    visible.length = n;
    const pw = Math.max(1, Math.round(w * dpr)), ph = Math.max(1, Math.round(h * dpr));
    if (!visible.length) {
      if (this.painted) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, this.canvas.width, this.canvas.height); this.painted = false; }
      return;
    }
    if (this.canvas.width !== pw) this.canvas.width = pw;
    if (this.canvas.height !== ph) this.canvas.height = ph;
    drawVectors(ctx, visible, clip, w, h, dpr, eye, view);
    this.painted = true;
  }

  private place(eye: Vec3, view: ClipView | null, project: Project, w: number, h: number): void {
    if (!this.pois.length && !this.pins.size && !this.open) return;
    const frame = ++this.pinFrame;
    const shown: [number, number] = [0, 0];
    // Thousands of POIs: range and view are checked inline (no array, no call into the renderer) and only the few
    // that may be on screen get the exact projection.
    const ex = eye[0], ey = eye[1], ez = eye[2];
    for (const { key, m, own } of this.pois) {
      if (shown[own]! >= MAX_PINS) continue;
      if (!poiInRange(m, ex, ey, ez) || (view && !mayShow(view, m.x, m.y, m.z))) continue;
      this.point[0] = m.x; this.point[1] = m.y; this.point[2] = m.z;
      const pos = project(this.point, this.pixel);
      if (!pos || pos[0] < -64 || pos[1] < -64 || pos[0] > w + 64 || pos[1] > h + 64) continue;
      const pin = this.pins.get(key) ?? this.pin(key, m);
      const ax = m.iconUrl ? m.iconAnchorX : DOT_ANCHOR, ay = m.iconUrl ? m.iconAnchorY : DOT_ANCHOR;
      const x = Math.round(pos[0] - ax), y = Math.round(pos[1] - ay);
      if (pin.x !== x || pin.y !== y) {
        pin.el.style.transform = `translate(${x}px,${y}px)`;
        pin.x = x; pin.y = y;
      }
      pin.frame = frame;
      shown[own]!++;
    }
    // Off-screen pins are dropped, so the DOM never holds more than MAX_PINS of either kind.
    for (const [key, pin] of this.pins) if (pin.frame !== frame) { pin.el.remove(); this.pins.delete(key); }
    if (this.open) {
      // The popup follows its point: hidden while that is off screen or its marker is culled by distance.
      const { marker, point, byId } = this.open;
      const pos = marker && !byId && !inRange(marker, eye) ? null : project(point, this.pixel);
      this.popup.hidden = !pos;
      if (pos) {
        const [x, y] = popupCorner(pos[0], pos[1], ...this.popupSize, w, h);
        this.popup.style.transform = `translate(${x}px,${y}px)`;
      }
    }
  }

  private pin(key: string, m: PoiMarker): Pin {
    const el = node('button', 'ext-poi');
    el.type = 'button'; el.tabIndex = -1; el.title = m.label; el.setAttribute('aria-label', m.label);
    if (m.iconUrl) {
      const img = node('img', '');
      img.alt = ''; img.draggable = false; img.decoding = 'async'; img.referrerPolicy = 'no-referrer'; img.src = m.iconUrl;
      el.append(img);
    } else el.append(node('i', 'ext-dot'));
    el.onclick = e => { e.stopPropagation(); this.show(key, m, anchorOf(m)); };
    this.pinLayer.append(el);
    const pin = { el, marker: m, x: NaN, y: NaN, frame: 0 };
    this.pins.set(key, pin);
    return pin;
  }

  /** Opens the topmost region under a click. Its height is only where the outline is drawn, so Y stays unknown. */
  area(ray: Ray | null): void {
    if (!ray || !ray.d[1]) return;
    for (let i = this.areas.length - 1; i >= 0; i--) {
      const { key, m } = this.areas[i]!;
      const t = (m.minY - ray.o[1]) / ray.d[1];
      if (!(t >= ray.near)) continue;
      const x = ray.o[0] + ray.d[0] * t, z = ray.o[2] + ray.d[2] * t;
      if (shapeContains(m, x, z) && inRange(m, this.eye)) { this.show(key, m, [x, m.minY, z]); return; }
    }
  }

  /** Opens the popup of a marker by `<layer key>/<marker id>` (the listed id without `ext:`); false when it is gone. */
  openById(key: string): boolean {
    if (this.store.version !== this.version) this.rebuild();
    const m = this.markers.get(key);
    if (!m) return false;
    this.show(key, m, anchorOf(m), true);
    return true;
  }

  /** Opens the block `find` resolves, unless the map was pressed, closed or switched before that. */
  async ground(find: (signal: AbortSignal) => Promise<Vec3 | null>): Promise<void> {
    this.close();
    const { signal } = this.pending = new AbortController();
    let point: Vec3 | null = null;
    try { point = await find(signal); }
    catch (err) { if (!signal.aborted) console.warn('YuiAtlas', err); }
    if (signal.aborted) return;
    if (point) this.show(null, null, point); else this.toast(t('pickNoGround'));
  }

  private show(key: string | null, marker: MapMarker | null, point: Vec3, byId = false): void {
    this.close();
    this.open = { key, marker, point, byId };
    this.popupTitle.textContent = marker?.label ?? '';
    this.popupTitle.hidden = !marker;
    this.popupDetail.textContent = marker?.detail ?? '';
    this.popupDetail.hidden = !marker?.detail;
    this.popup.setAttribute('aria-label', marker?.label ?? t('kindCoord'));
    if (marker) delete this.popup.dataset.i18nAria; else this.popup.dataset.i18nAria = 'kindCoord';
    const own = this.own(key);
    this.popupGo.hidden = !own;
    localized(this.popupCopy, own ? 'explorerCopy' : 'extPopupCopy');
    const link = marker && !own && (marker.link ?? safeLink(marker.detail?.match(/https?:\/\/[^\s<>"'，。；）]+/i)?.[0]));
    this.popupLink.hidden = !link;
    if (link) this.popupLink.href = link;
    const flat = marker?.type === 'shape' && marker.maxY === null;
    this.axes.forEach((n, i) => { n.textContent = i === 1 && flat ? '~' : String(Math.floor(point[i]!)); });
    this.popup.hidden = false;
    this.measure();
  }

  private own(key: string | null): boolean { return !!this.actions && !!key?.startsWith(`client:${this.actions.layer}/`); }

  /** Once per opening or language switch; following the camera only writes the transform. */
  private measure(): void {
    const { hidden } = this.popup; // off screen it has no size
    this.popup.hidden = false;
    this.popupSize = [this.popup.offsetWidth, this.popup.offsetHeight];
    this.popup.hidden = hidden;
    this.popupDirty = true;
  }

  private async copy(): Promise<void> {
    const open = this.open, text = this.axes.map(n => n.textContent).join(' '), own = this.own(open?.key ?? null);
    try { await copyText(text); this.toast(own ? t('explorerCopied', { coords: text }) : `${t('copiedCoords')} ${text}`); }
    catch {
      this.toast(own ? t('explorerCopyFailed', { coords: text }) : t('copyFailedManual'));
      if (this.open === open) getSelection()?.selectAllChildren(this.popupXyz);
    }
  }

  close(): void {
    this.pending?.abort(); this.pending = null;
    this.open = null; this.popup.hidden = true;
  }
}

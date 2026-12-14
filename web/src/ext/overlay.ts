/**
 * DOM side of extension layers: a DPR-synced vector canvas and POI pins stacked right above the map
 * canvas, a plain-text popup, the 图层 toggles in the side panel and a safe root for third-party UI.
 * Work happens only when the camera pose, viewport or layer data changed since the last frame.
 */
import type { Marker } from '../net/api';
import type { Camera } from '../render/camera';
import type { Vec3 } from '../render/math';
import type { LayerStore } from './layers';
import { anchorOf, inRange, poiInRange, type PoiMarker, type VectorMarker } from './markerSets';
import { drawVectors, mayShow } from './vectorLayer';
import { clipView, type Clip, type ClipView } from './vectorProjection';

/** At most this many POI elements are placed per frame (distance culling normally keeps far fewer). */
const MAX_PINS = 400;
const DOT_ANCHOR = 7;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag); n.className = className; return n;
}

type Pin = { el: HTMLButtonElement; marker: PoiMarker; x: number; y: number; frame: number };
type Project = (p: Vec3, out?: [number, number]) => [number, number] | null;
type Toggle = { row: HTMLLabelElement; name: HTMLSpanElement; input: HTMLInputElement };

export class ExtOverlay {
  /** Container for third-party buttons and panels (`window.yuiAtlas.getOverlayRoot()`). */
  readonly root = node('div', 'ext-overlay');
  private layer = node('div', 'ext-layer');
  private canvas = node('canvas', 'ext-vectors');
  private ctx = this.canvas.getContext('2d');
  private pinLayer = node('div', 'ext-pins');
  private popup = node('div', 'ext-popup glass');
  private popupTitle = node('strong', '');
  private popupDetail = node('p', '');
  private toggles: HTMLElement;
  private toggleRows = new Map<string, Toggle>();
  private pins = new Map<string, Pin>();
  private pois: { key: string; m: PoiMarker }[] = [];
  private vectors: VectorMarker[] = [];
  private listedPlaces: Marker[] = [];
  private openKey: string | null = null;
  private openMarker: PoiMarker | null = null;
  private openPoint: Vec3 | null = null;
  private version = -1;
  private popupDirty = false;
  private readonly eye: Vec3 = [0, 0, 0];
  private painted = false;
  private readonly events = new AbortController();
  private readonly point: Vec3 = [0, 0, 0];
  private readonly visible: VectorMarker[] = [];
  private pinFrame = 0;
  private readonly pixel: [number, number] = [0, 0];

  constructor(private readonly store: LayerStore, private readonly listedChanged: () => void) {
    const map = document.getElementById('map')!;
    this.root.id = 'ext-overlay';
    this.canvas.setAttribute('aria-hidden', 'true');
    this.popup.setAttribute('role', 'dialog');
    this.popup.hidden = true;
    const close = node('button', 'close');
    close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', '关闭');
    close.onclick = () => this.close();
    this.popup.append(this.popupTitle, this.popupDetail, close);
    this.pinLayer.append(this.popup);
    this.layer.append(this.canvas, this.pinLayer);
    map.after(this.layer);
    (document.getElementById('pins') ?? this.layer).after(this.root);
    this.toggles = document.getElementById('ext-layers')!;
    const { signal } = this.events;
    map.addEventListener('pointerdown', () => this.close(), { signal });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') this.close(); }, { signal });
  }

  /** Release map-owned content only. The extension mount belongs to the page, not the GL session. */
  dispose(): void {
    this.events.abort();
    this.layer.remove();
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
    const pois: { key: string; m: PoiMarker }[] = [], vectors: VectorMarker[] = [], listed: Marker[] = [];
    for (const l of layers) {
      if (!l.visible) continue;
      for (const m of l.set.markers) {
        const key = `${l.key}/${m.id}`;
        if (m.type === 'poi') pois.push({ key, m }); else vectors.push(m);
        if (m.listed) { const [x, y, z] = anchorOf(m); listed.push({ id: `ext:${key}`, label: m.label, x, y, z }); }
      }
    }
    this.pois = pois; this.vectors = vectors; this.listedPlaces = listed;
    const live = new Map(pois.map(p => [p.key, p.m]));
    for (const [key, pin] of this.pins) if (live.get(key) !== pin.marker) { pin.el.remove(); this.pins.delete(key); }
    if (this.openKey) {
      const m = live.get(this.openKey);
      if (!m) this.close(); else if (m !== this.openMarker) this.open(this.openKey, m);
    }
    this.renderToggles();
    this.listedChanged();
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
    if (!this.pois.length && !this.pins.size && !this.openPoint) return;
    const frame = ++this.pinFrame;
    let shown = 0;
    // Thousands of POIs: range and view are checked inline (no array, no call into the renderer) and only the few
    // that may be on screen get the exact projection.
    const ex = eye[0], ey = eye[1], ez = eye[2];
    for (const { key, m } of this.pois) {
      if (shown >= MAX_PINS) break;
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
      shown++;
    }
    // Off-screen pins are dropped, so the DOM never holds more than MAX_PINS of them.
    for (const [key, pin] of this.pins) if (pin.frame !== frame) { pin.el.remove(); this.pins.delete(key); }
    if (this.openPoint) {
      // The popup follows its pin: hidden while the POI is culled by distance or off screen.
      const pos = this.openKey && this.pins.has(this.openKey) ? project(this.openPoint, this.pixel) : null;
      this.popup.hidden = !pos;
      if (pos) this.popup.style.transform = `translate(${Math.round(pos[0])}px,${Math.round(pos[1])}px) translate(-50%,calc(-100% - 14px))`;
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
    el.onclick = e => { e.stopPropagation(); this.open(key, m); };
    this.pinLayer.insertBefore(el, this.popup);
    const pin = { el, marker: m, x: NaN, y: NaN, frame: 0 };
    this.pins.set(key, pin);
    return pin;
  }

  private open(key: string, m: PoiMarker): void {
    this.openMarker = m;
    this.popupTitle.textContent = m.label;
    this.popupDetail.textContent = m.detail ?? '';
    this.popupDetail.hidden = !m.detail;
    this.openKey = key; this.openPoint = anchorOf(m); this.popupDirty = true;
    this.popup.hidden = false;
  }

  private close(): void {
    if (!this.openKey) return;
    this.openKey = null; this.openMarker = null; this.openPoint = null; this.popup.hidden = true;
  }
}

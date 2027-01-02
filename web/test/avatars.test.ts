import { afterEach, expect, it, vi } from 'vitest';
import { PlaceIndex } from '../src/ui/placeIndex';
import { avatarSrc, nearestPins, Places } from '../src/ui/places';

const uuid = '853c80ef-3c37-49fd-aa49-938b674adae6';
const compact = uuid.replaceAll('-', '');
const player = { uuid, name: 'Steve', world: 'world', x: 1, y: 64, z: 2, yaw: 0, pitch: 0 };
const template = 'https://example.org/{uuid}/64';

// Only the DOM operations used by the one-player list and pin. Track even identical src writes.
class ElementStub {
  children: ElementStub[] = [];
  parent?: ElementStub;
  className = '';
  style = {};
  dataset = {};
  checked = true;
  hidden = false;
  requests: string[] = [];
  onload?: () => void;
  onerror?: () => void;
  constructor(readonly tag: string) {}
  set src(value: string) { this.requests.push(value); }
  private text = '';
  set textContent(value: string) { this.text = value; this.children = []; }
  get textContent(): string { return this.text + this.children.map(c => c.textContent).join(''); }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1); }
  addEventListener() {}
  removeAttribute = vi.fn();
  append(...nodes: ElementStub[]) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  insertBefore(node: ElementStub) { this.append(node); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); }
  querySelector(selector: string): ElementStub | undefined {
    for (const child of this.children) {
      if (child.tag === selector || '.' + child.className === selector) return child;
      const match = child.querySelector(selector);
      if (match) return match;
    }
  }
}

function mount(url = '') {
  const nodes = new Map<string, ElementStub>();
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, new ElementStub('div'));
    return nodes.get(id)!;
  };
  vi.stubGlobal('document', { getElementById: get, createElement: (tag: string) => new ElementStub(tag) });
  vi.stubGlobal('window', { innerWidth: 800, innerHeight: 600 });
  const places = new Places(vi.fn());
  places.avatarUrl = url;
  const update = (players: typeof player[], cameraYaw = 0) => {
    places.live(players, [], 'world');
    places.project([0, 0, 0], () => [20, 30], cameraYaw);
  };
  update([player]);
  return { list: get('places-list'), pins: get('pins'), update };
}

afterEach(() => vi.unstubAllGlobals());

it('expands repeated UUID placeholders and encodes names as URL components', () => {
  expect(avatarSrc('https://host/{uuid}/{uuid-dashed}/{uuid}?n={name}', uuid, 'a /&猫'))
    .toBe('https://host/' + compact + '/' + uuid + '/' + compact + '?n=a%20%2F%26%E7%8C%AB');
  expect(avatarSrc('{uuid-dashed}', compact, 'Steve')).toBe(uuid);
  // Malformed UTF-16 must not throw: this runs inside the render loop.
  expect(avatarSrc('https://host/{name}', compact, 'a\ud800b')).toBe('https://host/a%EF%BF%BDb');
});

it('preserves stable nearest-first selection on a crowded marker layer without mutating the search index', () => {
  const index = new PlaceIndex();
  index.update([], Array.from({ length: 10_000 }, (_, i) => ({
    id: String(i), label: 'p', x: i % 89, y: 64, z: i % 113,
  })), 'world');
  const distance = (p: typeof index.pinnedMarkers[number]) => (p.point[0] - 29) ** 2 + (p.point[2] - 17) ** 2;
  const expected = index.pinnedMarkers.slice().sort((a, b) => distance(a) - distance(b)).slice(0, 120);
  expect(nearestPins(index.pinnedMarkers, [29, 64, 17])).toEqual(expected);
  expect(index.pinnedMarkers[0]?.key).toBe('marker:0');
});

it('keeps initials without a template', () => {
  const { list, pins } = mount();
  for (const root of [list, pins]) {
    expect(root.querySelector('img')).toBeUndefined();
    expect(root.querySelector('.initial')?.textContent).toBe('S');
  }
});

it('reuses both images without writing src on movement or a name change', () => {
  const { list, pins, update } = mount(template);
  const row = list.firstElementChild, face = list.querySelector('img')!, pin = pins.querySelector('img')!;
  face.onload!();
  update([{ ...player, x: 5, name: 'Alex', yaw: 90 }]);
  expect(list.firstElementChild).toBe(row);
  expect(list.querySelector('img')).toBe(face);
  expect(pins.querySelector('img')).toBe(pin);
  for (const image of [face, pin]) {
    expect(image).toMatchObject({ loading: 'lazy', decoding: 'async', alt: '', referrerPolicy: 'no-referrer' });
    expect(image.requests).toEqual(['https://example.org/' + compact + '/64']);
  }
  expect(list.querySelector('.initial')?.hidden).toBe(true);
  expect(pins.querySelector('.dir')?.style).toEqual({ transform: 'rotate(270deg)' });
  update([player], Math.PI / 2);
  expect(pins.querySelector('.dir')?.style).toEqual({ transform: 'rotate(90deg)' });
});

it('falls back in both views and skips a failed UUID even after rejoining', () => {
  const { list, pins, update } = mount(template);
  const face = list.querySelector('img')!, pin = pins.querySelector('img')!;
  face.onload!();
  pin.onerror!();
  for (const img of [face, pin]) expect(img.removeAttribute).toHaveBeenCalledWith('src');
  update([{ ...player, name: 'Alex' }]);
  for (const root of [list, pins]) {
    expect(root.querySelector('img')).toBeUndefined();
    expect(root.querySelector('.initial')).toMatchObject({ hidden: false, textContent: 'A' });
  }
  expect(pins.querySelector('.dir')).toBeDefined();
  update([]); update([player]);
  expect(list.querySelector('img')).toBeUndefined();
  expect(pins.querySelector('img')).toBeUndefined();
  update([{ ...player, uuid: uuid.replace('85', '95') }]);
  expect(list.querySelector('img')?.requests).toEqual(['https://example.org/' + compact.replace('85', '95') + '/64']);
});

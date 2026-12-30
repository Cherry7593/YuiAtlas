/** Manual Node harness, not CI timing assertions. Command and scope: docs/web-perf-notes.md. */
import { serialize } from 'node:v8';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { meshLod0 } from '../src/mesh/lod0';
import { meshMacroLodN } from '../src/mesh/lodn';
import { mapPalette, meshResources } from '../src/mesh/palette';
import { emptyMesh, QUAD_BYTES } from '../src/mesh/vertex';
import { Geometry } from '../src/render/webgl2/geometry';
import { allocateMaterials } from '../src/render/webgl2/materials';
import { compileResources, unitFace, type BakedJson } from '../src/resources/baked';
import { CoordIndex, MacroIndex } from '../src/stream/streamIndex';
import { crc32 } from '../src/vmap/codec';
import { MeshHandler, type WorkerRequest } from '../src/worker/handler';
import { MeshWorkerPool } from '../src/worker/pool';
import { fakeGl } from '../test/fakeGl';
import { PlaceIndex } from '../src/ui/placeIndex';
import { nearestPins } from '../src/ui/places';
import { inRange, type VectorMarker } from '../src/ext/markerSets';
import { TileCache } from '../src/net/tileCache';
import { macroUrl } from '../src/net/vmapProtocol';

// Shared development hosts can preempt the runner for whole frames. Time only this thread.
function cpuMs() {
  const t = process.threadCpuUsage();
  return (t.user + t.system) / 1000;
}

function median(label: string, run: () => void, batch = 1) {
  for (let i = 0; i < 3; i++) run();
  const ms = Array.from({ length: 9 }, () => {
    const start = cpuMs();
    for (let i = 0; i < batch; i++) run();
    return (cpuMs() - start) / batch;
  }).sort((a, b) => a - b);
  console.log(label, ms[4]!.toFixed(3), 'ms');
}

const places = new PlaceIndex();
places.update([], Array.from({ length: 10000 }, (_, i) => ({
  id: String(i), label: 'p', x: i % 89, y: 64, z: i % 113,
})), 'world');
median('10k markers → 120 HUD pins', () => nearestPins(places.pinnedMarkers, [29, 64, 17]), 50);
const areas = Array.from({ length: 10000 }, (_, i) => ({
  type: 'shape', minDistance: 0, maxDistance: Infinity, box: [i, 0, 0, i + 1, 64, 30],
} as VectorMarker));
let matches = 0;
median('10k vectors, default range filter', () => {
  matches = 0;
  for (const m of areas) if (inRange(m, [29, 64, 17])) matches++;
}, 25);
if (matches !== areas.length) throw Error('range mismatch');

const cache = new TileCache({ storage: null });
const tag = '"s1"', payload = { status: 200, tag, bytes: new Uint8Array(8192) };
const urls = Array.from({ length: 512 }, (_, mx) => macroUrl('/w/macro', tag, { lod: 2, mx, mz: -5, span: 8 }));
for (const url of urls) cache.put(url, tag, payload);
const cacheTimes: number[] = [];
for (let i = 0; i < 12; i++) {
  const start = cpuMs();
  for (const url of urls) {
    const bytes = await cache.get(url, tag);
    if (!bytes) throw Error('cache miss');
    cache.put(url, tag, { status: 200, tag, bytes });
  }
  if (i >= 3) cacheTimes.push(cpuMs() - start);
}
console.log('512 L1 hits + re-admission (8 KiB each)', cacheTimes.sort((a, b) => a - b)[4]!.toFixed(3), 'ms');

const shards = Array.from({ length: 64 }, (_, sx) => {
  const coords = new Int32Array(8192);
  for (let i = 0; i < 4096; i++) { coords[2 * i] = sx * 64 + (i >> 6); coords[2 * i + 1] = i % 64; }
  return coords;
});
function indices() {
  const c = new CoordIndex([]), m = new MacroIndex();
  const replace = (i: number) => { c.replaceShard(i, 0, shards[i]!); m.replaceShard(i, 0, shards[i]!); };
  global.gc!();
  const before = process.memoryUsage().heapUsed;
  shards.forEach((_, i) => replace(i));
  global.gc!();
  console.log('64 dense shard indexes (heap only)', process.memoryUsage().heapUsed - before, 'B');
  median('replace 4 dense shards (both indexes)', () => { for (let i = 0; i < 4; i++) replace(i); });
}
indices();

const res = meshResources(compileResources(null));
const pal = mapPalette(res, ['minecraft:stone', 'minecraft:water'], ['minecraft:plains']);
for (const [label, light] of [['sun', 240], ['dark', 0], ['water', 240]] as const) {
  const sections = Array.from({ length: 16 }, (_, i) => ({
    localCx: i % 4, localCz: i >> 2, sectionY: 3, biomes: new Uint32Array(64),
    positions: Uint16Array.from({ length: 256 }, (_, j) => j + 256 * (label === 'water' ? 14 : (j % 16 + (j >> 4)) >> 1)),
    states: new Uint32Array(256).fill(label === 'water' ? 1 : 0), lights: new Uint8Array(256).fill(light),
  }));
  const mesh = () => meshLod0(0, 0, sections, pal, res, { skyDefault: 15 });
  const result = mesh();
  console.log(label, result.stats, 'CRC', crc32(new Uint8Array(result.solid.vertices)), crc32(new Uint8Array(result.translucent.vertices)));
  median('LOD0 ' + label, mesh, 3);
}
const grids = Array.from({ length: 64 }, () => ({ lod: 1, width: 32, biomes: new Uint32Array(1024),
  heights: Int32Array.from({ length: 1024 }, (_, i) => 64 + (i % 32 >> 2)), states: new Uint32Array(1024), lights: new Uint8Array(1024).fill(240) }));
const ocean = grids.map(g => ({ ...g, states: new Uint32Array(1024).fill(1), heights: new Int32Array(1024).fill(62) }));
const rough = grids.map((g, k) => ({ ...g, heights: Int32Array.from({ length: 1024 }, (_, i) => 64 + (Math.imul(k * 1024 + i, 357151019) >>> 27)) }));
const macro = (data: typeof grids) => meshMacroLodN(1, 8, 0, 0, data, pal, res, { skyDefault: 15 });
for (const [label, data] of [['terrace', grids], ['ocean', ocean], ['rough', rough]] as const) {
  const result = macro(data);
  console.log(label, 'macro quads/CRC', result.solid.quads, crc32(new Uint8Array(result.solid.vertices)));
  median('LOD1 ' + label, () => macro(data));
}
const fake = fakeGl(), materials = allocateMaterials(fake.gl, null), geo = new Geometry(fake.gl);
const tile = macro(grids);
median('opaque macro upload (recording GL)', () => { geo.remove(geo.upload(tile, materials)); fake.reset(); }, 10);
const water = emptyMesh(0, 0, 0);
water.translucent = { quads: 8192, vertices: new ArrayBuffer(8192 * QUAD_BYTES) };
geo.upload(water, materials).layers[2]!.sort!([0, 0, 1]);
const args = fake.calls.find(c => c.name === 'bufferSubData')!.args;
console.log('8192 water quads: sorted upload / scratch', (args[2] as Uint16Array | Uint32Array).BYTES_PER_ELEMENT * Number(args[4]), geo.sortScratch.bytes, 'B');

const pack: BakedJson = { format: 'yuiatlas-baked-v1', textures: { t: { w: 16, h: 16, present: true } }, pngs: [], blocks: {}, quads: [] };
for (let i = 0; i < 6000; i++) {
  const model = Array.from({ length: 6 }, (_, d) => {
    const { pos, uv } = unitFace(d);
    return pack.quads.push([...pos, ...uv, 't', d, d, 0, 0, 0, 0, d, 0, 1]) - 1;
  });
  for (let j = 0; j < 5; j++) {
    const state = `minecraft:block_${i}[facing=north,n=${j},waterlogged=false]`;
    pack.blocks[state] = { state, t: 'cube', o: 1, a: [[1, model]] };
  }
}
const json = JSON.stringify(pack);
median('JSON.parse', () => JSON.parse(json));
median('compileResources', () => compileResources(pack));
const resources = compileResources(pack);
// Native structured-clone transport, synchronous sender time separate from receiving and initializing one worker.
const { port1, port2 } = new MessageChannel();
class Endpoint { postMessage(msg: WorkerRequest) { port1.postMessage(msg); } terminate() {} }
Object.assign(globalThis, { Worker: Endpoint });
const pool = new MeshWorkerPool(() => new Endpoint() as unknown as Worker, 4);
let msg: WorkerRequest;
const times: number[] = [];
for (let i = 0; i < 10; i++) {
  const start = cpuMs();
  pool.setResources(resources);
  if (i) times.push(cpuMs() - start);
  for (let j = 0; j < pool.size; j++) msg = receiveMessageOnPort(port2)!.message;
}
console.log('4 init posts', times.sort((a, b) => a - b)[4]!.toFixed(3), 'ms; one V8 message', serialize(msg!).byteLength, 'B');
median('clone + handle one init', () => new MeshHandler().handle(structuredClone(msg)));
pool.dispose(); port1.close(); port2.close();

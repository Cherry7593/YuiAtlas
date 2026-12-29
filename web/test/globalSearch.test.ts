import { describe, expect, it } from 'vitest';
import { formatCoords, parseCoords, searchPlaces } from '../src/ui/globalSearch';
import { topClearance } from '../src/ui/extClearance';
import { PlaceIndex } from '../src/ui/placeIndex';

describe('coordinate input', () => {
  it('reads x z and x y z with spaces or commas, signs and decimals', () => {
    expect(parseCoords('100 -200')).toEqual({ x: 100, y: null, z: -200 });
    expect(parseCoords('  100, 64 ,-200.5 ')).toEqual({ x: 100, y: 64, z: -200.5 });
    expect(parseCoords('+1，.5')).toEqual({ x: 1, y: null, z: 0.5 });
    expect(parseCoords('−12 −3')).toEqual({ x: -12, y: null, z: -3 });
    expect(parseCoords('0,0')).toEqual({ x: 0, y: null, z: 0 });
    expect(formatCoords({ x: 1, y: null, z: 2 })).toBe('1 2');
    expect(formatCoords({ x: 1.5, y: 64, z: -2 })).toBe('1.5 64 -2');
  });
  it('rejects names, other counts, other notations and places outside the world', () => {
    for (const text of ['', '100', '1 2 3 4', '1,,2', 'a b', '1 b', '1e3 2', '0x10 2', 'Infinity 0', 'NaN 1', '--1 2', '1-2', '30000001 0', '0 99999 0'])
      expect(parseCoords(text), text).toBeNull();
  });
});

describe('place search', () => {
  const index = new PlaceIndex();
  const marker = (id: string, label: string) => ({ id, label, x: 1, y: 2, z: 3 });
  index.update([{ uuid: 'u1', name: 'Spawnling', world: 'w', x: 0, y: 64, z: 0, yaw: 0, pitch: 0 }],
    [marker('a', 'Old Spawn'), marker('b', 'Spawn')], 'w', [marker('ext:server:roads/s', 'Spawn Station')]);
  const all = { player: true, marker: true };
  const names = (q: string, kinds = all, limit?: number) => searchPlaces(index, q, kinds, limit).map(p => p.name);

  it('lists players first, then prefix matches among markers, extension markers included', () => {
    expect(names(' SPAWN ')).toEqual(['Spawnling', 'Spawn', 'Spawn Station', 'Old Spawn']);
    expect(names('spawn', all, 2)).toEqual(['Spawnling', 'Spawn']);
    expect(searchPlaces(index, 'station', all)[0]!.key).toBe('marker:ext:server:roads/s');
  });
  it('honours the player and marker switches', () => {
    expect(names('spawn', { player: false, marker: true })).not.toContain('Spawnling');
    expect(names('spawn', { player: true, marker: false })).toEqual(['Spawnling']);
    expect(names('spawn', { player: false, marker: false })).toEqual([]);
    expect(names('   ')).toEqual([]);
  });
});

describe('room for extension bars', () => {
  const row = { left: 16, top: 16, height: 48, viewport: 1280 };
  const box = (left: number, top: number, width: number, height: number) => ({ left, top, right: left + width, bottom: top + height });
  it('caps the top-left group before a bar in the top row', () => {
    expect(topClearance([box(302, 16, 384, 48)], row)).toEqual({ corner: 274, below: 0 });
  });
  it('moves the panel below a wide bar under the top row', () => {
    expect(topClearance([box(8, 72, 700, 48)], { ...row, viewport: 720 })).toEqual({ corner: null, below: 56 });
  });
  it('ignores opened panels, hidden, bottom and small second-row elements', () => {
    expect(topClearance([box(0, 0, 1280, 800), box(400, 16, 0, 0), box(1100, 700, 110, 44), box(20, 72, 44, 44)], row)).toEqual({ corner: null, below: 0 });
    expect(topClearance([], row)).toEqual({ corner: null, below: 0 });
  });
});

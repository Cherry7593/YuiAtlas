import { describe, expect, it } from 'vitest';
import { buildDeepLink, pageBase, parseDeepLink } from '../src/ui/deeplink';

describe('map deep links', () => {
  it('round-trips a UTF-8 form-encoded world and floors coordinates toward negative infinity', () => {
    const loc = new URL('https://map.example/atlas/?token=old#ignored');
    const link = buildDeepLink(pageBase(loc), '月 +/&=%', -12.1, 64.99, 0);
    expect(link).toBe('https://map.example/atlas/?world=%E6%9C%88+%2B%2F%26%3D%25&x=-13&y=64&z=0');
    const parsed = new URL(link);
    expect(parseDeepLink(parsed.search, parsed.hash)).toEqual({ world: '月 +/&=%', x: -13, y: 64, z: 0 });
  });

  it('treats blank and non-finite values as absent, not zero, and ignores other keys', () => {
    expect(parseDeepLink('?world=&x=+%20&y=Infinity&z=NaN&token=secret')).toEqual({ world: null, x: null, y: null, z: null });
    expect(parseDeepLink('x=0&y=-0.2&z=4.9')).toEqual({ world: null, x: 0, y: -1, z: 4 });
  });

  it('accepts the outermost VMAP blocks and rejects coordinates beyond the directory domain', () => {
    const h = (2 ** 31) * 64, v = (2 ** 15) * 16;
    expect(parseDeepLink(`?x=${-h}&z=${h - 1}&y=${-v}`)).toMatchObject({ x: -h, z: h - 1, y: -v });
    expect(parseDeepLink(`?x=${h}&z=${-h - 1}&y=${v}`)).toMatchObject({ x: null, y: null, z: null });
  });

  it('accepts a legacy hash without mixing its keys into an explicit query location', () => {
    const hash = '#world=legacy+world&x=-2.2&y=8&z=3';
    expect(parseDeepLink('', hash)).toEqual({ world: 'legacy world', x: -3, y: 8, z: 3 });
    expect(parseDeepLink('?world=current&x=0', hash)).toEqual({ world: 'current', x: 0, y: null, z: null });
    expect(parseDeepLink('?x=0', hash)).toEqual({ world: null, x: 0, y: null, z: null });
  });
});

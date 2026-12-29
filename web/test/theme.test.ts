import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FEATURES, Preference, resolveFeatures } from '../src/ui/settings';
import { accentVars, applyAccent, applyLogo, applyTheme, contrast, PALETTE, parseTheme, resolveTheme, safeAccent, safeLogoUrl } from '../src/ui/theme';

afterEach(() => vi.unstubAllGlobals());

describe('theme', () => {
  it('ranks ?theme=, saved choice, server default and system preference', () => {
    const pick = (search: string, saved: string | null, server: unknown, dark = false) =>
      resolveTheme(new Preference('theme', 'k', parseTheme, search, { getItem: () => saved, setItem() {} }).explicit, server, dark);
    expect(pick('?theme=dark', 'light', 'light')).toBe('dark');
    expect(pick('?theme=light&x=1', 'dark', 'dark', true)).toBe('light');
    expect(pick('?theme=blue', 'dark', 'light')).toBe('dark');
    expect(pick('', null, 'dark')).toBe('dark');
    expect(pick('', null, 'system', true)).toBe('dark');
    expect(pick('', null, 'system', false)).toBe('light');
    // Only `system` listens to the device.
    for (const server of ['light', undefined, 'DARK', 7]) expect(pick('', null, server, true)).toBe('light');
  });

  it('writes attribute, class and browser meta tags together', () => {
    const metas = new Map<string, string>(), classes = new Map<string, boolean>();
    const dataset: Record<string, string> = {};
    const doc = {
      documentElement: { dataset, classList: { toggle: (c: string, on: boolean) => classes.set(c, on) } },
      querySelector: (sel: string) => ({ setAttribute: (_: string, v: string) => metas.set(sel, v) }),
    } as unknown as Document;
    for (const theme of ['dark', 'light'] as const) {
      applyTheme(doc, theme);
      expect(dataset.theme).toBe(theme);
      expect(classes.get('dark')).toBe(theme === 'dark');
      expect(metas.get('meta[name="theme-color"]')).toBe(PALETTE[theme].chrome);
      expect(metas.get('meta[name="color-scheme"]')).toBe(theme);
    }
  });
});

describe('accent colour', () => {
  it('accepts #RRGGBB only', () => {
    expect(safeAccent('#1A2b3C')).toBe('#1a2b3c');
    for (const bad of ['', '#fff', '#12345g', 'red', '#1234567', '#123456;}', 'url(x)', null, 3]) expect(safeAccent(bad), String(bad)).toBeNull();
  });

  it('derives readable text colours for any accent in both themes', () => {
    for (const accent of ['#ffe600', '#000000', '#ffffff', '#1030a0', '#808080', '#ff0000', '#00ff88']) {
      for (const theme of ['light', 'dark'] as const) {
        const v = accentVars(accent, theme);
        expect(v['--accent']).toBe(accent);
        expect(contrast(v['--accent-ink'], PALETTE[theme].surface), `${accent} ink ${theme}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(v['--accent-on-block'], PALETTE[theme].block), `${accent} block ${theme}`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(v['--on-accent'], accent), `on ${accent}`).toBeGreaterThanOrEqual(4.2);
      }
    }
    expect(accentVars('#1030a0', 'light')).toMatchObject({ '--accent-soft': 'rgb(16 48 160 / 0.16)', '--accent-ring': 'rgb(16 48 160 / 0.55)', '--accent-ink': '#1030a0' });
  });

  it('restores the theme colours when the value is empty or invalid', () => {
    const vars = new Map<string, string>();
    const style = { setProperty: (k: string, v: string) => { vars.set(k, v); }, removeProperty: (k: string) => { vars.delete(k); return ''; } };
    applyAccent(style, '#336699', 'dark');
    expect(vars.size).toBe(6);
    applyAccent(style, 'javascript:1', 'dark');
    expect(vars.size).toBe(0);
  });
});

describe('logo', () => {
  const BASE = 'https://map.example/atlas/';
  it('accepts http(s) and same-origin paths only', () => {
    expect(safeLogoUrl('https://cdn.example/a.png?v=1', BASE)).toBe('https://cdn.example/a.png?v=1');
    expect(safeLogoUrl('./logo.svg', BASE)).toBe('https://map.example/atlas/logo.svg');
    expect(safeLogoUrl('/logo.svg', BASE)).toBe('https://map.example/logo.svg');
    for (const bad of ['', '//evil.example/a.png', '/\\evil.example/a.png', 'javascript:alert(1)', 'data:image/svg+xml,<svg/>', 'logo.png', '../x.png', 'https://',
      'https:evil', '/a b.png', 'java\nscript:1', 'blob:https://x/1', null, 5]) expect(safeLogoUrl(bad, BASE), String(bad)).toBeNull();
  });

  it('swaps the cube only after the image loaded and asks for a broken one just once', () => {
    type Img = { src: string; onload(): void; onerror(): void; parentElement: unknown; getAttribute(): string; remove(): void };
    const made: Img[] = [];
    const mark = { dataset: {} as Record<string, string>, img: null as Img | null, querySelector: () => mark.img, append(i: Img) { mark.img = i; i.parentElement = mark; } };
    const doc = {
      querySelectorAll: () => [mark],
      createElement: () => { const i = { src: '', getAttribute: () => i.src, remove() { mark.img = null; } } as Img; made.push(i); return i; },
    } as unknown as Document;
    applyLogo(doc, 'https://cdn.example/a.png');
    expect(mark.dataset.logo).toBeUndefined();
    made[0]!.onload();
    expect(mark.dataset.logo).toBe('custom');
    applyLogo(doc, 'https://cdn.example/b.png');
    made[1]!.onerror();
    expect(mark.dataset.logo).toBeUndefined();
    applyLogo(doc, 'https://cdn.example/b.png');
    expect(made).toHaveLength(2);
    applyLogo(doc, null);
    expect(mark.img).toBeNull();
  });
});

describe('module switches', () => {
  it('fills in defaults for older servers and ignores malformed values', () => {
    expect(resolveFeatures({})).toEqual(DEFAULT_FEATURES);
    expect(resolveFeatures({ features: { players: false, altitude: true, stats: 'no' as never } })).toEqual({ ...DEFAULT_FEATURES, players: false, altitude: true });
  });
  it('monitors only when healthEnabled is exactly true', () => {
    expect(resolveFeatures({ features: { healthMonitor: true } }).healthMonitor).toBe(false);
    expect(resolveFeatures({ healthEnabled: true }).healthMonitor).toBe(true);
  });
});

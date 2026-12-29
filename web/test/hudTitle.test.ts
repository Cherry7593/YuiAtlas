import { describe, expect, it } from 'vitest';
import { applyTitle, DEFAULT_TITLE, resolveTitle, type TitleTarget } from '../src/ui/hud';
import { setLocale } from '../src/ui/i18n';

function fakeDoc() {
  const brand = { textContent: DEFAULT_TITLE as string | null };
  const splash = { textContent: DEFAULT_TITLE as string | null };
  const attrs = new Map<string, string>([['aria-label', DEFAULT_TITLE]]);
  const main = { textContent: null, setAttribute(name: string, value: string) { attrs.set(name, value); } };
  const nodes: Record<string, unknown> = { '.brand h1': brand, '.splash-title': splash, main };
  const doc: TitleTarget = {
    title: DEFAULT_TITLE,
    querySelector: sel => (nodes[sel] as ReturnType<TitleTarget['querySelector']>) ?? null,
  };
  return { doc, brand, splash, attrs };
}

describe('web.title', () => {
  it('defaults to the open-source title when blank or missing', () => {
    expect(DEFAULT_TITLE).toBe('YuiAtlas 3D 地图');
    for (const v of ['', '   ', '\n\t', null, undefined]) expect(resolveTitle(v)).toBe(DEFAULT_TITLE);
  });

  it('trims and collapses whitespace', () => {
    expect(resolveTitle('  Example 3D Map ')).toBe('Example 3D Map');
    expect(resolveTitle('Example\n3D  Map')).toBe('Example 3D Map');
  });

  it('updates tab title, brand heading, splash title and main aria-label', () => {
    const { doc, brand, splash, attrs } = fakeDoc();
    expect(applyTitle(doc, ' Example 3D Map ')).toBe('Example 3D Map');
    expect(doc.title).toBe('Example 3D Map');
    expect(brand.textContent).toBe('Example 3D Map');
    expect(splash.textContent).toBe('Example 3D Map');
    expect(attrs.get('aria-label')).toBe('Example 3D Map');
  });

  it('falls back to the default when the server sends an empty title', () => {
    const { doc, brand, splash, attrs } = fakeDoc();
    applyTitle(doc, 'Example 3D Map');
    applyTitle(doc, '');
    expect(doc.title).toBe(DEFAULT_TITLE);
    expect(brand.textContent).toBe(DEFAULT_TITLE);
    expect(splash.textContent).toBe(DEFAULT_TITLE);
    expect(attrs.get('aria-label')).toBe(DEFAULT_TITLE);
  });

  it('follows successive meta refreshes: custom, changed, then cleared', () => {
    const { doc, brand } = fakeDoc();
    for (const [sent, shown] of [['Example 3D Map', 'Example 3D Map'], ['Survival Server', 'Survival Server'], ['', DEFAULT_TITLE]] as const) {
      applyTitle(doc, sent);
      expect(doc.title).toBe(shown);
      expect(brand.textContent).toBe(shown);
    }
  });

  it('uses the language of the page for the default title only', () => {
    try {
      setLocale('en', null);
      expect(resolveTitle('')).toBe('YuiAtlas 3D Map');
      expect(resolveTitle('示例地图')).toBe('示例地图');
    } finally { setLocale('zh-CN', null); }
    expect(resolveTitle('')).toBe(DEFAULT_TITLE);
  });

  it('tolerates pages missing optional nodes', () => {
    const doc: TitleTarget = { title: '', querySelector: () => null };
    expect(applyTitle(doc, 'X')).toBe('X');
    expect(doc.title).toBe('X');
  });
});

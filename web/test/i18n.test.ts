import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { statsText } from '../src/ui/hudText';
import { locale, MESSAGES, onLocale, parseLocale, resolveLocale, setLocale, t, translate, type MessageKey } from '../src/ui/i18n';
import { Preference } from '../src/ui/settings';
import { withOverrides } from '../src/ui/deeplink';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const html = read('../index.html');
afterEach(() => setLocale('zh-CN', null));

describe('message tables', () => {
  it('have the same keys, no blanks and the same placeholders', () => {
    const { 'zh-CN': zh, en } = MESSAGES;
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    const holes = (s: string) => [...s.matchAll(/\{\w+\}/g)].map(m => m[0]).sort();
    for (const key of Object.keys(zh) as MessageKey[]) {
      expect(zh[key].trim(), key).not.toBe('');
      expect(en[key].trim(), key).not.toBe('');
      expect(holes(en[key]), key).toEqual(holes(zh[key]));
      if (key !== 'langButton' && key !== 'langToggleTitle') expect(en[key], key).not.toMatch(/\p{Script=Han}/u);
    }
  });

  it('back every marked element of the page, which itself starts out in Chinese', () => {
    const marked = [...html.matchAll(/data-i18n(-title|-aria|-placeholder)?="(\w+)"/g)];
    expect(marked.length).toBeGreaterThan(60);
    for (const [, , key] of marked) expect(MESSAGES['zh-CN'], key).toHaveProperty(key!);
    const attributes = { '-title': 'title', '-aria': 'aria-label', '-placeholder': 'placeholder' } as const;
    for (const [tag] of html.matchAll(/<\w+[^>]*data-i18n[^>]*>/g)) {
      for (const [, kind, key] of tag.matchAll(/data-i18n(-title|-aria|-placeholder)="(\w+)"/g)) {
        expect(tag).toContain(` ${attributes[kind as keyof typeof attributes]}="${MESSAGES['zh-CN'][key as MessageKey]}"`);
      }
    }
    for (const [, key, text] of html.matchAll(/ data-i18n="(\w+)"[^>]*>([^<]*)</g)) expect(text, key).toBe(MESSAGES['zh-CN'][key as MessageKey]);
  });

  it('leave no Chinese string literal in the components', () => {
    const files = ['../src/main.ts', ...['ui', 'ext'].flatMap(dir => readdirSync(new URL(`../src/${dir}`, import.meta.url))
      .filter(f => f.endsWith('.ts') && f !== 'i18n.ts').map(f => `../src/${dir}/${f}`))];
    for (const file of files) {
      const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/\p{Script=Han}/u);
    }
  });
});

describe('language choice', () => {
  it('ranks URL, saved choice, server default and browser language', () => {
    const store = (lang: string | null) => ({ getItem: () => lang, setItem: vi.fn() });
    const pick = (search: string, saved: string | null, server: unknown, browser?: string) =>
      resolveLocale(new Preference('lang', 'k', parseLocale, search, store(saved)).explicit, server, browser);
    expect(pick('?lang=en', 'zh-CN', 'zh-CN', 'zh-CN')).toBe('en');
    expect(pick('?lang=fr', 'zh-CN', 'en', 'en')).toBe('zh-CN');
    expect(pick('', null, 'zh-CN', 'en-US')).toBe('zh-CN');
    expect(pick('', 'garbage', 'en', 'zh-CN')).toBe('en');
    for (const [browser, want] of [['zh-TW', 'zh-CN'], ['zh', 'zh-CN'], ['en-GB', 'en'], ['ja', 'en'], [undefined, 'en']] as const) {
      expect(pick('', null, 'auto', browser)).toBe(want);
      expect(pick('', null, undefined, browser)).toBe(want);
    }
  });

  it('remembers a manual choice, which also ends the URL override', () => {
    const store = { getItem: () => null, setItem: vi.fn() };
    const pref = new Preference('lang', 'yuiatlas.lang', parseLocale, '?lang=en&x=1', store);
    expect(withOverrides('https://a/?world=w', [pref])).toBe('https://a/?world=w&lang=en');
    pref.choose('zh-CN');
    expect(pref.explicit).toBe('zh-CN');
    expect(store.setItem).toHaveBeenCalledWith('yuiatlas.lang', 'zh-CN');
    expect(withOverrides('https://a/?world=w', [pref])).toBe('https://a/?world=w');
  });

  it('never rewrites marked elements of extensions', () => {
    const el = (ext: boolean) => ({ dataset: { i18n: 'spawn' }, textContent: 'own', closest: () => ext ? {} : null });
    const ours = el(false), theirs = el(true);
    setLocale('en', null);
    translate({ querySelectorAll: (sel: string) => sel === '[data-i18n]' ? [ours, theirs] : [] } as unknown as ParentNode);
    expect([ours.textContent, theirs.textContent]).toEqual(['Spawn', 'own']);
  });

  it('survives blocked storage', () => {
    const store = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
    const pref = new Preference('lang', 'k', parseLocale, '', store);
    expect(pref.explicit).toBeNull();
    pref.choose('en');
    expect(pref.explicit).toBe('en');
  });

  it('switches texts live, notifies once per change and stops after disposal', () => {
    const heard: string[] = [], abort = new AbortController();
    onLocale(() => heard.push(t('syncLive')), abort.signal);
    setLocale('zh-CN', null);
    setLocale('en', null); setLocale('en', null);
    expect(locale()).toBe('en');
    expect(t('onlineCount', { n: 3 })).toBe('3 players online');
    expect(statsText(60, 9, 25, { detailLod: 0, distance: 180 })).toBe('60 FPS · Detail LOD0 · 25 Detail / 9 Coarse · Range 180');
    setLocale('zh-CN', null);
    abort.abort(); setLocale('en', null);
    expect(heard).toEqual(['Live', '实时连接']);
  });
});

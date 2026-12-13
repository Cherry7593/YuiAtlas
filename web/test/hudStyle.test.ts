import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const css = read('../src/ui/hud.css');
const html = read('../index.html');

describe('hud.css guard rails', () => {
  it('never uses live backdrop blur (keeps GPU cost of overlays flat)', () => {
    expect(css).not.toMatch(/backdrop-filter/i);
    expect(html).not.toMatch(/backdrop-filter/i);
  });

  it('ships the single light theme', () => {
    expect(css).toMatch(/color-scheme:\s*light/);
    expect(html).toContain('<meta name="theme-color" content="#f4f6f9">');
  });

  it('keeps reduced-motion and forced-colors support', () => {
    expect(css).toContain('prefers-reduced-motion');
    expect(css).toContain('forced-colors: active');
  });

  it('defaults the page title to the open-source name', () => {
    expect(html).toContain('<title>YuiAtlas 3D 地图</title>');
    expect(html).toContain('<h1>YuiAtlas 3D 地图</h1>');
    expect(html).toContain('<p class="splash-title">YuiAtlas 3D 地图</p>');
  });
});

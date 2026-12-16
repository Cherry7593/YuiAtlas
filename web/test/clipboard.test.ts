import { afterEach, expect, it, vi } from 'vitest';
import { copyText } from '../src/ui/clipboard';

afterEach(() => { vi.unstubAllGlobals(); });

function stubFallback(success: boolean) {
  class Element { focus = vi.fn(); }
  const activeElement = new Element();
  const input = { value: '', style: {}, select: vi.fn(), remove: vi.fn() };
  const execCommand = vi.fn(() => success);
  vi.stubGlobal('HTMLElement', Element);
  vi.stubGlobal('document', {
    activeElement, body: { append: vi.fn() }, createElement: vi.fn(() => input), execCommand,
  });
  return { input, activeElement, execCommand };
}

it('falls back to selecting and copying the same text when an iframe denies clipboard writes', async () => {
  const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const { input, activeElement, execCommand } = stubFallback(true);
  const text = '12790 272 -63255';
  await copyText(text);
  expect(writeText).toHaveBeenCalledWith(text);
  expect(input.value).toBe(text);
  expect(input.select).toHaveBeenCalledBefore(execCommand);
  expect(execCommand).toHaveBeenCalledWith('copy');
  expect(input.remove).toHaveBeenCalledOnce();
  expect(activeElement.focus).toHaveBeenCalledWith({ preventScroll: true });
});

it('cleans up and reports failure if neither clipboard path works', async () => {
  vi.stubGlobal('navigator', {});
  const { input, execCommand } = stubFallback(false);
  await expect(copyText('https://example.org/')).rejects.toThrow('clipboard unavailable');
  expect(execCommand).toHaveBeenCalledWith('copy');
  expect(input.remove).toHaveBeenCalledOnce();
});

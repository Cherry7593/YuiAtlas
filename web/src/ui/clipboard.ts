export async function copyText(text: string): Promise<void> {
  // Plain HTTP may lack the API; cross-origin iframes can expose it but deny writes.
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch { /* Try the selection-based fallback below. */ }

  const input = document.createElement('textarea');
  input.value = text; input.style.position = 'fixed'; input.style.opacity = '0';
  const focus = document.activeElement;
  document.body.append(input);
  try {
    input.select();
    if (!document.execCommand('copy')) throw new Error('clipboard unavailable');
  } finally {
    input.remove();
    if (focus instanceof HTMLElement) focus.focus({ preventScroll: true });
  }
}

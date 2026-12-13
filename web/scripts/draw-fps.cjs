// Run with Playwright on NODE_PATH, :plugin:devServer -PdevSynthetic=2 and Vite running.
const { chromium } = require('playwright');

async function measure() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ['--enable-unsafe-swiftshader'] });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 500 } });
    page.on('pageerror', console.error);
    await page.goto(process.argv[2] ?? 'http://127.0.0.1:5173/');
    await page.waitForFunction(() => document.hasFocus() && Number(document.querySelector('#map').dataset.chunks) > 0,
      null, { timeout: 60000 });
    await page.waitForTimeout(5000);
    const stats = () => page.evaluate(() => ({ ...document.querySelector('#map').dataset,
      quality: document.documentElement.dataset.quality, url: location.href }));
    console.log(await stats());
    async function sample(seconds, drag) {
      const start = performance.now(), fps = [];
      for (let i = 1; i <= seconds; i++) {
        while (performance.now() - start < i * 1000) {
          if (drag) await page.mouse.move(400 + 110 * Math.sin((performance.now() - start) / 300), 250);
          await page.waitForTimeout(drag ? 8 : 25);
        }
        fps.push(Number((await stats()).drawFps));
      }
      console.log(drag ? 'drag' : 'idle', fps, 'mean', fps.reduce((a, b) => a + b) / seconds);
    }
    await sample(10, false);
    console.log(await stats());
    await page.mouse.move(400, 250);
    await page.mouse.down();
    await sample(5, true);
    await page.mouse.up();
    console.log(await stats());
  } finally { await browser.close(); }
}
measure().catch(error => { console.error(error); process.exitCode = 1; });

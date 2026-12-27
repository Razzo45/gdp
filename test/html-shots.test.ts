import { access } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { createCanvas, loadImage } from '@napi-rs/canvas';

vi.hoisted(() => {
  process.env['DATABASE_URL'] ??= 'postgres://test@localhost/test';
  process.env['AUTH_MODE'] = 'local';
});

import { HTML_CAPTURE_RECIPE, screenshotHtml, type HtmlShot } from '@/lib/ai/htmlShots';

const CHROME = [
  process.env['CHROMIUM_BIN'],
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter((path): path is string => Boolean(path));

async function browserInstalled(): Promise<boolean> {
  for (const path of CHROME) {
    if (await access(path).then(() => true, () => false)) return true;
  }
  return false;
}

async function centerColor(shot: HtmlShot): Promise<{ r: number; g: number; b: number }> {
  const image = await loadImage(Buffer.from(shot.bytes));
  const canvas = createCanvas(image.width, image.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(image, 0, 0);
  const pixel = ctx.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1).data;
  return { r: pixel[0] ?? 0, g: pixel[1] ?? 0, b: pixel[2] ?? 0 };
}

function page(body: string): Uint8Array {
  return new TextEncoder().encode(`<!DOCTYPE html><html><head><style>
    html,body{margin:0;height:100%;background:#c00}
    button{display:block;width:80%;margin:12px auto;padding:16px;font-size:20px}
  </style></head><body>${body}</body></html>`);
}

describe('HTML capture recipe', () => {
  it('names the bounded start sequence used by the derivative cache', () => {
    expect(HTML_CAPTURE_RECIPE).toMatch(/first/i);
    expect(HTML_CAPTURE_RECIPE).toMatch(/choice|start/i);
    expect(HTML_CAPTURE_RECIPE).toMatch(/click-to-play|canvas/i);
    expect(HTML_CAPTURE_RECIPE).toMatch(/type|fill|input/i);
    expect(HTML_CAPTURE_RECIPE).toMatch(/submit|later/i);
  });
});

describe.skipIf(!(await browserInstalled()))('screenshotHtml start sequence', () => {
  it('keeps the first screen and opens the first choice on desktop and phone', async () => {
    const { shots } = await screenshotHtml({
      name: 'index.html',
      bytes: page(`
        <div class="choices">
          <button type="button" class="choice">Studio</button>
          <button type="button" class="choice">1-bedroom</button>
        </div>
        <script>
          document.querySelectorAll('.choice')[0].onclick = () => { document.body.style.background = '#0a0'; document.querySelector('.choices').remove(); };
          document.querySelectorAll('.choice')[1].onclick = () => { document.body.style.background = '#00c'; };
        </script>`),
    });
    const desktop = shots.find((shot) => shot.view === 'desktop');
    const phone = shots.find((shot) => shot.view === 'mobile');
    const desktopAfter = shots.find((shot) => shot.view === 'desktop-after');
    const phoneAfter = shots.find((shot) => shot.view === 'mobile-after');
    expect(desktop && phone && desktopAfter && phoneAfter).toBeTruthy();
    const first = await centerColor(desktop!);
    const opened = await centerColor(desktopAfter!);
    const phoneOpened = await centerColor(phoneAfter!);
    expect(first.r).toBeGreaterThan(140);
    expect(first.g).toBeLessThan(80);
    expect(opened.g).toBeGreaterThan(120);
    expect(opened.b).toBeLessThan(80);
    expect(phoneOpened.g).toBeGreaterThan(120);
    expect(phoneOpened.b).toBeLessThan(80);
  }, 120_000);

  it('clicks a start control and a click-to-play canvas', async () => {
    const startShots = (await screenshotHtml({
      name: 'start.html',
      bytes: page(`
        <button type="button" id="go">Start</button>
        <script>document.getElementById('go').onclick = () => { document.body.style.background = '#0a0'; document.getElementById('go').remove(); };</script>`),
    })).shots;
    const canvasShots = (await screenshotHtml({
      name: 'play.html',
      bytes: page(`
        <canvas id="stage" width="320" height="240" style="display:block;margin:40px auto;background:#c00"></canvas>
        <p>Click to play</p>
        <script>
          document.getElementById('stage').onclick = () => { document.body.style.background = '#0a0'; };
        </script>`),
    })).shots;
    const started = startShots.find((shot) => shot.view === 'desktop-after');
    const played = canvasShots.find((shot) => shot.view === 'desktop-after');
    expect(started && played).toBeTruthy();
    expect((await centerColor(started!)).g).toBeGreaterThan(120);
    expect((await centerColor(played!)).g).toBeGreaterThan(120);
  }, 120_000);

  it('fills a presented input, submits a non-start control, and captures a later playback frame', async () => {
    const formShots = (await screenshotHtml({
      name: 'form.html',
      bytes: page(`
        <form id="entry">
          <textarea name="line" rows="2"></textarea>
          <button type="submit">Write it</button>
        </form>
        <script>
          document.getElementById('entry').onsubmit = (event) => {
            event.preventDefault();
            if (document.querySelector('textarea').value.trim()) {
              document.body.style.background = '#0a0';
              document.getElementById('entry').remove();
            }
          };
        </script>`),
    })).shots;
    const laterShots = (await screenshotHtml({
      name: 'later.html',
      bytes: page(`
        <p>playing</p>
        <script>setTimeout(() => { document.body.style.background = '#0a0'; }, 5500);</script>`),
    })).shots;
    const formOpen = formShots.find((shot) => shot.view === 'desktop');
    const formAfter = formShots.find((shot) => shot.view === 'desktop-after');
    const laterOpen = laterShots.find((shot) => shot.view === 'desktop');
    const laterFrame = laterShots.find((shot) => shot.view === 'desktop-later' || shot.view === 'desktop-after');
    expect(formOpen && formAfter && laterOpen && laterFrame).toBeTruthy();
    expect((await centerColor(formOpen!)).r).toBeGreaterThan(140);
    expect((await centerColor(formAfter!)).g).toBeGreaterThan(120);
    expect((await centerColor(laterOpen!)).r).toBeGreaterThan(140);
    expect((await centerColor(laterFrame!)).g).toBeGreaterThan(120);
  }, 180_000);
});

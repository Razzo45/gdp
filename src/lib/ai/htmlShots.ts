import 'server-only';

import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { allowedRenderUrl, safeRelativePath } from '@/domain/htmlRender';
import { env } from '@/lib/env';

export interface HtmlShot {
  view: 'desktop' | 'desktop-after' | 'mobile' | 'mobile-after';
  mime: 'image/jpeg';
  bytes: Uint8Array;
}

export const DESKTOP = { width: 1440, height: 900 };
export const MOBILE = { width: 390, height: 844 };
export const MAX_PAGE_HEIGHT = 4_500;
/** Included in the derivative cache key so first-paint JPEGs are not reused. */
export const HTML_CAPTURE_RECIPE = 'chromium-shot-v2 first choice-or-start click-to-play wait after-shot';
const SETTLE_MS = 3_000;
const LOAD_TIMEOUT_MS = 20_000;
const MAX_START_CLICKS = 2;

let browserPath: Promise<string | null> | null = null;
let active = 0;
const waiting: (() => void)[] = [];

function chromiumPath(): Promise<string | null> {
  browserPath ??= (async () => {
    const candidates = [
      env().CHROMIUM_BIN,
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    ].filter((path): path is string => Boolean(path));
    for (const path of candidates) {
      if (await access(path).then(() => true, () => false)) return path;
    }
    return null;
  })();
  return browserPath;
}

/**
 * Screenshots an HTML deliverable: the opening desktop and phone views, then
 * at most two fixed start clicks and one further screenshot of each view.
 * The sequence can choose the first offered start choice, press a start or
 * play control, or click a click-to-play canvas. It does not read the rubric
 * and does not keep playing. Returns [] when no browser is installed or the
 * page will not render.
 */
export async function screenshotHtml(input: { name: string; bytes: Uint8Array; siblings?: { name: string; bytes: Uint8Array }[] }): Promise<HtmlShot[]> {
  const executablePath = await chromiumPath();
  if (!executablePath) return [];
  if (active >= 1) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  const dir = await mkdtemp(join(tmpdir(), 'gdp-html-'));
  const { chromium } = await import('playwright-core');
  const browser = await chromium
    .launch({ executablePath, headless: true, args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--hide-scrollbars'] })
    .catch(() => null);
  try {
    if (!browser) return [];
    for (const sibling of input.siblings ?? []) {
      const path = safeRelativePath(sibling.name);
      if (!path) continue;
      const full = join(/* turbopackIgnore: true */ dir, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, sibling.bytes);
    }
    const entryPath = join(/* turbopackIgnore: true */ dir, safeRelativePath(input.name) ?? 'index.html');
    await mkdir(dirname(entryPath), { recursive: true });
    await writeFile(entryPath, input.bytes);
    const root = pathToFileURL(dir + '/').href;
    const target = pathToFileURL(entryPath).href;

    const shoot = async (view: 'desktop' | 'mobile'): Promise<HtmlShot[]> => {
      const size = view === 'desktop' ? DESKTOP : MOBILE;
      const context = await browser.newContext({ viewport: size, deviceScaleFactor: 1, isMobile: view === 'mobile', hasTouch: view === 'mobile' });
      try {
        await context.route('**/*', (route) => (allowedRenderUrl(route.request().url(), root) ? route.continue() : route.abort()));
        const page = await context.newPage();
        await page.goto(target, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS });
        await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
        await page.waitForTimeout(SETTLE_MS);
        const shots: HtmlShot[] = [];
        const first = await capture(page, view, size);
        if (first) shots.push(first);
        let clicked = false;
        for (let step = 1; step <= MAX_START_CLICKS; step += 1) {
          const point = await page.evaluate(`(${START_CLICK_POINT})(${step})`).catch(() => null) as { x: number; y: number } | null;
          if (!point) break;
          await page.mouse.click(point.x, point.y);
          await page.waitForTimeout(SETTLE_MS);
          clicked = true;
        }
        if (clicked) {
          const after = await capture(page, view === 'desktop' ? 'desktop-after' : 'mobile-after', size);
          if (after) shots.push(after);
        }
        return shots;
      } catch {
        return [];
      } finally {
        await context.close().catch(() => undefined);
      }
    };

    const shots: HtmlShot[] = [];
    for (const view of ['desktop', 'mobile'] as const) {
      shots.push(...(await shoot(view)));
    }
    return shots;
  } finally {
    await browser?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    active -= 1;
    waiting.shift()?.();
  }
}

async function capture(
  page: { evaluate: (fn: () => number) => Promise<number>; screenshot: (opts: Record<string, unknown>) => Promise<Buffer> },
  view: HtmlShot['view'],
  size: { width: number; height: number },
): Promise<HtmlShot | null> {
  const desktop = view === 'desktop' || view === 'desktop-after';
  const height = desktop ? await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)) : size.height;
  const bytes = await page.screenshot({
    type: 'jpeg',
    quality: 72,
    ...(desktop ? { fullPage: true, clip: { x: 0, y: 0, width: size.width, height: Math.max(size.height, Math.min(height, MAX_PAGE_HEIGHT)) } } : {}),
    timeout: LOAD_TIMEOUT_MS,
  });
  return { view, mime: 'image/jpeg', bytes: new Uint8Array(bytes) };
}

/**
 * Runs in the page as source text. A bundled function can pick up a helper the
 * page does not have, and the click is then skipped. Step 1 may choose the first
 * start choice. Later steps only continue a start gate.
 */
const START_CLICK_POINT = `(step) => {
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (rect.width < 8 || rect.height < 8) return false;
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
    if (el.hidden) return false;
    return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
  };
  const textOf = (el) => (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
  const skip = (el) => /\\b(pause|calibrat\\w*|close|cancel|back|mute|settings|resume|skip)\\b/i.test(textOf(el));
  const center = (el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const gateOpen = () => [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .overlay, .modal, .choices')].some((el) => visible(el));
  if (step > 1 && !gateOpen() && !/click to (play|start)/i.test(document.body ? document.body.innerText : '')) return null;
  if (step === 1) {
    const choices = [...document.querySelectorAll('button.choice, .choices > button, .choices > [role="button"], [data-choice], [role="option"], [role="radio"]')].filter((el) => visible(el) && !skip(el));
    if (choices.length >= 2) return center(choices[0]);
  }
  const controls = [...document.querySelectorAll('button, [role="button"], a, input[type="button"], input[type="submit"]')].filter((el) => visible(el) && !skip(el));
  const start = controls.find((el) => /\\b(start|play|begin|continue|enter|launch)\\b|click to (play|start)|start loading/i.test(textOf(el)));
  if (start) return center(start);
  const prompt = [...document.querySelectorAll('body *')].find((el) => visible(el) && /click to (play|start)/i.test(textOf(el)) && textOf(el).length < 80);
  const canvases = [...document.querySelectorAll('canvas')].filter(visible).sort((a, b) => {
    const ar = a.getBoundingClientRect();
    const br = b.getBoundingClientRect();
    return br.width * br.height - ar.width * ar.height;
  });
  if (canvases[0] && (prompt || step === 1)) return center(canvases[0]);
  if (prompt) return center(prompt);
  return null;
}`;

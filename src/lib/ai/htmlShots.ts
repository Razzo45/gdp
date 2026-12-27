import 'server-only';

import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Page } from 'playwright-core';
import { allowedRenderUrl, safeRelativePath } from '@/domain/htmlRender';
import { env } from '@/lib/env';

export type HtmlShotView = 'desktop' | 'desktop-after' | 'desktop-later' | 'mobile' | 'mobile-after' | 'mobile-later';

export interface HtmlShot {
  view: HtmlShotView;
  mime: 'image/jpeg';
  bytes: Uint8Array;
}

export interface HtmlCapture {
  shots: HtmlShot[];
  usedPage: boolean;
  laterFrames: boolean;
  observation: string;
}

export const DESKTOP = { width: 1440, height: 900 };
export const MOBILE = { width: 390, height: 844 };
export const MAX_PAGE_HEIGHT = 4_500;
/** Included in the derivative cache key so first-paint JPEGs are not reused. */
export const HTML_CAPTURE_RECIPE =
  'chromium-shot-v3 first choice-or-start click-to-play fill inputs submit offered-controls later-frame';
const SETTLE_MS = 3_000;
const ACTION_SETTLE_MS = 1_000;
const LATER_WAIT_MS = 5_000;
const LOAD_TIMEOUT_MS = 20_000;
const MAX_START_CLICKS = 2;
const MAX_USE_ACTIONS = 6;
const SAMPLE_TYPED =
  'Sample typed line WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW for wrapping and overflow.';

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
 * Screenshots an HTML deliverable: the opening desktop and phone views, then a
 * bounded use of the page a person would do — start gates, filling presented
 * inputs, submit, offered controls — and a later playback frame. The sequence
 * does not read the rubric and is not a task-specific script. Returns empty
 * shots when no browser is installed or the page will not render.
 */
export async function screenshotHtml(input: { name: string; bytes: Uint8Array; siblings?: { name: string; bytes: Uint8Array }[] }): Promise<HtmlCapture> {
  const empty: HtmlCapture = { shots: [], usedPage: false, laterFrames: false, observation: '' };
  const executablePath = await chromiumPath();
  if (!executablePath) return empty;
  if (active >= 1) await new Promise<void>((resolve) => waiting.push(resolve));
  active += 1;
  const dir = await mkdtemp(join(tmpdir(), 'gdp-html-'));
  const { chromium } = await import('playwright-core');
  const browser = await chromium
    .launch({ executablePath, headless: true, args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--hide-scrollbars'] })
    .catch(() => null);
  try {
    if (!browser) return empty;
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

    const shoot = async (view: 'desktop' | 'mobile'): Promise<{ shots: HtmlShot[]; usedPage: boolean; laterFrames: boolean; observation: string }> => {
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
        const used = await usePage(page);
        if (used.usedPage) {
          const after = await capture(page, view === 'desktop' ? 'desktop-after' : 'mobile-after', size);
          if (after) shots.push(after);
        }
        await page.waitForTimeout(LATER_WAIT_MS);
        const later = await capture(page, view === 'desktop' ? 'desktop-later' : 'mobile-later', size);
        if (later) shots.push(later);
        const observation = await runtimeObservation(page, used);
        return { shots, usedPage: used.usedPage, laterFrames: Boolean(later), observation };
      } catch {
        return { shots: [], usedPage: false, laterFrames: false, observation: '' };
      } finally {
        await context.close().catch(() => undefined);
      }
    };

    const shots: HtmlShot[] = [];
    const notes: string[] = [];
    let usedPage = false;
    let laterFrames = false;
    for (const view of ['desktop', 'mobile'] as const) {
      const captured = await shoot(view);
      shots.push(...captured.shots);
      usedPage = usedPage || captured.usedPage;
      laterFrames = laterFrames || captured.laterFrames;
      if (captured.observation) notes.push(`${view}: ${captured.observation}`);
    }
    return {
      shots,
      usedPage,
      laterFrames,
      observation: notes.length
        ? `HTML runtime observation from the headless Chromium run (${usedPage ? 'the page was used' : 'the page was not used'}; ${laterFrames ? 'later frames were captured' : 'later frames were not captured'}). ${notes.join(' ')}`
        : '',
    };
  } finally {
    await browser?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    active -= 1;
    waiting.shift()?.();
  }
}

async function usePage(page: Page): Promise<{ usedPage: boolean; actions: string[] }> {
  const actions: string[] = [];
  for (let step = 1; step <= MAX_START_CLICKS; step += 1) {
    const point = (await page.evaluate(`(${START_CLICK_POINT})(${step})`).catch(() => null)) as { x: number; y: number } | null;
    if (!point) break;
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(SETTLE_MS);
    actions.push('start');
  }
  for (let step = 0; step < MAX_USE_ACTIONS; step += 1) {
    const filled = await fillPresentedInputs(page);
    if (filled) {
      actions.push('fill');
      await page.waitForTimeout(ACTION_SETTLE_MS);
      continue;
    }
    const point = (await page.evaluate(`(${OFFERED_CONTROL_POINT})()`).catch(() => null)) as { x: number; y: number; label: string } | null;
    if (!point) break;
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(ACTION_SETTLE_MS);
    actions.push(point.label || 'control');
  }
  return { usedPage: actions.length > 0, actions };
}

async function fillPresentedInputs(page: Page): Promise<boolean> {
  const targets = (await page.evaluate(`(${EMPTY_INPUT_INDEXES})()`).catch(() => [])) as number[];
  if (!targets.length) return false;
  const fields = page.locator('textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], [contenteditable="true"]');
  let filled = false;
  for (const index of targets) {
    const field = fields.nth(index);
    if (!(await field.isVisible().catch(() => false))) continue;
    const tag = await field.evaluate((el) => el.tagName.toLowerCase()).catch(() => '');
    if (tag === 'textarea' || tag === 'input') await field.fill(SAMPLE_TYPED).catch(() => undefined);
    else await field.fill(SAMPLE_TYPED).catch(async () => {
      await field.click().catch(() => undefined);
      await page.keyboard.type(SAMPLE_TYPED).catch(() => undefined);
    });
    filled = true;
  }
  return filled;
}

async function runtimeObservation(page: Page, used: { usedPage: boolean; actions: string[] }): Promise<string> {
  const snapshot = (await page
    .evaluate(`(${PAGE_RUNTIME_SNAPSHOT})()`)
    .catch(() => null)) as {
    overflowX: boolean;
    audioPlaying: number;
    audioPresent: number;
    audioFailed: number;
    visibleText: string;
  } | null;
  if (!snapshot) return used.usedPage ? `used the page (${used.actions.join(', ')})` : 'opening view only';
  const audio =
    snapshot.audioPresent === 0
      ? 'no media element'
      : snapshot.audioPlaying > 0
        ? `${snapshot.audioPlaying} media element(s) playing`
        : snapshot.audioFailed > 0
          ? `${snapshot.audioFailed} media element(s) failed to load or play`
          : `${snapshot.audioPresent} media element(s) present and not playing`;
  return [
    used.usedPage ? `used the page (${used.actions.join(', ')})` : 'did not use the page',
    snapshot.overflowX ? 'horizontal overflow is visible' : 'no horizontal overflow',
    audio,
    snapshot.visibleText ? `visible text includes “${snapshot.visibleText}”` : 'no visible text sample',
  ].join('; ');
}

async function capture(
  page: { evaluate: (fn: () => number) => Promise<number>; screenshot: (opts: Record<string, unknown>) => Promise<Buffer> },
  view: HtmlShot['view'],
  size: { width: number; height: number },
): Promise<HtmlShot | null> {
  const desktop = view.startsWith('desktop');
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
  const gateOpen = () => [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], .overlay, .modal, .choices, form')].some((el) => visible(el));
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

const EMPTY_INPUT_INDEXES = `() => {
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (rect.width < 8 || rect.height < 8) return false;
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
    if (el.hidden || el.disabled || el.readOnly) return false;
    return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
  };
  const fields = [...document.querySelectorAll('textarea, input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="url"], [contenteditable="true"]')];
  return fields.flatMap((el, index) => {
    if (!visible(el)) return [];
    const value = 'value' in el ? String(el.value || '') : String(el.textContent || '');
    return value.trim() ? [] : [index];
  });
}`;

const OFFERED_CONTROL_POINT = `() => {
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (rect.width < 8 || rect.height < 8) return false;
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
    if (el.hidden || el.disabled) return false;
    return rect.bottom > 0 && rect.right > 0 && rect.top < window.innerHeight && rect.left < window.innerWidth;
  };
  const textOf = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
  const skip = (el) => /\\b(pause|calibrat\\w*|close|cancel|back|mute|settings|resume|skip)\\b/i.test(textOf(el));
  const center = (el) => {
    const rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, label: textOf(el).slice(0, 40) };
  };
  const controls = [...document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]')].filter((el) => visible(el) && !skip(el));
  const preferred = controls.find((el) => /\\b(submit|export|download|save|write|send|done|apply|sound|audio|toggle)\\b/i.test(textOf(el)) || el.getAttribute('type') === 'submit');
  if (preferred) return center(preferred);
  if (controls[0]) return center(controls[0]);
  return null;
}`;

const PAGE_RUNTIME_SNAPSHOT = `() => {
  const media = [...document.querySelectorAll('audio, video')];
  const audioPlaying = media.filter((el) => !el.paused && !el.ended && el.readyState > 1).length;
  const audioFailed = media.filter((el) => el.error || el.networkState === HTMLMediaElement.NETWORK_NO_SOURCE).length;
  const overflowX = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0) > window.innerWidth + 2;
  const visibleText = (document.body && document.body.innerText ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 160);
  return { overflowX, audioPlaying, audioPresent: media.length, audioFailed, visibleText };
}`;

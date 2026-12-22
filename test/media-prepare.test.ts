import { describe, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { SEND_TEXT_CHARS, tightenSendParts, type MediaPart } from '@/lib/ai/gemini';
import { officeEmbeddedImages } from '@/lib/ai/office';
import {
  MAX_ARCHIVE_TEXT_CHARS,
  MAX_STANDALONE_TEXT_CHARS,
  elideDataUris,
  normaliseMime,
  prepareFile,
  sniffMime,
} from '@/lib/ai/media';

const stagedPlain = vi.hoisted(() => ({
  files: [] as { name: string; mime: string; text: string }[],
}));

vi.mock('@/lib/ai/gemini', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/ai/gemini')>();
  return {
    ...real,
    mediaPart: async (input: { bytes?: Uint8Array; mime: string; sha256: string; name: string; label: string; stage?: boolean }) => {
      if (input.stage) {
        if (input.mime === 'text/plain' && input.bytes) {
          stagedPlain.files.push({ name: input.name, mime: input.mime, text: Buffer.from(input.bytes).toString('utf8') });
        }
        return { kind: 'uri' as const, mime: input.mime, data: `files/${input.sha256}`, label: input.label };
      }
      return real.mediaPart(input);
    },
  };
});

function gradeText(parts: (string | MediaPart)[]): string {
  return tightenSendParts(parts)
    .filter((part): part is string => typeof part === 'string')
    .join('\n');
}

describe('prepareFile edge cases', () => {
  it('refuses an empty file instead of sending it as evidence', async () => {
    const prepared = await prepareFile({ id: 'e', name: 'blank.png', mime: 'image/png', bytes: new Uint8Array() }, 'CONSIDERED OUTPUT');
    expect(prepared.delivery).toBe('unsupported');
    expect(prepared.parts.join('')).toMatch(/empty/);
  });

  it('attaches a long CSV the same way so the 12k send clip cannot slice it', async () => {
    const body = `name,score\n${'alpha,1\n'.repeat(2_000)}tail-row,99\n`;
    expect(body.length).toBeGreaterThan(12_000);
    expect(body.length).toBeLessThan(40_000);
    const prepared = await prepareFile({ id: 'c', name: 'scores.csv', mime: 'text/csv', bytes: new TextEncoder().encode(body) }, 'SUBMITTED INPUT');
    const tight = tightenSendParts(prepared.parts);
    const text = tight.filter((part): part is string => typeof part === 'string').join('\n');
    expect(prepared.delivery).toBe('native');
    expect(text).not.toMatch(/truncated at/);
    expect(text).toContain('tail-row,99');
    expect(tight.filter((part) => typeof part === 'string').every((part) => part.length <= SEND_TEXT_CHARS)).toBe(true);
    expect(tight.some((part) => typeof part !== 'string')).toBe(false);
  });

  it('sends a long SVG as split markup text, never as image/svg+xml media Gemini rejects', async () => {
    const marker = 'ROWAN-HEARTH-LOCKUP-MARKER';
    const body = `<svg xmlns="http://www.w3.org/2000/svg"><title>${marker}</title>${'<rect width="1" height="1"/>'.repeat(800)}</svg>`;
    expect(body.length).toBeGreaterThan(12_000);
    const prepared = await prepareFile({ id: 'v', name: 'mark.svg', mime: 'image/svg+xml', bytes: new TextEncoder().encode(body) }, 'CONSIDERED OUTPUT');
    const tight = tightenSendParts(prepared.parts);
    const text = tight.filter((part): part is string => typeof part === 'string').join('\n');
    const media = tight.filter((part) => typeof part !== 'string');
    expect(prepared.delivery).toBe('text_digest');
    expect(text).toContain(marker);
    expect(text).toContain('<rect width="1" height="1"/>');
    expect(media.some((part) => typeof part !== 'string' && part.mime === 'image/svg+xml')).toBe(false);
    expect(tight.filter((part) => typeof part === 'string').every((part) => part.length <= SEND_TEXT_CHARS)).toBe(true);
  });

  it('keeps logo-packet SVGs inside a zip as text so Gemini does not 400 the grade', async () => {
    const marker = 'PRIMARY-LOCKUP-SVG-MARKER';
    const longSvg = `<svg xmlns="http://www.w3.org/2000/svg"><title>${marker}</title>${'<path d="M0 0"/>'.repeat(1_200)}</svg>`;
    expect(longSvg.length).toBeGreaterThan(12_000);
    const zip = new JSZip();
    zip.file('01_Primary_Lockup/SVG/RH_Primary_FullColor.svg', longSvg);
    zip.file('01_Primary_Lockup/PNG/RH_Primary_FullColor.png', Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'Rowan_Hearth_Logo_Packet.zip', mime: 'application/zip', bytes }, 'SUBMITTED INPUT');
    const tight = tightenSendParts(prepared.parts);
    const text = tight.filter((part): part is string => typeof part === 'string').join('\n');
    expect(prepared.delivery).toBe('archive');
    expect(text).toContain(marker);
    expect(tight.some((part) => typeof part !== 'string' && part.mime === 'image/svg+xml')).toBe(false);
  });

  it('treats JPEG bytes as an image even when the name says PowerPoint', async () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    const prepared = await prepareFile(
      {
        id: 'j',
        name: 'deck.pptx',
        mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        bytes: jpeg,
      },
      'CONSIDERED OUTPUT',
    );
    expect(prepared.delivery).toBe('native');
    const media = prepared.parts.filter((part) => typeof part !== 'string');
    expect(media[0]).toMatchObject({ mime: 'image/jpeg' });
  });

  it('keeps the end of a long HTML file in the prompt after the 12k send clip', async () => {
    const marker = 'STATE:VA-ALL-COUNTIES-MARKER';
    const body = `<!DOCTYPE html>\n<html><body>${'<p>card</p>'.repeat(8_000)}<option value="STATE:VA">${marker}</option></body></html>`;
    const bytes = new TextEncoder().encode(body);
    expect(body.length).toBeGreaterThan(40_000);
    const prepared = await prepareFile({ id: 'h', name: 'index.html', mime: 'text/html', bytes }, 'CONSIDERED OUTPUT');
    const tight = tightenSendParts(prepared.parts);
    const text = tight.filter((part): part is string => typeof part === 'string').join('\n');
    expect(prepared.delivery).toBe('native');
    expect(text).toContain(marker);
    expect(text).toContain('<p>card</p>');
    expect(text).not.toMatch(/truncated at/);
    expect(text).toMatch(/no screenshot/i);
    expect(tight.filter((part) => typeof part === 'string').every((part) => part.length <= SEND_TEXT_CHARS)).toBe(true);
    expect(tight.some((part) => typeof part !== 'string' && 'mime' in part && part.mime === 'text/html')).toBe(false);
  });

  it('sends SVG as markup, not as a native image', async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect fill="#f00" width="8" height="8"/></svg>');
    const prepared = await prepareFile({ id: 's', name: 'mark.svg', mime: 'image/svg+xml', bytes: svg }, 'CONSIDERED OUTPUT');
    expect(prepared.delivery).toBe('text_digest');
    expect(prepared.parts.join('')).toContain('<svg');
  });

  it('keeps a CSS rule past the 12k clip when the stylesheet lives inside a site zip', async () => {
    const marker = '.btn-primary-blue:hover{transform:none}';
    const css = `${'body{margin:0}'.repeat(2_000)}\n${marker}`;
    expect(css.length).toBeGreaterThan(12_000);
    const zip = new JSZip();
    zip.file('index.html', '<!DOCTYPE html><html><link rel="stylesheet" href="styles.css"></html>');
    zip.file('styles.css', css);
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'index.zip', mime: 'application/zip', bytes }, 'CONSIDERED OUTPUT');
    const text = tightenSendParts(prepared.parts).filter((part): part is string => typeof part === 'string').join('\n');
    expect(text).toContain(marker);
    expect(text).not.toMatch(/styles\.css[\s\S]{0,200}NOT ATTACHED/);
  });

  it('opens a site zip and attaches the CSS and JS inside so the grader can read them', async () => {
    const zip = new JSZip();
    zip.file('index.html', '<!DOCTYPE html><html><link rel="stylesheet" href="css/style.css"><script src="app.js"></script><script src="js/vendor/lib.min.js"></script></html>');
    zip.file('css/style.css', '@media (min-width: 769px) { main { padding: 32px; } }');
    zip.file('app.js', 'document.body.dataset.ready = "1";');
    zip.file('js/vendor/lib.min.js', 'window.__smallMin = "kept";');
    zip.file('fonts/JakartaSans.woff2', new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]));
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'site.zip', mime: 'application/x-zip-compressed', bytes }, 'CONSIDERED OUTPUT');
    const text = prepared.parts.filter((part): part is string => typeof part === 'string').join('\n');
    expect(prepared.delivery).toBe('archive');
    expect(text).toContain('@media (min-width: 769px)');
    expect(text).toContain('document.body.dataset.ready');
    expect(text).toContain('window.__smallMin = "kept"');
    expect(text).not.toMatch(/lib\.min\.js[\s\S]{0,240}NOT ATTACHED/);
    expect(tightenSendParts(prepared.parts).filter((part): part is string => typeof part === 'string').join('\n')).toContain('@media (min-width: 769px)');
    expect(text).toContain('JakartaSans.woff2');
    expect(text).not.toMatch(/style\.css[\s\S]{0,200}NOT ATTACHED/);
    expect(text).not.toMatch(/app\.js[\s\S]{0,200}NOT ATTACHED/);
    expect(text).not.toMatch(/JakartaSans[\s\S]{0,200}must be answered No/);
  });

  it('still attaches HTML and JS when a site zip has many assets ahead of them alphabetically', async () => {
    const zip = new JSZip();
    for (let i = 0; i < 30; i++) {
      zip.file(`assets/images/item-${String(i).padStart(2, '0')}.webp`, new Uint8Array([0x52, 0x49, 0x46, 0x46, i, 0, 0, 0]));
    }
    zip.file('index.html', '<!DOCTYPE html><html><body data-menu="stackd"></body></html>');
    zip.file('js/dishes.js', 'export const dishes = [{ name: "Classic Stack" }];');
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'menu.zip', mime: 'application/zip', bytes }, 'CONSIDERED OUTPUT');
    const text = prepared.parts.filter((part): part is string => typeof part === 'string').join('\n');
    const media = prepared.parts.filter((part) => typeof part !== 'string');
    expect(prepared.delivery).toBe('archive');
    expect(text).toMatch(/index\.html/);
    expect(text).toContain('<body data-menu="stackd"></body>');
    expect(text).toContain('Classic Stack');
    expect(media.some((part) => typeof part !== 'string' && 'mime' in part && part.mime === 'text/html')).toBe(false);
    expect(media.filter((part) => typeof part !== 'string' && 'kind' in part && part.kind === 'inline')).toHaveLength(0);
    expect(text).not.toMatch(/further file\(s\) in the archive were not attached/);
    expect(text).not.toMatch(/index\.html[\s\S]{0,200}NOT ATTACHED/);
    expect(text).not.toMatch(/dishes\.js[\s\S]{0,200}NOT ATTACHED/);
  });

  it('caps source text from a fat site zip so the grade prompt stays under the model token limit', async () => {
    stagedPlain.files = [];
    const zip = new JSZip();
    zip.file('index.html', '<!DOCTYPE html><html><body data-site="fat"></body></html>');
    zip.file('styles.css', 'body{margin:0}');
    // Three large scripts would previously dump ~900k chars into every grade call.
    zip.file('js/app.bundle.js', `window.__fat=${JSON.stringify('x'.repeat(120_000))};`);
    zip.file('js/charts.bundle.js', `window.__charts=${JSON.stringify('y'.repeat(120_000))};`);
    zip.file('js/extra.bundle.js', `window.__extra=${JSON.stringify('z'.repeat(120_000))};`);
    zip.file('node_modules/lodash/lodash.min.js', `/*! lodash ${'a'.repeat(50_000)} */`);
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'index.zip', mime: 'application/zip', bytes }, 'CONSIDERED OUTPUT');
    const text = prepared.parts.filter((part): part is string => typeof part === 'string').join('\n');
    expect(prepared.delivery).toBe('archive');
    expect(text).toContain('data-site="fat"');
    expect(text).toContain('body{margin:0}');
    expect(text).toMatch(/node_modules\/lodash\/lodash\.min\.js: NOT ATTACHED/);
    expect(text).toMatch(/copied into this grade prompt is capped/i);
    expect(text).not.toMatch(/Source truncated at/);
    expect(text).not.toMatch(/archive source-text budget exhausted/);
    expect(text).not.toContain('window.__fat');
    expect(text).not.toContain('x'.repeat(80));
    const app = `window.__fat=${JSON.stringify('x'.repeat(120_000))};`;
    const charts = `window.__charts=${JSON.stringify('y'.repeat(120_000))};`;
    const extra = `window.__extra=${JSON.stringify('z'.repeat(120_000))};`;
    expect(stagedPlain.files.find((file) => file.name === 'js/app.bundle.js')?.text.replace(/\n/g, '')).toBe(app);
    expect(stagedPlain.files.find((file) => file.name === 'js/charts.bundle.js')?.text.replace(/\n/g, '')).toBe(charts);
    expect(stagedPlain.files.find((file) => file.name === 'js/extra.bundle.js')?.text.replace(/\n/g, '')).toBe(extra);
    expect(stagedPlain.files.filter((file) => file.name.startsWith('js/')).every((file) => file.text.split('\n').every((line) => line.length <= 2_000))).toBe(true);
    expect(stagedPlain.files.some((file) => file.name.includes('node_modules'))).toBe(false);
    expect(prepared.parts.some((part) => typeof part !== 'string' && part.mime === 'text/html')).toBe(false);
    expect(prepared.parts.some((part) => typeof part !== 'string' && part.mime === 'text/plain' && part.kind === 'uri')).toBe(true);
    // Joined prompt strings stay well under Gemini's ~1M-token input ceiling.
    expect(text.length).toBeLessThan(MAX_ARCHIVE_TEXT_CHARS);
  });

  it('stages an HTML member past 40,000 characters as a complete text file', async () => {
    stagedPlain.files = [];
    const marker = 'TAIL-MARKER-PAST-40K';
    const html = `<!DOCTYPE html><html><body>\n${'<p>block</p>\n'.repeat(6_000)}<span>${marker}</span>\n</body></html>`;
    expect(html.length).toBeGreaterThan(40_000);
    expect(html.length).toBeLessThan(MAX_ARCHIVE_TEXT_CHARS);
    const zip = new JSZip();
    zip.file('index.html', html);
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'page.zip', mime: 'application/zip', bytes }, 'CONSIDERED OUTPUT');
    const text = gradeText(prepared.parts);
    const staged = stagedPlain.files.find((file) => file.name === 'index.html');
    expect(prepared.delivery).toBe('archive');
    expect(staged?.mime).toBe('text/plain');
    expect(staged?.text).toBe(html);
    expect(staged?.text).toContain(marker);
    expect(text).not.toContain(marker);
    expect(text).not.toContain('<p>block</p>');
    expect(text).not.toMatch(/Source truncated at/);
    expect(text).not.toMatch(/index\.html[\s\S]{0,240}NOT ATTACHED/);
    expect(text).toMatch(/COMPLETE SOURCE/);
    expect(text.length).toBeLessThan(html.length);
    const media = prepared.parts.filter((part) => typeof part !== 'string');
    expect(media.some((part) => part.mime === 'text/html')).toBe(false);
    expect(media.some((part) => part.mime === 'text/plain' && part.kind === 'uri')).toBe(true);
    expect(tightenSendParts(prepared.parts).some((part) => typeof part !== 'string' && part.mime === 'text/plain' && part.kind === 'uri')).toBe(true);
  });

  it('stages a minified library past 40,000 characters instead of skipping it', async () => {
    stagedPlain.files = [];
    const marker = 'MINJS-TAIL-MARKER';
    const library = `/* three.js r158 */\n${'var x=1;'.repeat(8_000)}\n${marker}\n`;
    expect(library.length).toBeGreaterThan(40_000);
    const html = '<!DOCTYPE html><html><body><script src="js/vendor/three.min.js"></script></body></html>';
    const zip = new JSZip();
    zip.file('index.html', html);
    zip.file('js/vendor/three.min.js', library);
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'scene.zip', mime: 'application/zip', bytes }, 'CONSIDERED OUTPUT');
    const text = gradeText(prepared.parts);
    const staged = stagedPlain.files.find((file) => file.name === 'js/vendor/three.min.js');
    expect(prepared.delivery).toBe('archive');
    expect(text).toContain('<script src="js/vendor/three.min.js"></script>');
    expect(text).not.toContain(marker);
    expect(text).not.toMatch(/three\.min\.js[\s\S]{0,240}NOT ATTACHED/);
    expect(text).not.toMatch(/Source truncated at/);
    expect(staged?.mime).toBe('text/plain');
    expect(staged?.text.replace(/\n/g, '')).toBe(library.replace(/\n/g, ''));
    expect(staged?.text.split('\n').every((line) => line.length <= 2_000)).toBe(true);
    expect(staged?.text).toContain(marker);
    expect(text).toMatch(/added newlines are not in the original/i);
    expect(prepared.parts.some((part) => typeof part !== 'string' && part.mime === 'text/html')).toBe(false);
    expect(prepared.parts.some((part) => typeof part !== 'string' && part.mime === 'text/plain' && part.kind === 'uri')).toBe(true);
  });

  it('still keeps a CSS marker when the stylesheet is under the archive member cap', async () => {
    const marker = '.keep-me-visible{color:blue}';
    const css = `${'div{padding:0}'.repeat(1_500)}\n${marker}`;
    expect(css.length).toBeGreaterThan(12_000);
    expect(css.length).toBeLessThan(40_000);
    const zip = new JSZip();
    zip.file('index.html', '<!DOCTYPE html><html><link rel="stylesheet" href="app.css"></html>');
    zip.file('app.css', css);
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'site.zip', mime: 'application/zip', bytes }, 'CONSIDERED OUTPUT');
    const text = tightenSendParts(prepared.parts).filter((part): part is string => typeof part === 'string').join('\n');
    expect(text).toContain(marker);
  });

  it('elides base64 data:audio payloads from HTML source text', () => {
    const payload = Buffer.from('fake-mp3-bytes-for-elide-test').toString('base64');
    const html = `<!DOCTYPE html><html><body><audio src="data:audio/mpeg;base64,${payload}"></audio></body></html>`;
    const result = elideDataUris(html);
    expect(result.elidedCount).toBe(1);
    expect(result.text).toMatch(/data:audio\/mpeg;base64,<elided \d+ chars/);
    expect(result.text).not.toContain(payload);
    expect(result.embeds).toHaveLength(1);
    expect(result.embeds[0]?.mime).toBe('audio/mpeg');
    expect(Buffer.from(result.embeds[0]!.bytes).toString('utf8')).toBe('fake-mp3-bytes-for-elide-test');
  });

  it('does not dump a 3.68MB HTML golden with embedded base64 audio into the grade prompt', async () => {
    // Reproduces 764cc302: self-contained color-page HTML with many data:audio URIs
    // (~3.6MB base64) that previously tokenized to ~2.45M and blew Gemini's 1M cap.
    const voices = ['Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Purple', 'Pink', 'Brown'];
    // Nine large payloads ≈ the live golden (~3.63M base64 chars of embedded audio).
    // Distinct prefixes so Files-API staging hashes do not collapse to one URI.
    const audioTags = [
      ...voices.map((name, i) => {
        const payload = Buffer.from(`voice-${name}-${'x'.repeat(270_000)}`).toString('base64');
        return `<audio id="${name}" src="data:audio/mpeg;base64,${payload}"></audio>`;
      }),
      `<audio id="loop" src="data:audio/mp4;base64,${Buffer.from(`loop-${'y'.repeat(230_000)}`).toString('base64')}"></audio>`,
    ];
    const marker = 'data-friends="eight"';
    const body = `<!DOCTYPE html><html><body ${marker}>${audioTags.join('\n')}<script>const FRIENDS=${JSON.stringify(voices)};</script></body></html>`;
    expect(body.length).toBeGreaterThan(3_000_000);
    const bytes = new TextEncoder().encode(body);
    const prepared = await prepareFile({ id: 'h', name: 'K02_color-blocks_v4.html', mime: 'text/html', bytes }, 'CONSIDERED OUTPUT');
    const tight = tightenSendParts(prepared.parts);
    const text = tight.filter((part): part is string => typeof part === 'string').join('\n');
    const media = tight.filter((part) => typeof part !== 'string');
    expect(prepared.delivery).toBe('native');
    expect(text).toContain(marker);
    expect(text).toMatch(/Elided \d+ data: URI payload/i);
    expect(text).toMatch(/data:audio\/mpeg;base64,<elided/);
    expect(text).not.toContain(Buffer.from('voice-Red-').toString('base64').slice(0, 24));
    expect(text.length).toBeLessThan(MAX_STANDALONE_TEXT_CHARS * 2);
    expect(text.length).toBeLessThan(200_000);
    const audioParts = media.filter((part) => typeof part !== 'string' && 'mime' in part && String(part.mime).startsWith('audio/'));
    expect(audioParts.length).toBeGreaterThanOrEqual(8);
  });

  it('attaches a standalone HTML past the prompt budget as a complete text file', async () => {
    stagedPlain.files = [];
    const marker = 'END-OF-HUGE-STANDALONE-HTML';
    const body = `<!DOCTYPE html><html><body>${'<p>block</p>'.repeat(40_000)}<span>${marker}</span></body></html>`;
    expect(body.length).toBeGreaterThan(MAX_STANDALONE_TEXT_CHARS);
    const prepared = await prepareFile({ id: 'h', name: 'huge.html', mime: 'text/html', bytes: new TextEncoder().encode(body) }, 'CONSIDERED OUTPUT');
    const text = gradeText(prepared.parts);
    const staged = stagedPlain.files.find((file) => file.name === 'huge.html');
    expect(prepared.delivery).toBe('native');
    expect(staged?.mime).toBe('text/plain');
    expect(staged?.text.replace(/\n/g, '')).toBe(body);
    expect(staged?.text).toContain(marker);
    expect(staged?.text.split('\n').every((line) => line.length <= 2_000)).toBe(true);
    expect(text).not.toContain(marker);
    expect(text).not.toMatch(/Source truncated at/);
    expect(text).toMatch(/COMPLETE SOURCE/);
    expect(text.length).toBeLessThan(MAX_STANDALONE_TEXT_CHARS);
    expect(prepared.parts.some((part) => typeof part !== 'string' && part.mime === 'text/html')).toBe(false);
    expect(prepared.parts.some((part) => typeof part !== 'string' && part.mime === 'text/plain' && part.kind === 'uri')).toBe(true);
  });

  it('attaches standalone CSS and JS past the prompt budget as complete text files', async () => {
    stagedPlain.files = [];
    const cssMarker = 'END-OF-HUGE-STANDALONE-CSS';
    const jsMarker = 'END-OF-HUGE-STANDALONE-JS';
    const css = `${'div{margin:0}'.repeat(30_000)}\n${cssMarker}`;
    const js = `${'const n=1;'.repeat(40_000)}\n${jsMarker}`;
    expect(css.length).toBeGreaterThan(MAX_STANDALONE_TEXT_CHARS);
    expect(js.length).toBeGreaterThan(MAX_STANDALONE_TEXT_CHARS);
    const cssPrepared = await prepareFile({ id: 'c', name: 'huge.css', mime: 'text/css', bytes: new TextEncoder().encode(css) }, 'CONSIDERED OUTPUT');
    const jsPrepared = await prepareFile({ id: 'j', name: 'huge.js', mime: 'text/javascript', bytes: new TextEncoder().encode(js) }, 'CONSIDERED OUTPUT');
    const cssText = gradeText(cssPrepared.parts);
    const jsText = gradeText(jsPrepared.parts);
    expect(stagedPlain.files.find((file) => file.name === 'huge.css')?.text.replace(/\n/g, '')).toBe(css.replace(/\n/g, ''));
    expect(stagedPlain.files.find((file) => file.name === 'huge.js')?.text.replace(/\n/g, '')).toBe(js.replace(/\n/g, ''));
    expect(stagedPlain.files.find((file) => file.name === 'huge.css')?.text).toContain(cssMarker);
    expect(stagedPlain.files.find((file) => file.name === 'huge.js')?.text).toContain(jsMarker);
    expect(cssText).not.toContain(cssMarker);
    expect(jsText).not.toContain(jsMarker);
    expect(cssText).not.toMatch(/Source truncated at/);
    expect(jsText).not.toMatch(/Source truncated at/);
    expect(cssText).toMatch(/COMPLETE SOURCE/);
    expect(jsText).toMatch(/COMPLETE SOURCE/);
  });

  it('attaches standalone SVG markup past the prompt budget as a complete text file', async () => {
    stagedPlain.files = [];
    const marker = 'END-OF-HUGE-STANDALONE-SVG';
    const body = `<svg xmlns="http://www.w3.org/2000/svg">${'<rect width="1" height="1"/>'.repeat(20_000)}<title>${marker}</title></svg>`;
    expect(body.length).toBeGreaterThan(MAX_STANDALONE_TEXT_CHARS);
    const prepared = await prepareFile({ id: 'v', name: 'huge.svg', mime: 'image/svg+xml', bytes: new TextEncoder().encode(body) }, 'CONSIDERED OUTPUT');
    const text = gradeText(prepared.parts);
    const staged = stagedPlain.files.find((file) => file.name === 'huge.svg');
    expect(staged?.mime).toBe('text/plain');
    expect(staged?.text.replace(/\n/g, '')).toBe(body);
    expect(staged?.text).toContain(marker);
    expect(staged?.text.split('\n').every((line) => line.length <= 2_000)).toBe(true);
    expect(text).not.toContain(marker);
    expect(text).not.toMatch(/SVG markup truncated/);
    expect(text).toMatch(/COMPLETE SOURCE/);
    expect(prepared.parts.some((part) => typeof part !== 'string' && part.mime === 'image/svg+xml')).toBe(false);
  });

  it('still elides data: URI payloads when a standalone HTML is attached whole', async () => {
    stagedPlain.files = [];
    const marker = 'TAIL-AFTER-ELIDED-AUDIO';
    const payload = Buffer.from(`voice-${'x'.repeat(220_000)}`).toString('base64');
    const body = `<!DOCTYPE html><html><body><audio src="data:audio/mpeg;base64,${payload}"></audio>${'<p>block</p>'.repeat(40_000)}<span>${marker}</span></body></html>`;
    expect(body.length).toBeGreaterThan(MAX_STANDALONE_TEXT_CHARS);
    const prepared = await prepareFile({ id: 'h', name: 'voiced.html', mime: 'text/html', bytes: new TextEncoder().encode(body) }, 'CONSIDERED OUTPUT');
    const text = gradeText(prepared.parts);
    const staged = stagedPlain.files.find((file) => file.name === 'voiced.html');
    expect(staged?.text).toContain(marker);
    expect(staged?.text).toMatch(/data:audio\/mpeg;base64,<elided/);
    expect(staged?.text).not.toContain(payload);
    expect(text).not.toContain(payload.slice(0, 24));
    expect(text).toMatch(/COMPLETE SOURCE/);
    expect(text).toMatch(/Elided \d+ data: URI payload/i);
  });

  it('elides data: URIs from CSS inside a site zip as well', async () => {
    const payload = Buffer.from('tiny-font-bytes').toString('base64');
    const css = `@font-face{font-family:X;src:url(data:font/woff2;base64,${payload})}`;
    const zip = new JSZip();
    zip.file('index.html', '<!DOCTYPE html><html><link rel="stylesheet" href="fonts.css"></html>');
    zip.file('fonts.css', css);
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const prepared = await prepareFile({ id: 'z', name: 'site.zip', mime: 'application/zip', bytes }, 'CONSIDERED OUTPUT');
    const text = prepared.parts.filter((part): part is string => typeof part === 'string').join('\n');
    expect(text).toMatch(/data:font\/woff2;base64,<elided/);
    expect(text).not.toContain(payload);
  });

  it('pulls embedded photographs out of a PPTX when there is no page render', async () => {
    const png = Uint8Array.from(
      atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
      (c) => c.charCodeAt(0),
    );
    const zip = new JSZip();
    zip.file('ppt/slides/slide1.xml', '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"></p:sld>');
    zip.file('ppt/media/photo.png', png);
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const images = await officeEmbeddedImages(bytes, 'pptx');
    expect(images).toHaveLength(1);
    expect(images[0]?.name).toBe('photo.png');
    expect(images[0]?.mime).toBe('image/png');
  });
});

describe('sniffMime', () => {
  it('reads an ftyp isom file as video even when the name says png', () => {
    const bytes = new Uint8Array(16);
    new DataView(bytes.buffer).setUint32(0, 16);
    bytes.set([0x66, 0x74, 0x79, 0x70], 4);
    bytes.set([0x69, 0x73, 0x6f, 0x6d], 8);
    expect(sniffMime(bytes)).toBe('video/mp4');
    expect(normaliseMime('maya.png', 'image/png', bytes)).toBe('video/mp4');
  });

  it('keeps a real png signature as a png', () => {
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(sniffMime(bytes)).toBe('image/png');
    expect(normaliseMime('clip.mp4', 'video/mp4', bytes)).toBe('image/png');
  });
});

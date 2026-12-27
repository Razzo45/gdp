import 'server-only';

import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import JSZip from 'jszip';
import { db } from '@/db/client';
import { derivatives, fileFacts } from '@/db/schema';
import { sha256 } from '@/domain/fingerprint';
import { archiveMembersStayStaged, canReuseStagedUri } from '@/domain/jobs';
import { env } from '@/lib/env';
import { getObject, putObject } from '@/lib/storage';
import { describeFileFacts, describeFileFactsAsync, factsCurrent, factsFullyMeasured } from './fileFacts';
import { mediaPart, SEND_TEXT_CHARS, type MediaPart } from './gemini';
import { officeBytesForRender, officeEmbeddedImages, officeManifest, officePreviewKind, officeTextDigest, type OfficeKind, type OfficePreviewKind } from './office';
import { htmlVisualJudgeNote } from './htmlJudgeNote';
import { DESKTOP, HTML_CAPTURE_RECIPE, MAX_PAGE_HEIGHT, MOBILE, screenshotHtml, type HtmlCapture, type HtmlShot } from './htmlShots';
import { MAX_RENDERED_PAGES, rasterizePdfPages } from './pdfPages';

export type { OfficePreviewKind };
export { officePreviewKind };

const OOXML: readonly OfficeKind[] = ['pptx', 'docx', 'xlsx'];
const isOoxml = (kind: OfficePreviewKind): kind is OfficeKind => (OOXML as readonly string[]).includes(kind);

/**
 * Turns a deliverable (golden or AI output, or a task input) into Gemini parts.
 *
 *  - Images, video, audio, PDF and plain text go to the model as-is.
 *  - PPTX/DOCX/XLSX are rendered to PDF once per content hash (LibreOffice,
 *    cached in the private bucket via `app.derivatives`) and the model gets
 *    the PDF *plus* a deterministic manifest read from the OOXML itself
 *    (slide count, aspect ratio, notes, embedded media, fonts). Format facts
 *    are therefore verified against the file, not against a render.
 *  - Without a renderer the manifest and a full text digest are sent and the
 *    label says so, so visual statements are answered No for a stated reason
 *    instead of being guessed.
 *  - ZIP deliverables are expanded into their files (bounded).
 *  - Anything else becomes a notice. The model is never handed bytes it
 *    cannot read and never asked to grade something it did not receive.
 */

export interface SourceFile {
  id: string;
  name: string;
  mime: string;
  bytes: Uint8Array;
}

export type Delivery = 'native' | 'pdf_from_office' | 'text_digest' | 'archive' | 'unsupported';

export interface PreparedFile {
  id: string;
  name: string;
  parts: (string | MediaPart)[];
  /** How the file reached the model. Stored on the rating as evidence. */
  delivery: Delivery;
  sha256: string;
  bytes: number;
}

/** Rebuild a prepared native file from a live Files API handle — no bytes, no upload. `facts` must be the stored measured facts. */
export function preparedFromUri(input: { id: string; name: string; mime: string; sha256: string; size: number; uri: string; role: string; facts: string }): PreparedFile {
  const label = `${input.role}: ${input.name} (id ${input.id})`;
  return {
    id: input.id,
    name: input.name,
    sha256: input.sha256,
    bytes: input.size,
    delivery: 'native',
    parts: [`${label}\n${input.facts}`, { kind: 'uri', mime: input.mime, data: input.uri, label }],
  };
}

/** Measured FILE FACTS from an earlier prepareFile of the same bytes, or null if they must be re-measured. */
export async function storedFileFacts(digest: string): Promise<string | null> {
  try {
    const row = (await db().select({ facts: fileFacts.facts }).from(fileFacts).where(eq(fileFacts.sha256, digest)).limit(1))[0];
    return row?.facts && factsCurrent(row.facts) ? row.facts : null;
  } catch {
    return null;
  }
}

async function rememberFileFacts(digest: string, facts: string): Promise<void> {
  if (!factsFullyMeasured(facts)) return;
  try {
    await db().insert(fileFacts).values({ sha256: digest, facts }).onConflictDoUpdate({ target: fileFacts.sha256, set: { facts } });
  } catch {
    /* cache only — a miss makes the next re-run read the bytes again */
  }
}

export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_TEXT_CHARS = 40_000;
/** Soft cap on total unpacked archive payload. No per-entry count limit — site zips often put HTML/JS after dozens of assets alphabetically. */
const MAX_ARCHIVE_BYTES = 300 * 1024 * 1024;
/**
 * Soft cap on UTF-8 source chars copied into one grade prompt from a site zip.
 * Full HTML/CSS/JS in the prompt blew past Gemini's ~1M input-token limit
 * (~2.4M tokens seen). A member that does not fit is uploaded as text/plain —
 * never text/html, which makes Gemini report "truncated HTML" — and the prompt
 * only points at that file. A line longer than SOURCE_FOLD_CHARS is wrapped
 * there; those newlines are not source. Screenshots and images stay on the
 * existing URI path.
 */
export const MAX_ARCHIVE_TEXT_CHARS = 280_000;
/** Per archive member. */
export const MAX_ARCHIVE_MEMBER_TEXT_CHARS = MAX_TEXT_CHARS;
/**
 * Gemini quotes a normal HTML file and invents characters from a minified
 * library uploaded as one enormous line. Fold only those long lines before the
 * text/plain upload. The added newlines are not source; the note tells the model
 * to omit them when quoting.
 */
export const SOURCE_FOLD_CHARS = 2_000;
/**
 * Standalone text/HTML/CSS/JS (not inside a zip) previously had no budget and
 * could dump multi-MB base64 data-URIs into every grade call (~2.45M tokens).
 * The prompt budget stays. HTML, CSS, JS, and SVG that do not fit are attached
 * whole as text/plain, the same way an oversized zip member is. The attached
 * file still counts toward the model input limit. data: URI payloads stay elided.
 */
export const MAX_STANDALONE_TEXT_CHARS = MAX_ARCHIVE_TEXT_CHARS;

const NATIVE_MIME = /^(image\/(png|jpe?g|webp|heic|heif|gif)|video\/|audio\/|application\/pdf|text\/)/;
const EXT_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', heif: 'image/heif', svg: 'image/svg+xml',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', json: 'text/plain', srt: 'text/plain',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  zip: 'application/zip',
};

const ZIP_MIME = /^(application\/(zip|x-zip-compressed|x-zip)|multipart\/x-zip)$/;
const FONT_MIME = /^(font\/|application\/(font-woff2?|vnd\.ms-fontobject|x-font-))/;

function fourcc(bytes: Uint8Array, offset: number): string {
  if (bytes.byteLength < offset + 4) return '';
  return String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
}

/** ISO BMFF. HEIC and M4A share the ftyp box with MP4, so the brand picks the type. */
function isoMime(bytes: Uint8Array): string | null {
  if (fourcc(bytes, 4) !== 'ftyp') return null;
  const brand = fourcc(bytes, 8).toLowerCase();
  if (brand === 'qt  ') return 'video/quicktime';
  if (/^(heic|heix|hevc|hevx|mif1|msf1)$/.test(brand)) return 'image/heic';
  if (/^(m4a |m4b |m4p )$/.test(brand)) return 'audio/mp4';
  return 'video/mp4';
}

/** Trust the bytes when the filename or declared type disagrees with the container. */
export function sniffMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 3) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.byteLength >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.byteLength >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return isoMime(bytes);
}

export function normaliseMime(name: string, mime: string, bytes?: Uint8Array): string {
  const sniffed = bytes ? sniffMime(bytes) : null;
  if (sniffed) return sniffed;
  const clean = mime.toLowerCase().split(';')[0]?.trim() ?? '';
  if (clean && clean !== 'application/octet-stream' && clean !== 'binary/octet-stream') return clean;
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  return EXT_MIME[ext] || 'application/octet-stream';
}

export async function prepareFile(
  file: SourceFile,
  role: string,
  depth = 0,
  siblings: { name: string; bytes: Uint8Array }[] = [],
  opts?: { stage?: boolean; textLimit?: number; stageSourceOverflow?: boolean },
): Promise<PreparedFile> {
  const digest = sha256(file.bytes);
  const mime = normaliseMime(file.name, file.mime, file.bytes);
  const label = `${role}: ${file.name} (id ${file.id})`;
  const base = { id: file.id, name: file.name, sha256: digest, bytes: file.bytes.byteLength };
  const stage = opts?.stage;
  const textLimit = opts?.textLimit;
  const stageSourceOverflow = opts?.stageSourceOverflow === true;

  if (file.bytes.byteLength === 0) {
    return { ...base, delivery: 'unsupported', parts: [`${label}\nNOT ATTACHED: the file is empty.`] };
  }
  if (file.bytes.byteLength > MAX_FILE_BYTES) {
    return { ...base, delivery: 'unsupported', parts: [`${label}\nNOT ATTACHED: file is ${mb(file.bytes.byteLength)} MB, above the ${mb(MAX_FILE_BYTES)} MB grading limit.`] };
  }

  const facts = await describeFileFactsAsync({ name: file.name, mime, size: file.bytes.byteLength, bytes: file.bytes });
  if (canReuseStagedUri(mime, file.name)) await rememberFileFacts(digest, facts);

  if (mime === 'image/svg+xml' || /\.svg$/i.test(file.name)) {
    // Gemini rejects image/svg+xml as media (inline or Files API URI) with
    // INVALID_ARGUMENT / "empty, corrupted, or malformed". Always send markup
    // as text — split across SEND_TEXT_CHARS parts like HTML/CSS.
    const raw = Buffer.from(file.bytes).toString('utf8');
    const budget = typeof textLimit === 'number' && textLimit >= 0 ? textLimit : MAX_STANDALONE_TEXT_CHARS;
    if (raw.length > budget) {
      const folded = foldLongSourceLines(raw);
      const attached = await completeSourceMediaPart(file, folded.text, label);
      const note = completeSourceNote(file.name, raw.length, raw.length, '', folded.folded);
      return {
        ...base,
        delivery: 'text_digest',
        parts: [`${label}\n${facts}\nSVG markup is not sent as image/svg+xml. ${note}`, attached],
      };
    }
    const note = `SVG markup (${raw.length} chars, not rasterised). Gemini cannot accept image/svg+xml as media; read the markup or a PNG/PDF sibling.`;
    if (raw.length > SEND_TEXT_CHARS) {
      return { ...base, delivery: 'text_digest', parts: [`${label}\n${facts}\n${note}`, ...sourceFileParts(file.name, raw)] };
    }
    return { ...base, delivery: 'text_digest', parts: [`${label}\n${facts}\n${note}\n--- markup ---\n${raw}\n--- end ---`] };
  }

  if (NATIVE_MIME.test(mime) || /^(application\/(javascript|x-javascript|json))$/.test(mime)) {
    if (mime.startsWith('text/') || /javascript|\/json$/.test(mime)) {
      const raw = Buffer.from(file.bytes).toString('utf8');
      const html = mime === 'text/html' || /\.html?$/i.test(file.name);
      const css = mime === 'text/css' || /\.css$/i.test(file.name);
      const script = /(?:java|ecma)script/.test(mime) || /\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(file.name);
      const gradedSource = html || css || script;
      // Embedded data: URIs (esp. base64 audio in a self-contained HTML) used to
      // be split into the grade prompt verbatim and blow past Gemini's ~1M input
      // limit (~2.45M tokens on a ~3.7MB color-page golden). Elide payloads in
      // HTML/CSS for every preparer caller (golden, stability, reassess, archive
      // members); stage audio/image bytes as real MediaParts instead.
      const elided = html || css ? elideDataUris(raw) : { text: raw, embeds: [] as EmbeddedDataUri[], elidedCount: 0 };
      const source = elided.text;
      const budget = typeof textLimit === 'number' && textLimit >= 0 ? textLimit : MAX_STANDALONE_TEXT_CHARS;
      const limited = Math.min(budget, source.length);
      const text = limited < source.length ? source.slice(0, limited) : source;
      const clipped = limited < source.length;
      // tightenSendParts clips every string to 12k. A URI/inline HTML part is
      // not prompt text — Gemini then reports "truncated HTML" / "styles.css
      // was not attached" while other seats quote the same files. Split the
      // source across 12k text parts so the kept source is in the prompt.
      const elideNote =
        elided.elidedCount > 0
          ? ` Elided ${elided.elidedCount} data: URI payload(s) from source text so base64 cannot blow the model token limit; audio/image payloads are attached as separate media parts when possible.`
          : '';
      const embedParts = await embeddedDataUriParts(elided.embeds, file.name, label, stage);
      // HTML, CSS, and JS that do not fit the prompt budget are a text/plain file,
      // including a standalone golden. A text/html URI or inline HTML part is not
      // prompt text and makes Gemini report "truncated HTML" / "styles.css was not attached".
      // The attached file still counts toward the model input limit.
      if ((stageSourceOverflow || gradedSource) && source.length > budget) {
        const folded = foldLongSourceLines(source);
        const attached = await completeSourceMediaPart(file, folded.text, label);
        const note = completeSourceNote(file.name, source.length, raw.length, elideNote, folded.folded);
        if (html) {
          const render = await htmlRenderAttachment(file, digest, siblings, label, stage);
          return {
            ...base,
            delivery: 'native',
            parts: [`${label}\n${facts}\nHTML ${note}\n${render.note}`, attached, ...embedParts, ...render.parts],
          };
        }
        return { ...base, delivery: 'native', parts: [`${label}\n${facts}\n${note}`, attached, ...embedParts] };
      }
      const clipNote = clipped
        ? `Source truncated at ${limited} of ${source.length} chars for the grade prompt (original file ${raw.length} chars). Prefer screenshots and FILE FACTS for visual claims. Do not invent that this file was not attached.${elideNote}`
        : `Source follows (${source.length} chars${elided.elidedCount ? ` after eliding ${elided.elidedCount} data: URI payload(s)` : ''} from ${raw.length} char file), split across parts so the 12k send clip cannot cut it. Do not say this file was truncated or not attached.${elideNote}`;
      if (html) {
        const render = await htmlRenderAttachment(file, digest, siblings, label, stage);
        return {
          ...base,
          delivery: 'native',
          parts: [`${label}\n${facts}\nHTML ${clipNote}\n${render.note}`, ...sourceFileParts(file.name, text), ...embedParts, ...render.parts],
        };
      }
      if (text.length > SEND_TEXT_CHARS || clipped || embedParts.length > 0) {
        return {
          ...base,
          delivery: 'native',
          parts: [`${label}\n${facts}\n${file.name} ${clipNote}`, ...sourceFileParts(file.name, text), ...embedParts],
        };
      }
      return { ...base, delivery: 'native', parts: [`${label}\n${facts}\n--- file text (${text.length} chars) ---\n${text}\n--- end ---`] };
    }
    return { ...base, delivery: 'native', parts: [`${label}\n${facts}`, await mediaPart({ bytes: file.bytes, mime, sha256: digest, name: file.name, label, stage })] };
  }

  const office = officePreviewKind(file.name, mime);
  if (office) return prepareOffice(file, office, label, base);

  if (ZIP_MIME.test(mime) || /\.zip$/i.test(file.name)) {
    if (depth > 0) return { ...base, delivery: 'unsupported', parts: [`${label}\nNOT ATTACHED: nested archives are not expanded.`] };
    return prepareArchive(file, role, label, base);
  }

  if (FONT_MIME.test(mime) || /\.(woff2?|ttf|otf|eot)$/i.test(file.name)) {
    return {
      ...base,
      delivery: 'text_digest',
      parts: [`${label}\n${facts}\nFont file present in the archive. Judge whether it is used from the HTML/CSS and the screenshots; do not answer No only because the font bytes were not attached.`],
    };
  }

  return {
    ...base,
    delivery: 'unsupported',
    parts: [
      depth > 0
        ? `${label}\nPresent in the archive (${mime}). Not a format the grader reads as its own file; use the archive listing, HTML/CSS and screenshots.`
        : `${label}\nNOT ATTACHED: ${mime} is not a format the grader can read. Statements that depend on its content must be answered No, with that reason as evidence.`,
    ],
  };
}

/* ─────────────────────────────────────────────── Office ── */

async function prepareOffice(file: SourceFile, kind: OfficePreviewKind, label: string, base: Omit<PreparedFile, 'parts' | 'delivery'>): Promise<PreparedFile> {
  const ooxml = isOoxml(kind);
  const [manifest, pdf, text] = await Promise.all([
    ooxml ? officeManifest(file.bytes, kind).catch(() => null) : Promise.resolve(null),
    renderedPdf(file.bytes, base.sha256, kind),
    ooxml ? officeTextDigest(file.bytes, kind).catch(() => '') : Promise.resolve(''),
  ]);
  const measured = describeFileFacts({ name: file.name, mime: file.mime, size: file.bytes.byteLength });
  const facts = `\n${measured}${manifest ? `\n${manifest}` : ''}`;
  const digest = text ? `\n--- text digest ---\n${clip(text, 2_000)}\n--- end ---` : '';

  if (pdf) {
    const pages = await rasterizePdfPages(pdf).catch(() => []);
    if (pages.length > 0) {
      const unit = kind === 'pptx' || kind === 'ppt' ? 'slide' : 'page';
      const extra = pages.length === MAX_RENDERED_PAGES ? ` First ${MAX_RENDERED_PAGES} ${unit}s only.` : '';
      const pageParts = await Promise.all(
        pages.map((page) =>
          mediaPart({
            bytes: page.bytes,
            mime: page.mime,
            sha256: sha256(page.bytes),
            name: `${file.name.replace(/\.[a-z0-9]+$/i, '')}-${unit}-${page.index}.jpg`,
            label: `${label} — ${unit} ${page.index} of ${pages.length}`,
          }),
        ),
      );
      return {
        ...base,
        delivery: 'pdf_from_office',
        parts: [
          `${label}${facts}\nThe deliverable is a ${kind.toUpperCase()} file. The ${pages.length} JPEG image(s) below are rendered ${unit} stills of that file — they are not the deliverable format. FILE FACTS decide kind, ${unit} count, packaged size, and whether embedded pictures are stretched. Inspect each still for layout, colour, typography and photographs. Stills may crop instead of stretch; FILE FACTS Pictures lines are authoritative for stretch/squash. Animations, transitions and embedded video are not in the stills.${extra}${digest}`,
          ...pageParts,
          await mediaPart({ bytes: pdf, mime: 'application/pdf', sha256: sha256(pdf), name: file.name.replace(/\.[a-z0-9]+$/i, '.pdf'), label: `${label} — PDF render of the ${kind.toUpperCase()}` }),
        ],
      };
    }
    return {
      ...base,
      delivery: 'pdf_from_office',
      parts: [
        `${label}${facts}\nThe deliverable is attached below as a PDF render of the ${kind.toUpperCase()}. Animations, transitions and embedded video are not visible in the render; use FILE FACTS and the text digest for them.${digest}`,
        await mediaPart({ bytes: pdf, mime: 'application/pdf', sha256: sha256(pdf), name: file.name.replace(/\.[a-z0-9]+$/i, '.pdf'), label: `${label} — PDF render` }),
      ],
    };
  }

  const embedded = ooxml ? await officeEmbeddedImages(file.bytes, kind).catch(() => []) : [];
  const imageParts = await Promise.all(
    embedded.map((img, i) =>
      mediaPart({
        bytes: img.bytes,
        mime: img.mime,
        sha256: sha256(img.bytes),
        name: img.name,
        label: `${label} — embedded ${img.name} (${i + 1}/${embedded.length})`,
      }),
    ),
  );
  const renderNote = embedded.length
    ? `NO FULL-PAGE RENDER: LibreOffice did not produce a PDF. ${embedded.length} embedded image(s) from the package are attached. FILE FACTS are authoritative for counts, fonts, aspect and media presence. Judge photograph/asset claims from the attached images. Only answer No with "no render available" for slide-level layout, spacing or typography you cannot see.`
    : `NO RENDER AVAILABLE: only the text content below was extracted. Visual statements that need a page layout, colour or typography appearance cannot be verified and must be answered No with evidence "no render available". FILE FACTS still support format counts and embedded-media presence.`;

  return {
    ...base,
    delivery: 'text_digest',
    parts: [
      `${label}${facts}\n${renderNote}${digest || '\n--- text digest ---\n(the package could not be read)\n--- end ---'}`,
      ...imageParts,
    ],
  };
}

const RENDER_TOOL = 'libreoffice-pdf-v1';
const HTML_SHOT_TOOL = 'chromium-shot-v3';
const HTML_SHOT_VIEWS = ['desktop', 'desktop-after', 'desktop-later', 'mobile', 'mobile-after', 'mobile-later'] as const;

/** Desktop and phone screenshots of an HTML deliverable, taken at most once per content (page plus archive siblings). */
async function htmlRenderAttachment(
  file: SourceFile,
  digest: string,
  siblings: { name: string; bytes: Uint8Array }[],
  label: string,
  stage: boolean | undefined,
): Promise<{ note: string; parts: MediaPart[] }> {
  const capture = await htmlScreenshots(file, digest, siblings).catch(() => ({ shots: [], usedPage: false, laterFrames: false, observation: '' }));
  const parts = await Promise.all(
    capture.shots.map((shot) =>
      mediaPart({
        bytes: shot.bytes,
        mime: shot.mime,
        sha256: sha256(shot.bytes),
        name: `${file.name.replace(/\.[a-z0-9]+$/i, '')}-${shot.view}.jpg`,
        label: `${label} — ${htmlShotLabel(shot.view)}`,
        stage,
      }),
    ),
  );
  const note = htmlVisualJudgeNote({
    hasScreenshots: capture.shots.length > 0,
    views: capture.shots.length
      ? capture.shots
          .map((shot) => htmlShotLabel(shot.view))
          .join('; ')
      : undefined,
    usedPage: capture.usedPage,
    laterFrames: capture.laterFrames,
    observation: capture.observation,
  });
  return { note, parts };
}

function htmlShotLabel(view: HtmlShot['view']): string {
  const phone = view.startsWith('mobile');
  const size = phone ? `phone ${MOBILE.width}px wide, first screen` : `desktop ${DESKTOP.width}px wide, full page up to ${MAX_PAGE_HEIGHT}px tall`;
  if (view.endsWith('-later')) return `${size}, later playback frame`;
  if (view.endsWith('-after')) return `${size}, after using the page`;
  return `${size}, opening view`;
}

function captureFromShots(shots: HtmlShot[], observation = ''): HtmlCapture {
  return {
    shots,
    usedPage: shots.some((shot) => shot.view.endsWith('-after')),
    laterFrames: shots.some((shot) => shot.view.endsWith('-later')),
    observation,
  };
}

async function htmlScreenshots(file: SourceFile, digest: string, siblings: { name: string; bytes: Uint8Array }[]): Promise<HtmlCapture> {
  const siblingKey = siblings.length ? siblings.map((row) => `${row.name}:${sha256(row.bytes)}`).sort().join('\n') : '';
  const key = sha256([HTML_CAPTURE_RECIPE, digest, siblingKey].join('\n'));
  const database = db();
  const cached = await database.select().from(derivatives).where(and(eq(derivatives.sourceSha256, key), inArray(derivatives.kind, [...HTML_SHOT_VIEWS.map((view) => `html-${view}`), 'html-runtime'])));
  if (cached.some((row) => row.kind === 'html-desktop') && cached.some((row) => row.kind === 'html-mobile')) {
    const stored = await Promise.all(
      cached
        .filter((row) => row.kind !== 'html-runtime')
        .map(async (row) => {
          const bytes = await getObject(row.storagePath);
          return bytes && sha256(bytes) === row.sha256 ? { view: row.kind.replace('html-', '') as HtmlShot['view'], mime: 'image/jpeg' as const, bytes } : null;
        }),
    );
    const usable = stored.filter((shot): shot is HtmlShot => shot !== null);
    const runtime = cached.find((row) => row.kind === 'html-runtime');
    const runtimeBytes = runtime ? await getObject(runtime.storagePath) : null;
    const observation = runtimeBytes && runtime && sha256(runtimeBytes) === runtime.sha256 ? Buffer.from(runtimeBytes).toString('utf8') : '';
    if (usable.length === stored.length && usable.length > 0) {
      return captureFromShots(
        HTML_SHOT_VIEWS.flatMap((view) => usable.filter((shot) => shot.view === view)),
        observation,
      );
    }
  }

  const capture = await screenshotHtml({ name: file.name, bytes: file.bytes, siblings });
  for (const shot of capture.shots) {
    const path = `derivatives/${key}-${shot.view}.jpg`;
    await putObject(path, shot.bytes, shot.mime);
    const row = { storagePath: path, mime: shot.mime, size: shot.bytes.byteLength, sha256: sha256(shot.bytes), tool: HTML_SHOT_TOOL };
    await database
      .insert(derivatives)
      .values({ sourceSha256: key, kind: `html-${shot.view}`, ...row })
      .onConflictDoUpdate({ target: [derivatives.sourceSha256, derivatives.kind], set: row });
  }
  if (capture.observation) {
    const bytes = new TextEncoder().encode(capture.observation);
    const path = `derivatives/${key}-runtime.txt`;
    await putObject(path, bytes, 'text/plain');
    const row = { storagePath: path, mime: 'text/plain', size: bytes.byteLength, sha256: sha256(bytes), tool: HTML_SHOT_TOOL };
    await database
      .insert(derivatives)
      .values({ sourceSha256: key, kind: 'html-runtime', ...row })
      .onConflictDoUpdate({ target: [derivatives.sourceSha256, derivatives.kind], set: row });
  }
  return capture;
}

/** PDF render of an Office file, converted at most once per source hash. */
/** PDF render of an Office file, converted at most once per source hash. Used by the grader and the on-page viewer. */
export async function officePreviewPdf(bytes: Uint8Array, sourceSha: string, kind: OfficePreviewKind): Promise<Uint8Array | null> {
  return renderedPdf(bytes, sourceSha, kind);
}

async function renderedPdf(bytes: Uint8Array, sourceSha: string, kind: OfficePreviewKind): Promise<Uint8Array | null> {
  const database = db();
  const cached = (
    await database
      .select()
      .from(derivatives)
      .where(and(eq(derivatives.sourceSha256, sourceSha), eq(derivatives.kind, 'pdf')))
      .limit(1)
  )[0];
  if (cached) {
    const stored = await getObject(cached.storagePath);
    if (stored && sha256(stored) === cached.sha256) return stored;
    await database.delete(derivatives).where(and(eq(derivatives.sourceSha256, sourceSha), eq(derivatives.kind, 'pdf')));
  }

  const pdf = await convertWithLibreOffice(bytes, kind);
  if (!pdf) return null;
  const path = `derivatives/${sourceSha}.pdf`;
  await putObject(path, pdf, 'application/pdf');
  await database
    .insert(derivatives)
    .values({ sourceSha256: sourceSha, kind: 'pdf', storagePath: path, mime: 'application/pdf', size: pdf.byteLength, sha256: sha256(pdf), tool: RENDER_TOOL })
    .onConflictDoUpdate({ target: [derivatives.sourceSha256, derivatives.kind], set: { storagePath: path, size: pdf.byteLength, sha256: sha256(pdf), tool: RENDER_TOOL } });
  return pdf;
}

/* ─────────────────────────────────────────── LibreOffice ── */

let libreOffice: Promise<string | null> | null = null;
let conversionsActive = 0;
const conversionQueue: (() => void)[] = [];
const MAX_CONVERSIONS = 2;

function windowsSofficeCandidates(): string[] {
  if (process.platform !== 'win32') return [];
  const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], 'C:\\Program Files', 'C:\\Program Files (x86)'];
  return [...new Set(roots.filter(Boolean))].map((root) => join(root!, 'LibreOffice', 'program', 'soffice.exe'));
}

function fileUrl(path: string): string {
  const unix = path.replace(/\\/g, '/');
  return unix.startsWith('/') ? `file://${unix}` : `file:///${unix}`;
}

function libreOfficeBinary(): Promise<string | null> {
  libreOffice ??= (async () => {
    const configured = env().LIBREOFFICE_BIN;
    const bins = configured ? [configured] : ['soffice', 'soffice.exe', 'libreoffice', ...windowsSofficeCandidates()];
    for (const bin of bins) {
      const ok = await new Promise<boolean>((resolve) => {
        const child = spawn(bin, ['--version'], { stdio: 'ignore' });
        child.once('error', () => resolve(false));
        child.once('exit', (code) => resolve(code === 0));
      });
      if (ok) return bin;
    }
    return null;
  })();
  return libreOffice;
}

export async function rendererAvailable(): Promise<boolean> {
  return (await libreOfficeBinary()) !== null;
}

async function convertWithLibreOffice(bytes: Uint8Array, kind: OfficePreviewKind): Promise<Uint8Array | null> {
  const bin = await libreOfficeBinary();
  if (!bin) return null;
  if (conversionsActive >= MAX_CONVERSIONS) await new Promise<void>((resolve) => conversionQueue.push(resolve));
  conversionsActive += 1;
  const dir = await mkdtemp(join(tmpdir(), 'gdp-office-'));
  try {
    const input = join(dir, `source.${kind}`);
    const renderBytes = isOoxml(kind) ? await officeBytesForRender(bytes).catch(() => bytes) : bytes;
    await writeFile(input, renderBytes);
    const profile = `${fileUrl(join(dir, 'profile'))}`;
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(/* turbopackIgnore: true */ bin, ['--headless', '--norestore', '--nologo', `-env:UserInstallation=${profile}`, '--convert-to', 'pdf', '--outdir', dir, input], { stdio: 'ignore' });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(false);
      }, 180_000);
      child.once('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    if (!ok) return null;
    const named = await readFile(join(dir, 'source.pdf')).catch(() => null);
    if (named && named.byteLength > 0) return new Uint8Array(named);
    const found = (await readdir(dir)).find((name) => name.toLowerCase().endsWith('.pdf'));
    if (!found) return null;
    const pdf = await readFile(join(dir, found)).catch(() => null);
    return pdf && pdf.byteLength > 0 ? new Uint8Array(pdf) : null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    conversionsActive -= 1;
    conversionQueue.shift()?.();
  }
}

/* ─────────────────────────────────────────────── Archives ── */

function archiveMemberKind(name: string): 'html' | 'css' | 'script' | 'json' | 'text' | 'image' | 'font' | 'skip' | 'other' {
  const base = name.split('/').pop() ?? name;
  if (/(^|\/)(node_modules|bower_components|\.git)(\/|$)/i.test(name)) return 'skip';
  if (/\.(map|lock)$/i.test(base) || /(^|\/)(package-lock|yarn\.lock|pnpm-lock|composer\.lock)(\.|$)/i.test(base)) return 'skip';
  if (/\.html?$/i.test(base)) return 'html';
  if (/\.css$/i.test(base)) return 'css';
  if (/\.(js|mjs|cjs|jsx|ts|tsx)$/i.test(base)) return 'script';
  if (/\.json$/i.test(base)) return 'json';
  if (/\.(txt|md|csv|tsv|srt|svg)$/i.test(base)) return 'text';
  if (/\.(png|jpe?g|webp|gif|heic|heif)$/i.test(base)) return 'image';
  if (/\.(woff2?|ttf|otf|eot)$/i.test(base)) return 'font';
  return 'other';
}

function archiveAttachOrder(kind: ReturnType<typeof archiveMemberKind>): number {
  switch (kind) {
    case 'html':
      return 0;
    case 'css':
      return 1;
    case 'script':
      return 2;
    case 'json':
      return 3;
    case 'text':
      return 4;
    case 'image':
      return 5;
    case 'font':
      return 6;
    case 'other':
      return 7;
    case 'skip':
      return 8;
  }
}

function isArchiveTextKind(kind: ReturnType<typeof archiveMemberKind>): boolean {
  return kind === 'html' || kind === 'css' || kind === 'script' || kind === 'json' || kind === 'text';
}

async function prepareArchive(file: SourceFile, role: string, label: string, base: Omit<PreparedFile, 'parts' | 'delivery'>): Promise<PreparedFile> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(file.bytes);
  } catch {
    return { ...base, delivery: 'unsupported', parts: [`${label}\nNOT ATTACHED: the archive could not be opened.`] };
  }
  const entries = Object.values(zip.files)
    .filter((e) => !e.dir && !/(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)/.test(e.name) && !e.name.split('/').pop()?.startsWith('.'))
    .sort((a, b) => {
      const order = archiveAttachOrder(archiveMemberKind(a.name)) - archiveAttachOrder(archiveMemberKind(b.name));
      return order !== 0 ? order : a.name.localeCompare(b.name);
    });
  const listing = Object.values(zip.files)
    .filter((e) => !e.dir && !/(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db)/.test(e.name) && !e.name.split('/').pop()?.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => `  - ${e.name}`)
    .join('\n');
  const parts: (string | MediaPart)[] = [
    `${label}\n${describeFileFacts({ name: file.name, mime: file.mime, size: file.bytes.byteLength })}\nARCHIVE with ${entries.length} file(s):\n${listing || '  (empty)'}\nSource text copied into this grade prompt is capped at ${MAX_ARCHIVE_TEXT_CHARS} chars so the request fits the model. A larger HTML, CSS, or JS file is attached whole as a text file; read that file for every character. Screenshots and FILE FACTS still attach.`,
  ];
  let budget = MAX_ARCHIVE_BYTES;
  let textBudget = MAX_ARCHIVE_TEXT_CHARS;
  const loaded: { name: string; bytes: Uint8Array; kind: ReturnType<typeof archiveMemberKind> }[] = [];
  for (const entry of entries) {
    const kind = archiveMemberKind(entry.name);
    if (kind === 'skip') {
      parts.push(`${entry.name}: NOT ATTACHED, node_modules / lockfile / map skipped to keep the grade prompt under the model token limit.`);
      continue;
    }
    const bytes = new Uint8Array(await entry.async('uint8array'));
    if (bytes.byteLength > budget) {
      parts.push(`${entry.name}: NOT ATTACHED, archive byte budget exhausted.`);
      continue;
    }
    budget -= bytes.byteLength;
    loaded.push({ name: entry.name, bytes, kind });
  }
  const stage = archiveMembersStayStaged(file.bytes.byteLength);
  for (const entry of loaded) {
    const siblings = entry.kind === 'html' ? loaded.filter((row) => row !== entry) : [];
    const textKind = isArchiveTextKind(entry.kind);
    let memberLimit: number | undefined;
    let stageSourceOverflow = false;
    if (textKind) {
      const decoded = Buffer.from(entry.bytes).toString('utf8');
      const measured = entry.kind === 'html' || entry.kind === 'css' ? elideDataUris(decoded).text : decoded;
      memberLimit = Math.min(MAX_ARCHIVE_MEMBER_TEXT_CHARS, Math.max(0, textBudget));
      const fitsInline = measured.length > 0 && measured.length <= memberLimit;
      stageSourceOverflow = measured.length > memberLimit;
      if (fitsInline) textBudget -= measured.length;
    }
    const inner = await prepareFile(
      { id: `${file.id}/${entry.name}`, name: entry.name, mime: '', bytes: entry.bytes },
      `${role} (inside ${file.name})`,
      1,
      siblings,
      { stage, textLimit: textKind ? (stageSourceOverflow ? 0 : memberLimit) : undefined, stageSourceOverflow },
    );
    parts.push(...inner.parts);
  }
  return { ...base, delivery: 'archive', parts };
}

/* ─────────────────────────────────────────────── helpers ── */

const mb = (n: number) => Math.round(n / 1_048_576);
const clip = (text: string, limit = MAX_TEXT_CHARS) => (text.length > limit ? `${text.slice(0, limit)}\n…(truncated at ${limit} chars)` : text);

export interface EmbeddedDataUri {
  mime: string;
  bytes: Uint8Array;
  /** 1-based index among elided data: URIs in the source. */
  index: number;
  b64Chars: number;
}

/** Stop at quote / paren / whitespace so one greedy match cannot swallow every embed in the file. */
const DATA_URI_RE = /data:((?:[a-z0-9!#$&\-^_.]+)\/(?:[a-z0-9!#$&\-^_.]+))?(?:;charset=[^;,]*)?(;base64)?,([A-Za-z0-9+/=]+)/gi;

/**
 * Strip base64 (and plain) data: URI payloads from HTML/CSS source text.
 * Keeps a short placeholder so the model still sees that embedding existed.
 * Decodable audio/image payloads are returned for separate MediaPart attach.
 */
export function elideDataUris(source: string): { text: string; embeds: EmbeddedDataUri[]; elidedCount: number } {
  const embeds: EmbeddedDataUri[] = [];
  let elidedCount = 0;
  const text = source.replace(DATA_URI_RE, (_full, mimeRaw: string | undefined, base64Flag: string | undefined, payload: string) => {
    elidedCount += 1;
    const mime = (mimeRaw || 'application/octet-stream').toLowerCase();
    const compact = payload;
    const b64Chars = compact.length;
    const isBase64 = Boolean(base64Flag) || (compact.length > 32 && /^[A-Za-z0-9+/]+=*$/.test(compact.slice(0, Math.min(64, compact.length))));
    let bytes = new Uint8Array();
    if (isBase64 && compact.length > 0) {
      try {
        bytes = Uint8Array.from(Buffer.from(compact, 'base64'));
      } catch {
        bytes = new Uint8Array();
      }
    }
    const index = elidedCount;
    if (bytes.byteLength > 0 && (/^(audio|image)\//.test(mime) || mime === 'application/ogg')) {
      embeds.push({ mime, bytes, index, b64Chars });
    }
    return `data:${mime};base64,<elided ${b64Chars || payload.length} chars (~${bytes.byteLength || Math.floor(((b64Chars || payload.length) * 3) / 4)} bytes) embed #${index}>`;
  });
  return { text, embeds, elidedCount };
}

async function embeddedDataUriParts(
  embeds: EmbeddedDataUri[],
  parentName: string,
  label: string,
  stage: boolean | undefined,
): Promise<(string | MediaPart)[]> {
  const parts: (string | MediaPart)[] = [];
  const base = parentName.replace(/\.[a-z0-9]+$/i, '') || parentName;
  const extFor = (mime: string) => {
    if (mime === 'audio/mpeg' || mime === 'audio/mp3') return 'mp3';
    if (mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave') return 'wav';
    if (mime === 'audio/mp4' || mime === 'audio/m4a' || mime === 'audio/aac') return 'm4a';
    if (mime === 'audio/ogg' || mime === 'application/ogg') return 'ogg';
    if (mime === 'image/png') return 'png';
    if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpg';
    if (mime === 'image/webp') return 'webp';
    if (mime === 'image/gif') return 'gif';
    return 'bin';
  };
  for (const embed of embeds) {
    if (!/^(audio|image)\//.test(embed.mime) && embed.mime !== 'application/ogg') continue;
    const mime = embed.mime === 'application/ogg' ? 'audio/ogg' : embed.mime;
    const name = `${base}-embed-${embed.index}.${extFor(mime)}`;
    const embedLabel = `${label} — embedded ${mime} #${embed.index} (${embed.bytes.byteLength} bytes; elided from source text)`;
    parts.push(
      await mediaPart({
        bytes: embed.bytes,
        mime,
        sha256: sha256(embed.bytes),
        name,
        label: embedLabel,
        stage: stage ?? /^(audio|video)\//.test(mime),
      }),
    );
  }
  return parts;
}

/** Break a line Gemini cannot quote. Real newlines stay. Added breaks are not source. */
function foldLongSourceLines(source: string): { text: string; folded: boolean } {
  let folded = false;
  const text = source.split('\n').map((line) => {
    if (line.length <= SOURCE_FOLD_CHARS) return line;
    folded = true;
    const parts: string[] = [];
    for (let i = 0; i < line.length; i += SOURCE_FOLD_CHARS) parts.push(line.slice(i, i + SOURCE_FOLD_CHARS));
    return parts.join('\n');
  }).join('\n');
  return { text, folded };
}

/** Whole source as a plain-text file. The display name is forced to .txt so Gemini does not type it as HTML. */
async function completeSourceMediaPart(file: SourceFile, source: string, label: string): Promise<MediaPart> {
  const bytes = Buffer.from(source, 'utf8');
  return mediaPart({
    bytes,
    mime: 'text/plain',
    sha256: sha256(bytes),
    name: file.name,
    label: `${label} — complete source as text (${source.length} chars)`,
    stage: true,
  });
}

function completeSourceNote(name: string, chars: number, rawChars: number, elideNote: string, folded: boolean): string {
  const size = chars === rawChars ? `${chars} characters` : `${chars} characters of source after eliding data: URI payloads from a ${rawChars} character file`;
  const foldNote = folded
    ? ` Lines longer than ${SOURCE_FOLD_CHARS} characters were wrapped with a newline so they can be read. Those added newlines are not in the original file. When you quote, join the wrapped lines and omit the added newlines. Copy the characters after an exact anchor from this file. Do not finish an identifier or a function name from memory.`
    : '';
  return `${name}: COMPLETE SOURCE is the attached text file (${size}). Read every character of that file.${foldNote} It is the full source of ${name}, not an HTML render and not an excerpt. Do not say this file was truncated or not attached.${elideNote}`;
}

/** One prompt string per slice, each ≤ SEND_TEXT_CHARS, so tightenSendParts cannot drop the tail. */
function sourceFileParts(name: string, text: string): string[] {
  const short = name.split('/').pop() || name;
  const footer = '\n--- end ---';
  const header = (index: number, count: number) => `--- ${short} part ${index}/${count} (${text.length} chars total) ---\n`;
  const guess = Math.max(1, Math.ceil(text.length / Math.max(1024, SEND_TEXT_CHARS - 200)));
  const size = Math.max(1024, SEND_TEXT_CHARS - header(guess, guess).length - footer.length);
  const count = Math.max(1, Math.ceil(text.length / size));
  const parts: string[] = [];
  for (let i = 0; i < count; i += 1) {
    parts.push(`${header(i + 1, count)}${text.slice(i * size, (i + 1) * size)}${footer}`);
  }
  return parts;
}

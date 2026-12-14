import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { describeFileFacts, describeFileFactsAsync, factsCurrent, factsFullyMeasured, formatAudioLevels, formatFfprobe, parseAudioLevels } from '@/lib/ai/fileFacts';
import { preparedFromUri } from '@/lib/ai/media';

const PNG_1X1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);

const ONE_PAGE_PDF = new TextEncoder().encode(`%PDF-1.1
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 3 3] >>endobj
trailer<< /Root 1 0 R >>
%%EOF
`);

/** Minimal PDF with Helvetica text at 24 pt — readable by pdf.js and BaseFont scan. */
function buildHelveticaTextPdf(): Uint8Array {
  const objects: string[] = [];
  objects.push('1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n');
  objects.push('2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n');
  objects.push(
    '3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>endobj\n',
  );
  const stream = 'BT /F1 24 Tf 100 700 Td (Hello) Tj ET\n';
  objects.push(`4 0 obj<< /Length ${stream.length} >>stream\n${stream}endstream\nendobj\n`);
  objects.push('5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj\n');

  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += object;
  }
  const xrefStart = Buffer.byteLength(body, 'latin1');
  let xref = `xref\n0 ${objects.length + 1}\n`;
  xref += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += xref;
  body += `trailer<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

const HELVETICA_TEXT_PDF = buildHelveticaTextPdf();

describe('describeFileFacts', () => {
  it('always reports the measured file size in MB and exact bytes', () => {
    const facts = describeFileFacts({ name: 'guide.pdf', mime: 'application/pdf', size: 27_670_908 });
    expect(facts).toContain('File size: 26.4 MB (27670908 bytes)');
  });

  it('reads PDF page count, version, encryption and page size from the file bytes', () => {
    const facts = describeFileFacts({ name: 'guide.pdf', mime: 'application/pdf', size: ONE_PAGE_PDF.byteLength, bytes: ONE_PAGE_PDF });
    expect(facts).toContain('Pages: 1');
    expect(facts).toContain('PDF version: 1.1');
    expect(facts).toContain('Encrypted: no');
    expect(facts).toContain('Page size: 3.00 x 3.00 pt, aspect 1:1');
    expect(facts).toContain(`(${ONE_PAGE_PDF.byteLength} bytes)`);
  });

  it('lists embedded BaseFont names from the PDF dictionary', () => {
    const facts = describeFileFacts({
      name: 'typed.pdf',
      mime: 'application/pdf',
      size: HELVETICA_TEXT_PDF.byteLength,
      bytes: HELVETICA_TEXT_PDF,
    });
    expect(facts).toContain('Embedded fonts: Helvetica');
  });

  it('adds pdf.js text sizes in pt on the async FILE FACTS path', async () => {
    const facts = await describeFileFactsAsync({
      name: 'typed.pdf',
      mime: 'application/pdf',
      size: HELVETICA_TEXT_PDF.byteLength,
      bytes: HELVETICA_TEXT_PDF,
    });
    expect(facts).toContain('Embedded fonts: Helvetica');
    expect(facts).toMatch(/Text sizes used \(pt\):.*24/);
    expect(facts).toContain('Text size samples (pdf.js, authoritative for pt claims):');
    expect(facts).toMatch(/Page 1: 24 pt "Hello"/);
    expect(factsFullyMeasured(facts)).toBe(true);
  });

  it('reads PNG pixel dimensions, bit depth and colour type from the header', () => {
    const facts = describeFileFacts({ name: 'dot.png', mime: 'image/png', size: PNG_1X1.byteLength, bytes: PNG_1X1 });
    expect(facts).toMatch(/Dimensions: 1 x 1/);
    expect(facts).toMatch(/Bit depth: \d+/);
    expect(facts).toMatch(/Colour: /);
  });

  it('formats ffprobe colour space, frames, bitrate and audio streams when present', () => {
    const facts = formatFfprobe({
      format: { duration: '12.5', format_name: 'mov,mp4,m4a,3gp,3g2,mj2', bit_rate: '18000000', size: '27670908' },
      streams: [
        {
          codec_type: 'video',
          codec_name: 'prores',
          profile: '4444',
          width: 1920,
          height: 1080,
          r_frame_rate: '24/1',
          nb_frames: '300',
          pix_fmt: 'yuva444p10le',
          color_space: 'bt709',
          color_transfer: 'bt709',
          color_primaries: 'bt709',
          bit_rate: '16000000',
        },
        { codec_type: 'audio', codec_name: 'pcm_s24le', sample_rate: '48000', channels: 2, channel_layout: 'stereo', bit_rate: '2304000' },
      ],
    });
    expect(facts).toContain('Duration: 12.5 s');
    expect(facts).toContain('Container: mov,mp4,m4a,3gp,3g2,mj2');
    expect(facts).toContain('Format bitrate: 18000000');
    expect(facts).toContain('Streams: 1 video, 1 audio');
    expect(facts).toContain('Video: 1920x1080, 24 fps, prores 4444');
    expect(facts).toContain('Colour: bt709 / bt709 / bt709');
    expect(facts).toContain('Pixel format: yuva444p10le');
    expect(facts).toContain('Frames: 300');
    expect(facts).toContain('Audio: pcm_s24le, 48000 Hz, 2 ch, stereo, 2304000 bps');
  });
});

const FFMPEG_LEVELS = `
[Parsed_astats_0 @ 0x1] Channel: 1
[Parsed_astats_0 @ 0x1] Peak level dB: -1.20
[Parsed_astats_0 @ 0x1] RMS level dB: -18.30
[Parsed_astats_0 @ 0x1] Channel: 2
[Parsed_astats_0 @ 0x1] Peak level dB: -1.40
[Parsed_astats_0 @ 0x1] RMS level dB: -18.50
[Parsed_astats_0 @ 0x1] Overall
[Parsed_astats_0 @ 0x1] Peak level dB: -1.20
[Parsed_astats_0 @ 0x1] RMS level dB: -18.40
[Parsed_ebur128_0 @ 0x2] Summary:

  Integrated loudness:
    I:         -16.3 LUFS
    Threshold: -26.2 LUFS

  Loudness range:
    LRA:         5.2 LU
    Threshold: -36.1 LUFS
    LRA low:   -21.2 LUFS
    LRA high:  -16.0 LUFS

  True peak:
    Peak:       -1.1 dBFS
`;

describe('audio level FILE FACTS', () => {
  it('reads peak, RMS, left-right difference, LUFS and true peak from ffmpeg', () => {
    const levels = parseAudioLevels(FFMPEG_LEVELS);
    expect(levels).toEqual({
      peakDbfs: -1.2,
      rmsDbfs: -18.4,
      leftRmsDbfs: -18.3,
      rightRmsDbfs: -18.5,
      channelDifferenceDb: 0.2,
      integratedLufs: -16.3,
      loudnessRangeLu: 5.2,
      truePeakDbfs: -1.1,
      dcOffset: null,
      bitDepth: null,
      peakCount: null,
      clipping: false,
      leadingSilenceSec: null,
      trailingSilenceSec: null,
      internalSilenceGaps: null,
      longestSilenceSec: null,
      stereoCorrelation: null,
      stereoImage: null,
    });
    const text = formatAudioLevels(levels!);
    expect(text).toContain('Peak level: -1.2 dBFS');
    expect(text).toContain('RMS level: -18.4 dBFS');
    expect(text).toContain('Left RMS: -18.3 dBFS; Right RMS: -18.5 dBFS');
    expect(text).toContain('Channel level difference: 0.2 dB');
    expect(text).toContain('Integrated loudness: -16.3 LUFS');
    expect(text).toContain('Loudness range: 5.2 LU');
    expect(text).toContain('True peak: -1.1 dBTP');
    expect(text).toContain('Clipping: no');
  });

  it('takes integrated loudness from the summary, not the first per-frame reading', () => {
    const levels = parseAudioLevels(`
[Parsed_ebur128_1 @ 0x2] t: 0.0999792  TARGET:-23 LUFS    M:-120.7 S:-120.7     I: -70.0 LUFS       LRA:   0.0 LU
${FFMPEG_LEVELS}`);
    expect(levels?.integratedLufs).toBe(-16.3);
    expect(levels?.loudnessRangeLu).toBe(5.2);
  });

  it('does not treat a killed ffmpeg log as 0.0 LUFS and no silence', () => {
    const levels = parseAudioLevels(`
Duration: 00:02:00.90, start: 0.000000, bitrate: 1411 kb/s
[Parsed_ebur128_1 @ 0x2] t: 0.0999792  TARGET:-23 LUFS    M:-23.0 S:-23.0     I: 0.0 LUFS       LRA:   0.0 LU
`);
    expect(levels).toBeNull();
    const facts = `FILE FACTS (measured from the file, authoritative for format statements):
Duration: 120.9 s
Audio levels (measured over the whole file):
Integrated loudness: 0.0 LUFS
Loudness range: 0.0 LU
Leading silence: 0.00 s
Trailing silence: 0.00 s
Internal silence gaps: 0
Longest silence: 0.00 s`;
    expect(factsCurrent(facts)).toBe(false);
    expect(factsFullyMeasured(facts)).toBe(false);
  });

  it('reads clipping, silence gaps, stereo correlation, DC offset and bit depth', () => {
    const levels = parseAudioLevels(`
Duration: 00:00:10.00, start: 0.000000, bitrate: 2304 kb/s
[Parsed_astats_0 @ 0x1] Overall
[Parsed_astats_0 @ 0x1] DC offset: 0.000012
[Parsed_astats_0 @ 0x1] Peak level dB: 0.00
[Parsed_astats_0 @ 0x1] RMS level dB: -12.00
[Parsed_astats_0 @ 0x1] Peak count: 48.000000
[Parsed_astats_0 @ 0x1] Abs Peak count: 48.000000
[Parsed_astats_0 @ 0x1] Bit depth: 24/24/24/24
[silencedetect @ 0x3] silence_start: 0
[silencedetect @ 0x3] silence_end: 0.40 | silence_duration: 0.40
[silencedetect @ 0x3] silence_start: 4.00
[silencedetect @ 0x3] silence_end: 4.80 | silence_duration: 0.80
[silencedetect @ 0x3] silence_start: 9.50
[silencedetect @ 0x3] silence_end: 10.00 | silence_duration: 0.50
[Parsed_ametadata_1 @ 0x4] lavfi.aphasemeter.phase=0.12
[Parsed_ametadata_1 @ 0x4] lavfi.aphasemeter.phase=0.14
`);
    expect(levels).toMatchObject({
      clipping: true,
      dcOffset: 0.000012,
      bitDepth: '24/24/24/24',
      peakCount: 48,
      leadingSilenceSec: 0.4,
      trailingSilenceSec: 0.5,
      internalSilenceGaps: 1,
      longestSilenceSec: 0.8,
      stereoCorrelation: 0.13,
      stereoImage: 'stereo',
    });
    const text = formatAudioLevels(levels!);
    expect(text).toContain('Clipping: yes');
    expect(text).toContain('DC offset: 0.000012');
    expect(text).toContain('Bit depth: 24/24/24/24');
    expect(text).toContain('Peak count: 48');
    expect(text).toContain('Leading silence: 0.40 s');
    expect(text).toContain('Trailing silence: 0.50 s');
    expect(text).toContain('Internal silence gaps: 1');
    expect(text).toContain('Longest silence: 0.80 s');
    expect(text).toContain('Stereo correlation: 0.13 (stereo)');
  });
});

describe('describeFileFactsAsync', () => {
  it('says the stream facts were not measured when ffprobe returns nothing, and marks them uncacheable', async () => {
    const saved = { probe: process.env['FFPROBE_BIN'], mpeg: process.env['FFMPEG_BIN'] };
    process.env['FFPROBE_BIN'] = 'gdp-missing-ffprobe';
    process.env['FFMPEG_BIN'] = 'gdp-missing-ffmpeg';
    try {
      const facts = await describeFileFactsAsync({ name: 'clip.mp4', mime: 'video/mp4', size: 4, bytes: Uint8Array.from([0, 0, 0, 0]) });
      expect(facts).toMatch(/NOT MEASURED/);
      expect(factsFullyMeasured(facts)).toBe(false);
    } finally {
      if (saved.probe === undefined) delete process.env['FFPROBE_BIN'];
      else process.env['FFPROBE_BIN'] = saved.probe;
      if (saved.mpeg === undefined) delete process.env['FFMPEG_BIN'];
      else process.env['FFMPEG_BIN'] = saved.mpeg;
    }
  });

  it.skipIf(!hasFfmpeg())('measures peak and loudness over the whole file, not a faded tail or a silent start', async () => {
    const wav = toneWav({ seconds: 6, leadSilence: 0.5, fadeOut: 2, amplitude: 0.5 });
    const facts = await describeFileFactsAsync({ name: 'cue.wav', mime: 'audio/wav', size: wav.byteLength, bytes: wav });
    const peak = Number(facts.match(/Peak level: (-?\d+\.\d) dBFS/)?.[1]);
    const lufs = Number(facts.match(/Integrated loudness: (-?\d+\.\d) LUFS/)?.[1]);
    expect(peak).toBeCloseTo(-6, 0);
    expect(lufs).toBeGreaterThan(-15);
    expect(lufs).toBeLessThan(-5);
    expect(factsCurrent(facts)).toBe(true);
  });
});

describe('factsCurrent', () => {
  it('rejects cached audio facts measured before levels covered the whole file', () => {
    expect(factsCurrent('FILE FACTS\nDuration: 30.0 s\nPeak level: -35.3 dBFS\nIntegrated loudness: -70.0 LUFS')).toBe(false);
    expect(factsCurrent(`FILE FACTS\nDuration: 30.0 s\n${formatAudioLevels(parseAudioLevels(FFMPEG_LEVELS)!)}`)).toBe(true);
    expect(factsCurrent('FILE FACTS\nDimensions: 1080 x 1350')).toBe(true);
  });
});

function hasFfmpeg(): boolean {
  return spawnSync(process.env['FFMPEG_BIN']?.trim() || 'ffmpeg', ['-version']).status === 0;
}

function toneWav(opts: { seconds: number; leadSilence: number; fadeOut: number; amplitude: number }): Uint8Array {
  const rate = 48_000;
  const frames = Math.round(opts.seconds * rate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    const t = i / rate;
    const fade = t > opts.seconds - opts.fadeOut ? (opts.seconds - t) / opts.fadeOut : 1;
    const gain = t < opts.leadSilence ? 0 : opts.amplitude * fade;
    data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * t) * gain * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return new Uint8Array(Buffer.concat([header, data]));
}

describe('preparedFromUri', () => {
  it('attaches the stored measured facts when the model only receives a Files API URI', () => {
    const facts = describeFileFacts({ name: 'guide.pdf', mime: 'application/pdf', size: 27_670_908, bytes: ONE_PAGE_PDF });
    const prepared = preparedFromUri({
      id: 'd94aa665',
      name: 'Fieldnote Bakery Brand Guidelines (1).pdf',
      mime: 'application/pdf',
      sha256: '72b4a693',
      size: 27_670_908,
      uri: 'https://generativelanguage.googleapis.com/files/x',
      role: 'CONSIDERED OUTPUT',
      facts,
    });
    const text = prepared.parts.filter((part): part is string => typeof part === 'string').join('\n');
    expect(text).toContain('File size: 26.4 MB (27670908 bytes)');
    expect(text).toContain('Pages: 1');
  });
});

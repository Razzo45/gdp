import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env['GEMINI_API_KEY'] = 'test-key';
  process.env['DATABASE_URL'] ??= 'postgres://test@localhost/test';
  process.env['AUTH_MODE'] = 'local';
});

const calls = vi.hoisted(() => [] as { thinkingLevel?: string; evidence: string }[]);
const script = vi.hoisted(() => ({ lines: ['The acoustic guitar plays continuously across all 20 seconds with no abrupt cuts.'] }));

vi.mock('@/lib/ai/gemini', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/gemini')>()),
  generateJson: async (input: { parts: unknown[]; thinkingLevel?: string }) => {
    const asked = String(input.parts.at(-1));
    const ids = [...asked.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]!);
    const evidence = script.lines[calls.length] ?? script.lines[script.lines.length - 1] ?? '';
    calls.push({ thinkingLevel: input.thinkingLevel, evidence });
    return {
      value: { verdicts: ids.map((id) => ({ id, answer: 'Yes' as const, evidence })) },
      model: 'm',
      usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: 0,
    };
  },
}));

import { gradeStatements } from '@/lib/engines/autorater';

const reel = {
  id: 'out-1',
  name: 'PacLite_Motion_Moodboard.mp4',
  parts: [{ kind: 'uri' as const, mime: 'video/mp4', data: 'files/reel', label: 'OUTPUT: PacLite_Motion_Moodboard.mp4' }],
  delivery: 'native' as const,
  sha256: 'x',
  bytes: 1,
};

const audio = {
  id: 'a',
  seat: 22,
  tag: 'Craft - Composition',
  statement: 'Any audio or music track included in the delivered MP4 plays continuously, free of abrupt cuts.',
  scope: 'output' as const,
  inputFileIds: [] as string[],
  outputFile: null,
};

const duration = {
  id: 'b',
  seat: 6,
  tag: 'Format/File',
  statement: 'The file is 40.000 seconds long.',
  scope: 'output' as const,
  inputFileIds: [] as string[],
  outputFile: null,
};

describe('video and audio grades', () => {
  it('thinks at medium and does not keep a whole-deliverable Yes that cites no moment', async () => {
    calls.length = 0;
    script.lines = ['The acoustic guitar plays continuously across all 20 seconds with no abrupt cuts.'];
    const result = await gradeStatements({
      statements: [audio],
      outputs: [reel],
      inputs: [],
      taskContext: 'Task: PacLite',
      defectInventory: [],
      batchSize: 1,
    });

    expect(calls.map((call) => call.thinkingLevel)).toEqual(['MEDIUM', 'MEDIUM']);
    expect(result.errors).toEqual({});
    expect(result.answers).toEqual({ a: false });
    expect(result.evidence.a).not.toMatch(/plays continuously/i);
  });

  it('keeps a whole-deliverable Yes that cites a moment on the first look', async () => {
    calls.length = 0;
    script.lines = ['At 00:04 the guitar cuts to silence for the rest of the reel.'];
    const result = await gradeStatements({
      statements: [audio],
      outputs: [reel],
      inputs: [],
      taskContext: 'Task: PacLite',
      defectInventory: [],
      batchSize: 1,
    });

    expect(result.answers.a).toBe(true);
    expect(result.evidence.a).toMatch(/00:04/);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.thinkingLevel).toBe('MEDIUM');
  });

  it('keeps an ordinary Yes on a video when the seat is not a whole-deliverable claim', async () => {
    calls.length = 0;
    script.lines = ['The acoustic guitar plays continuously across all 20 seconds with no abrupt cuts.'];
    const result = await gradeStatements({
      statements: [duration],
      outputs: [reel],
      inputs: [],
      taskContext: 'Task: PacLite',
      defectInventory: [],
      batchSize: 1,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.thinkingLevel).toBe('MEDIUM');
    expect(result.answers).toEqual({ b: true });
    expect(result.evidence.b).toMatch(/plays continuously/i);
  });

  it('keeps the second look when that look cites the moment the first look skipped', async () => {
    calls.length = 0;
    script.lines = [
      'The acoustic guitar plays continuously across all 20 seconds with no abrupt cuts.',
      'At 00:11 the level drops out, then the next scene starts.',
    ];
    const result = await gradeStatements({
      statements: [audio],
      outputs: [reel],
      inputs: [],
      taskContext: 'Task: PacLite',
      defectInventory: [],
      batchSize: 1,
    });

    expect(calls).toHaveLength(2);
    expect(result.errors).toEqual({});
    expect(result.answers).toEqual({ a: true });
    expect(result.evidence.a).toMatch(/00:11/);
  });
});

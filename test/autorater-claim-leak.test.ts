import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env['GEMINI_API_KEY'] = 'test-key';
  process.env['DATABASE_URL'] ??= 'postgres://test@localhost/test';
  process.env['AUTH_MODE'] = 'local';
});

const script = vi.hoisted(() => ({
  lines: [
    "On page 2 of the PDF, the 'Font Usage' section explicitly states that 'Captions & Footnotes' are set in 'Andada Pro Italic'.",
    "On page 2 of the PDF, the 'Font Usage' section explicitly states that 'Captions & Footnotes' are set in 'Andada Pro Italic'.",
  ] as string[],
}));

vi.mock('@/lib/ai/gemini', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/gemini')>()),
  generateJson: async (input: { parts: unknown[] }) => {
    const asked = input.parts
      .filter((p): p is string => typeof p === 'string')
      .find((p) => p.includes('STATEMENTS TO GRADE')) ?? String(input.parts.at(-1));
    const ids = [...asked.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]!);
    const evidence = script.lines.shift() ?? 'ok';
    return {
      value: { verdicts: ids.map((id) => ({ id, evidence, answer: 'Yes' as const })) },
      model: 'm',
      usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: 0,
    };
  },
}));

import { CLAIM_LEAK_FORCED_NO } from '@/domain/autorateStrictness';
import { gradeStatements } from '@/lib/engines/autorater';

describe('claim-leak guard in gradeStatements', () => {
  it('forces No when both pings cite Font Usage as proof of Italic captions', async () => {
    script.lines = [
      "On page 2 of the PDF, the 'Font Usage' section explicitly states that 'Captions & Footnotes' are set in 'Andada Pro Italic'.",
      "On page 2 of the PDF, the 'Font Usage' section explicitly states that 'Captions & Footnotes' are set in 'Andada Pro Italic'.",
    ];
    const result = await gradeStatements({
      statements: [
        {
          id: 'cap',
          seat: 27,
          tag: 'Craft - Branding',
          statement: 'Captions and footnotes in the PDF are set in Andada Pro Italic.',
          scope: 'output',
          inputFileIds: [],
          outputFile: null,
        },
      ],
      outputs: [{ id: 'o', name: 'deck.pdf', parts: ['CONSIDERED OUTPUT: deck.pdf'], delivery: 'native', sha256: 'x', bytes: 1 }],
      inputs: [],
      taskContext: 'Task: PacLite',
      defectInventory: [],
      batchSize: 1,
      strictness: 'guards',
    });
    expect(result.errors).toEqual({});
    expect(result.answers.cap).toBe(false);
    expect(result.evidence.cap).toBe(CLAIM_LEAK_FORCED_NO);
  });
});

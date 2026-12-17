import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env['GEMINI_API_KEY'] = 'test-key';
  process.env['DATABASE_URL'] ??= 'postgres://test@localhost/test';
  process.env['AUTH_MODE'] = 'local';
});
import type { PreparedFile } from '@/lib/ai/media';

const calls: string[] = [];

vi.mock('@/lib/ai/gemini', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/ai/gemini')>();
  return {
    ...real,
    generateJson: vi.fn(async (input: { system?: string }) => {
      calls.push(input.system ?? '');
      const usage = { promptTokens: 3, outputTokens: 1, totalTokens: 4 };
      if ((input.system ?? '').includes('Do not complete code from memory')) {
        return { value: { quotes: [{ id: 's001', characters: 'EXACT-FOLLOW' }] }, model: 'mock', usage, durationMs: 1 };
      }
      return {
        value: { verdicts: [{ id: 's002', evidence: 'The page shows a harbor.', answer: 'Yes' }] },
        model: 'mock',
        usage,
        durationMs: 1,
      };
    }),
  };
});

const output: PreparedFile = {
  id: 'zip-1',
  name: 'deliverable.zip',
  sha256: 'abc',
  bytes: 20,
  delivery: 'archive',
  parts: ['library note', { kind: 'uri', mime: 'text/plain', data: 'files/abc', label: 'library' }],
};

describe('character quotes', () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it('copies a requested character span instead of grading it with the rubric prompt', async () => {
    const { gradeStatements } = await import('@/lib/engines/autorater');
    const result = await gradeStatements({
      statements: [{
        id: 's001',
        seat: 1,
        tag: 'Format/File',
        scope: 'output',
        inputFileIds: [],
        outputFile: null,
        statement: 'In lib.js, quote the 12 characters that immediately follow the exact text "ANCHOR". Copy those characters exactly.',
      }],
      outputs: [output],
      inputs: [],
      taskContext: 'Copy the characters.',
      defectInventory: [],
      strictness: 'off',
      batchSize: 1,
      serialBatches: true,
    });
    expect(result.errors['s001']).toBeUndefined();
    expect(result.evidence['s001']).toContain('EXACT-FOLLOW');
    expect(calls.some((system) => system.includes('Do not complete code from memory'))).toBe(true);
    expect(calls.some((system) => system.includes('no preference for Yes or No'))).toBe(false);
  });
});

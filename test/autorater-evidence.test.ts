import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env['GEMINI_API_KEY'] = 'test-key';
  process.env['DATABASE_URL'] ??= 'postgres://test@localhost/test';
  process.env['AUTH_MODE'] = 'local';
});

const calls = vi.hoisted(() => [] as string[]);

vi.mock('@/lib/ai/gemini', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ai/gemini')>()),
  generateJson: async (input: { parts: unknown[] }) => {
    const parts = input.parts.map(String).join('\n');
    calls.push(parts);
    const ids = [...parts.matchAll(/^\[([^\]]+)\]/gm)].map((match) => match[1]!);
    const verdicts = ids.map((id) => {
      if (id === 's002') {
        return {
          id,
          answer: 'No' as const,
          evidence: 'The mp4 video shows morphing geometry which is not present in the deterministic html model.',
        };
      }
      if (id === 's003') {
        return {
          id,
          answer: 'Yes' as const,
          evidence: 'Code lines 120-140 define the door, and the html screenshot shows it in the mp4 as well.',
        };
      }
      return {
        id,
        answer: 'Yes' as const,
        evidence:
          'In both files the beam originates on the right and moves toward the left (counterclockwise) across the front in the first two seconds.',
      };
    });
    return {
      value: { verdicts },
      model: 'm',
      usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
      durationMs: 0,
    };
  },
}));

import { EVIDENCE_DENIES_PASS, RUN_DISAGREES } from '@/domain/gradeEvidence';
import { gradeStatements } from '@/lib/engines/autorater';

const html = { id: 'html', name: 'scene.html', parts: ['HTML source'], delivery: 'native' as const, sha256: 'a', bytes: 10 };
const video = { id: 'video', name: 'scene.mp4', parts: ['VIDEO'], delivery: 'native' as const, sha256: 'b', bytes: 10 };

const beam = {
  id: 'beam',
  seat: 1,
  tag: 'Content - Semantics',
  statement:
    'In both delivered files the rotating beam sweeps counterclockwise (left to right when viewing from the camera\'s point of view) from start to 2s.',
  scope: 'output' as const,
  inputFileIds: [] as string[],
  outputFile: null,
};

const scene = {
  id: 'scene',
  seat: 2,
  tag: 'Content - Semantics',
  statement: 'The mp4 renders the same scene as the html file.',
  scope: 'output' as const,
  inputFileIds: [] as string[],
  outputFile: null,
};

const door = {
  id: 'door',
  seat: 3,
  tag: 'Content - Exact',
  statement: 'The tower incorporates an entrance door at the base in both delivered files.',
  scope: 'output' as const,
  inputFileIds: [] as string[],
  outputFile: null,
};

describe('gradeStatements evidence', () => {
  it('records a failed check as No and does not keep a source pass the same run contradicted', async () => {
    calls.length = 0;
    const result = await gradeStatements({
      statements: [beam, scene, door],
      outputs: [html, video],
      inputs: [],
      taskContext: 'A lighthouse.',
      defectInventory: ['none'],
      batchSize: 8,
      strictness: 'off',
    });
    expect(calls.some((parts) => /not an observation/i.test(parts))).toBe(true);
    expect(result.answers[beam.id]).toBe(false);
    expect(result.evidence[beam.id]).toBe(EVIDENCE_DENIES_PASS);
    expect(result.answers[scene.id]).toBe(false);
    expect(result.answers[door.id]).toBe(false);
    expect(result.evidence[door.id]).toBe(RUN_DISAGREES);
  });
});

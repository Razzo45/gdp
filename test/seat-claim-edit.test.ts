import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RubricStatement } from '@/db/schema';
import { ACCEPTANCE, TASK_BODY } from '@/domain/fileScope';
import { applyClaimEdit, claimEditDraftPatch, claimTextChanged } from '@/domain/seatClaimEdit';
import type { SubmissionView } from '@/lib/services/view';

vi.mock('@/components/task/scrollTask', () => ({
  scrollTaskPanel: vi.fn(),
  TASK_SCROLL_ATTR: 'data-task-scroll',
}));

import { RubricEditor } from '@/components/task/RubricEditor';

const guide = { id: 'in-guide', name: 'brand-guide.pdf' };
const deck = { id: 'out-deck', name: 'q3-regional-deck.pptx' };

const staleSeat = {
  statement: 'Revenue figures match the brand-guide workbook totals.',
  notes: 'Ensures the two distinct counties named Kent across state borders each have their own separate interactive pin marker on the map.',
  scope: 'inputs' as const,
  inputFileIds: [TASK_BODY, ACCEPTANCE, guide.id, 'in-csv', 'in-logo'],
  outputFile: null as string | null,
};

describe('claimTextChanged', () => {
  it('ignores leading and trailing whitespace', () => {
    expect(claimTextChanged('  Same claim.  ', 'Same claim.')).toBe(false);
    expect(claimTextChanged('Old claim.', 'New claim.')).toBe(true);
  });
});

describe('applyClaimEdit — manual / polish / harden / lint Keep paths', () => {
  it('manual-style claim change clears notes and re-infers scope from the new wording', () => {
    const next = 'The title slide names the Q3 review.';
    const edited = applyClaimEdit(staleSeat, next, [guide], [deck]);
    expect(edited.claimChanged).toBe(true);
    expect(edited.scopeReinferred).toBe(true);
    expect(edited.notes).toBe('');
    expect(edited.statement).toBe(next);
    expect(edited.inputFileIds).not.toEqual(staleSeat.inputFileIds);
    expect(edited.scope).toBe('output');
    expect(edited.inputFileIds).toEqual([]);
  });

  it('polish Keep clears notes even when previous scope was frozen with auto output', () => {
    const seated = { ...staleSeat, outputFile: 'auto', scope: 'output' as const, inputFileIds: [] as string[] };
    const polished = 'The title slide names the client review in 24 pt.';
    const edited = applyClaimEdit(seated, polished, [guide], [deck]);
    expect(edited.notes).toBe('');
    expect(edited.scopeReinferred).toBe(true);
    expect(claimEditDraftPatch(edited)).toMatchObject({
      statement: polished,
      notes: '',
      scope: 'output',
      inputFileIds: [],
    });
  });

  it('harden Keep re-infers inputs when the new claim needs the brief', () => {
    const hardened = 'The title uses the product name as specified in the brief.';
    const edited = applyClaimEdit(staleSeat, hardened, [], [deck]);
    expect(edited.notes).toBe('');
    expect(edited.scope).toBe('inputs');
    expect(edited.inputFileIds).toEqual([TASK_BODY]);
  });

  it('lint Keep with unchanged trim leaves notes and chips alone', () => {
    const edited = applyClaimEdit(staleSeat, `  ${staleSeat.statement}  `, [guide], [deck]);
    expect(edited.claimChanged).toBe(false);
    expect(edited.scopeReinferred).toBe(false);
    expect(edited.notes).toBe(staleSeat.notes);
    expect(edited.inputFileIds).toEqual(staleSeat.inputFileIds);
    expect(edited.scope).toBe(staleSeat.scope);
  });

  it('drops stale file chips that the new claim does not require', () => {
    const edited = applyClaimEdit(
      staleSeat,
      'The delivered presentation uses a 16:9 page size.',
      [guide, { id: 'in-csv', name: 'delmarva-resources.csv' }],
      [deck],
    );
    expect(edited.notes).toBe('');
    expect(edited.inputFileIds).toEqual([]);
    expect(edited.scope).toBe('output');
  });
});

function statement(partial: Partial<RubricStatement> & Pick<RubricStatement, 'id' | 'family' | 'tag' | 'statement'>): RubricStatement {
  return {
    rubricId: 'r1',
    position: 1,
    notes: '',
    scope: 'output',
    inputFileIds: [],
    outputFile: null,
    claimKey: null,
    origin: 'manual',
    lint: null,
    updatedBy: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  } as RubricStatement;
}

function view(statements: RubricStatement[]): SubmissionView {
  return {
    submission: { id: 's1', stage: 'rubric', catalogSubmissionId: 'abcdef12-xxxx' } as SubmissionView['submission'],
    brief: {
      goldenFiles: [{ id: deck.id, name: deck.name }],
      inputFiles: [{ id: guide.id, name: guide.name }],
      hasAcceptanceCriteria: true,
    } as unknown as SubmissionView['brief'],
    people: {},
    rubric: {
      id: 'r1',
      version: 1,
      revision: 1,
      seeds: [],
      generation: {},
      statements,
      quotas: { format: 5, content: 15, visual: 30 },
      target: 50,
    },
    golden: null,
    stability: null,
    review: { latest: null, submittedPercent: null, feedback: [] },
    handoff: { gates: { golden: false, calibration: false, stability: false, reasons: [] }, goldenPercent: null, calibrationPercent: null, stabilityScores: null },
    aiOutputs: [],
    jobs: [],
    helper: null,
    events: [],
    catalogReturnNote: null,
    can: {
      lens: 'rubric',
      editRubric: true,
      holdsRubricSeat: true,
      openRubric: false,
      openStability: false,
      runStability: true,
      runGolden: true,
      review: false,
      control: false,
      claimRubric: false,
      claimReview: false,
      push: false,
      seeHistory: false,
      seeJobsLog: false,
      seeRunProgress: true,
      seeReviewPanel: false,
      seeRubricEditor: true,
      seeGoldenFiles: true,
      seeStability: true,
      seeHandoff: false,
      seeAiUpload: true,
      seeScoreGolden: true,
      seeScoreStability: true,
      changeAiOutputs: true,
    },
  } as unknown as SubmissionView;
}

describe('SeatNotesLine UI', () => {
  it('shows Clear note when a seat has notes and the rubric is editable', () => {
    const seat = statement({
      id: '11111111-1111-1111-1111-111111111111',
      family: 'content',
      tag: 'Content - Exact',
      statement: 'The title slide names the client.',
      notes: 'Ensures the two distinct counties named Kent across state borders each have their own pin.',
      scope: 'inputs',
      inputFileIds: [TASK_BODY, ACCEPTANCE, guide.id],
    });
    const html = renderToStaticMarkup(
      createElement(RubricEditor, {
        view: view([seat]),
        actorId: 'tester',
        refresh: async () => undefined,
        notify: () => undefined,
      }),
    );
    expect(html).toContain('Only if Ensures the two distinct counties');
    expect(html).toContain('Clear note');
  });
});

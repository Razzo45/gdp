import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stabilityPasses } from '@/db/schema';
import type { Db } from '@/db/types';
import type { Actor } from '@/lib/auth/permissions';
import { ServiceError } from '@/lib/services/errors';
import { editStabilityPass } from '@/lib/services/stability';
import { currentRubric, saveStatements, statementsOf } from '@/lib/services/rubric';
import { claimSeat } from '@/lib/services/submissions';
import { stabilityView } from '@/lib/services/stability';
import { makeSubmission, makeUser, seatedRubricInputs, testDb, yesAnswers } from './helpers/db';

let handle: Awaited<ReturnType<typeof testDb>>;
let db: Db;
let creator: Actor;
let reviewer: Actor;
let outsider: Actor;

beforeAll(async () => {
  handle = await testDb();
  db = handle.db;
  creator = await makeUser(db, 'c-stab@example.com', ['rubric_creator']);
  reviewer = await makeUser(db, 'r-stab@example.com', ['reviewer']);
  outsider = await makeUser(db, 'c2-stab@example.com', ['rubric_creator']);
});
afterAll(async () => handle.close());

const expectStatus = async (p: Promise<unknown>, status: number) => {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof ServiceError && e.status === status);
};

async function seedRun() {
  const submission = await makeSubmission(db);
  await claimSeat(creator, submission.id, 'rubric');
  const saved = await saveStatements(creator, submission.id, { revision: 0, upserts: seatedRubricInputs(), deletes: [] });
  const ids = saved.statements.map((row) => row.id);
  const answers = yesAnswers(ids, 13);
  const evidence = Object.fromEntries(ids.map((id, index) => [id, `Pass note for seat ${index + 1}.`]));
  const groupId = crypto.randomUUID();
  const rubric = await currentRubric(db, submission.id);
  await db.insert(stabilityPasses).values(
    [1, 2, 3].map((passIndex) => ({
      rubricId: rubric!.id,
      groupId,
      passIndex,
      answers,
      evidence: { ...evidence, [ids[0]!]: `Original pass ${passIndex} evidence.` },
      errors: {},
      scorePercent: (13 / ids.length) * 100,
      basis: {},
    })),
  );
  return { submission, statements: saved.statements, ids, groupId, answers };
}

describe('editStabilityPass', () => {
  it('saves edited evidence and verdict for one pass without changing the other passes', async () => {
    const { submission, ids, groupId } = await seedRun();
    const statementId = ids[0]!;
    await editStabilityPass(creator, submission.id, {
      groupId,
      passIndex: 2,
      statementId,
      verdict: false,
      evidence: 'Corrected outlier: the lockup is cropped on this pass.',
    });

    const rubric = await currentRubric(db, submission.id);
    const view = await stabilityView(db, rubric!.id);
    const pass1 = view.passes.find((p) => p.passIndex === 1)!;
    const pass2 = view.passes.find((p) => p.passIndex === 2)!;
    const pass3 = view.passes.find((p) => p.passIndex === 3)!;

    expect(pass2.evidence[statementId]).toBe('Corrected outlier: the lockup is cropped on this pass.');
    expect(pass2.answers[statementId]).toBe(false);
    expect(pass1.evidence[statementId]).toBe('Original pass 1 evidence.');
    expect(pass1.answers[statementId]).toBe(true);
    expect(pass3.answers[statementId]).toBe(true);
    expect(pass2.answers[ids[1]!]).toBe(true);
    expect(pass2.scorePercent).toBeCloseTo((12 / ids.length) * 100);
  });

  it('stores a Yes or No that disagrees with the evidence text', async () => {
    const { submission, ids, groupId } = await seedRun();
    const statementId = ids[0]!;
    await editStabilityPass(creator, submission.id, {
      groupId,
      passIndex: 1,
      statementId,
      verdict: true,
      evidence: 'The output page does not display the word Hello.',
    });

    const rubric = await currentRubric(db, submission.id);
    const view = await stabilityView(db, rubric!.id);
    const pass1 = view.passes.find((p) => p.passIndex === 1)!;
    expect(pass1.answers[statementId]).toBe(true);
    expect(pass1.evidence[statementId]).toBe('The output page does not display the word Hello.');
  });

  it('refuses a reviewer, another creator, a stale group, and thin evidence', async () => {
    const { submission, ids, groupId } = await seedRun();
    const body = {
      groupId,
      passIndex: 1,
      statementId: ids[0]!,
      verdict: false,
      evidence: 'A long enough observation.',
    };
    await expectStatus(editStabilityPass(reviewer, submission.id, body), 403);
    await expectStatus(editStabilityPass(outsider, submission.id, body), 403);
    await expectStatus(editStabilityPass(creator, submission.id, { ...body, groupId: crypto.randomUUID() }), 409);
    await expectStatus(editStabilityPass(creator, submission.id, { ...body, evidence: 'no' }), 422);

    const rubric = await currentRubric(db, submission.id);
    const stored = (await statementsOf(db, rubric!.id))[0]!;
    const pass = (await db.select().from(stabilityPasses).where(eq(stabilityPasses.groupId, groupId))).find((row) => row.passIndex === 1)!;
    expect(pass.answers[stored.id]).toBe(true);
    expect(pass.evidence[stored.id]).toBe('Original pass 1 evidence.');
  });
});

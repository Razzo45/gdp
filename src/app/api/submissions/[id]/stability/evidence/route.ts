import { z } from 'zod';
import { EVIDENCE_MIN_CHARS } from '@/domain/gates';
import { route } from '@/lib/api';
import { editStabilityPass } from '@/lib/services/stability';

const Body = z.object({
  groupId: z.string().uuid(),
  passIndex: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  statementId: z.string().uuid(),
  verdict: z.boolean(),
  evidence: z.string().trim().min(EVIDENCE_MIN_CHARS).max(4000),
});

export const POST = route({ body: Body }, async ({ actor, body, params }) => {
  await editStabilityPass(actor, params['id']!, body);
  return { ok: true };
});

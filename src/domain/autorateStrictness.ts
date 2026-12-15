/**
 * Autorater strictness tune-up (claim-leak / soft-visual / variance).
 *
 * Off by default. Enable with AUTORATE_STRICTNESS:
 *   off     — current behaviour (default)
 *   prompt  — stricter system prompt + lower temperature only
 *   guards  — deterministic post-checks that reject prescription-as-proof Yes
 *   full    — prompt + guards + lower temperature
 *
 * Safe rollout: leave off in prod; shadow-run or opt-in per environment first.
 */

export type AutorateStrictness = 'off' | 'prompt' | 'guards' | 'full';

export function parseAutorateStrictness(raw: string | undefined | null): AutorateStrictness {
  const value = (raw ?? 'off').trim().toLowerCase();
  if (value === 'prompt' || value === 'guards' || value === 'full' || value === 'off') return value;
  return 'off';
}

export function autorateStrictnessFromEnv(envValue?: string | null): AutorateStrictness {
  return parseAutorateStrictness(envValue ?? process.env['AUTORATE_STRICTNESS']);
}

export function strictnessUsesPrompt(level: AutorateStrictness): boolean {
  return level === 'prompt' || level === 'full';
}

export function strictnessUsesGuards(level: AutorateStrictness): boolean {
  return level === 'guards' || level === 'full';
}

export function strictnessTemperature(level: AutorateStrictness, fallback = 0.2): number {
  return strictnessUsesPrompt(level) || strictnessUsesGuards(level) ? 0.1 : fallback;
}

/** Appended to AUTORATER_SYSTEM when prompt/full is on. */
export const AUTORATER_STRICT_APPENDIX = `
STRICT OBSERVATION (enabled):
- Text printed inside the deliverable that CLAIMS a property is not proof the
  property holds. Usage notes, Font Usage blocks, style legends, "Photography
  Direction" copy, WCAG/contrast claims, colour-temperature labels (e.g. 5400K),
  clearspace diagrams that only DEFINE a rule, and similar specimen text are
  claims about intent — not observations of the rendered instances.
- For appearance, typography style (Italic/Regular/Bold as used on captions),
  clear space around logos, wordmark proportions, colour temperature, lighting
  style, stripe blends, pace, and free-of / contains-no checks: Yes only when
  you inspected the actual rendered instance (a caption on a photo, a logo on a
  slide, a clip at a timestamp). Quoting a prescription section as evidence of
  Yes is a No.
- If the statement requires visual or measured confirmation and you cannot
  verify it from pixels, frames, audio, FILE FACTS, or an on-screen readout,
  answer No. Do not infer Yes from nearby marketing copy in the same file.
- Video/audio free-of and consistency Yes requires a cited moment (mm:ss or
  seconds). Asserting "no flames" or "even pace" with no timestamp is a No.
- Write the evidence sentence from what you observed first; the Yes/No must
  follow that observation. Do not invent, embellish, or guess defects or passes.
- Soft presence, "looks fine", or "consistently maintained" without a concrete
  observed detail is a No when the claim is specific.`;

/**
 * Evidence that rests on a prescription / self-assessment block rather than an
 * observed instance of the claimed appearance property.
 * Bare slide titles like "Font Usage" are not enough — need a stating/defining verb.
 */
const PRESCRIPTION_SOURCE =
  /\b(?:(?:font usage|usage notes?|style guide|brand guidelines?|photography direction)\s+(?:section\s+)?(?:explicitly\s+)?(?:states?|lists?|assigns?|defines?|establishes?|specif(?:y|ies)|says|notes that)|explicitly\s+(?:states?|establishes?|defines?|specif(?:y|ies))|(?:section|document|slide|moodboard|deck)\s+(?:states?|says|defines?|establishes?|specif(?:y|ies)|notes that)|(?:states?|establishes?|defines?|specif(?:y|ies))\s+(?:that|a requirement|the mandatory|the photography)|requirement for a unified|verified to meet\s+WCAG|as required by the|according to the (?:document|section|note|guide))\b/i;

/** Claims where prescription-as-proof is a known failure mode. */
const APPEARANCE_OR_MEDIA_CLAIM =
  /\b(?:italic|regular|bold|typeface|andada|clear ?space|proportion|letter[\s-]?spacing|colour temperature|color temperature|white balance|lighting style|blended|stripe|flame|flames|pace|jump(?:s|ing)?|continuous background|wordmark|caption|footnote|5400\s*k|contrast|wcag)\b/i;

/**
 * When the statement itself asks what a Font Usage / usage-note / style block
 * says or assigns, citing that block is the correct evidence (Content Exact).
 */
const STATEMENT_ABOUT_PRESCRIPTION =
  /\b(?:font usage|usage notes?|style guide|brand guidelines?)\b/i;

/** Evidence that also describes observing a concrete instance (not only the rule). */
const OBSERVES_INSTANCE =
  /\b(?:caption(?:s)? on (?:page|slide)|photo caption|rendered (?:as|in)|appears as|measured|sampled|clip at|at\s+\d{1,2}:\d{2}|around second|\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds)\b|logo (?:on|at|instance)|instance (?:on|at|of)|set in (?:italic|regular|bold) on|applied to the (?:italicized )?(?:footnotes|captions|subcaption)|italicized footnotes)\b/i;

export const CLAIM_LEAK_FORCED_NO =
  'The grade cited a usage note or self-assessment claim in the deliverable rather than an observed instance, so this appearance claim is not a Yes.';

export function isClaimLeakYes(statement: string, evidence: string, answer: string): boolean {
  if (answer !== 'Yes') return false;
  const text = evidence.trim();
  if (!text) return false;
  // Content seats that ask what the Font Usage block assigns may cite that block.
  if (STATEMENT_ABOUT_PRESCRIPTION.test(statement)) return false;
  if (!PRESCRIPTION_SOURCE.test(text)) return false;
  // Only police appearance / media seats (match the statement, not incidental
  // words like "wordmark" inside SVG path evidence).
  if (!APPEARANCE_OR_MEDIA_CLAIM.test(statement)) return false;
  if (OBSERVES_INSTANCE.test(text)) return false;
  return true;
}

/**
 * Vague video free-of / pace Yes with no timestamp. Intentionally narrow: only
 * boilerplate "no depictions" / "even pace" evidence, so genuine scene
 * descriptions on Golden (person pouring, single continuous shot) still pass.
 */
const VIDEO_SCOPED = /\b(?:mp4|video|clip|clips|reel|motion(?:\s+moodboard)?)\b/i;
const VIDEO_VAGUE_YES =
  /\b(?:there are no depictions|no depictions of|upon review of the (?:mp4|video)[^.!?\n]{0,100}(?:there are no|with no [a-z]+ present)|maintains an even pace|smoothly executed (?:\d+|four|five|three)-second|consisting of five smoothly)\b/i;

export function isUncitedVideoYes(statement: string, evidence: string, answer: string, hasTimeline: boolean): boolean {
  if (answer !== 'Yes' || !hasTimeline) return false;
  if (!VIDEO_SCOPED.test(statement)) return false;
  if (!VIDEO_VAGUE_YES.test(evidence)) return false;
  if (/\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(evidence)) return false;
  if (/\b(?:at|from|between|around|near)\s+\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds)\b/i.test(evidence)) return false;
  return true;
}

export const UNCITED_VIDEO_FORCED_NO =
  'The grade did not cite a timestamp for this video free-of or consistency claim, so it is not a Yes.';

/** Apply deterministic strictness: returns forced No evidence, or null if the verdict stands. */
export function strictnessRejectYes(input: {
  level: AutorateStrictness;
  statement: string;
  evidence: string;
  answer: string;
  hasTimeline: boolean;
}): string | null {
  if (!strictnessUsesGuards(input.level)) return null;
  if (input.answer !== 'Yes') return null;
  if (isClaimLeakYes(input.statement, input.evidence, input.answer)) return CLAIM_LEAK_FORCED_NO;
  if (isUncitedVideoYes(input.statement, input.evidence, input.answer, input.hasTimeline)) return UNCITED_VIDEO_FORCED_NO;
  return null;
}

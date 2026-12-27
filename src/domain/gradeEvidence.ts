import { statementRefersToAllOutputs } from '@/domain/fileScope';

/** A Yes whose own evidence says the check failed is stored as a No. */
export const EVIDENCE_DENIES_PASS =
  'The evidence says this check failed, so it is not recorded as a pass.';

/** HTML/JS source cannot stand in for a video, image, or screenshot sibling. */
export const SOURCE_DOES_NOT_PROVE_FILE =
  'Source code is not an observation of the other delivered file, so this is not a pass.';

/** A both-files motion Yes that never looked at the HTML as a render. */
export const MOTION_NOT_OBSERVED =
  'A both-files motion claim needs each file observed on its own. Source or a shared description is not a pass.';

/** The same run already said the rendered file is not the source scene. */
export const RUN_DISAGREES =
  'This run already says the delivered files are not the same scene, and this pass used source code to treat them as one, so it is not recorded.';

/** An HTML visual or runtime Yes that never observed the page run. */
export const HTML_RUNTIME_NOT_OBSERVED =
  'A visual or runtime claim needs an observation from the page run or an attached rendered file. Source, comments, and handlers are not a pass.';

const SOURCE_EXT = /\.(html?|css|js|mjs|svg)$/i;
const RENDERED_EXT = /\.(mp4|m4v|mov|webm|mkv|png|jpe?g|gif|webp|pdf)$/i;

const LEFT_TO_RIGHT = /\bleft[\s-]+to[\s-]+right\b/i;
const RIGHT_TO_LEFT = /\bright[\s-]+to[\s-]+left\b/i;
const TOWARD_LEFT = /\b(?:moves?|sweeps?|rotates?|travels?|goes|going)\b[^.]{0,80}\b(?:toward|towards|to) the left\b/i;
const FROM_RIGHT_TO_LEFT = /\bfrom the right\b[^.]{0,100}\b(?:toward|towards|to) the left\b/i;
const TOWARD_RIGHT = /\b(?:moves?|sweeps?|rotates?|travels?|goes|going)\b[^.]{0,80}\b(?:toward|towards|to) the right\b/i;
const FROM_LEFT_TO_RIGHT = /\bfrom the left\b[^.]{0,100}\b(?:toward|towards|to) the right\b/i;

const DENIAL = /\b(?:contradicts?|contradicting)\b|\b(?:does not|doesn't|do not) hold\b|\bfails? (?:the|this) (?:claim|statement|check)\b/i;

/** Code, config, and simulation time. Not a screenshot and not a video timestamp. */
const SOURCE_TELL =
  /\b(?:code lines?|lines? \d{2,}\s*[-–]\s*\d{2,}|source code|defined in|explicitly (?:defines?|adds?|builds?|constructs?)|CONFIG|along \+Y|at t\s*=\s*\d+|BEAM_[A-Z0-9_]+)\b|\(\+Y\)/i;

const HTML_RENDER_SEEN = /\b(?:screenshot|html render|rendered html|visible in the html)\b/i;

const HTML_FILE = /\.html?$/i;

const HTML_RUNTIME_CLAIM =
  /\b(?:visible|shown|appears?|overflow|collid(?:e|es|ing)|collision|animat(?:e|es|ed|ion)|playback|typed|typing|submit(?:s|ted)?|export(?:s|ed)?|audio|sound|click(?:s|ed|ing)?|canvas|webgl|three\.?js|layout|overlap|wrap(?:s|ping)?|readable|screenshot|plays?|playing|later frame)\b/i;

const HTML_OBSERVATION =
  /\b(?:screenshot|html render|rendered html|visible in the html|later (?:screenshot|frame)|runtime observation|after using|after typing|after submit|opening (?:view|screenshot)|attached (?:mp4|video|image|render))\b/i;

const MOTION_OVER_TIME = /\b(?:sweeps?|rotat(?:e|es|ing)|counter-?clockwise|clockwise|from start to)\b/i;

/**
 * One deliverable is not a render of the other. Narrow on purpose: a seat that
 * only says the mp4 misses a number must not flip every both-files pass.
 */
const FILES_DISAGREE =
  /\b(?:not present in the|different scene|not the same model)\b[^.]{0,40}\b(?:deterministic|html source|three\.?js model)\b|\b(?:mp4|video|clip)\b[^.]{0,220}\b(?:not present in the|different scene|not the same scene|does not render|doesn't render)\b[^.]{0,80}\b(?:html|source|model|deterministic|three\.?js)\b/i;

export function isSourceFileName(name: string): boolean {
  return SOURCE_EXT.test(name);
}

export function isRenderedFileName(name: string): boolean {
  return RENDERED_EXT.test(name);
}

export function mixedSourceAndRender(names: readonly string[]): boolean {
  return names.some(isSourceFileName) && names.some(isRenderedFileName);
}

function htmlConsidered(names: readonly string[]): boolean {
  return names.some((name) => HTML_FILE.test(name));
}

function htmlVisualOrRuntimeClaim(statement: string, tag: string): boolean {
  if (formatSeat(tag)) return false;
  if (/\bvisual\b/i.test(tag)) return true;
  return HTML_RUNTIME_CLAIM.test(statement);
}

function htmlObservationSeen(evidence: string): boolean {
  return HTML_OBSERVATION.test(evidence);
}

/** Prompt line when the considered set mixes source and a rendered file. */
export function mixedDeliverableNote(names: readonly string[]): string | null {
  if (!mixedSourceAndRender(names)) return null;
  return 'These are separate files. Judge each file the statement names on its own. HTML, CSS, and JS source, comments, and constants are not an observation of a video, image, or screenshot. When the statement says both or all delivered files, any one file failing is No. If the evidence says the check failed, answer No.';
}

function formatSeat(tag: string): boolean {
  return /format/i.test(tag);
}

function saysLeftToRight(text: string): boolean {
  return LEFT_TO_RIGHT.test(text) || FROM_LEFT_TO_RIGHT.test(text);
}

function saysRightToLeft(text: string): boolean {
  if (RIGHT_TO_LEFT.test(text) || FROM_RIGHT_TO_LEFT.test(text)) return true;
  return TOWARD_LEFT.test(text) && !TOWARD_RIGHT.test(text);
}

/** The evidence sentence itself fails the claim the Yes is about to record. */
export function evidenceDeniesYes(statement: string, evidence: string): boolean {
  if (DENIAL.test(evidence) && !/\bdoes not contradict\b/i.test(evidence)) return true;
  const wantsLeftToRight = LEFT_TO_RIGHT.test(statement) && !RIGHT_TO_LEFT.test(statement);
  const wantsRightToLeft = RIGHT_TO_LEFT.test(statement) && !LEFT_TO_RIGHT.test(statement);
  if (wantsLeftToRight && saysRightToLeft(evidence) && !saysLeftToRight(evidence)) return true;
  if (wantsRightToLeft && saysLeftToRight(evidence) && !saysRightToLeft(evidence)) return true;
  const wantsCounter = /\bcounter-?clockwise\b/i.test(statement);
  const wantsClock = /\bclockwise\b/i.test(statement) && !wantsCounter;
  const saysCounter = /\bcounter-?clockwise\b/i.test(evidence);
  const saysClock = /\bclockwise\b/i.test(evidence) && !saysCounter;
  if (wantsCounter && saysClock && !saysCounter) return true;
  if (wantsClock && saysCounter && !saysClock) return true;
  return false;
}

export function filesDisagree(evidence: string): boolean {
  return FILES_DISAGREE.test(evidence);
}

/**
 * Returns replacement evidence when this Yes must not be stored, or null when
 * the verdict can stand. Format seats may still cite FILE FACTS and markup.
 */
export function rejectRecordedPass(input: {
  statement: string;
  tag: string;
  evidence: string;
  answer: string;
  outputNames: readonly string[];
}): string | null {
  if (input.answer !== 'Yes') return null;
  if (evidenceDeniesYes(input.statement, input.evidence)) return EVIDENCE_DENIES_PASS;
  if (formatSeat(input.tag)) return null;
  const mixed = mixedSourceAndRender(input.outputNames);
  const both = statementRefersToAllOutputs(input.statement);
  if (
    htmlConsidered(input.outputNames) &&
    htmlVisualOrRuntimeClaim(input.statement, input.tag) &&
    !htmlObservationSeen(input.evidence) &&
    !(mixed && both)
  ) {
    return HTML_RUNTIME_NOT_OBSERVED;
  }
  if (!mixed) return null;
  if (!both) return null;
  if (SOURCE_TELL.test(input.evidence) && !HTML_RENDER_SEEN.test(input.evidence)) return SOURCE_DOES_NOT_PROVE_FILE;
  if (MOTION_OVER_TIME.test(input.statement) && !HTML_RENDER_SEEN.test(input.evidence)) return MOTION_NOT_OBSERVED;
  return null;
}

/**
 * After a run is assembled: a both-files Yes that cites source cannot stand
 * beside evidence that the rendered file is not that source.
 */
export function passesContradictedByRun(
  rows: readonly { id: string; statement: string; tag: string; answer: boolean | null; evidence: string }[],
  outputNames: readonly string[],
): { id: string; evidence: string }[] {
  if (!mixedSourceAndRender(outputNames)) return [];
  if (!rows.some((row) => filesDisagree(row.evidence))) return [];
  return rows
    .filter(
      (row) =>
        row.answer === true &&
        !formatSeat(row.tag) &&
        statementRefersToAllOutputs(row.statement) &&
        SOURCE_TELL.test(row.evidence),
    )
    .map((row) => ({ id: row.id, evidence: RUN_DISAGREES }));
}

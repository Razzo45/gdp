import 'server-only';

import { z } from 'zod';
import {
  AUTORATER_STRICT_APPENDIX,
  autorateStrictnessFromEnv,
  strictnessRejectYes,
  strictnessTemperature,
  strictnessUsesGuards,
  strictnessUsesPrompt,
  type AutorateStrictness,
} from '@/domain/autorateStrictness';
import { mixedDeliverableNote, passesContradictedByRun, rejectRecordedPass } from '@/domain/gradeEvidence';
import { acceptancePromptBlock, applyInferredScope, observationKey, resolveGradeFiles, taskBodyPromptBlock } from '@/domain/fileScope';
import { env } from '@/lib/env';
import { GeminiError, generateJson, tightenSendParts, type MediaPart } from '@/lib/ai/gemini';
import type { PreparedFile } from '@/lib/ai/media';

/**
 * The autorater. Grades Precise Boolean statements against a frozen
 * observation: the considered deliverable(s) and only the inputs that seat
 * required. Same rule as legacy, with three enhancements:
 *  - Seats that share that observation are graded in one structured call.
 *  - Default seats pick up a unique filename match (or the sole deliverable)
 *    so factory rows stay tight without a silent dump of every attachment.
 *  - A named file that does not resolve is an error, never extra evidence.
 */

const GRADE_CONTEXT_CHARS = 800;

export interface GradeStatement {
  id: string;
  /** Global seat 1…N (Format then Content then Visual). Sent to the model as s001. */
  seat?: number;
  statement: string;
  tag: string;
  scope: 'output' | 'inputs';
  inputFileIds: string[];
  outputFile: string | null;
}

export interface GradeInput {
  statements: GradeStatement[];
  /** The deliverables being judged (golden or AI output). */
  outputs: PreparedFile[];
  /** Task inputs that statements may reference by file id. */
  inputs: PreparedFile[];
  taskContext: string;
  /** Full Catalog brief, attached only when a seat links the task body. */
  taskBody?: string;
  /** Catalog acceptance criteria (+ additional), attached only when a seat links them. */
  acceptanceCriteria?: string;
  /** Pre-computed defect inventory, shared across stability passes. */
  defectInventory?: string[];
  /** Per-observation inventory reused across Stability passes. */
  inventoryByKey?: Record<string, string[]>;
  model?: string;
  temperature?: number;
  onBatch?: (partial: GradeResult) => Promise<void> | void;
  /** Seats per Gemini call. Stability leaves this unset so each seat is graded alone. */
  batchSize?: number;
  /** Archive/video Stability grades one batch at a time so a zip cannot fan out ten full-site prompts. */
  serialBatches?: boolean;
  /** Override AUTORATE_STRICTNESS for dry-runs and tests (does not write the env). */
  strictness?: AutorateStrictness;
}

export interface GradeResult {
  answers: Record<string, boolean>;
  evidence: Record<string, string>;
  errors: Record<string, string>;
  model: string;
  usage: { promptTokens: number; outputTokens: number; totalTokens: number; calls: number };
  defectInventory: string[];
  inventoryByKey: Record<string, string[]>;
}

/** Evidence field listed before answer so the model is nudged to observe first. */
export const AutorateVerdicts = z.object({
  verdicts: z
    .array(
      z.object({
        id: z.string(),
        evidence: z.string(),
        answer: z.enum(['Yes', 'No']),
      }),
    )
    .min(1),
});
const Verdicts = AutorateVerdicts;

export function autoraterSystemFor(level: AutorateStrictness): string {
  return strictnessUsesPrompt(level) ? `${AUTORATER_SYSTEM}\n${AUTORATER_STRICT_APPENDIX}` : AUTORATER_SYSTEM;
}

const Inventory = z.object({ defects: z.array(z.string()).max(18) });

/** Gemini 3 ignores a token budget above 0 and thinks HIGH. Archives, HTML, and stills stay LOW so the verdict JSON still fits. */
export const AUTORATE_THINKING_LEVEL = 'LOW' as const;
/** First ping and the one solo retry share this so the JSON verdict still fits after thinking. */
export const AUTORATE_OUTPUT_TOKENS = 8192;
export const INVENTORY_UNAVAILABLE = '__inventory_unavailable__';

export const AUTORATER_SYSTEM = `You are a rubric autorater. You have no preference for Yes or No, no target
score, and you do not know or care whether the file is a Golden or an AI output.
Grade the statement as written against the attached files only.

You will be shown numbered affirmative statements and the FILES they are graded
against: CONSIDERED OUTPUT attachments (the work being judged) and, when relevant,
SUBMITTED INPUT attachments. Treat the attachments and any FILE FACTS / text
digests as the files themselves. Think through each claim before you answer.
A TASK BODY or ACCEPTANCE CRITERIA block is reference text from the task: use it
to know what was required, never as evidence that the output delivers it.

Grade EVERY statement independently, as if it were sent alone. Shared files
are not shared verdicts. Do not carry a Yes or a No from a neighbouring seat,
do not keep a running score, and do not pattern-match the list. For each,
answer exactly Yes or No and give ONE SENTENCE of evidence citing the specific
element of the attached files you used.

The user message always includes a STATEMENTS TO GRADE block. Grade those
claims. Reciting an unrelated FILE FACT, code constant, regex or colour list
is not a grade. If you cannot see the numbered statements, answer No and say
which claim you could not verify — do not invent a different claim.

Yes = you located the claim on the files and confirmed it holds.
No = the statement does not hold, OR you cannot verify it from the files.
Never answer N/A. Every statement always applies. An unverified claim is No.
A close-enough, partial, paraphrased or probable Yes is a No.

Rules:
- Answer only the claim in that statement. Do not fail extra faults the statement
  did not ask about. Do not pass a claim you did not verify.
- Do not invent content that is not evidenced; do not deny content that is
  plainly present in an attachment or digest.
- If a statement names a specific file, evaluate that file (match by filename even
  if the path differs slightly).
- INSPECT attached images, video, audio, PDF and rendered slide/page stills.
  Prefer what you see/hear over a text summary when they conflict. A slide still
  labelled "slide N" is that page of the deck.
- JPEG or PDF attachments labelled as slide/page stills or a PDF render of a
  PPTX/DOCX/XLSX are views of that Office file. FILE FACTS Kind is the
  deliverable format. Do not answer that the file is a JPEG rather than a PPTX.
  Packaged slide/page size and aspect come from FILE FACTS, not from a still's
  pixel dimensions. Stretch or squash of an embedded picture comes from FILE FACTS
  Pictures lines; stills may crop instead of stretch.
- For video/audio: only claim events, dialogue or specs evidenced in the clip.
  If you did not hear the required words or see the required beat, answer No.
  Exact wording: a paraphrase is a No.
- Logical consistency is mandatory: the Yes/No MUST agree with the evidence sentence.
- "rather than X" / "instead of X" / "free of X" / "contains no X": Yes only after
  you inspect the full deliverable and X is absent. If you cannot review the full
  timeline, answer No. One instance of X is No.
- If a statement requires a measurement (dimension, ratio, count, duration,
  contrast, codec, colour space, loudness, font size in pt), state the measured
  value in the evidence. Yes only when FILE FACTS or a visible on-screen readout
  give that value. Do not infer H.264, Rec.709, peak levels or duration by eye.
- Font size in points (pt): Yes only when FILE FACTS list a text/font size that
  covers the claimed element (lines such as "Font sizes used on slides (pt)",
  "Font size samples", "Text sizes used (pt)", or "Text size samples"). If FILE
  FACTS lack the size for the claimed element, answer No with evidence exactly:
  font size not present in FILE FACTS. Never invent, guess, or eye-estimate a pt
  value from stills, a PDF render, or a brand style-guide prescription.
- Container / metadata 16:9 is not proof the picture fills the frame. Letterboxing,
  pillarboxing, clipping and safe-area claims are judged from the picture, not
  the file header.
- Do not answer probabilistically. Do not invent canvas sizes, colours or contrast
  failures that contradict the attachment.
- NAMING WHAT YOU PERCEIVE: do not assert labels the deliverable does not clearly
  show. If unsure what an element is, describe it neutrally and answer No if the
  claim depends on that label.
- Judge only what you can verify on the files. "Looks fine" is not Yes.
- SUBMITTED INPUTS: when a statement requires fidelity to them, compare the
  deliverable to those refs. Overall impression is not a match.
- VERIFICATION BURDEN: a correspondence claim may only be Yes after you locate
  the corresponding elements on BOTH sides.
- Your evidence must describe THE DELIVERABLE. Restating the brief is not evidence.
- COMPOSITE/COLLAGE: pasted insets, swatch strips, cutout photos or moodboard
  elements ARE part of the deliverable when the statement is about the finished work.
- Soft presence is not enough when the statement requires a match, a measurement
  or a free-of check.
- MULTIPLE DELIVERABLES: if a statement applies to all deliverables and any one
  of them fails the claim, answer No. HTML, CSS, and JS source, comments, and
  constants are not an observation of a video, image, or screenshot sibling.
  Judge each file the statement names. Do not answer Yes when the evidence says
  the check failed or describes the opposite of the direction the statement names.
  On an HTML deliverable, a Yes on a visual or runtime claim must rest on a
  screenshot, a later frame, a runtime observation from the page run, or an
  attached rendered file. Source, comments, constants, and the mere presence of
  a handler or function may explain a No; they must not by themselves produce a Yes.
- DEFECT_INVENTORY is a hint list, not a finding. Use a listed defect only when
  it actually falsifies THIS statement (the statement is about that fault). Never
  No a seat because an unrelated defect is listed. Never quote the inventory as
  evidence for a claim it does not address. An unavailable inventory is not proof
  the file is clean.
- A file marked NOT ATTACHED cannot support a Yes on a statement that depends on
  that file; answer No and say why.
- Source files may arrive as several "part N/M" text blocks; together they are the
  whole file. A text file attached for an HTML, CSS, or JS member is that member's
  complete source, whether the file is standalone or inside a zip. Read every character of it. If that file's note says long lines
  were wrapped, those added newlines are not in the original source: omit them
  when you quote. When a statement asks for the characters that follow an exact
  string, copy those characters from the file. Do not finish an identifier or a
  function name from memory. Do not describe that file as truncated
  HTML or as not attached. Do not say a listed CONSIDERED OUTPUT was truncated or not
  attached unless a NOT ATTACHED line names that file.
- FILE FACTS are authoritative for file size, slide/page counts, packaged aspect, fonts,
  font / text sizes in pt (Font sizes used… / Text sizes used… / size samples),
  embedded-media presence, embedded-picture stretch or squash (Pictures lines), duration, codec, channel layout, loudness, peak/RMS
  level, left-right channel level difference, clipping, silence gaps, stereo
  correlation, DC offset and bit depth. They do not decide picture-level
  letterboxing, colour look, or spoken content. For stretch/squash of an Office
  picture, believe FILE FACTS Pictures — stills may crop instead of stretch. Use the FILE FACTS file-size line
  for any MB/KB size claim; do not infer size from page count or how "lightweight"
  the document looks. Use the FILE FACTS loudness / channel-level / clipping /
  silence / stereo lines for those claims; do not guess them by ear. Use FILE
  FACTS font/text size lines for any pt claim; never invent a pt value.
- Embedded images attached after NO FULL-PAGE RENDER may support photograph/asset
  claims. Format, slide/page count and packaged size still come from FILE FACTS.
  For slide-level layout, spacing or typography you cannot see, the statement
  does not hold.
- If the files do not show the claimed property, or you cannot verify it, the
  statement does not hold. Do not guess it in to make Yes. Do not invent a
  defect to make No.

Return JSON only: { "verdicts": [ { "id": "<seat id like s008>", "evidence": "<one sentence of what you observed>", "answer": "Yes" | "No" } ] }
Include every seat id exactly once. Put the seat id only in "id". Write evidence from the files first, then set answer so it agrees with that evidence. Evidence describes the deliverable only — do not write Seat 8, s008, or a UUID in the evidence sentence.`;

export function inventoryPromptBlock(inventory: string[]): string | null {
  if (inventory.includes(INVENTORY_UNAVAILABLE)) {
    return 'DEFECT_INVENTORY: unavailable. Do not treat the deliverable as clean. Verify each statement from the attached files only.';
  }
  const defects = inventory.map((row) => row.trim()).filter((row) => row && row !== INVENTORY_UNAVAILABLE);
  if (!defects.length) return null;
  return `DEFECT_INVENTORY (optional hints, not verdicts). Cite a listed defect in evidence only when this statement is about that defect. A listed defect that this statement does not mention is irrelevant — ignore it. Evidence must describe the attached files.\n${defects.map((row) => `- ${row}`).join('\n')}`;
}

const INVENTORY_GENERIC = new Set([
  'about',
  'after',
  'also',
  'been',
  'button',
  'buttons',
  'color',
  'colors',
  'could',
  'delivered',
  'does',
  'each',
  'every',
  'file',
  'files',
  'from',
  'have',
  'html',
  'image',
  'images',
  'index',
  'into',
  'mobile',
  'none',
  'onto',
  'only',
  'other',
  'output',
  'over',
  'page',
  'pages',
  'same',
  'screen',
  'should',
  'show',
  'shown',
  'shows',
  'such',
  'text',
  'than',
  'that',
  'their',
  'them',
  'then',
  'there',
  'these',
  'this',
  'those',
  'used',
  'using',
  'view',
  'views',
  'website',
  'when',
  'which',
  'while',
  'wide',
  'width',
  'with',
  'would',
]);

function inventoryTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 5 && !INVENTORY_GENERIC.has(token));
}

function inventoryRowFits(statement: string, defect: string): boolean {
  const claim = inventoryTokens(statement);
  const row = inventoryTokens(defect);
  let hits = 0;
  let distinctive = false;
  for (const a of claim) {
    for (const b of row) {
      if (a !== b && !a.startsWith(b) && !b.startsWith(a)) continue;
      hits += 1;
      if (Math.max(a.length, b.length) >= 8) distinctive = true;
    }
  }
  return distinctive || hits >= 2;
}

/** Drop inventory rows that cannot falsify these seats, so they never become a global No. */
export function inventoryRelevantTo(statements: Pick<GradeStatement, 'statement'>[], inventory: string[]): string[] {
  if (inventory.includes(INVENTORY_UNAVAILABLE)) return [INVENTORY_UNAVAILABLE];
  const claims = statements.map((s) => s.statement);
  return inventory.filter((row) => {
    const defect = row.trim();
    return defect && claims.some((claim) => inventoryRowFits(claim, defect));
  });
}

const META_NO_STATEMENT = /no numbered (affirmative )?statements|contains no numbered statements/i;
const CANNOT_VERIFY = /cannot verify|does not show|not (shown|visible|displayed)|static screenshot|no (screenshot|still|frame)/i;
const CLAIMS_UNATTACHED_OR_TRUNCATED =
  /(styles\.css|index\.html|stylesheet|html source|html file).{0,80}not (provided|attached)|not (provided|attached).{0,80}(styles\.css|index\.html|stylesheet)|truncated html|html[^.!?]{0,80}truncated|truncated (html|source|markup)/i;

function observationMarksUnattached(files: { outputs: PreparedFile[]; inputs: PreparedFile[] }): boolean {
  for (const file of [...files.outputs, ...files.inputs]) {
    for (const part of file.parts) {
      if (typeof part === 'string' && /NOT ATTACHED/i.test(part)) return true;
    }
  }
  return false;
}

function sharesClaimToken(statement: string, evidence: string): boolean {
  const claim = inventoryTokens(statement);
  const said = inventoryTokens(evidence);
  for (const a of claim) {
    for (const b of said) {
      if (a === b || a.startsWith(b) || b.startsWith(a)) return true;
    }
  }
  return false;
}

/** False when evidence is a meta-refusal or a recited fact that does not address the claim. */
export function evidenceGradesStatement(statement: string, evidence: string): boolean {
  const text = evidence.trim();
  if (!text) return false;
  if (META_NO_STATEMENT.test(text)) return false;
  if (sharesClaimToken(statement, text)) return true;
  return CANNOT_VERIFY.test(text);
}

const INVENTORY_SYSTEM = `You inspect CONSIDERED OUTPUT attachments (and any SUBMITTED INPUT attachments).
List concrete, falsifiable defects you can actually see. You have no preference
for finding defects or calling the file clean.

Return JSON only: { "defects": [ "<short defect>", ... ] } with at most 18 items, or
{ "defects": [] } if you looked and found none.

Include a defect only when it is clearly visible, for example:
- collage / moodboard / swatch strip / cutout product photos sold as a finished view
- layout mismatch vs SUBMITTED INPUT (wrong counts, mirrored or rearranged zones)
- floating objects, clipping, ungrounded geometry
- garbled AI text / melted letterforms
- wrong materials or palette vs brief/reference when obvious
- unfinished / composite sheet where a clean finished artifact was required

Do NOT invent defects. Do NOT praise. Judge only from what is actually evidenced;
a text digest is a partial view, not proof of truncation or missing content.`;

interface Briefs {
  taskBody?: string;
  acceptanceCriteria?: string;
}

/** Only the virtual inputs this observation selected. */
function briefsFor(selection: { taskBody: boolean; acceptance: boolean }, input: Briefs): Briefs {
  return {
    taskBody: selection.taskBody ? input.taskBody : undefined,
    acceptanceCriteria: selection.acceptance ? (input.acceptanceCriteria ?? '') : undefined,
  };
}

function evidenceParts(
  files: { outputs: PreparedFile[]; inputs: PreparedFile[] },
  taskContext: string,
  inventory: string[],
  allOutputs: boolean,
  briefs: Briefs = {},
): (string | MediaPart)[] {
  const parts: (string | MediaPart)[] = [];
  const context = taskContext.trim();
  if (context) parts.push(`TASK CONTEXT:\n${context.length > GRADE_CONTEXT_CHARS ? `${context.slice(0, GRADE_CONTEXT_CHARS)}\n…` : context}`);
  const body = briefs.taskBody ? taskBodyPromptBlock(briefs.taskBody) : null;
  if (body) parts.push(body);
  if (briefs.acceptanceCriteria !== undefined) parts.push(acceptancePromptBlock(briefs.acceptanceCriteria));
  parts.push(`CONSIDERED_OUTPUTS${allOutputs ? ' (every current deliverable; any one fail → No)' : ''}: ${files.outputs.map((f) => f.name).join(', ') || '(none)'}`);
  const mixed = mixedDeliverableNote(files.outputs.map((file) => file.name));
  if (mixed) parts.push(mixed);
  if (files.inputs.length) parts.push(`SUBMITTED_INPUTS: ${files.inputs.map((f) => f.name).join(', ')}`);
  const inventoryBlock = inventoryPromptBlock(inventory);
  if (inventoryBlock) parts.push(inventoryBlock);
  for (const file of files.outputs) parts.push(...file.parts);
  for (const file of files.inputs) parts.push(...file.parts);
  return tightenSendParts(parts);
}

function promptId(s: GradeStatement): string {
  return typeof s.seat === 'number' && s.seat > 0 ? `s${String(s.seat).padStart(3, '0')}` : s.id;
}

function matchStatement(batch: GradeStatement[], verdictId: string): GradeStatement | undefined {
  const compact = verdictId.trim().replace(/^seat\s+/i, '');
  return batch.find((s) => s.id === verdictId || promptId(s) === verdictId || (s.seat !== undefined && (String(s.seat) === compact || promptId(s) === compact)));
}

export function statementsBlock(statements: GradeStatement[]): string {
  const isolation =
    statements.length > 1
      ? 'ISOLATE EACH STATEMENT. Grade each bracketed id as if it were sent alone. Do not reuse a verdict, evidence sentence, or score from a neighbouring line. A Yes on one seat is not evidence for another.\n'
      : '';
  return `${isolation}STATEMENTS TO GRADE (${statements.length}):\n${statements.map((s) => `[${promptId(s)}] (${s.tag}) ${s.statement}`).join('\n')}`;
}

function fatObservation(files: { outputs: PreparedFile[]; inputs: PreparedFile[] }): boolean {
  return files.outputs.some((file) => file.delivery === 'archive') || files.inputs.some((file) => file.delivery === 'archive');
}

function gradeCallParts(
  files: { outputs: PreparedFile[]; inputs: PreparedFile[] },
  taskContext: string,
  inventory: string[],
  allOutputs: boolean,
  briefs: Briefs,
  statements: GradeStatement[],
): (string | MediaPart)[] {
  const asked = statementsBlock(statements);
  const after = fatObservation(files)
    ? 'GRADE ONLY THE STATEMENT(S) ABOVE AND REPEATED BELOW. An unrelated FILE FACT, code constant, regex or colour list is not evidence for a different claim.'
    : 'GRADE ONLY THE STATEMENT(S) ABOVE AND REPEATED BELOW.';
  return [asked, ...evidenceParts(files, taskContext, inventory, allOutputs, briefs), after, asked];
}

function fileOnTimeline(file: PreparedFile): boolean {
  if (file.parts.some((part) => typeof part !== 'string' && (part.mime.startsWith('video/') || part.mime.startsWith('audio/')))) return true;
  return /\.(mp4|m4v|mov|webm|mkv|mp3|wav|m4a|aac|flac|ogg|aiff)$/i.test(file.name);
}

function timelineObservation(files: { outputs: PreparedFile[]; inputs: PreparedFile[] }): boolean {
  return files.outputs.some(fileOnTimeline) || files.inputs.some(fileOnTimeline);
}

/** Video and audio need a closer look. HIGH empties the verdict JSON against the output cap. */
function gradeThinkingLevel(files: { outputs: PreparedFile[]; inputs: PreparedFile[] }): 'LOW' | 'MEDIUM' {
  return timelineObservation(files) ? 'MEDIUM' : AUTORATE_THINKING_LEVEL;
}

const WHOLE_DELIVERABLE = /\bat all times\b|\bfree of\b|\bcontains no\b|\brather than\b|\binstead of\b|\bwithout\b/i;
const WHOLE_QUANTIFIER = /\b(?:all|every|any)\b/i;
const WHOLE_SCOPE = /\b(?:depicted|depictions|included|across|throughout)\b/i;

function wholeDeliverableClaim(statement: string): boolean {
  return WHOLE_DELIVERABLE.test(statement) || (WHOLE_QUANTIFIER.test(statement) && WHOLE_SCOPE.test(statement));
}

function citesInspection(evidence: string): boolean {
  if (/\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(evidence)) return true;
  if (/\b(?:pages?|slides?|frames?)\s+\d+/i.test(evidence)) return true;
  if (/\b(?:at|from|between|around|near)\s+\d+(?:\.\d+)?\s*(?:s|sec|secs|seconds)\b/i.test(evidence)) return true;
  return /['‘“"][^'’”"\n]{3,}['’”"]/.test(evidence);
}

const UNCITED_TIMELINE_YES = 'The grade did not cite a moment, page, or quoted check, so this whole-deliverable claim is not a Yes.';

function timelineYesNeedsCitation(statement: string, evidence: string, answer: string, files: { outputs: PreparedFile[]; inputs: PreparedFile[] }): boolean {
  return answer === 'Yes' && timelineObservation(files) && wholeDeliverableClaim(statement) && !citesInspection(evidence);
}

function acceptVerdict(
  statement: GradeStatement,
  evidence: string,
  answer: string,
  files: { outputs: PreparedFile[]; inputs: PreparedFile[] },
  firstPing: boolean,
  strictness: AutorateStrictness = 'off',
): boolean {
  if (!evidence) return false;
  if (timelineYesNeedsCitation(statement.statement, evidence, answer, files)) return false;
  if (
    strictnessRejectYes({
      level: strictness,
      statement: statement.statement,
      evidence,
      answer,
      hasTimeline: timelineObservation(files),
    })
  ) {
    return false;
  }
  if (!firstPing) return true;
  if (META_NO_STATEMENT.test(evidence)) return false;
  if (!observationMarksUnattached(files) && CLAIMS_UNATTACHED_OR_TRUNCATED.test(evidence)) return false;
  if (!fatObservation(files)) return true;
  return evidenceGradesStatement(statement.statement, evidence);
}

/** One inventory per distinct observation, reused across Stability passes. */
export async function inventoriesForObservations(input: GradeInput): Promise<Record<string, string[]>> {
  const byKey: Record<string, string[]> = { ...(input.inventoryByKey ?? {}) };
  const outputRefs = input.outputs.map((f) => ({ id: f.id, name: f.name }));
  const inputRefs = input.inputs.map((f) => ({ id: f.id, name: f.name }));
  for (const raw of input.statements) {
    const statement = applyInferredScope(raw, inputRefs, outputRefs);
    const selection = resolveGradeFiles(statement, input.outputs, input.inputs);
    if (!selection.ok) continue;
    const key = observationKey(selection);
    if (byKey[key]) continue;
    byKey[key] = await defectInventory({
      outputs: selection.outputs,
      inputs: selection.inputs,
      taskContext: input.taskContext,
      ...briefsFor(selection, input),
      model: input.model,
    });
  }
  return byKey;
}

export async function defectInventory(input: Pick<GradeInput, 'outputs' | 'inputs' | 'taskContext' | 'taskBody' | 'acceptanceCriteria' | 'model'>): Promise<string[]> {
  if (input.outputs.length === 0) return [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const result = await generateJson({
        model: input.model,
        system: INVENTORY_SYSTEM,
        parts: evidenceParts({ outputs: input.outputs, inputs: input.inputs }, input.taskContext, [], input.outputs.length > 1, { taskBody: input.taskBody, acceptanceCriteria: input.acceptanceCriteria }),
        schema: Inventory,
        temperature: 0.1,
        maxOutputTokens: 2048,
        thinkingLevel: AUTORATE_THINKING_LEVEL,
      });
      return result.value.defects.map((d) => d.trim()).filter(Boolean);
    } catch {
      if (attempt === 2) return [INVENTORY_UNAVAILABLE];
    }
  }
  return [INVENTORY_UNAVAILABLE];
}

const CHARACTER_QUOTE = /quote the \d+ characters that immediately follow/i;

const CharacterQuotes = z.object({
  quotes: z.array(z.object({ id: z.string(), characters: z.string() })).min(1),
});

/** A long rubric prompt makes the model finish minified identifiers. Copying is a separate call on the same attachments. */
const CHARACTER_QUOTE_SYSTEM = `Copy characters from the attached source files. Do not complete code from memory.
If a file note says long lines were wrapped with newlines, those added newlines are not in the original file: omit them from the copy.
Return JSON only: { "quotes": [ { "id": "<seat id>", "characters": "<exact characters>" } ] }.
The characters value is only the copied characters, with no sentence around them.`;

export async function gradeStatements(input: GradeInput): Promise<GradeResult> {
  const model = input.model ?? env().GEMINI_MODEL;
  const batchSize = input.batchSize ?? env().AUTORATE_BATCH_SIZE;
  const strictness = input.strictness ?? autorateStrictnessFromEnv(env().AUTORATE_STRICTNESS);
  const system = autoraterSystemFor(strictness);
  const result: GradeResult = {
    answers: {},
    evidence: {},
    errors: {},
    model,
    usage: { promptTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 },
    defectInventory: input.defectInventory ?? [],
    inventoryByKey: { ...(input.inventoryByKey ?? {}) },
  };
  if (input.outputs.length === 0) {
    for (const s of input.statements) result.errors[s.id] = 'No deliverable files were available to grade against.';
    return result;
  }

  const outputRefs = input.outputs.map((f) => ({ id: f.id, name: f.name }));
  const inputRefs = input.inputs.map((f) => ({ id: f.id, name: f.name }));
  const resolved = new Map<string, { statement: GradeStatement; files: { outputs: PreparedFile[]; inputs: PreparedFile[] }; allOutputs: boolean; briefs: Briefs; key: string }>();
  for (const raw of input.statements) {
    const statement = applyInferredScope(raw, inputRefs, outputRefs);
    const selection = resolveGradeFiles(statement, input.outputs, input.inputs);
    if (!selection.ok) {
      result.errors[raw.id] = selection.error;
      continue;
    }
    const key = observationKey(selection);
    resolved.set(raw.id, { statement, files: { outputs: selection.outputs, inputs: selection.inputs }, allOutputs: selection.allOutputs, briefs: briefsFor(selection, input), key });
  }

  const groups = new Map<string, GradeStatement[]>();
  for (const entry of resolved.values()) {
    groups.set(entry.key, [...(groups.get(entry.key) ?? []), entry.statement]);
  }
  const batches: GradeStatement[][] = [];
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += batchSize) batches.push(group.slice(i, i + batchSize));
  }

  const gradeBatch = async (batch: GradeStatement[]): Promise<void> => {
    const entry = resolved.get(batch[0]!.id)!;
    const files = entry.files;
    if (!result.inventoryByKey[entry.key]) {
      result.inventoryByKey[entry.key] = input.defectInventory ?? (await defectInventory({ outputs: files.outputs, inputs: files.inputs, taskContext: input.taskContext, ...entry.briefs, model }));
    }
    const inventory = result.inventoryByKey[entry.key] ?? [];
    result.defectInventory = [...new Set([...result.defectInventory, ...inventory.filter((row) => row !== INVENTORY_UNAVAILABLE)])];
    const scoped = inventoryRelevantTo(batch, inventory);
    const parts = gradeCallParts(files, input.taskContext, scoped, entry.allOutputs, entry.briefs, batch);
    const wanted = new Set(batch.map((s) => s.id));
    const temperature = input.temperature ?? strictnessTemperature(strictness);
    if (batch.every((statement) => CHARACTER_QUOTE.test(statement.statement))) {
      try {
        const copied = await generateJson({
          model,
          system: CHARACTER_QUOTE_SYSTEM,
          parts,
          schema: CharacterQuotes,
          temperature,
          maxOutputTokens: AUTORATE_OUTPUT_TOKENS,
          thinkingLevel: 'LOW',
        });
        record(result, copied);
        for (const quote of copied.value.quotes) {
          const statement = matchStatement(batch, quote.id);
          if (!statement || !wanted.has(statement.id)) continue;
          const characters = quote.characters.trim();
          result.answers[statement.id] = characters.length > 0 && characters !== 'NOT_FOUND';
          result.evidence[statement.id] = characters === 'NOT_FOUND' || !characters
            ? 'The requested characters were not found in the attached source.'
            : `The characters immediately following the requested text are "${characters}".`;
          wanted.delete(statement.id);
        }
        if (wanted.size === 0) {
          await input.onBatch?.(result);
          return;
        }
      } catch (error) {
        const message = error instanceof GeminiError ? error.message : 'Grading failed.';
        if (error instanceof GeminiError && (error.kind === 'rate_limit' || error.kind === 'storage_full' || error.kind === 'auth' || error.kind === 'not_configured' || error.kind === 'too_large')) {
          for (const id of wanted) result.errors[id] = message;
          await input.onBatch?.(result);
          return;
        }
      }
    }
    try {
      const response = await generateJson({ model, system, parts, schema: Verdicts, temperature, maxOutputTokens: AUTORATE_OUTPUT_TOKENS, thinkingLevel: gradeThinkingLevel(files) });
      record(result, response);
      for (const verdict of response.value.verdicts) {
        const statement = matchStatement(batch, verdict.id);
        if (!statement || !wanted.has(statement.id)) continue;
        const evidence = verdict.evidence.trim();
        if (recordUngroundedPass(result, statement, evidence, verdict.answer, files.outputs.map((file) => file.name))) {
          wanted.delete(statement.id);
          continue;
        }
        if (!acceptVerdict(statement, evidence, verdict.answer, files, true, strictness)) continue;
        result.answers[statement.id] = verdict.answer === 'Yes';
        result.evidence[statement.id] = evidence;
        wanted.delete(statement.id);
      }
    } catch (error) {
      const message = error instanceof GeminiError ? error.message : 'Grading failed.';
      if (error instanceof GeminiError && (error.kind === 'rate_limit' || error.kind === 'storage_full' || error.kind === 'auth' || error.kind === 'not_configured' || error.kind === 'too_large')) {
        for (const id of wanted) result.errors[id] = message;
        await input.onBatch?.(result);
        return;
      }
    }
    // Same token cap as the first ping. 1024 with a 2048 thinking budget returned `{verdicts:[]}`.
    for (const id of wanted) {
      const statement = batch.find((s) => s.id === id)!;
      try {
        const retryHint =
          strictnessUsesPrompt(strictness) || strictnessUsesGuards(strictness)
            ? 'RETRY: Do not cite Font Usage, usage notes, 5400K labels, WCAG claims, or other self-assessment text as proof of appearance. Observe the rendered instance (or answer No). Cite a timestamp for video free-of / consistency Yes.'
            : null;
        const retryParts = [
          ...gradeCallParts(files, input.taskContext, inventoryRelevantTo([statement], inventory), entry.allOutputs, entry.briefs, [statement]),
          ...(retryHint ? [retryHint] : []),
        ];
        const response = await generateJson({ model, system, parts: retryParts, schema: Verdicts, temperature, maxOutputTokens: AUTORATE_OUTPUT_TOKENS, thinkingLevel: gradeThinkingLevel(files) });
        record(result, response);
        const verdict = response.value.verdicts.find((v) => matchStatement([statement], v.id)) ?? response.value.verdicts[0];
        if (!verdict) throw new GeminiError('invalid_output', 'Gemini returned no verdict for the statement.');
        const evidence = verdict.evidence.trim();
        if (!evidence) throw new GeminiError('invalid_output', 'Gemini returned a verdict with no evidence.');
        if (recordUngroundedPass(result, statement, evidence, verdict.answer, files.outputs.map((file) => file.name))) {
          continue;
        }
        if (timelineYesNeedsCitation(statement.statement, evidence, verdict.answer, files)) {
          result.answers[id] = false;
          result.evidence[id] = UNCITED_TIMELINE_YES;
        } else {
          const forced = strictnessRejectYes({
            level: strictness,
            statement: statement.statement,
            evidence,
            answer: verdict.answer,
            hasTimeline: timelineObservation(files),
          });
          if (forced) {
            result.answers[id] = false;
            result.evidence[id] = forced;
          } else {
            result.answers[id] = verdict.answer === 'Yes';
            result.evidence[id] = evidence;
          }
        }
      } catch (error) {
        result.errors[id] = error instanceof GeminiError ? error.message : 'Grading failed.';
      }
    }
    await input.onBatch?.(result);
  };

  if (input.serialBatches) {
    for (const batch of batches) await gradeBatch(batch);
  } else {
    await Promise.all(batches.map(gradeBatch));
  }
  const outputNames = input.outputs.map((file) => file.name);
  for (const flip of passesContradictedByRun(
    input.statements.map((statement) => ({
      id: statement.id,
      statement: statement.statement,
      tag: statement.tag,
      answer: result.answers[statement.id] ?? null,
      evidence: result.evidence[statement.id] ?? '',
    })),
    outputNames,
  )) {
    result.answers[flip.id] = false;
    result.evidence[flip.id] = flip.evidence;
  }
  return result;
}

function recordUngroundedPass(result: GradeResult, statement: GradeStatement, evidence: string, answer: string, outputNames: string[]): boolean {
  const denied = rejectRecordedPass({ statement: statement.statement, tag: statement.tag, evidence, answer, outputNames });
  if (!denied) return false;
  result.answers[statement.id] = false;
  result.evidence[statement.id] = denied;
  return true;
}

function record(result: GradeResult, response: { usage: { promptTokens: number; outputTokens: number; totalTokens: number } }): void {
  result.usage.calls += 1;
  result.usage.promptTokens += response.usage.promptTokens;
  result.usage.outputTokens += response.usage.outputTokens;
  result.usage.totalTokens += response.usage.totalTokens;
}

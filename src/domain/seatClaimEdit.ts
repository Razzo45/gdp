/**
 * When a seat's claim wording changes, drop stale applicability notes and
 * re-infer file scope so leftover chips cannot silently steer grading.
 */

import { inferFileScope, type ScopeFile, type SeatScope, type StatementScope } from './fileScope';

export type SeatClaimFields = {
  statement: string;
  notes: string;
  scope: StatementScope;
  inputFileIds: string[];
  outputFile: string | null;
};

export type ClaimEditPatch = {
  statement: string;
  notes: string;
  scope: StatementScope;
  inputFileIds: string[];
  outputFile: string | null;
  claimChanged: boolean;
  scopeReinferred: boolean;
};

export function claimTextChanged(before: string, after: string): boolean {
  return before.trim() !== after.trim();
}

/**
 * Apply a new claim string: unchanged (trim-equal) keeps notes/scope;
 * otherwise clears notes and replaces scope with `inferFileScope` for the new text.
 */
export function applyClaimEdit(
  seat: SeatClaimFields,
  nextStatement: string,
  inputs: readonly ScopeFile[],
  outputs: readonly ScopeFile[],
): ClaimEditPatch {
  if (!claimTextChanged(seat.statement, nextStatement)) {
    return {
      statement: nextStatement,
      notes: seat.notes,
      scope: seat.scope,
      inputFileIds: seat.inputFileIds,
      outputFile: seat.outputFile,
      claimChanged: false,
      scopeReinferred: false,
    };
  }
  const inferred: SeatScope = inferFileScope(nextStatement, inputs, outputs);
  return {
    statement: nextStatement,
    notes: '',
    scope: inferred.scope,
    inputFileIds: inferred.inputFileIds,
    outputFile: inferred.outputFile,
    claimChanged: true,
    scopeReinferred: true,
  };
}

/** Fields safe to merge into a seat draft after Keep / manual claim edit. */
export function claimEditDraftPatch(patch: ClaimEditPatch): Pick<SeatClaimFields, 'statement' | 'notes' | 'scope' | 'inputFileIds' | 'outputFile'> {
  return {
    statement: patch.statement,
    notes: patch.notes,
    scope: patch.scope,
    inputFileIds: patch.inputFileIds,
    outputFile: patch.outputFile,
  };
}

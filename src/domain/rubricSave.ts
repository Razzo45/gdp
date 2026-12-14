/** Autosave vs an explicit click (paste, bank keep/add). */
export type RubricSaveSource = 'autosave' | 'action';

/** Fields the rubric PUT round-trips; used to detect keystrokes that landed after the body was built. */
export type RubricSaveSnapshot = {
  id: string;
  statement: string;
  notes: string;
  scope: string;
  inputFileIds: readonly string[];
  outputFile: string | null;
  tag: string;
  family: string;
  claimKey: string | null;
};

/** One in-flight PUT. A second keystroke queues instead of racing the same revision. */
export function beginRubricSave(sending: boolean): 'send' | 'queue' {
  return sending ? 'queue' : 'send';
}

/** After the in-flight PUT settles, send the queued keystrokes or go idle. */
export function afterRubricSave(queued: boolean): 'idle' | 'send' {
  return queued ? 'send' : 'idle';
}

/** Autosave 409 is our own overlap or a pulse. An explicit action still tells the user. */
export function quietRubricConflict(source: RubricSaveSource): boolean {
  return source === 'autosave';
}

/** Drop ids this PUT already sent. Later keystrokes on other seats stay dirty. */
export function leftoverDirty(current: ReadonlySet<string>, savedIds: readonly string[]): Set<string> {
  const next = new Set(current);
  for (const id of savedIds) next.delete(id);
  return next;
}

export function rubricSaveSnapshotEqual(a: RubricSaveSnapshot, b: RubricSaveSnapshot): boolean {
  return (
    a.id === b.id &&
    a.statement === b.statement &&
    a.notes === b.notes &&
    a.scope === b.scope &&
    a.outputFile === b.outputFile &&
    a.tag === b.tag &&
    a.family === b.family &&
    a.claimKey === b.claimKey &&
    a.inputFileIds.length === b.inputFileIds.length &&
    a.inputFileIds.every((id, i) => id === b.inputFileIds[i])
  );
}

/**
 * After a rubric PUT returns, only echo server rows for seats whose local draft
 * still matches the upsert we sent. Mid-flight typing stays local and dirty so
 * controlled inputs are not reset under the caret.
 */
export function mergeRubricSaveDrafts<T extends RubricSaveSnapshot>(
  current: readonly T[],
  serverById: ReadonlyMap<string, T>,
  savedIds: readonly string[],
  sentById: ReadonlyMap<string, RubricSaveSnapshot>,
): { drafts: T[]; caughtUpIds: string[] } {
  const saved = new Set(savedIds);
  const caughtUpIds: string[] = [];
  const drafts = current
    .filter((row) => serverById.has(row.id) || !saved.has(row.id) || !sentById.has(row.id))
    .map((row) => {
      if (!saved.has(row.id) || !serverById.has(row.id)) return row;
      const sent = sentById.get(row.id);
      if (sent && rubricSaveSnapshotEqual(row, sent)) {
        caughtUpIds.push(row.id);
        return serverById.get(row.id)!;
      }
      return row;
    });
  return { drafts, caughtUpIds };
}

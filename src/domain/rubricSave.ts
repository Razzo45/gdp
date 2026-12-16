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
 *
 * A rejected save (`rejected`) must not put the previous sentence back. If the
 * server row's statement is not the one we sent, the local sentence stays and
 * the seat stays dirty so the edit retries at the new revision.
 */
export function mergeRubricSaveDrafts<T extends RubricSaveSnapshot>(
  current: readonly T[],
  serverById: ReadonlyMap<string, T>,
  savedIds: readonly string[],
  sentById: ReadonlyMap<string, RubricSaveSnapshot>,
  mode: 'applied' | 'rejected' = 'applied',
): { drafts: T[]; caughtUpIds: string[] } {
  const saved = new Set(savedIds);
  const caughtUpIds: string[] = [];
  const drafts = current
    .filter((row) => serverById.has(row.id) || !saved.has(row.id) || !sentById.has(row.id))
    .map((row) => {
      if (!saved.has(row.id) || !serverById.has(row.id)) return row;
      const sent = sentById.get(row.id);
      const server = serverById.get(row.id)!;
      if (sent && rubricSaveSnapshotEqual(row, sent)) {
        if (mode === 'rejected' && server.statement !== row.statement) return row;
        caughtUpIds.push(row.id);
        return server;
      }
      return row;
    });
  return { drafts, caughtUpIds };
}

/**
 * Copy server rows onto the visible drafts. A dirty or deleted seat keeps its
 * local text. Every other seat, including one just swapped, takes the server sentence.
 * Local-only rows that are still dirty (a new seat not saved yet) stay on the list.
 */
export function mergeVisibleDrafts<T extends { id: string }>(
  current: readonly T[],
  server: readonly T[],
  keepLocalIds: ReadonlySet<string>,
): T[] {
  const localById = new Map(current.map((row) => [row.id, row]));
  const seen = new Set<string>();
  const next = server.map((row) => {
    seen.add(row.id);
    const local = localById.get(row.id);
    if (local && keepLocalIds.has(row.id)) return local;
    return row;
  });
  for (const local of current) {
    if (!seen.has(local.id) && keepLocalIds.has(local.id)) next.push(local);
  }
  return next;
}

/** A stored grade belongs on screen only while the draft is still that sentence. */
export function gradeMatchesStatement(saved: string | null | undefined, draft: string): boolean {
  if (saved == null) return true;
  return saved.trim() === draft.trim();
}

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RubricStatement } from '@/db/schema';
import { parseBank, type BankCandidate } from '@/domain/bank';
import { EVIDENCE_MIN_CHARS } from '@/domain/gates';
import type { LintResult } from '@/domain/lint';
import { lintStatement } from '@/domain/lint';
import { discriminationOf, isSoftSeat, seatedStrengthOf } from '@/domain/discrimination';
import { ACCEPTANCE, acceptanceSelected, AUTO_OUTPUT, applyInferredScope, TASK_BODY, taskBodySelected } from '@/domain/fileScope';
import { jobProgressView } from '@/domain/freshness';
import { MAX_ROUGH_CHARS, aliasTag, familyLabels, familyOfTag, familyWord, honorSeatedTag, isRubricTag, quotaCaption, quotaSpread, seatedFamily, seatLabel, seatsInDisplayOrder, tagStyleOf, tagsForStyle, withSeatLabels, type Family, type RubricTag, type TagStyle } from '@/domain/rubric';
import { afterRubricSave, beginRubricSave, gradeMatchesStatement, leftoverDirty, mergeRubricSaveDrafts, mergeVisibleDrafts, quietRubricConflict, type RubricSaveSource } from '@/domain/rubricSave';
import { applyClaimEdit, claimEditDraftPatch } from '@/domain/seatClaimEdit';
import { PasteRubricModal } from './PasteRubricModal';
import { formatWeight, normalisedWeights, scoreSeats } from '@/domain/weights';
import { Choice } from '../Choice';
import { focusNextSeat, gradeFromKey } from '../seatKeys';
import { ApiError, api, uuid } from '../client';
import { BankBrowser, type BankFocus } from './BankBrowser';
import type { PanelProps } from './TaskWorkspace';

type Draft = {
  id: string;
  family: Family;
  tag: string;
  statement: string;
  notes: string;
  scope: 'output' | 'inputs';
  inputFileIds: string[];
  outputFile: string | null;
  claimKey: string | null;
  isNew?: boolean;
};

type Proposal = { statementId: string; kind: 'polish' | 'harden' | 'lint' | 'swap'; text: string; original?: string; rationale?: string; claimKey?: string };

const toDraft = (s: RubricStatement): Draft => ({
  id: s.id,
  family: seatedFamily(s),
  tag: s.tag,
  statement: s.statement,
  notes: s.notes,
  scope: s.scope,
  inputFileIds: s.inputFileIds,
  outputFile: s.outputFile,
  claimKey: s.claimKey,
});
const FAMILY_ORDER: Family[] = ['format', 'content', 'visual'];
function familyHeading(style: ReturnType<typeof tagStyleOf>): Record<Family, string> {
  return { format: 'Format & File', content: 'Content', visual: familyWord(style) };
}

export function RubricEditor({ view, refresh, notify }: PanelProps) {
  const rubric = view.rubric;
  const editable = view.can.editRubric;
  const reviewer = view.can.review && view.submission.stage === 'review';
  const [drafts, setDrafts] = useState<Draft[]>(() => rubric?.statements.map(toDraft) ?? []);
  const [revision, setRevision] = useState(rubric?.revision ?? 0);
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [deleted, setDeleted] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState<'idle' | 'saving' | 'saved' | 'conflict' | 'error'>('idle');
  const [seeds, setSeeds] = useState(rubric?.seeds.join('\n') ?? '');
  const seedProblem = seeds.length > MAX_ROUGH_CHARS ? `Notes are longer than ${MAX_ROUGH_CHARS} characters.` : null;
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [bankFocus, setBankFocus] = useState<BankFocus | null>(null);
  const [swapPick, setSwapPick] = useState<{ rowId: string; candidates: BankCandidate[] } | null>(null);
  const [scopeReviewIds, setScopeReviewIds] = useState<Set<string>>(() => new Set());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveRef = useRef<(source?: RubricSaveSource) => Promise<number>>(async () => 0);
  const revisionRef = useRef(revision);
  const dirtyRef = useRef(dirty);
  const deletedRef = useRef(deleted);
  const draftsRef = useRef(drafts);
  const sendingRef = useRef<Promise<number> | null>(null);
  const queuedRef = useRef(false);
  const browserRef = useRef<HTMLDivElement | null>(null);
  const bank = useMemo(() => parseBank(rubric?.generation), [rubric?.generation]);
  revisionRef.current = revision;
  dirtyRef.current = dirty;
  deletedRef.current = deleted;
  draftsRef.current = drafts;

  useEffect(() => {
    if (!rubric) return;
    const serverDrafts = rubric.statements.map(toDraft);
    if (rubric.revision === revisionRef.current && serverDrafts.length === draftsRef.current.length) return;
    const keep = new Set<string>([...dirtyRef.current, ...deletedRef.current]);
    const next = mergeVisibleDrafts(draftsRef.current, serverDrafts, keep);
    draftsRef.current = next;
    setDrafts(next);
    setRevision(rubric.revision);
    revisionRef.current = rubric.revision;
    // Dirty seats stay local. A clean seat, including one just swapped, takes the server sentence.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rubric?.id, rubric?.revision, rubric?.statements.length]);

  const save = useCallback(async (source: RubricSaveSource = 'autosave'): Promise<number> => {
    if (!rubric) return revisionRef.current;
    if (beginRubricSave(sendingRef.current !== null) === 'queue') {
      queuedRef.current = true;
      return sendingRef.current ?? revisionRef.current;
    }

    const flush = async (): Promise<number> => {
      const dirtyNow = dirtyRef.current;
      const deletedNow = deletedRef.current;
      const draftsNow = draftsRef.current;
      if (dirtyNow.size === 0 && deletedNow.size === 0) return revisionRef.current;
      setSaving('saving');
      const upserts = draftsNow.filter((d) => dirtyNow.has(d.id)).map(({ isNew: _isNew, ...rest }) => rest);
      const deletes = [...deletedNow];
      const savedIds = [...upserts.map((row) => row.id), ...deletes];
      const sentById = new Map(upserts.map((row) => [row.id, row]));
      try {
        const result = await api<{ revision: number; statements: RubricStatement[]; warnings: { statementId: string; reasons: string[] }[] }>(`/api/submissions/${view.submission.id}/rubric`, {
          method: 'PUT',
          body: { revision: revisionRef.current, upserts, deletes, order: draftsNow.map((d) => d.id) },
        });
        revisionRef.current = result.revision;
        setRevision(result.revision);
        const serverById = new Map(result.statements.map((s) => [s.id, toDraft(s)]));
        deletedRef.current = leftoverDirty(deletedRef.current, deletes);
        setDrafts((current) => {
          const kept = current.filter((d) => serverById.has(d.id) || dirtyRef.current.has(d.id));
          const { drafts, caughtUpIds } = mergeRubricSaveDrafts(kept, serverById, savedIds, sentById);
          dirtyRef.current = leftoverDirty(dirtyRef.current, caughtUpIds);
          draftsRef.current = drafts;
          return drafts;
        });
        setDirty(dirtyRef.current);
        setDeleted(deletedRef.current);
        setSaving('saved');
        return result.revision;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409 && Array.isArray(error.detail['statements'])) {
          const nextRevision = Number(error.detail['revision'] ?? revisionRef.current);
          revisionRef.current = nextRevision;
          setRevision(nextRevision);
          const server = error.detail['statements'] as RubricStatement[];
          const serverById = new Map(server.map((s) => [s.id, toDraft(s)]));
          deletedRef.current = leftoverDirty(deletedRef.current, deletes);
          setDrafts((current) => {
            // A rejected save keeps the sentence that was just written. Other seats take the
            // server list, so a swap is not stuck behind this conflict. Dirty seats stay local.
            const ordered = server.map((row) => current.find((d) => d.id === row.id) ?? toDraft(row));
            const { drafts, caughtUpIds } = mergeRubricSaveDrafts(ordered, serverById, savedIds, sentById, 'rejected');
            dirtyRef.current = leftoverDirty(dirtyRef.current, caughtUpIds);
            const protect = new Set<string>([...dirtyRef.current, ...deletedRef.current]);
            const next = mergeVisibleDrafts(drafts, server.map(toDraft), protect);
            draftsRef.current = next;
            return next;
          });
          setDirty(dirtyRef.current);
          setDeleted(deletedRef.current);
          if (quietRubricConflict(source)) {
            if (dirtyRef.current.size > 0 || deletedRef.current.size > 0) queuedRef.current = true;
            setSaving('saved');
          } else {
            setSaving('conflict');
            notify(error.message, 'bad');
          }
          return nextRevision;
        }
        setSaving('error');
        notify(error instanceof Error ? error.message : 'Save failed.', 'bad');
        return revisionRef.current;
      }
    };

    const drain = (async () => {
      let next = await flush();
      for (let i = 0; i < 8; i++) {
        if (afterRubricSave(queuedRef.current) !== 'send' && dirtyRef.current.size === 0 && deletedRef.current.size === 0) break;
        queuedRef.current = false;
        if (dirtyRef.current.size === 0 && deletedRef.current.size === 0) break;
        next = await flush();
      }
      return next;
    })();
    sendingRef.current = drain;
    try {
      return await drain;
    } finally {
      if (sendingRef.current === drain) sendingRef.current = null;
    }
  }, [rubric, view.submission.id, notify]);
  saveRef.current = save;

  const schedule = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void saveRef.current(), 400);
  }, []);

  useEffect(() => {
    const flush = () => void saveRef.current();
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, []);

  const update = (id: string, patch: Partial<Draft>) => {
    draftsRef.current = draftsRef.current.map((d) => (d.id === id ? { ...d, ...patch } : d));
    setDrafts(draftsRef.current);
    dirtyRef.current = new Set(dirtyRef.current).add(id);
    setDirty(dirtyRef.current);
    schedule();
  };

  const remove = (id: string) => {
    draftsRef.current = draftsRef.current.filter((d) => d.id !== id);
    setDrafts(draftsRef.current);
    deletedRef.current = new Set(deletedRef.current).add(id);
    setDeleted(deletedRef.current);
    dirtyRef.current = leftoverDirty(dirtyRef.current, [id]);
    setDirty(dirtyRef.current);
    schedule();
  };

  function showSavedStatements(statements: RubricStatement[], nextRevision: number, replaceId?: string) {
    const keep = new Set<string>([...dirtyRef.current, ...deletedRef.current]);
    if (replaceId) keep.delete(replaceId);
    const next = mergeVisibleDrafts(draftsRef.current, statements.map(toDraft), keep);
    draftsRef.current = next;
    setDrafts(next);
    if (replaceId) {
      dirtyRef.current = leftoverDirty(dirtyRef.current, [replaceId]);
      setDirty(new Set(dirtyRef.current));
    }
    revisionRef.current = nextRevision;
    setRevision(nextRevision);
  }

  async function run(label: string, path: string, body: Record<string, unknown>, okMessage: string, replaceId?: string) {
    setBusy(label);
    try {
      const nextRevision = await saveRef.current('action');
      const result = await api<{ revision?: number; statements?: RubricStatement[] }>(path, { body: typeof body.revision === 'number' && typeof nextRevision === 'number' ? { ...body, revision: nextRevision } : body });
      if (Array.isArray(result.statements) && typeof result.revision === 'number') showSavedStatements(result.statements, result.revision, replaceId);
      notify(okMessage);
      await refresh();
    } catch (error) {
      notify(error instanceof Error ? error.message : `${label} failed.`, 'bad');
    } finally {
      setBusy(null);
    }
  }

  async function rewrite(d: Draft, mode: 'polish' | 'harden' | 'lint') {
    setBusy(`${mode}:${d.id}`);
    try {
      await saveRef.current();
      const lint = lintStatement({ statement: d.statement, tag: d.tag });
      const result = await api<{ proposal: string; rationale: string }>(`/api/submissions/${view.submission.id}/rubric/rewrite`, {
        body: { statement: d.statement, tag: d.tag, mode, lintReasons: lint.reasons },
      });
      setProposal({ statementId: d.id, kind: mode, text: result.proposal, original: d.statement, rationale: result.rationale });
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Rewrite failed.', 'bad');
    } finally {
      setBusy(null);
    }
  }

  async function proposeSwap(d: Draft) {
    if (swapPick?.rowId === d.id) {
      setSwapPick(null);
      setBankFocus(null);
      return;
    }
    setBusy(`swap:${d.id}`);
    try {
      await saveRef.current();
      const result = await api<{ candidates: BankCandidate[] }>(`/api/submissions/${view.submission.id}/rubric/replacement`, {
        body: { action: 'propose', statementId: d.id },
      });
      if (result.candidates.length === 0) {
        notify('No unused bank claims for this seat.', 'bad');
        setSwapPick(null);
        return;
      }
      setProposal(null);
      setSwapPick({ rowId: d.id, candidates: result.candidates });
      setBankFocus({ rowId: d.id, family: seatedFamily(d), statement: d.statement });
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not load swap candidates.', 'bad');
    } finally {
      setBusy(null);
    }
  }

  async function swapFromBank(rowId: string, candidate: BankCandidate) {
    await run('keep', `/api/submissions/${view.submission.id}/rubric/replacement`, { action: 'keep', statementId: rowId, claimKey: candidate.claimKey, revision }, 'Seat swapped. Golden autorate is stale.', rowId);
    setBankFocus(null);
    setSwapPick(null);
  }

  async function addBankRow(candidate: BankCandidate) {
    await run('add', `/api/submissions/${view.submission.id}/rubric/replacement`, { action: 'add', claimKey: candidate.claimKey, revision }, 'Bank claim added as a new seat.');
  }

  async function keepProposal() {
    if (!proposal) return;
    if (proposal.kind === 'swap' && proposal.claimKey) {
      await run('keep', `/api/submissions/${view.submission.id}/rubric/replacement`, { action: 'keep', statementId: proposal.statementId, claimKey: proposal.claimKey, revision }, 'Replacement kept. Golden autorate is stale.', proposal.statementId);
    } else {
      const current = draftsRef.current.find((row) => row.id === proposal.statementId);
      if (!current) {
        setProposal(null);
        return;
      }
      const files = catalogFiles(view);
      const edited = applyClaimEdit(current, proposal.text, files.inputs, files.goldens);
      update(proposal.statementId, claimEditDraftPatch(edited));
      if (edited.scopeReinferred) {
        markScopeNeedsReview(proposal.statementId);
        notify('Statement saved. Applicability note cleared and file scope re-inferred — review the chips.');
      } else {
        notify('Statement saved.');
      }
    }
    setProposal(null);
  }

  function markScopeNeedsReview(id: string) {
    setScopeReviewIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  }

  function markScopeReviewed(id: string) {
    setScopeReviewIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  const counts = useMemo(() => {
    const c: Record<Family, number> = { format: 0, content: 0, visual: 0 };
    for (const d of drafts) c[seatedFamily(d)] += 1;
    return c;
  }, [drafts]);
  const quotas = rubric?.quotas ?? { format: 5, content: 15, visual: 30 };
  const style = tagStyleOf({
    tags: (drafts.length ? drafts : rubric?.statements ?? []).map((row) => row.tag),
    hasCurrentRubric: Boolean(rubric),
  });
  const labels = familyLabels(style);
  const headings = familyHeading(style);
  const spread = quotaSpread(counts, quotas, style);
  const golden = view.golden;
  const genJob = view.jobs.find((j) => j.kind === 'rubric_generate' && (j.status === 'queued' || j.status === 'running'));
  const rateJob = view.jobs.find((j) => j.kind === 'golden_autorate' && (j.status === 'queued' || j.status === 'running'));
  const autorateLocked = Boolean(rateJob);
  const groups = FAMILY_ORDER.map((family) => ({ family, rows: drafts.filter((d) => seatedFamily(d) === family) }));
  const orderedDrafts = useMemo(() => seatsInDisplayOrder(drafts.map((d) => ({ ...d, family: seatedFamily(d) }))), [drafts]);
  const weightById = useMemo(() => {
    const weights = normalisedWeights(orderedDrafts.length);
    return new Map(orderedDrafts.map((d, i) => [d.id, weights[i]!]));
  }, [orderedDrafts]);
  const liveScore = useMemo(
    () => scoreSeats(orderedDrafts.map((d) => ({ answer: golden?.verdicts[d.id] ?? null, weight: weightById.get(d.id) }))),
    [orderedDrafts, golden, weightById],
  );
  const noCount = drafts.filter((d) => golden?.verdicts[d.id] === false).length;
  const lintFails = drafts.filter((d) => lintOf(d, rubric).overall === 'fail').length;
  const strengths = seatedStrengthOf(rubric?.generation);
  const disc = discriminationOf(rubric?.generation);
  const softIds = new Set(
    drafts.filter((d) => isSoftSeat({ statement: d.statement, strength: d.claimKey ? strengths[d.claimKey] : undefined })).map((d) => d.id),
  );

  if (reviewer) {
    return (
      <section className="card scroll-mt-4 space-y-3" id="golden">
        <h2 className="font-semibold">Rubric Review</h2>
        <p className="text-sm text-muted">Read-only rubric the Reviewer Team is scoring against the AI output.</p>
        <StatementGroups groups={groups} drafts={drafts} headings={headings} style={style} view={view} editable={false} golden={golden} editing={null} proposal={null} busy={null} notify={notify} refresh={refresh} onEdit={() => undefined} onUpdate={() => undefined} onRewrite={() => undefined} onSwap={() => undefined} onReassess={() => undefined} onKeep={() => undefined} onDiscard={() => undefined} onDelete={() => undefined} onApplySwap={() => undefined} swapPick={null} softIds={softIds} strengths={strengths} weightById={weightById} scopeReviewIds={new Set()} onScopeNeedsReview={() => undefined} onScopeReviewed={() => undefined} />
      </section>
    );
  }

  return (
    <section className="card scroll-mt-4 space-y-4" id="golden">
      <div>
        <h2 className="font-semibold">Golden Evaluation</h2>
        <p className="text-sm text-muted">Build the grading rubric, review the Golden files, and autorate the expected result.</p>
      </div>

      {editable && (
        <div className="space-y-2 rounded-xl border border-line p-3">
          <textarea
            className="input min-h-28 font-mono text-xs"
            value={seeds}
            onChange={(e) => setSeeds(e.target.value)}
            maxLength={50_000}
            placeholder="Paste the criteria…"
          />
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <span>{seeds.length} / {MAX_ROUGH_CHARS} characters</span>
            <span className={seedProblem ? 'text-bad' : ''}>
              {seedProblem ??
                (seeds.trim()
                  ? 'Each check becomes a seed, the bank is ranked, then the strongest rows are seated.'
                  : 'Empty notes: the model proposes every distinct check from the brief.')}
            </span>
            <span className="ml-auto">{Number(quotas.format) + Number(quotas.content) + Number(quotas.visual)} statements · {quotas.format} Format · {quotas.content} Content · {quotas.visual} {familyWord(style)}</span>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted">{saving === 'saving' ? 'Saving…' : saving === 'saved' ? 'Saved' : saving === 'conflict' ? 'A newer rubric exists — copy your changes, then reload.' : editable ? 'Edits save automatically.' : 'Read-only'}</span>
        {saving === 'error' && (
          <button className="btn btn-sm" type="button" onClick={() => void saveRef.current()}>
            Retry save
          </button>
        )}
        {editable && (
          <>
            <button className="btn ml-auto" type="button" disabled={busy !== null} onClick={() => setPasteOpen(true)}>
              Paste a rubric
            </button>
            <button
              className={`btn ${drafts.length === 0 ? 'btn-primary' : ''}`}
              disabled={busy !== null || Boolean(genJob) || Boolean(rateJob)}
              title={rateJob ? 'Wait for autorating to finish' : genJob ? 'Generation already running' : 'Generate the rubric from the notes above'}
              type="button"
              onClick={() => {
                if (seedProblem) {
                  notify(seedProblem, 'bad');
                  return;
                }
                const body = { requestId: uuid(), source: seeds, target: rubric?.target ?? 50 };
                void run('generate', `/api/submissions/${view.submission.id}/rubric/generate`, body, 'Generation queued. Watch the progress card.');
              }}
            >
              {genJob ? 'Generating…' : busy === 'generate' ? 'Starting…' : drafts.length === 0 ? 'Generate rubric' : 'Regenerate rubric'}
            </button>
          </>
        )}
      </div>

      {(genJob || rateJob || busy === 'golden' || busy === 'generate') && (
        <JobProgressCard
          job={
            genJob ??
            rateJob ??
            (busy === 'generate'
              ? { kind: 'rubric_generate', status: 'queued', progress: { note: 'Starting rubric generation…' } }
              : { kind: 'golden_autorate', status: 'queued', progress: { note: 'Starting Golden…', done: 0, total: drafts.length } })
          }
        />
      )}

      {editable && drafts.length > 0 && !spread.ready && (
        <div className="rounded-2xl border border-warn bg-warn-soft p-3 text-sm">
          <strong>This rubric cannot be sent to review until the family mix is {quotaCaption(style)}.</strong>
          <p className="mt-1 text-xs">
            Changing a seat&apos;s tag moves it between Format, Content, and {familyWord(style)}. {spread.warning}
          </p>
        </div>
      )}

      {softIds.size > 0 && editable && (
        <div className="rounded-2xl border border-warn bg-warn-soft p-3 text-sm">
          <strong>Soft seats ({softIds.size})</strong>
          <span className="text-muted"> — mediocre work would pass these. Harden them or swap a stronger claim.</span>
          <ul className="mt-2 space-y-1 text-xs">
            {(() => {
              let n = 0;
              return groups.flatMap(({ rows }) =>
                rows.map((d) => {
                  n += 1;
                  if (!softIds.has(d.id)) return null;
                  const hint = disc?.hints.find((h) => h.claimKey && h.claimKey === d.claimKey);
                  return (
                    <li key={d.id} className="flex flex-wrap items-center gap-2">
                      <a className="font-medium underline" href={`#rubric-statement-${d.id}`}>
                        Seat {n}
                      </a>
                      <span className="min-w-0 truncate text-muted">{d.statement}</span>
                      <button className="btn btn-sm" disabled={busy !== null} type="button" onClick={() => void rewrite(d, 'harden')}>
                        Harden
                      </button>
                      {hint?.replacement && <span className="text-muted">Bank has a tighter claim ready in Alternatives.</span>}
                    </li>
                  );
                }),
              );
            })()}
          </ul>
        </div>
      )}

      {drafts.length > 0 && (
        <div className="space-y-2">
        <p className="text-xs text-muted">
          A Yes earns the statement&apos;s percentage; a No earns none. Unanswered statements stay outside the current score.
        </p>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>
            {drafts.length} statements · {formatWeight(liveScore.totalWeight)} total · {FAMILY_ORDER.map((f) => `${labels[f]} ${counts[f]}/${quotas[f]}`).join(' · ')}
          </span>
          {liveScore.graded > 0 && (
            <>
              <span className="text-xs text-muted">
                {liveScore.passed} of {liveScore.graded} passed · {formatWeight(liveScore.passedWeight)} weight
              </span>
              <span className="text-xs text-muted">
                {liveScore.outstanding === 0
                  ? `weighted score ${(liveScore.fraction * 100).toFixed(1)}%`
                  : `weighted score ${(liveScore.floor * 100).toFixed(1)}–${(liveScore.ceiling * 100).toFixed(1)}%`}
              </span>
            </>
          )}
          {golden && (
            <span className="text-xs text-muted">
              Golden 100: {golden.gate.ok ? 'yes' : 'no'} · {noCount} No · {golden.gate.unanswered} unanswered
              {lintFails > 0 && ` · ${lintFails} lint`}
              {Object.values(golden.sources).includes('human') && ' · human override'}
            </span>
          )}
          {(editable || view.can.runGolden || view.can.control || view.submission.stage === 'done') && (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {(editable || view.can.control || view.submission.stage === 'done') && view.rubric ? (
                <a className="btn btn-ghost btn-sm" href={`/api/submissions/${view.submission.id}/rubric/evidence`}>
                  Evidence JSON
                </a>
              ) : null}
              {editable ? (
                <button className="btn btn-ghost btn-sm" disabled={busy !== null} type="button" onClick={() => run('lint', `/api/submissions/${view.submission.id}/rubric/lint`, { scope: 'unchecked' }, 'Wording checked.')}>
                  Check wording
                </button>
              ) : null}
              {view.can.runGolden ? (
                <button
                  className="btn btn-primary"
                  disabled={busy !== null || autorateLocked || drafts.length === 0 || !spread.ready}
                  title={spread.ready ? undefined : spread.warning}
                  type="button"
                  onClick={() => run('golden', `/api/submissions/${view.submission.id}/golden`, { requestId: uuid() }, 'Autorating golden files')}
                >
                  {rateJob ? progressLabel(rateJob) : 'Autorate Golden'}
                </button>
              ) : null}
            </div>
          )}
        </div>
        </div>
      )}

      <StatementGroups
        groups={groups}
        drafts={drafts}
        headings={headings}
        style={style}
        view={view}
        editable={editable && !autorateLocked}
        golden={golden}
        editing={editing}
        proposal={proposal}
        busy={busy}
        notify={notify}
        refresh={refresh}
        onEdit={setEditing}
        onUpdate={update}
        onRewrite={rewrite}
        onSwap={(d) => void proposeSwap(d)}
        onReassess={(d) => run('reassess', `/api/submissions/${view.submission.id}/golden`, { requestId: uuid(), statementIds: [d.id] }, 'Reassessing Golden statement')}
        onKeep={keepProposal}
        onDiscard={() => setProposal(null)}
        onDelete={remove}
        onApplySwap={swapFromBank}
        swapPick={swapPick}
        softIds={softIds}
        strengths={strengths}
        weightById={weightById}
        scopeReviewIds={scopeReviewIds}
        onScopeNeedsReview={markScopeNeedsReview}
        onScopeReviewed={markScopeReviewed}
      />

      {(bank.length > 0 || drafts.length > 0) && (
        <div ref={browserRef}>
        <details className="rounded-xl border border-line">
          <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium">
            Bank browser — {bank.length} unused candidate{bank.length === 1 ? '' : 's'}
          </summary>
          <div className="border-t border-line p-3">
            {bank.length === 0 ? (
              <p className="text-xs text-muted">No unused bank. Generate a rubric to browse alternatives by tag, name, or seed.</p>
            ) : (
              <>
                <p className="mb-2 text-[11px] text-muted">
                  Search unused factory-bank claims by statement, tag, claim key, or seed. Find alternatives on a seat to rank closest wording first, then swap in or add as a new row.
                </p>
                <BankBrowser
                  bank={bank}
                  seated={drafts.map((d) => {
                    const live = rubric?.statements.find((s) => s.id === d.id);
                    return { id: d.id, claimKey: live?.claimKey || d.id, statement: d.statement, tag: d.tag, family: seatedFamily(d), notes: d.notes };
                  })}
                  focus={bankFocus}
                  editable={editable && !autorateLocked}
                  busy={busy !== null}
                  onClearFocus={() => setBankFocus(null)}
                  onAdd={addBankRow}
                  onSwap={swapFromBank}
                  canAddFamily={(family) => spread.canAdd[family]}
                  labels={labels}
                />
              </>
            )}
          </div>
        </details>
        </div>
      )}

      {pasteOpen && editable && (
        <PasteRubricModal
          busy={busy === 'import'}
          style={style}
          onClose={() => setPasteOpen(false)}
          onReplace={(rows) => {
            void run('import', `/api/submissions/${view.submission.id}/rubric/import`, { revision, rows }, 'Rubric replaced.').then(() => setPasteOpen(false));
          }}
        />
      )}
    </section>
  );
}

function lintOf(d: Draft, rubric: PanelProps['view']['rubric']): LintResult {
  const stored = rubric?.statements.find((s) => s.id === d.id)?.lint as LintResult | undefined;
  if (stored && stored.source === 'ai') return stored;
  return lintStatement({ statement: d.statement, tag: d.tag });
}

function progressLabel(job: { progress?: { done?: number; total?: number; note?: string }; status: string }) {
  const p = job.progress ?? {};
  if (p.note) return p.note;
  if (p.total) return `${p.done ?? 0}/${p.total}`;
  return job.status === 'queued' ? 'Queued' : 'Working';
}

function JobProgressCard({ job }: { job: { kind: string; status: string; progress?: { done?: number; total?: number; note?: string; stages?: { name: string; detail: string; state: string }[]; seeds?: { total: number; ok: number; thin: number; failed: number } } } }) {
  const p = job.progress ?? {};
  const live = job.kind === 'rubric_generate'
    ? {
        title: job.status === 'queued' ? 'Queued — next to generate' : p.note || 'Rubric regeneration in progress',
        ratio: p.total ? Math.min(1, (p.done ?? 0) / p.total) : job.status === 'running' ? 0.15 : 0,
        detail: p.note && p.seeds ? `${p.seeds.ok} ok · ${p.seeds.thin} thin · ${p.seeds.failed} failed` : p.note ?? null,
      }
    : jobProgressView(job);
  return (
    <div className="rounded-xl border border-line bg-accent-soft/40 p-3 text-sm">
      <div className="font-medium">{live.title}</div>
      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-surface">
        <div className="h-full bg-accent" style={{ width: `${Math.round(live.ratio * 100)}%` }} />
      </div>
      {live.detail ? <p className="mt-1 text-xs text-muted">{live.detail}</p> : null}
      {p.stages && p.stages.length > 0 && (
        <table className="mt-2 w-full text-xs">
          <tbody>
            {p.stages.map((s, i) => (
              <tr key={i}>
                <td className="py-0.5 pr-2 font-medium">{s.name}</td>
                <td className="py-0.5 text-muted">{s.detail || (s.state === 'active' ? 'In progress' : '')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function catalogFiles(view: PanelProps['view']) {
  return {
    goldens: view.brief.goldenFiles.map((file) => ({ id: file.id, name: file.name })),
    inputs: view.brief.inputFiles.map((file) => ({ id: file.id, name: file.name })),
    aiOutputs: view.aiOutputs.map((file) => ({ id: file.id, name: file.name })),
  };
}

function StatementGroups(props: {
  groups: { family: Family; rows: Draft[] }[];
  drafts: Draft[];
  headings: Record<Family, string>;
  style: TagStyle;
  view: PanelProps['view'];
  editable: boolean;
  golden: PanelProps['view']['golden'];
  editing: string | null;
  proposal: Proposal | null;
  busy: string | null;
  notify: PanelProps['notify'];
  refresh: PanelProps['refresh'];
  onEdit: (id: string | null) => void;
  onUpdate: (id: string, patch: Partial<Draft>) => void;
  onRewrite: (d: Draft, mode: 'polish' | 'harden' | 'lint') => void;
  onSwap: (d: Draft) => void;
  onReassess: (d: Draft) => void;
  onKeep: () => void;
  onDiscard: () => void;
  onDelete: (id: string) => void;
  onApplySwap: (rowId: string, candidate: BankCandidate) => void;
  swapPick: { rowId: string; candidates: BankCandidate[] } | null;
  softIds: Set<string>;
  strengths: Record<string, number>;
  weightById: Map<string, number>;
  scopeReviewIds: Set<string>;
  onScopeNeedsReview: (id: string) => void;
  onScopeReviewed: (id: string) => void;
}) {
  let next = 0;
  const pad = String(props.drafts.length).length;
  return (
    <div className="space-y-5">
      {props.groups.map(({ family, rows }) => {
        if (rows.length === 0) return null;
        const start = next + 1;
        const end = next + rows.length;
        return (
          <div key={family}>
            <h3 className="mb-1 text-sm font-semibold">
              {props.headings[family]}{' '}
              <span className="font-normal text-muted">
                {seatLabel(start)}
                {end !== start ? `–${end}` : ''}
              </span>
            </h3>
            <ol className="flex flex-col gap-3">
              {rows.map((d) => {
                next += 1;
                return <SeatRow key={d.id} n={next} pad={pad} d={d} {...props} />;
              })}
            </ol>
          </div>
        );
      })}
      {props.drafts.length === 0 && <p className="py-6 text-center text-sm text-muted">The run produced no statements.</p>}
    </div>
  );
}

function SeatRow({ n, pad, d, style, view, editable, golden, editing, proposal, busy, notify, refresh, softIds, weightById, scopeReviewIds, onScopeNeedsReview, onScopeReviewed, onEdit, onUpdate, onRewrite, onSwap, onReassess, onKeep, onDiscard, onDelete, onApplySwap, swapPick }: { n: number; pad: number; d: Draft } & Omit<Parameters<typeof StatementGroups>[0], 'groups' | 'drafts' | 'headings'>) {
  const lint = lintOf(d, view.rubric);
  const savedText = view.rubric?.statements.find((row) => row.id === d.id)?.statement;
  const gradeForThisText = gradeMatchesStatement(savedText, d.statement);
  const verdict = gradeForThisText ? golden?.verdicts[d.id] : null;
  const source = gradeForThisText ? golden?.sources[d.id] : undefined;
  const audit = gradeForThisText ? golden?.audit[d.id] : undefined;
  const error = gradeForThisText && golden?.errors[d.id] ? withSeatLabels(golden.errors[d.id]!, new Map([[d.id, n]])) : undefined;
  const open = editing === d.id;
  const mine = proposal?.statementId === d.id;
  const weight = weightById.get(d.id);
  const scopeNeedsReview = scopeReviewIds.has(d.id);
  const [note, setNote] = useState(golden?.evidence[d.id] ?? '');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setNote(golden?.evidence[d.id] ?? '');
  }, [d.id, golden?.evidence[d.id], golden?.sources[d.id]]);

  async function persist(next: boolean, evidence: string) {
    const text = evidence.trim();
    if (text.length < EVIDENCE_MIN_CHARS) {
      notify(`Add the observation supporting this grade (at least ${EVIDENCE_MIN_CHARS} characters).`, 'bad');
      return;
    }
    try {
      await api(`/api/submissions/${view.submission.id}/golden/override`, { body: { statementId: d.id, verdict: next, evidence: text } });
      notify(`${seatLabel(n)} marked ${next ? 'Yes' : 'No'} · Source: human.`);
      await refresh();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Could not save the override.', 'bad');
    }
  }

  return (
    <li
      id={`rubric-statement-${d.id}`}
      data-seat-row
      tabIndex={0}
      className="grid scroll-mt-24 gap-3 rounded-2xl border border-line p-4 outline-none focus-visible:ring-2 focus-visible:ring-accent target:border-accent md:grid-cols-[2.25rem_minmax(0,1fr)]"
      onKeyDown={(event) => {
        if (!editable) return;
        const next = gradeFromKey(event);
        if (next === null) return;
        event.preventDefault();
        event.currentTarget.querySelectorAll<HTMLButtonElement>('.choice-opt')[next ? 0 : 1]?.click();
        focusNextSeat(event.currentTarget);
      }}
    >
      <div className="font-mono text-xs tabular-nums text-muted" title={seatLabel(n)}>
        {String(n).padStart(pad, '0')}
      </div>
      <div className="min-w-0 space-y-2">
        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-stretch">
          <div className="min-w-0 space-y-2">
            {open && editable ? (
              <textarea
                className="input min-h-[3rem]"
                rows={3}
                value={d.statement}
                onChange={(e) => {
                  const statement = e.target.value;
                  const files = catalogFiles(view);
                  const edited = applyClaimEdit(d, statement, files.inputs, files.goldens);
                  onUpdate(d.id, { ...claimEditDraftPatch(edited), tag: honorSeatedTag(statement, d.tag) });
                  if (edited.scopeReinferred) onScopeNeedsReview(d.id);
                }}
              />
            ) : (
              <p className="text-[15px] leading-relaxed">
                {d.statement}
                {softIds.has(d.id) && <span className="badge badge-warn ml-2 align-middle">Soft</span>}
              </p>
            )}
            {open && editable && (
              <SeatScopeLine
                d={d}
                view={view}
                needsReview={scopeNeedsReview}
                onUpdate={(id, patch) => {
                  onScopeReviewed(id);
                  onUpdate(id, patch);
                }}
              />
            )}
            <SeatNotesLine d={d} editable={editable} open={open} onUpdate={onUpdate} />
            {editable ? (
              <label className="block">
                <span className="text-xs font-medium text-muted">Evidence</span>
                <textarea
                  className="input mt-1 min-h-24"
                  placeholder="Add the observation supporting this grade"
                  value={note}
                  onChange={(e) => {
                    const text = e.target.value;
                    setNote(text);
                    if (timer.current) clearTimeout(timer.current);
                    timer.current = setTimeout(() => {
                      if (verdict === null || verdict === undefined) return;
                      if (text.trim().length < EVIDENCE_MIN_CHARS) return;
                      if (text.trim() === (golden?.evidence[d.id] ?? '').trim()) return;
                      void persist(verdict, text);
                    }, 600);
                  }}
                />
              </label>
            ) : (
              (golden?.evidence[d.id] || audit?.human?.evidence) && (
                <p className="text-sm leading-relaxed text-muted">{golden?.evidence[d.id] || audit?.human?.evidence}</p>
              )
            )}
            {source === 'human' && audit?.ai && (
              <p className="text-xs text-quiet">
                AI{audit.ai.model ? ` · ${audit.ai.model}` : ''}: {audit.ai.verdict === true ? 'Yes' : audit.ai.verdict === false ? 'No' : '—'}
                {audit.ai.evidence ? ` — ${audit.ai.evidence}` : ''}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              {editable ? (
                <>
                  <button className="seat-pill seat-pill-edit" type="button" onClick={() => onEdit(open ? null : d.id)}>{open ? 'Done' : 'Edit'}</button>
                  <button className="seat-pill" disabled={busy !== null} type="button" onClick={() => onRewrite(d, 'polish')}>Polish</button>
                  <button className="seat-pill" disabled={busy !== null} type="button" onClick={() => onRewrite(d, 'harden')}>Harden</button>
                  <button className="seat-pill" disabled={busy !== null} type="button" onClick={() => onSwap(d)}>
                    {swapPick?.rowId === d.id ? 'Hide swaps' : 'Swap'}
                  </button>
                  <button className="seat-pill" disabled={busy !== null} type="button" onClick={() => onDelete(d.id)}>
                    Delete
                  </button>
                </>
              ) : null}
              <SeatTagSelect
                tag={d.tag}
                style={style}
                editable={editable}
                disabled={busy !== null}
                onChange={(tag) => onUpdate(d.id, { tag, family: familyOfTag(tag) })}
              />
            </div>
          </div>
          <div className="flex flex-col items-center self-stretch">
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5">
              <Choice
                value={verdict ?? null}
                disabled={!editable}
                clearable={false}
                onChange={(v) => {
                  if (v === null || v === verdict) return;
                  void persist(v, note);
                }}
              />
              {weight !== undefined && (
                <span className="tabular-nums text-xs text-muted" title="Percentage share of the rubric score">
                  {formatWeight(weight)}
                </span>
              )}
              {source === 'ai' && (
                <p className="text-[11px] text-quiet">
                  Source: AI{audit?.ai?.model ? ` · ${audit.ai.model}` : ''}
                </p>
              )}
              {source === 'human' && <p className="text-[11px] text-quiet">Source: Human</p>}
              {source === 'stale' && <p className="text-[11px] text-quiet">Source: Stale — statement edited</p>}
            </div>
            {editable ? (
              <button className="seat-act" disabled={busy !== null} type="button" onClick={() => onReassess(d)} title="Reassess only this statement against the Golden">
                Reassess
              </button>
            ) : null}
          </div>
        </div>
        {lint.overall === 'fail' && (
          <div className="rounded-2xl border border-warn bg-warn-soft px-3 py-2 text-xs text-warn">
            <p className="font-semibold">Things to check ({lint.reasons.length})</p>
            <p className="mt-1 text-muted">Wording check — keep the sentence if it is the requirement you mean.</p>
            <ul className="mt-1 list-disc pl-4">
              {lint.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
            {lint.rewriteSuggestion && <p className="mt-1 text-ink">{lint.rewriteSuggestion}</p>}
            {editable && (
              <button className="btn btn-sm mt-2" disabled={busy !== null} type="button" onClick={() => onRewrite(d, 'lint')}>
                Fix wording
              </button>
            )}
          </div>
        )}
        {mine && proposal.kind !== 'swap' && (
          <div className="rounded-lg border border-accent bg-accent-soft p-2 text-sm">
            <p className="text-[11px] font-medium text-muted">{proposal.kind === 'harden' ? 'Harden proposal' : proposal.kind === 'polish' ? 'Polish proposal' : 'Wording proposal'}</p>
            {proposal.original && <p className="mt-1 text-xs text-muted line-through">{proposal.original}</p>}
            <p className="mt-1">{proposal.text}</p>
            {proposal.rationale && <p className="mt-1 text-xs text-muted">{proposal.rationale}</p>}
            <div className="mt-2 flex gap-2">
              <button className="btn btn-primary btn-sm" type="button" onClick={onKeep}>Keep</button>
              <button className="btn btn-ghost btn-sm" type="button" onClick={onDiscard}>Discard</button>
            </div>
          </div>
        )}
        {swapPick?.rowId === d.id && (
          <div className="rounded-xl border border-accent bg-accent-soft p-2 text-sm">
            <p className="text-[11px] font-medium text-muted">Unused bank claims for this seat — same family, closest unused first.</p>
            <ul className="mt-2 space-y-2">
              {swapPick.candidates.map((candidate) => (
                <li key={candidate.claimKey} className="flex items-start justify-between gap-2 rounded-lg border border-line bg-surface p-2">
                  <div className="min-w-0">
                    <p className="leading-snug">{candidate.statement}</p>
                    <p className="mt-0.5 text-[11px] text-muted">
                      {candidate.tag}
                      {candidate.strength !== undefined ? ` · strength ${candidate.strength}` : ''}
                    </p>
                  </div>
                  <button className="btn btn-primary btn-sm shrink-0" disabled={busy !== null} type="button" onClick={() => onApplySwap(d.id, candidate)}>
                    Swap in
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {error && (
          <p className="text-xs text-bad">
            {seatLabel(n)} could not be graded: {error}
            {editable && (
              <>
                {' '}
                <button className="underline" type="button" onClick={() => onReassess(d)}>
                  Reassess
                </button>
              </>
            )}
          </p>
        )}
      </div>
    </li>
  );
}

function scopeFromInputs(d: Draft, inputFileIds: string[]): Partial<Draft> {
  const linked = inputFileIds.length > 0;
  return {
    scope: linked ? 'inputs' : 'output',
    inputFileIds,
    outputFile: linked ? (d.outputFile === AUTO_OUTPUT ? null : d.outputFile) : AUTO_OUTPUT,
  };
}

function SeatNotesLine({
  d,
  editable,
  open,
  onUpdate,
}: {
  d: Draft;
  editable: boolean;
  open: boolean;
  onUpdate: (id: string, patch: Partial<Draft>) => void;
}) {
  if (open && editable) {
    return (
      <label className="block">
        <span className="flex items-center justify-between gap-2 text-xs font-medium text-muted">
          <span>Only if / applicable when</span>
          {d.notes ? (
            <button className="text-[11px] font-normal underline" type="button" onClick={() => onUpdate(d.id, { notes: '' })}>
              Clear
            </button>
          ) : null}
        </span>
        <textarea
          className="input mt-1 min-h-[2.5rem]"
          rows={2}
          aria-label="Only if / applicable when"
          placeholder="Optional condition for this seat"
          value={d.notes}
          onChange={(e) => onUpdate(d.id, { notes: e.target.value })}
        />
      </label>
    );
  }
  if (!d.notes) return null;
  return (
    <div className="flex flex-wrap items-start gap-2">
      <p className="text-xs text-muted">Only if {d.notes}</p>
      {editable ? (
        <button className="shrink-0 text-[11px] text-muted underline" type="button" onClick={() => onUpdate(d.id, { notes: '' })}>
          Clear note
        </button>
      ) : null}
    </div>
  );
}

function SeatScopeLine({
  d,
  view,
  needsReview,
  onUpdate,
}: {
  d: Draft;
  view: PanelProps['view'];
  needsReview?: boolean;
  onUpdate: (id: string, patch: Partial<Draft>) => void;
}) {
  const files = catalogFiles(view);
  const live = applyLiveScope(d, files);
  const toggle = (id: string, on: boolean) => {
    const inputFileIds = on ? [...live.inputFileIds.filter((item) => item !== id), id] : live.inputFileIds.filter((item) => item !== id);
    onUpdate(d.id, scopeFromInputs(d, inputFileIds));
  };
  return (
    <div className="space-y-1">
      {needsReview ? (
        <p className="text-[11px] font-medium text-warn" data-scope-review="1">
          File scope was re-inferred for the new claim — review these chips before grading.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted">
        <label className="flex items-center gap-1">
          <input
            type="checkbox"
            checked={live.scope === 'inputs' && taskBodySelected(live.inputFileIds)}
            onChange={(e) => toggle(TASK_BODY, e.target.checked)}
          />
          Task body
        </label>
        {(view.brief.hasAcceptanceCriteria || acceptanceSelected(live.inputFileIds)) && (
          <label className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={live.scope === 'inputs' && acceptanceSelected(live.inputFileIds)}
              onChange={(e) => toggle(ACCEPTANCE, e.target.checked)}
            />
            Acceptance criteria
          </label>
        )}
        {files.inputs.map((file) => (
          <label key={file.id} className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={live.scope === 'inputs' && live.inputFileIds.includes(file.id)}
              onChange={(e) => toggle(file.id, e.target.checked)}
            />
            {file.name}
          </label>
        ))}
      </div>
    </div>
  );
}

function applyLiveScope(d: Draft, files: ReturnType<typeof catalogFiles>) {
  return applyInferredScope({ statement: d.statement, scope: d.scope, inputFileIds: d.inputFileIds, outputFile: d.outputFile }, files.inputs, files.goldens);
}

function SeatTagSelect({
  tag,
  style,
  editable,
  disabled,
  onChange,
}: {
  tag: string;
  style: TagStyle;
  editable: boolean;
  disabled?: boolean;
  onChange: (tag: RubricTag) => void;
}) {
  const tags = tagsForStyle(style);
  const current = aliasTag(tag, style) ?? (isRubricTag(tag) ? tag : null);
  const options = current && !tags.includes(current) ? [current, ...tags] : tags;
  if (!editable) {
    return (
      <p className="seat-pill pointer-events-none ml-auto max-w-[14rem] shrink-0 truncate" data-seat-tag={tag} title={tag}>
        {tag}
      </p>
    );
  }
  return (
    <label className="seat-pill relative ml-auto max-w-[14rem] shrink-0 gap-1 pr-2">
      <select
        aria-label="Tag"
        className="seat-tag-select"
        data-seat-tag={current ?? tag}
        disabled={disabled}
        value={current ?? ''}
        onChange={(event) => {
          const next = event.target.value;
          if (!isRubricTag(next)) return;
          onChange(next);
        }}
      >
        {options.map((item) => (
          <option key={item} value={item}>
            {item}
          </option>
        ))}
      </select>
      <span className="pointer-events-none text-[10px] leading-none text-muted" aria-hidden="true">
        ▾
      </span>
    </label>
  );
}


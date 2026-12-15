import { STABILITY_PASSES } from '@/domain/gates';

/** One-statement (or few-seat) Golden reassess — the fast lane. */
export const STATEMENT_LANE_MAX = 8;

/** Video/audio (any size) or a 100 MB+ non-zip file — staging plus grade pings are long. */
export const HEAVY_FILE_BYTES = 100 * 1024 * 1024;
/** Site zips above this are treated as a fat archive fixture in tests. Members of every archive job go to the Files API. */
export const ARCHIVE_STAGE_BYTES = 8 * 1024 * 1024;
/** Video and site-zip share this cap. Light jobs keep the remaining worker slots. */
export const HEAVY_RUNNING_MAX = 2;
/** "Get under 50%" runs for many minutes; the rest of the worker stays free for everyone else. */
export const HELPER_RUNNING_MAX = 1;

export function isArchiveFile(file: { mime?: string; name?: string }): boolean {
  const mime = (file.mime ?? '').toLowerCase();
  const name = file.name ?? '';
  return /^(application\/(zip|x-zip-compressed|x-zip)|multipart\/x-zip)$/.test(mime) || /\.zip$/i.test(name);
}

export function isHeavyMedia(file: { mime?: string; name?: string; size?: number }): boolean {
  if (isArchiveFile(file)) return false;
  const mime = (file.mime ?? '').toLowerCase();
  const name = file.name ?? '';
  if (/^(video|audio)\//.test(mime) || /\.(mp4|mov|m4v|webm|avi|mkv|mp3|wav|m4a)$/i.test(name)) return true;
  return (file.size ?? 0) >= HEAVY_FILE_BYTES;
}

export function isHeavyJobPayload(payload: Record<string, unknown> | null | undefined): boolean {
  return payload?.['heavy'] === true;
}

export function isArchiveJobPayload(payload: Record<string, unknown> | null | undefined): boolean {
  return payload?.['archive'] === true;
}

type WeightFile = { mime?: string; name?: string; size?: number };

/**
 * Archive is the site-zip grade lane (serial passes, heavy slot). Only a zip
 * that is itself the deliverable belongs there — a logo.zip on catalog inputs
 * does not. Heavy still looks at every attached file (video / 100 MB+).
 */
export function jobWeight(input: { deliverables?: WeightFile[]; attachments?: WeightFile[] }): { heavy?: true; archive?: true } {
  const deliverables = input.deliverables ?? [];
  const attachments = input.attachments ?? [];
  if ([...deliverables, ...attachments].some((file) => isHeavyMedia(file))) return { heavy: true };
  if (deliverables.some((file) => isArchiveFile(file))) return { archive: true };
  return {};
}

export function isFatJobPayload(payload: Record<string, unknown> | null | undefined): boolean {
  return isHeavyJobPayload(payload) || isArchiveJobPayload(payload);
}

/** Three parallel full-site zip grades OOM the worker. Video/audio keep overlapping one-seat calls. */
export function stabilityGradesInParallel(payload: Record<string, unknown> | null | undefined): boolean {
  return !isArchiveJobPayload(payload);
}

export function archiveMembersStayStaged(_archiveBytes: number): boolean {
  return true;
}

/** No Stability lane batches seats. Packing seats in one call bleeds verdicts. */
export function stabilityGradeBatchSize(_payload: Record<string, unknown> | null | undefined): number | undefined {
  return undefined;
}

/** Gemini grade calls for a Stability run (one observation group, all seats). */
export function stabilityGradeCalls(seats: number, payload: Record<string, unknown> | null | undefined): number {
  const batch = stabilityGradeBatchSize(payload) ?? 1;
  return Math.ceil(Math.max(0, seats) / batch) * STABILITY_PASSES;
}

export function statementIdsOf(payload: Record<string, unknown> | null | undefined): string[] {
  const ids = payload?.['statementIds'];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
}

export function isStatementLane(payload: Record<string, unknown> | null | undefined): boolean {
  const ids = statementIdsOf(payload);
  return ids.length > 0 && ids.length <= STATEMENT_LANE_MAX;
}

/** Images, AV, PDF can ride a live Files API URI. Size facts still come from the stored byte count. Office/zip still need bytes for package FILE FACTS. SVG must not reuse a URI — Gemini 400s image/svg+xml media. */
export function canReuseStagedUri(mime: string, name: string): boolean {
  const clean = mime.toLowerCase().split(';')[0]?.trim() ?? '';
  if (clean === 'image/svg+xml' || /\.svg$/i.test(name)) return false;
  if (/^(image\/|video\/|audio\/|application\/pdf)/.test(clean)) return true;
  return /\.(png|jpe?g|webp|gif|heic|heif|mp4|mov|webm|mp3|wav|m4a|pdf)$/i.test(name);
}

/** Same Catalog object as last time we hashed it — size plus ETag when both exist. */
export function catalogIdentityMatch(cached: { size: number; etag: string | null }, probe: { size: number; etag: string | null }): boolean {
  if (cached.size !== probe.size || cached.size <= 0) return false;
  if (cached.etag && probe.etag) return cached.etag === probe.etag;
  return true;
}

/** Two one-statement reassessments can run together. A full Golden still owns the lane. */
export function conflictingJob<T extends { kind: string; payload: Record<string, unknown> }>(kind: string, payload: Record<string, unknown>, actives: T[]): T | undefined {
  if (kind !== 'golden_autorate') return actives[0];
  const incomingFast = isStatementLane(payload);
  const incomingIds = new Set(statementIdsOf(payload));
  for (const job of actives) {
    if (!incomingFast || !isStatementLane(job.payload)) return job;
    if (statementIdsOf(job.payload).some((id) => incomingIds.has(id))) return job;
  }
  return undefined;
}

/**
 * What to do with a cached Files API handle after `files.get`.
 * A transient get failure must not drop the row — that re-uploads a 2 GB file.
 * 403/404 are not transient: the file expired or was staged under a different API key.
 */
const UPLOAD_EXT: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
};

function cleanMime(mime: string): string {
  return mime.toLowerCase().split(';')[0]?.trim() ?? '';
}

function mediaFamily(mime: string): string {
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  return mime;
}

/**
 * The generate part has to wear the mime Gemini stored on the file object.
 * video/mp4 and video/quicktime are the same family, so a QuickTime file
 * named .mp4 is sent as whatever Gemini kept. An image handle for video
 * bytes is dropped and uploaded again under the sniffed type.
 */
export function stagedAttachMime(declared: string, remote: string | null | undefined): { mime: string; drop: boolean } {
  const wanted = cleanMime(declared);
  const stored = cleanMime(remote ?? '');
  if (!stored || stored === wanted) return { mime: wanted, drop: false };
  if (mediaFamily(stored) === mediaFamily(wanted)) return { mime: stored, drop: false };
  return { mime: wanted, drop: true };
}

/** Gemini types a file from its display name. The extension has to match the mime we declare. */
export function stagedUploadName(name: string, mime: string): string {
  const ext = UPLOAD_EXT[cleanMime(mime)];
  const base = name.trim() || 'file';
  if (!ext) return base.slice(0, 120);
  const stem = base.replace(/\.[a-z0-9]{1,10}$/i, '');
  return `${stem || 'file'}.${ext}`.slice(0, 120);
}

export function cachedGeminiUriDecision(input: { getFailed: boolean; status?: number; state?: string | null; uri?: string | null }): 'use' | 'keep' | 'drop' {
  if (input.getFailed) return input.status === 403 || input.status === 404 ? 'drop' : 'keep';
  const state = (input.state ?? '').toUpperCase();
  if (state === 'ACTIVE' && input.uri) return 'use';
  if (state === 'PROCESSING') return 'keep';
  return 'drop';
}

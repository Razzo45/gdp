import { describe, expect, it } from 'vitest';
import { cachedGeminiUriDecision, stagedAttachMime, stagedUploadName } from '@/domain/geminiFileCache';

describe('cached Gemini file handle', () => {
  it('keeps the row when status check fails or is still processing', () => {
    expect(cachedGeminiUriDecision({ getFailed: true })).toBe('keep');
    expect(cachedGeminiUriDecision({ getFailed: false, state: 'PROCESSING' })).toBe('keep');
  });

  it('drops the row when Gemini says the file is gone or belongs to another key', () => {
    expect(cachedGeminiUriDecision({ getFailed: true, status: 403 })).toBe('drop');
    expect(cachedGeminiUriDecision({ getFailed: true, status: 404 })).toBe('drop');
    expect(cachedGeminiUriDecision({ getFailed: true, status: 503 })).toBe('keep');
  });

  it('reuses an active URI and drops a failed one', () => {
    expect(cachedGeminiUriDecision({ getFailed: false, state: 'ACTIVE', uri: 'files/abc' })).toBe('use');
    expect(cachedGeminiUriDecision({ getFailed: false, state: 'FAILED' })).toBe('drop');
  });

  it('sends the mime Gemini stored when a quicktime file would otherwise be labeled mp4', () => {
    expect(stagedAttachMime('video/mp4', 'video/quicktime')).toEqual({ mime: 'video/quicktime', drop: false });
    expect(stagedAttachMime('video/quicktime', 'video/mp4')).toEqual({ mime: 'video/mp4', drop: false });
    expect(stagedAttachMime('video/mp4', 'video/mp4')).toEqual({ mime: 'video/mp4', drop: false });
    expect(stagedAttachMime('video/mp4', null)).toEqual({ mime: 'video/mp4', drop: false });
  });

  it('drops a handle Gemini stored as an image when the bytes are video', () => {
    expect(stagedAttachMime('video/mp4', 'image/png')).toEqual({ mime: 'video/mp4', drop: true });
  });

  it('names the upload with the extension of the mime being sent', () => {
    expect(stagedUploadName('Casting video.mp4', 'video/quicktime')).toBe('Casting video.mov');
    expect(stagedUploadName('maya.png', 'video/mp4')).toBe('maya.mp4');
    expect(stagedUploadName('clip.mp4', 'video/mp4')).toBe('clip.mp4');
  });

  it('names HTML and JS source uploads .txt so Gemini does not store them as HTML', () => {
    expect(stagedUploadName('index.html', 'text/plain')).toBe('index.txt');
    expect(stagedUploadName('js/vendor/three.min.js', 'text/plain')).toBe('js/vendor/three.min.txt');
    expect(stagedAttachMime('text/plain', 'text/html')).toEqual({ mime: 'text/plain', drop: true });
    expect(stagedAttachMime('text/plain', 'text/plain')).toEqual({ mime: 'text/plain', drop: false });
  });
});

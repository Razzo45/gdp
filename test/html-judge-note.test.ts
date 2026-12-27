import { describe, expect, it } from 'vitest';
import { htmlVisualJudgeNote } from '@/lib/ai/htmlJudgeNote';

describe('htmlVisualJudgeNote', () => {
  it('requires a visible screenshot before source can Yes a visual or WebGL claim', () => {
    const note = htmlVisualJudgeNote({
      hasScreenshots: true,
      views: 'desktop 1440px wide, full page up to 4500px tall; phone 390px wide, first screen',
    });
    expect(note).toMatch(/screenshots first/i);
    expect(note).toMatch(/Yes only if it is visible in a screenshot/i);
    expect(note).not.toMatch(/check the source for them/i);
    expect(note).toMatch(/cannot turn a missing or broken visual into a Yes/i);
  });

  it('answers visual and gameplay claims No when the page could not be rendered', () => {
    const note = htmlVisualJudgeNote({ hasScreenshots: false });
    expect(note).toMatch(/no screenshot/i);
    expect(note).toMatch(/Answer visual, canvas, WebGL, three\.js, animation, and gameplay statements No/i);
    expect(note).not.toMatch(/source only where the markup states them explicitly/i);
  });

  it('counts screenshots taken after the start sequence as visible states', () => {
    const note = htmlVisualJudgeNote({
      hasScreenshots: true,
      views: 'desktop first screen; desktop after start; phone first screen; phone after start',
      usedPage: true,
      laterFrames: true,
    });
    expect(note).toMatch(/screenshots first/i);
    expect(note).toMatch(/Yes only if it is visible in a screenshot/i);
    expect(note).toMatch(/after (the )?start|later screenshot|screenshots taken after|after using/i);
    expect(note).not.toMatch(/States reached only by clicking, hovering, or later animation are not in these screenshots: answer those No/i);
  });

  it('does not treat a later visual state as seen when capture never used the page', () => {
    const note = htmlVisualJudgeNote({
      hasScreenshots: true,
      views: 'desktop first screen; phone first screen',
      usedPage: false,
      laterFrames: false,
    });
    expect(note).toMatch(/opening view|opening screenshot/i);
    expect(note).toMatch(/later (?:visual )?state|later frame|after using/i);
    expect(note).toMatch(/not (?:seen|visible|observed)|were not captured|cannot treat/i);
    expect(note).toMatch(/comment|handler|source/i);
  });
});

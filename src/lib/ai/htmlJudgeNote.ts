/** Grader instruction for HTML deliverables: screenshot and runtime observation first, source only as support. */
export function htmlVisualJudgeNote(input: {
  hasScreenshots: boolean;
  views?: string;
  usedPage?: boolean;
  laterFrames?: boolean;
  observation?: string;
}): string {
  if (!input.hasScreenshots) {
    return 'The page could not be rendered in a browser, so there is no screenshot. Answer visual, canvas, WebGL, three.js, animation, and gameplay statements No. Source may be used only for non-visual file or format statements that the markup states explicitly.';
  }
  const used = input.usedPage === true;
  const later = input.laterFrames === true;
  const useLine = used
    ? 'Later screenshots, when present, were taken after a bounded use of the page: start gates, filling inputs the page presents, submitting, and offered controls. Those later screenshots count as visible states.'
    : 'Capture recorded the opening view and did not use the page. A later visual state that needs typing, submit, or another control was not captured and is not seen.';
  const laterLine = later
    ? 'Later frames of playback or animation were captured after a further wait and count as visible states.'
    : 'Later frames of playback or animation were not captured, so a later visual state is not seen.';
  const observation = input.observation?.trim()
    ? ` ${input.observation.trim()}`
    : '';
  return `The page was opened in a browser and screenshotted (${input.views ?? 'desktop and phone'}). The first screenshots are the opening view. ${useLine} ${laterLine}${observation} Judge from the screenshots first. Anything a human would see — layout, colour, typography, HUD, canvas, WebGL, three.js, character, environment, overflow, collisions, typed or submitted results — is Yes only if it is visible in a screenshot, including a screenshot taken after using the page or a later frame, or recorded in the runtime observation. A Yes on a visual or runtime claim must rest on that observation or on an attached rendered file. Source code, comments, constants, and the mere presence of a handler or function may reinforce a Yes the observation already supports, or explain a No; they cannot turn a missing or broken visual into a Yes and cannot by themselves produce a Yes. Hover, drag, and keyboard play that no screenshot or runtime observation shows are still No.`;
}

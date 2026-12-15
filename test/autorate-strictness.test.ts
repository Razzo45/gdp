import { describe, expect, it } from 'vitest';
import {
  CLAIM_LEAK_FORCED_NO,
  UNCITED_VIDEO_FORCED_NO,
  isClaimLeakYes,
  isUncitedVideoYes,
  parseAutorateStrictness,
  strictnessRejectYes,
  strictnessTemperature,
} from '@/domain/autorateStrictness';

/** Recorded Stability evidence from aae6edf5 (YYY human-No seats). */
const AAE6_LENIENT = [
  {
    n: 27,
    statement: 'Captions and footnotes in the PDF are set in Andada Pro Italic.',
    evidence:
      "On page 2 of the PDF, the 'Font Usage' section explicitly states that 'Captions & Footnotes' are set in 'Andada Pro Italic'.",
  },
  {
    n: 28,
    statement: "Every logo instance keeps clear space at least equal to the height of its P on all four sides.",
    evidence:
      "The Branding Moodboard explicitly defines the mandatory clear space as being equal to the cap height of the logo's P on all four sides for all logo instances shown in the document.",
  },
  {
    n: 34,
    statement: "The PDF's photographs share one colour temperature and tint.",
    evidence:
      'Page 4 of the branding moodboard states that the photography direction utilizes a unified 5400K directional daylight balance, ensuring consistent colour temperature and tint across the included images',
  },
  {
    n: 35,
    statement: "The PDF's photographs share one lighting style.",
    evidence:
      'Page 4 of the branding moodboard explicitly establishes a unified 5400K directional daylight lighting style that is consistently applied to both the product renders and the outdoor photography feature',
  },
  {
    n: 36,
    statement: 'Every clip in the MP4 shares one colour temperature.',
    evidence:
      'Page 4 of the PacLite_Branding_Moodboard.pdf specifies a requirement for a unified 5400K directional daylight color temperature across all campaign media, which is maintained throughout the cuts in th',
  },
  {
    n: 39,
    statement: 'The MP4 shows no flames.',
    evidence: 'Upon review of the MP4 video PacLite_Motion_Moodboard.mp4, there are no depictions of flames present in any of the clips.',
  },
  {
    n: 38,
    statement: 'The MP4 keeps a consistent pace, with no sudden jumps in the action.',
    evidence:
      'The 20-second MP4 maintains an even pace consisting of five smoothly executed four-second scenes without sudden jump cuts or jarring disruptions in action.',
  },
] as const;

describe('autorate strictness', () => {
  it('parses env levels', () => {
    expect(parseAutorateStrictness('full')).toBe('full');
    expect(parseAutorateStrictness('PROMPT')).toBe('prompt');
    expect(parseAutorateStrictness('nope')).toBe('off');
    expect(strictnessTemperature('full')).toBe(0.1);
    expect(strictnessTemperature('off')).toBe(0.2);
  });

  it('flags aae6 claim-leak Yes evidence', () => {
    for (const row of AAE6_LENIENT.filter((r) => r.n <= 36 && r.n !== 39 && r.n !== 38)) {
      expect(isClaimLeakYes(row.statement, row.evidence, 'Yes'), `seat ${row.n}`).toBe(true);
      expect(
        strictnessRejectYes({
          level: 'guards',
          statement: row.statement,
          evidence: row.evidence,
          answer: 'Yes',
          hasTimeline: row.n === 36,
        }),
      ).toBe(CLAIM_LEAK_FORCED_NO);
    }
  });

  it('flags vague uncited video free-of / pace Yes', () => {
    for (const row of AAE6_LENIENT.filter((r) => r.n === 38 || r.n === 39)) {
      expect(isUncitedVideoYes(row.statement, row.evidence, 'Yes', true), `seat ${row.n}`).toBe(true);
      expect(
        strictnessRejectYes({
          level: 'full',
          statement: row.statement,
          evidence: row.evidence,
          answer: 'Yes',
          hasTimeline: true,
        }),
      ).toBe(UNCITED_VIDEO_FORCED_NO);
    }
  });

  it('keeps Golden-style video Yes that describes the scene even without a timestamp', () => {
    expect(
      isUncitedVideoYes(
        'The MP4 shows no flames.',
        'I inspected the 16-second MP4 file and it shows a person in a campsite pouring liquid from a container into a cup with no flames visible.',
        'Yes',
        true,
      ),
    ).toBe(false);
  });

  it('keeps Golden caption Yes that cites Font Usage and also observes italic footnotes', () => {
    expect(
      isClaimLeakYes(
        'Captions and footnotes in the PDF are set in Andada Pro Italic.',
        "On page 2 of PacLite.pdf, the font usage guidelines explicitly specify Andada Pro Italic for captions and footnotes, which is applied to the italicized footnotes and subcaptions across the document.",
        'Yes',
      ),
    ).toBe(false);
  });

  it('does not reject a No, or a Yes that observes an instance', () => {
    expect(isClaimLeakYes('Captions are Italic.', 'Font Usage states Italic.', 'No')).toBe(false);
    expect(
      isClaimLeakYes(
        'Captions and footnotes in the PDF are set in Andada Pro Italic.',
        'Photo captions on page 4 are set in Andada Pro Italic on the macro of the folded seam.',
        'Yes',
      ),
    ).toBe(false);
    expect(
      isUncitedVideoYes('The MP4 shows no flames.', 'At 00:12 the fire bowl shows no flame.', 'Yes', true),
    ).toBe(false);
  });

  it('does not reject ordinary Content Yes that quotes required copy', () => {
    const statement = 'The tagline reads exactly "Pack Light. Cook Anywhere."';
    const evidence = 'Page 2 shows the tagline "Pack Light. Cook Anywhere." under the hero copy.';
    expect(isClaimLeakYes(statement, evidence, 'Yes')).toBe(false);
    expect(strictnessRejectYes({ level: 'full', statement, evidence, answer: 'Yes', hasTimeline: false })).toBeNull();
  });

  it('does not reject Content seats that ask what the Font Usage section assigns', () => {
    const statement =
      'The Font Usage section assigns Andada Pro Extra Bold to headlines, Andada Pro Regular to body copy and Andada Pro Italic to captions and footnotes.';
    const evidence =
      'On page 2 of PacLite_Branding_Moodboard.pdf, the Font Usage section lists Headlines with Andada Pro Extra Bold, Body Copy with Andada Pro Regular, and Captions & Footnotes with Andada Pro Italic.';
    expect(isClaimLeakYes(statement, evidence, 'Yes')).toBe(false);
  });

  it('does not treat PDF photo free-of seats as uncited video', () => {
    const statement =
      "The PDF's photographs follow the brief's image guidance: food served on ceramic, slate, wood or cast iron, no plain burgers or hot dogs, and no grill other than the PacLite, fire pits or campfire setups.";
    const evidence =
      'The photographs within the moodboard PDF consistently feature the PacLite grill or prepared food on slate and wooden surfaces, contain no burgers or hot dogs, and show no unapproved cooking setups.';
    expect(isUncitedVideoYes(statement, evidence, 'Yes', true)).toBe(false);
  });

  it('leaves soft visual seats without prescription wording alone (prompt must catch those)', () => {
    const statement = 'Each logo colour variation is shown on one continuous background.';
    const evidence =
      'On page 1 of the branding moodboard, the three logo colour variations are each displayed within their own solid-coloured rectangular bounding box.';
    expect(isClaimLeakYes(statement, evidence, 'Yes')).toBe(false);
  });
});

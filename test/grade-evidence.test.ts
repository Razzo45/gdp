import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_DENIES_PASS,
  MOTION_NOT_OBSERVED,
  RUN_DISAGREES,
  SOURCE_DOES_NOT_PROVE_FILE,
  filesDisagree,
  mixedDeliverableNote,
  passesContradictedByRun,
  rejectRecordedPass,
} from '@/domain/gradeEvidence';

const PACK = ['gullrock-light.html', 'gullrock-light.mp4'];

const BEAM =
  'In both delivered files the rotating beam sweeps counterclockwise (left to right when viewing from the camera\'s point of view) when it is in front of the tower (from start to 2s).';

describe('grade evidence', () => {
  it('does not record a pass whose evidence moves the opposite way', () => {
    const evidence =
      'In both the HTML deliverable and the MP4 video, the rotating beam originates on the right side of the frame and moves toward the left (counterclockwise) as it passes in front of the tower within the first two seconds.';
    expect(
      rejectRecordedPass({ statement: BEAM, tag: 'Content - Semantics', evidence, answer: 'Yes', outputNames: PACK }),
    ).toBe(EVIDENCE_DENIES_PASS);
  });

  it('does not record a pass that cites source as the HTML half of a both-files claim', () => {
    const evidence =
      'In the mp4, the beam points left at 00:01 and sweeps to the right by 00:03, while in the html the beam rotates counterclockwise (+Y) across the front.';
    expect(
      rejectRecordedPass({ statement: BEAM, tag: 'Content - Semantics', evidence, answer: 'Yes', outputNames: PACK }),
    ).toBe(SOURCE_DOES_NOT_PROVE_FILE);
  });

  it('does not record one shared motion description as a pass for both files', () => {
    const evidence =
      'In both the html and the mp4, the beam starts pointing to the left around 0-1s and rotates across the front toward the right around 2s, sweeping counterclockwise.';
    expect(
      rejectRecordedPass({ statement: BEAM, tag: 'Content - Semantics', evidence, answer: 'Yes', outputNames: PACK }),
    ).toBe(MOTION_NOT_OBSERVED);
  });

  it('keeps a pass that observes the video and the html render separately', () => {
    const evidence =
      'The mp4 from 00:00 to 00:02 sweeps left to right. The html screenshot shows the beam moving the same way.';
    expect(
      rejectRecordedPass({ statement: BEAM, tag: 'Content - Semantics', evidence, answer: 'Yes', outputNames: PACK }),
    ).toBeNull();
  });

  it('still lets a format seat cite markup', () => {
    expect(
      rejectRecordedPass({
        statement: 'Both delivered files are 30 frames per second.',
        tag: 'Format/File',
        evidence: 'The html CONFIG sets FPS to 30 and FILE FACTS for the mp4 say 30.',
        answer: 'Yes',
        outputNames: PACK,
      }),
    ).toBeNull();
  });

  it('drops a source-backed both-files pass when the same run says the files are not one scene', () => {
    const mismatch =
      'The mp4 video demonstrates morphing geometry which is not present in the deterministic html model.';
    expect(filesDisagree(mismatch)).toBe(true);
    const door = 'Code lines 855-871 define a door, and the html screenshot shows it, and the mp4 shows it too.';
    const flips = passesContradictedByRun(
      [
        { id: 'scene', statement: 'The mp4 renders the html model.', tag: 'Format/File', answer: false, evidence: mismatch },
        {
          id: 'door',
          statement: 'The tower incorporates an entrance door at the base in both delivered files.',
          tag: 'Content - Exact',
          answer: true,
          evidence: door,
        },
        {
          id: 'colour',
          statement: 'The tower is red and white in both delivered files.',
          tag: 'Content - Semantics',
          answer: true,
          evidence: 'The html screenshot and the mp4 at 00:01 both show red and white bands.',
        },
      ],
      PACK,
    );
    expect(flips).toEqual([{ id: 'door', evidence: RUN_DISAGREES }]);
  });

  it('tells a mixed pack that source is not the other file', () => {
    expect(mixedDeliverableNote(PACK)).toMatch(/not an observation/i);
    expect(mixedDeliverableNote(['only.html'])).toBeNull();
    expect(mixedDeliverableNote(['only.mp4'])).toBeNull();
  });

  it('does not record an HTML runtime Yes that cites only a comment or a handler', () => {
    expect(
      rejectRecordedPass({
        statement: 'Clicking the sound control plays the page audio.',
        tag: 'Visual - Interaction',
        evidence: 'A source comment says sound is enabled and the click handler calls setSoundEnabled.',
        answer: 'Yes',
        outputNames: ['index.html'],
      }),
    ).toBeTruthy();
    expect(
      rejectRecordedPass({
        statement: 'A typed line stays inside the page.',
        tag: 'Visual - Layout',
        evidence: 'The wrap handler and auto-fit constants keep every line on the page.',
        answer: 'Yes',
        outputNames: ['journal.html'],
      }),
    ).toBeTruthy();
  });

  it('keeps an HTML runtime Yes that cites a screenshot from the page run', () => {
    expect(
      rejectRecordedPass({
        statement: 'Clicking the sound control plays the page audio.',
        tag: 'Visual - Interaction',
        evidence: 'The later screenshot after using the sound control shows the playing state.',
        answer: 'Yes',
        outputNames: ['index.html'],
      }),
    ).toBeNull();
  });

  it('leaves a non-HTML deliverable on the current recorded-pass path', () => {
    expect(
      rejectRecordedPass({
        statement: 'The clip shows a red title card.',
        tag: 'Visual',
        evidence: 'A source comment in the notes file says the title card is red.',
        answer: 'Yes',
        outputNames: ['clip.mp4'],
      }),
    ).toBeNull();
    expect(
      rejectRecordedPass({
        statement: BEAM,
        tag: 'Content - Semantics',
        evidence:
          'In the mp4, the beam points left at 00:01 and sweeps to the right by 00:03, while in the html the beam rotates counterclockwise (+Y) across the front.',
        answer: 'Yes',
        outputNames: PACK,
      }),
    ).toBe(SOURCE_DOES_NOT_PROVE_FILE);
  });
});

import { expect, it } from 'vitest';
import {
  attachWorldPatchEvidence,
  parseAxisExtraction,
  worldGenerationAnnotationCandidates,
} from '../src/nodes/world-extractor-node';

it('retains explicit semantic axes and exact IDs without same-name merges', () => {
  const result = parseAxisExtraction(
    JSON.stringify({
      storyTime: 4,
      title: '合成',
      subjects: [
        { id: 'masked', type: 'character', name: '林', sourceCardId: 'card-a' },
        { id: 'other', type: 'character', name: '林', sourceCardId: 'card-b' },
        { id: 'unbound', type: 'character', name: '林' },
      ],
      patches: [],
    }),
    'physical',
  );
  expect(result.subjects.map((s) => s.id)).toEqual(['masked', 'other', 'unbound']);
});

it('locates only unique grounding and keeps repeated quotes unresolved without a supplied span', () => {
  const extraction = parseAxisExtraction(
    JSON.stringify({
      storyTime: 1,
      title: '合成',
      subjects: [],
      patches: [
        { subjectId: 'item', path: '/holder', op: 'replace', value: 'B', grounding: '借给乙' },
        { subjectId: 'item', path: '/owner', op: 'replace', value: 'A', grounding: '甲' },
      ],
    }),
    'physical',
  );
  const result = attachWorldPatchEvidence(extraction, '甲把剑借给乙。甲离开。', 'physical');
  expect(result.sourceAnnotations).toEqual([
    {
      id: 'physical:patch:0',
      source: { quote: '借给乙', bodyStart: 3, bodyEnd: 6 },
      worldPatch: { patchIndex: 0, domain: 'unknown' },
    },
  ]);
});

it('remaps annotation indices across merged axes while retaining separate event, cognition and Promise metadata', () => {
  const physical = attachWorldPatchEvidence(
    parseAxisExtraction(
      JSON.stringify({
        storyTime: 1,
        title: '物',
        subjects: [],
        patches: [
          { subjectId: 'item', path: '/holder', op: 'replace', value: 'B', grounding: '借给乙' },
        ],
      }),
      'physical',
    ),
    '借给乙',
    'physical',
  );
  const factional = attachWorldPatchEvidence(
    parseAxisExtraction(
      JSON.stringify({
        storyTime: 1,
        title: '势',
        subjects: [],
        patches: [
          { subjectId: 'group', path: '/member', op: 'replace', value: 'B', grounding: '加入' },
        ],
      }),
      'factional',
    ),
    '加入',
    'factional',
  );
  const rows = worldGenerationAnnotationCandidates({ physical, factional }, 'ep');
  expect(rows.map((row) => row.annotation.worldPatch?.patchIndex)).toEqual([0, 1]);
  expect(rows.every((row) => row.sliceId === 'ep:1' && !row.annotation.worldPatch?.time)).toBe(
    true,
  );
});

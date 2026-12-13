import { describe, expect, it } from 'vitest';
import { DEFAULT_STABLE_PREFIX_MIN_CHARS } from '@closure/shared-contracts';
import {
  encodeBatchSignalsColumnarSnapshot,
  encodeColumnarKvSnapshot,
  shouldEnableStablePrefixCache,
  type BatchSignalColumnarItem,
} from '../src/runtime/columnarKvPromptEncoder';

describe('columnarKvPromptEncoder (P1-10A)', () => {
  it('produces byte-identical stablePrefix regardless of input row order or volatile dynamic changes', () => {
    const baseRows = [
      {
        id: 'scene-02',
        stable: { title: 'Ambush', tags: ['action', 'night'], z: 1, a: 2 },
        dynamic: { round: 1, score: 0.4, status: 'pending' },
      },
      {
        id: 'scene-01',
        stable: { a: 1, z: 9, title: 'Harbor', tags: ['setup'] },
        dynamic: { round: 1, score: 0.9, status: 'done' },
      },
    ];

    const turn1 = encodeColumnarKvSnapshot({
      catalogTitle: 'Catalog',
      dynamicTitle: 'Dynamic',
      stableMeta: { genre: 'mystery', pov: 'limited' },
      stableSections: ['## Static Charter\nKeep continuity strict.'],
      rows: baseRows,
      dynamicScalars: { turn: 1, budgetRemaining: 4000 },
      dynamicSections: ['Current turn note: round 1'],
    });

    const turn2 = encodeColumnarKvSnapshot({
      catalogTitle: 'Catalog',
      dynamicTitle: 'Dynamic',
      stableMeta: { pov: 'limited', genre: 'mystery' },
      stableSections: ['## Static Charter\nKeep continuity strict.'],
      rows: [
        {
          id: 'scene-01',
          stable: { tags: ['setup'], title: 'Harbor', z: 9, a: 1 },
          dynamic: { round: 2, score: 0.95, status: 'done', extraFlag: true },
        },
        {
          id: 'scene-02',
          stable: { a: 2, z: 1, tags: ['action', 'night'], title: 'Ambush' },
          dynamic: { round: 2, score: 0.72, status: 'done' },
        },
      ],
      dynamicScalars: { budgetRemaining: 1200, turn: 2 },
      dynamicSections: ['Current turn note: round 2'],
    });

    expect(turn1.orderedIds).toEqual(['scene-01', 'scene-02']);
    expect(turn2.orderedIds).toEqual(['scene-01', 'scene-02']);
    expect(turn1.stablePrefix).toBe(turn2.stablePrefix);
    expect(turn1.fullText.startsWith(turn1.stablePrefix)).toBe(true);
    expect(turn2.fullText.startsWith(turn2.stablePrefix)).toBe(true);
    expect(turn1.dynamicTail).not.toBe(turn2.dynamicTail);

    const dynJsonMatch = turn2.dynamicTail.match(/```json\n([\s\S]+?)\n```/);
    expect(dynJsonMatch).not.toBeNull();
    const dynParsed = JSON.parse(dynJsonMatch![1]!) as {
      rowCount: number;
      scalars: Record<string, unknown>;
      columns: Record<string, unknown[]>;
    };
    expect(dynParsed.rowCount).toBe(2);
    expect(dynParsed.scalars).toEqual({ budgetRemaining: 1200, turn: 2 });
    expect(dynParsed.columns.status).toEqual(['done', 'done']);
    expect(dynParsed.columns.score).toEqual([0.95, 0.72]);
    expect(dynParsed.columns.extraFlag).toEqual([true, null]);
  });

  it('keeps batch signal stablePrefix byte-identical across progress updates', () => {
    const signals: BatchSignalColumnarItem[] = [
      {
        sceneId: 's2',
        chapterId: 'ch-0002',
        storyTime: 2,
        role: 'normal',
        lineTags: ['main'],
        outlineRichness: 'sparse',
        causalEdgeCount: 1,
        promiseBeats: [],
        promiseDueTitles: [],
        worldStateSubjects: [{ patchCount: 1 }],
      },
      {
        sceneId: 's1',
        chapterId: 'ch-0001',
        storyTime: 1,
        role: 'core-anchor',
        anchorType: 'core-anchor',
        lineTags: ['main', 'clue'],
        outlineRichness: 'rich',
        causalEdgeCount: 3,
        promiseBeats: [{ kind: 'setup', promiseId: 'p1' }],
        promiseDueTitles: ['Key Mystery'],
        worldStateSubjects: [{ patchCount: 2 }],
      },
    ];
    const commitments = [{ type: 'HE', content: '圆满结局' }];

    const startSnap = encodeBatchSignalsColumnarSnapshot({
      signals,
      genreCommitments: commitments,
      doneSceneIds: [],
      worldRadarCounts: { chapterSummaries: 0, derivedPatches: 1 },
    });
    const statusSnap = encodeBatchSignalsColumnarSnapshot({
      signals: [
        { ...signals[0]!, causalEdgeCount: 4, worldStateSubjects: [{ patchCount: 5 }] },
        { ...signals[1]!, promiseDueTitles: [] },
      ],
      genreCommitments: commitments,
      doneSceneIds: ['s1'],
      worldRadarCounts: { chapterSummaries: 1, derivedPatches: 6 },
    });

    expect(startSnap.orderedIds).toEqual(['s1', 's2']);
    expect(startSnap.stablePrefix).toBe(statusSnap.stablePrefix);
    expect(startSnap.dynamicTail).not.toBe(statusSnap.dynamicTail);
    expect(statusSnap.dynamicTail).toContain('"doneCount":1');
  });

  it('enforces DEFAULT_STABLE_PREFIX_MIN_CHARS threshold for cacheControl eligibility', () => {
    expect(shouldEnableStablePrefixCache('short prefix')).toBe(false);
    expect(shouldEnableStablePrefixCache('a'.repeat(DEFAULT_STABLE_PREFIX_MIN_CHARS - 1))).toBe(
      false,
    );
    expect(shouldEnableStablePrefixCache('a'.repeat(DEFAULT_STABLE_PREFIX_MIN_CHARS))).toBe(true);
  });
});

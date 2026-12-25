import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmotionVerifyNode } from '../src/nodes/emotion-verify-node';
import {
  buildNativeReadContext,
  type EmotionCurve,
  type NativeDialoguePorts,
  type WorldPatch,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { registry } from '../src/tool/registry';
import {
  createNativeChapterOperation,
  runWithNativeChapterOperation,
} from '../src/nodes/native-chapter-operation';

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_emotion_verify',
    status: 'running',
    currentNodeId: null,
    projectPath: '/test/project',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

function emotionalPatch(
  subjectId: string,
  vad: { v: number; a: number; d: number },
  storyTime = 5,
  sliceId = 'ep1:5',
): WorldPatch {
  return {
    id: `emo-${subjectId}-${storyTime}-${sliceId}`,
    sliceId,
    subjectId,
    path: '/mood',
    op: 'replace',
    value: { objective: '恐惧', vad },
    axis: 'emotional',
    source: 'derived',
    storyTime,
  } as WorldPatch;
}

function makeQualifiedOperation() {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov: 'reader', storyTime: 10 },
    projectPath: '/test/project',
    sessionId: 'sess-emotion-verify',
    workId: 'work-emotion-verify',
    originalRequestId: 'req-emotion-verify',
    targetEpisodeId: 'ep2',
    episodeOutlines: [
      { id: 'ep1', index: 0 },
      { id: 'ep2', index: 1 },
    ],
    novelChapters: [
      { id: 'ch1', sort_order: 0 },
      { id: 'ch2', sort_order: 1 },
    ],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    hash: (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  const abort = new AbortController().signal;
  return createNativeChapterOperation({
    projectPath: '/test/project',
    parentSessionId: 'sess-emotion-verify',
    ports: {} as NativeDialoguePorts,
    control: {
      original: {
        projectPath: '/test/project',
        sessionId: 'sess-emotion-verify',
        originalRequestId: 'req-emotion-verify',
      },
      readContext: built.context,
      abort,
    },
    artifacts: { read_context: { context: built.context } },
    resuming: false,
  });
}

afterEach(() => {
  registry.__clearForTest();
});

// 5. 多章 patches filter & authorPulse 豁免

describe('createEmotionVerifyNode — 多章 patches filter（design §2.1 章级偏离指纹）', () => {
  function makeSinglePointCurve(char1Vad: { v: number; a: number; d: number }): EmotionCurve {
    return {
      unit: 'scene',
      points: [
        {
          refId: 'scene-1',
          sceneMood: '压抑',
          sceneVad: char1Vad,
          characters: [{ characterId: 'char-1', emotion: '恐惧', vad: char1Vad }],
        },
      ],
      emotional_promises: [],
      catharsis_points: [],
    };
  }

  async function registerCrossChapterMock(patches: WorldPatch[]) {
    const z = (await import('zod')).z;
    registry.register({
      id: 'query_world_slice',
      description: 'mock cross-chapter emotional patches',
      parameters: z.object({}).passthrough(),
      async execute() {
        return {
          title: 'mock',
          output: '',
          metadata: {
            ok: true,
            slices: patches.map((p) => ({ storyTime: p.storyTime, patches: [p] })),
          },
        };
      },
    });
  }

  it('currentEpisodeId present → DTW 只用本章 patches（历史章 sliceId 不同 prefix 被滤掉）', async () => {
    const baseline = { v: -0.7, a: 0.8, d: -0.3 };
    const currentPatch = emotionalPatch('char-1', baseline, 5, 'ep2:5');
    const historyPatch = emotionalPatch('char-1', { v: 0.9, a: -0.9, d: 0.9 }, 5, 'ep1:5');
    await registerCrossChapterMock([currentPatch, historyPatch]);

    const node = createEmotionVerifyNode();
    const result = await runWithNativeChapterOperation(makeQualifiedOperation(), () =>
      node.run({
        run: makeRun({
          emotion_curve: makeSinglePointCurve(baseline),
          chapter_brief_input: { episodeId: 'ep2' },
        }),
        requirement: '',
      }),
    );
    const art = result.artifact as { chapterDtwDistance?: number };
    expect(art.chapterDtwDistance).toBe(0);
  });

  it('currentEpisodeId 缺（chapter_brief_input 无 episodeId）→ 不 filter（全集，graceful）', async () => {
    const baseline = { v: -0.7, a: 0.8, d: -0.3 };
    const currentPatch = emotionalPatch('char-1', baseline, 5, 'ep2:5');
    const historyPatch = emotionalPatch('char-1', { v: 0.9, a: -0.9, d: 0.9 }, 5, 'ep1:5');
    await registerCrossChapterMock([currentPatch, historyPatch]);

    const node = createEmotionVerifyNode();
    const result = await runWithNativeChapterOperation(makeQualifiedOperation(), () =>
      node.run({
        run: makeRun({ emotion_curve: makeSinglePointCurve(baseline) }),
        requirement: '',
      }),
    );
    const art = result.artifact as { chapterDtwDistance?: number };
    expect(art.chapterDtwDistance).toBeDefined();
    expect(art.chapterDtwDistance!).toBeGreaterThan(0);
  });

  it('currentEpisodeId present + 本章无 patches（全在历史章）→ filter 后空，DTW 跳过（graceful）', async () => {
    const baseline = { v: -0.7, a: 0.8, d: -0.3 };
    const historyPatch1 = emotionalPatch('char-1', { v: 0.9, a: -0.9, d: 0.9 }, 5, 'ep1:5');
    const historyPatch2 = emotionalPatch('char-1', { v: 0.8, a: -0.8, d: 0.8 }, 6, 'ep1:6');
    await registerCrossChapterMock([historyPatch1, historyPatch2]);

    const node = createEmotionVerifyNode();
    const result = await runWithNativeChapterOperation(makeQualifiedOperation(), () =>
      node.run({
        run: makeRun({
          emotion_curve: makeSinglePointCurve(baseline),
          chapter_brief_input: { episodeId: 'ep2' },
        }),
        requirement: '',
      }),
    );
    const art = result.artifact as { chapterDtwDistance?: number };
    expect(art.chapterDtwDistance).toBeUndefined();
  });

  it('authorPulse=skip/fond/obsessed 豁免商业节奏与 DTW 误报且完整保留蓄水池衰减数学', async () => {
    const targetVad = { v: -0.6, a: 0.2, d: -0.5 };
    await registerCrossChapterMock([
      emotionalPatch('char-1', { v: 0.9, a: 0.9, d: 0.9 }, 5, 'ep2:5'),
    ]);
    const curve: EmotionCurve = {
      unit: 'scene',
      points: [
        {
          refId: 'scene-1',
          sceneMood: '战后闲坐',
          sceneVad: targetVad,
          authorPulse: 'obsessed',
          characters: [{ characterId: 'char-1', emotion: '倦意', vad: targetVad }],
        },
        {
          refId: 'scene-2',
          sceneMood: '余韵',
          sceneVad: { v: -0.55, a: 0.2, d: -0.45 },
          authorPulse: 'fond',
          characters: [{ characterId: 'char-1', emotion: '平静', vad: targetVad }],
        },
      ],
      emotional_promises: [],
      catharsis_points: [],
    };
    const node = createEmotionVerifyNode({
      reservoirCarryIn: {
        setpoint: 0,
        reservoirDepth: 0.8,
        compressionSpan: 2,
        hopeSparkPresent: false,
      },
    });
    const run = makeRun({ emotion_curve: curve, chapter_brief_input: { episodeId: 'ep2' } });
    const result = await runWithNativeChapterOperation(makeQualifiedOperation(), () =>
      node.run({ run, requirement: '' }),
    );
    const art = result.artifact as {
      flags: string[];
      suppressedFlags?: string[];
      readerTopology: { reservoirState?: { reservoirDepth: number } };
    };
    expect(art.flags).not.toContain('dtw_distance_high');
    expect(art.suppressedFlags).toContain('dtw_distance_high');
    expect(run.artifacts['emotion_unlanded_exempt_ref_ids']).toEqual(['scene-1', 'scene-2']);
    expect(art.readerTopology.reservoirState?.reservoirDepth).toBeGreaterThan(0);
  });
});

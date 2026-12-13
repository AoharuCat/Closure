import { describe, expect, it, vi } from 'vitest';
import {
  applyPatches,
  type PublishWorldGenerationRequest,
  type WorldPatch,
  type WriteWorldStateRequest,
} from '@closure/shared-contracts';
import {
  projectBeliefStatus,
  type EpistemicGateAudit,
} from '@closure/shared-contracts/agent-tools';
import type { RunSnapshot } from '../src/contracts/run';
import {
  applyEpistemicAdmissionGateToWrites,
  remapAnnotationCandidatesForGatedWrites,
} from '../src/nodes/epistemicAdmissionBridge';
import {
  buildCompactWorldWriteRequests,
  type CompactWorldPatchLike,
} from '../src/nodes/compactChapterChain';
import {
  buildCompactPostWriteNodes,
  runCompactPostWritePipeline,
  type CompactPostWriteResult,
} from '../src/nodes/postWriteCompactPipeline';
import {
  createWorldMergeNode,
  type WorldGenerationPublisher,
  type WorldStateEventsArtifact,
  type WorldWriter,
} from '../src/nodes/world-extractor-node';
import { mergeWorldEvents, type PerAxisEvents } from '../src/nodes/world-state-merge';
import type { GenerateFn } from '../src/nodes/llm-node';

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-epistemic-gate',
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

describe('epistemicAdmissionBridge', () => {
  it('links card.id / entityIdentity.subjectId / sourceCardId and evaluates abilities, presence, prior cognition, and concealed withhold rules', () => {
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-5' },
      asset_cards: [
        {
          id: 'card_shen',
          type: 'character',
          name: '沈砚',
          entityIdentity: { subjectId: 'char:shen', aliases: [] },
          basics: { occupation: '大理寺法医', faction: '大理寺' },
          abilities: { core: ['毒理鉴定', '微表情观察'] },
          personality: { coreTraits: ['冷静'] },
        },
        {
          id: 'card_zhou',
          type: 'character',
          name: '周衡',
          basics: { occupation: '书生' },
          abilities: { core: ['书法'] },
        },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'scene-hall',
            episodeId: 'ep-5',
            storyTime: 10,
            presentationOrder: { chapter: 5, pos: 0 },
            role: 'conflict',
            assetRefs: ['card_shen'],
          },
          {
            id: 'scene-yard',
            episodeId: 'ep-5',
            storyTime: 10,
            presentationOrder: { chapter: 5, pos: 1 },
            role: 'transition',
            assetRefs: ['card_zhou'],
          },
        ],
        edges: [],
        lines: [],
      },
      cognition_snapshot: {
        characters: [
          {
            characterSubjectId: 'card_shen',
            facts: [
              {
                path: '/knows/银针变黑',
                status: 'believes_true',
                value: true,
                hasReaderPerceivedLayer: false,
                acquisitionTier: 'WITNESS',
              },
            ],
          },
          {
            characterSubjectId: 'card_zhou',
            facts: [
              {
                path: '/misunderstands/城门封锁原因',
                status: 'believes_false',
                value: '瘟疫',
                hasReaderPerceivedLayer: false,
                acquisitionTier: 'RUMOR_FALSE',
              },
            ],
          },
        ],
      },
      info_release_map: {
        entries: [
          {
            id: 'irm-1',
            sceneRef: 'scene-hall',
            episodeId: 'ep-5',
            withhold: ['暗格机关'],
          },
        ],
        version: 1,
        updatedBy: 'agent',
      },
    });

    const writes = mergeWorldEvents(
      {
        cognitive: {
          storyTime: 10,
          title: '验尸推理',
          subjects: [
            { id: 'shen_alias_subj', type: 'character', sourceCardId: 'card_shen' },
            { id: 'card_zhou', type: 'character' },
          ],
          patches: [
            // 1. Accepted: INFERRED using priorKnown linked via sourceCardId + ability match + noticedCue
            {
              subjectId: 'shen_alias_subj',
              path: '/knows/毒药来源',
              op: 'replace',
              value: '北境寒毒',
              axis: 'cognitive',
              evidenceSceneId: 'scene-hall',
              epistemicMeta: {
                acquisitionTier: 'INFERRED',
                requiresAbilities: ['毒理'],
                basisFactIds: ['银针变黑'],
                noticedCue: '杯口残霜呈淡青色',
              },
            },
            // 2. Rejected: concealed fact in info_release_map.withhold without noticedCue
            {
              subjectId: 'shen_alias_subj',
              path: '/knows/暗格机关',
              op: 'replace',
              value: '书架第三层',
              axis: 'cognitive',
              evidenceSceneId: 'scene-hall',
              epistemicMeta: {
                acquisitionTier: 'WITNESS',
              },
            },
            // 3. Rejected: card_zhou lacks forensic ability
            {
              subjectId: 'card_zhou',
              path: '/knows/毒药成分',
              op: 'replace',
              value: '鹤顶红',
              axis: 'cognitive',
              epistemicMeta: {
                acquisitionTier: 'INFERRED',
                requiresAbilities: ['法医'],
                basisFactIds: ['银针变黑'],
              },
            },
            // 4. Rejected: card_zhou only present in scene-yard, not scene-hall
            {
              subjectId: 'card_zhou',
              path: '/knows/案发现场细节',
              op: 'replace',
              value: '密室反锁',
              axis: 'cognitive',
              evidenceSceneId: 'scene-hall',
              epistemicMeta: {
                acquisitionTier: 'WITNESS',
              },
            },
            // 5. Accepted: multi-hop HEARSAY from shen_alias_subj after shen inferred 毒药来源
            {
              subjectId: 'card_zhou',
              path: '/knows/毒药来源',
              op: 'replace',
              value: '北境寒毒',
              axis: 'cognitive',
              epistemicMeta: {
                acquisitionTier: 'HEARSAY',
                sourceSubjectId: 'shen_alias_subj',
              },
            },
          ],
        },
      },
      'ep-5',
    );

    const { gatedWrites, audit, patchIndexMapBySlice } = applyEpistemicAdmissionGateToWrites({
      run,
      writes,
      episodeId: 'ep-5',
    });

    expect(audit.evaluatedCount).toBe(5);
    expect(audit.acceptedCount).toBe(2);
    expect(audit.rejectedCount).toBe(3);
    expect(audit.rejections.map((r) => [r.subjectId, r.path, r.reason])).toEqual([
      ['shen_alias_subj', '/knows/暗格机关', 'missing_noticed_cue'],
      ['card_zhou', '/knows/毒药成分', 'missing_ability'],
      ['card_zhou', '/knows/案发现场细节', 'not_present_at_scene'],
    ]);

    expect(gatedWrites).toHaveLength(1);
    expect(gatedWrites[0]!.patches.map((p) => `${p.subjectId}:${p.path}`)).toEqual([
      'shen_alias_subj:/knows/毒药来源',
      'card_zhou:/knows/毒药来源',
    ]);
    expect(gatedWrites[0]!.patches[0]!.evidenceSceneId).toBe('scene-hall');

    const idxMap = patchIndexMapBySlice.get('ep-5:10');
    expect(idxMap?.get(0)).toBe(0);
    expect(idxMap?.get(1)).toBeUndefined();
    expect(idxMap?.get(4)).toBe(1);
  });

  it('supports world_state_snapshot fallback for dynamic /skills and prior cognition, and drops empty slices', () => {
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-6' },
      world_state_snapshot: {
        subjects: [
          {
            subjectId: 'char_a',
            state: {
              skills: ['密文破译'],
              knows: { 密文原稿: '甲午三日' },
            },
            issueCount: 0,
          },
        ],
      },
    });

    const writes: WriteWorldStateRequest[] = [
      {
        slice: { id: 'ep-6:12', episodeId: 'ep-6', storyTime: 12, title: '全拒切片' },
        subjects: [{ id: 'char_b', type: 'character', firstSeenStoryTime: 12 }],
        patches: [
          {
            subjectId: 'char_b',
            path: '/knows/密文内容',
            op: 'replace',
            value: '叛军坐标',
            axis: 'cognitive',
            epistemicMeta: {
              acquisitionTier: 'INFERRED',
              requiresAbilities: ['密文破译'],
              basisFactIds: ['密文原稿'],
            },
          },
        ],
      },
      {
        slice: { id: 'ep-6:13', episodeId: 'ep-6', storyTime: 13, title: '通过切片' },
        subjects: [{ id: 'char_a', type: 'character', firstSeenStoryTime: 13 }],
        patches: [
          {
            subjectId: 'char_a',
            path: '/knows/密文内容',
            op: 'replace',
            value: '叛军坐标',
            axis: 'cognitive',
            epistemicMeta: {
              acquisitionTier: 'INFERRED',
              requiresAbilities: ['密文破译'],
              basisFactIds: ['密文原稿'],
            },
          },
        ],
      },
    ];

    const { gatedWrites, audit } = applyEpistemicAdmissionGateToWrites({
      run,
      writes,
      episodeId: 'ep-6',
    });

    expect(audit.evaluatedCount).toBe(2);
    expect(audit.acceptedCount).toBe(1);
    expect(audit.rejectedCount).toBe(1);
    expect(audit.rejections[0]?.reason).toBe('missing_ability');
    expect(gatedWrites).toHaveLength(1);
    expect(gatedWrites[0]!.slice.id).toBe('ep-6:13');
  });

  it('remaps surviving annotation indices and drops annotations referencing rejected patches', () => {
    const idxMap = new Map<string, Map<number, number>>([
      [
        'ep-1:5',
        new Map([
          [0, 0],
          [2, 1],
        ]),
      ],
    ]);
    const candidates: NonNullable<PublishWorldGenerationRequest['sourceAnnotationCandidates']> = [
      {
        sliceId: 'ep-1:5',
        annotation: {
          id: 'a0',
          source: { quote: 'q0', bodyStart: 0, bodyEnd: 2 },
          worldPatch: { patchIndex: 0, domain: 'world-fact' },
        },
      },
      {
        sliceId: 'ep-1:5',
        annotation: {
          id: 'a1-rejected',
          source: { quote: 'q1', bodyStart: 3, bodyEnd: 5 },
          worldPatch: { patchIndex: 1, domain: 'character-belief' },
        },
      },
      {
        sliceId: 'ep-1:5',
        annotation: {
          id: 'a2-shifted',
          source: { quote: 'q2', bodyStart: 6, bodyEnd: 8 },
          worldPatch: { patchIndex: 2, domain: 'character-belief' },
        },
      },
    ];

    const remapped = remapAnnotationCandidatesForGatedWrites(candidates, idxMap, 1);
    expect(remapped.map((c) => [c.annotation.id, c.annotation.worldPatch?.patchIndex])).toEqual([
      ['a0', 0],
      ['a2-shifted', 1],
    ]);
  });

  it('guarantees exact 23-step and 8-step dual-chain parity on the same cognitive patch batch', async () => {
    const sharedArtifacts = {
      chapter_brief_input: { episodeId: 'ep-9' },
      'draft.initial': { text: '沈砚当场看见印鉴有裂痕，周衡事后听沈砚提及此事。' },
      scene_graph: {
        nodes: [
          {
            id: 's-study',
            episodeId: 'ep-9',
            storyTime: 20,
            presentationOrder: { chapter: 9, pos: 0 },
            role: 'conflict',
            assetRefs: ['char_shen', 'char_zhou'],
          },
        ],
        edges: [],
        lines: [],
      },
      asset_cards: [
        {
          id: 'char_shen',
          type: 'character',
          name: '沈砚',
          abilities: { core: ['鉴印'] },
        },
        {
          id: 'char_zhou',
          type: 'character',
          name: '周衡',
          abilities: { core: ['账房'] },
        },
      ],
      cognition_snapshot: {
        characters: [],
      },
    };

    const compactPatches: CompactWorldPatchLike[] = [
      {
        axis: 'physical',
        subjectId: 'char_shen',
        path: '/location',
        op: 'replace',
        value: '书房',
        summary: '进入书房',
      },
      {
        axis: 'cognitive',
        subjectId: 'char_shen',
        path: '/knows/印鉴裂痕',
        op: 'replace',
        value: '右下角有缺口',
        summary: '目击裂痕',
        evidenceSceneId: 's-study',
        epistemicMeta: { acquisitionTier: 'WITNESS' },
      },
      {
        axis: 'cognitive',
        subjectId: 'char_shen',
        path: '/knows/印鉴系伪造',
        op: 'replace',
        value: true,
        summary: '由裂痕推断伪造',
        epistemicMeta: {
          acquisitionTier: 'INFERRED',
          requiresAbilities: ['鉴印'],
          basisFactIds: ['印鉴裂痕'],
        },
      },
      {
        axis: 'cognitive',
        subjectId: 'char_zhou',
        path: '/knows/印鉴系伪造',
        op: 'replace',
        value: true,
        summary: '听沈砚转述',
        epistemicMeta: {
          acquisitionTier: 'HEARSAY',
          sourceSubjectId: 'char_shen',
        },
      },
      {
        axis: 'cognitive',
        subjectId: 'char_zhou',
        path: '/knows/密室暗道',
        op: 'replace',
        value: '地砖下方',
        summary: '无前提凭空读心',
        epistemicMeta: {
          acquisitionTier: 'INFERRED',
          basisFactIds: ['不存在的前提'],
        },
      },
      {
        axis: 'cognitive',
        subjectId: 'char_zhou',
        path: '/knows/幕后黑手',
        op: 'replace',
        value: '王大人',
        summary: '未告知的转述源',
        epistemicMeta: {
          acquisitionTier: 'HEARSAY',
          sourceSubjectId: 'char_stranger',
        },
      },
    ];

    // 1) Run 23-step world-merge-node
    const published23: PublishWorldGenerationRequest[] = [];
    const pub23 = vi.fn<WorldGenerationPublisher>(async (req) => {
      published23.push(req);
      return { published: true, generation: 1, generationStatus: 'published' };
    });
    const perAxis23: PerAxisEvents = {
      physical: {
        storyTime: 20,
        title: '书房探查',
        subjects: [{ id: 'char_shen', type: 'character' }],
        patches: [
          {
            subjectId: 'char_shen',
            path: '/location',
            op: 'replace',
            value: '书房',
            axis: 'physical',
            summary: '进入书房',
          },
        ],
      },
      cognitive: {
        storyTime: 20,
        title: '书房探查',
        subjects: [
          { id: 'char_shen', type: 'character' },
          { id: 'char_zhou', type: 'character' },
        ],
        patches: compactPatches
          .filter((p) => p.axis === 'cognitive')
          .map((p) => ({
            subjectId: p.subjectId,
            path: p.path,
            op: 'replace' as const,
            value: p.value,
            axis: 'cognitive' as const,
            summary: p.summary,
            ...(p.evidenceSceneId ? { evidenceSceneId: p.evidenceSceneId } : {}),
            ...(p.epistemicMeta ? { epistemicMeta: p.epistemicMeta } : {}),
          })),
      },
    };
    const run23 = makeRun({
      ...sharedArtifacts,
      'world_events.physical': { ...perAxis23.physical, outcome: 'succeeded' },
      'world_events.cognitive': { ...perAxis23.cognitive, outcome: 'succeeded' },
      'world_events.emotional': {
        storyTime: 20,
        title: 'e',
        patches: [],
        subjects: [],
        outcome: 'succeeded',
      },
      'world_events.relational': {
        storyTime: 20,
        title: 'r',
        patches: [],
        subjects: [],
        outcome: 'succeeded',
      },
      'world_events.factional': {
        storyTime: 20,
        title: 'f',
        patches: [],
        subjects: [],
        outcome: 'succeeded',
      },
    });
    const res23 = await createWorldMergeNode({ publishWorldGeneration: pub23 }).run({
      run: run23,
      requirement: '',
    });
    const art23 = res23.artifact as WorldStateEventsArtifact;

    // 2) Run 8-step compact post-write-settle
    const published8: PublishWorldGenerationRequest[] = [];
    const pub8 = vi.fn<WorldGenerationPublisher>(async (req) => {
      published8.push(req);
      return { published: true, generation: 1, generationStatus: 'published' };
    });
    const rawCompact: CompactPostWriteResult = {
      ok: true,
      llmCallsUsed: 1,
      budgetDecision: {
        mode: 'auto-with-budget',
        decision: 'auto-execute',
        shouldRunLlm: true,
        autoApplyAllowed: true,
        allowedLlmCalls: 2,
        estimatedTokens: 1500,
        reason: 'ok',
      },
      preprocess: {
        chapterId: 'ep-9',
        paragraphs: [],
        numberedText: '',
        flashbackParagraphTags: [],
        sixDimSlop: {
          chapterId: 'ep-9',
          totalHits: 0,
          score: 0,
          dimensions: [],
        } as unknown as CompactPostWriteResult['preprocess']['sixDimSlop'],
      },
      primary: {
        storyTime: 20,
        title: '书房探查',
        synopsis: '探查印鉴',
        worldPatches: compactPatches.map((p) => ({
          axis: p.axis,
          subjectId: p.subjectId,
          path: p.path,
          op: p.op,
          value: p.value ?? null,
          summary: p.summary,
          ...(p.evidenceSceneId ? { evidenceSceneId: p.evidenceSceneId } : {}),
          ...(p.epistemicMeta ? { epistemicMeta: p.epistemicMeta } : {}),
        })),
        foreshadowDeltas: [],
        timelineEvents: [],
        emotionDelta: null,
        end: true,
      },
      primaryRepairSteps: [],
      secondary: null,
      secondaryRepairSteps: [],
      entityChannelDegraded: false,
      mainTimelineEvents: [],
      flashbackEvents: [],
      effectiveStoryTime: 20,
      artifacts: {
        'world_state.events': {
          storyTime: 20,
          patches: compactPatches,
          isolatedFlashbackPatches: [],
          autoApplyAllowed: true,
        },
      },
    };
    const run8 = makeRun({
      ...sharedArtifacts,
      compact_post_write_raw: rawCompact,
    });
    const nodes8 = buildCompactPostWriteNodes({ publishWorldGeneration: pub8 });
    const settleNode8 = nodes8.find((n) => n.id === 'post-write-settle')!.node;
    await settleNode8.run({ run: run8, requirement: '' });
    const art8 = run8.artifacts['world_state.events'] as {
      totalPatches: number;
      epistemicGateAudit?: EpistemicGateAudit;
    };

    // Exact parity assertions: 23-step === 8-step
    expect(art23.epistemicGateAudit).toEqual(art8.epistemicGateAudit);
    expect(art23.epistemicGateAudit?.evaluatedCount).toBe(5);
    expect(art23.epistemicGateAudit?.acceptedCount).toBe(3);
    expect(art23.epistemicGateAudit?.rejectedCount).toBe(2);
    expect(art23.totalPatches).toBe(4);
    expect(art8.totalPatches).toBe(4);
    expect(published23[0]!.writes[0]!.patches).toEqual(published8[0]!.writes[0]!.patches);
    expect(published8[0]!.writes[0]!.patches[1]!.evidenceSceneId).toBe('s-study');
  });

  it('preserves evidenceSceneId and epistemicMeta across runCompactPostWritePipeline and buildCompactWorldWriteRequests', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: JSON.stringify({
        storyTime: 4,
        title: '流言入耳',
        synopsis: '听闻假消息',
        worldPatches: [
          {
            axis: 'cognitive',
            subjectId: 'char_a',
            path: '/misunderstands/城主下落',
            op: 'replace',
            value: '已逃往北境',
            summary: '听闻伪造流言',
            evidenceSceneId: 'scene-tavern',
            epistemicMeta: {
              acquisitionTier: 'RUMOR_FALSE',
              sourceSubjectId: 'char_spy',
              fabricatedBySource: true,
            },
          },
        ],
        foreshadowDeltas: [],
        timelineEvents: [],
        emotionDelta: null,
        end: true,
      }),
      finishReason: 'stop',
    }));

    const res = await runCompactPostWritePipeline({
      chapterId: 'ep-4',
      chapterText: '茶馆里有人故意散播城主逃亡的假消息。',
      baseStoryTime: 4,
      budgetPolicy: { mode: 'auto-with-budget', maxLlmCallsPerChapter: 1 },
      llmDeps: { generate },
    });

    expect(res.ok).toBe(true);
    expect(res.primary?.worldPatches).toHaveLength(1);
    expect(res.primary?.worldPatches[0]?.evidenceSceneId).toBe('scene-tavern');
    expect(res.primary?.worldPatches[0]?.epistemicMeta).toEqual({
      acquisitionTier: 'RUMOR_FALSE',
      sourceSubjectId: 'char_spy',
      fabricatedBySource: true,
    });

    const built = buildCompactWorldWriteRequests({
      episodeId: 'ep-4',
      chapterId: 'ep-4',
      title: '流言入耳',
      effectiveStoryTime: 4,
      patches: res.primary!.worldPatches,
    });
    expect(built.writes[0]?.patches[0]?.evidenceSceneId).toBe('scene-tavern');
    expect(built.writes[0]?.patches[0]?.epistemicMeta?.fabricatedBySource).toBe(true);

    // Also verify legacy writeWorldEvents path in 8-step skips rejected patches without throwing
    const writer = vi.fn<WorldWriter>(async () => {});
    const settleNode = buildCompactPostWriteNodes({ writeWorldEvents: writer }).find(
      (n) => n.id === 'post-write-settle',
    )!.node;
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-4' },
      compact_post_write_raw: res,
    });
    await settleNode.run({ run, requirement: '' });
    expect(writer).toHaveBeenCalledTimes(1);
    const written = writer.mock.calls[0]![0];
    expect(written.patches[0]?.evidenceSceneId).toBe('scene-tavern');
    expect(written.patches[0]?.epistemicMeta?.acquisitionTier).toBe('RUMOR_FALSE');
  });

  it('8-step compact pipeline instructs LLM on epistemicMeta/acquisitionTier and executes 5-tier gating + conflictRumor routing end-to-end', async () => {
    const capturedPrompts: Array<{ system: string; user: string }> = [];
    const generate = vi.fn<GenerateFn>(async (messages, system) => {
      capturedPrompts.push({
        system: system ?? '',
        user: typeof messages[0]?.content === 'string' ? messages[0].content : '',
      });
      return {
        content: JSON.stringify({
          storyTime: 15,
          title: '茶肆反间',
          synopsis: '沈砚目击真毒，又听闻假流言，周衡无前提猜想被门控拦截。',
          worldPatches: [
            {
              axis: 'cognitive',
              subjectId: 'char_shen',
              path: '/knows/毒药来源',
              op: 'replace',
              value: '太医署秘制',
              summary: '亲眼看到药瓶印记',
              evidenceSceneId: 'scene-15',
              epistemicMeta: {
                acquisitionTier: 'witness',
                noticedCue: '瓷瓶底部刻着太医署暗纹',
              },
            },
            {
              axis: 'cognitive',
              subjectId: 'char_shen',
              path: '/misunderstands/毒药来源',
              op: 'replace',
              value: '北境商贩私带',
              summary: '茶肆细作故意散播假消息',
              evidenceSceneId: 'scene-15',
              epistemicMeta: {
                acquisitionTier: 'rumor_false',
                sourceSubjectId: 'char_spy',
                fabricatedBySource: true,
              },
            },
            {
              axis: 'cognitive',
              subjectId: 'char_zhou',
              path: '/knows/暗室密码',
              op: 'replace',
              value: '三长两短',
              summary: '无前提凭空读心',
              epistemicMeta: {
                acquisitionTier: 'INFERRED',
                basisFactIds: ['从未见过的密账'],
              },
            },
            {
              axis: 'cognitive',
              subjectId: 'char_zhou',
              path: '/knows/太医署内鬼',
              op: 'replace',
              value: '刘主事',
              summary: '未告知的转述源',
              epistemicMeta: {
                acquisitionTier: 'HEARSAY',
                sourceSubjectId: 'char_uninformed',
              },
            },
          ],
          foreshadowDeltas: [],
          timelineEvents: [],
          emotionDelta: null,
          end: true,
        }),
        finishReason: 'stop',
      };
    });

    const published: PublishWorldGenerationRequest[] = [];
    const publishWorldGeneration = vi.fn<WorldGenerationPublisher>(async (req) => {
      published.push(req);
      return { published: true, generation: 2, generationStatus: 'published' };
    });

    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-15' },
      'draft.initial': {
        chapterId: 'ep-15',
        title: '茶肆反间',
        text: '沈砚亲眼看见太医署药瓶暗纹，随后在茶肆听见细作故意散播北境商贩带毒的流言。',
      },
      scene_graph: {
        nodes: [
          {
            id: 'scene-15',
            episodeId: 'ep-15',
            storyTime: 15,
            presentationOrder: { chapter: 15, pos: 0 },
            role: 'conflict',
            assetRefs: ['char_shen', 'char_zhou'],
          },
        ],
        edges: [],
        lines: [],
      },
      asset_cards: [
        { id: 'char_shen', type: 'character', name: '沈砚', abilities: { core: ['毒理'] } },
        { id: 'char_zhou', type: 'character', name: '周衡', abilities: { core: ['账房'] } },
      ],
    });

    const [extractDef, settleDef] = buildCompactPostWriteNodes({
      llmDeps: { generate },
      budgetPolicy: { mode: 'auto-with-budget', maxLlmCallsPerChapter: 1 },
      publishWorldGeneration,
    });

    const extractRes = await extractDef!.node.run({ run, requirement: '' });
    run.artifacts[extractRes.stateKey] = extractRes.artifact;

    // 1. Prompt anti-no-op verification: system + user explicitly specify epistemicMeta & 5 tiers
    expect(capturedPrompts).toHaveLength(1);
    const { system, user } = capturedPrompts[0]!;
    for (const token of [
      'epistemicMeta',
      'acquisitionTier',
      'ACTOR',
      'WITNESS',
      'INFERRED',
      'HEARSAY',
      'RUMOR_FALSE',
      'basisFactIds',
      'sourceSubjectId',
      'fabricatedBySource',
      'noticedCue',
    ]) {
      expect(system).toContain(token);
    }
    expect(user).toContain('epistemicMeta');
    expect(user).toContain('acquisitionTier');

    // 2. Settle executes fixed-point admission gate and drops rejected cognitive patches
    await settleDef!.node.run({ run, requirement: '' });
    const worldEvents = run.artifacts['world_state.events'] as {
      totalPatches: number;
      epistemicGateAudit?: EpistemicGateAudit;
    };
    expect(worldEvents.epistemicGateAudit?.evaluatedCount).toBe(4);
    expect(worldEvents.epistemicGateAudit?.acceptedCount).toBe(2);
    expect(worldEvents.epistemicGateAudit?.rejectedCount).toBe(2);
    expect(worldEvents.epistemicGateAudit?.rejections.map((r) => r.reason)).toEqual([
      'missing_premise',
      'uninformed_source',
    ]);
    expect(worldEvents.totalPatches).toBe(2);
    expect(published).toHaveLength(1);
    const persisted = published[0]!.writes[0]!.patches;
    expect(persisted).toHaveLength(2);
    expect(persisted[0]!.epistemicMeta?.acquisitionTier).toBe('WITNESS');
    expect(persisted[1]!.epistemicMeta?.acquisitionTier).toBe('RUMOR_FALSE');

    // 3. Reducing the gated patches routes conflicting RUMOR_FALSE into conflictRumors without clobbering WITNESS truth
    const asPatches: WorldPatch[] = persisted.map((p, idx) => ({
      ...p,
      id: `p-${idx}`,
      sliceId: 'ep-15:15',
      storyTime: 15,
      source: 'derived',
    }));
    const { state } = applyPatches({}, asPatches);
    const view = projectBeliefStatus(state, 'char_shen');
    const truth = view.facts.find((f) => f.path === '/knows/毒药来源');
    expect(truth?.value).toBe('太医署秘制');
    expect(truth?.acquisitionTier).toBe('WITNESS');
    expect(truth?.conflictRumors).toHaveLength(1);
    expect(truth?.conflictRumors?.[0]?.claimedValue).toBe('北境商贩私带');
    expect(truth?.conflictRumors?.[0]?.sourceSubjectId).toBe('char_spy');
    expect(view.facts.find((f) => f.path === '/misunderstands/毒药来源')).toBeUndefined();
  });
});

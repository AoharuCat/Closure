import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildBootstrapAtlasWorkspace,
  nativeReadContextSchema,
  type AssetCard,
  type ChapterBrief,
  type EpisodeOutline,
  type NativeReadContext,
  type PreWriteValveInput,
  type SceneGraph,
} from '@closure/shared-contracts';
import { evaluatePreWriteReadinessValve } from '@closure/shared-contracts/agent-tools';
import { executeChainToolCall } from '../src/gateway/lanes';
import {
  runWithNativeChapterOperation,
  type NativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import type { ToolContext, ToolDefinition } from '../src/types';

const makeProtagonist = (): AssetCard => ({
  id: 'char-protag',
  type: 'character',
  name: '林昭',
  tier: 'core',
  characterTier: 'S',
  status: 'active',
  tags: [],
  relationships: [],
  sourceRefs: [],
  basics: { occupation: '剑客' },
  appearance: { visualSignature: '青衫裂纹玉扣' },
  personality: { surface: '温和', innerTruth: '警觉' },
  desireAndBottomline: { coreDesire: '查明真相', coreFear: '连累同窗', oocAnchors: ['不滥杀'] },
  voice: { speechStyle: '克制', behaviorStyle: '先看退路' },
  background: { keyPastEvents: ['雨夜幸存'] },
  soulCraft: { readerHook: '外温内冷', humanNoise: '折纸角', arcType: 'positive' },
});
const makeGraph = (assetRefs: string[] = ['char-protag']): SceneGraph => ({
  nodes: [
    {
      id: 'sc-1',
      title: '山门试剑',
      episodeId: 'ep-1',
      storyTime: 1,
      presentationOrder: { chapter: 1, pos: 0 },
      role: 'normal',
      lineTags: ['line-main'],
      assetRefs,
    },
  ],
  edges: [],
  lines: [
    {
      id: 'line-main',
      name: '主线',
      topology_role: 'converging',
      displacement: 'none',
      visibility: { status: 'open' },
    },
  ],
  art_overrides: [],
  version: 1,
  updatedBy: 'agent',
});
const makeEp = (): EpisodeOutline => ({
  id: 'ep-1',
  index: 0,
  title: '第一集',
  purpose: '进入书院',
  core_event: '试剑夺魁',
  character_progressions: [{ characterId: 'char-protag', from: '潜伏', to: '显锋' }],
  emotional_beats: ['畅快'],
  pacing_beats: ['紧凑'],
  foreshadowing: ['玉佩'],
  payoffs: [],
  dependsOn: [],
  phase_ref: 'phase-1',
  status: 'planned',
});
const baseInput = (overrides: Partial<PreWriteValveInput> = {}): PreWriteValveInput => ({
  targetEpisodeId: 'ep-1',
  targetChapterNumber: 1,
  outlineDepth: 'volume',
  creativeBrief: {
    rawRequirement: '剑修查案',
    genre: '武侠',
    tone: '冷峻',
    core_selling_point: '反杀',
  },
  outlineV2: {
    central_conflict: '旧案',
    main_goal: '揭秘',
    phases: [{ id: 'phase-1', title: '一卷', goal: '入局' }],
  },
  episodeOutlines: [makeEp()],
  sceneGraph: makeGraph(),
  assetCards: [makeProtagonist()],
  chapterBrief: { goal: '夺魁', pov: 'char-protag', plotPoints: [{ sceneId: 'sc-1' }] },
  protagonistCardId: 'char-protag',
  writingRulesInitialized: true,
  outlineMirrorStale: false,
  ...overrides,
});
const makeAuthorReadCtx = (): NativeReadContext & { allowAdult: boolean } => {
  const orderedEpisodeIds = ['ep-1', 'ep-2'];
  return {
    ...nativeReadContextSchema.parse({
      version: 1,
      workId: 'work-pr16',
      projectPath: 'C:/tmp/gw-proj',
      sessionId: 'sess-auth',
      originalRequestId: 'req-auth',
      target: { episodeId: 'ep-2', chapterId: 'ch-2', targetOrdinal: 1 },
      presentationOrder: {
        orderedEpisodeIds,
        witnessSha256: createHash('sha256').update(JSON.stringify(orderedEpisodeIds)).digest('hex'),
      },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'ordinal-bound', ceiling: 50 },
      pov: { kind: 'author' },
      provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
      contextSha256: createHash('sha256').update('pr16-ctx').digest('hex'),
    }),
    allowAdult: false,
  };
};

describe('pre-write valve suggestedTools guardrail & PR #16 lane context', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
  });

  it('every suggestedTools ID across representative failures is registered in builtin registry', () => {
    const atlas = buildBootstrapAtlasWorkspace('proj-guard', 'author-1');
    const cases: Array<[string, PreWriteValveInput]> = [
      ['foundation.creative_brief_core', baseInput({ creativeBrief: undefined })],
      ['foundation.protagonist_card', baseInput({ assetCards: [], protagonistCardId: undefined })],
      ['foundation.writing_rules_initialized', baseInput({ writingRulesInitialized: false })],
      [
        'foundation.writing_style_established',
        baseInput({ writingStyleEstablished: false, hasExistingChapters: false }),
      ],
      [
        'plot.outline_core',
        baseInput({ outlineV2: { central_conflict: '', main_goal: '', phases: [] } }),
      ],
      [
        'plot.current_episode_substantive',
        baseInput({
          episodeOutlines: [{ ...makeEp(), core_event: '', summary: '', purpose: '' }],
          sceneGraph: { ...makeGraph(), nodes: [] },
          chapterBrief: { goal: '' } as ChapterBrief,
          outlineMirrorStale: true,
        }),
      ],
      [
        'entity.sa_character_completeness',
        baseInput({
          sceneGraph: makeGraph(['char-protag', 'missing']),
          missingAnchorChecks: [
            {
              characterId: 'char-protag',
              characterTier: 'S',
              missingAnchors: ['desireAndBottomline.coreFear'],
            },
          ],
          atlasEnabled: true,
          atlasWorkspace: atlas,
          episodeLocationIds: ['loc-1'],
        }),
      ],
      ['world.system_panel_ready', baseInput({ usesSystemPanel: true, customSystemTables: [] })],
      [
        'world.system_panel_ready',
        baseInput({
          creativeBrief: {
            rawRequirement: '查案',
            genre: '武侠',
            tone: '冷峻',
            genre_tags: ['金手指'],
          },
        }),
      ],
      [
        'world.prior_chapters_derived_fresh',
        baseInput({
          targetChapterNumber: 3,
          previousChapterProseLanded: false,
          priorDraftedChapters: [
            {
              chapterNumber: 1,
              episodeId: 'ep-0',
              hasProse: true,
              hasFreshSummary: false,
              hasFreshWorldExtraction: false,
            },
          ],
        }),
      ],
      [
        'decisions.pending_workbench_drafts',
        baseInput({
          storyDecisions: [
            {
              id: 'd1',
              summary: 'x',
              reason: 'r',
              alternatives: ['a', 'b'],
              risk: 'k',
              status: 'open',
              source: 'director',
              createdAt: '2026-12-01T00:00:00Z',
              blocking: true,
            },
          ],
          workbenchDrafts: [
            { id: 'dr1', title: '草稿', status: 'candidate', targetEpisodeId: 'ep-1' },
          ],
        }),
      ],
    ];
    const seen = new Set<string>();
    for (const [expectedFailed, input] of cases) {
      const res = evaluatePreWriteReadinessValve(input);
      expect(
        res.failedChecks.some((c) => c.checkId === expectedFailed),
        expectedFailed,
      ).toBe(true);
      for (const check of res.checks)
        for (const id of check.suggestedTools) {
          seen.add(id);
          expect(registry.get(id), `${check.checkId} -> ${id}`).toBeDefined();
        }
    }
    for (const id of [
      'world_table_define',
      'world_table_mutate',
      'write_world_events',
      'workbench_read_draft',
      'workbench_write_draft',
      'skill',
    ])
      expect(seen.has(id), `expected ${id}`).toBe(true);
  });

  it('propagates authoritative readContext for diagnose_impacts & query_world_tables and Fail-Closed resolves ordinary turns', async () => {
    const authCtx = makeAuthorReadCtx();
    const authRef = { sessionId: 'sess-auth', originalRequestId: 'req-auth' };
    const op = {
      projectPath: 'C:/tmp/gw-proj',
      readToolContext: () => ({
        sessionId: 'sess-auth',
        projectPath: 'C:/tmp/gw-proj',
        abort: new AbortController().signal,
        readContext: authCtx,
        nativeTurnReference: authRef,
      }),
      runTool: async () => {
        throw new Error('read-only tool must not invoke runTool');
      },
    } as unknown as NativeChapterOperation;
    for (const toolId of ['diagnose_impacts', 'query_world_tables'] as const) {
      let seen: ToolContext | undefined;
      const tool: ToolDefinition = {
        id: toolId,
        description: toolId,
        parameters: z.object({}).passthrough(),
        execute: async (_p, c) => ((seen = c), { title: toolId, output: 'ok' }),
      };
      await runWithNativeChapterOperation(op, () =>
        executeChainToolCall({
          tool,
          toolId,
          params: {},
          ctx: {
            sessionId: 's',
            projectPath: 'C:/tmp/gw-proj',
            abort: new AbortController().signal,
          },
        }),
      );
      expect(seen?.readContext).toBe(authCtx);
      expect(seen?.nativeTurnReference).toBe(authRef);
    }
    let ordinary: ToolContext | undefined;
    const spy: ToolDefinition = {
      id: 'diagnose_impacts',
      description: 'spy',
      parameters: z.object({}).passthrough(),
      execute: async (_p, c) => ((ordinary = c), { title: 'diagnose_impacts', output: 'ok' }),
    };
    await executeChainToolCall({
      tool: spy,
      toolId: 'diagnose_impacts',
      params: {},
      ctx: {
        sessionId: 's',
        projectPath: 'C:/tmp/gw-proj',
        abort: new AbortController().signal,
        nativeTurnReference: authRef,
        skillExecutor: {
          resolveNativeReadContext: async () => ({
            status: 'qualified' as const,
            context: authCtx,
          }),
        } as ToolContext['skillExecutor'],
      },
    });
    expect(ordinary?.readContext).toBe(authCtx);
    ordinary = undefined;
    await executeChainToolCall({
      tool: spy,
      toolId: 'diagnose_impacts',
      params: {},
      ctx: {
        sessionId: 's',
        projectPath: 'C:/tmp/gw-proj',
        abort: new AbortController().signal,
        nativeTurnReference: authRef,
        skillExecutor: {
          resolveNativeReadContext: async () => ({
            status: 'unavailable' as const,
            reason: 'source-changed' as const,
          }),
        } as unknown as ToolContext['skillExecutor'],
      },
    });
    expect(ordinary?.readContext).toBeUndefined();
  });
});

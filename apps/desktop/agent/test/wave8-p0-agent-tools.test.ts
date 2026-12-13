import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildBootstrapAtlasWorkspace,
  type AtlasStoryChangeDescriptor,
} from '@closure/shared-contracts';
import { applyAtlasCommand, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import {
  BRIDGE_TOOL_FACE,
  BRIDGE_TOOL_FACE_EXCLUSIONS,
  buildBridgeFaceEntries,
} from '../src/agent/bridgeExecutor';
import { atlasEditParamsSchema, atlasEditTool } from '../src/tool/atlas-edit';
import { atlasOperationParamsSchema, atlasOperationTool } from '../src/tool/atlas-operation';
import {
  buildPostAcceptAtlasSyncCandidates,
  getPostAcceptAtlasAutoReflowHandler,
  setPostAcceptAtlasAutoReflowHandler,
  type PostAcceptAtlasAutoReflowHandler,
} from '../src/tool/atlas-sync';
import { registerBuiltinTools } from '../src/tool/builtin';
import {
  GOLDEN_OPENING_COUNCIL_PERSPECTIVES,
  createChainConsultationBudget,
  detectGoldenOpeningConsultation,
  runPreWriteImportanceConsultation,
  type ChainConsultationChildRunArgs,
  type ChainConsultationContext,
} from '../src/tool/chain-consultation-tools';
import { toolInputJsonSchema } from '../src/tool/jsonSchema';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import type { ToolContext } from '../src/types';

const COMPLETE_OUTLINE_WITH_STORY_UNITS = {
  story_type: '东方玄幻长篇',
  writing_style: '冷峻凌厉',
  main_goal: '破除宗门血契并踏入上界',
  central_conflict: '主角以残缺灵根逆袭宗门高层，揭穿飞升大阵收割弟子的骗局',
  major_turning_points: [
    { type: 'core-anchor' as const, label: '外门大比掀翻黑幕' },
    { type: 'fork-point' as const, label: '血祭矿脉真相暴露', description: '主角被迫逃离青云宗' },
  ],
  ending_direction: '击碎飞升收割阵，重建自由修真秩序',
  opening_anchor: {
    premise_snapshot: '矿奴少年捡到半块残破星盘',
    inciting_conflict: '执事强夺灵石并欲灭口',
    protagonist_start_state: '炼气一层外门矿奴',
    opening_hook: '星盘倒映出执事三日后的死兆',
  },
  ending_anchor: {
    finale_snapshot: '星盘重构天梯',
    resolution_method: '以众生愿力反噬收割大阵',
    protagonist_end_state: '破局立道者',
    emotional_aftertaste: '苍凉而畅快',
  },
  phases: [
    {
      id: 'phase-1',
      title: '第一卷·青云外门',
      goal: '活着走出矿脉并在外门站稳脚跟',
      antagonist: '外门黑手执事周奎',
      climax: '当众揭穿血矿账簿并反杀周奎',
      hook: '账簿背后指向内门长老',
      estimated_chapters: 40,
      plot_mode: '扮猪吃虎·悬疑破局',
      map_location_refs: ['loc-mine', 'loc-outer-sect'],
      protagonist_tier_identity: '炼气期外门矿奴',
      map_transition_trigger: '筑基破境且获内门真传试炼令',
      story_units: [
        {
          id: 'unit-1-1',
          phase_ref: 'phase-1',
          title: '黑矿翻盘',
          estimated_episodes: 6,
          plot_mode: '悬疑打脸',
          line_role: '前提线',
          six_steps: {
            incident: '周奎克扣矿奴月俸并嫁祸主角私藏灵矿',
            desire: '三日内洗清罪名并反夺周奎私库令牌',
            obstacle: '矿洞被阵法封锁且守卫皆为周奎心腹',
            solution: '借星盘漏洞反推巡逻盲区并联合被压迫的老矿头',
            climax_twist: '巡查使突检当日反将账簿塞进周奎暗格，伪装心腹当场倒戈',
            harvest_hook: '获筑基灵液与外门执事位，但账簿缺页指向内门长老',
          },
          functional_cast: [
            { characterId: 'char-lin', name: '林渊', functionalRole: '主角' },
            { characterId: 'char-zhou', name: '周奎', functionalRole: '反派人物' },
          ],
        },
      ],
    },
  ],
  story_units: [
    {
      id: 'unit-root-prelude',
      title: '全书序幕单元',
      estimated_episodes: 3,
      six_steps: {
        incident: '星盘初醒',
        desire: '活过今晚',
      },
    },
  ],
};

describe('Wave 8 Stage 0.2 — Agent Tools P0 Stop-Bleeding', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
    setPostAcceptAtlasAutoReflowHandler(undefined);
    registry.__clearForTest();
  });

  describe('P0-01: outline_update full-schema preservation + incremental actions mode', () => {
    it('full-replace preserves phases[].{plot_mode, story_units, map_location_refs, protagonist_tier_identity, map_transition_trigger} and root story_units/anchors without Zod stripping', () => {
      const tool = registry.get('outline_update')!;
      const parsed = tool.parameters.parse({ outline: COMPLETE_OUTLINE_WITH_STORY_UNITS }) as {
        outline: typeof COMPLETE_OUTLINE_WITH_STORY_UNITS;
      };
      expect(parsed.outline.story_units).toHaveLength(1);
      expect(parsed.outline.story_units?.[0]?.id).toBe('unit-root-prelude');
      expect(parsed.outline.opening_anchor?.opening_hook).toBe('星盘倒映出执事三日后的死兆');
      expect(parsed.outline.ending_anchor?.emotional_aftertaste).toBe('苍凉而畅快');

      const phase1 = parsed.outline.phases[0]!;
      expect(phase1.plot_mode).toBe('扮猪吃虎·悬疑破局');
      expect(phase1.map_location_refs).toEqual(['loc-mine', 'loc-outer-sect']);
      expect(phase1.protagonist_tier_identity).toBe('炼气期外门矿奴');
      expect(phase1.map_transition_trigger).toBe('筑基破境且获内门真传试炼令');
      expect(phase1.story_units).toHaveLength(1);
      expect(phase1.story_units?.[0]?.six_steps).toEqual(
        COMPLETE_OUTLINE_WITH_STORY_UNITS.phases[0]!.story_units[0]!.six_steps,
      );
    });

    it('full-replace still rejects missing required core fields, and mutually exclusive refine rejects empty/dual payloads', () => {
      const tool = registry.get('outline_update')!;
      for (const coreKey of [
        'phases',
        'central_conflict',
        'major_turning_points',
        'ending_direction',
      ] as const) {
        const { [coreKey]: _omit, ...rest } = COMPLETE_OUTLINE_WITH_STORY_UNITS;
        expect(tool.parameters.safeParse({ outline: rest }).success, `omitting ${coreKey}`).toBe(
          false,
        );
      }
      expect(tool.parameters.safeParse({}).success).toBe(false);
      expect(tool.parameters.safeParse({ actions: [] }).success).toBe(false);
      expect(
        tool.parameters.safeParse({
          outline: COMPLETE_OUTLINE_WITH_STORY_UNITS,
          actions: [{ op: 'update_phase', phaseId: 'phase-1', patch: { title: '新卷名' } }],
        }).success,
      ).toBe(false);
    });

    it('incremental actions mode validates OutlineV2Action[] and runs quality gates on projected outline without false warnings', async () => {
      const tool = registry.get('outline_update')!;
      const actionsPayload = {
        actions: [
          {
            op: 'add_story_unit' as const,
            phaseId: 'phase-1',
            unit: {
              id: 'unit-1-2',
              title: '灵脉暗潮',
              estimated_episodes: 5,
              six_steps: {
                incident: '矿脉灵气异常倒流',
                desire: '抢先查明地底阵眼',
              },
            },
          },
          {
            op: 'update_phase' as const,
            phaseId: 'phase-1',
            patch: { protagonist_tier_identity: '炼气巅峰核心外门弟子' },
          },
        ],
      };
      expect(tool.parameters.safeParse(actionsPayload).success).toBe(true);

      const projectedOutline = {
        ...COMPLETE_OUTLINE_WITH_STORY_UNITS,
        phases: [
          {
            ...COMPLETE_OUTLINE_WITH_STORY_UNITS.phases[0]!,
            protagonist_tier_identity: '炼气巅峰核心外门弟子',
            story_units: [
              ...COMPLETE_OUTLINE_WITH_STORY_UNITS.phases[0]!.story_units,
              actionsPayload.actions[0]!.unit,
            ],
          },
        ],
      };

      const remoteSpy = vi.fn(async (toolId: string) => {
        if (toolId === 'outline_update') {
          return {
            title: 'outline_update',
            output: '大纲增量更新已备好（共 2 项操作）。',
            metadata: {
              type: 'field_patch',
              field: 'outline',
              action: 'set',
              data: projectedOutline,
            },
          };
        }
        return { title: 'outline_read', output: JSON.stringify(COMPLETE_OUTLINE_WITH_STORY_UNITS) };
      });
      setExecuteToolFn(remoteSpy);

      const ctx: ToolContext = {
        sessionId: 'sess-p01',
        projectPath: 'C:/tmp/p01',
        abort: new AbortController().signal,
      };
      const result = await tool.execute(actionsPayload, ctx);
      expect(remoteSpy).toHaveBeenCalledTimes(1);
      expect(remoteSpy.mock.calls[0]?.[0]).toBe('outline_update');
      expect(remoteSpy.mock.calls[0]?.[1]).toEqual(actionsPayload);
      expect(result.output).not.toContain('大纲质量提示');
      expect('qualityGateIssues' in (result.metadata ?? {})).toBe(false);
    });
  });

  describe('P0-02: creative_brief_update core selling-point & V3 reserved fields', () => {
    it('passes through core_selling_point, reader_desire_substitute, primary_plot_modes, structure_strictness, and plot_ruler_profile without stripping', () => {
      const tool = registry.get('creative_brief_update')!;
      const payload = {
        updates: {
          core_selling_point: '废柴矿奴手握倒映死兆的残破星盘，每逢绝境反向做局收割反派',
          reader_desire_substitute: '以弱胜强、智谋反杀的极致掌控感',
          primary_plot_modes: ['悬疑破局', '扮猪吃虎', '升级换图'],
          structure_strictness: 'balanced_organic',
          plot_ruler_profile: {
            source: 'genre_preset',
            unitEpisodeSpan: { min: 3, max: 8 },
            highlightIntervalTarget: 2.5,
          },
        },
      };
      const parsed = tool.parameters.parse(payload) as { updates: Record<string, unknown> };
      expect(parsed.updates).toEqual(payload.updates);

      expect(
        tool.parameters.safeParse({ updates: { structure_strictness: 'ultra_rigid' } }).success,
      ).toBe(false);
      expect(tool.parameters.safeParse({ updates: { primary_plot_modes: [''] } }).success).toBe(
        false,
      );

      // Human-readable description discipline (no implementation jargon)
      for (const word of ['patch', 'envelope', '落盘', 'PatchReview', 'Story 8', 'source:']) {
        expect(tool.description).not.toContain(word);
      }
      expect(tool.description).toContain('core_selling_point');
      expect(tool.description).toContain('reader_desire_substitute');
      expect(tool.description).toContain('primary_plot_modes');
      expect(tool.description.toLowerCase()).toContain('author approval by default');
    });
  });

  describe('P0-09: chain-consultation-tools golden-opening-first-3 specialized routing', () => {
    it('detectGoldenOpeningConsultation matches golden-opening-first-3 reasons and episodeIndex 0..2', () => {
      expect(
        detectGoldenOpeningConsultation({ reasons: ['golden-opening-first-3(index=0)'] }),
      ).toEqual({
        isGoldenOpening: true,
        episodeIndex: 0,
      });
      expect(
        detectGoldenOpeningConsultation({ reasons: ['golden-opening-first-3(index=2)'] }),
      ).toEqual({
        isGoldenOpening: true,
        episodeIndex: 2,
      });
      expect(
        detectGoldenOpeningConsultation({ reasons: ['turning-point(sc-10:core-anchor)'] }, 3),
      ).toEqual({
        isGoldenOpening: false,
      });
    });

    it('Chapter 1 (golden-opening-first-3) uses focus="canon" and GOLDEN_OPENING_COUNCIL_PERSPECTIVES instead of continuity', async () => {
      const childCalls: ChainConsultationChildRunArgs[] = [];
      const ctx: ChainConsultationContext = {
        projectPath: 'C:/tmp/p09',
        leaderSessionId: 'sess-p09',
        episodeId: 'ep-1',
        abort: new AbortController().signal,
        consultDepth: 0,
        budget: createChainConsultationBudget(),
        runChildAgent: async (args) => {
          childCalls.push(args);
          if (args.operationRole === 'chain-researcher') {
            return { content: '核查备忘：核心卖点清晰，当前具名人物 4 人未超 5 人预算。' };
          }
          return {
            content: '方向：前 600 字直接抛死兆危机\n理由：避免百科铺垫\n展开：开篇即落矿洞现场。',
          };
        },
      };

      const resolution = await runPreWriteImportanceConsultation({
        assessment: {
          level: 'high',
          score: 3,
          reasons: ['golden-opening-first-3(index=0)'],
          mode: 'auto',
          autoTriggered: true,
        },
        episodeId: 'ep-1',
        chapterTitle: '第一章 星盘死兆',
        goal: '开篇 1000 字亮出残破星盘卖点与执事灭口危机',
        coreSellingPoint: '星盘倒映死兆，矿奴反做局',
        namedCharacterAuditSummary: '前 3 章具名角色 4/5 人（林渊、周奎、老石、苏青）',
        ctx,
      });

      expect(resolution).toBeTruthy();
      expect(resolution).toContain('【高难章战前导演执行决议】');
      expect(resolution).toContain('黄金前三章开篇专项会诊');
      expect(resolution).toContain('### 黄金开篇专项查证备忘');
      expect(resolution).toContain('### 黄金开篇专项议会决议');

      const researchCall = childCalls.find((c) => c.operationRole === 'chain-researcher');
      expect(researchCall).toBeDefined();
      expect(researchCall!.vars.brief).toContain('黄金前三章开篇专项查证');
      expect(researchCall!.vars.brief).toContain('尚无前文历史可查');
      expect(researchCall!.vars.brief).not.toContain('焦点：continuity');
      expect(researchCall!.vars.brief).not.toContain('请核查本章涉及的既有前文因果');

      const councilCalls = childCalls.filter((c) => c.operationRole === 'chain-council-member');
      expect(councilCalls).toHaveLength(3);
      const perspectives = councilCalls.map((c) => c.vars.perspective);
      expect(perspectives).toEqual(GOLDEN_OPENING_COUNCIL_PERSPECTIVES.map((p) => p.perspective));
      expect(councilCalls[0]!.vars.instruction).toContain('开篇前 1000 字抓力');
      expect(councilCalls[0]!.vars.instruction).toContain('防设定百科开场');
      expect(councilCalls[0]!.vars.instruction).toContain('具名人物预算控制');
    });

    it('Chapter 4+ preserves normal continuity research and default 3 council seats', async () => {
      const childCalls: ChainConsultationChildRunArgs[] = [];
      const ctx: ChainConsultationContext = {
        projectPath: 'C:/tmp/p09-ch4',
        leaderSessionId: 'sess-p09-ch4',
        episodeId: 'ep-4',
        abort: new AbortController().signal,
        consultDepth: 0,
        budget: createChainConsultationBudget(),
        runChildAgent: async (args) => {
          childCalls.push(args);
          return { content: '方向：回收第 1 章账簿伏笔\n理由：因果闭环\n展开：核对证词。' };
        },
      };

      const resolution = await runPreWriteImportanceConsultation({
        assessment: {
          level: 'high',
          score: 3,
          reasons: ['turning-point(sc-40:core-anchor)'],
          mode: 'auto',
          autoTriggered: true,
        },
        episodeId: 'ep-4',
        chapterTitle: '第四章 账簿铁证',
        episodeIndex: 3,
        goal: '当众揭穿周奎私库账簿',
        ctx,
      });

      expect(resolution).toBeTruthy();
      expect(resolution).toContain('### 战前深度事实核查备忘');
      expect(resolution).toContain('### 战前多视角议会决议');
      expect(resolution).not.toContain('黄金前三章开篇专项会诊');

      const researchCall = childCalls.find((c) => c.operationRole === 'chain-researcher');
      expect(researchCall!.vars.brief).toContain('请核查本章涉及的既有前文因果');

      const councilCalls = childCalls.filter((c) => c.operationRole === 'chain-council-member');
      expect(councilCalls.map((c) => c.vars.perspective)).toEqual([
        '戏剧张力与节奏掌控',
        '人物心理与潜台词',
        '逻辑自洽与时间线线索',
      ]);
    });
  });

  describe('Atlas P0 tool surface: bootstrap_workspace, story_change, canonical bindings, and bridge parity', () => {
    it('atlas_operation exposes bootstrap_workspace alongside generate/rebuild/adopt/undo/redo', () => {
      expect(
        atlasOperationParamsSchema.safeParse({
          kind: 'bootstrap_workspace',
          baseRevision: 0,
          title: '北境疆域图',
          domainId: 'dom_north',
        }).success,
      ).toBe(true);
      expect(atlasOperationParamsSchema.safeParse({ kind: 'bootstrap_workspace' }).success).toBe(
        true,
      );
      expect(
        atlasOperationParamsSchema.safeParse({ kind: 'bootstrap_workspace', baseRevision: 1 })
          .success,
      ).toBe(false);
      expect(
        atlasOperationParamsSchema.safeParse({
          kind: 'undo',
          baseRevision: 2,
          targetOperationId: 'op-1',
        }).success,
      ).toBe(true);
      expect(atlasOperationTool.description).toContain('bootstrap_workspace');
    });

    it('atlas_edit exposes story_change (descriptors & storyPatches) while keeping design_revision intact', () => {
      expect(
        atlasEditParamsSchema.safeParse({
          intent: 'design_revision',
          baseRevision: 1,
          preconditions: [{ collection: 'objects', id: 'obj_1', version: null }],
          deltas: [{ op: 'put', collection: 'objects', id: 'obj_1', value: { title: '北门' } }],
        }).success,
      ).toBe(true);

      const descriptor: AtlasStoryChangeDescriptor = {
        kind: 'destroy_or_seal',
        targetCollection: 'objects',
        targetId: 'obj_bridge_01',
        expectedVersion: 0,
        mode: 'destroy',
        reason: '索桥在激战中炸毁坍塌',
      };
      expect(
        atlasEditParamsSchema.safeParse({
          intent: 'story_change',
          baseRevision: 2,
          descriptors: [descriptor],
          eventRef: { authority: 'closure:chapter-event', id: 'ep-2:evt-1' },
          qualificationRef: { authority: 'closure:read-context', id: 'ctx-sha' },
        }).success,
      ).toBe(true);

      expect(
        atlasEditParamsSchema.safeParse({
          intent: 'story_change',
          baseRevision: 2,
          storyPatches: [
            {
              collection: 'objects',
              id: 'obj_bridge_01',
              version: 0,
              fields: {},
              properties: { storyState: { before: 'intact', after: 'destroyed' } },
            },
          ],
          eventRef: { authority: 'closure:chapter-event', id: 'ep-2:evt-1' },
          qualificationRef: { authority: 'closure:read-context', id: 'ctx-sha' },
        }).success,
      ).toBe(true);

      // Missing both descriptors and storyPatches -> rejected
      expect(
        atlasEditParamsSchema.safeParse({
          intent: 'story_change',
          baseRevision: 2,
          eventRef: { authority: 'closure:chapter-event', id: 'ep-2:evt-1' },
          qualificationRef: { authority: 'closure:read-context', id: 'ctx-sha' },
        }).success,
      ).toBe(false);

      // Missing eventRef / qualificationRef -> rejected
      expect(
        atlasEditParamsSchema.safeParse({
          intent: 'story_change',
          baseRevision: 2,
          descriptors: [descriptor],
        }).success,
      ).toBe(false);

      expect(atlasEditTool.description).toContain('story_change');
    });

    it('atlas-sync resolves location objects bound only via canonical closure:atlas-target location:<id> bindings', async () => {
      const bootWs = buildBootstrapAtlasWorkspace('proj-bind', 'author-1', '测试图');
      const domainId = Object.keys(bootWs.domains)[0]!;
      const frameId = Object.keys(bootWs.frames)[0]!;
      const seeded = applyAtlasCommand(bootWs, {
        operationId: 'op-seed-binding-only',
        projectId: 'proj-bind',
        baseRevision: bootWs.revision,
        actor: { id: 'author-1', kind: 'author' },
        intent: 'design_revision',
        preconditions: [
          { collection: 'objects', id: 'obj_gate', version: null },
          { collection: 'bindings', id: 'bind_gate', version: null },
        ],
        deltas: [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj_gate',
            value: {
              objectId: 'obj_gate',
              version: 0,
              domainId,
              frameId,
              kind: 'door',
              title: '北关石门',
              sourceRefs: [],
              adoption: 'adopted',
              authored: true,
              properties: { storyState: 'open' },
            },
          },
          {
            op: 'put',
            collection: 'bindings',
            id: 'bind_gate',
            value: {
              bindingId: 'bind_gate',
              version: 0,
              objectId: 'obj_gate',
              targetKind: 'location',
              target: {
                authority: 'closure:atlas-target',
                id: 'location:loc-north-gate',
                payload: { kind: 'location', id: 'loc-north-gate' },
              },
              relationKind: 'represents',
            },
          },
        ],
      });
      const ws: AtlasWorkspace = seeded.workspace;

      const candidates = buildPostAcceptAtlasSyncCandidates({
        workspace: ws,
        episodeId: 'ep-3',
        artifacts: {
          'world_events.physical': {
            patches: [
              {
                subjectId: 'loc-north-gate',
                path: '/sealed',
                value: true,
                summary: '北关石门被阵法彻底封印',
              },
            ],
          },
        },
      });

      expect(candidates).toHaveLength(1);
      expect(candidates[0]?.locationObjectId).toBe('obj_gate');
      expect(candidates[0]?.suggestedIntent).toBe('story_change');
      expect(candidates[0]?.storyChangeDescriptor).toMatchObject({
        kind: 'destroy_or_seal',
        targetCollection: 'objects',
        targetId: 'obj_gate',
        mode: 'seal',
      });

      // Module-level auto-reflow bridge registration, review callback passthrough & reset
      expect(getPostAcceptAtlasAutoReflowHandler()).toBeUndefined();
      const reviewFn = vi.fn(async () => ({
        status: 'unknown',
        reason: 'model-uncertain',
        diagnostic: 'probe',
      }));
      let observedReview: unknown;
      const fakeHandler: PostAcceptAtlasAutoReflowHandler = async (input) => {
        observedReview = input.review;
        return {
          appliedCount: input.candidates.length,
          conflictCount: 0,
          skippedCount: 0,
          conflicts: [],
          results: input.candidates.map(() => ({
            status: 'applied',
            applied: true,
            revision: input.workspaceRevision + 1,
          })),
        };
      };
      setPostAcceptAtlasAutoReflowHandler(fakeHandler);
      expect(getPostAcceptAtlasAutoReflowHandler()).toBe(fakeHandler);
      await getPostAcceptAtlasAutoReflowHandler()!({
        projectPath: 'C:/tmp/p0-bind',
        workspaceRevision: ws.revision,
        candidates,
        review: reviewFn,
      });
      expect(observedReview).toBe(reviewFn);
      setPostAcceptAtlasAutoReflowHandler(undefined);
      expect(getPostAcceptAtlasAutoReflowHandler()).toBeUndefined();
    });

    it('BRIDGE_TOOL_FACE_PARITY remains 100% intact with zero exclusions and valid Draft-7 JSON Schemas for all updated tools', () => {
      expect([...BRIDGE_TOOL_FACE_EXCLUSIONS]).toEqual([]);
      const publicIds = new Set(registry.all().map((t) => t.id));
      expect([...publicIds].sort()).toEqual([...BRIDGE_TOOL_FACE].sort());
      for (const name of [
        'outline_update',
        'creative_brief_update',
        'atlas_operation',
        'atlas_edit',
        'atlas_sync_propose',
        'atlas_sync_review',
        'atlas_sync_apply',
      ]) {
        expect(publicIds.has(name), `${name} must be registered in public registry`).toBe(true);
        expect(BRIDGE_TOOL_FACE, `${name} must be in bridge face`).toContain(name);
      }

      const entries = buildBridgeFaceEntries(registry.all(), {
        sessionMode: 'execution',
        activeSkill: { kind: 'methodology' },
        creationMode: true,
      });
      for (const name of [
        'outline_update',
        'creative_brief_update',
        'atlas_operation',
        'atlas_edit',
        'atlas_sync_propose',
        'atlas_sync_review',
        'atlas_sync_apply',
      ]) {
        const entry = entries.find((e) => e.name === name);
        expect(entry, `${name} must be in bridge face`).toBeDefined();
        expect((entry!.inputSchema as { type?: unknown }).type, `${name} top-level type`).toBe(
          'object',
        );
        // Direct toolInputJsonSchema conversion must not throw
        expect(() => toolInputJsonSchema(registry.get(name)!.parameters)).not.toThrow();
      }
    });
  });
});

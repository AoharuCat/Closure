import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import type { EpisodeOutline } from '@closure/shared-contracts';
import {
  DrawVariantsError,
  DrawVariantsScheduler,
  MAX_DRAW_VARIANTS,
  OPENING_ARENA_DEFAULT_DIRECTIONS,
  SCENARIO_PIVOT_DEFAULT_DIRECTIONS,
  buildPlotStructureV3PrecheckContext,
  drawVariantsTool,
  getDefaultDrawVariantsScheduler,
  setDrawVariantGeneratorForTest,
  type DrawVariantProgressEvent,
  type ProseJudgeLlmRunner,
  type SessionState,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  compileChapterTypedWave7Guidance,
  resolveOpeningGenreCrisisBranch,
} from '../../../agent/src/context/preWriteCraftInjection';
import { validateOutlineQualityGates } from '../../../agent/src/tool/outline-quality-gates';
import { formatSignalDigest, startBatchTool } from '../../../agent/src/tool/batch-tools';
import { closeProjectSqliteDatabase } from '../main/db/projectDatabase';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { registerCocreationKernelIpc } from '../main/ipc/cocreationKernelIpc';
import {
  createCocreationKernelService,
  getSharedCocreationKernelService,
  type SelectDrawVariantKernelResult,
} from '../main/runtime/cocreationKernelService';
import { loadGroundedDrawContextForProject } from '../main/runtime/cocreationKernelRuntimeHelpers';
import { drawVariantsHandler } from '../main/ipc/toolHandlers/cocreationToolHandlers';
import { installStyleRevisionPairsChainArtifactInjector } from '../main/runtime/cocreationRuntimeHooks';
import {
  closeAllHindsightDbs,
  recallHindsightMemories,
  recordSelfRevisionLesson,
  resolveProjectHindsightDbPath,
  retainHindsightMemory,
} from '../main/runtime/hindsight';
import { createSession, deleteSession } from '../../../agent/src/agent/session';

const mockSessions = new Map<string, Partial<SessionState>>();

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    getAgentSession: (sessionId: string) =>
      mockSessions.get(sessionId) ?? actual.getAgentSession(sessionId),
  };
});

type IpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown;

function createFakeIpc() {
  const handlers = new Map<string, IpcHandler>();
  return {
    ipc: {
      handle: (channel: string, listener: IpcHandler) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
    invoke: async <T = unknown>(
      channel: string,
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler: ${channel}`);
      return (await fn(event, ...args)) as T;
    },
  };
}

function makeMainFrameEvent(senderId = 202): IpcMainInvokeEvent {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function writeBookProfile(
  projectDir: string,
  profile: 'public_serialized' | 'adult_native_r18' | 'dual_track_hybrid',
): void {
  mkdirSync(path.join(projectDir, '.closure'), { recursive: true });
  writeFileSync(
    path.join(projectDir, '.closure', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
}

function writeMinimalProjectYaml(projectDir: string, extra: Record<string, unknown> = {}): void {
  const doc = {
    meta: {
      id: path.basename(projectDir),
      name: '雾港疑云',
      type: 'novel',
      version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    storyboard: { shots: [] },
    creative_brief: {
      rawRequirement: '雾港旧钟表匠之子追查港口失踪案',
      genre: '悬疑',
      core_selling_point: '借旧钟表残片窥见死者最后三秒记忆',
      tone: '冷峻克制',
      creative_philosophy: {
        archetypes: ['target_climax', 'character_study'],
        controllingIdea: '真相总要付出代价',
        emotionalRedline: '绝不降智强行煽情',
        openingMode: 'newbie_contract',
      },
    },
    outline: {
      central_conflict: '旧钟表匠之子追查港口失踪案与权贵黑账',
      ending_direction: '以公开账本代价换取港口新生',
      major_turning_points: [{ type: 'core-anchor', label: '码头账本焚毁' }],
      phases: [
        { id: 'p1', title: '第一卷·雾港夜钟', goal: '拿到首枚怀表齿轮', estimated_chapters: 30 },
      ],
    },
    episode_outlines: [
      {
        id: 'ep1',
        index: 0,
        title: '雨夜停摆的怀表',
        phase_ref: 'p1',
        purpose: '抛出停摆怀表异常并立主角手艺',
        summary: '顾沉在码头当铺收到带血怀表',
        core_event: '拆开怀表发现失踪兄长编号',
        hook: '表盖内侧滴落未干黑漆',
        dramaticBudget: 'heavy_dramatize',
        sceneRefs: ['sc1'],
        character_progressions: [],
        emotional_beats: ['警觉→震动'],
        pacing_beats: ['静场切入→突转'],
        foreshadowing: ['编号七零九'],
        payoffs: [],
      },
    ],
    scene_graph: {
      lines: [{ id: 'main', name: '主线', kind: 'converging' }],
      nodes: [
        {
          id: 'sc1',
          title: '当铺验表',
          summary: '雨夜当铺拆检带血怀表',
          episodeId: 'ep1',
          role: 'core-anchor',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          lineTags: ['main'],
          assetRefs: ['char_gu'],
          location_refs: [],
          craftBlueprint: {
            weight: 'heavy_dramatize',
            goal: '验明怀表来历',
            obstacle: '来客隐瞒真实身份并急于脱手',
            polarity: { entry: '例行估价', turnPoint: '撬开内盖见兄长暗码', exit: '卷入死局追踪' },
          },
        },
      ],
      edges: [],
    },
    asset_cards: [
      { id: 'char_gu', type: 'character', name: '顾沉', basics: { role: '主角' } },
      {
        id: 'char_secret_adult',
        type: 'character',
        name: 'ADULT_SECRET_ROLE',
        rating_scope: 'adult_only',
        basics: { role: '限制角色' },
      },
    ],
    novel: { chapters: [], story_decisions: [] },
    ...extra,
  };
  writeFileSync(path.join(projectDir, 'project.yaml'), yaml.stringify(doc), 'utf8');
}

describe('Wave 19B-2 Lane 1: Opening Arena, StyleLearning->Hindsight, Opening/Map Gates & Batch Freshness', () => {
  const tempDirs: string[] = [];
  const disposers: Array<() => void> = [];
  const sessionIds: string[] = [];

  function createTempProject(prefix = 'closure-w19b-l1-'): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    allowPath(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeBookProfile(dir, 'public_serialized');
    return dir;
  }

  afterEach(() => {
    mockSessions.clear();
    while (disposers.length > 0) disposers.pop()?.();
    while (sessionIds.length > 0) {
      const sid = sessionIds.pop()!;
      try {
        deleteSession(sid);
      } catch {
        /* ignore */
      }
    }
    try {
      closeAllHindsightDbs();
    } catch {
      /* ignore */
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      revokePath(dir);
      try {
        closeProjectSqliteDatabase(dir);
      } catch {
        /* ignore */
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  it('Opening Arena: defaults to 5 orthogonal strategies, supports 2..10, bounded concurrency=3, AbortSignal, progress & Scenario Pivot constraints', async () => {
    expect(MAX_DRAW_VARIANTS).toBe(10);
    expect(OPENING_ARENA_DEFAULT_DIRECTIONS).toHaveLength(5);
    expect(SCENARIO_PIVOT_DEFAULT_DIRECTIONS).toHaveLength(3);

    const scheduler = new DrawVariantsScheduler();
    const projectPath = createTempProject('w19b-arena-');

    // Range guard: 1 and 11 rejected
    await expect(
      scheduler.draw({
        projectPath,
        mode: 'opening',
        variantCount: 1,
        basePrompt: '写开篇',
        generator: async () => 'x',
      }),
    ).rejects.toMatchObject({ code: 'invalid-variant-count' });
    await expect(
      scheduler.draw({
        projectPath,
        mode: 'opening',
        variantCount: 11,
        basePrompt: '写开篇',
        generator: async () => 'x',
      }),
    ).rejects.toMatchObject({ code: 'invalid-variant-count' });

    // Default 5 strategies + bounded concurrency <= 3 + progress events + antiClicheBlacklist + L1 Bradley-Terry ranking
    let active = 0;
    let peak = 0;
    const progressEvents: DrawVariantProgressEvent[] = [];
    const seenBlacklists: Array<readonly string[] | undefined> = [];
    const openingSession = await scheduler.draw({
      projectPath,
      mode: 'opening',
      basePrompt: '雨夜当铺拆检怀表',
      maxConcurrency: 3,
      onVariantProgress: (ev) => progressEvents.push(ev),
      generator: async ({ direction, index, antiClicheBlacklist }) => {
        active += 1;
        peak = Math.max(peak, active);
        seenBlacklists.push(antiClicheBlacklist);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        if (index === 0) {
          return '门铃响了第三声，顾沉才抬眼。台灯下那枚青铜怀表还在渗油，表壳内侧刻着七零九。「这表谁让你送来的？」他把镊子停在齿轮上方，窗外雨声骤紧。';
        }
        return `【${direction.label}】空气仿佛凝固，嘴角微微上扬，瞳孔骤缩，深吸一口气，仿佛有一股无形的力量。`;
      },
    });

    expect(openingSession.variants).toHaveLength(5);
    expect(peak).toBeLessThanOrEqual(3);
    expect(seenBlacklists.every((b) => Array.isArray(b) && b.length >= 6)).toBe(true);
    expect(progressEvents.filter((e) => e.status === 'started')).toHaveLength(5);
    expect(progressEvents.filter((e) => e.status === 'ok')).toHaveLength(5);
    expect(openingSession.arenaRanking?.method).toBe('l1_deterministic_bradley_terry');
    // Variant 0 (clean concrete prose without clichés) MUST beat cliché-ridden variants in blind BT ranking!
    expect(openingSession.variants[0]?.blindRank).toBe(1);
    expect(openingSession.variants[0]?.signingScore ?? 0).toBeGreaterThan(
      openingSession.variants[1]?.signingScore ?? 100,
    );

    // 7 variants bounded concurrency <= 3
    peak = 0;
    const sevenSession = await scheduler.draw({
      projectPath,
      mode: 'opening',
      variantCount: 7,
      basePrompt: '测试7方案',
      maxConcurrency: 3,
      generator: async ({ index }) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
        return `方案 ${index + 1}：雨夜铁桥下，汽笛短促鸣响。「走。」`;
      },
    });
    expect(sevenSession.variants).toHaveLength(7);
    expect(peak).toBeLessThanOrEqual(3);

    // Scenario/Staging Pivot mode (同题三景 + director constraints)
    const capturedPrompts: string[] = [];
    const pivotSession = await scheduler.draw({
      projectPath,
      mode: 'scenario_pivot',
      directorConstraints: ['lower_volume_undercurrent', 'zero_psych_pure_action', 'moving_stage'],
      basePrompt: '两人在渡轮甲板暗中交接密信',
      generator: async ({ direction }) => {
        capturedPrompts.push(direction.stylePrompt);
        return `渡轮鸣笛，栏杆滴水。他把信封压在茶杯底下，顺手扶正帽檐。`;
      },
    });
    expect(pivotSession.variants).toHaveLength(3);
    expect(pivotSession.variants.map((v) => v.variantId)).toEqual([
      'paradigm_a_cadence_freeze',
      'paradigm_b_spatial_symbolism',
      'paradigm_c_causal_montage',
    ]);
    expect(
      capturedPrompts.every(
        (p) => p.includes('降音量暗流') && p.includes('零心理纯动作') && p.includes('移动舞台'),
      ),
    ).toBe(true);

    // Real AbortSignal cancels queued variants
    const ac = new AbortController();
    let startedCount = 0;
    await expect(
      scheduler.draw({
        projectPath,
        mode: 'opening',
        variantCount: 6,
        maxConcurrency: 2,
        basePrompt: '测试中止',
        abort: ac.signal,
        generator: async ({ abort }) => {
          startedCount += 1;
          ac.abort(new DOMException('User cancelled', 'AbortError'));
          abort.throwIfAborted();
          return 'never';
        },
      }),
    ).rejects.toThrow();
    expect(startedCount).toBeLessThanOrEqual(2);
  });

  it('Path D Grounded Context (<=1500 tokens + dual-track), LLM Bradley-Terry judge, Adopt (auto-create Ch1 + bindings), Hybrid Synthesize, and Critique->Hindsight->Regenerate', async () => {
    const projectPath = createTempProject('w19b-pathd-');
    const globalDbPath = path.join(projectPath, '.tmp-global-hs.sqlite');
    writeMinimalProjectYaml(projectPath);

    // Seed Hindsight opinions (1 general, 1 adult_only) to verify dual-track grounding
    retainHindsightMemory(
      projectPath,
      {
        source: 'author_explicit',
        domain: 'prose_style',
        scope: 'project',
        ratingScope: 'general',
        content: '开篇禁止堆砌形容词，必须用具体器物动作起笔',
        asDirective: true,
      },
      { globalDbPath },
    );
    retainHindsightMemory(
      projectPath,
      {
        source: 'author_explicit',
        domain: 'prose_style',
        scope: 'project',
        ratingScope: 'adult_only',
        content: 'ADULT_ONLY_FORBIDDEN_MARKER 成人专属描写要求',
        asDirective: true,
      },
      { globalDbPath },
    );

    const capturedGrounded: string[] = [];
    const judgeRunner: ProseJudgeLlmRunner = async () =>
      JSON.stringify({
        winner: 'A',
        confidence: 0.9,
        purpleProseTrapTriggered: false,
        rationale: 'A 具象动作更稳',
      });

    const fakeIpc = createFakeIpc();
    const service = createCocreationKernelService({
      hindsightGlobalDbPath: globalDbPath,
      drawJudgeRunner: judgeRunner,
      assertWritablePath: () => {},
      drawGenerator: async ({ direction, groundedContext, basePrompt }) => {
        if (groundedContext) capturedGrounded.push(groundedContext);
        if (direction.id === 'hybrid_synthesize') {
          return `# 雨夜停摆的怀表\n\n融合终稿：门铃响过三声，顾沉压住表盖，雨点在铁棚上炸开。「七零九号，谁给你的？」`;
        }
        return `# 雨夜停摆的怀表\n\n【${direction.label}】台灯映着停摆怀表，${basePrompt.slice(0, 32)}。顾沉收拢指节，冷声发问。`;
      },
    });
    disposers.push(
      registerCocreationKernelIpc({
        service,
        ipc: fakeIpc.ipc,
        resolveAuthoritativeSessionMode: () => 'execution',
      }),
    );

    const ev = makeMainFrameEvent();
    const session = await fakeIpc.invoke<any>('cocreation:draw-variants-run', ev, {
      projectPath,
      mode: 'opening',
      basePrompt: '开篇第一场：当铺雨夜验表',
    });

    expect(session.variants).toHaveLength(5);
    expect(session.groundedContextTokens).toBeGreaterThan(0);
    expect(session.groundedContextTokens).toBeLessThanOrEqual(1500);
    expect(session.arenaRanking?.method).toBe('llm_bradley_terry');
    expect(capturedGrounded[0]).toContain('全书编剧宪章');
    expect(capturedGrounded[0]).toContain('开篇禁止堆砌形容词');
    expect(capturedGrounded[0]).toContain('导演场次执行单');
    expect(capturedGrounded[0]).not.toContain('ADULT_ONLY_FORBIDDEN_MARKER');
    expect(capturedGrounded[0]).not.toContain('ADULT_SECRET_ROLE');

    // Action 3: critique_and_regenerate -> retains Hindsight opinion & returns receipt pill + fresh regenerated batch!
    const regen = await fakeIpc.invoke<SelectDrawVariantKernelResult>(
      'cocreation:draw-variants-select',
      ev,
      {
        projectPath,
        drawSessionId: session.drawSessionId,
        action: 'critique_and_regenerate',
        critique: '第一句节奏再短促些，立刻给怀表渗黑漆的特写',
        positiveReplacement: '十宇内短句直击渗漆怀表',
      },
    );
    expect(regen.ok).toBe(true);
    expect(regen.opinionReceipt?.source).toBe('opening_arena_feedback');
    expect(regen.opinionReceipt?.domain).toBe('opening_hook');
    expect(regen.regeneratedSession?.variants).toHaveLength(5);
    expect(capturedGrounded[capturedGrounded.length - 1]).toContain('第一句节奏再短促些');

    // Action 1: adopt on Opening Arena auto-creates Ch1 in project.yaml with episodeRefs & sceneSpanBindings!
    const adopted = await fakeIpc.invoke<SelectDrawVariantKernelResult>(
      'cocreation:draw-variants-select',
      ev,
      {
        projectPath,
        drawSessionId: regen.regeneratedSession!.drawSessionId,
        action: 'adopt',
        winnerVariantId: regen.regeneratedSession!.variants[0]!.variantId,
      },
    );
    expect(adopted.ok).toBe(true);
    expect(adopted.writtenRelativePath).toBe('chapters/ch01.md');
    expect(adopted.chapterAutoCreated).toBe(true);
    expect(adopted.episodeRefs).toEqual(['ep1']);
    expect(adopted.sceneSpanBindingsCount).toBe(1);
    const updatedYaml = yaml.parse(
      readFileSync(path.join(projectPath, 'project.yaml'), 'utf8'),
    ) as any;
    expect(updatedYaml.novel.chapters).toHaveLength(1);
    expect(updatedYaml.novel.chapters[0].episodeRefs).toEqual(['ep1']);
    expect(updatedYaml.novel.chapters[0].sceneSpanBindings?.[0]?.sceneId).toBe('sc1');

    // Action 2: hybrid_synthesize merges 2+ selected variants cleanly
    const hybrid = await fakeIpc.invoke<SelectDrawVariantKernelResult>(
      'cocreation:draw-variants-select',
      ev,
      {
        projectPath,
        drawSessionId: session.drawSessionId,
        action: 'hybrid_synthesize',
        selectedVariantIds: [session.variants[0]!.variantId, session.variants[1]!.variantId],
        beatInstructions: '保留方案1的停摆怀表钩子与方案2的雨夜气压感',
        targetChapterId: 'ch02',
      },
    );
    expect(hybrid.ok).toBe(true);
    expect(hybrid.synthesizedText).toContain('融合终稿');
    expect(readFileSync(path.join(projectPath, 'chapters', 'ch02.md'), 'utf8')).toContain(
      '融合终稿',
    );
  });

  it('Trunk ② Unification: StyleLearningDrawer approved diffs mirror into Hindsight with 00000 sandbox & R18 Fail-Closed isolation', async () => {
    const projectPath = createTempProject('w19b-style-hs-');
    const globalDbPath = path.join(projectPath, '.tmp-global-hs.sqlite');
    const fakeIpc = createFakeIpc();
    const service = createCocreationKernelService({
      hindsightGlobalDbPath: globalDbPath,
      assertWritablePath: () => {},
    });
    disposers.push(
      registerCocreationKernelIpc({
        service,
        ipc: fakeIpc.ipc,
        resolveAuthoritativeSessionMode: () => 'execution',
      }),
    );
    const ev = makeMainFrameEvent();

    // Pending diff does NOT mirror until approved
    const pending = await fakeIpc.invoke<any>('cocreation:style-diff-record', ev, {
      projectPath,
      sourceChapterId: 'ch01',
      chapterTitle: '第一章',
      beforeText: '他眼中闪过一丝冷意，嘴角微微上扬，空气仿佛凝固。',
      afterText: '他搁下茶盏，瓷底在桌面磕出一声脆响。「够了。」',
      authorNote: '砍掉网文套话，改落实体动作',
      status: 'pending',
    });
    expect(pending.recorded).toBe(true);
    expect(existsSync(resolveProjectHindsightDbPath(projectPath))).toBe(false);

    // Approving via reviewStyleSample mirrors cleanly into Hindsight (`source: author_edit_diff`, `domain: prose_style`)
    await fakeIpc.invoke('cocreation:style-sample-review', ev, {
      projectPath,
      id: pending.pair.id,
      action: 'approve',
    });
    const recalledGeneral = await recallHindsightMemories(
      projectPath,
      { query: '砍掉网文套话', effectiveAllowAdult: false, includeGlobal: false },
      { globalDbPath },
    );
    expect(
      recalledGeneral.recalledUnits.some(
        (u) => u.unit.source === 'author_edit_diff' && u.unit.domain === 'prose_style',
      ),
    ).toBe(true);

    // R18 adult_only approved diff stays isolated to adult_only track and NEVER leaks to all_ages
    writeBookProfile(projectPath, 'adult_native_r18');
    await fakeIpc.invoke('cocreation:style-diff-record', ev, {
      projectPath,
      sourceChapterId: 'ch02',
      chapterTitle: '第二章R18',
      ratingScope: 'adult_only',
      beforeText: '平淡机械动作描写一段示例文本',
      afterText: 'ADULT_STYLE_PRIVATE_TAG 细腻拉扯氛围改写',
      authorNote: '成人线拉扯质感',
      status: 'approved',
    });
    const publicRecall = await recallHindsightMemories(
      projectPath,
      { query: 'ADULT_STYLE_PRIVATE_TAG', effectiveAllowAdult: false, includeGlobal: true },
      { globalDbPath },
    );
    expect(JSON.stringify(publicRecall)).not.toContain('ADULT_STYLE_PRIVATE_TAG');
    const adultRecall = await recallHindsightMemories(
      projectPath,
      { query: 'ADULT_STYLE_PRIVATE_TAG', effectiveAllowAdult: true, includeGlobal: false },
      { globalDbPath },
    );
    expect(JSON.stringify(adultRecall)).toContain('ADULT_STYLE_PRIVATE_TAG');

    // 00000 Showcase Sandbox MUST fail closed with zero Hindsight DB creation
    const sandboxDir = createTempProject('00000-sandbox-');
    await expect(
      fakeIpc.invoke('cocreation:style-diff-record', ev, {
        projectPath: sandboxDir,
        chapterTitle: '示范章',
        beforeText: '原句一二三四五六七八',
        afterText: '改句九十十一十二十三',
        status: 'approved',
      }),
    ).rejects.toThrow();
    expect(existsSync(resolveProjectHindsightDbPath(sandboxDir))).toBe(false);
  });

  it('Opening-3-Chapters Dual-Mode & 3-Branch Genre Routing + Map-Transition Capacity Ruler & Character Causal Bridge', () => {
    // 1) Three-branch genre routing (daily_character_hook / composite_dual_beat / urgent_small_crisis)
    expect(resolveOpeningGenreCrisisBranch(['都市', '日常'])).toBe('daily_character_hook');
    expect(resolveOpeningGenreCrisisBranch(['轻小说', '百合'])).toBe('daily_character_hook');
    expect(resolveOpeningGenreCrisisBranch(['双女主', '温情', '烟火'])).toBe(
      'daily_character_hook',
    );
    expect(resolveOpeningGenreCrisisBranch(['light novel', '萌宠'])).toBe('daily_character_hook');
    expect(resolveOpeningGenreCrisisBranch(['轻小说', '奇幻'])).toBe('composite_dual_beat');
    expect(resolveOpeningGenreCrisisBranch(['日常', '军事'])).toBe('composite_dual_beat');
    expect(resolveOpeningGenreCrisisBranch(['双女主', '科幻'])).toBe('composite_dual_beat');
    expect(resolveOpeningGenreCrisisBranch(['都市', '玄幻'])).toBe('composite_dual_beat');
    expect(resolveOpeningGenreCrisisBranch(['玄幻', '仙侠'])).toBe('urgent_small_crisis');
    expect(resolveOpeningGenreCrisisBranch([])).toBe('urgent_small_crisis');
    expect(resolveOpeningGenreCrisisBranch(undefined, undefined)).toBe('urgent_small_crisis');

    // 2) Dual-mode opening guidance + composite_dual_beat + literary_freeform exemption
    const newbieUrban = compileChapterTypedWave7Guidance({
      targetOrdinal: 0,
      openingMode: 'newbie_contract',
      genreTags: ['都市', '文娱'],
    });
    expect(newbieUrban?.text).toContain('新人签约黄金开篇');
    expect(newbieUrban?.text).toContain('免外部硬危机');

    const compositeDualBeat = compileChapterTypedWave7Guidance({
      targetOrdinal: 0,
      openingMode: 'commercial_general',
      genreTags: ['轻小说', '奇幻'],
    });
    expect(compositeDualBeat?.text).toContain('双拍复合');
    expect(compositeDualBeat?.text).toContain('生活烟火');
    expect(compositeDualBeat?.text).toContain('关系磁极');
    expect(compositeDualBeat?.text).not.toContain('Ch1即时小危机切入');

    const generalXianxia = compileChapterTypedWave7Guidance({
      targetOrdinal: 1,
      openingMode: 'commercial_general',
      genreTags: ['仙侠'],
    });
    expect(generalXianxia?.text).toContain('Ch1即时小危机切入→Ch2干脆化解兑首回报');

    const literaryExempt = compileChapterTypedWave7Guidance({
      targetOrdinal: 0,
      openingMode: 'literary_freeform',
      genreTags: ['玄幻'],
    });
    expect(literaryExempt).toBeNull();

    // 3) Map-Transition capacity ruler (3M chars / 50 milestones scale) & characterCausalBridges
    const bloatedOutline = {
      central_conflict: '夺天争道',
      major_turning_points: [{ label: '宗门覆灭' }],
      ending_direction: '踏破虚空',
      phases: [
        {
          id: 'p1',
          title: '青云州',
          map_location_refs: ['loc_qingyun'],
          antagonist: '赵家',
          estimated_chapters: 500,
        },
        {
          id: 'p2',
          title: '中州圣域',
          map_location_refs: ['loc_zhongzhou'],
          antagonist: '圣殿',
          estimated_chapters: 500,
        },
      ],
    };
    const bloatIssues = validateOutlineQualityGates(bloatedOutline, { targetWordCount: 3_000_000 });
    expect(bloatIssues.some((i) => i.code === 'map_transition_capacity_mismatch')).toBe(true);
    expect(bloatIssues.some((i) => i.code === 'map_transition_missing_causal_bridge')).toBe(true);

    // Providing characterCausalBridges + healthy ~50 milestones / 3M chars clears both warnings!
    const healthyPhases = Array.from({ length: 50 }, (_, idx) => ({
      id: `p${idx + 1}`,
      title: `卷${idx + 1}`,
      map_location_refs: [`loc_${idx + 1}`],
      estimated_chapters: 20,
      ...(idx > 0
        ? { boxScriptBudget: { characterCausalBridges: `旧图同伴随行追查第${idx}卷暗线` } }
        : {}),
    }));
    const healthyIssues = validateOutlineQualityGates(
      {
        central_conflict: '夺天争道',
        major_turning_points: [{ label: '终局' }],
        ending_direction: '破界',
        phases: healthyPhases,
      },
      { targetWordCount: 3_000_000 },
    );
    expect(healthyIssues).toHaveLength(0);

    // Episode batch reviewer precheck surfaces newbie_contract opening check, causal bridge, and castCapacityMax overflow
    const episodes: EpisodeOutline[] = [
      {
        id: 'ep1',
        index: 0,
        title: '开篇',
        phase_ref: 'p2',
        purpose: '',
        summary: '平淡开头',
        core_event: '',
        character_progressions: [
          { characterId: 'c1', from: 'a', to: 'b' },
          { characterId: 'c2', from: 'a', to: 'b' },
          { characterId: 'c3', from: 'a', to: 'b' },
        ],
        emotional_beats: [],
        pacing_beats: [],
        foreshadowing: [],
        payoffs: [],
        hook: '',
        dependsOn: [],
        status: 'planned',
      },
    ];
    const v3Ctx = buildPlotStructureV3PrecheckContext(
      {
        creativeBrief: {
          genre_tags: ['玄幻'],
          creative_philosophy: { openingMode: 'newbie_contract' },
        },
        outline: {
          phases: [
            { id: 'p1', title: '旧地图', map_location_refs: ['m1'], antagonist: '旧反派' },
            {
              id: 'p2',
              title: '新地图',
              map_location_refs: ['m2'],
              boxScriptBudget: { castCapacityMax: 2 },
            },
          ],
        },
      },
      episodes,
    );
    expect(v3Ctx.hints.some((h) => h.code === 'opening_dual_mode_pacing')).toBe(true);
    expect(v3Ctx.hints.some((h) => h.code === 'map_transition_causal_bridge')).toBe(true);
    expect(v3Ctx.hints.some((h) => h.code === 'cast_capacity_overflow')).toBe(true);
  });

  it('Cross-Module Hook #2: cocreationRuntimeHooks injects fresh Hindsight across chapters & batch-tools surfaces craftBlueprint + outline-only guidance', async () => {
    const projectPath = createTempProject('w19b-hook2-');
    writeMinimalProjectYaml(projectPath);

    const capturedArtifacts: Array<Record<string, unknown>> = [];
    const fakeRuntime: Pick<WorkflowRuntime, 'runChapterChain' | 'getSession'> = {
      getSession: (sid) => ({ id: sid, projectPath }) as any,
      runChapterChain: async (_parentSessionId, initialArtifacts) => {
        capturedArtifacts.push({ ...(initialArtifacts as Record<string, unknown>) });
        return { runId: 'r1', status: 'completed', artifacts: initialArtifacts } as any;
      },
    };
    installStyleRevisionPairsChainArtifactInjector(fakeRuntime);

    // Chapter 1 runs before any self-revision lesson exists
    await fakeRuntime.runChapterChain('s1', { chapterId: 'ch01' });
    expect(capturedArtifacts[0]?.effective_author_opinions_block).toBeUndefined();

    // After Ch1 settles, recordSelfRevisionLesson promotes a verified lesson into Hindsight (2 proofs -> observation)
    for (let i = 0; i < 2; i += 1) {
      recordSelfRevisionLesson(projectPath, {
        defectKind: 'telling_over_showing',
        patternSignature: 'ch1_psych_explain_overuse',
        domain: 'prose_style',
        summary: '禁止长段内心独白解释动机，改用具体动作外化',
        beforeExcerpt: '他心里明白对方一定在撒谎，感到十分愤怒。',
        afterExcerpt: '他没接茶杯，指尖在账册折角按出一道白印。',
        positiveReplacement: '以动作与物件停顿呈现怀疑',
        counterfactualDelta: 6.5,
        verifiedImproved: true,
        chapterId: 'ch01',
        ratingScope: 'general',
      });
    }

    // Chapter 2 in the batch IMMEDIATELY gets fresh Hindsight opinions!
    await fakeRuntime.runChapterChain('s1', { chapterId: 'ch02' });
    expect(String(capturedArtifacts[1]?.effective_author_opinions_block ?? '')).toContain(
      '禁止长段内心独白解释动机',
    );
    expect(capturedArtifacts[1]?.hindsight_author_opinions_block).toBe(
      capturedArtifacts[1]?.effective_author_opinions_block,
    );

    // Sandbox 00000 skips Hindsight cleanly (zero DB creation)
    const sandboxDir = createTempProject('00000-hook2-');
    const sandboxArtifacts: Array<Record<string, unknown>> = [];
    const sandboxRuntime: Pick<WorkflowRuntime, 'runChapterChain' | 'getSession'> = {
      getSession: (sid) => ({ id: sid, projectPath: sandboxDir }) as any,
      runChapterChain: async (_sid, init) => {
        sandboxArtifacts.push({ ...(init as Record<string, unknown>) });
        return { runId: 'r2', status: 'completed', artifacts: init } as any;
      },
    };
    installStyleRevisionPairsChainArtifactInjector(sandboxRuntime);
    await sandboxRuntime.runChapterChain('s2', { chapterId: 'ch01' });
    expect(sandboxArtifacts[0]?.effective_author_opinions_block).toBeUndefined();
    expect(existsSync(resolveProjectHindsightDbPath(sandboxDir))).toBe(false);

    // batch-tools: formatSignalDigest surfaces craftBlueprint & dramaticBudget
    const digest = formatSignalDigest(
      {
        sceneId: 'sc1',
        chapterId: 'ch01',
        causalEdgeCount: 2,
        promiseBeats: [],
        promiseDueTitles: [],
        worldStateSubjects: [],
        outlineRichness: 'rich',
        lineTags: ['main'],
      } as any,
      {
        lines: [],
        nodes: [
          {
            id: 'sc1',
            title: '当铺验表',
            episodeId: 'ep1',
            role: 'core-anchor',
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
            lineTags: ['main'],
            craftBlueprint: {
              weight: 'heavy_dramatize',
              goal: '验明怀表来历',
              polarity: { entry: '例行估价', turnPoint: '见暗码', exit: '卷入死局' },
            },
          },
        ],
        edges: [],
      } as any,
      [{ id: 'ep1', index: 0, title: '雨夜怀表', dramaticBudget: 'heavy_dramatize' } as any],
    );
    expect(digest).toContain('详略档位=heavy_dramatize');
    expect(digest).toContain('蓝图=');
    expect(digest).toContain('例行估价→见暗码→卷入死局');

    // batch-tools: start_batch on outline-only book (empty scene_graph) guides to screenwriting_blueprint_commit / write_chapter
    const outlineOnlyDir = createTempProject('w19b-outline-only-');
    writeMinimalProjectYaml(outlineOnlyDir, { scene_graph: { lines: [], nodes: [], edges: [] } });
    const session = createSession({
      agentName: 'leader',
      projectPath: outlineOnlyDir,
      permissionMode: 'execution',
    });
    sessionIds.push(session.id);
    const batchRes = await startBatchTool.execute({ lineTag: 'main' }, {
      projectPath: outlineOnlyDir,
      sessionId: session.id,
      abort: new AbortController().signal,
    } as any);
    expect(batchRes.output).toContain('screenwriting_blueprint_commit');
    expect(batchRes.output).toContain('write_chapter');
    expect((batchRes.metadata as any)?.reason).toBe('empty-scene-graph-outline-only');
  });

  it('Verifier P1 Regressions (#3 drawVariantsHandler & drawVariantsTool forwarding, #4 outline_v2 grounding, #6d positiveReplacement R18 guard)', async () => {
    const projectPath = createTempProject('w19b-p1-reg-');
    // Finding #4: use `outline_v2` (no legacy `outline` key) with boxScriptBudget
    writeMinimalProjectYaml(projectPath, {
      outline: undefined,
      outline_v2: {
        story_type: '悬疑推理',
        writing_style: '冷峻白描',
        main_goal: '揭开雾港黑账',
        central_conflict: '钟表匠追查港口黑账与权贵封口',
        ending_direction: '公之于众',
        major_turning_points: [{ type: 'core-anchor', label: '码头账本焚毁' }],
        phases: [
          {
            id: 'p1',
            title: '第一卷·雾港夜钟V2',
            goal: '追回停摆怀表',
            estimated_chapters: 24,
            boxScriptBudget: { dipBeforeRise: '先被同行排挤断供，再借旧怀表暗码反制' },
          },
        ],
      },
    });

    const groundedV2 = await loadGroundedDrawContextForProject({
      projectPath,
      effectiveRatingTrack: 'all_ages',
      mode: 'opening',
      basePrompt: '测试读取 outline_v2',
    });
    expect(groundedV2.hasTierD).toBe(true);
    expect(groundedV2.markdown).toContain('雾港夜钟V2');
    expect(groundedV2.markdown).toContain('先被同行排挤断供');

    // Finding #6(d): R18 text in `positiveReplacement` MUST fail-closed on all_ages track!
    const fakeIpc = createFakeIpc();
    const service = createCocreationKernelService({
      assertWritablePath: () => {},
      drawGenerator: async ({ direction }) => `【${direction.label}】门铃响了三声，怀表停在三点。`,
    });
    disposers.push(
      registerCocreationKernelIpc({
        service,
        ipc: fakeIpc.ipc,
        resolveAuthoritativeSessionMode: () => 'execution',
      }),
    );
    const ev = makeMainFrameEvent();
    const openSess = await fakeIpc.invoke<any>('cocreation:draw-variants-run', ev, {
      projectPath,
      mode: 'opening',
      basePrompt: '开篇测试',
    });
    await expect(
      fakeIpc.invoke('cocreation:draw-variants-select', ev, {
        projectPath,
        drawSessionId: openSess.drawSessionId,
        action: 'critique_and_regenerate',
        critique: '节奏再紧一点',
        positiveReplacement: '改为 R18 露骨色情床戏描写',
      }),
    ).rejects.toThrow(/rating-track-blocked/);

    // Finding #3: drawVariantsHandler forwards opening / scenario_pivot / hybrid_synthesize / critique_and_regenerate
    const shared = getSharedCocreationKernelService();
    const origRun = shared.runDrawVariants.bind(shared);
    const origSelect = shared.selectDrawVariant.bind(shared);
    const runSpy = vi
      .spyOn(shared, 'runDrawVariants')
      .mockImplementation((inp, sc) => service.runDrawVariants(inp, sc));
    const selectSpy = vi
      .spyOn(shared, 'selectDrawVariant')
      .mockImplementation((inp, sc) => service.selectDrawVariant(inp, sc));
    const sess = { id: 'sess-w19b-p1-exec', projectPath, permissionMode: 'execution' as const };
    mockSessions.set(sess.id, sess);

    try {
      const handlerOpen = await drawVariantsHandler({
        toolId: 'draw_variants',
        params: {
          action: 'draw',
          mode: 'opening',
          basePrompt: '开篇竞技场代理测试',
          maxConcurrency: 2,
        },
        projectDir: projectPath,
        sessionId: sess.id,
        abort: new AbortController().signal,
      } as any);
      expect((handlerOpen.metadata as any)?.ok).toBe(true);
      expect((handlerOpen.metadata as any)?.session?.variants).toHaveLength(5);
      expect(runSpy).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'opening', maxConcurrency: 2 }),
        expect.anything(),
      );

      const handlerPivot = await drawVariantsHandler({
        toolId: 'draw_variants',
        params: {
          action: 'draw',
          mode: 'scenario_pivot',
          directorConstraints: ['lower_volume_undercurrent', 'moving_stage'],
          basePrompt: '同题三景代理测试',
        },
        projectDir: projectPath,
        sessionId: sess.id,
        abort: new AbortController().signal,
      } as any);
      expect((handlerPivot.metadata as any)?.ok).toBe(true);
      const pivotSess = (handlerPivot.metadata as any)?.session;
      expect(pivotSess.variants).toHaveLength(3);
      expect(pivotSess.variants[0].stylePrompt).toContain('降音量暗流');
      expect(pivotSess.variants[0].stylePrompt).toContain('移动舞台');

      const handlerCritique = await drawVariantsHandler({
        toolId: 'draw_variants',
        params: {
          action: 'commit',
          commitAction: 'critique_and_regenerate',
          drawSessionId: pivotSess.drawSessionId,
          critique: '台词更克制些，去掉解释句',
          positiveReplacement: '仅留动作与微物件细节',
        },
        projectDir: projectPath,
        sessionId: sess.id,
        abort: new AbortController().signal,
      } as any);
      expect((handlerCritique.metadata as any)?.ok).toBe(true);
      expect((handlerCritique.metadata as any)?.committed?.opinionReceipt?.source).toBe(
        'opening_arena_feedback',
      );
      expect(
        (handlerCritique.metadata as any)?.committed?.regeneratedSession?.variants,
      ).toHaveLength(3);

      const handlerHybrid = await drawVariantsHandler({
        toolId: 'draw_variants',
        params: {
          action: 'commit',
          commitAction: 'hybrid_synthesize',
          drawSessionId: pivotSess.drawSessionId,
          selectedVariantIds: [pivotSess.variants[0].variantId, pivotSess.variants[1].variantId],
          beatInstructions: '融合A的韵律和B的空间阻隔',
          chapterId: 'ch05',
        },
        projectDir: projectPath,
        sessionId: sess.id,
        abort: new AbortController().signal,
      } as any);
      expect((handlerHybrid.metadata as any)?.ok).toBe(true);
      expect((handlerHybrid.metadata as any)?.committed?.action).toBe('hybrid_synthesize');
      expect(existsSync(path.join(projectPath, 'chapters', 'ch05.md'))).toBe(true);
    } finally {
      runSpy.mockRestore();
      selectSpy.mockRestore();
      void origRun;
      void origSelect;
    }

    // Finding #3 (agent-side drawVariantsTool): hybrid_synthesize & critique_and_regenerate work directly
    setDrawVariantGeneratorForTest(
      async ({ direction }) => `【${direction.label}】短句动作落地，铁门轻响。`,
    );
    try {
      const toolCtx = {
        projectPath,
        sessionId: sess.id,
        permissionMode: 'execution',
        abort: new AbortController().signal,
      } as any;
      const drawn = await drawVariantsTool.execute(
        { action: 'draw', mode: 'opening', basePrompt: '工具直调测试' },
        toolCtx,
      );
      const drawSessionId = (drawn.metadata as any).drawSessionId as string;
      const variants = (drawn.metadata as any).variants as Array<{ variantId: string }>;
      expect(variants).toHaveLength(5);

      const regenTool = await drawVariantsTool.execute(
        {
          action: 'commit',
          commitAction: 'critique_and_regenerate',
          drawSessionId,
          critique: '开场再利落些',
        },
        toolCtx,
      );
      expect((regenTool.metadata as any)?.ok).toBe(true);
      expect((regenTool.metadata as any)?.regeneratedSession?.variants).toHaveLength(5);

      const hybridTool = await drawVariantsTool.execute(
        {
          action: 'commit',
          commitAction: 'hybrid_synthesize',
          drawSessionId,
          selectedVariantIds: [variants[0]!.variantId, variants[1]!.variantId],
          beatInstructions: '融合前两案优点',
          chapterId: 'ch06',
        },
        toolCtx,
      );
      expect((hybridTool.metadata as any)?.ok).toBe(true);
      expect((hybridTool.metadata as any)?.commitAction).toBe('hybrid_synthesize');
      expect((hybridTool.metadata as any)?.content).toContain('融合合成方案');

      // Finding #R2: hybrid_synthesize MUST enforce ownership / sandbox / permission / dual-track BEFORE invoking generator (0 billing calls!)
      const drawn2 = await drawVariantsTool.execute(
        { action: 'draw', mode: 'opening', basePrompt: '预授权守卫测试' },
        toolCtx,
      );
      const drawSessionId2 = (drawn2.metadata as any).drawSessionId as string;
      const variants2 = (drawn2.metadata as any).variants as Array<{ variantId: string }>;
      const defaultScheduler = getDefaultDrawVariantsScheduler();
      const adultSess = await defaultScheduler.draw({
        projectPath,
        mode: 'opening',
        basePrompt: '成人轨会话',
        effectiveRatingTrack: 'dual_track_adult',
        requireAdultTrack: true,
        generator: async ({ direction }) => `【${direction.label}】成人轨测试候选。`,
      });
      const adultSessionId = adultSess.drawSessionId;
      const adultVariants = adultSess.variants;
      const sandboxDir = path.join(projectPath, '00000-sandbox');
      mkdirSync(sandboxDir, { recursive: true });
      const otherProject = createTempProject('w19b-other-proj-');

      const guardSpy = vi.fn(async () => 'SHOULD_NEVER_BILL');
      setDrawVariantGeneratorForTest(guardSpy);

      // 1) cross-project
      const crossProjRes = await drawVariantsTool.execute(
        {
          action: 'commit',
          commitAction: 'hybrid_synthesize',
          drawSessionId: drawSessionId2,
          selectedVariantIds: [variants2[0]!.variantId, variants2[1]!.variantId],
        },
        { ...toolCtx, projectPath: otherProject },
      );
      expect((crossProjRes.metadata as any)?.ok).toBe(false);
      expect((crossProjRes.metadata as any)?.reason).toBe('project-mismatch');
      // 2) non-execution permissionMode ('discussion')
      const discRes = await drawVariantsTool.execute(
        {
          action: 'commit',
          commitAction: 'hybrid_synthesize',
          drawSessionId: drawSessionId2,
          selectedVariantIds: [variants2[0]!.variantId, variants2[1]!.variantId],
        },
        { ...toolCtx, permissionMode: 'discussion' },
      );
      expect((discRes.metadata as any)?.ok).toBe(false);
      expect((discRes.metadata as any)?.reason).toBe('permission-denied');
      // 3) cross-track (adult draw session committed onto all_ages track)
      const crossTrackRes = await drawVariantsTool.execute(
        {
          action: 'commit',
          commitAction: 'hybrid_synthesize',
          drawSessionId: adultSessionId,
          selectedVariantIds: [adultVariants[0]!.variantId, adultVariants[1]!.variantId],
        },
        toolCtx,
      );
      expect((crossTrackRes.metadata as any)?.ok).toBe(false);
      expect((crossTrackRes.metadata as any)?.reason).toBe('rating-track-blocked');
      // 4) showcase sandbox path
      const fakeSandboxSession = {
        ...defaultScheduler.getSession(drawSessionId2)!,
        drawSessionId: 'draw_sandbox_guard_test',
        projectPath: sandboxDir,
      };
      (defaultScheduler as any).sessions.set(fakeSandboxSession.drawSessionId, fakeSandboxSession);
      const sandboxRes = await drawVariantsTool.execute(
        {
          action: 'commit',
          commitAction: 'hybrid_synthesize',
          drawSessionId: fakeSandboxSession.drawSessionId,
          selectedVariantIds: [variants2[0]!.variantId, variants2[1]!.variantId],
        },
        { ...toolCtx, projectPath: sandboxDir },
      );
      expect((sandboxRes.metadata as any)?.ok).toBe(false);
      expect((sandboxRes.metadata as any)?.reason).toBe('showcase-sandbox-readonly');

      expect(guardSpy).not.toHaveBeenCalled();
    } finally {
      setDrawVariantGeneratorForTest(undefined);
    }
  });
});

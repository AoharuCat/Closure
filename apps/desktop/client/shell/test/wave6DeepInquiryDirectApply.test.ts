import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as yaml from 'yaml';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEEP_INQUIRY_TOOL_IDS,
  WORKSPACE_DIRECTORY_NAME,
  projectDocumentSchema,
  sceneGraphSchema,
  type AssetCard,
} from '@closure/shared-contracts';
import {
  classifyTool,
  filterToolsForPolicy,
  registerBuiltinTools,
  registry,
  runWithChainNodeScope,
} from '@closure/desktop-agent';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';

type ProjectDocument = NonNullable<ReturnType<typeof loadProject>>;
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  notifyLeaderEvent: vi.fn(async () => true),
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('../main/db/projectRepository', () => ({
  getProject: () => null,
  listProjects: () => [],
}));

vi.mock('../main/ipc/agentIpc', () => ({
  getAgentRuntime: () => ({
    notifyLeaderEvent: mocks.notifyLeaderEvent,
  }),
}));

vi.mock('../main/db/assetCardsIndexer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/assetCardsIndexer')>()),
  reindexAssetCards: vi.fn(async () => ({ reindexed: 0, orphaned: 0 })),
}));

vi.mock('../main/db/settingMdIndexer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/settingMdIndexer')>()),
  reindexSettingMd: vi.fn(async () => undefined),
}));

import { allowPath, revokePath } from '../main/core/pathGuard';
import { handleToolExecute, listRegisteredTools } from '../main/ipc/toolExecution';
import { workbenchEffectTargets } from '../main/core/workbenchEffects';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import {
  executeDeepInquiryDirectApply,
  setDeepInquiryApplyFaultForTests,
} from '../main/ipc/toolHandlers/deepInquiryHandlers';
import { withProjectLock } from '../main/fs/projectWriteLock';
import {
  getInquiryRunDetail,
  waitForInquiryRunIdle,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '../main/runtime/deepInquiry/modelDriver';
import {
  buildCreativeFieldApplyTarget,
  buildInquiryApplyPlanCandidates,
} from '../main/runtime/deepInquiry/producerV2';
import {
  INQUIRY_DB_USER_VERSION,
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  resolveInquiryDbPath,
} from '../main/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function createTempProjectDir(prefix = 'closure-wave6-planb-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  allowPath(dir);
  return dir;
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function seedRichProject(projectDir: string): ProjectDocument {
  const doc = createEmptyProjectDocument('Wave 6 方案B 测试作品', 'novel') as ProjectDocument & {
    narrative_domain?: unknown;
    novel?: NonNullable<ProjectDocument['novel']>;
    asset_cards?: AssetCard[];
  };
  doc.narrative_domain = { version: 1, cardNodes: [], issues: [] };
  doc.scene_graph = sceneGraphSchema.parse({
    lines: [{ id: 'main', name: '主线', is_main_thread: true }],
    nodes: [],
    edges: [],
  });
  doc.scene_graph.nodes.push({
    id: 'scene-existing-1',
    lineTags: ['main'],
    episodeId: 'ep01',
    storyTime: 1,
    presentationOrder: { chapter: 1, pos: 0 },
    title: '初始锚点场景',
    summary: '主角首次抵达北境驿站',
    role: 'normal',
  });
  doc.episode_outlines = [
    {
      id: 'ep01',
      index: 0,
      title: '风雪驿站',
      summary: '初入北境',
      character_progressions: [],
      emotional_beats: [],
      pacing_beats: [],
      foreshadowing: [],
      payoffs: [],
      dependsOn: [],
      status: 'planned',
    },
  ];
  doc.novel = {
    chapters: [
      {
        id: 'ch-001',
        title: '第一章 风雪驿站',
        sort_order: 0,
        episodeRefs: ['ep01'],
        sections: [
          { id: 'sec-1', title: '第一节', sort_order: 0, content_file: 'chapters/ch-001.md' },
        ],
      },
    ],
    story_decisions: [],
  };
  const lockedCard: AssetCard = {
    id: 'card-locked-full',
    type: 'character',
    name: '沈照（整卡冻结）',
    summary: '不可被 AI 修改的既定人设',
    tags: ['protagonist'],
    relationships: [],
    sourceRefs: [],
    status: 'locked',
    locked: true,
    lockScope: 'full_card',
  };
  doc.asset_cards = [lockedCard];
  saveProject(projectDir, projectDocumentSchema.parse(doc));
  return doc;
}

function seedCompletedRun(
  projectDir: string,
  runId = 'run-w6-planb-001',
  sourceSessionId = 'leader-sess-1',
) {
  const store = getDeepInquiryStore(projectDir);
  const nowMs = Date.now();
  const summary = store.insertRun({
    summary: {
      runId,
      projectPath: projectDir,
      slug: '20261118-north-gate',
      mode: 'research',
      title: '北境星髓法阵与伏笔闭环推演',
      rootQuestion: '如何把星髓反重力代价串联到主线两卷大纲与北境双城冲突？',
      genrePreset: 'mystery-asymmetry',
      scalePreset: 'standard',
      status: 'completed',
      currentPhase: 'report',
      dualLoopRound: 1,
      activeSistersCount: 0,
      unreadResults: 1,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 400,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath: `research/20261118-${runId.slice(0, 8)}`,
      sourceSessionId,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    },
    config: {
      depth: 2,
      sisterParallel: 2,
      materialDocIds: [],
      asOfEpisodeId: 'ep01',
      budget: { unlimitedCeiling: true },
      roleModels: {},
      sourceSessionId,
    },
  });

  const cards = [
    store.upsertCard(
      {
        cardId: 'card-w6-1',
        runId,
        nodeId: 'node-w6-1',
        sisterId: 'sister-lore',
        sisterPersona: '世界规则考据师',
        question: '核对星髓矿脉代价',
        status: 'completed',
        summaryExcerpt: '长期接触星髓会引发晶化症，矿工行会掌握地下走私网。',
        updatedAtMs: nowMs,
      },
      0,
    ),
    store.upsertCard(
      {
        cardId: 'card-w6-2',
        runId,
        nodeId: 'node-w6-1',
        sisterId: 'sister-psych',
        sisterPersona: '人物潜台词分析员',
        question: '梳理林渊表面忠诚与暗中布局',
        status: 'completed',
        summaryExcerpt: '林渊公开效忠圣廷，实则资助矿工行会破解晶化药剂。',
        updatedAtMs: nowMs,
      },
      1,
    ),
  ];

  const contradictions = [
    store.upsertContradiction({
      contradictionId: 'con-w6-1',
      runId,
      nodeId: 'node-w6-1',
      category: 'subjective_cognition',
      severity: 'medium',
      title: '林渊的双重效忠认知差',
      claimA: { text: '圣廷档案记录林渊忠贞不二', sourceRef: 'card-w6-1' },
      claimB: { text: '矿工密信显示林渊暗中资助反抗派', sourceRef: 'card-w6-2' },
      recommendedDisposition: 'partition_cognition',
      nwmDomainHint: 'character_belief',
    }),
  ];

  const divergenceOptions = [
    {
      optionId: 'opt-w6-a',
      runId,
      title: '双城暗线交汇走向',
      summary: '通过矿工行会密道将星髓危机与第一卷末尾审判庭冲突合流。',
      pros: ['第二卷末尾揭晓林渊暗线更具冲击力'],
      cons: ['不可在第一章正文提前泄露药剂配方'],
      affectedChaptersHint: 'ch-001 ~ ch-008',
      recommended: true,
    },
  ];
  store.replaceDivergenceOptions(runId, divergenceOptions);

  const narrative = '# 北境星髓法阵与伏笔闭环推演\n\n确认保留林渊暗中资助矿工行会的双层信息差。';
  const candidates = buildInquiryApplyPlanCandidates({
    summary,
    cards,
    contradictions,
    divergenceOptions,
    narrativeReportMarkdown: narrative,
    asOfEpisodeId: 'ep01',
    selectedOptionIds: ['opt-w6-a'],
    authorNote: '主视角保持隐瞒，优先完善伏笔与集纲',
  });

  store.updateRun(runId, {
    status: 'completed',
    currentPhase: 'report',
    narrativeReportMarkdown: narrative,
    applyPlanCandidates: candidates,
  });

  return { summary, candidates };
}

afterEach(() => {
  setDeepInquiryApplyFaultForTests(null);
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
  mocks.notifyLeaderEvent.mockClear();
  vi.clearAllMocks();
});

afterAll(() => {
  setDeepInquiryApplyFaultForTests(null);
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('Wave 6 Macro-Block 6B Part 1: Plan B (DeepInquiry v2 Wakeup -> Single-Lock Batch Apply -> 3-Place Archive)', () => {
  it('registers DEEP_INQUIRY_TOOL_IDS in toolExecution + builtin and restricts them strictly to Leader dialogue surface (never chapter-chain)', async () => {
    registerBuiltinTools();
    const shellTools = listRegisteredTools();
    for (const id of DEEP_INQUIRY_TOOL_IDS) {
      expect(shellTools).toContain(id);
      expect(registry.get(id)).toBeDefined();
    }

    // Wave 6B: deep_inquiry_start is read-only (no project disk mutation until deep_inquiry_apply)
    expect(classifyTool('deep_inquiry_start')).toBe('read');
    expect(classifyTool('deep_inquiry_read')).toBe('read');
    expect(classifyTool('deep_inquiry_apply')).toBe('write');

    const diDefs = DEEP_INQUIRY_TOOL_IDS.map((id) => registry.get(id)!);
    // Discussion allows deep_inquiry_start & deep_inquiry_read; readonly (Wave 10 S1-P0-6) allows only deep_inquiry_read
    expect(
      filterToolsForPolicy({ tools: diDefs, sessionMode: 'discussion' }).map((t) => t.id),
    ).toEqual(['deep_inquiry_start', 'deep_inquiry_read']);
    expect(
      filterToolsForPolicy({ tools: diDefs, sessionMode: 'readonly' }).map((t) => t.id),
    ).toEqual(['deep_inquiry_read']);
    // Execution allows all 3 on Leader primary surface
    expect(
      filterToolsForPolicy({ tools: diDefs, sessionMode: 'execution', sessionRole: 'primary' }).map(
        (t) => t.id,
      ),
    ).toEqual([...DEEP_INQUIRY_TOOL_IDS]);
    // Child / chapter-chain strictly blocks ALL 3 DEEP_INQUIRY_TOOL_IDS
    expect(
      filterToolsForPolicy({
        tools: diDefs,
        sessionMode: 'execution',
        sessionRole: 'child',
        workflowId: 'chapter-chain',
      }),
    ).toEqual([]);

    const projectDir = createTempProjectDir();
    seedRichProject(projectDir);
    await expect(
      runWithChainNodeScope(
        {
          projectPath: projectDir,
          parentSessionId: 'leader-1',
          chainNodeId: 'draft-writer-agent',
          chainRunId: 'chain-run-1',
        },
        false,
        () =>
          handleToolExecute({
            toolId: 'deep_inquiry_apply',
            params: { runId: 'any' },
            projectDir,
            sessionId: 'child-1',
            abort: new AbortController().signal,
          }),
      ),
    ).rejects.toThrow('deep-inquiry-tools-forbidden-in-chapter-chain');
  });

  it('safely migrates pre-existing SQLite inquiry_runs tables lacking source_session_id / landing_execution_report_json while keeping user_version=20', () => {
    const projectDir = createTempProjectDir();
    const dbPath = resolveInquiryDbPath(projectDir);
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE inquiry_runs (
        run_id TEXT PRIMARY KEY,
        project_path TEXT NOT NULL,
        slug TEXT NOT NULL,
        mode TEXT NOT NULL,
        title TEXT NOT NULL,
        root_question TEXT NOT NULL,
        scenario_id TEXT,
        genre_preset TEXT NOT NULL,
        scale_preset TEXT NOT NULL,
        status TEXT NOT NULL,
        current_phase TEXT NOT NULL,
        dual_loop_round INTEGER NOT NULL DEFAULT 0,
        active_sisters_count INTEGER NOT NULL DEFAULT 0,
        unread_results INTEGER NOT NULL DEFAULT 0,
        pending_author_decision_count INTEGER NOT NULL DEFAULT 0,
        tokens_settled INTEGER NOT NULL DEFAULT 0,
        unlimited_ceiling INTEGER NOT NULL DEFAULT 1,
        soft_ceiling_tokens INTEGER,
        lease_health TEXT NOT NULL DEFAULT 'healthy',
        worldbuilding_coverage_json TEXT,
        artifact_dir_rel_path TEXT NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}',
        narrative_report_markdown TEXT,
        audit_report_markdown TEXT,
        apply_plan_json TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);
    legacyDb.pragma('user_version = 20');
    legacyDb.close();

    const store = getDeepInquiryStore(projectDir);
    expect(store.getUserVersion()).toBe(INQUIRY_DB_USER_VERSION);
    const cols = new Database(dbPath, { readonly: true })
      .prepare('PRAGMA table_info(inquiry_runs)')
      .all() as Array<{ name: string }>;
    const colNames = cols.map((c) => c.name);
    expect(colNames).toContain('source_session_id');
    expect(colNames).toContain('landing_execution_report_json');
  });

  it('executes deep_inquiry_start -> terminal notifyLeaderEvent wakeup -> deep_inquiry_read -> deep_inquiry_apply across all 8 authoritative domains & 3 archival locations', async () => {
    const projectDir = createTempProjectDir();
    seedRichProject(projectDir);

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          return {
            text: JSON.stringify({
              subtasks: [
                {
                  title: '星髓法阵代价',
                  question: '星髓矿脉的晶化副作用规则是什么？',
                  sisterId: 'lore-archivist',
                  sisterPersona: '世界观考据员',
                },
                {
                  title: '林渊暗线伏笔',
                  question: '林渊如何在第一卷埋设暗中资助矿工的伏笔？',
                  sisterId: 'plot-analyst',
                  sisterPersona: '剧情伏笔分析师',
                },
              ],
            }),
            inputTokens: 120,
            outputTokens: 90,
            totalTokens: 210,
            modelLabel: 'mock:coordinator',
            supportsVision: false,
          };
        }
        if (input.role === 'review') {
          return {
            text: JSON.stringify({
              contradictions: [
                {
                  title: '林渊阵营表面与底层动机张力',
                  category: 'subjective_cognition',
                  claimA: '公开立场为圣廷督查官',
                  claimB: '私下向矿工工会输送解毒药剂',
                  recommendedDisposition: 'partition_cognition',
                  nwmDomainHint: 'character_belief',
                  rationale: '信息差构成本卷悬念',
                },
              ],
              verdict: 'pass',
            }),
            inputTokens: 100,
            outputTokens: 80,
            totalTokens: 180,
            modelLabel: 'mock:review',
            supportsVision: false,
          };
        }
        if (input.systemPrompt.includes('options') || input.userPrompt.includes('分歧方案')) {
          return {
            text: JSON.stringify({
              options: [
                {
                  title: '矿工密道合流线',
                  summary: '借地下蒸汽管网把矿工抗争线并入第一卷高潮。',
                  pros: ['收束双线伏笔'],
                  cons: ['避免在第一章直接揭示药剂来源'],
                  affectedChaptersHint: 'ch-001',
                  recommended: true,
                },
              ],
            }),
            inputTokens: 90,
            outputTokens: 70,
            totalTokens: 160,
            modelLabel: 'mock:divergence',
            supportsVision: false,
          };
        }
        return {
          text: [
            '# 推演完成正文',
            '',
            '确认矿工行会与林渊的暗线交互细节。',
            '```json',
            JSON.stringify({ summary: '已确认星髓晶化症与暗线伏笔结构', citations: [] }),
            '```',
          ].join('\n'),
          inputTokens: 80,
          outputTokens: 60,
          totalTokens: 140,
          modelLabel: 'mock:sister',
          supportsVision: false,
        };
      },
    });

    // 1. Leader calls deep_inquiry_start via handleToolExecute (now WRITE_TOOLS -> workbench guarded + effectApplied)
    const startAssertSpy = vi
      .spyOn(nativeDialoguePorts, 'assertNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    const startPrepareSpy = vi
      .spyOn(nativeDialoguePorts, 'prepareNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    let startRes: Awaited<ReturnType<typeof handleToolExecute>>;
    try {
      startRes = await handleToolExecute({
        toolId: 'deep_inquiry_start',
        params: {
          title: '北境星髓暗线推演',
          rootQuestion: '如何串联星髓矿脉副作用与林渊暗线伏笔？',
          scalePreset: 'light',
          depth: 1,
          sisterParallel: 2,
          asOfEpisodeId: 'ep01',
        },
        projectDir,
        sessionId: 'leader-session-abc',
        nativeTurnReference: {
          sessionId: 'leader-session-abc',
          originalRequestId: 'req-start-1',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-start-1',
            callId: 'call-start-1',
            callIndex: 0,
            toolName: 'deep_inquiry_start',
          },
        },
        abort: new AbortController().signal,
      });
    } finally {
      startAssertSpy.mockRestore();
      startPrepareSpy.mockRestore();
    }
    const runId = (startRes.metadata as { runId?: string })?.runId;
    expect(runId).toBeTruthy();
    expect(startRes.effectEvidence?.applied).toBe(true);
    expect(startRes.effectEvidence?.verifiedBy).toBe('deep_inquiry_start');

    await waitForInquiryRunIdle(projectDir, runId!);

    // 2. Verify terminal wakeup called notifyLeaderEvent with bg_completed_event & zero UI card guidance
    expect(mocks.notifyLeaderEvent).toHaveBeenCalledTimes(1);
    const [wakeSessionId, wakePayload] = mocks.notifyLeaderEvent.mock.calls[0] as unknown as [
      string,
      { kind: string; dedupeKey: string; bgInfo?: { taskId: string }; userContent: string },
    ];
    expect(wakeSessionId).toBe('leader-session-abc');
    expect(wakePayload.kind).toBe('bg_completed_event');
    expect(wakePayload.dedupeKey).toBe(`deep-inquiry:${runId}`);
    expect(wakePayload.bgInfo?.taskId).toBe(runId);
    expect(wakePayload.userContent).toContain('deep_inquiry_read');
    expect(wakePayload.userContent).toContain('deep_inquiry_apply');

    // 3. Leader reads full report + structured applyPlanCandidates via deep_inquiry_read (with native readContext)
    const readCtxSpy = vi.spyOn(nativeDialoguePorts, 'readNativeReadContext').mockResolvedValue({
      status: 'qualified',
      context: {
        version: 1,
        projectPath: projectDir,
        sessionId: 'leader-session-abc',
        workId: 'work-w6',
        originalRequestId: 'req-read-1',
        contextSha256: 'b'.repeat(64),
        target: { episodeId: 'ep01', chapterId: 'ep01', targetOrdinal: 0 },
        presentationOrder: { orderedEpisodeIds: ['ep01', 'ep02'], witnessSha256: 'a'.repeat(64) },
        h: { kind: 'whole-book-author-plan' },
        t: { kind: 'unknown' },
        pov: { kind: 'author' },
        source: { kind: 'native-dialog' },
        effectiveRatingTrack: 'all_ages',
      } as never,
    } as never);
    let readRes: Awaited<ReturnType<typeof handleToolExecute>>;
    try {
      readRes = await handleToolExecute({
        toolId: 'deep_inquiry_read',
        params: { runId, includeApplyPlanCandidates: true },
        projectDir,
        sessionId: 'leader-session-abc',
        nativeTurnReference: {
          sessionId: 'leader-session-abc',
          originalRequestId: 'req-read-1',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-read-1',
            callId: 'call-read-1',
            callIndex: 0,
            toolName: 'deep_inquiry_read',
          },
        },
        abort: new AbortController().signal,
      });
    } finally {
      readCtxSpy.mockRestore();
    }
    const readDetail = (readRes.metadata as { detail: ReturnType<typeof getInquiryRunDetail> })
      .detail;
    expect(readDetail.ok).toBe(true);
    expect(readDetail.applyPlanCandidateCount).toBeGreaterThanOrEqual(6);
    expect(readDetail.applyPlanCandidates?.length).toBe(readDetail.applyPlanCandidateCount);
    expect(
      readDetail.applyPlanCandidates?.some((c) => c.creativeField === 'promise_registry'),
    ).toBe(true);

    // 4. Leader applies all 8 authoritative domains + checks skip_locked on card-locked-full
    const assertSpy = vi
      .spyOn(nativeDialoguePorts, 'assertNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    const prepareSpy = vi
      .spyOn(nativeDialoguePorts, 'prepareNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    let applyRes: Awaited<ReturnType<typeof handleToolExecute>>;
    try {
      applyRes = await handleToolExecute({
        toolId: 'deep_inquiry_apply',
        params: {
          runId,
          lockPolicy: 'skip_locked',
          domainOverrides: {
            outline_v2: {
              main_goal: '揭开北境星髓矿脉背后的圣廷实验真相',
              central_conflict: '矿工生存权与浮空城能源垄断的对撞',
              major_turning_points: [
                { type: 'core-anchor', label: '驿站密信曝光', description: '主角截获林渊密信' },
              ],
              phases: [
                {
                  id: 'phase-vol-1',
                  title: '第一卷：雪夜暗流',
                  goal: '确立暗线与危机',
                  climax: '驿站爆炸',
                  hook: '林渊失踪',
                },
              ],
            },
            episode_outlines: [
              {
                episodeId: 'ep02',
                phase_ref: 'phase-vol-1',
                title: '第二集：地下蒸汽管网',
                summary: '主角循线潜入矿工地下集会',
                sort_order: 1,
                episodeRefs: ['ep02'],
              },
              {
                episodeId: 'ep03',
                phase_ref: 'phase-vol-1',
                title: '第三集：星髓结晶样本',
                summary: '确认晶化症真实诱因',
                sort_order: 2,
                episodeRefs: ['ep03'],
              },
            ],
            scene_graph: {
              lines: [{ id: 'line-sub-guild', name: '矿工行会暗线', is_main_thread: false }],
              scenes: [
                {
                  id: 'scene-guild-meet',
                  lineTags: ['line-sub-guild'],
                  episodeId: 'ep02',
                  storyTime: 5,
                  presentationOrder: { chapter: 2, pos: 0 },
                  title: '矿工地下议事厅',
                  summary: '密会传递解毒药剂情报',
                  role: 'normal',
                },
              ],
            },
            asset_cards: {
              actions: [
                {
                  op: 'update_card',
                  cardId: 'card-locked-full',
                  patch: { summary: '试图篡改整卡锁角色' },
                },
                {
                  op: 'add_card',
                  card: {
                    id: 'card-guild-master',
                    type: 'character',
                    name: '韩岳（矿工首领）',
                    summary: '秘密联络林渊的地下工会首领',
                    tags: ['guild'],
                    relationships: [{ targetId: 'card-locked-full', relationType: 'alliance' }],
                    sourceRefs: [],
                    status: 'draft',
                  },
                },
              ],
              relationshipGraphActions: [
                {
                  op: 'upsert_edge',
                  edge: {
                    id: 'rel-hanyue-shenzhao',
                    fromCardId: 'card-guild-master',
                    toCardId: 'card-locked-full',
                    relationType: 'alliance',
                    label: '地下盟约',
                  },
                },
              ],
            },
            promise_registry: {
              actions: [
                {
                  type: 'add_promise',
                  promise: {
                    id: 'prom-crystal-cure',
                    title: '晶化症抑制剂来源',
                    summary: '林渊暗中送出的药剂源自圣廷密库',
                    payoffExpectation: '第二卷末揭示密库钥匙',
                  },
                  firstBeat: {
                    sceneRef: 'scene-guild-meet',
                    episodeId: 'ep02',
                    kind: 'plant',
                    note: '在地下议事厅展示带有圣廷徽记的药瓶',
                  },
                },
              ],
            },
            story_decisions: {
              decisions: [
                {
                  id: 'dec-w6-custom',
                  summary: '正式启用矿工暗线时间轴',
                  reason: '由 DeepInquiry 推演与主线收束需求确定',
                  alternatives: ['推迟至第三卷出场'],
                  risk: '需保持第一章主视角不知情',
                  status: 'decided',
                  source: 'workbench',
                },
              ],
            },
            chapterBrief: {
              episodeId: 'ep01',
              chapterId: 'ch-001',
              summary: '第一章开篇保持风雪驿站悬念，仅通过药瓶残印埋下伏笔。',
              chapterBriefPatch: {
                goal: '完成驿站初遇并隐晦植入药瓶线索',
                doNotWrite: '禁止在第一章点破林渊的资助者身份',
              },
            },
            setting_md: [
              {
                filePath: 'settings/guild-underground.md',
                title: '矿工行会地下管网设定',
                markdown: '# 矿工行会地下管网设定\n\n蒸汽通道连通旧矿坑与圣廷下水道。',
              },
            ],
          },
        },
        projectDir,
        sessionId: 'leader-session-abc',
        nativeTurnReference: {
          sessionId: 'leader-session-abc',
          originalRequestId: 'req-apply-main',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-apply-main',
            callId: 'call-apply-main',
            callIndex: 0,
            toolName: 'deep_inquiry_apply',
          },
        },
        abort: new AbortController().signal,
      });
      expect(assertSpy).toHaveBeenCalled();
      expect(prepareSpy).toHaveBeenCalled();
    } finally {
      assertSpy.mockRestore();
      prepareSpy.mockRestore();
    }

    expect(applyRes.metadata, applyRes.output).toMatchObject({ ok: true });
    expect(applyRes.effectEvidence).toMatchObject({
      applied: true,
      verifiedBy: 'deep_inquiry_apply',
    });
    const report = (
      applyRes.metadata as {
        ok: boolean;
        report: NonNullable<ReturnType<typeof getInquiryRunDetail>['landingExecutionReport']>;
      }
    ).report;
    expect(report).toBeDefined();
    expect(report.snapshotId).toMatch(/^snap-/);
    expect(report.reportFilePath).toMatch(/^settings\/inquiry-reports\/\d{4}-\d{2}-\d{2}-.+\.md$/);
    expect(report.storyDecisionId).toBeTruthy();

    // Check all 8 domains + relationship_graph recorded
    const appliedDomainNames = report.appliedDomains.map((d) => d.domain);
    expect(appliedDomainNames).toEqual(
      expect.arrayContaining([
        'outline_v2',
        'episode_outlines',
        'scene_graph',
        'asset_cards',
        'relationship_graph',
        'promise_registry',
        'chapterBrief',
        'setting-md',
        'story_decisions',
      ]),
    );

    // Check full_card lock was skipped & recorded honestly
    expect(report.skippedLockedItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          domain: 'asset_cards',
          itemId: 'card-locked-full',
          reason: 'full_card',
        }),
      ]),
    );

    // Verify persisted project.yaml domains
    const persisted = loadProject(projectDir)!;
    expect(persisted.outline_v2?.main_goal).toBe('揭开北境星髓矿脉背后的圣廷实验真相');
    expect(persisted.outline_v2?.phases?.some((p) => p.id === 'phase-vol-1')).toBe(true);
    expect(
      persisted.episode_outlines?.some((e) => e.id === 'ep02' && e.phase_ref === 'phase-vol-1'),
    ).toBe(true);
    expect(persisted.episode_outlines?.some((e) => e.id === 'ep03')).toBe(true);
    expect(persisted.scene_graph?.lines.some((l) => l.id === 'line-sub-guild')).toBe(true);
    expect(persisted.scene_graph?.nodes.some((n) => n.id === 'scene-guild-meet')).toBe(true);

    // Locked card unchanged; narrative_domain card.relationships kept empty & edge persisted in relationship_graph
    const lockedAfter = persisted.asset_cards?.find((c) => c.id === 'card-locked-full');
    expect(lockedAfter?.summary).toBe('不可被 AI 修改的既定人设');
    const guildMaster = persisted.asset_cards?.find((c) => c.id === 'card-guild-master');
    expect(guildMaster?.relationships).toEqual([]);
    expect(persisted.relationship_graph?.edges.some((e) => e.id === 'rel-hanyue-shenzhao')).toBe(
      true,
    );

    expect(persisted.promise_registry?.promises.some((p) => p.id === 'prom-crystal-cure')).toBe(
      true,
    );
    expect(persisted.novel?.chapters.find((c) => c.id === 'ch-001')?.summary).toContain(
      '风雪驿站悬念',
    );

    // Verify setting-md written
    expect(existsSync(path.join(projectDir, 'settings/guild-underground.md'))).toBe(true);

    // Verify 3-location archival persistence:
    // Location 1: SQLite run detail + LANDING_REPORT.md
    const afterDetail = getInquiryRunDetail({ projectPath: projectDir, runId: runId! });
    expect(afterDetail.landingExecutionReport?.snapshotId).toBe(report.snapshotId);
    expect(afterDetail.run?.landingExecutionReport?.reportFilePath).toBe(report.reportFilePath);
    expect(
      existsSync(path.join(projectDir, afterDetail.run!.artifactDirRelPath, 'LANDING_REPORT.md')),
    ).toBe(true);

    // Location 2: Indexed setting file under settings/inquiry-reports/
    const archivedSettingAbs = path.join(projectDir, report.reportFilePath);
    expect(existsSync(archivedSettingAbs)).toBe(true);
    const archivedMd = readFileSync(archivedSettingAbs, 'utf8');
    expect(archivedMd).toContain(runId!);
    expect(archivedMd).toContain(report.snapshotId);

    // Location 3: story_decisions ledger + .orison/history snapshot
    const archivalDecision = persisted.novel?.story_decisions?.find(
      (d) => d.id === report.storyDecisionId,
    );
    expect(archivalDecision?.reason).toContain(runId!);
    expect(archivalDecision?.reason).toContain(report.snapshotId);
    expect(archivalDecision?.reason).toContain(report.reportFilePath);
    const histFiles = readdirSync(
      path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'history', 'project.yaml'),
    );
    expect(histFiles.length).toBeGreaterThanOrEqual(1);
    expect(report.snapshotId).toContain(
      histFiles[histFiles.length - 1]!.replace(/\.(yaml|yml)$/i, ''),
    );
  });

  it('re-enters safely when project write lock is already held (`isProjectLockHeld`) without deadlocking', async () => {
    const projectDir = createTempProjectDir();
    seedRichProject(projectDir);
    const { summary } = seedCompletedRun(projectDir, 'run-lock-reenter');

    const assertSpy = vi
      .spyOn(nativeDialoguePorts, 'assertNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    const prepareSpy = vi
      .spyOn(nativeDialoguePorts, 'prepareNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    let res: Awaited<ReturnType<typeof handleToolExecute>>;
    try {
      res = await withProjectLock(projectDir, async () =>
        handleToolExecute({
          toolId: 'deep_inquiry_apply',
          params: {
            runId: summary.runId,
            domainOverrides: {
              setting_md: [
                {
                  filePath: 'settings/reentrant-ok.md',
                  title: '外层持锁重入测试',
                  markdown: '# 外层持锁重入测试\n\n未死锁直接成功落盘。',
                },
              ],
            },
          },
          projectDir,
          sessionId: 'leader-lock-test',
          nativeTurnReference: {
            sessionId: 'leader-lock-test',
            originalRequestId: 'req-lock-test',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'msg-lock-test',
              callId: 'call-lock-test',
              callIndex: 0,
              toolName: 'deep_inquiry_apply',
            },
          },
          abort: new AbortController().signal,
        }),
      );
    } finally {
      assertSpy.mockRestore();
      prepareSpy.mockRestore();
    }

    expect((res.metadata as { ok: boolean }).ok).toBe(true);
    expect(existsSync(path.join(projectDir, 'settings/reentrant-ok.md'))).toBe(true);
  });

  it('performs byte-level full rollback across project.yaml, pre-existing settings/*.md, and newly created files when mid-write fails', async () => {
    const projectDir = createTempProjectDir();
    seedRichProject(projectDir);
    const { summary } = seedCompletedRun(projectDir, 'run-rollback-001');

    const existingSettingPath = path.join(projectDir, 'settings', 'existing-lore.md');
    mkdirSync(path.dirname(existingSettingPath), { recursive: true });
    writeFileSync(existingSettingPath, '# 原有设定档案\n\n不可损坏的原始内容。\n', 'utf8');

    const projectYamlPath = path.join(projectDir, 'project.yaml');
    const preYamlSha = sha256File(projectYamlPath);
    const preSettingSha = sha256File(existingSettingPath);

    setDeepInquiryApplyFaultForTests(() => {
      throw new Error('simulated-disk-write-failure-mid-commit');
    });

    const assertSpy = vi
      .spyOn(nativeDialoguePorts, 'assertNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    const prepareSpy = vi
      .spyOn(nativeDialoguePorts, 'prepareNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    let res: Awaited<ReturnType<typeof handleToolExecute>>;
    try {
      res = await handleToolExecute({
        toolId: 'deep_inquiry_apply',
        params: {
          runId: summary.runId,
          domainOverrides: {
            outline_v2: { main_goal: '半途失败不应写入的主目标' },
            setting_md: [
              {
                filePath: 'settings/existing-lore.md',
                title: '原有设定档案',
                markdown: '# 原有设定档案\n\n被覆盖后应精确字节回滚的内容。',
              },
              {
                filePath: 'settings/brand-new-should-unlink.md',
                title: '新建设定文件',
                markdown: '# 新建设定文件\n\n回滚后此文件必须被删除。',
              },
            ],
          },
        },
        projectDir,
        sessionId: 'leader-rollback',
        nativeTurnReference: {
          sessionId: 'leader-rollback',
          originalRequestId: 'req-rollback',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-rollback',
            callId: 'call-rollback',
            callIndex: 0,
            toolName: 'deep_inquiry_apply',
          },
        },
        abort: new AbortController().signal,
      });
    } finally {
      assertSpy.mockRestore();
      prepareSpy.mockRestore();
    }

    expect((res.metadata as { ok: boolean; error?: string }).ok).toBe(false);
    expect((res.metadata as { error?: string }).error).toContain(
      'simulated-disk-write-failure-mid-commit',
    );

    // Byte-for-byte restoration of project.yaml and modified settings/*.md
    expect(sha256File(projectYamlPath)).toBe(preYamlSha);
    expect(sha256File(existingSettingPath)).toBe(preSettingSha);
    // Newly created files and inquiry report must be unlinked
    expect(existsSync(path.join(projectDir, 'settings/brand-new-should-unlink.md'))).toBe(false);
    const reportsDir = path.join(projectDir, 'settings', 'inquiry-reports');
    if (existsSync(reportsDir)) {
      expect(readdirSync(reportsDir)).toEqual([]);
    }
    // No partial execution report saved on run
    const afterDetail = getInquiryRunDetail({ projectPath: projectDir, runId: summary.runId });
    expect(afterDetail.landingExecutionReport).toBeUndefined();
  });

  it('blocks LLM `override_with_audit` bypass via handleToolExecute and allows it only for explicit `author_ui` actor', async () => {
    const projectDir = createTempProjectDir();
    seedRichProject(projectDir);
    const { summary } = seedCompletedRun(projectDir, 'run-override-001');

    const overrideParams = {
      runId: summary.runId,
      selectedCandidateIds: [],
      lockPolicy: 'override_with_audit' as const,
      auditOverrideReason: '作者拍板解锁调整沈照核心人设',
      domainOverrides: {
        asset_cards: {
          actions: [
            {
              op: 'update_card',
              cardId: 'card-locked-full',
              patch: { summary: '经作者审定审计覆写后的新版沈照人设', status: 'draft' },
            },
          ],
        },
      },
    };

    const assertSpy = vi
      .spyOn(nativeDialoguePorts, 'assertNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    const prepareSpy = vi
      .spyOn(nativeDialoguePorts, 'prepareNativeWorkbenchEffect')
      .mockResolvedValue(undefined);
    let llmRes: Awaited<ReturnType<typeof handleToolExecute>>;
    try {
      llmRes = await handleToolExecute({
        toolId: 'deep_inquiry_apply',
        params: overrideParams,
        projectDir,
        sessionId: 'leader-override',
        nativeTurnReference: {
          sessionId: 'leader-override',
          originalRequestId: 'req-override',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-override',
            callId: 'call-override',
            callIndex: 0,
            toolName: 'deep_inquiry_apply',
          },
        },
        abort: new AbortController().signal,
      });
    } finally {
      assertSpy.mockRestore();
      prepareSpy.mockRestore();
    }

    // S1-P0-2: agent_tool path must clamp lockPolicy to 'skip_locked' — locked card remains untouched
    expect((llmRes.metadata as { ok: boolean }).ok).toBe(true);
    const docAfterLlm = loadProject(projectDir)!;
    const stillLockedCard = docAfterLlm.asset_cards?.find((c) => c.id === 'card-locked-full');
    expect(stillLockedCard?.summary).not.toBe('经作者审定审计覆写后的新版沈照人设');
    expect(stillLockedCard?.locked).toBe(true);
    expect(stillLockedCard?.lockScope).toBe('full_card');

    // Explicit author_ui channel IS allowed to execute override_with_audit with audit trail
    const uiProjectDir = createTempProjectDir();
    seedRichProject(uiProjectDir);
    const { summary: uiSummary } = seedCompletedRun(uiProjectDir, 'run-override-ui-001');
    const uiRes = await executeDeepInquiryDirectApply({
      projectDir: uiProjectDir,
      params: { ...overrideParams, runId: uiSummary.runId },
      actor: 'author_ui',
    });
    expect(uiRes.error).toBeUndefined();
    expect(uiRes.ok).toBe(true);
    const doc = loadProject(uiProjectDir)!;
    const overriddenCard = doc.asset_cards?.find((c) => c.id === 'card-locked-full');
    expect(overriddenCard?.summary).toBe('经作者审定审计覆写后的新版沈照人设');
    expect(overriddenCard?.locked).toBe(true);
    expect(overriddenCard?.lockScope).toBe('full_card');
    expect(
      (overriddenCard?.details as Record<string, unknown> | undefined)?.lastAuditOverride,
    ).toEqual(
      expect.objectContaining({
        runId: uiSummary.runId,
        reason: '作者拍板解锁调整沈照核心人设',
      }),
    );
    const archivalDec = doc.novel?.story_decisions?.find(
      (d) => d.id === uiRes.report?.storyDecisionId,
    );
    expect(archivalDec?.reason).toContain('作者拍板解锁调整沈照核心人设');
  });

  it('CR-wave6-2: enforces mutating workbench guard on deep_inquiry_apply and emits derived/field/setting targets', async () => {
    const projectDir = createTempProjectDir();
    seedRichProject(projectDir);
    const { summary } = seedCompletedRun(projectDir, 'run-wb-guard');

    // Missing nativeTurnReference must be rejected by toolExecution workbench guard
    await expect(
      handleToolExecute({
        toolId: 'deep_inquiry_apply',
        params: { runId: summary.runId, domainOverrides: { outline_v2: { main_goal: 'x' } } },
        projectDir,
        sessionId: 'leader-missing-ref',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(/workbench-effect-(native-operation|original)-required/);

    const targets = workbenchEffectTargets(
      'deep_inquiry_apply',
      {
        runId: summary.runId,
        domainOverrides: {
          outline_v2: {},
          episode_outlines: [{ episodeId: 'ep02', title: '第二集' }],
          scene_graph: {},
          asset_cards: { relationshipGraphActions: [] },
          promise_registry: {},
          story_decisions: {},
          chapterBrief: {},
          world_setting: {},
          overview: {},
          setting_md: [{ filePath: 'settings/guild-underground.md' }],
        },
      },
      projectDir,
    );
    expect(targets).toEqual(
      expect.arrayContaining([
        { domain: 'derived', id: `deep-inquiry:${summary.runId}` },
        { domain: 'field', id: 'outline' },
        { domain: 'field', id: 'episode_outlines' },
        { domain: 'field', id: 'scene_graph' },
        { domain: 'field', id: 'asset_cards' },
        { domain: 'field', id: 'relationship_graph' },
        { domain: 'field', id: 'promise_registry' },
        { domain: 'field', id: 'story_decisions' },
        { domain: 'field', id: 'creative_brief' },
        { domain: 'field', id: 'world_setting' },
        { domain: 'field', id: 'overview' },
        { domain: 'setting', id: 'guild-underground' },
      ]),
    );
  });

  it('CR-wave6-2: persists staleFields to field_metadata, differentiates same-ms archivalDecisionId, rejects bad relationshipGraphActions, and logs skipped unsupported candidates', async () => {
    const projectDir = createTempProjectDir();
    seedRichProject(projectDir);
    const { summary } = seedCompletedRun(projectDir, 'run-w62-direct');

    // 1. Unknown relationshipGraphActions op must fail loudly without touching disk
    const badRel = await executeDeepInquiryDirectApply({
      projectDir,
      params: {
        runId: summary.runId,
        selectedCandidateIds: [],
        domainOverrides: {
          asset_cards: {
            relationshipGraphActions: [{ op: 'delete_edge', edgeId: 'e1' }],
          },
        },
      },
    });
    expect(badRel.ok).toBe(false);
    expect(badRel.error).toContain('不支持的 relationship_graph action');

    // 2. Successful apply writes stale flags + maps world_setting/overview + generates distinct same-ms archivalDecisionId
    const candSettingId =
      getInquiryRunDetail({
        projectPath: projectDir,
        runId: summary.runId,
      }).applyPlanCandidates?.find((c) => c.targetKind === 'setting-md')?.candidateId ??
      'cand-setting-run-w62-';
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_760_000_000_000);
    let r1: Awaited<ReturnType<typeof executeDeepInquiryDirectApply>>;
    let r2: Awaited<ReturnType<typeof executeDeepInquiryDirectApply>>;
    try {
      r1 = await executeDeepInquiryDirectApply({
        projectDir,
        params: {
          runId: summary.runId,
          selectedCandidateIds: [candSettingId],
          domainOverrides: {
            world_setting: { summary: '星髓晶体在高温蒸汽下会失活' },
            overview: { main_goal: '查明矿工失踪案并守住矿井线', world_setting: '严寒北境矿城' },
          },
        },
      });
      r2 = await executeDeepInquiryDirectApply({
        projectDir,
        params: {
          runId: summary.runId,
          selectedCandidateIds: [candSettingId],
          domainOverrides: {
            story_decisions: {
              decisions: [
                {
                  id: 'dec-2',
                  summary: '补充第二条决议',
                  reason: '同毫秒幂等验证',
                  alternatives: ['暂缓'],
                  risk: '低风险',
                  status: 'decided',
                  source: 'workbench',
                },
              ],
            },
          },
        },
      });
    } finally {
      nowSpy.mockRestore();
    }

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1.report?.storyDecisionId).toBeTruthy();
    expect(r2.report?.storyDecisionId).toBeTruthy();
    expect(r1.report?.storyDecisionId).not.toBe(r2.report?.storyDecisionId);

    const docAfter = loadProject(projectDir)!;
    expect(docAfter.field_metadata?.outline?.stale).toBe(true);
    expect(docAfter.field_metadata?.episode_outlines?.stale).toBe(true);
    expect(docAfter.field_metadata?.scene_graph?.stale).toBe(true);
    expect(docAfter.field_metadata?.world_setting?.stale).toBe(false);
    expect(docAfter.outline_v2?.main_goal).toBe('查明矿工失踪案并守住矿井线');
  });

  it('CR-wave6-2: producerV2 buildCreativeFieldApplyTarget merges episode_outlines by id, honors sort_order, and deduplicates relationship_graph', () => {
    const projectDir = createTempProjectDir();
    seedRichProject(projectDir);
    const { summary } = seedCompletedRun(projectDir, 'run-w62-merge');
    const doc = loadProject(projectDir) as unknown as Record<string, unknown>;
    const existingEpisodes = (loadProject(projectDir)!.episode_outlines ?? []).map((e) => e.id);

    const epRes = buildCreativeFieldApplyTarget(
      {
        candidateId: 'c-ep',
        targetKind: 'creative-field',
        title: '新增集纲',
        targetLabel: 'episode_outlines',
        creativeField: 'episode_outlines',
        summary: '按 id 合并并按 sort_order 排序',
        markdownBody: '按 id 合并并按 sort_order 排序',
        structuredPayload: [
          {
            id: 'ep02',
            index: 2,
            title: '第二集：矿坑密谈',
            purpose: '推进矿工暗线',
            summary: '矿坑密谈',
            core_event: '达成地下盟约',
            hook: '密道塌方悬念',
            character_progressions: [],
            emotional_beats: [],
            pacing_beats: [],
            foreshadowing: [],
            payoffs: [],
            dependsOn: [],
            phase_ref: 'phase-1',
            status: 'planned',
          },
          {
            id: 'ep01',
            index: 0,
            title: '第一集：修订标题',
            purpose: '确立危机基调',
            summary: '风雪驿站初遇',
            core_event: '截获林渊密信',
            hook: '药瓶圣廷徽记',
            character_progressions: [],
            emotional_beats: [],
            pacing_beats: [],
            foreshadowing: [],
            payoffs: [],
            dependsOn: [],
            phase_ref: 'phase-1',
            status: 'planned',
          },
        ],
        sourceCardIds: [],
      },
      summary,
      doc,
      true,
    );
    expect(epRes.ok).toBe(true);
    if (epRes.ok && epRes.target.targetKind === 'creative-field') {
      const nextEps = (
        epRes.target.ops[0] as { action: 'set'; data: Array<{ id: string; title: string }> }
      ).data;
      expect(nextEps.map((e) => e.id)).toEqual(
        expect.arrayContaining([...existingEpisodes, 'ep02']),
      );
      expect(nextEps.find((e) => e.id === 'ep02')?.title).toBe('第二集：矿坑密谈');
    } else {
      throw new Error('expected creative-field target with ops[0].data');
    }

    const relRes = buildCreativeFieldApplyTarget(
      {
        candidateId: 'c-rel',
        targetKind: 'creative-field',
        title: '关系网去重',
        targetLabel: 'relationship_graph',
        creativeField: 'relationship_graph',
        summary: '按 id 去重节点与连边',
        markdownBody: '按 id 去重节点与连边',
        structuredPayload: {
          nodes: [
            { id: 'card-lin', assetCardId: 'card-lin', label: '林渊-A', type: 'character' },
            { id: 'card-lin', assetCardId: 'card-lin', label: '林渊-B', type: 'character' },
          ],
          edges: [
            { id: 'edge-1', from: 'card-lin', to: 'card-locked-full', relationType: 'alliance' },
            { id: 'edge-1', from: 'card-lin', to: 'card-locked-full', relationType: 'rivalry' },
          ],
        },
        sourceCardIds: [],
      },
      summary,
      doc,
      true,
    );
    expect(relRes.ok).toBe(true);
    if (relRes.ok && relRes.target.targetKind === 'creative-field') {
      const rel = (
        relRes.target.ops[0] as {
          action: 'set';
          data: {
            nodes: Array<{ id: string; label?: string }>;
            edges: Array<{ id: string; relationType?: string }>;
          };
        }
      ).data;
      expect(rel.nodes.filter((n) => n.id === 'card-lin')).toHaveLength(1);
      expect(rel.edges.filter((e) => e.id === 'edge-1')).toHaveLength(1);
    } else {
      throw new Error('expected relationship_graph creative-field target with ops[0].data');
    }
  });

  it('maintains 100% i18n key parity for deepCreative.v2.report between zh-CN and en-US and DualStyleReportReader references', () => {
    const repoRoot = path.resolve(__dirname, '../../../../..');
    const zhYaml = yaml.parse(
      readFileSync(
        path.join(repoRoot, 'apps/desktop/client/ui/src/shared/i18n/zh-CN/workbench.yaml'),
        'utf8',
      ),
    ) as { deepCreative: { v2: { report: Record<string, unknown> } } };
    const enYaml = yaml.parse(
      readFileSync(
        path.join(repoRoot, 'apps/desktop/client/ui/src/shared/i18n/en-US/workbench.yaml'),
        'utf8',
      ),
    ) as { deepCreative: { v2: { report: Record<string, unknown> } } };

    const zhKeys = Object.keys(zhYaml.deepCreative.v2.report).sort();
    const enKeys = Object.keys(enYaml.deepCreative.v2.report).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(zhYaml.deepCreative.v2.report.approvedAppliedBadge).toBe('已审定落盘 · 执行报告');
    expect(enYaml.deepCreative.v2.report.approvedAppliedBadge).toBe(
      'Approved & Applied · Execution Report',
    );

    const readerSrc = readFileSync(
      path.join(
        repoRoot,
        'apps/desktop/client/ui/src/features/deep-creative/v2/DualStyleReportReader.tsx',
      ),
      'utf8',
    );
    const addedKeys = [
      'approvedAppliedBadge',
      'landingReportToggleShow',
      'landingReportToggleHide',
      'landingReportSnapshotLabel',
      'landingReportAppliedAtLabel',
      'landingReportLockPolicyLabel',
      'landingReportFilePathLabel',
      'landingReportDecisionIdLabel',
      'landingReportDomainsHeading',
      'landingReportDiffHeading',
      'landingReportSkippedHeading',
      'landingReportErrorsHeading',
    ];
    for (const key of addedKeys) {
      expect(typeof zhYaml.deepCreative.v2.report[key]).toBe('string');
      expect(typeof enYaml.deepCreative.v2.report[key]).toBe('string');
      expect(readerSrc).toContain(`deepCreative.v2.report.${key}`);
    }
  });
});

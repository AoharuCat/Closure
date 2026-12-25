import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  settingMdActionSchema,
  type DeepInquiryRunSummary,
  type InquiryContradictionView,
  type InquiryDivergenceOptionView,
  type InquirySisterCardView,
} from '@closure/shared-contracts';
import { serializeAtlasDocument, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  type StoredApplyPlanCandidate,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import {
  buildInquiryApplyPlanCandidates,
  stageInquiryApplyPlan,
} from '../../main/runtime/deepInquiry/producerV2';
import {
  queryDeepInquiryAtlasContext,
  queryDeepInquiryCurvesContext,
} from '../../main/runtime/deepInquiry/novelContextTools';
import {
  disposeFixtureDirs,
  openAuthorHost,
} from '../researchAuthor/authorProposalAuthorityFixture';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'closure-inq-v2-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedCompletedRun(
  projectPath: string,
  runId = 'run-p02-verify-001',
): {
  summary: DeepInquiryRunSummary;
  cards: InquirySisterCardView[];
  contradictions: InquiryContradictionView[];
  divergenceOptions: InquiryDivergenceOptionView[];
} {
  const store = getDeepInquiryStore(projectPath);
  const nowMs = Date.now();
  const summaryInput: DeepInquiryRunSummary = {
    runId,
    projectPath,
    slug: '20261117-starfall',
    mode: 'research',
    title: '星髓法阵与林渊伪死推演',
    rootQuestion: '如何将星髓反重力代价与林渊伪死隐情衔接至第二集场景与细纲？',
    genrePreset: 'mystery-asymmetry',
    scalePreset: 'standard',
    status: 'completed',
    currentPhase: 'report',
    dualLoopRound: 1,
    activeSistersCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 1200,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: 'research/20261117-starfall',
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  };
  const created = store.insertRun({
    summary: summaryInput,
    config: {
      depth: 2,
      sisterParallel: 2,
      materialDocIds: [],
      asOfEpisodeId: 'ep02',
      povCharacterId: '林澈',
      budget: { unlimitedCeiling: true },
      roleModels: {},
    },
  });

  const cards: InquirySisterCardView[] = [
    {
      cardId: 'card-p02-1',
      runId,
      nodeId: 'node-p02-1',
      sisterId: 'lore-keeper',
      sisterPersona: '世界观考据员',
      question: '星髓提纯与反噬代价为何？',
      status: 'completed',
      summaryExcerpt: '星髓每次超载抽取都会加速持脉者左臂晶化，无法逆转。',
      updatedAtMs: nowMs,
    },
  ];
  const contradictions: InquiryContradictionView[] = [
    {
      contradictionId: 'ctr-p02-1',
      runId,
      nodeId: 'node-p02-1',
      category: 'subjective_cognition',
      severity: 'high',
      title: '林澈对兄长死因的误判',
      claimA: { text: '林澈以为兄长殉职于矿难爆炸' },
      claimB: { text: '林渊实为销毁禁术档案假死潜伏雾港' },
      nwmDomainHint: 'author_hidden_truth',
      recommendedDisposition: 'partition_cognition',
      authorRuling: {
        disposition: 'partition_cognition',
        note: '第二集严禁在林澈视角漏出兄长存活事实',
        decidedAtMs: Date.now(),
      },
    },
  ];
  const divergenceOptions: InquiryDivergenceOptionView[] = [
    {
      optionId: 'opt-a',
      title: '黑帆货运吨位矛盾引爆悬念',
      summary: '在雾港码头借旧账簿缺口让林澈起疑但不揭穿兄长身份。',
      pros: ['维持信息不对称张力'],
      cons: ['需补写旧账簿时间戳细节'],
      recommended: true,
    },
  ];

  const narrative = '# 推演总定稿\n\n星髓晶化代价与黑帆货单矛盾构成主线双引擎。';
  const candidates = buildInquiryApplyPlanCandidates({
    summary: created,
    cards,
    contradictions,
    divergenceOptions,
    narrativeReportMarkdown: narrative,
    asOfEpisodeId: 'ep02',
    selectedOptionIds: ['opt-a'],
    authorNote: '保留悬念钩子转入 ep02',
  });

  store.updateRun(runId, {
    status: 'completed',
    currentPhase: 'report',
    narrativeReportMarkdown: narrative,
    applyPlanCandidates: candidates,
  });

  return { summary: created, cards, contradictions, divergenceOptions };
}

afterEach(() => {
  vi.restoreAllMocks();
  closeAllDeepInquiryStores();
});

afterAll(async () => {
  closeAllDeepInquiryStores();
  await disposeFixtureDirs();
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows temp lock.
    }
  }
});

describe('P0-2 DeepInquiry v2 producerV2 & readonly context tools', () => {
  it('stages valid SettingMdAction (`op` not `action`) & structured outline_v2/episode_outlines/scene_graph/asset_cards/chapterBrief targets via real authorApplicationLane', async () => {
    const env = await openAuthorHost();
    try {
      const { summary } = seedCompletedRun(env.projectPath);
      const lane = env.authorLane();

      // 1. Fresh staging creates setting-md (`op: create_file`), asset-cards, outline (`outline_v2`), episode_outlines, scene_graph, creative_brief (chapterBrief), story-decision.
      const staged1 = await stageInquiryApplyPlan({
        projectPath: env.projectPath,
        runId: summary.runId,
      });
      expect(staged1.ok).toBe(true);
      expect(staged1.errors).toEqual([]);
      expect(staged1.applied).toEqual([]);
      expect(staged1.stagedCount).toBeGreaterThanOrEqual(6);
      expect(staged1.applicationId).toMatch(/^p\d+@v\d+$/);

      const stagedTargets = new Set(staged1.staged.map((s) => s.targetId));
      expect(stagedTargets.has('outline')).toBe(true);
      expect(stagedTargets.has('episode_outlines')).toBe(true);
      expect(stagedTargets.has('scene_graph')).toBe(true);
      expect(stagedTargets.has('creative_brief')).toBe(true);
      expect(stagedTargets.has('asset_cards')).toBe(true);
      expect(stagedTargets.has('story_decisions')).toBe(true);

      const proposalId = staged1.applicationId!.split('@')[0]!;
      const detail1 = await lane.detail(env.projectPath, proposalId);
      expect(detail1.status).toBe('accepted');
      if (detail1.status !== 'accepted') return;
      const proposalTargets = detail1.view.versions[0]!.targets;
      const settingTarget = proposalTargets.find((t) => t.targetKind === 'setting-md')!;
      expect(settingTarget).toBeDefined();
      expect(settingMdActionSchema.safeParse(settingTarget.ops[0]).success).toBe(true);
      expect((settingTarget.ops[0] as { op: string }).op).toBe('create_file');

      // 2. When target setting doc ALREADY exists on disk, producerV2 produces valid `insert_after` (`op` field) cleanly accepted by lane.
      const settingFileName = settingTarget.targetId.replace(/^settings\//, '');
      mkdirSync(path.join(env.projectPath, 'settings'), { recursive: true });
      writeFileSync(
        path.join(env.projectPath, 'settings', settingFileName),
        '# 已有世界设定\n\n雾港港口旧规。\n',
        'utf8',
      );
      const staged2 = await stageInquiryApplyPlan({
        projectPath: env.projectPath,
        runId: summary.runId,
        selectedCandidateIds: [`cand-setting-${summary.runId.slice(0, 8)}`],
      });
      expect(staged2.ok).toBe(true);
      const proposalId2 = staged2.applicationId!.split('@')[0]!;
      const detail2 = await lane.detail(env.projectPath, proposalId2);
      if (detail2.status !== 'accepted') throw new Error('detail2 rejected');
      const target2 = detail2.view.versions[0]!.targets[0]!;
      expect(target2.targetKind).toBe('setting-md');
      if (target2.targetKind !== 'setting-md') return;
      const ops2 = target2.ops as unknown[];
      expect(settingMdActionSchema.safeParse(ops2[0]).success).toBe(true);
      expect((ops2[0] as { op: string }).op).toBe('insert_after');
      expect(
        existsSync(path.join(env.projectPath, '.closure', 'inquiry', 'staged-applications')),
      ).toBe(false);
    } finally {
      await env.host.close();
    }
  });

  it('never swallows invalid targets, doubled setting paths, schema failures, or lane rejections into staged-applications with ok: true', async () => {
    const projectRoot = makeTempDir('closure-inq-honest-');
    saveProject(projectRoot, createEmptyProjectDocument('诚实失败校验工程', 'novel'));
    const store = getDeepInquiryStore(projectRoot);
    const runId = 'run-p02-error-honesty';
    const errNowMs = Date.now();
    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug: 'error-honesty',
        mode: 'research',
        title: '异常失败校验',
        rootQuestion: '测试',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/error-honesty',
        createdAtMs: errNowMs,
        updatedAtMs: errNowMs,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });

    // 1. Doubled prefix/suffix setting path (`settings/settings/foo.md.md`) & traversal MUST fail honestly without writing staged-applications
    const badCandidates: StoredApplyPlanCandidate[] = [
      {
        candidateId: 'cand-doubled-path',
        targetKind: 'setting-md',
        title: '非法双缀',
        targetLabel: 'settings/settings/foo.md.md',
        targetRelPath: 'settings/settings/foo.md.md',
        summary: '不应绕过',
        markdownBody: '正文',
        sourceCardIds: [],
      },
      {
        candidateId: 'cand-bad-outline',
        targetKind: 'creative-field',
        creativeField: 'outline_v2',
        title: '坏结构大纲',
        targetLabel: 'outline_v2',
        summary: '校验报错',
        markdownBody: '',
        structuredPayload: { phases: 'not-an-array' },
        sourceCardIds: [],
      },
    ];
    store.updateRun(runId, {
      status: 'completed',
      currentPhase: 'report',
      applyPlanCandidates: badCandidates,
    });

    const rBadPath = await stageInquiryApplyPlan({
      projectPath: projectRoot,
      runId,
      selectedCandidateIds: ['cand-doubled-path'],
    });
    expect(rBadPath.ok).toBe(false);
    expect(rBadPath.stagedCount).toBe(0);
    expect(rBadPath.applied).toEqual([]);
    expect(rBadPath.staged).toEqual([]);
    expect(rBadPath.errors.length).toBeGreaterThan(0);

    const rBadSchema = await stageInquiryApplyPlan({
      projectPath: projectRoot,
      runId,
      selectedCandidateIds: ['cand-bad-outline'],
    });
    expect(rBadSchema.ok).toBe(false);
    expect(rBadSchema.errors.length).toBeGreaterThan(0);

    const stageDir = path.join(projectRoot, '.closure', 'inquiry', 'staged-applications');
    expect(existsSync(stageDir) ? readdirSync(stageDir) : []).toEqual([]);

    // 2. When active host lane rejects or throws, do NOT fall back to staged-applications with ok: true
    const env = await openAuthorHost();
    try {
      const { summary } = seedCompletedRun(env.projectPath, 'run-lane-reject');
      const lane = env.authorLane();
      vi.spyOn(lane, 'stage').mockResolvedValueOnce({
        status: 'rejected',
        reason: 'forced-lane-reject',
      });

      const laneRejected = await stageInquiryApplyPlan({
        projectPath: env.projectPath,
        runId: summary.runId,
      });
      expect(laneRejected.ok).toBe(false);
      expect(laneRejected.stagedCount).toBe(0);
      expect(laneRejected.staged).toEqual([]);
      expect(laneRejected.errors.some((e) => e.includes('forced-lane-reject'))).toBe(true);
      const envStageDir = path.join(env.projectPath, '.closure', 'inquiry', 'staged-applications');
      expect(existsSync(envStageDir) ? readdirSync(envStageDir) : []).toEqual([]);
    } finally {
      await env.host.close();
    }
  });

  it('provides compact readonly atlas and growth/pacing/emotion curve queries with NWM/H-gate filtering', () => {
    const projectRoot = makeTempDir('closure-inq-ctx-');
    mkdirSync(path.join(projectRoot, 'maps'), { recursive: true });
    const atlasDoc: AtlasWorkspace = {
      schemaVersion: 1,
      projectId: 'proj-ctx',
      revision: 1,
      history: [],
      receipts: {},
      domains: {
        'dom-fog': {
          version: 1,
          domainId: 'dom-fog',
          title: '雾港区域',
          geometryKind: 'plane',
          dimension: 2,
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
          ruleRefs: [],
        },
      },
      frames: {},
      floors: {},
      objects: {
        'loc-harbor': {
          version: 1,
          objectId: 'loc-harbor',
          kind: 'landmark',
          title: '雾港三号码头',
          domainId: 'dom-fog',
          sourceRefs: [],
          adoption: 'adopted',
          properties: { summary: '走私黑帆夜间停泊点' },
        },
        'loc-vault': {
          version: 1,
          objectId: 'loc-vault',
          kind: 'room',
          title: '[作者底牌] 皇室地库',
          domainId: 'dom-fog',
          sourceRefs: [],
          adoption: 'adopted',
          properties: { visibility: 'author', summary: '林渊销毁档案所在' },
        },
      },
      connections: {
        'conn-1': {
          version: 1,
          connectionId: 'conn-1',
          from: { objectId: 'loc-harbor' },
          destination: { kind: 'object', objectId: 'loc-vault' },
          direction: 'forward',
          passageKind: 'path',
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      maps: {},
      layers: {},
      features: {},
      bindings: {},
      assets: {},
    };
    writeFileSync(
      path.join(projectRoot, 'maps', 'atlas.json'),
      serializeAtlasDocument(atlasDoc),
      'utf8',
    );

    const doc = createEmptyProjectDocument('图谱曲线工程', 'novel') as Record<string, unknown>;
    doc.growth_curve = [
      {
        character_id: '林澈',
        start_state: '怀疑矿难意外',
        end_state: '逼近黑帆真相',
        turning_points: [{ turning_point: '截获伪造货单', linked_episode_ids: ['ep01'] }],
      },
    ];
    doc.pacing_curve = {
      unit: 'episode',
      points: [
        { refId: 'ep01', intensity: 6 },
        { refId: 'ep02', intensity: 8 },
      ],
    };
    doc.emotion_curve = {
      unit: 'episode',
      points: [
        { refId: 'ep01', sceneMood: '压抑suspense' },
        { refId: 'ep05', sceneMood: '终章大白' },
      ],
    };
    saveProject(projectRoot, doc as never);

    const atlasCtx = queryDeepInquiryAtlasContext(projectRoot, { povCharacterId: '林澈' });
    expect(atlasCtx.items.some((i) => i.title.includes('雾港三号码头'))).toBe(true);
    expect(atlasCtx.items.some((i) => i.title.includes('皇室地库'))).toBe(false);
    expect(atlasCtx.isolatedCount).toBeGreaterThanOrEqual(1);

    const curvesCtx = queryDeepInquiryCurvesContext(projectRoot, {
      povCharacterId: '林澈',
      allowedChapterIds: ['ep01', 'ep02'],
    });
    expect(curvesCtx.items.some((i) => i.entryId === 'curve:growth:林澈')).toBe(true);
    expect(curvesCtx.items.some((i) => i.entryId === 'curve:pacing')).toBe(true);
    const emoItem = curvesCtx.items.find((i) => i.entryId === 'curve:emotion');
    expect(emoItem).toBeDefined();
    expect(emoItem?.excerpt).toContain('ep01');
    expect(emoItem?.excerpt).not.toContain('ep05');
  });
});

import { fixtureChapterTool } from './chapterToolFixture';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { z } from 'zod';
import type { SkillExecutorRef, ToolContext } from '../src/types';
import {
  PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX,
  PLAN_ESCALATION_OVERRIDE_HEADLINE,
  formatPlanReviewDimensionLabel,
} from '../src/tool/writeChapter/workflowContentDecision';
import { executeChapterChainAndDecide } from '../src/tool/writeChapter/workflowChainExecution';
import type { RunSnapshotSummary } from '../src/contracts/run';
import type { SessionState } from '../src/types';

// Story 3.7 WP2：write_chapter tool result metadata 的 Reader-Audit findings 结构化透传
// （design D5，additive——leader 文字呈现一字不动）。
//
// 验：
// a) escalate-pause（W1a 灰区裁决暂停）→ metadata.findings = { source:'reader-audit',
//    route:'escalate_user', chapterId, items } + 无 chapter_review 卡（裁决路径非 stage 审阅）
// b) escalate 呈现路径（completed+escalate 旧形态兼容）→ findings route='escalate_user' + 文字输出不变
// c) escalate 但 findings 空 → items: []（「已审核」锚点——UI 新鲜度门 D5b 按 chapterId 降级旧卡）
// d) 放手档 auto-trust accept（显式 opt-in 采信）→ findings 不透传（决策已定，跳过噪声——mirror 文字路径）
// e) stage pause → 不加 findings（ChapterReviewPanel 已结构化呈现 chapter_review，双源冗余）
// f) accept_as_truth 终态 → 无 findings（零回归）
// g) cap 超限 escalate-pause（W1a 链内产出）→ findings 透传
// h) escalate-pause 不传 chapterId → findings 无 chapterId 键（optional，mirror paused metadata 形态）
//
// mock skillExecutor.runChapterChain（控制 summary 返值）+ runAgentWithExplicitSystem（role-aware：
// director 空 entries / adjudicator 可控）。

vi.mock('../src/agent/session', () => ({
  getSession: vi.fn(),
  loadSession: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  addMessage: vi.fn(),
  updateStatus: vi.fn(),
  loadSessionMeta: vi.fn(),
}));

import { getSession } from '../src/agent/session';

const mockedGetSession = vi.mocked(getSession);

/** Story 3.5 之后采信权档位组合在 session 上（participationGear + trustAdjudication）。 */
function setSession(
  mode: 'readonly' | 'suggest' | 'auto' | undefined,
  gear?: 'smart' | 'steer' | 'balanced' | 'hands_off',
  trust?: boolean,
): void {
  if (mode === undefined) {
    mockedGetSession.mockReturnValue(undefined);
    return;
  }
  mockedGetSession.mockReturnValue({
    permissionMode: mode,
    ...(gear !== undefined ? { participationGear: gear } : {}),
    ...(trust !== undefined ? { trustAdjudication: trust } : {}),
  } as SessionState);
}

const FINDINGS = [
  {
    subClass: 'motivation',
    severity: 'warn' as const,
    quote: '主角突然决定进城',
    location: '句3',
    explanation: '前文未铺垫进城动机',
  },
];

/** valid adjudication JSON（parseAdjudication 硬要求：analysis + recommendation + ≥2 options）。 */
const ADJUDICATION_ACCEPT_JSON = JSON.stringify({
  analysis: '灰区整体可控，建议接受',
  recommendation: 'accept',
  recommendationReason: '缺陷不影响主线',
  options: [
    { label: '接受为真相', reason: '缺陷属风格层面' },
    { label: '改稿', reason: '补铺垫动机' },
  ],
});

describe('write_chapter Story 3.7 findings metadata 透传', () => {
  let projectPath = '';
  let runChapterChain: Mock<NonNullable<SkillExecutorRef['runChapterChain']>>;
  let runAgentWithExplicitSystem: Mock<NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>>;
  let adjudicatorContent: string;
  let ctx: ToolContext;

  beforeEach(async () => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-findings-'));
    runChapterChain = vi.fn<NonNullable<SkillExecutorRef['runChapterChain']>>();
    adjudicatorContent = '{}'; // 默认 parse 失败 → adjudication null（graceful 分支）
    runAgentWithExplicitSystem = vi.fn<NonNullable<SkillExecutorRef['runAgentWithExplicitSystem']>>(
      async (_sid, role) => {
        if (role === 'director-agent') {
          return {
            content: JSON.stringify({
              infoRelease: [],
              emotion: { points: [] },
              atomicEdits: null,
            }),
          };
        }
        if (role === 'revision-optimizer-agent') {
          return {
            content: JSON.stringify({
              change: { summary: '补强主角动机' },
              lockedItems: [],
              rationale: { source: 'audit-finding', note: 'auto_revise route decision' },
              provenance: { rawUserInstruction: '据审核发现修订', compilerNote: 'A-trigger' },
            }),
          };
        }
        if (role === 'adjudicator-agent') {
          return { content: adjudicatorContent };
        }
        return { content: '{}' };
      },
    );
    // This metadata unit fixture has no registered world database. Exercise the
    // production read/provenance consumer with the shell's explicit absence result.
    const { registry } = await import('../src/tool/registry');
    registry.__clearForTest();
    registry.register({
      id: 'build_world_snapshot',
      description: 'Read the isolated fixture world source',
      parameters: z.object({ projection: z.enum(['state', 'cognition', 'presence']) }),
      execute: async (_params, context) => {
        expect(context.projectPath).toBe(projectPath);
        return {
          title: 'build_world_snapshot',
          output: '',
          metadata: { ok: false, reason: 'project_not_registered' },
        };
      },
    });
    const prepareChapterOperation: NonNullable<
      SkillExecutorRef['prepareChapterOperation']
    > = async (sessionId, artifacts, control) => {
      expect(sessionId).toBe('leader-session-1');
      expect(control.basis).toEqual({
        version: 1,
        project: JSON.parse(readFileSync(path.join(projectPath, 'project.yaml'), 'utf8')),
        style: { state: 'absent' },
        world: { state: 'absent' },
        priorChapters: [],
      });
      expect(artifacts.native_chapter_source_basis).toEqual(control.basis);
    };
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: {
        runChapterChain,
        runSubagent: vi.fn(),
        executeSkillByName: vi.fn(),
        runAgentWithExplicitSystem,
        prepareChapterOperation: vi.fn(prepareChapterOperation),
      },
    };
    mockedGetSession.mockReset();
  });

  afterEach(() => {
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  function writeReadyProject(): void {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        meta: {
          id: 'proj-1',
          name: 'demo',
          type: 'novel',
          version: 1,
          created_at: '2026-07-31T00:00:00Z',
          updated_at: '2026-07-31T00:00:00Z',
        },
        creative_brief: { genre: '都市奇幻', genre_tags: ['都市'] },
        world_setting: { premise: '灵气复苏都市' },
        asset_cards: [
          {
            id: 'char-1',
            type: 'character',
            name: '林动',
            tier: 'core',
            summary: '坚韧少年',
            narrative: { storyFunction: '主角' },
            desireAndBottomline: { coreDesire: '变强' },
            personality: { coreTraits: ['坚韧'] },
          },
        ],
        scene_graph: {
          nodes: [
            { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
          ],
          edges: [],
          lines: [],
        },
        promise_registry: { promises: [], beats: [], version: 0 },
        episode_outlines: [{ id: 'ep1', index: 0, title: '开篇' }],
      }),
      'utf8',
    );
  }

  function makeEscalateSummary(withFindings = true): RunSnapshotSummary {
    return {
      status: 'completed',
      routeDecision: { decision: 'escalate_user', reason: '灰区难断' },
      ...(withFindings ? { escalateFindings: FINDINGS } : {}),
      errors: [],
    };
  }

  /** W1a escalate-pause summary（chainRunner 灰区暂停形态——非 stage pause）。 */
  function makeEscalatePauseSummary(): RunSnapshotSummary {
    return {
      status: 'paused',
      escalatePause: true,
      routeDecision: { decision: 'escalate_user', reason: '灰区难断' },
      escalateFindings: FINDINGS,
      errors: [],
    };
  }

  function makeAcceptSummary(): RunSnapshotSummary {
    return {
      status: 'completed',
      routeDecision: { decision: 'accept_as_truth', reason: '通过' },
      errors: [],
    };
  }

  function makePausedEscalateSummary(): RunSnapshotSummary {
    return {
      status: 'paused',
      pausedStage: 'draft',
      draftContent: '正文草稿',
      routeDecision: { decision: 'escalate_user', reason: '灰区难断' },
      escalateFindings: FINDINGS,
      errors: [],
    };
  }

  // ─── a) W1a：escalate-pause（灰区裁决暂停）→ findings 透传（裁决 UI 消费面）───

  it('suggest mode + escalate-pause → metadata.findings 透传 + workbench-chapter-draft（escalate-pause ≠ stage pause）', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeEscalatePauseSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterId: 'ch-7', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const meta = result.metadata as {
      type?: string;
      findings?: { source: string; route: string; chapterId?: string; items: unknown[] };
    };
    expect(meta.type).toBe('workbench-chapter-draft');
    expect(meta.findings).toEqual({
      source: 'reader-audit',
      route: 'escalate_user',
      chapterId: 'ch-7',
      items: FINDINGS,
    });
    expect(result.output).toContain('审读问题（仅供当前作者决断）');
    expect(result.output).toContain('不自动落盘、续跑或选择裁决建议');
  });

  it('escalate-pause 不传 chapterId → findings 无 chapterId 键（optional，mirror paused metadata 形态）', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeEscalatePauseSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const meta = result.metadata as { findings?: Record<string, unknown> };
    expect(meta.findings).toBeDefined();
    expect(meta.findings).not.toHaveProperty('chapterId');
  });

  // ─── b) escalate 呈现路径 ───

  it('suggest mode + escalate → metadata.findings route=escalate_user + 作者决断文案保留', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeEscalateSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterId: 'ch-8', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const meta = result.metadata as {
      findings?: { source: string; route: string; chapterId?: string; items: unknown[] };
    };
    expect(meta.findings).toEqual({
      source: 'reader-audit',
      route: 'escalate_user',
      chapterId: 'ch-8',
      items: FINDINGS,
    });
    expect(result.output).toContain('status: completed');
    expect(result.output).toContain('route: escalate_user — 灰区难断');
    expect(result.output).toContain(FINDINGS[0].quote);
    expect(result.output).toContain(
      '裁决器参考分析暂不可用；原始问题与候选仍保留，不自动采信或重跑。',
    );
    expect(result.output).toContain('灰区内容问题尚需作者决断；完整候选保留，尚未落盘');
  });

  // ─── c) escalate 空 findings ───

  it('escalate 但 escalateFindings 缺省 → items: []（「已审核」锚点，非 undefined）', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeEscalateSummary(false));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const meta = result.metadata as { findings?: { items: unknown[] } };
    expect(meta.findings).toBeDefined();
    expect(meta.findings!.items).toEqual([]);
  });

  // ─── d) 放手档/trust 设置也不自动采信（当前作者始终拥有内容裁决权）───

  it('auto + hands_off + trust + 裁决器 accept → 不自动采信，仍保留 findings 与参考分析供作者决断', async () => {
    writeReadyProject();
    setSession('auto', 'hands_off', true);
    adjudicatorContent = ADJUDICATION_ACCEPT_JSON;
    runChapterChain.mockResolvedValueOnce(makeEscalateSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const meta = result.metadata as {
      type?: string;
      findings?: { route: string; items: unknown[] };
    };
    expect(meta.type).toBe('workbench-chapter-draft');
    expect(meta.findings).toEqual({
      source: 'reader-audit',
      route: 'escalate_user',
      items: FINDINGS,
    });
    expect(result.output).toContain('裁决器参考分析');
    expect(result.output).toContain('不自动落盘、续跑或选择裁决建议');
    expect(result.output).not.toContain('【全自动采信】');
  });

  // ─── e) paused 不加 ───

  it('stage pause（即便携带 escalate routeDecision）→ metadata.type=workbench-chapter-draft 且无 findings（避免双源冗余）', async () => {
    writeReadyProject();
    setSession('readonly');
    runChapterChain.mockResolvedValueOnce(makePausedEscalateSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const meta = result.metadata as {
      type?: string;
      stage?: string;
      readonly?: boolean;
      findings?: unknown;
    };
    expect(meta.type).toBe('workbench-chapter-draft');
    expect(meta.stage).toBe('draft');
    expect(meta.readonly).toBe(true);
    expect(meta.findings).toBeUndefined();
  });

  // ─── f) accept 终态零回归 ───

  it('accept_as_truth → 无 findings metadata（终态零回归）', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeAcceptSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const meta = result.metadata as { findings?: unknown };
    expect(meta.findings).toBeUndefined();
  });

  // ─── g) W1a：cap 超限 escalate-pause（链内 cap 防御直达入口层，leader 兜底循环退役）───

  it('cap 超限强制 escalate-pause（chainRunner 产）→ findings 透传（escalateFindings 链内已抽）', async () => {
    writeReadyProject();
    setSession('auto');
    runChapterChain.mockResolvedValue(makeEscalatePauseSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const meta = result.metadata as {
      findings?: { route: string; items: unknown[] };
      summary?: RunSnapshotSummary;
    };
    expect(meta.summary?.routeDecision?.decision).toBe('escalate_user');
    expect(meta.findings).toBeDefined();
    expect(meta.findings!.route).toBe('escalate_user');
    expect(meta.findings!.items).toEqual(FINDINGS);
  });

  function setupPlanOverride(
    qualifyImpl: ReturnType<typeof vi.fn>,
    landImpl?: ReturnType<typeof vi.fn>,
  ) {
    const register = vi.fn(async () => ({
      kind: 'candidate' as const,
      index: PLAN_ESCALATION_OVERRIDE_CANDIDATE_INDEX,
      text: PLAN_ESCALATION_OVERRIDE_HEADLINE,
    }));
    ctx.questionChannel = { register };
    ctx.skillExecutor = {
      ...ctx.skillExecutor!,
      qualifyChapterLanding: qualifyImpl,
      ...(landImpl ? { landChapterCandidate: landImpl } : {}),
    };
    return register;
  }

  const makePlanPause = (runId: string, findings: Array<{ dimension: string; note: string }>) => ({
    runId,
    status: 'paused',
    escalatePause: true as const,
    errors: [] as string[],
    planEscalate: {
      verdict: 'escalate' as const,
      loopLabel: 'plan' as const,
      summary: '写前规划存在冲突',
      findings: findings.map((f) => ({ ...f, severity: 'hard' as const, grounding: 'brief' })),
    },
  });

  it('maps English plan review dimensions to plain Chinese, separates CommonMark paragraph with \\n\\n, and lets option 3 resume directly into drafting & landing', async () => {
    const dimPairs =
      'red-line:红线约束,info-gap-control:信息差控制,drama-quality:戏剧张力,premise-compliance:设定契合,pacing-budget:节奏控制,pacing:节奏控制,character-voice:角色声线,voice:角色声线,book-fit:全书契合,writability:可写性';
    for (const entry of dimPairs.split(',')) {
      const [raw, zh] = entry.split(':');
      expect(formatPlanReviewDimensionLabel(raw!)).toBe(zh);
    }

    writeReadyProject();
    setSession('execution');
    runChapterChain
      .mockResolvedValueOnce(
        makePlanPause('run-plan-pause-1', [
          { dimension: 'red-line', note: '提前暴露秘密' },
          { dimension: 'info-gap-control', note: '视角边界冲突' },
        ]),
      )
      .mockResolvedValueOnce({
        runId: 'run-resumed-writer-2',
        status: 'completed',
        draftTitle: '第7章',
        draftWordCount: 3200,
        draftText: '作者显式放行后产出的第七章正文。',
        routeDecision: { decision: 'accept_as_truth', reason: '终稿通过' },
        chapter_accept: {
          chapterId: 'ch_007',
          runId: 'run-resumed-writer-2',
          candidate: { title: '第7章', content: '作者显式放行后产出的第七章正文。' },
        },
        errors: [],
      });

    const qualify = vi.fn(async () => true);
    const land = vi.fn(async () => ({
      title: 'accept_chapter_candidate',
      output: '已落盘 ch_007',
      metadata: { type: 'workbench-chapter-landed', applied: true, chapterId: 'ch_007' },
    }));
    const register = setupPlanOverride(qualify, land);
    const result = await (await fixtureChapterTool()).execute(
      { episodeId: 'ep1', chapterId: 'ch_007', chapterBrief: { goal: '推进第7章' } },
      ctx,
    );

    const q = (register.mock.calls[0] as unknown[])[1] as {
      question: string;
      candidates: Array<{ headline: string }>;
    };
    expect(q.question).toContain('红线约束：提前暴露秘密');
    expect(q.question).toContain('信息差控制：视角边界冲突');
    expect(q.question).not.toMatch(/red-line：|info-gap-control：/);
    expect(q.question).toContain(
      '\n\n请确认按审阅意见修正规划后继续写、先讨论规划冲突，或直接按当前规划开写。',
    );
    expect(q.candidates.map((c) => c.headline)).toEqual([
      '按审阅意见修正规划并继续写',
      '先讨论规划冲突，暂不开写',
      '我已知晓冲突，直接按当前规划开写',
    ]);
    expect(runChapterChain).toHaveBeenCalledTimes(2);
    expect(runChapterChain.mock.calls[1]?.[2]?.resume).toMatchObject({
      fromSnapshot: true,
      planOverrideAck: {
        planOverrideAcknowledged: true,
        source: 'plan-escalation',
        priorRunId: 'run-plan-pause-1',
        episodeId: 'ep1',
      },
    });
    expect(qualify).toHaveBeenCalledTimes(2);
    expect(land).toHaveBeenCalledTimes(1);
    expect(result.metadata).toMatchObject({
      type: 'workbench-chapter-landed',
      applied: true,
      planReviewOverriddenByAuthor: true,
      authorContentDecision: {
        kind: 'candidate',
        index: 2,
        text: PLAN_ESCALATION_OVERRIDE_HEADLINE,
      },
    });
  });

  it('refuses option 3 resume fail-closed when execution authority was revoked or qualifier is absent during deliberation', async () => {
    writeReadyProject();
    setSession('execution');
    runChapterChain.mockResolvedValueOnce(
      makePlanPause('run-plan-pause-revoked', [{ dimension: 'red-line', note: '冲突' }]),
    );
    setupPlanOverride(vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false));
    const result = await (await fixtureChapterTool()).execute(
      { episodeId: 'ep1', chapterId: 'ch_007', chapterBrief: { goal: '推进第7章' } },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(result.metadata?.planReviewOverriddenByAuthor).toBeUndefined();
    expect(result.metadata?.type).toBe('workbench-chapter-draft');

    // Missing qualifyChapterLanding at resume time must also fail closed (never default to true).
    runChapterChain.mockClear();
    runChapterChain.mockResolvedValueOnce(
      makePlanPause('run-plan-pause-no-qualifier', [{ dimension: 'red-line', note: '冲突' }]),
    );
    const register = setupPlanOverride(vi.fn());
    const directCtx: ToolContext = {
      ...ctx,
      nativeTurnReference: { sessionId: 'leader-session-1', originalRequestId: 'req-1' },
      skillExecutor: { ...ctx.skillExecutor!, qualifyChapterLanding: undefined },
    };
    const missingQualifyOutcome = await executeChapterChainAndDecide({
      params: { episodeId: 'ep1', chapterId: 'ch_007', chapterBrief: { goal: '推进第7章' } },
      ctx: directCtx,
      project: {
        episode_outlines: [{ id: 'ep1', index: 0, title: '开篇' }],
        novelChapters: [],
      } as never,
      initialArtifacts: {},
      gateState: { executionLanding: true, landingTarget: 'ch_007', advisoryWarnings: [] },
      control: () => ({}),
    });
    expect(register).toHaveBeenCalledTimes(1);
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(missingQualifyOutcome.planReviewOverriddenByAuthor).toBeUndefined();
    expect(missingQualifyOutcome.summary.status).toBe('paused');
  });
});

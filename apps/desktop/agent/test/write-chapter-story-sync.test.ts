import { fixtureChapterTool } from './chapterToolFixture';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/types';
import type { RunSnapshotSummary } from '../src/contracts/run';
import type { SessionState } from '../src/types';

// Story 2.2 WP-E：write_chapter route 终态 story-sync 反哺 applier 单测（design §5.5.2）。
//
// mock skillExecutor.runChapterChain（summary 携 storySync deliverable）+ runAgentWithExplicitSystem
// （role-aware：director 空 / adjudicator 可控）+ registry story_sync_apply mock tool
// （动态注册，mirror write-chapter-feedback-ledger registerFeedbackReadTool 模式）。验：
// (a) accept + suggest → story_sync_apply 调用不带 autoApply → envelope 组挂 metadata.storySyncPatches + 文案行；
// (b) accept + auto → 调用带 autoApply:true → applied 文案 + 不挂 storySyncPatches；
// (c) auto + 超 cap（9 条）→ 强制人审（调用不带 autoApply）+ 文案注明原因；
// (d) escalate 采信续跑完成（completed + escalate_user，W3：「随裁决材料」路径退役）→ 按档位分流
//     （E9 在裁决 accept 续跑后对终稿提取——链 completed 即裁决已采信，反哺与 accept 同路）；
// (e) 空 patches / 无 storySync → 零痕迹（不调工具、不挂 metadata、不添行）；
// (f) 工具未注册 → 不崩 tool，文案告知补丁未呈现（永不静默数据丢失）；
// (g) summarizeRunSnapshot deliverable 豁免：终态抽 story.sync（空 patches 不抽 / auto_revise 不抽）。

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

function setSession(
  mode: 'readonly' | 'suggest' | 'auto' | 'discussion' | 'execution' | undefined,
): void {
  if (mode === undefined) {
    mockedGetSession.mockReturnValue(undefined);
    return;
  }
  mockedGetSession.mockReturnValue({ permissionMode: mode } as SessionState);
}

/** 放手档 session（hands_off + trustAdjudication）。 */
function setHandsOffSession(
  mode: 'readonly' | 'suggest' | 'auto' | 'discussion' | 'execution',
): void {
  mockedGetSession.mockReturnValue({
    permissionMode: mode,
    participationGear: 'hands_off',
    trustAdjudication: true,
  } as SessionState);
}

/** 一条合法 asset_cards merge patch（story-sync 输出形态）。 */
function makePatch(field: string, version = 2) {
  return {
    field,
    action: 'merge' as const,
    data:
      field === 'asset_cards'
        ? { id: 'card-9', type: 'faction', name: '天机阁' }
        : { premise: '灵气复苏（修订）' },
    fieldVersion: version,
    generatedBy: 'story-sync-agent',
  };
}

describe('write_chapter story-sync 反哺 applier（Story 2.2 WP-E）', () => {
  let projectPath = '';
  let runChapterChain: ReturnType<typeof vi.fn>;
  let runAgentWithExplicitSystem: ReturnType<typeof vi.fn>;
  let ctx: ToolContext;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-storysync-'));
    runChapterChain = vi.fn();
    runAgentWithExplicitSystem = vi.fn(async (_sid: string, role: string) => {
      if (role === 'director-agent')
        return { content: JSON.stringify({ infoRelease: [], emotionPoints: [] }) };
      return { content: '{}' };
    });
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: {
        runChapterChain,
        runSubagent: vi.fn(),
        executeSkillByName: vi.fn(),
        runAgentWithExplicitSystem,
      },
    };
    mockedGetSession.mockReset();
    setSession('suggest');
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        meta: {
          id: 'proj-1',
          name: 'demo',
          type: 'novel',
          version: 1,
          created_at: '2026-08-16T00:00:00Z',
          updated_at: '2026-08-16T00:00:00Z',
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
  });

  afterEach(() => {
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  function makeAcceptSummary(patches?: unknown[]): RunSnapshotSummary {
    return {
      status: 'completed',
      routeDecision: { decision: 'accept_as_truth', reason: '通过' },
      ...(patches
        ? {
            storySync: {
              runId: 'run_1',
              chapterId: 'ch_7',
              summary: '提取新实体',
              patches: patches as RunSnapshotSummary['storySync'] extends undefined
                ? never
                : NonNullable<RunSnapshotSummary['storySync']>['patches'],
            },
          }
        : {}),
      errors: [],
    };
  }

  function makeEscalateSummary(patches: unknown[]): RunSnapshotSummary {
    return {
      status: 'completed',
      routeDecision: { decision: 'escalate_user', reason: '灰区难断' },
      storySync: {
        runId: 'run_1',
        chapterId: 'ch_7',
        summary: '提取新实体',
        patches: patches as never,
      },
      errors: [],
    };
  }

  /** 动态注册 mock story_sync_apply tool（mirror registerFeedbackReadTool 模式）。 */
  async function registerStorySyncTool(result: {
    applied?: boolean;
    patches?: Array<{
      type: 'field_patch';
      field: string;
      action: string;
      data: unknown;
      fieldVersion?: number;
    }>;
    appliedFields?: string[];
    skipped?: Array<{ field: string; reason: string }>;
  }): Promise<ReturnType<typeof vi.fn>> {
    const { registry } = await import('../src/tool/registry');
    const execute = vi.fn().mockResolvedValue({
      title: 'story_sync_apply: mock',
      output: 'mock',
      metadata: { ok: true, ...result },
    });
    registry.register({
      id: 'story_sync_apply',
      description: 'mock',
      parameters: z.object({}),
      execute,
    });
    return execute;
  }

  // ─── a) accept + suggest → 原生草稿保留（不自动派发落盘）───

  it('accept + suggest → storySync 保留为原生草稿（storySyncDraftDescriptions + stage=draft）', async () => {
    runChapterChain.mockResolvedValueOnce(
      makeAcceptSummary([makePatch('asset_cards'), makePatch('world_setting')]),
    );
    const applyChapterStorySync = vi.fn();
    ctx.skillExecutor!.applyChapterStorySync = applyChapterStorySync;
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterId: 'ch-7', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(applyChapterStorySync).not.toHaveBeenCalled();
    const meta = result.metadata as {
      storySyncDraftDescriptions?: Array<{ field: string }>;
      storySyncStage?: { state: string; runId: string; stage: string; reason?: string };
    };
    expect(meta.storySyncDraftDescriptions).toHaveLength(2);
    expect(meta.storySyncDraftDescriptions!.map((e) => e.field)).toEqual([
      'asset_cards',
      'world_setting',
    ]);
    expect(meta.storySyncStage).toMatchObject({
      state: 'draft',
      runId: 'run_1',
      stage: 'story-sync',
    });
    expect(result.output).toContain('正文反哺');
    expect(result.output).toContain('原生草稿');
  });

  // ─── b) accept + execution → 经 applyChapterStorySync 派发并确认回执 ───

  it('accept + execution → 调 applyChapterStorySync 并以 confirmed 回执确认', async () => {
    setSession('execution');
    runChapterChain.mockResolvedValueOnce(makeAcceptSummary([makePatch('asset_cards')]));
    const applyChapterStorySync = vi.fn().mockResolvedValue({
      title: 'story_sync_apply',
      output: '已更新 asset_cards',
      metadata: { ok: true, applied: true, nativeLeafDisposition: { status: 'confirmed' } },
    });
    ctx.skillExecutor!.applyChapterStorySync = applyChapterStorySync;
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(applyChapterStorySync).toHaveBeenCalledTimes(1);
    const meta = result.metadata as {
      storySyncDraftDescriptions?: Array<{ field: string }>;
      storySyncStage?: { state: string; runId: string; stage: string };
    };
    expect(meta.storySyncDraftDescriptions).toHaveLength(1);
    expect(meta.storySyncStage).toMatchObject({
      state: 'confirmed',
      runId: 'run_1',
      stage: 'story-sync',
    });
    expect(result.output).toContain('正文反哺阶段已由本次原生效果回执确认');
  });

  // ─── c) execution + 超 cap → 保留草稿不自动派发 ───

  it('execution + 9 条补丁（超 cap 8）→ 保留原生草稿（不自动派发）+ 文案注明上限', async () => {
    setSession('execution');
    const patches = Array.from({ length: 9 }, () => makePatch('world_setting'));
    runChapterChain.mockResolvedValueOnce(makeAcceptSummary(patches));
    const applyChapterStorySync = vi.fn();
    ctx.skillExecutor!.applyChapterStorySync = applyChapterStorySync;
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(applyChapterStorySync).not.toHaveBeenCalled();
    expect(result.output).toContain('超过单次 8 条的既有落盘上限');
    const meta = result.metadata as {
      storySyncDraftDescriptions?: unknown[];
      storySyncStage?: { state: string };
    };
    expect(meta.storySyncDraftDescriptions).toHaveLength(9);
    expect(meta.storySyncStage?.state).toBe('draft');
  });

  // ─── d) escalate_user → 内容决断未完成，storySync 保留原生草稿 ───

  it('escalate_user（suggest）→ 内容决断尚未完成，保留原生草稿且不派发落盘', async () => {
    runChapterChain.mockResolvedValueOnce(makeEscalateSummary([makePatch('asset_cards')]));
    const applyChapterStorySync = vi.fn();
    ctx.skillExecutor!.applyChapterStorySync = applyChapterStorySync;
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(applyChapterStorySync).not.toHaveBeenCalled();
    const meta = result.metadata as {
      storySyncDraftDescriptions?: Array<{ field: string }>;
      storySyncStage?: { state: string; reason?: string };
    };
    expect(meta.storySyncDraftDescriptions).toHaveLength(1);
    expect(meta.storySyncStage).toMatchObject({ state: 'draft', reason: '内容决断尚未完成' });
    expect(result.output).toContain('正文反哺');
    expect(result.output).toContain('内容决断尚未完成');
  });

  it('escalate_user（execution / auto）→ 仍需作者完成内容决断，不自动派发落盘', async () => {
    setSession('execution');
    runChapterChain.mockResolvedValueOnce(makeEscalateSummary([makePatch('asset_cards')]));
    const applyChapterStorySync = vi.fn();
    ctx.skillExecutor!.applyChapterStorySync = applyChapterStorySync;
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(applyChapterStorySync).not.toHaveBeenCalled();
    const meta = result.metadata as {
      storySyncDraftDescriptions?: unknown[];
      storySyncStage?: { state: string; reason?: string };
    };
    expect(meta.storySyncDraftDescriptions).toHaveLength(1);
    expect(meta.storySyncStage).toMatchObject({ state: 'draft', reason: '内容决断尚未完成' });
    expect(result.output).toContain('内容决断尚未完成');
  });

  it('escalate + hands_off + trust（不自动采信）→ storySync 保留原生草稿，不静默丢弃也不自动落盘', async () => {
    setHandsOffSession('suggest');
    runChapterChain.mockResolvedValueOnce({
      ...makeEscalateSummary([makePatch('asset_cards')]),
      escalateFindings: [{ severity: 'warn', quote: 'q', location: 'l', explanation: 'e' }],
    });
    runAgentWithExplicitSystem.mockImplementation(async (_sid: string, role: string) => {
      if (role === 'adjudicator-agent') {
        return {
          content: JSON.stringify({
            analysis: '正文偏离计划但更符合角色弧',
            recommendation: 'accept',
            recommendationReason: '正文比计划好',
            options: [
              { label: '接受为真相', reason: '保正文' },
              { label: '改稿', reason: '回计划' },
            ],
          }),
        };
      }
      if (role === 'director-agent')
        return { content: JSON.stringify({ infoRelease: [], emotionPoints: [] }) };
      return { content: '{}' };
    });
    const applyChapterStorySync = vi.fn();
    ctx.skillExecutor!.applyChapterStorySync = applyChapterStorySync;
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(applyChapterStorySync).not.toHaveBeenCalled();
    const meta = result.metadata as {
      storySyncDraftDescriptions?: Array<{ field: string }>;
      storySyncStage?: { state: string; reason?: string };
    };
    expect(meta.storySyncDraftDescriptions).toHaveLength(1);
    expect(meta.storySyncStage).toMatchObject({ state: 'draft', reason: '内容决断尚未完成' });
    expect(result.output).toContain('正文反哺');
  });

  // ─── e) 空 patches → 零痕迹 ───

  it('accept 但 storySync 空 patches → 不调工具 / 不挂 metadata / 无反哺文案（零痕迹）', async () => {
    runChapterChain.mockResolvedValueOnce(makeAcceptSummary([]));
    const execute = await registerStorySyncTool({ applied: true });
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(execute).not.toHaveBeenCalled();
    const meta = result.metadata as {
      storySyncDraftDescriptions?: unknown;
      storySyncStage?: unknown;
    };
    expect(meta.storySyncDraftDescriptions).toBeUndefined();
    expect(meta.storySyncStage).toBeUndefined();
    expect(result.output).not.toContain('正文反哺');
  });

  it('auto_revise（非终态）→ 保留原生草稿（内容决断尚未完成）且不派发落盘', async () => {
    runChapterChain.mockResolvedValueOnce({
      status: 'auto_revise_pending',
      routeDecision: { decision: 'auto_revise', reason: '需修订' },
      storySync: {
        runId: 'run_1',
        chapterId: 'ch_7',
        summary: '提取',
        patches: [makePatch('asset_cards')] as never,
      },
      errors: [],
    } as RunSnapshotSummary);
    const applyChapterStorySync = vi.fn();
    ctx.skillExecutor!.applyChapterStorySync = applyChapterStorySync;
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(applyChapterStorySync).not.toHaveBeenCalled();
    const meta = result.metadata as { storySyncStage?: { state: string; reason?: string } };
    expect(meta.storySyncStage).toMatchObject({ state: 'draft', reason: '内容决断尚未完成' });
  });

  // ─── f) 阶段端口缺失 → 保留原生草稿并告知原因 ───

  it('accept + execution 但 applyChapterStorySync 不可用 → 不崩 tool，保留原生草稿并告知端口不可用', async () => {
    setSession('execution');
    runChapterChain.mockResolvedValueOnce(makeAcceptSummary([makePatch('asset_cards')]));
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('阶段端口不可用');
    const meta = result.metadata as {
      storySyncDraftDescriptions?: unknown[];
      storySyncStage?: { state: string; reason?: string };
    };
    expect(meta.storySyncDraftDescriptions).toHaveLength(1);
    expect(meta.storySyncStage).toMatchObject({
      state: 'draft',
      reason: '准确原生章节来源或阶段端口不可用',
    });
  });
});

// ─── summarizeRunSnapshot deliverable 豁免（Story 2.2 WP-E，终态抽 story.sync）───

describe('summarizeRunSnapshot storySync 豁免（Story 2.2 WP-E）', () => {
  it('route=accept_as_truth + story.sync 非空 patches → summary.storySync 透传', async () => {
    const { summarizeRunSnapshot } = await import('../src/runtime/chainRunner');
    const summary = summarizeRunSnapshot({
      status: 'completed',
      currentNodeId: null,
      projectPath: '/p',
      completedNodes: [],
      pendingNodes: [],
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      errors: [],
      artifacts: {
        route_decision: { decision: 'accept_as_truth', reason: '通过' },
        'story.sync': {
          runId: 'run_1',
          chapterId: 'ch_7',
          summary: '提取新实体',
          patches: [makePatch('asset_cards')],
        },
      },
    });
    expect(summary.storySync).toBeDefined();
    expect(summary.storySync!.patches).toHaveLength(1);
  });

  it('空 patches → 不抽（零痕迹，summary 不带空载荷）', async () => {
    const { summarizeRunSnapshot } = await import('../src/runtime/chainRunner');
    const summary = summarizeRunSnapshot({
      status: 'completed',
      currentNodeId: null,
      projectPath: '/p',
      completedNodes: [],
      pendingNodes: [],
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      errors: [],
      artifacts: {
        route_decision: { decision: 'accept_as_truth', reason: '通过' },
        'story.sync': { runId: 'run_1', chapterId: 'ch_7', summary: '无可提取', patches: [] },
      },
    });
    expect(summary.storySync).toBeUndefined();
  });

  it('route=auto_revise（非终态）→ 不抽（E9 在终稿后一次跑，环内中间轮零提取）', async () => {
    const { summarizeRunSnapshot } = await import('../src/runtime/chainRunner');
    const summary = summarizeRunSnapshot({
      status: 'auto_revise_pending',
      currentNodeId: 'route-agent',
      projectPath: '/p',
      completedNodes: [],
      pendingNodes: [],
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      errors: [],
      artifacts: {
        route_decision: { decision: 'auto_revise', reason: '需修订' },
        'story.sync': {
          runId: 'run_1',
          chapterId: 'ch_7',
          summary: '提取',
          patches: [makePatch('asset_cards')],
        },
      },
    });
    expect(summary.storySync).toBeUndefined();
  });

  it('route=escalate_user → 同样透传（W3：裁决采信续跑后 E9 产物按档位反哺）', async () => {
    const { summarizeRunSnapshot } = await import('../src/runtime/chainRunner');
    const summary = summarizeRunSnapshot({
      status: 'completed',
      currentNodeId: null,
      projectPath: '/p',
      completedNodes: [],
      pendingNodes: [],
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      errors: [],
      artifacts: {
        route_decision: { decision: 'escalate_user', reason: '灰区' },
        'story.sync': {
          runId: 'run_1',
          chapterId: 'ch_7',
          summary: '提取',
          patches: [makePatch('world_setting')],
        },
      },
    });
    expect(summary.storySync).toBeDefined();
  });
});

import { fixtureChapterTool } from './chapterToolFixture';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/types';
import type { RunSnapshotSummary } from '../src/contracts/run';
import type { SessionState } from '../src/types';

// Story 4.3 Step 3：write_chapter tool mode wiring（permissionMode → CheckpointPolicy → runChapterChain options.mode）
// + paused summary → chapter_review metadata（design §3.5 / §3.6 / §4 映射表）。
//
// mock getSession（控制 leader session.permissionMode）+ skillExecutor.runChapterChain → 验：
// (a) permissionMode=suggest → mode.pauseStages=['draft']；
// (b) permissionMode=auto → mode.pauseStages=[]（零回归）；
// (c) permissionMode=readonly → mode.pauseStages=['brief','draft','verdict']；
// (d) session 缺 → 兜底 'suggest'；
// (e) paused summary（stage=draft）→ metadata.chapter_review shape（type/stage/draftContent/resumeOptions）；
// (f) paused summary（stage=brief）→ briefContent。

vi.mock('../src/agent/session', () => ({
  getSession: vi.fn(),
  // 以下 session 函数 write_chapter 不用，但模块解析需存在（避免 import 出错）。
  loadSession: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  addMessage: vi.fn(),
  updateStatus: vi.fn(),
  loadSessionMeta: vi.fn(),
}));

import { getSession } from '../src/agent/session';

const mockedGetSession = vi.mocked(getSession);

function setSessionPermissionMode(
  mode: 'readonly' | 'suggest' | 'auto' | 'discussion' | 'execution' | undefined,
  gear: 'smart' | 'steer' | 'balanced' | 'hands_off' = 'smart',
  trust: boolean = false,
): void {
  if (mode === undefined) {
    mockedGetSession.mockReturnValue(undefined);
    return;
  }
  mockedGetSession.mockReturnValue({
    permissionMode: mode,
    participationGear: gear,
    trustAdjudication: trust,
  } as SessionState);
}

describe('write_chapter tool mode wiring（Story 4.3 Step 3）', () => {
  let projectPath = '';
  let runChapterChain: ReturnType<typeof vi.fn>;
  let ctx: ToolContext;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-mode-'));
    runChapterChain = vi.fn();
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: { runChapterChain, runSubagent: vi.fn(), executeSkillByName: vi.fn() },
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

  const SUMMARY_COMPLETED: RunSnapshotSummary = {
    status: 'completed',
    routeDecision: { decision: 'accept_as_truth', reason: '通过' },
    errors: [],
  };

  it('permissionMode=suggest → runChapterChain 收 mode.pauseStages=[] + escalateMode="ask"（当前策略永不自动停点/自动采信）', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue(SUMMARY_COMPLETED);
    setSessionPermissionMode('suggest');
    const writeChapterTool = await fixtureChapterTool();

    await writeChapterTool.execute({ episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } }, ctx);

    const options = runChapterChain.mock.calls[0][2] as {
      mode?: { pauseStages: string[]; escalateMode: string; continueLocalRevisions?: boolean };
    };
    expect(options.mode).toEqual({ pauseStages: [], escalateMode: 'ask' });
  });

  it('permissionMode=auto / execution → pauseStages=[] + escalateMode="ask"（仅 execution 开 continueLocalRevisions）', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue(SUMMARY_COMPLETED);
    setSessionPermissionMode('auto');
    const writeChapterTool = await fixtureChapterTool();

    await writeChapterTool.execute({ episodeId: 'ep1', chapterBrief: { goal: 'g' } }, ctx);
    expect((runChapterChain.mock.calls[0][2] as { mode?: unknown }).mode).toEqual({
      pauseStages: [],
      escalateMode: 'ask',
    });

    setSessionPermissionMode('execution');
    await writeChapterTool.execute({ episodeId: 'ep1', chapterBrief: { goal: 'g' } }, ctx);
    expect((runChapterChain.mock.calls[1][2] as { mode?: unknown }).mode).toEqual({
      pauseStages: [],
      escalateMode: 'ask',
      continueLocalRevisions: true,
    });
  });

  it('permissionMode=readonly → mode.pauseStages=[] + escalateMode="ask"', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue(SUMMARY_COMPLETED);
    setSessionPermissionMode('readonly');
    const writeChapterTool = await fixtureChapterTool();

    await writeChapterTool.execute({ episodeId: 'ep1', chapterBrief: { goal: 'g' } }, ctx);

    const options = runChapterChain.mock.calls[0][2] as {
      mode?: { pauseStages: string[]; escalateMode: string };
    };
    expect(options.mode).toEqual({ pauseStages: [], escalateMode: 'ask' });
  });

  it('session 缺（getSession 返 undefined）→ 兜底 suggest（pauseStages=[] + escalateMode="ask"）', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue(SUMMARY_COMPLETED);
    setSessionPermissionMode(undefined);
    const writeChapterTool = await fixtureChapterTool();

    await writeChapterTool.execute({ episodeId: 'ep1', chapterBrief: { goal: 'g' } }, ctx);

    const options = runChapterChain.mock.calls[0][2] as {
      mode?: { pauseStages: string[]; escalateMode: string };
    };
    expect(options.mode).toEqual({ pauseStages: [], escalateMode: 'ask' });
  });
});

describe('write_chapter tool paused summary → workbench-chapter-draft metadata', () => {
  let projectPath = '';
  let runChapterChain: ReturnType<typeof vi.fn>;
  let ctx: ToolContext;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-paused-'));
    runChapterChain = vi.fn();
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: { runChapterChain, runSubagent: vi.fn(), executeSkillByName: vi.fn() },
    };
    mockedGetSession.mockReset();
    setSessionPermissionMode('suggest');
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

  it('paused summary（stage=draft，含 draftContent）→ workbench-chapter-draft + readonly + 不产 field_patch', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue({
      status: 'paused',
      pausedStage: 'draft',
      draftContent: '黄昏的荒野上，主角深吸一口气。',
      errors: [],
    } as RunSnapshotSummary);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterId: 'ch_001', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect(result.metadata?.stage).toBe('draft');
    expect(result.metadata?.readonly).toBe(true);
    expect(result.metadata?.draftContent).toBe('黄昏的荒野上，主角深吸一口气。');
    expect(result.metadata?.field).toBeUndefined();
    expect(result.metadata?.action).toBeUndefined();
    expect(result.output).toContain('检查点保留草稿');
    expect(result.output).toContain('尚未落盘');
  });

  it('paused summary（stage=brief）→ briefContent + stage=brief + readonly', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue({
      status: 'paused',
      pausedStage: 'brief',
      briefContent: { goal: '抵达 B 城', tone: '紧张' },
      errors: [],
    } as RunSnapshotSummary);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect(result.metadata?.stage).toBe('brief');
    expect(result.metadata?.readonly).toBe(true);
    expect(result.metadata?.briefContent).toEqual({ goal: '抵达 B 城', tone: '紧张' });
    expect(result.metadata?.draftContent).toBeUndefined();
  });

  it('paused summary 无 chapterId param → metadata.chapterId 缺省', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue({
      status: 'paused',
      pausedStage: 'draft',
      draftContent: '正文',
      errors: [],
    } as RunSnapshotSummary);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect(result.metadata?.chapterId).toBeUndefined();
  });

  it('completed summary（非 paused）→ 无 stage pause readonly 标记', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue({
      status: 'completed',
      routeDecision: { decision: 'accept_as_truth', reason: '通过' },
      errors: [],
    } as RunSnapshotSummary);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.metadata?.stage).toBeUndefined();
    expect(result.metadata?.readonly).toBeUndefined();
  });
});

describe('write_chapter tool escalate author-owns-content-decision（不自动采信/重跑）', () => {
  let projectPath = '';
  let runChapterChain: ReturnType<typeof vi.fn>;
  let runAgentWithExplicitSystem: ReturnType<typeof vi.fn>;
  let ctx: ToolContext;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-step6-'));
    runChapterChain = vi.fn();
    runAgentWithExplicitSystem = vi.fn();
    ctx = {
      sessionId: 'leader-session-step6',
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

  const ESCALATE_SUMMARY: RunSnapshotSummary = {
    status: 'completed',
    routeDecision: { decision: 'escalate_user', reason: 'OOC 灰区' },
    reviewVerdict: 'escalate',
    draftText: '正文内容……',
    draftTitle: '第二章',
    draftWordCount: 2000,
    escalateFindings: [
      { severity: 'warn', quote: '林动突然硬气', location: '段1句2', explanation: 'OOC 嫌疑' },
    ],
    chapter_accept: { chapterId: 'ch_001', candidate: { content: '正文…' }, runId: 'run_esc' },
    errors: [],
  };

  function mockAdjudicator(recommendation: 'accept' | 'revise'): void {
    runAgentWithExplicitSystem.mockImplementation(async (_sid: string, role: string) => {
      if (role === 'adjudicator-agent') {
        return {
          content: JSON.stringify({
            analysis: '硬气是角色弧推进',
            recommendation,
            recommendationReason: recommendation === 'accept' ? '倾向接受' : '倾向改稿',
            options: [
              { label: '改稿', reason: '破坏一致性' },
              { label: '接受为真相', reason: '角色弧推进' },
            ],
          }),
        };
      }
      return { content: '' };
    });
  }

  it('auto + hands_off + trust + recommendation=accept → 仍由作者决断（workbench-chapter-draft，不自动采信）', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue(ESCALATE_SUMMARY);
    mockAdjudicator('accept');
    setSessionPermissionMode('auto', 'hands_off', true);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(result.output).toContain('裁决器参考分析：硬气是角色弧推进');
    expect(result.output).toContain('参考倾向：accept');
    expect(result.output).toContain('不自动落盘、续跑或选择裁决建议');
    expect(result.output).not.toContain('全自动采信');
    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect((result.metadata?.candidate as { chapterId: string }).chapterId).toBe('ch_001');
    expect(runChapterChain).toHaveBeenCalledTimes(1);
  });

  it('auto + hands_off + trust + recommendation=revise → 不自动 redo，保留草稿与参考分析给作者', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue(ESCALATE_SUMMARY);
    mockAdjudicator('revise');
    setSessionPermissionMode('auto', 'hands_off', true);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(result.output).toContain('裁决器参考分析：硬气是角色弧推进');
    expect(result.output).toContain('参考倾向：revise');
    expect(result.output).toContain('不自动落盘、续跑或选择裁决建议');
    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect((result.metadata?.candidate as { chapterId: string }).chapterId).toBe('ch_001');
  });

  it('auto + hands_off + trust + 裁决器 parse 失败 → 降级提示并保留原始 findings（不静默采信）', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue(ESCALATE_SUMMARY);
    runAgentWithExplicitSystem.mockImplementation(async (_sid: string, role: string) => {
      if (role === 'adjudicator-agent') return { content: ' 裁决器迷因内容无法 parse ' };
      return { content: '' };
    });
    setSessionPermissionMode('auto', 'hands_off', true);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(result.output).toContain(
      '裁决器参考分析暂不可用；原始问题与候选仍保留，不自动采信或重跑。',
    );
    expect(result.output).toContain('林动突然硬气');
    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect(runChapterChain).toHaveBeenCalledTimes(1);
  });

  it('suggest + recommendation=accept → 呈裁决参考分析与候选草稿，不自动采信', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValue(ESCALATE_SUMMARY);
    mockAdjudicator('accept');
    setSessionPermissionMode('suggest', 'smart', false);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(result.output).toContain('审读问题（仅供当前作者决断）');
    expect(result.output).toContain('裁决器参考分析：硬气是角色弧推进');
    expect(result.output).toContain('不自动落盘、续跑或选择裁决建议');
    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect((result.metadata?.candidate as { chapterId: string }).chapterId).toBe('ch_001');
    expect(runChapterChain).toHaveBeenCalledTimes(1);
  });
});

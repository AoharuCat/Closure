import { fixtureChapterTool } from './chapterToolFixture';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ToolContext, ToolResult } from '../src/types';
import type { RunSnapshotSummary } from '../src/contracts/run';
import type { SessionState } from '../src/types';

// ════════════════════════════════════════════════════════════════════════════
// dogfood R2 #107 / R1.1：write_chapter no-chapter 链侧自动建章（首章冷启动）。
//
// novel.chapters 出生源 = chapters/*.md 磁盘派生（renderer 闭环）——首章未建时链 accept 的
// chapterId 映射恒 no-chapter，正文悬空于章档案。修法 = 判定过（planAutoCreateChapter 单源：
// no-chapter + 未显式 chapterId + sort_order 0 命中空位 + R1.1d 落位守卫）→ 经 registry
// `chapter_write` builtin 程序化 execute 建章文件（CR-004 splice 同款通道）→ 补产
// chapter_candidate metadata（directChapterId=stem 语义，含 storyDecisions——R1.1c 不降级）。
//
// mock：getSession（控制 permissionMode → 模式门 auto=direct 全文 / suggest=review 骨架）+
// skillExecutor.runChapterChain（mockImplementation 调 options.onAccept 模拟链段 accept 分支
// skip——acceptSkipReason/acceptSkipRunId 闭包捕获路径同产线）+ registry chapter_write fake
// （真写盘到 temp project，验文件形态）。
// ════════════════════════════════════════════════════════════════════════════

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

function setSessionPermissionMode(mode: 'readonly' | 'suggest' | 'auto' | undefined): void {
  if (mode === undefined) {
    mockedGetSession.mockReturnValue(undefined);
    return;
  }
  mockedGetSession.mockReturnValue({
    permissionMode: mode,
    participationGear: 'smart',
    trustAdjudication: false,
  } as SessionState);
}

describe('write_chapter #107 no-chapter 自动建章（R1.1）', () => {
  let projectPath = '';
  let runChapterChain: ReturnType<typeof vi.fn>;
  let ctx: ToolContext;
  /** chapter_write fake 调用记录（params + 写盘验证）。 */
  let chapterWriteCalls: Array<{ chapterId: string; content: string }>;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-107-'));
    runChapterChain = vi.fn();
    chapterWriteCalls = [];
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: { runChapterChain, runSubagent: vi.fn(), executeSkillByName: vi.fn() },
    };
    mockedGetSession.mockReset();
    setSessionPermissionMode(undefined); // 默认无 session → 兜底 suggest（review 模式门）
  });

  afterEach(() => {
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  /**
   * 写一份 ready 且 novel.chapters 为空（#107 首章冷启动形态）的 project.yaml。
   * overrides 可注入 novel.chapters / episode_outlines 变体（多命中 / 守卫不过用例）。
   */
  function writeProjectYaml(
    overrides: {
      novelChapters?: Array<{ id: string; sort_order?: number }>;
      episodes?: Array<{ id: string; index: number }>;
    } = {},
  ): void {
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
            { id: 's2', episodeId: 'ep2', storyTime: 1, presentationOrder: { chapter: 1, pos: 0 } },
          ],
          edges: [],
          lines: [],
        },
        promise_registry: { promises: [], beats: [], version: 0 },
        episode_outlines: overrides.episodes ?? [{ id: 'ep1', index: 0, title: '开篇' }],
        novel: { chapters: overrides.novelChapters ?? [] },
      }),
      'utf8',
    );
  }

  /** registry 注册 chapter_write fake：记录调用 + 真写 chapters/<id>.md（验文件形态）。 */
  async function registerFakeChapterWrite(): Promise<void> {
    const { registry } = await import('../src/tool/registry');
    registry.register({
      id: 'chapter_write',
      description: 'test fake',
      parameters: z.object({ chapterId: z.string(), content: z.string() }),
      execute: async (params: { chapterId: string; content: string }): Promise<ToolResult> => {
        chapterWriteCalls.push(params);
        const dir = path.join(projectPath, 'chapters');
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, `${params.chapterId}.md`), params.content, 'utf8');
        return { title: `chapter_write: ${params.chapterId}`, output: 'written' };
      },
    });
  }

  const DRAFT_TITLE = '挖出来的是什么';
  const DRAFT_TEXT = '正文内容……（采信稿全文）';
  const EPISODE_TITLE = '开篇';

  /**
   * runChapterChain mock：调 options.onAccept（模拟链段 accept 分支——真实 project 数据走
   * buildChapterAccept，novel.chapters 空时由 landingPlan 构造候选或记录 no-chapter skip）。
   */
  function mockChainNoChapterSkip(runId = 'run_107'): void {
    runChapterChain.mockImplementation(
      async (
        _sid: string,
        _arts: unknown,
        opts: {
          onAccept?: (
            snap: { runId: string; artifacts: Record<string, unknown> },
            c: { nowISO: string },
          ) => unknown;
        },
      ) => {
        const fakeSnapshot = {
          runId,
          artifacts: {
            'draft.initial': { title: DRAFT_TITLE, text: DRAFT_TEXT, wordCount: 2876 },
            route_decision: { decision: 'accept_as_truth', reason: '正文升级', deviation: true },
          },
        };
        const ca = opts.onAccept?.(fakeSnapshot, { nowISO: '2026-08-30T00:00:00.000Z' });
        const summary: RunSnapshotSummary = {
          status: 'completed',
          routeDecision: { decision: 'accept_as_truth', reason: '正文升级', deviation: true },
          draftTitle: DRAFT_TITLE,
          draftWordCount: 2876,
          draftText: DRAFT_TEXT,
          errors: [],
          ...(ca && typeof ca === 'object' && 'chapterId' in ca
            ? { chapter_accept: ca as RunSnapshotSummary['chapter_accept'] }
            : {}),
        };
        return summary;
      },
    );
  }

  const STEM = '第01章';
  // Wave #39 (f8b5eb95): planAutoCreateChapter uses episode.title for display heading while keeping stem idempotent.
  const FULL_FILE = `---\norder: 0\n---\n\n# ${EPISODE_TITLE}\n\n${DRAFT_TEXT}`;

  // ── ① execution 授权落盘车道：经 landChapterCandidate 落盘并返回 workbench-chapter-landed ──

  it('①execution 授权落盘：no-chapter+空位+守卫过 → 构造完整候选并经 landChapterCandidate 落盘（含 storyDecisions）', async () => {
    writeProjectYaml();
    setSessionPermissionMode('auto');
    mockChainNoChapterSkip();
    const landChapterCandidate = vi
      .fn()
      .mockImplementation(async (_sid, candidate, _author, _abort, plan) => {
        const dir = path.join(projectPath, 'chapters');
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
        writeFileSync(
          path.join(dir, `${candidate.chapterId}.md`),
          candidate.candidate.content,
          'utf8',
        );
        return {
          title: `land: ${candidate.chapterId}`,
          output: `章节 ${candidate.chapterId} 已落盘（plan=${plan?.stem ?? 'none'}）`,
          metadata: {
            type: 'workbench-chapter-landed',
            applied: true,
            chapterId: candidate.chapterId,
          },
        };
      });
    ctx.skillExecutor!.qualifyChapterLanding = vi.fn().mockResolvedValue(true);
    ctx.skillExecutor!.landChapterCandidate = landChapterCandidate;
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(landChapterCandidate).toHaveBeenCalledTimes(1);
    const landedCandidate = landChapterCandidate.mock.calls[0][1] as {
      chapterId: string;
      runId: string;
      candidate: { title: string; content: string; wordCount?: number };
      storyDecisions?: Array<{ id: string; source: string }>;
    };
    expect(landedCandidate.chapterId).toBe(STEM);
    expect(landedCandidate.runId).toBe('run_107');
    expect(landedCandidate.candidate.content).toBe(FULL_FILE);
    expect(landedCandidate.candidate.wordCount).toBe(2876);
    expect(landedCandidate.storyDecisions).toHaveLength(1);
    expect(landedCandidate.storyDecisions![0]).toMatchObject({
      id: 'accept-run_107',
      source: 'accept_as_truth',
    });
    expect(readFileSync(path.join(projectPath, 'chapters', `${STEM}.md`), 'utf8')).toBe(FULL_FILE);
    expect(result.metadata?.type).toBe('workbench-chapter-landed');
    expect(result.metadata?.applied).toBe(true);
    expect(result.output).toContain(`章节 ${STEM} 已落盘`);
  });

  // ── ② 未授权落盘（suggest/readonly/discussion）：纯候选构造，零磁盘写入 ──

  it('②suggest 档（未授权落盘）→ 不写骨架也不写正文，纯构造 workbench-chapter-draft 完整候选', async () => {
    writeProjectYaml();
    setSessionPermissionMode('suggest');
    mockChainNoChapterSkip();
    await registerFakeChapterWrite();
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(chapterWriteCalls).toHaveLength(0);
    expect(existsSync(path.join(projectPath, 'chapters', `${STEM}.md`))).toBe(false);
    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    const candidate = result.metadata?.candidate as {
      chapterId: string;
      candidate: { content: string };
    };
    expect(candidate.chapterId).toBe(STEM);
    expect(candidate.candidate.content).toBe(FULL_FILE);
    expect(result.output).toContain('完整候选已保留，尚未落盘');
  });

  it('②b session 缺（兜底 suggest）→ 同纯候选构造，零磁盘写入', async () => {
    writeProjectYaml();
    setSessionPermissionMode(undefined);
    mockChainNoChapterSkip();
    await registerFakeChapterWrite();
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(chapterWriteCalls).toHaveLength(0);
    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect((result.metadata?.candidate as { chapterId: string }).chapterId).toBe(STEM);
  });

  // ── ③ 多命中不建（歧义维持报错）──────────────────────────────────────────────

  it('③多命中（两章同 sort_order=0）→ 不自动建 + 维持现状告警（describeAcceptSkip no-chapter）', async () => {
    writeProjectYaml({
      novelChapters: [
        { id: 'ch_a', sort_order: 0 },
        { id: 'ch_b', sort_order: 0 },
      ],
    });
    mockChainNoChapterSkip();
    await registerFakeChapterWrite();
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(chapterWriteCalls).toHaveLength(0);
    expect(result.metadata?.type).toBeUndefined();
    expect(result.output).toContain('accept 未持久化');
    expect(result.output).toContain('自动建章');
  });

  // ── ④ 守卫不过不建（order 有洞落位错）────────────────────────────────────────

  it('④落位守卫不过（既有章 sort_order=2 有洞，target=1 插 order:1 落位 0）→ 不建 + 告警', async () => {
    writeProjectYaml({
      episodes: [
        { id: 'ep1', index: 0 },
        { id: 'ep2', index: 1 },
      ],
      novelChapters: [{ id: 'ch_jump', sort_order: 2 }],
    });
    mockChainNoChapterSkip();
    await registerFakeChapterWrite();
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep2', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(chapterWriteCalls).toHaveLength(0);
    expect(result.output).toContain('accept 未持久化');
    expect(result.output).toContain('落位守卫');
  });

  // ── ⑤ 显式 chapterId 不建（directChapterId 优先解析，无 skip 可补）────────────

  it('⑤显式 chapterId → onAccept 直传优先解析出候选（workbench-chapter-draft，无自动建）', async () => {
    writeProjectYaml();
    mockChainNoChapterSkip('run_direct');
    await registerFakeChapterWrite();
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterId: 'ch_custom_direct', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(chapterWriteCalls).toHaveLength(0);
    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect((result.metadata?.candidate as { chapterId: string }).chapterId).toBe(
      'ch_custom_direct',
    );
  });

  // ── ⑥ 幂等重跑（同 stem 第二次候选确定性一致）──────────────────────────────────

  it('⑥幂等重跑：同 episode 二次调用 → 同 stem 同候选内容（确定性锚 episode.index + 标题）', async () => {
    writeProjectYaml();
    setSessionPermissionMode('auto');
    mockChainNoChapterSkip();
    const writeChapterTool = await fixtureChapterTool();

    const r1 = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );
    const r2 = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const c1 = r1.metadata?.candidate as { chapterId: string; candidate: { content: string } };
    const c2 = r2.metadata?.candidate as { chapterId: string; candidate: { content: string } };
    expect(c1.chapterId).toBe(STEM);
    expect(c2.chapterId).toBe(STEM);
    expect(c1.candidate.content).toBe(c2.candidate.content);
  });

  // ── 边界：无 landChapterCandidate 时 graceful 保留候选，不崩 tool ──────────────

  it('未接入 landChapterCandidate（即便 qualifyChapterLanding=true）→ 不崩 tool，保留候选草稿并提示授权', async () => {
    writeProjectYaml();
    mockChainNoChapterSkip();
    ctx.skillExecutor!.qualifyChapterLanding = vi.fn().mockResolvedValue(true);
    const writeChapterTool = await fixtureChapterTool();

    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: '抵达 B 城' } },
      ctx,
    );

    expect(chapterWriteCalls).toHaveLength(0);
    expect(result.metadata?.type).toBe('workbench-chapter-draft');
    expect((result.metadata?.candidate as { chapterId: string }).chapterId).toBe(STEM);
    expect(result.output).toContain('完整候选已保留，尚未落盘');
  });
});

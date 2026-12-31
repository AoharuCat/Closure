import { fixtureChapterTool } from './chapterToolFixture';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/types';
import type { RunSnapshotSummary } from '../src/contracts/run';
import type { SessionState } from '../src/types';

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
  mode: 'readonly' | 'suggest' | 'auto',
  extra?: { gear?: 'hands_off'; trust?: boolean; hardEscalate?: 'ask' | 'auto' },
): void {
  mockedGetSession.mockReturnValue({
    permissionMode: mode,
    ...(extra?.gear !== undefined ? { participationGear: extra.gear } : {}),
    ...(extra?.trust !== undefined ? { trustAdjudication: extra.trust } : {}),
    ...(extra?.hardEscalate !== undefined ? { hardEscalatePolicy: extra.hardEscalate } : {}),
  } as SessionState);
}

const FINDINGS = [
  {
    severity: 'warn' as const,
    quote: '进城动机未铺垫',
    location: '句3',
    explanation: '前文无铺垫',
  },
];

const ADJUDICATION_ACCEPT = {
  analysis: '灰区整体可控，建议接受',
  recommendation: 'accept',
  recommendationReason: '缺陷不影响主线',
  options: [
    { label: '接受为真相', reason: '缺陷属风格层面' },
    { label: '改稿', reason: '补铺垫动机' },
  ],
};

function makeCapEscalatePauseSummary(lintUnresolved: boolean): RunSnapshotSummary {
  return {
    status: 'paused',
    escalatePause: true,
    routeDecision: { decision: 'escalate_user', reason: '环未收敛' },
    escalateFindings: FINDINGS,
    draftText: '环内终稿正文',
    ...(lintUnresolved ? { lintUnresolved: true } : {}),
    errors: ['loop cap (3) reached at "route-agent"; forced escalate'],
  };
}

function makeFinalPauseSummary(): RunSnapshotSummary {
  return {
    status: 'paused',
    pausedStage: 'final',
    routeDecision: { decision: 'accept_as_truth', reason: '终稿可接受' },
    draftText: '终稿正文',
    draftContent: '终稿正文',
    reviewSummary: { verdict: 'pass', reasons: ['终稿可接受'], loopCount: 1, capExhausted: false },
    lintReport: '去味终态：0 命中（干净）。',
    errors: [],
  };
}

function makeSuspensionPauseSummary(): RunSnapshotSummary {
  return {
    status: 'paused',
    pausedStage: 'draft',
    researchSuspension: {
      kind: 'research_contradiction',
      rounds: 1,
      evidence: {
        contradictions: [{ desc: '任务卡说右臂伤，第 3 章正文是左臂', severity: 'contradiction' }],
        deviations: [],
      },
    },
    errors: [],
  };
}

function makeDerivationStaleSummary(): RunSnapshotSummary {
  return {
    status: 'error',
    routeDecision: { decision: 'accept_as_truth', reason: '终稿可接受' },
    draftText: '终稿正文（提取中断前的定稿）',
    derivationStale: true,
    errors: ['node "world-merge-node" error: mock E failure'],
  };
}

describe('write_chapter 链流程重排 W2：终稿 checkpoint + 挂起保留 + derivationStale 不自动补写', () => {
  let projectPath = '';
  let runChapterChain: ReturnType<typeof vi.fn>;
  let runAgentWithExplicitSystem: ReturnType<typeof vi.fn>;
  let adjudicatorContent: string;
  let clearChainSnapshot: ReturnType<typeof vi.fn>;
  let ctx: ToolContext;

  beforeEach(async () => {
    const { __resetSuspensionStreaks } = await import(
      '../src/tool/writeChapter/storySyncAndSuspension'
    );
    __resetSuspensionStreaks();
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-final-'));
    runChapterChain = vi.fn();
    adjudicatorContent = '{}';
    runAgentWithExplicitSystem = vi.fn(async (_sid: string, role: string) => {
      if (role === 'director-agent') {
        return {
          content: JSON.stringify({ infoRelease: [], emotion: { points: [] }, atomicEdits: null }),
        };
      }
      if (role === 'adjudicator-agent') {
        return { content: adjudicatorContent };
      }
      return { content: '{}' };
    });
    clearChainSnapshot = vi.fn();
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: {
        runChapterChain,
        runSubagent: vi.fn(),
        executeSkillByName: vi.fn(),
        runAgentWithExplicitSystem,
        clearChainSnapshot,
      },
    };
    mockedGetSession.mockReset();
    setSession('suggest');
  });

  afterEach(() => {
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  function writeReadyProject(): void {
    mkdirSync(path.join(projectPath, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectPath, 'chapters', 'ch_001.md'),
      '# 第一章\n\n初始正文。\n',
      'utf8',
    );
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
        novel: {
          chapters: [
            {
              id: 'ch_001',
              sort_order: 0,
              title: '第一章',
              sections: [{ content_file: 'chapters/ch_001.md' }],
            },
          ],
        },
      }),
      'utf8',
    );
  }

  function countAdjudicatorCalls(): number {
    return runAgentWithExplicitSystem.mock.calls.filter((c) => c[1] === 'adjudicator-agent').length;
  }

  // ─── a) 终稿 pause metadata ───

  it('终稿 pause → workbench-chapter-draft（stage=final + readonly + draftContent + 终稿检查点文案）', async () => {
    writeReadyProject();
    runChapterChain.mockResolvedValueOnce(makeFinalPauseSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    const metadata = result.metadata as {
      type?: string;
      stage?: string;
      readonly?: boolean;
      draftContent?: string;
      summary?: RunSnapshotSummary;
    };
    expect(metadata.type).toBe('workbench-chapter-draft');
    expect(metadata.stage).toBe('final');
    expect(metadata.readonly).toBe(true);
    expect(metadata.draftContent).toBe('终稿正文');
    expect(metadata.summary?.reviewSummary).toMatchObject({ verdict: 'pass', loopCount: 1 });
    expect(metadata.summary?.lintReport).toBe('去味终态：0 命中（干净）。');
    expect(result.output).toContain(
      '完整候选已保留在终稿检查点（自审环 1 轮，审读结论 pass），尚未落盘',
    );
  });

  // ─── b) cap 超限 / 灰区 escalate：一律保留检查点交作者决断，不自动采信/重跑/终弃 ───

  it('cap 超限 + hardEscalate=ask（缺省）+ 放手档 + 裁决 accept → 不 auto-trust：单次 run + 保留快照交作者决断', async () => {
    writeReadyProject();
    setSession('auto', { gear: 'hands_off', trust: true });
    adjudicatorContent = JSON.stringify(ADJUDICATION_ACCEPT);
    runChapterChain.mockResolvedValueOnce(makeCapEscalatePauseSummary(false));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(countAdjudicatorCalls()).toBe(1);
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(result.output).toContain('裁决器参考分析：灰区整体可控，建议接受');
    expect(result.output).toContain('不自动落盘、续跑或选择裁决建议');
    expect(clearChainSnapshot).not.toHaveBeenCalled();
  });

  it('cap 超限 + hardEscalate=auto + lintUnresolved → 不自动终弃也不落盘，保留快照与 findings 供作者决断', async () => {
    writeReadyProject();
    setSession('auto', { gear: 'hands_off', trust: true, hardEscalate: 'auto' });
    runChapterChain.mockResolvedValueOnce(makeCapEscalatePauseSummary(true));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(clearChainSnapshot).not.toHaveBeenCalled();
    expect(result.output).toContain('审读问题（仅供当前作者决断）');
    expect(result.output).toContain('不自动落盘、续跑或选择裁决建议');
    expect((result.metadata as { type?: string }).type).toBe('workbench-chapter-draft');
  });

  it('cap 超限 + hardEscalate=auto + lint 干净 → 不自动保守采信，保留草稿交作者决断', async () => {
    writeReadyProject();
    setSession('auto', { gear: 'hands_off', trust: true, hardEscalate: 'auto' });
    runChapterChain.mockResolvedValueOnce(makeCapEscalatePauseSummary(false));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(result.output).toContain('不自动落盘、续跑或选择裁决建议');
    expect((result.metadata as { type?: string }).type).toBe('workbench-chapter-draft');
  });

  it('普通灰区 + hardEscalate=auto + 裁决器 null → 不自动保守采信，降级提示并保留原始 findings', async () => {
    writeReadyProject();
    setSession('auto', { gear: 'hands_off', trust: true, hardEscalate: 'auto' });
    adjudicatorContent = 'not-json';
    runChapterChain.mockResolvedValueOnce({
      status: 'paused',
      escalatePause: true,
      routeDecision: { decision: 'escalate_user', reason: '灰区难断' },
      escalateFindings: FINDINGS,
      errors: [],
    } satisfies RunSnapshotSummary);

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(result.output).toContain(
      '裁决器参考分析暂不可用；原始问题与候选仍保留，不自动采信或重跑。',
    );
    expect((result.metadata as { type?: string }).type).toBe('workbench-chapter-draft');
  });

  // ─── c) researchSuspension：全档位均保留快照交作者决断（不自动跳章、终弃或重跑）───

  it('auto 档单次挂起 → 不自动跳章也不清快照，保留 workbench-chapter-draft 与挂起证据供作者决断', async () => {
    writeReadyProject();
    setSession('auto');
    runChapterChain.mockResolvedValueOnce(makeSuspensionPauseSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('【本章挂起');
    expect(result.output).toContain('本轮不自动跳章、终弃或重跑');
    expect(clearChainSnapshot).not.toHaveBeenCalled();
    const metadata = result.metadata as { type?: string; readonly?: boolean };
    expect(metadata.type).toBe('workbench-chapter-draft');
    expect(metadata.readonly).toBe(true);
  });

  it('suggest 档挂起 → 维持暂停叫人：workbench-chapter-draft（readonly）+ 决断指引（不清快照）', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeSuspensionPauseSummary());

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('【本章挂起');
    expect(result.output).toContain('请核实以上证据后呈给作者决断');
    expect(clearChainSnapshot).not.toHaveBeenCalled();
    const metadata = result.metadata as { type?: string; readonly?: boolean };
    expect(metadata.type).toBe('workbench-chapter-draft');
    expect(metadata.readonly).toBe(true);
  });

  it('auto 档同章连续挂起 + hardEscalate=ask → 始终保留快照不自动跳章', async () => {
    writeReadyProject();
    setSession('auto');
    const { __resetSuspensionStreaks } = await import(
      '../src/tool/writeChapter/storySyncAndSuspension'
    );
    __resetSuspensionStreaks();
    runChapterChain.mockResolvedValue(makeSuspensionPauseSummary());

    const writeChapterTool = await fixtureChapterTool();
    await writeChapterTool.execute({ episodeId: 'ep1', chapterBrief: { goal: 'g' } }, ctx);
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('【本章挂起');
    expect(result.output).toContain('本轮不自动跳章、终弃或重跑');
    expect(clearChainSnapshot).not.toHaveBeenCalled();
    expect((result.metadata as { type?: string; readonly?: boolean }).type).toBe(
      'workbench-chapter-draft',
    );
    expect((result.metadata as { type?: string; readonly?: boolean }).readonly).toBe(true);
  });

  it('auto 档同章连续挂起 + hardEscalate=auto → 仍不自动终弃，保留挂起证据交作者决断', async () => {
    writeReadyProject();
    setSession('auto', { hardEscalate: 'auto' });
    const { __resetSuspensionStreaks } = await import(
      '../src/tool/writeChapter/storySyncAndSuspension'
    );
    __resetSuspensionStreaks();
    runChapterChain.mockResolvedValue(makeSuspensionPauseSummary());

    const writeChapterTool = await fixtureChapterTool();
    await writeChapterTool.execute({ episodeId: 'ep1', chapterBrief: { goal: 'g' } }, ctx);
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('【本章挂起');
    expect(result.output).toContain('本轮不自动跳章、终弃或重跑');
    expect(result.output).not.toContain('【本章已终弃】');
    expect(clearChainSnapshot).not.toHaveBeenCalled();
  });

  // ─── d) E 段失败（derivationStale）：不自动 post-hoc 补写正文，保留检查点与错误回执 ───

  it('E 段失败（derivationStale）→ 不自动调用 chapter_write 补写，【提取中断】如实上报并保留草稿档案', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeDerivationStaleSummary());
    const { registry } = await import('../src/tool/registry');
    const chapterWriteExecute = vi.fn().mockResolvedValue({ title: 'mock', output: 'written' });
    registry.register({
      id: 'chapter_write',
      description: 'mock',
      parameters: z.object({}),
      execute: chapterWriteExecute,
    });

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(chapterWriteExecute).not.toHaveBeenCalled();
    expect(result.output).toContain(
      '【提取中断】完整正文已保留在原生检查点与草稿档案；未自动补写正文',
    );
    expect(result.output).toContain('提取错误：node "world-merge-node" error: mock E failure');
    expect((result.metadata as { type?: string }).type).toBe('workbench-chapter-draft');
  });

  it('E 段失败但章未注册（映射失败）→ 不落盘只上报（正文在原生检查点与草稿档案保留）', async () => {
    writeReadyProject();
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
        asset_cards: [],
        scene_graph: {
          nodes: [
            { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
          ],
          edges: [],
          lines: [],
        },
        promise_registry: { promises: [], beats: [], version: 0 },
        episode_outlines: [{ id: 'ep1', index: 0, title: '开篇' }],
        novel: { chapters: [] },
      }),
      'utf8',
    );
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeDerivationStaleSummary());
    const { registry } = await import('../src/tool/registry');
    const chapterWriteExecute = vi.fn().mockResolvedValue({ title: 'mock', output: 'written' });
    registry.register({
      id: 'chapter_write',
      description: 'mock',
      parameters: z.object({}),
      execute: chapterWriteExecute,
    });

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(chapterWriteExecute).not.toHaveBeenCalled();
    expect(result.output).toContain('【提取中断】');
    expect(result.output).toContain('未自动补写正文');
  });

  // ─── CR 修复批：streak 24h 衰减窗 + 无误触发终弃/强难文案 ───

  it('CR-8：规划环 cap error（brief-reviewer-node）+ route escalate → 正常派裁决器呈参考，无强难停点/终弃文案', async () => {
    writeReadyProject();
    setSession('auto', { gear: 'hands_off', trust: true });
    runChapterChain.mockResolvedValueOnce({
      status: 'paused',
      escalatePause: true,
      routeDecision: { decision: 'escalate_user', reason: '灰区' },
      escalateFindings: FINDINGS,
      errors: ['loop cap (2) reached at "brief-reviewer-node"; forced escalate'],
    } as RunSnapshotSummary);

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(countAdjudicatorCalls()).toBe(1);
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(result.output).not.toContain('【强难停点】');
    expect(result.output).not.toContain('自审环迭代上限耗尽');
    expect(result.output).not.toContain('环未收敛');
    expect(result.output).not.toContain('【本章已终弃】');
  });

  it('CR-15：peekSuspensionStreak 在 24h 衰减窗内保留计数，超 24h 自动过期清零', async () => {
    const { __resetSuspensionStreaks, __seedSuspensionStreak, peekSuspensionStreak } = await import(
      '../src/tool/writeChapter/storySyncAndSuspension'
    );
    __resetSuspensionStreaks();
    __seedSuspensionStreak('leader-session-1', 'ep1', 2, 1000);
    expect(peekSuspensionStreak('leader-session-1', 'ep1')).toBe(2);

    __seedSuspensionStreak('leader-session-1', 'ep1', 2, 25 * 60 * 60 * 1000);
    expect(peekSuspensionStreak('leader-session-1', 'ep1')).toBe(0);
  });
});

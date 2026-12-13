import { fixtureChapterTool } from './chapterToolFixture';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/types';
import type { RunSnapshotSummary } from '../src/contracts/run';
import type { SessionState } from '../src/types';

// Story 9.6 W3（复审 B1 选型 b）：write_chapter 输出「本章 N 处建议查证」机械清单段。
//
// 验：
// a) needs-verification finding（severity=info ∧ flag='needs-verification'）在原通道结构性不可见
//    （extractEscalateFindings drop info / metadata.findings 仅 escalate 路径附着）→ 本清单段是
//    唯一 leader 可见呈现位（W4 查证回路纪律触发面）
// b) 全路径生效：auto_revise / accept_as_truth / escalate_user 都出段
// c) 零命中 → 整段不出现（零噪音）
// d) cap 5：超 5 条显示前 5 + 「……共 N 处。」尾行；quote 超 60 字符截断
//
// mock skillExecutor.runChapterChain（控制 summary.needsVerification 返值）。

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

function setSession(mode: 'readonly' | 'suggest' | 'auto' | undefined): void {
  if (mode === undefined) {
    mockedGetSession.mockReturnValue(undefined);
    return;
  }
  mockedGetSession.mockReturnValue({ permissionMode: mode } as SessionState);
}

describe('write_chapter Story 9.6「本章 N 处建议查证」清单段', () => {
  let projectPath = '';
  let runChapterChain: ReturnType<typeof vi.fn>;
  let ctx: ToolContext;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-needs-verify-'));
    runChapterChain = vi.fn();
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: {
        runChapterChain,
        runSubagent: vi.fn(),
        executeSkillByName: vi.fn(),
        runAgentWithExplicitSystem: vi.fn(async () => ({ content: '{}' })),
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
      }),
      'utf8',
    );
  }

  const ITEMS = [
    {
      quote: '他吞下整瓶硝酸甘油',
      subClass: 'Authenticity.medical',
      explanation: '硝酸甘油是舌下含服缓解心绞痛的，整瓶吞服是服法写错',
      basis: 'model-knowledge' as const,
    },
    {
      quote: '这座唐代宫殿铺着青花瓷地砖',
      subClass: 'Authenticity.history',
      explanation: '青花瓷成熟于元明，唐代地砖存疑需查证',
    },
  ];

  function makeSummary(
    route: 'auto_revise' | 'accept_as_truth' | 'escalate_user',
    needsVerification?: RunSnapshotSummary['needsVerification'],
    extra: Partial<RunSnapshotSummary> = {},
  ): RunSnapshotSummary {
    return {
      status: 'completed',
      routeDecision: { decision: route, reason: 'r' },
      ...(needsVerification ? { needsVerification } : {}),
      errors: [],
      ...extra,
    };
  }

  // ─── b) 全路径生效（三条 route 都出段）───

  it.each([
    ['accept_as_truth', 'accept 路径'],
    ['auto_revise', 'auto_revise 路径（环收敛后终态 summary）'],
  ] as const)('%s → 清单段出现（quote + 域词 + 理由一行）', async (route) => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeSummary(route, ITEMS));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('【本章 2 处建议查证】');
    expect(result.output).toContain(
      '他吞下整瓶硝酸甘油（Authenticity.medical）——硝酸甘油是舌下含服缓解心绞痛的，整瓶吞服是服法写错',
    );
    expect(result.output).toContain(
      '这座唐代宫殿铺着青花瓷地砖（Authenticity.history）——青花瓷成熟于元明，唐代地砖存疑需查证',
    );
    // 呈报不自动处理（人导演——查证与否归作者决断）。
    expect(result.output).toContain('仅呈报不自动处理');
  });

  it('escalate_user 路径同样出段（灰区 findings 段与查证清单段并存，各归各通道）', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeSummary('escalate_user', ITEMS));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('【本章 2 处建议查证】');
    expect(result.output).toContain('他吞下整瓶硝酸甘油（Authenticity.medical）');
  });

  // ─── c) 零命中整段不出 ───

  it('needsVerification 缺省（零命中）→ 整段不出现（零噪音，输出与既有五行结构一致）', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(makeSummary('accept_as_truth'));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).not.toContain('建议查证');
    expect(result.output).toContain('route: accept_as_truth — r'); // 基础五行零回归
  });

  // ─── d) cap 5 + quote 截断 + 真总数（CR-7）───

  it('超 5 条 → 前 5 条 + 「……其余共 N 处。」尾行（头行与尾行都用真总数）', async () => {
    writeReadyProject();
    setSession('suggest');
    const many = Array.from({ length: 7 }, (_, i) => ({
      quote: `拿不准 ${i}`,
      subClass: 'Authenticity.medical',
    }));
    runChapterChain.mockResolvedValueOnce(makeSummary('accept_as_truth', many));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('【本章 7 处建议查证】'); // 头行报总数（如实）
    expect(result.output).toContain('拿不准 0');
    expect(result.output).toContain('拿不准 4');
    expect(result.output).not.toContain('拿不准 5'); // 显示 cap 5
    expect(result.output).toContain('……其余共 7 处。'); // 截断如实告知
  });

  it('CR-7：needsVerificationTotal（真总数 15 > 列表 cap 10）→ 头行/尾行报 15 不缩水为列表长', async () => {
    writeReadyProject();
    setSession('suggest');
    // chainRunner 抽取层 cap 10——渲染层只见 10 条 + total 15；两层 cap 叠加不得静默缩水真值。
    const carried = Array.from({ length: 10 }, (_, i) => ({
      quote: `拿不准 ${i}`,
      subClass: 'Authenticity.medical',
    }));
    runChapterChain.mockResolvedValueOnce(
      makeSummary('accept_as_truth', carried, { needsVerificationTotal: 15 }),
    );

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('【本章 15 处建议查证】');
    expect(result.output).toContain('拿不准 4');
    expect(result.output).not.toContain('拿不准 5'); // 显示 cap 5 照旧
    expect(result.output).toContain('……其余共 15 处。');
    expect(result.output).not.toContain('共 10 处');
  });

  // ─── e) 状态门（09-25 CR 批 CR-14）：failed 链 / errors 非空不出段 ───

  it('CR-14：status=failed 或 errors 非空 → 查证段不出现（部分跑的 review 发现不当正常章发现呈现）', async () => {
    writeReadyProject();
    setSession('suggest');
    // failed 态（链中途失败——部分轮 review 产物不代表完整章审核结论）。
    runChapterChain.mockResolvedValueOnce(
      makeSummary('auto_revise', ITEMS, {
        status: 'failed',
        errors: ['multi-review parse failed ×3'],
      }),
    );

    const writeChapterTool = await fixtureChapterTool();
    const failed = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );
    expect(failed.output).not.toContain('建议查证');
    expect(failed.output).toContain('errors:'); // 失败事实照常呈现

    // errors 非空但 status completed（带伤完成）同样不出段。
    runChapterChain.mockResolvedValueOnce(
      makeSummary('accept_as_truth', ITEMS, { errors: ['node degraded: completeness'] }),
    );
    const withErrors = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );
    expect(withErrors.output).not.toContain('建议查证');

    // 对照：干净 completed + escalate 路径照常出段（状态门只拦病态，不拦正常路径）。
    runChapterChain.mockResolvedValueOnce(makeSummary('escalate_user', ITEMS));
    const clean = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );
    expect(clean.output).toContain('【本章 2 处建议查证】');
  });

  it('quote 超 60 字符 → 截断 + 省略号（quote 是定位锚非正文复刻）', async () => {
    writeReadyProject();
    setSession('suggest');
    const longQuote = '这'.repeat(80);
    runChapterChain.mockResolvedValueOnce(makeSummary('accept_as_truth', [{ quote: longQuote }]));

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('这'.repeat(60) + '……');
    expect(result.output).not.toContain('这'.repeat(61));
  });

  it('subClass 缺省 → 条目无域词括号（容缺不造数据）', async () => {
    writeReadyProject();
    setSession('suggest');
    runChapterChain.mockResolvedValueOnce(
      makeSummary('accept_as_truth', [{ quote: '拿不准的地方' }]),
    );

    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep1', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.output).toContain('  · 拿不准的地方');
    expect(result.output).not.toContain('拿不准的地方（');
  });
});

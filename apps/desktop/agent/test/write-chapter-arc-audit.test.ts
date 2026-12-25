import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { SkillExecutorRef, ToolContext, ToolResult } from '../src/types';
import type { RunSnapshotSummary } from '../src/contracts/run';
import type { SessionState } from '../src/types';
import {
  ARC_STAGNATION_CHAPTERS,
  assembleChapterChainArtifacts,
  episodeOutlinesSchema,
  recordArcAuditRequestSchema,
  sceneGraphSchema,
  type ArcAuditResult,
  type ArcBeat,
} from '@closure/shared-contracts';

// ─────────────────────────────────────────────────────────────────────────────
// Direct tests of the original arc consumer helpers, plus one real C10 entry
// refusal. Synthetic child/tool outputs exercise dispatch, parser/record operands
// and exclusion of automatic consequences. No accepted native read scope, source
// validator or completed-input witness is manufactured. These are not successful
// whole-writer/native-source integration tests. Backend history tests are separate.
// ─────────────────────────────────────────────────────────────────────────────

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

/** 合法 volume close beat（本章声明）。 */
function volumeCloseBeat(episodeId: string, episodeIndex: number, arcRef = 'phase-1'): ArcBeat {
  return {
    id: `${arcRef}::${episodeId}::close`,
    episodeId,
    episodeIndex,
    arcRef,
    arcKind: 'volume',
    action: 'close',
    grounding: '城门在他身后轰然关闭。',
  };
}

/** 合法 arc-audit-agent 输出（content schema：无 arcRef/arcKind/span——caller 派生覆写）。 */
const ARC_AUDIT_CONTENT = {
  arcSummary: {
    synopsis: '主角从荒野抵达 B 城并在城门决战中完成第一卷的目标。',
    lineSections: [{ lineId: 'line-main', name: '主线', summary: '推进至城门收束' }],
    characterArcs: [{ characterId: 'char-1', summary: '从逃避到直面' }],
    openThreads: ['南方的信未拆'],
  },
  findings: [
    {
      category: 'volume-arc',
      route: 'defect',
      verdict: 'under-developed',
      entityId: 'phase-1',
      entityLabel: '第一卷卷弧',
      quote: '他推开门，走了进去。',
      location: '第8章段2',
      explanation: '卷 climax 落定仓促，反派动机未铺垫',
      suggestedFix: '下卷补反派视角场',
    },
    {
      category: 'character-arc',
      route: 'deviation',
      verdict: 'drifted',
      entityId: 'char-1',
      entityLabel: '主角成长弧',
      quote: '我没有别的选择。',
      location: '第6章段1',
      explanation: '正文让主角主动放弃成长弧的关键转折，走了另一条路',
      suggestedFix: '登记决策：成长弧改走被动觉醒线',
    },
    {
      category: 'arc-drift',
      route: 'gray',
      verdict: 'stalled',
      entityId: 'line-side',
      entityLabel: '支线：密信',
      quote: '信还在怀里。',
      location: '第5章段3',
      explanation: '支线停滞可能是故意的压抑期',
      suggestedFix: '下卷安排密信揭露或明示搁置',
    },
  ],
  degraded: false,
};

describe('write_chapter original arc consumer unit / C10 entry refusal', () => {
  let projectPath = '';
  let runChapterChain: Mock<SkillExecutorRef['runChapterChain']>;
  let runAgentWithExplicitSystem: Mock<SkillExecutorRef['runAgentWithExplicitSystem']>;
  let decisionWrite: Mock<(raw: unknown, context: ToolContext) => Promise<ToolResult>>;
  let ctx: ToolContext;

  /** 注册 mock query_arc（返指定 beats）。 */
  async function registerQueryArc(beats: ArcBeat[]) {
    const { registry } = await import('../src/tool/registry');
    const execute = vi.fn(
      async (_raw: unknown, _context: ToolContext): Promise<ToolResult> => ({
        title: 'mock',
        output: '',
        metadata: { ok: true, beatCount: beats.length, beats, truncated: false },
      }),
    );
    registry.register({
      id: 'query_arc',
      description: 'mock',
      parameters: z.object({}),
      execute,
    });
    return execute;
  }

  /** Legacy/unverified payload used only to verify it is not machine input. */
  async function registerQueryArcSummary(rows: unknown[], extra: Record<string, unknown> = {}) {
    const { registry } = await import('../src/tool/registry');
    const execute = vi.fn(async () => ({
      title: 'mock',
      output: '',
      metadata: { ok: true, count: rows.length, summaries: rows, ...extra },
    }));
    registry.register({
      id: 'query_arc_summary',
      description: 'mock',
      parameters: z.object({}),
      execute,
    });
    return execute;
  }

  /** Historical acknowledgement only; no native qualification is mocked. */
  async function registerRecordArcAudit(extra: Record<string, unknown> = {}) {
    const { registry } = await import('../src/tool/registry');
    const execute = vi.fn(async (raw: unknown, _context: ToolContext): Promise<ToolResult> => {
      const params = recordArcAuditRequestSchema.parse(raw);
      return {
        title: 'record_arc_audit: history fixture',
        output: 'unverified history',
        metadata: {
          ok: true,
          recorded: true,
          qualified: false,
          arcRef: params.result.arcRef,
          auditKind: params.auditKind,
          findingsCount: params.result.findings.length,
          ...extra,
        },
      };
    });
    registry.register({
      id: 'record_arc_audit',
      description: 'history fixture',
      parameters: recordArcAuditRequestSchema,
      execute,
    });
    return execute;
  }

  function makeAcceptSummary(beats?: ArcBeat[]): RunSnapshotSummary {
    return {
      status: 'completed',
      routeDecision: { decision: 'accept_as_truth', reason: '通过' },
      ...(beats ? { arcEmergenceBeats: beats } : {}),
      errors: [],
    };
  }

  function readArcFixture() {
    return z
      .object({
        episode_outlines: episodeOutlinesSchema,
        scene_graph: sceneGraphSchema,
        outline: z.object({ phases: z.array(z.unknown()) }),
      })
      .parse(JSON.parse(readFileSync(path.join(projectPath, 'project.yaml'), 'utf8')));
  }

  function extendEpisodeFixture(count: number): void {
    const file = path.join(projectPath, 'project.yaml');
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.episode_outlines = Array.from({ length: count }, (_, index) => ({
      id: `ep${index + 1}`,
      index,
      title: `第${index + 1}章`,
    }));
    writeFileSync(file, JSON.stringify(doc), 'utf8');
  }

  /** Explicit unit entry into the original consumer, never a native completion. */
  async function runArcConsumer(
    summary: RunSnapshotSummary,
    episodeId = 'ep2',
    extra?: { assetCards?: unknown[] },
  ) {
    const fixture = readArcFixture();
    const { runArcAuditPostSettle } = await import('../src/tool/writeChapter/arcAuditPostSettle');
    const lines = await runArcAuditPostSettle({
      summary,
      ctx,
      episodeId,
      episodeOutlines: fixture.episode_outlines,
      sceneGraph: fixture.scene_graph,
      outlinePhases: fixture.outline.phases,
      ...(extra?.assetCards ? { assetCards: extra.assetCards as never } : {}),
    });
    expect(runChapterChain).not.toHaveBeenCalled();
    return { output: lines.join('\n') };
  }
  /** Observe the original Director feedback branch without claiming writer entry. */
  async function runDirectorConsumer() {
    const fixture = readArcFixture();
    const artifacts = assembleChapterChainArtifacts(
      { scene_graph: fixture.scene_graph, episode_outlines: fixture.episode_outlines },
      'ep2',
      { goal: 'g' },
    );
    artifacts.outline_phases = fixture.outline.phases;
    const { dispatchDirectorAndAuthorInfoRelease } = await import(
      '../src/tool/writeChapter/directorDispatch'
    );
    await dispatchDirectorAndAuthorInfoRelease(
      'ep2',
      { goal: 'g' },
      artifacts,
      ctx,
      false,
      fixture.episode_outlines,
    );
    expect(runChapterChain).not.toHaveBeenCalled();
    return artifacts;
  }
  beforeEach(async () => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-arc-audit-'));
    runChapterChain = vi
      .fn<SkillExecutorRef['runChapterChain']>()
      .mockRejectedValue(new Error('unexpected chapter-chain dispatch in arc consumer unit'));
    runAgentWithExplicitSystem = vi.fn<SkillExecutorRef['runAgentWithExplicitSystem']>(
      async (_sid, role) => {
        if (role === 'director-agent')
          return { content: JSON.stringify({ infoRelease: [], emotionPoints: [] }) };
        if (role === 'arc-audit-agent') return { content: JSON.stringify(ARC_AUDIT_CONTENT) };
        throw new Error(`unexpected child role: ${role}`);
      },
    );
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: {
        runChapterChain,
        runAgentWithExplicitSystem,
        runSubagent: vi
          .fn<SkillExecutorRef['runSubagent']>()
          .mockRejectedValue(new Error('unexpected subagent')),
        executeSkillByName: vi
          .fn<SkillExecutorRef['executeSkillByName']>()
          .mockRejectedValue(new Error('unexpected skill')),
      },
    };
    mockedGetSession.mockReset();
    setSession('suggest');
    decisionWrite = vi
      .fn<(raw: unknown, context: ToolContext) => Promise<ToolResult>>()
      .mockRejectedValue(new Error('unproved arc output must not register decisions'));
    const { registry } = await import('../src/tool/registry');
    registry.register({
      id: 'story_decisions_update',
      description: 'unexpected decision routing sentinel',
      parameters: z.unknown(),
      execute: decisionWrite,
    });
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({
        meta: {
          id: 'proj-1',
          name: 'demo',
          type: 'novel',
          version: 1,
          created_at: '2026-08-17T00:00:00Z',
          updated_at: '2026-08-17T00:00:00Z',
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
          lines: [
            { id: 'line-main', name: '主线', topology_role: 'converging' },
            { id: 'line-side', name: '密信支线', topology_role: 'side' },
          ],
        },
        outline: {
          phases: [
            {
              id: 'phase-1',
              title: '第一卷',
              goal: '抵达 B 城',
              climax: '城门决战',
              hook: '南方的信',
            },
          ],
        },
        promise_registry: { promises: [], beats: [], version: 0 },
        episode_outlines: [
          { id: 'ep1', index: 0, title: '开篇' },
          { id: 'ep2', index: 1, title: '入城' },
        ],
      }),
      'utf8',
    );
  });

  afterEach(() => {
    try {
      expect(decisionWrite).not.toHaveBeenCalled();
    } finally {
      rmBestEffort(projectPath);
      vi.resetModules();
    }
  });

  /** 从 runAgentWithExplicitSystem 调用记录过滤某 role 的调用。 */
  function callsForRole(role: string): unknown[][] {
    return runAgentWithExplicitSystem.mock.calls.filter((c) => c[1] === role);
  }

  // ─── (a) dispatch 门控：无 close beat → 零派发（AC2）───

  it('本章无卷弧 close beat（仅 advance / 零 beats）→ arc-audit 零派发 + 无停滞 → 零成本路径', async () => {
    const queryBeats = await registerQueryArc([
      {
        id: 'b1',
        episodeId: 'ep2',
        episodeIndex: 1,
        arcRef: 'line-main',
        arcKind: 'line',
        action: 'advance',
      },
    ]);
    const summary = makeAcceptSummary([
      {
        id: 'b1',
        episodeId: 'ep2',
        episodeIndex: 1,
        arcRef: 'line-main',
        arcKind: 'line',
        action: 'advance',
      },
    ]);
    const recordExecute = await registerRecordArcAudit();

    const result = await runArcConsumer(summary);

    expect(queryBeats).toHaveBeenCalledTimes(1);
    expect(callsForRole('arc-audit-agent')).toHaveLength(0);
    expect(recordExecute).not.toHaveBeenCalled();
    expect(result.output).not.toContain('弧审核');

    const emptyRead = await registerQueryArc([]);
    const noBeats = await runArcConsumer(makeAcceptSummary([]));
    expect(emptyRead).toHaveBeenCalledTimes(1);
    expect(callsForRole('arc-audit-agent')).toHaveLength(0);
    expect(recordExecute).not.toHaveBeenCalled();
    expect(noBeats.output).toBe('');
  });

  it('query_arc 未注册时原始 post-settle 跳过弧审，不派发或声称完成', async () => {
    const summary = makeAcceptSummary([volumeCloseBeat('ep2', 1)]);
    const record = await registerRecordArcAudit();

    const result = await runArcConsumer(summary);

    expect(callsForRole('arc-audit-agent')).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();
    expect(result.output).not.toContain('弧审核');
  });

  // ─── (b) close beat 命中 → 大审派发 + record + 文案 ───

  it('卷弧 close beat 保留原始解析与记录参数，但只呈未核实历史和诊断，不声称完成', async () => {
    const allBeats: ArcBeat[] = [
      {
        id: 'b0',
        episodeId: 'ep1',
        episodeIndex: 0,
        arcRef: 'phase-1',
        arcKind: 'volume',
        action: 'advance',
      },
      volumeCloseBeat('ep2', 1),
    ];
    await registerQueryArc(allBeats);
    await registerQueryArcSummary([]);
    const recordExecute = await registerRecordArcAudit();
    const summary = makeAcceptSummary([volumeCloseBeat('ep2', 1)]);

    const result = await runArcConsumer(summary);

    // 大审派发一次（closure）
    const arcCalls = callsForRole('arc-audit-agent');
    expect(arcCalls).toHaveLength(1);
    // 未核实 arc child 的工具权限在所有档位都只读。
    const opts = arcCalls[0][3] as { allowedTools?: string[] };
    expect(opts.allowedTools).toContain('read_chapters');
    expect(opts.allowedTools).not.toContain('story_decisions_update');
    // vars：arcContext 含 phase 结构 + 章清单（span #0-#1 → ep1+ep2）；requirement closure 大审
    const vars = arcCalls[0][2] as Record<string, string>;
    expect(vars.arcContext).toContain('phase-1');
    expect(vars.arcContext).toContain('ep2');
    expect(vars.requirement).toContain('closure');
    // Original record request once; this isolated fixture proves no SQLite effect.
    expect(recordExecute).toHaveBeenCalledTimes(1);
    const recordParams = recordArcAuditRequestSchema.parse(recordExecute.mock.calls[0][0]);
    expect(recordParams.auditKind).toBe('closure');
    // 机械字段 caller 派生覆写（不信 LLM 回显——content schema 本就无这些字段）
    expect(recordParams.result.arcRef).toBe('phase-1');
    expect(recordParams.result.arcKind).toBe('volume');
    expect(recordParams.result.span.fromEpisodeIndex).toBe(0);
    expect(recordParams.result.span.toEpisodeIndex).toBe(1);
    // Counts describe a returned draft followed by unverified author diagnostics.
    expect(result.output).toContain('弧审核');
    expect(result.output).toContain('defect 1/deviation 1/gray 1');
    expect(result.output).toContain('卷摘要草稿已返回');
    expect(result.output).toContain('已留存未核实历史');
    expect(result.output).toContain('来源资格未核实');
    expect(result.output).not.toContain('大审完成');
    expect(result.output).not.toContain('卷摘要已物化');
    expect(callsForRole('adjudicator-agent')).toHaveLength(0);
  });

  it('close beat 但全量 beats 无该弧区间（读窗截断）→ 不假跑，文案告知（永不静默 fail）', async () => {
    // query_arc 只回本章 close beat（该弧早期 beat 被最近窗截断）→ deriveArcSpan 单 beat 区间退化 #1-#1？
    // ——不：单 beat 也可派 span（min=max）。真「无区间」= 全量 beats 里没有该 arcRef 的任何 beat。
    await registerQueryArc([
      {
        id: 'other',
        episodeId: 'ep1',
        episodeIndex: 0,
        arcRef: 'line-main',
        arcKind: 'line',
        action: 'advance',
      },
    ]);
    const recordExecute = await registerRecordArcAudit();
    const summary = makeAcceptSummary([volumeCloseBeat('ep2', 1, 'phase-missing')]);

    const result = await runArcConsumer(summary);

    expect(callsForRole('arc-audit-agent')).toHaveLength(0);
    expect(recordExecute).not.toHaveBeenCalled();
    expect(result.output).toContain('不可解析');
  });

  it('大审派发/解析失败 → 文案告知未审（不假 pass，mirror adjudicator graceful）', async () => {
    await registerQueryArc([volumeCloseBeat('ep2', 1)]);
    await registerQueryArcSummary([]);
    const record = await registerRecordArcAudit();
    runAgentWithExplicitSystem.mockImplementation(async (_sid: string, role: string) => {
      if (role === 'arc-audit-agent') return { content: 'totally not json' };
      if (role === 'director-agent')
        return { content: JSON.stringify({ infoRelease: [], emotionPoints: [] }) };
      return { content: '{}' };
    });
    const summary = makeAcceptSummary([volumeCloseBeat('ep2', 1)]);

    const result = await runArcConsumer(summary);

    expect(callsForRole('arc-audit-agent')).toHaveLength(1);
    expect(record).not.toHaveBeenCalled();
    expect(result.output).toContain('派发/解析失败');
    expect(result.output).toContain('本次未审');
  });

  // ─── (c) 停滞触发；未核实历史不得防重 ───

  it('活跃弧不误触（线弧末拍距今 1 章 <= N=10）→ 不派专注审（AC4）', async () => {
    // line-side 末拍 ep1(#0)，当前 ep2(#1)——gap 1 不足阈值，即使已有同窗 stagnation 行也不该触发。
    const stagnantBeat: ArcBeat = {
      id: 's0',
      episodeId: 'ep1',
      episodeIndex: 0,
      arcRef: 'line-side',
      arcKind: 'line',
      action: 'advance',
    };
    const queryBeats = await registerQueryArc([stagnantBeat]);
    await registerQueryArcSummary([]);
    const recordExecute = await registerRecordArcAudit();
    const summary = makeAcceptSummary([]);

    const result = await runArcConsumer(summary);

    expect(queryBeats).toHaveBeenCalledTimes(1);
    expect(callsForRole('arc-audit-agent')).toHaveLength(0);
    expect(result.output).not.toContain('停滞');
    expect(recordExecute).not.toHaveBeenCalled();
  });

  it('停滞弧新窗返回 line 诊断并请求留存历史，不把未核实输出算作专注审完成', async () => {
    // 停滞窗：line-side 末拍 ep1(#0)，当前 ep12(#11)——gap 11 > 10 停滞。
    const episodes = Array.from({ length: 13 }, (_, i) => ({
      id: `ep${i + 1}`,
      index: i,
      title: `第${i + 1}章`,
    }));
    const doc = JSON.parse(
      await import('node:fs').then((fs) =>
        fs.readFileSync(path.join(projectPath, 'project.yaml'), 'utf8'),
      ),
    );
    doc.episode_outlines = episodes;
    doc.scene_graph.nodes.push({
      id: 's12',
      episodeId: 'ep12',
      storyTime: 12,
      presentationOrder: { chapter: 12, pos: 0 },
    });
    await import('node:fs').then((fs) =>
      fs.writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8'),
    );

    const stagnantBeat: ArcBeat = {
      id: 's0',
      episodeId: 'ep1',
      episodeIndex: 0,
      arcRef: 'line-side',
      arcKind: 'line',
      action: 'advance',
    };
    await registerQueryArc([stagnantBeat]);
    await registerQueryArcSummary([]);
    const recordExecute = await registerRecordArcAudit();
    runAgentWithExplicitSystem.mockImplementation(async (_sid: string, role: string) => {
      if (role === 'director-agent')
        return { content: JSON.stringify({ infoRelease: [], emotionPoints: [] }) };
      if (role === 'arc-audit-agent') {
        // 停滞专注审输出：无 arcSummary（该弧未完，摘要无终态语义）
        return {
          content: JSON.stringify({
            findings: [
              {
                category: 'arc-drift',
                route: 'defect',
                verdict: 'stalled',
                entityId: 'line-side',
                entityLabel: '密信支线',
                quote: '信还在怀里。',
                location: '第1章段3',
                explanation: '12 章无推进，非铺垫是遗忘',
                suggestedFix: '下章安排密信揭露',
              },
            ],
            degraded: false,
          }),
        };
      }
      return { content: '{}' };
    });
    const summary = makeAcceptSummary([]);

    const result = await runArcConsumer(summary, 'ep12');

    const arcCalls = callsForRole('arc-audit-agent');
    expect(arcCalls).toHaveLength(1);
    const vars = arcCalls[0][2] as Record<string, string>;
    expect(vars.requirement).toContain('stagnation');
    expect(vars.requirement).toContain('已连续 11 章无新节拍');
    // Record operand retains stagnation + line; no native/SQLite completion is proved.
    expect(recordExecute).toHaveBeenCalledTimes(1);
    const recordParams = recordArcAuditRequestSchema.parse(recordExecute.mock.calls[0][0]);
    expect(recordParams.auditKind).toBe('stagnation');
    expect(recordParams.result.arcKind).toBe('line');
    expect(recordParams.result.arcSummary).toBeUndefined();
    expect(result.output).toContain('停滞弧「line-side」专注审输出已返回');
    expect(result.output).toContain('已留存未核实历史');
    expect(result.output).not.toContain('专注审完成');
    expect(callsForRole('adjudicator-agent')).toHaveLength(0);
    expect(result.output).toContain('stalled');
  });

  it('growth 弧停滞 → 专注审 arcKind 诚实标注 growth（终审 F2：不落 line 错标）', async () => {
    // 停滞窗：growth:char-1 末拍 ep1(#0)，当前 ep12(#11)——gap 11 > 10 停滞；growth 弧参与停滞检测（角色弧停滞）。
    const episodes = Array.from({ length: 13 }, (_, i) => ({
      id: `ep${i + 1}`,
      index: i,
      title: `第${i + 1}章`,
    }));
    const doc = JSON.parse(
      await import('node:fs').then((fs) =>
        fs.readFileSync(path.join(projectPath, 'project.yaml'), 'utf8'),
      ),
    );
    doc.episode_outlines = episodes;
    doc.scene_graph.nodes.push({
      id: 's12',
      episodeId: 'ep12',
      storyTime: 12,
      presentationOrder: { chapter: 12, pos: 0 },
    });
    await import('node:fs').then((fs) =>
      fs.writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8'),
    );

    const stagnantBeat: ArcBeat = {
      id: 'g0',
      episodeId: 'ep1',
      episodeIndex: 0,
      arcRef: 'growth:char-1',
      arcKind: 'growth',
      action: 'advance',
    };
    await registerQueryArc([stagnantBeat]);
    await registerQueryArcSummary([]);
    const recordExecute = await registerRecordArcAudit();
    runAgentWithExplicitSystem.mockImplementation(async (_sid: string, role: string) => {
      if (role === 'director-agent')
        return { content: JSON.stringify({ infoRelease: [], emotionPoints: [] }) };
      if (role === 'arc-audit-agent')
        return { content: JSON.stringify({ findings: [], degraded: false }) };
      return { content: '{}' };
    });
    const summary = makeAcceptSummary([]);

    const observed = await runArcConsumer(summary, 'ep12');

    expect(recordExecute).toHaveBeenCalledTimes(1);
    const recordParams = recordArcAuditRequestSchema.parse(recordExecute.mock.calls[0][0]);
    expect(recordParams.auditKind).toBe('stagnation');
    expect(recordParams.result.arcRef).toBe('growth:char-1');
    expect(recordParams.result.arcKind).toBe('growth');
    // arcContext 结构段：growth 分支带 characterId（前缀剥离），不查 scene_graph lines
    const vars = callsForRole('arc-audit-agent')[0][2] as Record<string, string>;
    expect(vars.arcContext).toContain('characterId:char-1');
    expect(observed.output).toContain('未核实输出未列出 findings');
    expect(observed.output).toContain('不能据此判定通读完成或没有问题');
  });

  it('同窗未核实历史及伪造 qualified 标记不能抑制停滞诊断，也不进入 priorSummaries', async () => {
    const episodes = Array.from({ length: 13 }, (_, i) => ({
      id: `ep${i + 1}`,
      index: i,
      title: `第${i + 1}章`,
    }));
    const doc = JSON.parse(
      await import('node:fs').then((fs) =>
        fs.readFileSync(path.join(projectPath, 'project.yaml'), 'utf8'),
      ),
    );
    doc.episode_outlines = episodes;
    doc.scene_graph.nodes.push({
      id: 's12',
      episodeId: 'ep12',
      storyTime: 12,
      presentationOrder: { chapter: 12, pos: 0 },
    });
    await import('node:fs').then((fs) =>
      fs.writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8'),
    );

    const stagnantBeat: ArcBeat = {
      id: 's0',
      episodeId: 'ep1',
      episodeIndex: 0,
      arcRef: 'line-side',
      arcKind: 'line',
      action: 'advance',
    };
    await registerQueryArc([stagnantBeat]);
    // The legacy span covers the window but supplies no native completed input.
    const historyRead = await registerQueryArcSummary(
      [
        {
          arcRef: 'line-side',
          arcKind: 'line',
          auditKind: 'stagnation',
          fromEpisodeIndex: 0,
          toEpisodeIndex: 0,
          result: { findings: [], degraded: false },
          tokenEstimate: 10,
          producedAt: '2026-08-17T00:00:00Z',
        },
      ],
      { qualified: true, qualification: { status: 'current' } },
    );
    const recordExecute = await registerRecordArcAudit();
    const summary = makeAcceptSummary([]);

    const result = await runArcConsumer(summary, 'ep12');

    expect(callsForRole('arc-audit-agent')).toHaveLength(1);
    expect(recordExecute).toHaveBeenCalledTimes(1);
    expect(historyRead).not.toHaveBeenCalled();
    const vars = callsForRole('arc-audit-agent')[0][2] as Record<string, string>;
    expect(vars.priorSummaries).toContain('历史弧审缺少原生完成输入证明');
    expect(vars.priorSummaries).not.toContain('line-side');
    expect(result.output).toContain('来源资格未核实');
    expect(result.output).not.toContain('专注审完成');
    expect(callsForRole('adjudicator-agent')).toHaveLength(0);
  });

  // ─── (d) 三档标签仅为作者诊断，不自动路由 ───

  it('suggest 档保留 defect/deviation/gray 原句与建议为作者诊断，不自动登记或派裁决器', async () => {
    await registerQueryArc([volumeCloseBeat('ep2', 1)]);
    await registerQueryArcSummary([]);
    await registerRecordArcAudit();
    const summary = makeAcceptSummary([volumeCloseBeat('ep2', 1)]);

    const result = await runArcConsumer(summary);

    expect(result.output).toContain('待作者核实的诊断草稿');
    expect(result.output).toContain('未核实/defect/volume-arc/under-developed');
    expect(result.output).toContain('未核实/deviation/character-arc');
    expect(result.output).toContain('未核实/gray/arc-drift');
    expect(result.output).toContain('卷 climax 落定仓促');
    expect(result.output).toContain('信还在怀里。');
    expect(result.output).toContain('第5章段3');
    expect(result.output).toContain('第8章段2');
    expect(result.output).toContain('第6章段1');
    expect(result.output).toContain('我没有别的选择。');
    expect(result.output).toContain('登记决策：成长弧改走被动觉醒线');
    expect(result.output).toContain('下卷安排密信揭露或明示搁置');
    expect(callsForRole('adjudicator-agent')).toHaveLength(0);
    expect(result.output).not.toContain('弧语境裁决器初审');
    expect(result.output).not.toContain('建议登记的决策');
    expect(decisionWrite).not.toHaveBeenCalled();
  });

  it('auto 档未核实弧审仍只读：不授 story_decisions_update，也不自动路由 gray findings', async () => {
    setSession('auto');
    await registerQueryArc([volumeCloseBeat('ep2', 1)]);
    await registerQueryArcSummary([]);
    await registerRecordArcAudit();
    const summary = makeAcceptSummary([volumeCloseBeat('ep2', 1)]);

    const result = await runArcConsumer(summary);

    const arcCalls = callsForRole('arc-audit-agent');
    expect(arcCalls).toHaveLength(1);
    const opts = arcCalls[0][3] as { allowedTools?: string[] };
    expect(opts.allowedTools).not.toContain('story_decisions_update');
    expect(opts.allowedTools).toContain('read_chapters');
    const vars = arcCalls[0][2] as Record<string, string>;
    expect(vars.requirement).toContain('不得登记创作决策');
    expect(vars.requirement).not.toContain('autoApply=true');
    expect(result.output).not.toContain('已被授权审内登记');
    expect(result.output).toContain('待作者核实的诊断草稿');
    expect(callsForRole('adjudicator-agent')).toHaveLength(0);
    expect(decisionWrite).not.toHaveBeenCalled();
  });

  // ─── (e) 未核实历史不投影为 Director 反哺───

  it('未核实历史 findings 不进入 Director arcFeedback，即使旧工具仍返回 summaries', async () => {
    await registerQueryArc([]);
    const historyRead = await registerQueryArcSummary([
      {
        arcRef: 'phase-1',
        arcKind: 'volume',
        auditKind: 'closure',
        fromEpisodeIndex: 0,
        toEpisodeIndex: 1,
        result: {
          findings: [
            {
              category: 'volume-arc',
              route: 'defect',
              verdict: 'under-developed',
              entityId: 'phase-1',
              entityLabel: '第一卷卷弧',
              quote: 'q',
              location: 'l',
              explanation: 'e',
              suggestedFix: '下卷补反派视角',
            },
          ],
          degraded: false,
        },
        tokenEstimate: 10,
        producedAt: '2026-08-17T01:00:00Z',
      },
    ]);

    await runDirectorConsumer();

    const directorCalls = callsForRole('director-agent');
    expect(directorCalls).toHaveLength(1);
    const vars = directorCalls[0][2] as Record<string, string>;
    expect(vars.arcFeedback).toBe('');
    expect(JSON.stringify(vars)).not.toContain('下卷补反派视角');
    expect(historyRead).not.toHaveBeenCalled();
  });

  it('无弧审时原始 Director 仍接收空 arcFeedback，不读取历史', async () => {
    await registerQueryArc([]);
    const historyRead = await registerQueryArcSummary([]);

    await runDirectorConsumer();

    const directorCalls = callsForRole('director-agent');
    expect(directorCalls).toHaveLength(1);
    const vars = directorCalls[0][2] as Record<string, string>;
    expect(vars.arcFeedback).toBe('');
    expect(historyRead).not.toHaveBeenCalled();
  });

  // ─── (f) 实际 C10 写章入口拒绝；不伪造 accepted native context ───

  it('C10 原始写章入口缺少 native author/read scope 时拒绝：零弧消费且逐字保留作者卷纲', async () => {
    const queryBeats = await registerQueryArc([volumeCloseBeat('ep2', 1)]);
    const historyRead = await registerQueryArcSummary(
      [
        {
          arcRef: 'phase-1',
          arcKind: 'volume',
          auditKind: 'closure',
          fromEpisodeIndex: 0,
          toEpisodeIndex: 1,
          result: {
            arcSummary: { synopsis: '未核实卷摘要不得进入写章', lineSections: [], openThreads: [] },
            findings: ARC_AUDIT_CONTENT.findings,
            degraded: false,
          },
          producedAt: '2026-08-17T01:00:00Z',
          tokenEstimate: 10,
        },
      ],
      { qualified: true, qualification: { status: 'current' } },
    );
    const record = await registerRecordArcAudit();
    const sourcePath = path.join(projectPath, 'project.yaml');
    const before = readFileSync(sourcePath);
    const phases = readArcFixture().outline.phases;
    const { writeChapterTool } = await import('../src/tool/write-chapter');

    const result = await writeChapterTool.execute(
      { episodeId: 'ep2', chapterBrief: { goal: 'g' } },
      ctx,
    );

    expect(result.metadata).toEqual({
      type: 'read-context-unavailable',
      reason: 'legacy-missing-evidence',
    });
    expect(result.output).toContain('请先通过作者问题确定本次阅读的目标章、视角与故事时间');
    expect(ctx.nativeTurnReference).toBeUndefined();
    expect(ctx.manualChapter).toBeUndefined();
    expect(ctx.skillExecutor?.resolveNativeReadContext).toBeUndefined();
    expect(ctx.skillExecutor?.prepareChapterOperation).toBeUndefined();
    expect(runChapterChain).not.toHaveBeenCalled();
    expect(runAgentWithExplicitSystem).not.toHaveBeenCalled();
    expect(ctx.skillExecutor?.runSubagent).not.toHaveBeenCalled();
    expect(ctx.skillExecutor?.executeSkillByName).not.toHaveBeenCalled();
    expect(queryBeats).not.toHaveBeenCalled();
    expect(historyRead).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(result.metadata).not.toHaveProperty('arc_snapshot');
    expect(JSON.stringify(result)).not.toContain('未核实卷摘要不得进入写章');
    expect(JSON.stringify(result)).not.toContain('下卷补反派视角');
    expect(readFileSync(sourcePath)).toEqual(before);
    expect(readArcFixture().outline.phases).toEqual(phases);
    expect(phases).toEqual([
      { id: 'phase-1', title: '第一卷', goal: '抵达 B 城', climax: '城门决战', hook: '南方的信' },
    ]);
  });

  it.each([
    'ok-only',
    'unverified-history',
    'forged-current',
    'failed-recording',
    'foreign-acknowledgement',
  ] as const)(
    'original arc consumer distinguishes %s from qualified completion and preserves author diagnostics without auto-routing',
    async (acknowledgement) => {
      setSession('auto');
      await registerQueryArc([volumeCloseBeat('ep2', 1)]);
      await registerQueryArcSummary([]);
      const extra: Record<string, unknown> =
        acknowledgement === 'ok-only'
          ? { recorded: undefined }
          : acknowledgement === 'forged-current'
            ? {
                qualified: true,
                qualification: { status: 'current' },
                completed: true,
                basis: { sourceRefs: ['caller-supplied'] },
              }
            : acknowledgement === 'failed-recording'
              ? { ok: false, recorded: false }
              : acknowledgement === 'foreign-acknowledgement'
                ? { arcRef: 'foreign-arc' }
                : {};
      const record = await registerRecordArcAudit(extra);
      runAgentWithExplicitSystem.mockImplementation(async (_session: string, role: string) =>
        role === 'arc-audit-agent'
          ? {
              content: JSON.stringify({
                ...ARC_AUDIT_CONTENT,
                completed: true,
                qualified: true,
                basis: { sourceRefs: ['model-supplied'] },
              }),
            }
          : { content: JSON.stringify({ infoRelease: [], emotionPoints: [] }) },
      );
      const summary = makeAcceptSummary([volumeCloseBeat('ep2', 1)]);
      const observed = await runArcConsumer(summary);
      expect(record).toHaveBeenCalledTimes(1);
      const operand = recordArcAuditRequestSchema.parse(record.mock.calls[0][0]);
      expect(operand.result.arcRef).toBe('phase-1');
      expect(operand.auditKind).toBe('closure');
      expect(operand.result.span).toEqual({ fromEpisodeIndex: 1, toEpisodeIndex: 1 });
      expect(operand.result).not.toHaveProperty('basis');
      expect(operand.result).not.toHaveProperty('completed');
      expect(operand.result).not.toHaveProperty('qualified');
      expect(observed.output).toContain('来源资格未核实');
      expect(observed.output).toContain('卷 climax 落定仓促');
      expect(observed.output).toContain('未核实/gray/arc-drift');
      expect(observed.output).not.toContain('大审完成');
      expect(observed.output).not.toContain('卷摘要已物化');
      expect(observed.output).not.toContain('弧语境裁决器初审');
      expect(callsForRole('adjudicator-agent')).toHaveLength(0);
      expect(decisionWrite).not.toHaveBeenCalled();
      const options = callsForRole('arc-audit-agent')[0][3] as { allowedTools: string[] };
      expect(options.allowedTools).not.toContain('story_decisions_update');
      const recorded =
        acknowledgement === 'unverified-history' || acknowledgement === 'forged-current';
      expect(observed.output).toContain(recorded ? '已留存未核实历史' : '历史留存未获确认');
      const artifacts = await runDirectorConsumer();
      expect(callsForRole('director-agent')).toHaveLength(1);
      const director = callsForRole('director-agent')[0][2] as Record<string, string>;
      expect(director.arcFeedback).toBe('');
      expect(artifacts.arc_snapshot).toBeUndefined();
      expect(artifacts.outline_phases).toEqual(readArcFixture().outline.phases);
    },
  );

  it.each([
    'before-query',
    'all-beats-query',
    'arc-span-query',
    'dispatch-return',
    'dispatch-throw',
    'record-return',
    'record-throw',
  ] as const)(
    'optional arc cancellation at %s resolves distinctly, preserves the settled summary and starts no later work',
    async (boundary) => {
      extendEpisodeFixture(ARC_STAGNATION_CHAPTERS + 2);
      const episodeId = `ep${ARC_STAGNATION_CHAPTERS + 2}`;
      const closeBeat = volumeCloseBeat(episodeId, ARC_STAGNATION_CHAPTERS + 1);
      const beats: ArcBeat[] = [
        closeBeat,
        {
          id: 'stalled-line',
          episodeId: 'ep1',
          episodeIndex: 0,
          arcRef: 'line-side',
          arcKind: 'line',
          action: 'advance',
        },
        {
          id: 'stalled-growth',
          episodeId: 'ep1',
          episodeIndex: 0,
          arcRef: 'growth:char-1',
          arcKind: 'growth',
          action: 'advance',
        },
      ];
      const query = await registerQueryArc(beats);
      const history = await registerQueryArcSummary([]);
      const record = await registerRecordArcAudit();
      const controller = new AbortController();
      ctx.abort = controller.signal;
      const emit = vi.fn<NonNullable<ToolContext['emitChainEvent']>>();
      ctx.emitChainEvent = emit;
      const summary = Object.freeze({
        ...makeAcceptSummary([closeBeat]),
        draftTitle: 'Already settled chapter',
        draftText: 'Retained chapter text.',
        draftWordCount: 4,
      });
      const retained = structuredClone(summary);
      const cancel = () => controller.abort(new Error(`optional arc cancelled: ${boundary}`));

      query.mockImplementation(async (_raw, toolContext) => {
        expect(toolContext.abort).toBe(controller.signal);
        if (
          (boundary === 'all-beats-query' && query.mock.calls.length === 1) ||
          (boundary === 'arc-span-query' && query.mock.calls.length === 2)
        )
          cancel();
        return {
          title: 'query_arc',
          output: '',
          metadata: { ok: true, beats, beatCount: beats.length, truncated: false },
        };
      });
      runAgentWithExplicitSystem.mockImplementation(async (_sessionId, role, _vars, options) => {
        expect(role).toBe('arc-audit-agent');
        expect(options?.abort).toBe(controller.signal);
        if (boundary === 'dispatch-return' || boundary === 'dispatch-throw') cancel();
        if (boundary === 'dispatch-throw') throw controller.signal.reason;
        return { content: JSON.stringify(ARC_AUDIT_CONTENT) };
      });
      record.mockImplementation(async (raw, toolContext) => {
        const request = recordArcAuditRequestSchema.parse(raw);
        expect(toolContext.abort).toBe(controller.signal);
        cancel();
        if (boundary === 'record-throw') throw controller.signal.reason;
        return {
          title: 'record_arc_audit',
          output: 'Unverified history only',
          metadata: {
            ok: true,
            recorded: true,
            qualified: false,
            arcRef: request.result.arcRef,
            auditKind: request.auditKind,
          },
        };
      });
      if (boundary === 'before-query') cancel();

      const result = await runArcConsumer(summary, episodeId);

      expect(controller.signal.aborted).toBe(true);
      expect(summary).toEqual(retained);
      expect(summary.status).toBe('completed');
      expect(summary.routeDecision?.decision).toBe('accept_as_truth');
      expect(summary.draftText).toBe('Retained chapter text.');
      expect(result.output).toContain('弧审核已取消');
      expect(result.output).toContain('既有章节结果与落盘回执保持不变');
      expect(result.output).toContain('未完成的弧审不视为已审');
      expect(result.output).not.toContain('Chapter chain failed');
      expect(result.output).not.toContain('派发/解析失败');
      expect(result.output).not.toContain('大审完成');
      expect(result.output).not.toContain('已留存未核实历史');
      expect(query).toHaveBeenCalledTimes(
        boundary === 'before-query' ? 0 : boundary === 'all-beats-query' ? 1 : 2,
      );
      expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(
        boundary.startsWith('dispatch-') || boundary.startsWith('record-') ? 1 : 0,
      );
      expect(record).toHaveBeenCalledTimes(boundary.startsWith('record-') ? 1 : 0);
      expect(result.output).toContain(
        boundary.startsWith('record-')
          ? '历史留存未获确认'
          : boundary.startsWith('dispatch-')
            ? '模型派发'
            : '节拍读取',
      );
      if (boundary.startsWith('record-')) {
        expect(result.output).toContain('取消前可能发生写入');
        expect(result.output).toContain('请核对原始回执');
        expect(result.output).toContain('结果未知时不要重放');
      }
      expect(history).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
      expect(ctx.skillExecutor?.runSubagent).not.toHaveBeenCalled();
      expect(ctx.skillExecutor?.executeSkillByName).not.toHaveBeenCalled();
      expect(decisionWrite).not.toHaveBeenCalled();
    },
  );

  it('late optional arc cancellation retains already returned unverified closure findings and stops later stagnant arcs', async () => {
    extendEpisodeFixture(ARC_STAGNATION_CHAPTERS + 2);
    const episodeId = `ep${ARC_STAGNATION_CHAPTERS + 2}`;
    const closeBeat = volumeCloseBeat(episodeId, ARC_STAGNATION_CHAPTERS + 1);
    const beats: ArcBeat[] = [
      closeBeat,
      {
        id: 'stalled-line',
        episodeId: 'ep1',
        episodeIndex: 0,
        arcRef: 'line-side',
        arcKind: 'line',
        action: 'advance',
      },
      {
        id: 'stalled-growth',
        episodeId: 'ep1',
        episodeIndex: 0,
        arcRef: 'growth:char-1',
        arcKind: 'growth',
        action: 'advance',
      },
    ];
    const query = await registerQueryArc(beats);
    const record = await registerRecordArcAudit();
    const controller = new AbortController();
    ctx.abort = controller.signal;
    query.mockImplementation(async (_raw, toolContext) => {
      expect(toolContext.abort).toBe(controller.signal);
      if (query.mock.calls.length === 3)
        controller.abort(new Error('cancel before first stagnant arc dispatch'));
      return { title: 'query_arc', output: '', metadata: { ok: true, beats } };
    });
    const summary = Object.freeze(makeAcceptSummary([closeBeat]));
    const retained = structuredClone(summary);

    const result = await runArcConsumer(summary, episodeId);

    expect(query).toHaveBeenCalledTimes(3);
    expect(callsForRole('arc-audit-agent')).toHaveLength(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(recordArcAuditRequestSchema.parse(record.mock.calls[0][0]).auditKind).toBe('closure');
    expect(result.output).toContain('已留存未核实历史');
    expect(result.output).toContain('卷 climax 落定仓促');
    expect(result.output).toContain('信还在怀里。');
    expect(result.output).toContain('下卷安排密信揭露或明示搁置');
    expect(result.output).toContain('弧审核已取消（节拍读取）');
    expect(result.output).not.toContain('Chapter chain failed');
    expect(result.output).not.toContain('专注审输出已返回');
    expect(summary).toEqual(retained);
    expect(callsForRole('adjudicator-agent')).toHaveLength(0);
  });

  it.each(['line', 'growth'] as const)(
    'stagnation cadence for %s spans consecutive chapters and ignores covered unverified history as completion',
    async (kind) => {
      const n = ARC_STAGNATION_CHAPTERS;
      extendEpisodeFixture(3 * n + 2);
      const arcRef = kind === 'growth' ? 'growth:char-1' : 'line-side';
      const beat: ArcBeat = {
        id: 'cadence-beat',
        episodeId: 'ep1',
        episodeIndex: 0,
        arcRef,
        arcKind: kind,
        action: 'advance',
      };
      const query = await registerQueryArc([beat]);
      const history = await registerQueryArcSummary(
        [
          {
            arcRef,
            arcKind: kind,
            auditKind: 'stagnation',
            fromEpisodeIndex: 0,
            toEpisodeIndex: 1000,
            result: { findings: [], degraded: false },
            tokenEstimate: 10,
            producedAt: '2026-08-17T00:00:00Z',
          },
        ],
        {
          qualified: true,
          qualification: { status: 'current' },
          auditHistory: [{ qualification: { status: 'unverified' }, coveredUntil: 1000 }],
        },
      );
      const record = await registerRecordArcAudit();
      runAgentWithExplicitSystem.mockResolvedValue({
        content: JSON.stringify({ findings: [], degraded: false }),
      });
      const observedDue: number[] = [];

      for (let gap = n; gap <= 3 * n + 1; gap++) {
        const before = callsForRole('arc-audit-agent').length;
        const result = await runArcConsumer(makeAcceptSummary([]), `ep${gap + 1}`);
        const added = callsForRole('arc-audit-agent').length - before;
        expect(added).toBeLessThanOrEqual(1);
        if ([n + 1, 2 * n + 1, 3 * n + 1].includes(gap)) {
          observedDue.push(gap);
          expect(added).toBe(1);
          expect(result.output).toContain('专注审输出已返回');
          expect(result.output).toContain('来源资格未核实');
        } else {
          expect(added).toBe(0);
          if (gap > n) {
            expect(result.output).toContain('本章尚未到期');
            expect(result.output).toContain(`按 ${n} 章间隔安排诊断`);
            expect(result.output).toContain('未据历史认定已审');
            expect(result.output).not.toContain('专注审输出已返回');
          } else expect(result.output).toBe('');
        }
      }

      expect(observedDue).toEqual([n + 1, 2 * n + 1, 3 * n + 1]);
      expect(query).toHaveBeenCalledTimes(2 * n + 5);
      expect(callsForRole('arc-audit-agent')).toHaveLength(3);
      expect(record).toHaveBeenCalledTimes(3);
      expect(history).not.toHaveBeenCalled();
      for (const call of callsForRole('arc-audit-agent')) {
        const vars = call[2] as Record<string, string>;
        expect(vars.priorSummaries).toContain('历史弧审缺少原生完成输入证明');
        expect(vars.priorSummaries).not.toContain('coveredUntil');
        expect(vars.priorSummaries).not.toContain('1000');
        expect((call[3] as { allowedTools: string[] }).allowedTools).not.toContain(
          'story_decisions_update',
        );
      }
      expect(callsForRole('adjudicator-agent')).toHaveLength(0);
      expect(decisionWrite).not.toHaveBeenCalled();
    },
  );

  it('stagnation cadence follows a newly observed last beat without a history ledger or completion claim', async () => {
    const n = ARC_STAGNATION_CHAPTERS;
    extendEpisodeFixture(n + 3);
    const episodeId = `ep${n + 3}`;
    await registerQueryArc([
      {
        id: 'old',
        episodeId: 'ep1',
        episodeIndex: 0,
        arcRef: 'line-side',
        arcKind: 'line',
        action: 'advance',
      },
    ]);
    const history = await registerQueryArcSummary([]);
    const record = await registerRecordArcAudit();
    const deferred = await runArcConsumer(makeAcceptSummary([]), episodeId);
    expect(deferred.output).toContain('本章尚未到期');
    expect(callsForRole('arc-audit-agent')).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();

    await registerQueryArc([
      {
        id: 'new',
        episodeId: 'ep2',
        episodeIndex: 1,
        arcRef: 'line-side',
        arcKind: 'line',
        action: 'advance',
      },
    ]);
    const due = await runArcConsumer(makeAcceptSummary([]), episodeId);

    expect(callsForRole('arc-audit-agent')).toHaveLength(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(due.output).toContain(`${n + 1} 章无节拍`);
    expect(due.output).toContain('专注审输出已返回');
    expect(due.output).toContain('来源资格未核实');
    expect(history).not.toHaveBeenCalled();
  });

  it('closure diagnostics remain eligible when a concurrent stagnant arc is between cadence points', async () => {
    const n = ARC_STAGNATION_CHAPTERS;
    extendEpisodeFixture(n + 3);
    const episodeId = `ep${n + 3}`;
    const close = volumeCloseBeat(episodeId, n + 2);
    await registerQueryArc([
      close,
      {
        id: 'stagnant',
        episodeId: 'ep1',
        episodeIndex: 0,
        arcRef: 'line-side',
        arcKind: 'line',
        action: 'advance',
      },
    ]);
    const history = await registerQueryArcSummary([]);
    const record = await registerRecordArcAudit();

    const result = await runArcConsumer(makeAcceptSummary([close]), episodeId);

    expect(callsForRole('arc-audit-agent')).toHaveLength(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(recordArcAuditRequestSchema.parse(record.mock.calls[0][0]).auditKind).toBe('closure');
    expect(result.output).toContain('闭合关口审计输出已返回');
    expect(result.output).toContain('本章尚未到期');
    expect(result.output).not.toContain('专注审输出已返回');
    expect(result.output).toContain('卷 climax 落定仓促');
    expect(result.output).toContain('来源资格未核实');
    expect(history).not.toHaveBeenCalled();
    expect(callsForRole('adjudicator-agent')).toHaveLength(0);
  });

  it('closure audit feeds 0-LLM characterPipelineRadar summary with arcType into arcContext', async () => {
    extendEpisodeFixture(4);
    const close = volumeCloseBeat('ep4', 3);
    await registerQueryArc([
      close,
      {
        id: 'g1',
        episodeId: 'ep1',
        episodeIndex: 0,
        arcRef: 'growth:c-hero',
        arcKind: 'growth',
        action: 'advance',
        revealLayer: 'L1_hook',
      },
    ]);
    await registerQueryArcSummary([]);
    await registerRecordArcAudit();

    const docPath = path.join(projectPath, 'project.yaml');
    const doc = JSON.parse(readFileSync(docPath, 'utf-8')) as Record<string, unknown>;
    doc.asset_cards = [
      {
        id: 'c-hero',
        type: 'character',
        name: '稳态主角',
        characterTier: 'S',
        tags: ['主角'],
        status: 'active',
        soulCraft: { arcType: 'flat_impact', readerHook: '信念如磐' },
      },
      {
        id: 'c-ally',
        type: 'character',
        name: '孤立配角',
        characterTier: 'A',
        tags: [],
        basics: { functionalRole: '队友' },
        status: 'active',
      },
    ];
    writeFileSync(docPath, JSON.stringify(doc, null, 2), 'utf-8');

    await runArcConsumer(makeAcceptSummary([close]), 'ep4', {
      assetCards: doc.asset_cards as unknown[],
    });
    const calls = callsForRole('arc-audit-agent');
    expect(calls).toHaveLength(1);
    const arcContextStr = String((calls[0]![2] as { arcContext?: string }).arcContext ?? '');
    expect(arcContextStr).toContain('characterPipelineRadar');
    expect(arcContextStr).toContain('flat_impact');
    expect(arcContextStr).toContain('L1_hook');
    expect(arcContextStr).toContain('sunflowerRisk');
  });
});

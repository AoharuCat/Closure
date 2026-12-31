import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type {
  PiNativeResearchManifestProjection,
  ResearchBrief,
  VerificationVerdict,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';
import {
  collectPostWriteAuditConsultationDossiers,
  evaluatePostWriteAuditConsultationTrigger,
} from '../src/nodes/postWriteAuditConsultation';
import {
  createResearchArchiveDependencyCapture,
  isUnqualifiedArchiveSourceCall,
} from '../src/nodes/research-archive-dependencies';
import {
  buildArchiveSourceFingerprint,
  evaluateSuspendedResearchArchiveReuse,
  nativeChapterSourceRevision,
  resolveSuspendedArchiveReentry,
} from '../src/nodes/researchArchiveReuseHelper';
import {
  AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY,
  formatAuthorPlanOverridePhase1Notice,
  type AuthorPlanOverrideAck,
} from '../src/nodes/writerNodeAuthorialHelper';
import { applyEscalateBelt } from '../src/nodes/writer-node';
import { createReadonlyConvergenceGuard } from '../src/runtime/workflow/childReadonlyGuards';
import {
  CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS,
  CHAIN_CONSULTATION_HARD_CAPS,
  DEFAULT_CHAIN_CONSULTATION_LIMITS,
  POSTWRITE_CONSULTATION_LIMITS,
  PREWRITE_CONSULTATION_LIMITS,
  createChainConsultationBudget,
  executeChainDeepResearch,
  executeChainPlotCouncil,
  type ChainConsultationContext,
} from '../src/tool/chain-consultation-tools';
import type { ToolContext } from '../src/types';
import {
  computeBriefHash,
  createWriterNode,
  type ArchivedResearchBrief,
  type WriterArchiveIo,
  type WriterVerificationOutcome,
} from './nativeWriterFixture';

const makeConsultCtx = (
  abort: AbortSignal,
  runChildAgent: ChainConsultationContext['runChildAgent'],
): ChainConsultationContext => ({
  projectPath: '/proj',
  leaderSessionId: 's1',
  episodeId: 'ep-7',
  abort,
  consultDepth: 0,
  budget: createChainConsultationBudget(),
  runChildAgent,
});

const makeCleanVerdict = (overrides: Partial<VerificationVerdict> = {}): VerificationVerdict => ({
  checklist: {
    entities_checked: true,
    sources_grounded: true,
    gaps_cleared: true,
    contradictions_zero: true,
  },
  pass: true,
  gaps: [],
  suggestions: [],
  archive_issues: [],
  ...overrides,
});
const makeBrief = (overrides: Partial<ResearchBrief> = {}): ResearchBrief => ({
  plan: '按规避方案推进第8章，保留核心悬念',
  entries: [
    { ref: 'char-lin', kind: 'asset', key_facts: [{ fact: '林昭未知真相', source: 'char-lin' }] },
  ],
  issues: [],
  execution_plan: [{ scene_ref: 's-8-1', beat_coverage: '暗线试探', notes: '留白' }],
  deviations: [],
  ...overrides,
});
const mkDev = (scene_ref: string, plan_says: string, brief_says: string, reason: string) => ({
  scene_ref,
  plan_says,
  brief_says,
  reason,
});

describe('Chain consultation hard bounds, mandatory timeout abort & post-write gating', () => {
  it('clamps legacy/caller 60-round requests and enforces default wall-clock abort on child signal', async () => {
    expect([
      DEFAULT_CHAIN_CONSULTATION_LIMITS.maxRounds,
      CHAIN_CONSULTATION_HARD_CAPS.researchMaxRounds,
      CHAIN_CONSULTATION_HARD_CAPS.councilMaxRounds,
      PREWRITE_CONSULTATION_LIMITS.councilMaxRounds,
      POSTWRITE_CONSULTATION_LIMITS.researchMaxRounds,
      POSTWRITE_CONSULTATION_LIMITS.councilMaxRounds,
      createChainConsultationBudget({ maxRounds: 60 }).maxRounds,
    ]).toEqual([8, 8, 2, 1, 6, 2, 8]);
    expect(POSTWRITE_CONSULTATION_LIMITS.researchTimeoutMs).toBeLessThanOrEqual(150_000);
    expect(POSTWRITE_CONSULTATION_LIMITS.councilTimeoutMs).toBeLessThanOrEqual(150_000);
    const observed: Array<{ role: string; maxRounds: number; instruction?: string }> = [];
    let researchAbort: AbortSignal | undefined;
    const ctx = makeConsultCtx(new AbortController().signal, async (a) => {
      observed.push({
        role: a.operationRole,
        maxRounds: a.maxRounds,
        instruction: a.vars.instruction,
      });
      if (a.operationRole === 'chain-researcher') {
        researchAbort = a.abort;
        return await new Promise(() => {});
      }
      return { content: '方向：简洁直出\n理由：已有备忘\n展开：零工具收束' };
    });
    ctx.budget.maxRounds = 60;
    const r = await executeChainDeepResearch(
      { question: '查证前文', maxRounds: 60, timeoutMs: 25 },
      ctx,
    );
    expect([r.ok, r.code, researchAbort?.aborted]).toEqual([false, 'research_timeout', true]);
    expect((await executeChainPlotCouncil({ topic: '写前会诊', maxRounds: 60 }, ctx)).ok).toBe(
      true,
    );
    expect(observed.filter((x) => x.role === 'chain-researcher').map((x) => x.maxRounds)).toEqual([
      8,
    ]);
    const councils = observed.filter((x) => x.role === 'chain-council-member');
    expect(councils.map((x) => x.maxRounds)).toEqual([2, 2, 2]);
    expect(councils.every((x) => x.instruction?.includes('零工具直出优先'))).toBe(true);
  });

  it('enforces mandatory default wall-clock timeout even when caller omits timeoutMs', async () => {
    vi.useFakeTimers();
    try {
      let rSig: AbortSignal | undefined;
      const rP = executeChainDeepResearch(
        { question: '无超时参数研究' },
        makeConsultCtx(new AbortController().signal, async (a) => {
          rSig = a.abort;
          return await new Promise(() => {});
        }),
      );
      await vi.advanceTimersByTimeAsync(CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.research + 50);
      const rOut = await rP;
      expect([rOut.ok, rOut.code, rSig?.aborted]).toEqual([false, 'research_timeout', true]);
      expect(rOut.error).toContain(`${CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.research}ms`);
      const cSigs: AbortSignal[] = [];
      const cP = executeChainPlotCouncil(
        { topic: '无超时参数议会' },
        makeConsultCtx(new AbortController().signal, async (a) => {
          cSigs.push(a.abort);
          return await new Promise(() => {});
        }),
      );
      await vi.advanceTimersByTimeAsync(CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.council + 50);
      const cOut = await cP;
      expect([cOut.ok, cOut.code, cSigs.length, cSigs.every((s) => s.aborted)]).toEqual([
        false,
        'council_timeout',
        3,
        true,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips post-write auto consultation on critical revise without disputed block and caps disputed/explicit runs', async () => {
    const criticalAuto = {
      level: 'critical' as const,
      score: 6,
      reasons: ['climax'],
      mode: 'auto' as const,
      autoTriggered: true,
    };
    const mkRev = (name: string, severity: 'warn' | 'block') =>
      ({
        verdict: 'revise' as const,
        summary: name,
        dimensions: [{ name, findings: [{ severity, quote: 'q', explanation: 'e' }] }],
        consultationRequests: [],
      }) as never;
    const reviseReview = mkRev('pacing', 'warn');
    expect(
      evaluatePostWriteAuditConsultationTrigger({
        review: reviseReview,
        importance: criticalAuto,
        revisionCount: 0,
      }).shouldAutoPostWriteConsult,
    ).toBe(false);
    const spyChild = vi.fn(async () => ({ content: '方向：ok\n理由：ok\n展开：ok' }));
    const basePost = { importance: criticalAuto, episodeId: 'ep-7', draftText: '正文' };
    const sig = () => new AbortController().signal;
    const skipped = await collectPostWriteAuditConsultationDossiers({
      ...basePost,
      review: reviseReview,
      revisionCount: 0,
      consultCtx: makeConsultCtx(sig(), spyChild),
      abortSignal: sig(),
    });
    expect([skipped, spyChild.mock.calls.length]).toEqual([[], 0]);
    const seen: Array<{ role: string; maxRounds: number }> = [];
    const dossiers = await collectPostWriteAuditConsultationDossiers({
      ...basePost,
      review: mkRev('continuity', 'block'),
      revisionCount: 1,
      consultCtx: makeConsultCtx(sig(), async (a) => {
        seen.push({ role: a.operationRole, maxRounds: a.maxRounds });
        return { content: '方向：确认伏笔\n理由：合理\n展开：保留' };
      }),
      abortSignal: sig(),
    });
    expect(dossiers.length).toBe(2);
    expect([
      seen.filter((s) => s.role === 'chain-researcher').map((s) => s.maxRounds),
      seen.filter((s) => s.role === 'chain-council-member').map((s) => s.maxRounds),
    ]).toEqual([[6], [2, 2, 2]]);
  });

  it('convergence guard with maxRounds=2 allows round-1 lookup and disables tools on round 2', async () => {
    const execute = vi.fn(async () => ({
      title: 'recall_story',
      output: '查证事实',
      metadata: { ok: true },
    }));
    const tool = { id: 'recall_story', description: 'mock', parameters: z.object({}), execute };
    const wrapped = createReadonlyConvergenceGuard({
      role: 'chain-council-member',
      maxRounds: 2,
      tools: [tool],
    }).wrappedTools[0]!;
    const mkCtx = (sourceMessageId: string): ToolContext => ({
      sessionId: 's1',
      projectPath: '/proj',
      abort: new AbortController().signal,
      nativeTurnReference: {
        sessionId: 's1',
        originalRequestId: 'r1',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId,
          callId: 'c1',
          callIndex: 0,
          toolName: 'recall_story',
        },
      },
    });
    const r1 = await wrapped.execute({}, mkCtx('m1'));
    expect(r1.output).toContain('查证事实');
    expect(r1.output).toContain('[温和收尾提醒');
    expect((await wrapped.execute({}, mkCtx('m2'))).output).toContain('[最终轮次已禁工具');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('ACQ5 archive qualification & research-suspension override safe reuse (fail-closed)', () => {
  it('keeps whole-book-author-plan untracked reads ineligible even with 64-hex witness while allowing chapter-bounded reads', () => {
    const witnessedWholeBook = {
      h: { kind: 'whole-book-author-plan' },
      pov: { kind: 'author' },
      contextSha256: 'a'.repeat(64),
      binding: { sourceWitnessSha256: 'b'.repeat(64) },
    };
    const chapterBounded = { h: { kind: 'chapter-bounded' } };
    const cases: Array<[string, Record<string, unknown>, { h?: { kind?: string } }, boolean]> = [
      ['read_chapters', { mode: 'summaries' }, witnessedWholeBook, false],
      ['read_chapters', { mode: 'full_text' }, witnessedWholeBook, true],
      ['read_chapters', { mode: 'list' }, witnessedWholeBook, true],
      ['inspect_plot', { mode: 'scene_graph' }, witnessedWholeBook, true],
      ['inspect_plot', { mode: 'outline' }, witnessedWholeBook, true],
      ['inspect_plot', { mode: 'bundle' }, witnessedWholeBook, true],
      ['read_chapters', { mode: 'full_text' }, chapterBounded, false],
      ['inspect_plot', { mode: 'scene_graph' }, chapterBounded, false],
      ['inspect_plot', { mode: 'scene_graph', authorPlans: true }, chapterBounded, true],
      ['inspect_plot', { mode: 'scene_graph', planPreview: { rev: 1 } }, chapterBounded, true],
      ['inspect_atlas', { view: { includePlans: true } }, chapterBounded, true],
    ];
    for (const [toolId, params, ctx, expected] of cases) {
      expect(isUnqualifiedArchiveSourceCall(toolId, params, ctx)).toBe(expected);
    }
    const capture = createResearchArchiveDependencyCapture(witnessedWholeBook);
    capture.begin();
    capture.beginPhase('research', {});
    capture.observe('read_chapters', { mode: 'full_text' });
    expect(() => capture.snapshot()).toThrow('research-archive-dependency-closure-unavailable');
  });

  it('enforces native-proof only in native mode, non-tautological deviation approval, and fail-closed non-native fingerprint', () => {
    const deviation = mkDev(
      's-8-1',
      '林昭当场读完密档',
      '改为林昭仅瞥见残页，核心秘密留待第11集',
      '执行规避方案，保留第11集爆点',
    );
    const unapprovedBlocking = mkDev(
      's-8-2',
      '主角潜入档案馆',
      '改在码头火拼并击杀线人',
      '擅自改写主线并换地点',
    );
    const brief = makeBrief({
      issues: [
        { desc: '信息差控制：规划中林昭提前接触密档存在节奏冲突', severity: 'contradiction' },
      ],
      deviations: [deviation],
    });
    const briefWithUnapproved = makeBrief({
      issues: brief.issues,
      deviations: [deviation, unapprovedBlocking],
    });
    const cleanVerdict = makeCleanVerdict({ escalate: false });
    const op = { projectPath: '/proj', sessionId: 'sess-1', originalRequestId: 'req-1' };
    const foreignOp = { projectPath: '/proj', sessionId: 'sess-other', originalRequestId: 'req-9' };
    const artifacts = { world_setting: { premise: 'v1' }, asset_cards: [] };
    const fp = buildArchiveSourceFingerprint({ artifacts, episodeId: 'ep-8' });
    const rev = nativeChapterSourceRevision(artifacts, 'ep-8');
    const ack: AuthorPlanOverrideAck = {
      planOverrideAcknowledged: true,
      episodeId: 'ep-8',
      source: 'research-suspension',
      acknowledgedAt: '2026-12-29T00:00:00Z',
      acknowledgedConflictSummary: ['信息差控制：规划中林昭提前接触密档存在节奏冲突'],
      approvedDeviations: [deviation],
    };
    const baseArchived = {
      episodeId: 'ep-8',
      briefHash: 'sha256:same',
      brief,
      sourceFingerprint: fp,
      verdict: cleanVerdict,
      suspension: {
        kind: 'research_contradiction' as const,
        rounds: 1,
        evidence: { contradictions: brief.issues, deviations: [deviation], verdict: cleanVerdict },
        suspendedAt: '2026-12-29T00:00:00Z',
      },
    };
    const makeProof = (
      overrides: Partial<{
        brief: ResearchBrief;
        operation: typeof op;
        disposition: PiNativeResearchManifestProjection['disposition'];
      }> = {},
    ): PiNativeResearchManifestProjection =>
      ({
        locator: { operation: overrides.operation ?? op, phaseOperation: op },
        brief: overrides.brief ?? brief,
        disposition: overrides.disposition ?? {
          coverage: 'verified',
          outcome: 'pass',
          verdict: cleanVerdict,
        },
      }) as unknown as PiNativeResearchManifestProjection;

    const nativeCall = {
      episodeId: 'ep-8',
      briefHash: 'sha256:same',
      archived: { ...baseArchived, source: { version: 3, operation: op } },
      sourceCurrent: true,
      retainedProof: makeProof(),
      planOverrideAck: ack,
      hasNativeOperation: true,
      currentOperation: op,
      currentSourceRevision: rev,
    };
    const nativeOk = evaluateSuspendedResearchArchiveReuse(nativeCall);
    expect(nativeOk.reuse).toBe(true);
    if (nativeOk.reuse) {
      expect(nativeOk.path).toBe('native-proof');
      expect(nativeOk.approvedDeviations).toEqual([deviation]);
    }
    const nonNativeCall = {
      ...nativeCall,
      archived: baseArchived,
      sourceCurrent: false,
      retainedProof: undefined,
      hasNativeOperation: false,
      currentOperation: undefined,
    };
    const nonNativeOk = evaluateSuspendedResearchArchiveReuse(nonNativeCall);
    expect(nonNativeOk.reuse).toBe(true);
    if (nonNativeOk.reuse) expect(nonNativeOk.path).toBe('source-fingerprint');

    const mkArch = (patch: Record<string, unknown>) => ({
      ...nonNativeCall,
      archived: { ...baseArchived, ...patch },
    });
    const noteVerdict = makeCleanVerdict({
      archive_issues: [{ card_ref: 'char-beata', problem: '旧词源备注待整理' }],
    });
    const mkDisp = (outcome: string, verdict = cleanVerdict) =>
      makeProof({ disposition: { coverage: 'verified', outcome: outcome as 'pass', verdict } });
    expect(
      evaluateSuspendedResearchArchiveReuse({
        ...nativeCall,
        retainedProof: mkDisp('pass', noteVerdict),
      }).reuse,
    ).toBe(true);
    expect(evaluateSuspendedResearchArchiveReuse(mkArch({ verdict: noteVerdict })).reuse).toBe(
      true,
    );
    const denied = [
      {
        ...mkArch({ source: undefined, sourceFingerprint: fp }),
        hasNativeOperation: true,
        currentOperation: op,
      },
      ...(['gaps', 'escalate', 'fail', 'degraded'] as const).map((o) => ({
        ...nativeCall,
        retainedProof: mkDisp(o),
      })),
      { ...nativeCall, retainedProof: makeProof({ operation: foreignOp }) },
      { ...nativeCall, retainedProof: makeProof({ brief: briefWithUnapproved }) },
      mkArch({ brief: briefWithUnapproved }),
      mkArch({ verifyDegraded: true }),
      { ...nonNativeCall, briefHash: 'sha256:diff' },
      { ...nonNativeCall, currentSourceRevision: 'f'.repeat(64) },
      mkArch({ verdict: makeCleanVerdict({ escalate: true }) }),
      mkArch({ verdict: makeCleanVerdict({ contradictionCategory: 'fact_error' }) }),
      mkArch({
        suspension: {
          kind: 'verify_exhausted' as const,
          rounds: 3,
          gaps: [],
          suspendedAt: '2026-12-29T00:00:00Z',
        },
      }),
      { ...nonNativeCall, planOverrideAck: undefined },
    ];
    for (const input of denied)
      expect(evaluateSuspendedResearchArchiveReuse(input).reuse).toBe(false);
  });

  it('writer-node skips Phase 1 & verifier on research-suspension override when source matches and reruns when source drifts', async () => {
    const deviation = mkDev('s_gate', '正面强攻', '智取小道', '执行作者规避方案');
    const suspendedBrief = makeBrief({ deviations: [deviation] });
    const cleanVerdict = makeCleanVerdict();
    const baseArtifacts: Record<string, unknown> = {
      chapter_brief_input: { episodeId: 'ep-12', brief: { goal: '抵达 B 城' } },
      chapter_brief: { goal: '抵达 B 城' },
    };
    const store = new Map<string, ArchivedResearchBrief>();
    const archiveIo: WriterArchiveIo = {
      read: async (_p, id) => store.get(id) ?? null,
      write: async (_p, entry) => void store.set(entry.episodeId, entry),
    };
    const briefHash = computeBriefHash({ goal: '抵达 B 城' });
    const susp = {
      kind: 'research_contradiction' as const,
      rounds: 1,
      evidence: { contradictions: [], deviations: [deviation], verdict: cleanVerdict },
      suspendedAt: '2026-12-29T00:00:00Z',
    };
    store.set('ep-12', {
      episodeId: 'ep-12',
      briefHash,
      brief: suspendedBrief,
      verified: false,
      verdict: cleanVerdict,
      sourceFingerprint: { sourceRevision: nativeChapterSourceRevision(baseArtifacts, 'ep-12') },
      suspension: susp,
      savedAt: '2026-12-29T00:00:00Z',
    });
    const ack: AuthorPlanOverrideAck = {
      planOverrideAcknowledged: true,
      episodeId: 'ep-12',
      source: 'research-suspension',
      acknowledgedAt: '2026-12-29T00:01:00Z',
      acknowledgedConflictSummary: ['场次 s_gate：正面强攻 → 智取小道'],
      approvedDeviations: [deviation],
    };
    const okTool = (id: string) => ({
      id,
      description: 'mock',
      parameters: z.object({}),
      execute: async () => ({ title: id, output: '{}', metadata: { ok: true } }),
    });
    const runWriter = (
      generate: GenerateFn,
      verifier: () => Promise<WriterVerificationOutcome>,
      extra: Record<string, unknown>,
    ) => {
      const run: RunSnapshot = {
        runId: 'run-override-1',
        status: 'running',
        currentNodeId: null,
        projectPath: '/tmp/override-test',
        completedNodes: [],
        pendingNodes: [],
        artifacts: { ...baseArtifacts, ...extra },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      };
      return createWriterNode({
        generate,
        archiveIo,
        verifier,
        resolveTool: okTool,
        nowISO: () => '2026-12-29T00:02:00Z',
      })
        .run({ run, requirement: '' })
        .then((res) => ({ res, run }));
    };
    const stop = (content: string) => ({ content, finishReason: 'stop' as const });
    const draft = stop(
      `${JSON.stringify({ title: '第12章', text: '正文', wordCount: 2 })}\n<DRAFT_READY>`,
    );
    const cast = stop(
      `${JSON.stringify({ synopsis: '摘要', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`,
    );
    const genReuse = vi.fn<GenerateFn>().mockResolvedValueOnce(draft).mockResolvedValueOnce(cast);
    const verifyReuse = vi.fn(async (): Promise<WriterVerificationOutcome> => ({ kind: 'pass' }));
    const reuse = await runWriter(genReuse, verifyReuse, {
      [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: ack,
    });
    expect([reuse.res.stateKey, verifyReuse.mock.calls.length, genReuse.mock.calls.length]).toEqual(
      ['draft.initial', 0, 2],
    );
    expect(reuse.run.artifacts['research_brief']).toMatchObject({
      reused: true,
      verified: true,
      overriddenSuspension: true,
    });
    const genDrift = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(stop(`${JSON.stringify(suspendedBrief)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(draft)
      .mockResolvedValueOnce(cast);
    const verifyDrift = vi.fn(
      async (): Promise<WriterVerificationOutcome> => ({ kind: 'pass', verdict: cleanVerdict }),
    );
    const drift = await runWriter(genDrift, verifyDrift, {
      [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: ack,
      world_setting: { premise: '磁盘真源已变更' },
    });
    expect([drift.res.stateKey, verifyDrift.mock.calls.length, genDrift.mock.calls.length]).toEqual(
      ['draft.initial', 1, 3],
    );
    const refused = resolveSuspendedArchiveReentry({
      episodeId: 'ep-12',
      briefHash,
      archived: {
        ...store.get('ep-12')!,
        brief: makeBrief({ deviations: [mkDev('s_forged', '伪造', '篡改', '注入')] }),
        suspension: susp,
      },
      sourceCurrent: false,
      planOverrideAck: ack,
      artifacts: drift.run.artifacts,
      hasNativeOperation: true,
      nowISO: () => '2026-12-29T00:04:00Z',
    });
    expect(refused.reused).toBeUndefined();
    expect([refused.decisionRecord.approvedDeviations, refused.approvedDeviations]).toEqual([
      [deviation],
      [deviation],
    ]);
    const planAck: AuthorPlanOverrideAck = {
      ...ack,
      source: 'plan-escalation',
      acknowledgedConflictSummary: ['sc-12-1 中 char-a 规划卡旧表述与时间线节奏冲突'],
      acknowledgedTargets: ['sc-12-1', 'char-a'],
      approvedDeviations: undefined,
    };
    expect(formatAuthorPlanOverridePhase1Notice(planAck)).toContain('severity="info"');
    const gapsOut: WriterVerificationOutcome = {
      kind: 'gaps',
      verdict: {
        ...cleanVerdict,
        pass: false,
        gaps: [{ desc: '核对台词', source_hint: 'recall_story' }],
      },
    };
    const belt = (issues: ResearchBrief['issues'], deviations: ResearchBrief['deviations'] = []) =>
      applyEscalateBelt(makeBrief({ issues, deviations }), gapsOut, undefined, planAck);
    const okDev = mkDev('sc-12-1', '旧表述', '按作者放行决议规避方案处理', '已放行规划冲突');
    expect(
      belt([{ desc: 'sc-12-1 中 char-a 规划卡旧表述冲突', severity: 'contradiction' }], [okDev]),
    ).toEqual(gapsOut);
    const badIssue = {
      desc: 'sc-12-9 中已阵亡角色陈墨复活登场',
      severity: 'contradiction' as const,
      contradictionCategory: 'fact_error' as const,
    };
    expect(belt([badIssue]).kind).toBe('escalate');
    expect(belt([], [mkDev('sc-12-9', '潜伏侦察', '直接击杀反派', '临时起意')]).kind).toBe(
      'escalate',
    );
  });
});

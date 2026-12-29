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
} from '../src/nodes/researchArchiveReuseHelper';
import {
  AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY,
  type AuthorPlanOverrideAck,
} from '../src/nodes/writerNodeAuthorialHelper';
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

function makeConsultCtx(
  abort: AbortSignal,
  runChildAgent: ChainConsultationContext['runChildAgent'],
): ChainConsultationContext {
  return {
    projectPath: '/proj',
    leaderSessionId: 's1',
    episodeId: 'ep-7',
    abort,
    consultDepth: 0,
    budget: createChainConsultationBudget(),
    runChildAgent,
  };
}

function makeCleanVerdict(overrides: Partial<VerificationVerdict> = {}): VerificationVerdict {
  return {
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
  };
}

function makeBrief(overrides: Partial<ResearchBrief> = {}): ResearchBrief {
  return {
    plan: '按规避方案推进第8章，保留核心悬念',
    entries: [
      {
        ref: 'char-lin',
        kind: 'asset',
        key_facts: [{ fact: '林昭尚未识破幕后人身份', source: '人物卡 char-lin' }],
      },
    ],
    issues: [],
    execution_plan: [{ scene_ref: 's-8-1', beat_coverage: '暗线试探', notes: '留白' }],
    deviations: [],
    ...overrides,
  };
}

describe('Chain consultation hard bounds, mandatory timeout abort & post-write gating', () => {
  it('clamps legacy/caller 60-round requests and enforces default wall-clock abort on child signal', async () => {
    expect(DEFAULT_CHAIN_CONSULTATION_LIMITS.maxRounds).toBe(8);
    expect(CHAIN_CONSULTATION_HARD_CAPS.researchMaxRounds).toBe(8);
    expect(CHAIN_CONSULTATION_HARD_CAPS.councilMaxRounds).toBe(2);
    expect(PREWRITE_CONSULTATION_LIMITS.councilMaxRounds).toBe(2);
    expect(POSTWRITE_CONSULTATION_LIMITS.researchMaxRounds).toBe(6);
    expect(POSTWRITE_CONSULTATION_LIMITS.councilMaxRounds).toBe(2);
    expect(POSTWRITE_CONSULTATION_LIMITS.researchTimeoutMs).toBeLessThanOrEqual(150_000);
    expect(POSTWRITE_CONSULTATION_LIMITS.councilTimeoutMs).toBeLessThanOrEqual(150_000);

    const legacyBudget = createChainConsultationBudget({ maxRounds: 60 });
    expect(legacyBudget.maxRounds).toBe(8);

    const observedRounds: Array<{ role: string; maxRounds: number; instruction?: string }> = [];
    let researchChildAbort: AbortSignal | undefined;
    const ctx = makeConsultCtx(new AbortController().signal, async (args) => {
      observedRounds.push({
        role: args.operationRole,
        maxRounds: args.maxRounds,
        instruction: args.vars.instruction,
      });
      if (args.operationRole === 'chain-researcher') {
        researchChildAbort = args.abort;
        return await new Promise(() => {});
      }
      return { content: '方向：简洁直出\n理由：已有备忘\n展开：零工具收束' };
    });
    ctx.budget.maxRounds = 60;

    const r = await executeChainDeepResearch(
      { question: '查证前文', maxRounds: 60, timeoutMs: 25 },
      ctx,
    );
    expect(r.ok).toBe(false);
    expect(r.code).toBe('research_timeout');
    expect(researchChildAbort?.aborted).toBe(true);

    const c = await executeChainPlotCouncil({ topic: '写前会诊', maxRounds: 60 }, ctx);
    expect(c.ok).toBe(true);
    expect(
      observedRounds.filter((x) => x.role === 'chain-researcher').map((x) => x.maxRounds),
    ).toEqual([8]);
    const councilRuns = observedRounds.filter((x) => x.role === 'chain-council-member');
    expect(councilRuns.map((x) => x.maxRounds)).toEqual([2, 2, 2]);
    expect(councilRuns.every((x) => x.instruction?.includes('零工具直出优先'))).toBe(true);
  });

  it('enforces mandatory default wall-clock timeout even when caller omits timeoutMs', async () => {
    vi.useFakeTimers();
    try {
      let researchSignal: AbortSignal | undefined;
      const rCtx = makeConsultCtx(new AbortController().signal, async (args) => {
        researchSignal = args.abort;
        return await new Promise(() => {});
      });
      const rPromise = executeChainDeepResearch({ question: '无超时参数研究' }, rCtx);
      await vi.advanceTimersByTimeAsync(CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.research + 50);
      const rOutcome = await rPromise;
      expect(rOutcome.ok).toBe(false);
      expect(rOutcome.code).toBe('research_timeout');
      expect(rOutcome.error).toContain(`${CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.research}ms`);
      expect(researchSignal?.aborted).toBe(true);

      const councilSignals: AbortSignal[] = [];
      const cCtx = makeConsultCtx(new AbortController().signal, async (args) => {
        councilSignals.push(args.abort);
        return await new Promise(() => {});
      });
      const cPromise = executeChainPlotCouncil({ topic: '无超时参数议会' }, cCtx);
      await vi.advanceTimersByTimeAsync(CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.council + 50);
      const cOutcome = await cPromise;
      expect(cOutcome.ok).toBe(false);
      expect(cOutcome.code).toBe('council_timeout');
      expect(councilSignals.length).toBe(3);
      expect(councilSignals.every((s) => s.aborted)).toBe(true);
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
    const reviseReview = {
      verdict: 'revise' as const,
      summary: '普通可修订',
      dimensions: [
        { name: 'pacing', findings: [{ severity: 'warn' as const, quote: 'q', explanation: 'e' }] },
      ],
      consultationRequests: [],
    } as never;

    expect(
      evaluatePostWriteAuditConsultationTrigger({
        review: reviseReview,
        importance: criticalAuto,
        revisionCount: 0,
      }).shouldAutoPostWriteConsult,
    ).toBe(false);

    const spyChild = vi.fn(async () => ({ content: '方向：ok\n理由：ok\n展开：ok' }));
    const skipped = await collectPostWriteAuditConsultationDossiers({
      review: reviseReview,
      importance: criticalAuto,
      revisionCount: 0,
      episodeId: 'ep-7',
      draftText: '正文',
      consultCtx: makeConsultCtx(new AbortController().signal, spyChild),
      abortSignal: new AbortController().signal,
    });
    expect(skipped).toEqual([]);
    expect(spyChild).not.toHaveBeenCalled();

    const disputedBlockReview = {
      verdict: 'revise' as const,
      summary: '修订争议',
      dimensions: [
        {
          name: 'continuity',
          findings: [{ severity: 'block' as const, quote: 'q', explanation: 'e' }],
        },
      ],
      consultationRequests: [],
    } as never;
    const seenDisputed: Array<{ role: string; maxRounds: number }> = [];
    const dossiers = await collectPostWriteAuditConsultationDossiers({
      review: disputedBlockReview,
      importance: criticalAuto,
      revisionCount: 1,
      episodeId: 'ep-7',
      draftText: '正文',
      consultCtx: makeConsultCtx(new AbortController().signal, async (args) => {
        seenDisputed.push({ role: args.operationRole, maxRounds: args.maxRounds });
        return { content: '方向：确认伏笔\n理由：合理\n展开：保留' };
      }),
      abortSignal: new AbortController().signal,
    });
    expect(dossiers.length).toBe(2);
    expect(
      seenDisputed.filter((s) => s.role === 'chain-researcher').map((s) => s.maxRounds),
    ).toEqual([6]);
    expect(
      seenDisputed.filter((s) => s.role === 'chain-council-member').map((s) => s.maxRounds),
    ).toEqual([2, 2, 2]);
  });

  it('convergence guard with maxRounds=2 allows round-1 lookup and disables tools on round 2', async () => {
    const tool = {
      id: 'recall_story',
      description: 'mock',
      parameters: z.object({}),
      execute: vi.fn(async () => ({
        title: 'recall_story',
        output: '查证事实',
        metadata: { ok: true },
      })),
    };
    const guard = createReadonlyConvergenceGuard({
      role: 'chain-council-member',
      maxRounds: 2,
      tools: [tool],
    });
    const wrapped = guard.wrappedTools[0]!;
    const mkCtx = (msgId: string): ToolContext => ({
      sessionId: 's1',
      projectPath: '/proj',
      abort: new AbortController().signal,
      nativeTurnReference: {
        sessionId: 's1',
        originalRequestId: 'r1',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: msgId,
          callId: 'c1',
          callIndex: 0,
          toolName: 'recall_story',
        },
      },
    });
    const r1 = await wrapped.execute({}, mkCtx('m1'));
    expect(r1.output).toContain('查证事实');
    expect(r1.output).toContain('[温和收尾提醒');
    const r2 = await wrapped.execute({}, mkCtx('m2'));
    expect(r2.output).toContain('[最终轮次已禁工具');
    expect(tool.execute).toHaveBeenCalledTimes(1);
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
    const deviation = {
      scene_ref: 's-8-1',
      plan_says: '林昭当场读完密档',
      brief_says: '改为林昭仅瞥见残页，核心秘密留待第11集',
      reason: '执行规避方案，保留第11集爆点',
    };
    const unapprovedBlocking = {
      scene_ref: 's-8-2',
      plan_says: '主角潜入档案馆',
      brief_says: '改在码头火拼并击杀线人',
      reason: '擅自改写主线并换地点',
    };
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
      episodeId: 'ep-8',
      briefHash: 'sha256:same',
      archived: baseArchived,
      sourceCurrent: false,
      planOverrideAck: ack,
      hasNativeOperation: false,
      currentSourceRevision: rev,
    };
    const nonNativeOk = evaluateSuspendedResearchArchiveReuse(nonNativeCall);
    expect(nonNativeOk.reuse).toBe(true);
    if (nonNativeOk.reuse) expect(nonNativeOk.path).toBe('source-fingerprint');

    // Non-blocking archive_issues maintenance notes MUST NOT veto reuse when pass && contradictions_zero && !escalate.
    const noteVerdict = makeCleanVerdict({
      archive_issues: [{ card_ref: 'char-beata', problem: '旧词源备注待整理' }],
    });
    expect(
      evaluateSuspendedResearchArchiveReuse({
        ...nativeCall,
        retainedProof: makeProof({
          disposition: { coverage: 'verified', outcome: 'pass', verdict: noteVerdict },
        }),
      }).reuse,
    ).toBe(true);
    expect(
      evaluateSuspendedResearchArchiveReuse({
        ...nonNativeCall,
        archived: { ...baseArchived, verdict: noteVerdict },
      }).reuse,
    ).toBe(true);

    const denied = [
      {
        ...nonNativeCall,
        archived: { ...baseArchived, source: undefined, sourceFingerprint: fp },
        hasNativeOperation: true,
        currentOperation: op,
      },
      ...(['gaps', 'escalate', 'fail', 'degraded'] as const).map((outcome) => ({
        ...nativeCall,
        retainedProof: makeProof({
          disposition: { coverage: 'verified', outcome: outcome as 'gaps', verdict: cleanVerdict },
        }),
      })),
      { ...nativeCall, retainedProof: makeProof({ operation: foreignOp }) },
      { ...nativeCall, retainedProof: makeProof({ brief: briefWithUnapproved }) },
      { ...nonNativeCall, archived: { ...baseArchived, brief: briefWithUnapproved } },
      { ...nonNativeCall, archived: { ...baseArchived, verifyDegraded: true } },
      { ...nonNativeCall, briefHash: 'sha256:diff' },
      { ...nonNativeCall, currentSourceRevision: 'f'.repeat(64) },
      {
        ...nonNativeCall,
        archived: { ...baseArchived, verdict: makeCleanVerdict({ escalate: true }) },
      },
      {
        ...nonNativeCall,
        archived: {
          ...baseArchived,
          verdict: makeCleanVerdict({ contradictionCategory: 'fact_error' }),
        },
      },
      {
        ...nonNativeCall,
        archived: {
          ...baseArchived,
          suspension: {
            kind: 'verify_exhausted' as const,
            rounds: 3,
            gaps: [],
            suspendedAt: '2026-12-29T00:00:00Z',
          },
        },
      },
      { ...nonNativeCall, planOverrideAck: undefined },
    ];
    for (const input of denied) {
      expect(evaluateSuspendedResearchArchiveReuse(input).reuse).toBe(false);
    }
  });

  it('writer-node skips Phase 1 & verifier on research-suspension override when source matches and reruns when source drifts', async () => {
    const deviation = {
      scene_ref: 's_gate',
      plan_says: '正面强攻',
      brief_says: '智取小道',
      reason: '执行作者规避方案',
    };
    const suspendedBrief = makeBrief({ deviations: [deviation] });
    const cleanVerdict = makeCleanVerdict();
    const baseArtifacts: Record<string, unknown> = {
      chapter_brief_input: { episodeId: 'ep-12', brief: { goal: '抵达 B 城' } },
      chapter_brief: { goal: '抵达 B 城' },
    };
    const store = new Map<string, ArchivedResearchBrief>();
    const archiveIo: WriterArchiveIo = {
      read: async (_p, id) => store.get(id) ?? null,
      write: async (_p, entry) => {
        store.set(entry.episodeId, entry);
      },
    };
    store.set('ep-12', {
      episodeId: 'ep-12',
      briefHash: computeBriefHash({ goal: '抵达 B 城' }),
      brief: suspendedBrief,
      verified: false,
      verdict: cleanVerdict,
      sourceFingerprint: { sourceRevision: nativeChapterSourceRevision(baseArtifacts, 'ep-12') },
      suspension: {
        kind: 'research_contradiction',
        rounds: 1,
        evidence: { contradictions: [], deviations: [deviation], verdict: cleanVerdict },
        suspendedAt: '2026-12-29T00:00:00Z',
      },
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
    const mkRun = (extra: Record<string, unknown>): RunSnapshot => ({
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
    });
    const textRound = (content: string) => ({ content, finishReason: 'stop' as const });
    const draftJson = JSON.stringify({ title: '第12章', text: '正文内容', wordCount: 4 });
    const castJson = JSON.stringify({ synopsis: '摘要', present: [], mentioned: [] });

    const mockResolveTool = (id: string) => ({
      id,
      description: 'mock readonly',
      parameters: z.object({}),
      execute: async () => ({ title: id, output: '{}', metadata: { ok: true } }),
    });

    const genReuse = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(textRound(`${draftJson}\n<DRAFT_READY>`))
      .mockResolvedValueOnce(textRound(`${castJson}\n<CAST_DECLARATION_READY>`));
    const verifyReuse = vi.fn(async (): Promise<WriterVerificationOutcome> => ({ kind: 'pass' }));
    const reuseRun = mkRun({ [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: ack });
    const reuseRes = await createWriterNode({
      generate: genReuse,
      archiveIo,
      verifier: verifyReuse,
      resolveTool: mockResolveTool,
      nowISO: () => '2026-12-29T00:02:00Z',
    }).run({ run: reuseRun, requirement: '' });
    expect(reuseRes.stateKey).toBe('draft.initial');
    expect(verifyReuse).not.toHaveBeenCalled();
    expect(genReuse).toHaveBeenCalledTimes(2);
    expect(reuseRun.artifacts['research_brief']).toMatchObject({
      reused: true,
      verified: true,
      overriddenSuspension: true,
    });

    const genDrift = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(textRound(`${JSON.stringify(suspendedBrief)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${draftJson}\n<DRAFT_READY>`))
      .mockResolvedValueOnce(textRound(`${castJson}\n<CAST_DECLARATION_READY>`));
    const verifyDrift = vi.fn(
      async (): Promise<WriterVerificationOutcome> => ({ kind: 'pass', verdict: cleanVerdict }),
    );
    const driftRun = mkRun({
      [AUTHOR_PLAN_OVERRIDE_ARTIFACT_KEY]: ack,
      world_setting: { premise: '磁盘真源已变更' },
    });
    const driftRes = await createWriterNode({
      generate: genDrift,
      archiveIo,
      verifier: verifyDrift,
      resolveTool: mockResolveTool,
      nowISO: () => '2026-12-29T00:03:00Z',
    }).run({ run: driftRun, requirement: '' });
    expect(driftRes.stateKey).toBe('draft.initial');
    expect(verifyDrift).toHaveBeenCalledTimes(1);
    expect(genDrift).toHaveBeenCalledTimes(3);
  });
});

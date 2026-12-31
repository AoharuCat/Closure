import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  nativeReadContextSchema,
  type ResearchBrief,
  type RevisionIntent,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { fetchAppearanceGapStatsViaTools } from '../src/nodes/mention-query';
import {
  NATIVE_CHAPTER_SOURCE_REVISION,
  runWithNativeChapterOperation,
  type NativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { PHASE1_FACT_ERROR_BOUNDARY_RULE } from '../src/nodes/writerNodeAuthorialHelper';
import {
  SAME_RUN_RESEARCH_BASELINE_ARTIFACT_KEY,
  buildSameRunResearchBaseline,
  buildWholeDraftTargetedRevisionContext,
  invalidateWriterReadCacheForFollowUp,
  resolveSameRunVerifiedRevisionResearch,
} from '../src/nodes/writerRevisionReuseHelper';
import { createChainLoopFactories } from '../src/runtime/workflow/nativeChainLoopFactories';
import {
  __clearAllReadCachesForTest,
  applyFacadeRangeAndReadCache,
  getActiveReadReceipts,
} from '../src/tool/readCacheAndRange';
import { registry } from '../src/tool/registry';
import type { SessionState, ToolContext, ToolDefinition } from '../src/types';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { GenerateResult } from '../src/provider/ipc-provider';
import {
  computeBriefHash,
  createWriterNode,
  WRITER_READONLY_TOOL_IDS,
} from './nativeWriterFixture';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const BRIEF: ResearchBrief = {
  plan: '城门对峙与入城收束',
  entries: [{ ref: 'char-lin', kind: 'asset', key_facts: [{ fact: '旧伤', source: 'char-lin' }] }],
  issues: [],
  execution_plan: [{ scene_ref: 's_gate', beat_coverage: '对峙', notes: '短句' }],
  deviations: [],
};
const PASS_VERDICT: VerificationVerdict = {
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
};
const auditIntent = (over: Partial<RevisionIntent> = {}): RevisionIntent => ({
  change: { summary: '压紧第二段对话节奏' },
  lockedItems: [{ field: '林昭立场', authority: 'hard', evidence: '不改抉择' }],
  rationale: { source: 'audit-finding', note: 'multi-review 指出节奏偏拖' },
  provenance: { rawUserInstruction: '', compilerNote: 'LLM 编译自审发现' },
  revisionScope: 'surgical',
  ...over,
});
const fakeTool = (id: string): ToolDefinition => ({
  id,
  description: `fake ${id}`,
  parameters: z.object({ mode: z.string().optional() }).passthrough(),
  execute: vi.fn(async () => ({ title: id, output: `${id} ok` })),
});
const makeRun = (artifacts: Record<string, unknown> = {}, runId = 'run-reuse-1'): RunSnapshot => ({
  runId,
  status: 'running',
  currentNodeId: 'draft-writer-agent',
  projectPath: '/test/proj',
  completedNodes: [],
  pendingNodes: [],
  artifacts: {
    chapter_brief_input: { episodeId: 'ep-09' },
    chapter_brief: { goal: '第9章城门对峙', scenes: [{ id: 's_gate' }] },
    asset_cards: [{ id: 'char-lin', name: '林昭' }],
    ...artifacts,
  },
  review: null,
  archive: null,
  delivery: null,
  feedback: null,
});

describe('readCacheAndRange cross-conversation isolation', () => {
  beforeEach(() => __clearAllReadCachesForTest());

  it('keys cache by nativeTurnReference.sessionId and invalidates child buckets on follow-up', () => {
    const payload = '甲'.repeat(420);
    const parentSid = 'chain-parent-session';
    const base = {
      facadeId: 'read_chapters',
      mode: 'full_text',
      resourceKey: '{"chapterId":"ch-01"}',
      label: 'read_chapters(full_text)',
      result: { title: 'ch-01', output: payload },
    };
    const wRef = { sessionId: 'child-writer-turn-1', originalRequestId: 'req-w1' };
    const vRef = { sessionId: 'child-verifier-turn-1', originalRequestId: 'req-v1' };
    const readWith = (ref: typeof wRef) =>
      applyFacadeRangeAndReadCache({
        ...base,
        ctx: { sessionId: parentSid, nativeTurnReference: ref },
      });

    expect(readWith(wRef).metadata?.deduplicatedRead).toBe(false);
    const v1 = readWith(vRef);
    expect(v1.metadata?.deduplicatedRead).toBe(false);
    expect(v1.output).toBe(payload);
    const w2 = readWith(wRef);
    expect(w2.metadata?.deduplicatedRead).toBe(true);
    expect(w2.output).toContain('[UNCHANGED_READ_POINTER]');

    invalidateWriterReadCacheForFollowUp(`chain:${parentSid}:writer`, {
      operation: { projectPath: '/p', sessionId: parentSid, originalRequestId: 'orig' },
      writerToolScope: { childConversationId: wRef.sessionId },
      readToolContext: () => ({ sessionId: parentSid, nativeTurnReference: vRef }),
    } as unknown as NativeChapterOperation);
    expect(getActiveReadReceipts(wRef.sessionId)).toHaveLength(0);
    expect(getActiveReadReceipts(vRef.sessionId)).toHaveLength(0);
  });
});

describe('actual-ordinal-bound mention query skips false world degradation', () => {
  it('omits 世界状态查询不可用 when mentions exist under actual-ordinal-bound, keeps it if both missing', async () => {
    const eps = ['ep-1', 'ep-2'];
    const regSrc = {
      work: { namespace: 'project', workId: 'w-work', registryId: '10001' },
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'project-document-version',
      revision: '7',
      contentHash: 'c'.repeat(64),
    };
    const actualRc = nativeReadContextSchema.parse({
      version: 1,
      workId: 'w-work',
      projectPath: '/test/proj',
      sessionId: 's-actual',
      originalRequestId: 'orig-actual',
      target: { episodeId: 'ep-2', targetOrdinal: 1 },
      presentationOrder: { orderedEpisodeIds: eps, witnessSha256: sha(JSON.stringify(eps)) },
      h: { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: true },
      t: {
        kind: 'actual-ordinal-bound',
        point: '10',
        ordinalDomainRef: {
          workId: 'w-work',
          domainId: 'seq',
          revision: '2',
          registrationSource: regSrc,
        },
      },
      pov: { kind: 'author' },
      provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
      contextSha256: sha('w-actual'),
    });
    const opRef = {
      projectPath: '/test/proj',
      sessionId: 's-actual',
      originalRequestId: 'orig-actual',
    };
    const fakeOp = {
      projectPath: '/test/proj',
      readContext: actualRc,
      readToolContext: () => ({
        sessionId: 's-actual',
        projectPath: '/test/proj',
        abort: new AbortController().signal,
        readContext: actualRc,
        nativeTurnReference: { sessionId: 's-actual', originalRequestId: 'orig-actual' },
      }),
      runTool: <T>(req: { toolId: string }, exec: (occ: unknown) => Promise<T>) =>
        exec({
          operation: opRef,
          occurrenceKey: `u:${req.toolId}`,
          toolId: req.toolId,
          paramsHash: 'u',
          manifestRevision: 'v1',
          conversationId: 's-actual',
          requestId: 'orig-actual',
          assertCurrent: async () => {},
        }),
      runResearchArchivePreparedRead: <T>(_t: string, _p: unknown, exec: () => Promise<T>) =>
        exec(),
      recordUnqualifiedResearchArchiveInput: () => {},
    } as unknown as NativeChapterOperation;

    const getSpy = vi.spyOn(registry, 'get').mockImplementation((id) =>
      id === 'query_mentions'
        ? {
            id,
            description: 'm',
            parameters: z.object({}).passthrough(),
            execute: async () => ({ title: id, output: '', metadata: { ok: true, rows: [] } }),
          }
        : undefined,
    );
    try {
      const ok = await runWithNativeChapterOperation(fakeOp, () =>
        fetchAppearanceGapStatsViaTools('/test/proj', 50),
      );
      expect(ok.degradedReasons).toEqual([]);
      getSpy.mockReturnValue(undefined);
      const both = await runWithNativeChapterOperation(fakeOp, () =>
        fetchAppearanceGapStatsViaTools('/test/proj', 50),
      );
      expect(both.degradedReasons).toEqual([
        '出场账查询不可用（退世界状态口径）',
        '世界状态查询不可用',
      ]);
    } finally {
      getSpy.mockRestore();
    }
  });
});

describe('same-run audit revision research reuse, whole-draft context, and native loop convergence', () => {
  it('enforces all Fail-Closed gates including native_chapter_source_revision', () => {
    const run = makeRun({
      'draft.initial': { title: '第九章', text: '旧初稿正文内容足够长。' },
      research_brief: { brief: BRIEF, verified: true, verdict: PASS_VERDICT },
      [NATIVE_CHAPTER_SOURCE_REVISION]: 'native-rev-1',
    });
    const coreHash = computeBriefHash(run.artifacts['chapter_brief']);
    const op = { projectPath: '/test/proj', sessionId: 's1', originalRequestId: 'req-1' };
    run.artifacts[SAME_RUN_RESEARCH_BASELINE_ARTIFACT_KEY] = buildSameRunResearchBaseline({
      run,
      episodeId: 'ep-09',
      coreChapterBriefHash: coreHash,
      nativeOperation: op,
    });
    const base = {
      run,
      episodeId: 'ep-09',
      coreChapterBriefHash: coreHash,
      activeRevisionIntent: auditIntent(),
      hasRevisionFeedback: false,
      hasNativeOperation: true,
      currentOperation: op,
      hadPriorSuspension: false,
    };
    const checkDeny = (over: Partial<typeof base>, reason: string) =>
      expect(resolveSameRunVerifiedRevisionResearch({ ...base, ...over })).toEqual({
        reused: false,
        reason,
      });

    expect(resolveSameRunVerifiedRevisionResearch(base)).toMatchObject({
      reused: true,
      brief: BRIEF,
    });
    checkDeny(
      {
        run: {
          ...run,
          artifacts: { ...run.artifacts, [NATIVE_CHAPTER_SOURCE_REVISION]: 'native-rev-2' },
        },
      },
      'native_source_revision_changed',
    );
    const { [NATIVE_CHAPTER_SOURCE_REVISION]: _omit, ...noNativeRev } = run.artifacts;
    checkDeny({ run: { ...run, artifacts: noNativeRev } }, 'missing_native_source_revision');
    checkDeny(
      { activeRevisionIntent: auditIntent({ revisionScope: 'whole_chapter_reshape' }) },
      'whole_chapter_reshape',
    );
    checkDeny({ activeRevisionIntent: auditIntent({ structuralEdit: true }) }, 'structural_edit');
    checkDeny(
      {
        activeRevisionIntent: auditIntent({ rationale: { source: 'user-directive', note: '改' } }),
      },
      'non_audit_source:user-directive',
    );
    checkDeny({ hasRevisionFeedback: true }, 'new_revision_feedback');
    checkDeny({ hadPriorSuspension: true }, 'prior_suspended');
    checkDeny({ coreChapterBriefHash: 'sha256:changed' }, 'chapter_brief_changed');
    checkDeny(
      { currentOperation: { ...op, originalRequestId: 'req-other' } },
      'native_operation_mismatch',
    );
    checkDeny(
      {
        run: {
          ...run,
          artifacts: { ...run.artifacts, asset_cards: [{ id: 'char-lin', name: '改' }] },
        },
      },
      'source_revision_changed',
    );
    const steer = [
      { nodeId: 'draft-writer-agent', messages: ['加悬疑'], injectedAt: '2026-12-30' },
    ];
    checkDeny(
      { run: { ...run, artifacts: { ...run.artifacts, mid_run_steering_directives: steer } } },
      'new_steering_directive',
    );
  });

  it('injects [P#]-annotated prior draft & protectedQuotes into Phase-2 for whole_draft_targeted on reused and fresh paths', async () => {
    const tools = new Map(WRITER_READONLY_TOOL_IDS.map((id) => [id, fakeTool(id)]));
    const prompts: string[] = [];
    const toolCounts: number[] = [];
    const v1Text =
      '城门风紧，林昭按住左臂旧伤望向高墙。\n「这道门今夜不能开，谁来都不行。」他低声道。';
    const draft = JSON.stringify({
      title: '第九章',
      text: v1Text,
      wordCount: 38,
      chapterId: 'ep-09',
    });
    const decl = JSON.stringify({
      synopsis: '林昭带伤抵达城门。',
      present: [{ name: '林昭' }],
      mentioned: [],
    });
    const queue: GenerateResult[] = [
      { content: `${JSON.stringify(BRIEF)}\n<RESEARCH_BRIEF_READY>`, finishReason: 'stop' },
      { content: `${draft}\n<DRAFT_READY>`, finishReason: 'stop' },
      { content: `${decl}\n<CAST_DECLARATION_READY>`, finishReason: 'stop' },
      { content: `${draft}\n<DRAFT_READY>`, finishReason: 'stop' },
      { content: `${decl}\n<CAST_DECLARATION_READY>`, finishReason: 'stop' },
      { content: `${JSON.stringify(BRIEF)}\n<RESEARCH_BRIEF_READY>`, finishReason: 'stop' },
      { content: `${draft}\n<DRAFT_READY>`, finishReason: 'stop' },
      { content: `${decl}\n<CAST_DECLARATION_READY>`, finishReason: 'stop' },
    ];
    const generate = vi.fn<GenerateFn>(async (msgs, _sys, callTools) => {
      prompts.push(msgs.map((m) => m.content).join('\n'));
      toolCounts.push(callTools.length);
      return queue.shift()!;
    });
    const verifier = vi.fn(async () => ({ kind: 'pass' as const, verdict: PASS_VERDICT }));
    const node = createWriterNode({
      generate,
      resolveTool: (id) => tools.get(id),
      verifier,
      archiveIo: { read: async () => null, write: async () => {} },
    });
    const run = makeRun();
    const r1 = await node.run({ run });
    expect((r1.artifact as { error?: boolean }).error).toBeUndefined();
    expect(prompts[0]).toContain(PHASE1_FACT_ERROR_BOUNDARY_RULE);

    run.artifacts['draft.initial'] = r1.artifact;
    run.artifacts['revision_intent'] = auditIntent();
    run.artifacts['revision_protected_quotes_plan'] = {
      protectedQuotes: ['「这道门今夜不能开，谁来都不行。」'],
    };
    const r2 = await node.run({ run });
    expect((r2.artifact as { error?: boolean }).error).toBeUndefined();
    expect(verifier).toHaveBeenCalledTimes(1);
    expect(toolCounts[3]).toBe(WRITER_READONLY_TOOL_IDS.length);
    expect(run.artifacts['research_brief']).toMatchObject({
      verified: true,
      reused: true,
      sameRunAuditReused: true,
    });
    expect(prompts[3]).toContain('[P1] 城门风紧，林昭按住左臂旧伤望向高墙。');
    expect(prompts[3]).toContain('[P2] 「这道门今夜不能开，谁来都不行。」他低声道。');

    run.artifacts['draft.initial'] = r2.artifact;
    run.artifacts['revision_feedback'] = '收紧第二段节奏';
    const r3 = await node.run({ run });
    expect((r3.artifact as { error?: boolean }).error).toBeUndefined();
    expect(verifier).toHaveBeenCalledTimes(2);
    expect(prompts[6]).toContain('[P1] 城门风紧，林昭按住左臂旧伤望向高墙。');
    expect(prompts[6]).toContain('「这道门今夜不能开，谁来都不行。」');

    expect(
      buildWholeDraftTargetedRevisionContext(
        run,
        auditIntent({
          scope: { anchor: { passage: 'x', prefix: '', suffix: '', startOffset: 0, endOffset: 1 } },
        }),
      ),
    ).toBeUndefined();
  });

  it('makeInChainReadonlyLoopRunner allocates maxToolRounds + 1 native rounds and strips tools on final round', async () => {
    let seenMaxRounds: number | undefined;
    const factories = createChainLoopFactories(
      {
        projectToolSpecForNative: (t: ToolDefinition) => ({ id: t.id, description: t.description }),
      } as never,
      {
        requireNativeDialogue: async () => ({}) as never,
        runNativeDialogueTurn: async (args) => {
          seenMaxRounds = args.maxRounds;
          const tool = args.tools[0]!;
          const makeCtx = (msgId: string) =>
            ({
              sessionId: 's',
              projectPath: '/p',
              abort: new AbortController().signal,
              nativeTurnReference: {
                sessionId: 's',
                originalRequestId: 'r',
                toolOccurrence: { sourceMessageId: msgId },
              },
            }) as unknown as ToolContext;
          expect(args.shouldStripToolsForFinalRound?.()).toBe(false);
          const res1 = await tool.execute({}, makeCtx('msg-round-1'));
          expect(res1.output).not.toContain('温和收尾提醒');
          expect(args.shouldStripToolsForFinalRound?.()).toBe(false);
          const res2 = await tool.execute({}, makeCtx('msg-round-2'));
          expect(res2.output).toContain('温和收尾提醒');
          expect(args.shouldStripToolsForFinalRound?.()).toBe(true);
          return [{ id: 'a1', role: 'assistant', content: '{"ok":true}', createdAt: 1 }];
        },
      },
    );
    const runner = factories.makeInChainReadonlyLoopRunner(
      { id: 'child-1', parentId: 'p1', projectPath: '/p' } as SessionState,
      {
        child: async () => ({
          ref: { projectPath: '/p', sessionId: 's1', originalRequestId: 'orig-1' },
          invocationKey: 'inv-1',
          role: 'review-judge',
          source: 'chapter-chain',
          attempt: 1,
        }),
        recordModelSelection: vi.fn(),
        recordModelFallback: vi.fn(),
        recordNativeFailure: vi.fn(),
      } as unknown as NativeChapterOperation,
    );
    const out = await runner({
      nodeId: 'revision-optimizer-node',
      childRole: 'review-judge',
      systemPrompt: 'sys',
      messages: [{ id: 'u1', role: 'user', content: 'hi', createdAt: 1 }],
      tools: [fakeTool('inspect_world')],
      abortSignal: new AbortController().signal,
      maxRounds: 2,
    });
    expect(out.content).toBe('{"ok":true}');
    expect(seenMaxRounds).toBe(3);
  });
});

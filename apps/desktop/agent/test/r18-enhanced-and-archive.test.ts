import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildNativeReadContext,
  type NativeDialoguePorts,
  type NativeReadContext,
  type PiNativeChapterSourceReceipt,
  type PiNativeOperationRef,
  type ResearchBrief,
  type SlotAssignment,
  type TaskModelSlot,
  type VerificationVerdict,
} from '@closure/shared-contracts';
import { WORKBENCH_DISCUSSION_READ_TOOLS } from '../../../../packages/shared-contracts/src/contracts/workbench-discussion';
import { ATLAS_READ_TOOL_IDS } from '../src/tool/atlas-tools';
import {
  ARCHIVE_QUERY_TOOLS,
  ARCHIVE_SUPPLEMENTAL_READONLY_TOOLS,
  createResearchArchiveDependencyCapture,
  currentResearchArchiveAttempt,
  isUnqualifiedArchiveSourceCall,
} from '../src/nodes/research-archive-dependencies';
import { createNativeChapterEnhancedConsumer } from '../src/nodes/native-chapter-enhanced';
import {
  createNativeChapterOperation,
  NATIVE_CHAPTER_OPERATION,
  NATIVE_CHAPTER_SOURCE_BASIS,
  runWithNativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { createWorkflowRuntime, projectToolSpecForNative } from '../src/runtime/workflow';
import { WRITER_READONLY_TOOL_IDS } from '../src/nodes/writer-node';
import {
  createWriterNode,
  type ArchivedResearchBrief,
  type WriterArchiveIo,
  type WriterVerifier,
} from './nativeWriterFixture';
import { createNativeChapterSourceValidator } from '../../client/shell/main/runtime/nativeChapterSourceReceipt';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import { scriptedNativeLoop } from './scriptedNativeFixtures';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import { closeDb } from '../src/agent/persistence';
import { addMessage, evictSession } from '../src/agent/session';
import { registry } from '../src/tool/registry';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];
const sessionsToEvict: string[] = [];

afterEach(() => {
  setTaskSlotResolver(undefined);
  registry.__clearForTest();
  while (sessionsToEvict.length) evictSession(sessionsToEvict.pop()!);
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    closeDb(dir);
    rmBestEffort(dir);
  }
});

function chapterBoundedContext(): NativeReadContext {
  return {
    version: 1,
    projectPath: '/tmp/p',
    episodeId: 'ep-1',
    h: { kind: 'chapter-bounded' },
    t: { kind: 'exact', storyTime: 100 },
    pov: 'author',
    storyTime: 100,
    contextSha256: 'ctx-sha-1',
    presentationOrder: { witnessSha256: 'pw-1' },
    binding: { projectPath: '/tmp/p', contextSha256: 'ctx-sha-1', sessionId: 'parent-s' },
  } as unknown as NativeReadContext;
}

function qualifiedBoundedReadContext(
  projectPath: string,
  sessionId: string,
  originalRequestId: string,
  episodeId: string,
): NativeReadContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
    projectPath,
    sessionId,
    workId: 'w-r18',
    originalRequestId,
    targetEpisodeId: episodeId,
    episodeOutlines: [{ id: episodeId, index: 0 }],
    novelChapters: [{ id: episodeId, sort_order: 0 }],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q-1', answerEntryId: 'a-1' },
    hash: (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  return built.context;
}

const emptySourceBasis = () => ({
  version: 1 as const,
  project: { meta: { theme: 'fixture' } },
  style: { state: 'absent' as const },
  world: { state: 'absent' as const },
  priorChapters: [],
});

describe('Step 1 archive detoxification & discussion readonly parity', () => {
  it('WORKBENCH_DISCUSSION_READ_TOOLS includes all 14 new readonly tools and ATLAS_READ_TOOL_IDS', () => {
    const expected = [
      'query_world_state',
      'query_world_slice',
      'find_world_refs',
      'build_world_snapshot',
      'query_cognition',
      'info_release_map_read',
      'query_arc',
      'feedback_ledger_read',
      'memory_query',
      'emotion_curve_read',
      'growth_curve_read',
      'pacing_curve_read',
      'craft_terms_read',
      'decon_canon_read',
      ...ATLAS_READ_TOOL_IDS,
    ];
    for (const id of expected) {
      expect(WORKBENCH_DISCUSSION_READ_TOOLS).toContain(id);
      expect(ARCHIVE_QUERY_TOOLS.has(id) || ARCHIVE_SUPPLEMENTAL_READONLY_TOOLS.has(id)).toBe(true);
    }
  });

  it('chapter-bounded safe source reads do not trigger unqualified-source-read poisoning', () => {
    const ctx = chapterBoundedContext();
    expect(isUnqualifiedArchiveSourceCall('chapter_read', { chapterId: 'c1' }, ctx)).toBe(false);
    expect(isUnqualifiedArchiveSourceCall('chapter_list', {}, ctx)).toBe(false);
    expect(isUnqualifiedArchiveSourceCall('outline_read', {}, ctx)).toBe(false);
    expect(
      isUnqualifiedArchiveSourceCall(
        'scene_graph_read',
        { chapterTimeHorizon: true, timeQuery: 'ep-1' },
        ctx,
      ),
    ).toBe(false);
    expect(isUnqualifiedArchiveSourceCall('atlas_read', { collection: 'nodes' }, ctx)).toBe(false);
    expect(isUnqualifiedArchiveSourceCall('query_world_state', { subjectId: 'hero' }, ctx)).toBe(
      false,
    );
    expect(isUnqualifiedArchiveSourceCall('emotion_curve_read', {}, ctx)).toBe(false);

    const capture = createResearchArchiveDependencyCapture(ctx);
    capture.begin();
    capture.beginPhase('research', {});
    capture.observe('chapter_read', { chapterId: 'c1' });
    capture.observe('scene_graph_read', { chapterTimeHorizon: true, timeQuery: 'ep-1' });
    expect(() => capture.snapshot()).not.toThrow();
  });

  it('unbounded / whole-book-author-plan / plan-preview calls remain unqualified', () => {
    const ctx = chapterBoundedContext();
    expect(isUnqualifiedArchiveSourceCall('chapter_read', {}, undefined)).toBe(true);
    expect(isUnqualifiedArchiveSourceCall('scene_graph_read', { authorPlans: true }, ctx)).toBe(
      true,
    );
    expect(isUnqualifiedArchiveSourceCall('scene_graph_read', { planPreview: true }, ctx)).toBe(
      true,
    );
    expect(
      isUnqualifiedArchiveSourceCall('atlas_read', { view: { includePlans: true } }, ctx),
    ).toBe(true);

    const wholeBook = {
      ...ctx,
      h: { kind: 'whole-book-author-plan' },
    } as unknown as NativeReadContext;
    expect(isUnqualifiedArchiveSourceCall('chapter_read', { chapterId: 'c1' }, wholeBook)).toBe(
      true,
    );

    const capture = createResearchArchiveDependencyCapture(wholeBook);
    capture.begin();
    capture.beginPhase('research', {});
    capture.observe('chapter_read', { chapterId: 'c1' });
    expect(() => capture.snapshot()).toThrow('research-archive-dependency-closure-unavailable');
  });
});

describe('Task 4 & Task 5 runtime regressions', () => {
  it('createNativeChapterEnhancedConsumer preserves safetyRefusal marker without breaking undefined failure', async () => {
    const abort = new AbortController().signal;
    const operation: PiNativeOperationRef = {
      projectPath: '/tmp/p',
      sessionId: 's',
      originalRequestId: 'r',
    };
    const consumer = createNativeChapterEnhancedConsumer({
      input: {
        ref: { operation, goalKey: 'chapter:1' },
        family: 'write',
        role: 'writer-draft',
        fields: [
          { name: 'title', type: 'string' },
          { name: 'content', type: 'string' },
        ],
        materials: [],
        abort,
        validateSource: async () => {},
      },
      chapterId: 'ch1',
      publicationTarget: () => undefined,
      normal: async (req) =>
        req.strategy === 'normal' ? { kind: 'failed', safetyRefusal: true } : undefined,
      operation: () => operation,
      publish: async () => ({}),
      validatePublished: async () => true,
    });

    await expect(consumer.normal({ strategy: 'normal' })).resolves.toEqual({
      kind: 'failed',
      safetyRefusal: true,
    });
    await expect(consumer.normal({ strategy: 'tagged' })).resolves.toEqual({ kind: 'failed' });
  });

  it('manualCompactSession prefers extraction slot and falls back to dialogue when extraction is unset', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'r18-compact-'));
    tempDirs.push(dir);
    const seenSlots: TaskModelSlot[] = [];
    setTaskSlotResolver((slot) => {
      seenSlots.push(slot);
      if (slot === 'extraction')
        return { keyId: 'extract-k', modelId: 'extract-m' } as SlotAssignment;
      return { keyId: 'dialogue-k', modelId: 'dialogue-m' } as SlotAssignment;
    });
    const generate = vi.fn(async () => ({
      content: '## Summary\n- ok',
      finishReason: 'stop' as const,
    }));
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath: dir });
    sessionsToEvict.push(session.id);
    for (let i = 0; i < 10; i++) {
      addMessage(session.id, {
        id: `m-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Msg ${i}: ${'a'.repeat(1200)}`,
        createdAt: i + 1,
      });
    }
    const ok = await runtime.manualCompactSession(session.id);
    expect(ok).toBe(true);
    expect(seenSlots[0]).toBe('extraction');
    expect(generate).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(String),
      [],
      expect.any(Object),
      expect.objectContaining({
        modelRef: { keyId: 'extract-k', modelId: 'extract-m' },
        taskType: 'extraction',
      }),
    );

    // Fallback to dialogue when extraction is unset
    const fallbackSlots: TaskModelSlot[] = [];
    setTaskSlotResolver((slot) => {
      fallbackSlots.push(slot);
      return slot === 'dialogue'
        ? ({ keyId: 'dialogue-k', modelId: 'dialogue-m' } as SlotAssignment)
        : undefined;
    });
    const session2 = runtime.createSession({ agentName: 'writer', projectPath: dir });
    sessionsToEvict.push(session2.id);
    for (let i = 0; i < 10; i++) {
      addMessage(session2.id, {
        id: `m2-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Msg2 ${i}: ${'b'.repeat(1200)}`,
        createdAt: i + 1,
      });
    }
    const ok2 = await runtime.manualCompactSession(session2.id);
    expect(ok2).toBe(true);
    // extraction (unset) -> dialogue (summarization) -> dialogue (emitPostCompactionContextUsage window lookup)
    expect(fallbackSlots).toEqual(['extraction', 'dialogue', 'dialogue']);
    expect(generate).toHaveBeenLastCalledWith(
      expect.any(Array),
      expect.any(String),
      [],
      expect.any(Object),
      expect.objectContaining({
        modelRef: { keyId: 'dialogue-k', modelId: 'dialogue-m' },
        taskType: 'dialogue',
      }),
    );
  });

  it('runChapterChain swaps writer-draft directly to directModel BEFORE 9-node normal execution on r18TagDirectTrigger & propagates safetyRefusal', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'r18-chain-'));
    tempDirs.push(dir);
    setTaskSlotResolver((slot) =>
      slot === 'writer-draft'
        ? ({ keyId: 'censored', modelId: 'censored-primary' } as SlotAssignment)
        : ({ keyId: 'std', modelId: 'std-model' } as SlotAssignment),
    );
    for (const id of WRITER_READONLY_TOOL_IDS) {
      registry.register({
        id,
        description: id,
        parameters: z.object({}),
        execute: async () => ({ title: id, output: '{}' }),
      });
    }

    const writerChildModels: Array<{ keyId: string; modelId: string }> = [];
    const chainArtifacts: string[] = [];
    let primaryDraftAttempted = false;
    let enhancedNormalConsumerCalls = 0;

    const operationRef: PiNativeOperationRef = {
      projectPath: dir,
      sessionId: 'parent-s',
      originalRequestId: 'orig-r18',
    };
    const readContext = qualifiedBoundedReadContext(
      dir,
      'parent-s',
      operationRef.originalRequestId,
      'ep-r18',
    );

    const nativeDialogueStub: NativeDialoguePorts = {
      runNativeTurn: vi.fn(),
      runNativeChild: vi.fn(async (input) => {
        await input.operation?.onOperationBound?.(operationRef);
        const opRole = input.operation?.role ?? input.role;
        if (opRole === 'writer-draft') {
          writerChildModels.push(input.modelRef!);
          if (input.modelRef?.modelId === 'censored-primary') {
            primaryDraftAttempted = true;
          }
        }
        const isVerifier =
          input.stopMarkers?.includes('<VERIFICATION_VERDICT_READY>') ||
          input.systemPrompt.includes('出发核查员');
        const content =
          opRole === 'plan-review'
            ? JSON.stringify({ verdict: 'pass', summary: 'Original plan is usable', findings: [] })
            : opRole === 'multi-review' && input.systemPrompt.includes('完整性审核')
              ? JSON.stringify({ findings: [], summary: 'Complete draft read', degraded: false })
              : opRole === 'multi-review'
                ? JSON.stringify({
                    verdict: 'pass',
                    summary: 'Complete draft read',
                    dimensions: [],
                    reasons: [],
                  })
                : isVerifier
                  ? `${JSON.stringify({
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
                    })}\n<VERIFICATION_VERDICT_READY>`
                  : input.stopMarkers?.includes('<CAST_DECLARATION_READY>')
                    ? `${JSON.stringify({ synopsis: 'R18 synopsis', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`
                    : input.stopMarkers?.includes('<DRAFT_READY>')
                      ? `${JSON.stringify({ title: 'R18章', text: '直连成功正文。', wordCount: 7, chapterId: 'ch-r18' })}\n<DRAFT_READY>`
                      : `${JSON.stringify({ plan: 'p', entries: [], issues: [], execution_plan: [], deviations: [] })}\n<RESEARCH_BRIEF_READY>`;
        input.onEvent({
          kind: 'assistant',
          messageId: 'm-child',
          nativeEntryId: 'ne-child',
          text: content,
          toolCalls: [],
          modelRef: input.modelRef,
        });
        return {
          status: 'completed' as const,
          nativeConversationId: input.childSessionId,
          content,
          committedRounds: 1,
          operation: operationRef,
        };
      }),
      runNativeCard: vi.fn(),
      sealCardRun: vi.fn(async () => true),
      cancelCardRuns: vi.fn(async () => ({ cancelled: 0 })),
      recordExternalTurn: vi.fn(async () => ({ nativeEntryId: 'e1' })),
      supportsNativeModel: vi.fn(async () => true),
      isProjectNativeActive: vi.fn(async () => true),
      readNativeReadContext: vi.fn(async () => ({
        status: 'qualified' as const,
        context: structuredClone(readContext),
      })),
      runNativeOperationOneShot: vi.fn(async (req) => {
        const boundOp: PiNativeOperationRef = {
          projectPath: dir,
          sessionId: 'child-1',
          originalRequestId: `one-${req.role}`,
        };
        req.onModelSelected?.(req.modelRef ?? { keyId: 'std', modelId: 'std-model' });
        await req.onOperationBound?.(boundOp);
        if (req.role === 'writer-draft') {
          writerChildModels.push(req.modelRef!);
          if (req.modelRef?.modelId === 'censored-primary') {
            primaryDraftAttempted = true;
          }
        }
        const finish = (content: string) => ({
          content,
          nativeEntryId: `ne-${req.role}`,
          replayed: false,
          modelRef: req.modelRef ?? { keyId: 'std', modelId: 'std-model' },
          usage: { totalTokens: 10 },
          finishReason: 'stop' as const,
          operation: boundOp,
        });
        if (
          req.role === 'plan-review' ||
          req.role === 'brief-reviewer' ||
          req.role === 'brief-reviewer-agent'
        ) {
          return finish(
            JSON.stringify({ verdict: 'pass', summary: 'Original plan is usable', findings: [] }),
          );
        }
        if (
          req.role === 'route-judge' ||
          req.role === 'route-agent' ||
          req.role === 'route' ||
          req.systemPrompt.includes('路由判决')
        ) {
          return finish(
            JSON.stringify({ decision: 'accept_as_truth', reason: 'Complete reviewed draft' }),
          );
        }
        if (req.role === 'writer-draft') {
          if (
            typeof req.userContent === 'string' &&
            req.userContent.includes('<CAST_DECLARATION_READY>')
          ) {
            return finish(
              `${JSON.stringify({ synopsis: 'R18 synopsis', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`,
            );
          }
          return finish(
            `${JSON.stringify({ title: 'R18章', text: '直连成功正文。', wordCount: 7, chapterId: 'ch-r18' })}\n<DRAFT_READY>`,
          );
        }
        if (
          req.role === 'completeness-verify-agent' ||
          req.role === 'completeness-verify' ||
          req.systemPrompt.includes('完整性审核')
        ) {
          return finish(
            JSON.stringify({ findings: [], summary: 'Complete draft read', degraded: false }),
          );
        }
        if (
          req.role === 'multi-review-agent' ||
          req.role === 'multi-review' ||
          req.systemPrompt.includes('Reader-Audit')
        ) {
          return finish(
            JSON.stringify({
              verdict: 'pass',
              summary: 'Complete draft read',
              dimensions: [],
              reasons: [],
            }),
          );
        }
        return finish(
          JSON.stringify({ patches: [], declarations: [], candidates: [], facts: [], entries: [] }),
        );
      }),
      cancelNativeRun: vi.fn(async () => ({ cancelledConversations: [] })),
      cancelNativeOperation: vi.fn(async () => undefined),
      readNativeOperation: vi.fn(async () => operationRef),
      readNativeOperationRoleToolCandidates: vi.fn(async () =>
        WRITER_READONLY_TOOL_IDS.map((id) => projectToolSpecForNative(registry.get(id)!)),
      ),
      runNativeOperationTool: vi.fn(async (input, execute) =>
        execute({
          operation: input.operation,
          occurrenceKey: input.invocationKey,
          toolId: input.toolId,
          paramsHash: 'h',
          manifestRevision: 'm1',
          conversationId: input.operation.sessionId,
          requestId: input.operation.originalRequestId,
          assertCurrent: async () => {},
        }),
      ),
      runNativeOperationRoot: vi.fn(async () => ({
        content: 'root ok',
        nativeEntryId: 'ne-root',
        replayed: false,
        modelRef: { keyId: 'std', modelId: 'std-model' },
        usage: { totalTokens: 5 },
        finishReason: 'stop' as const,
        operation: operationRef,
      })),
      createNativeChapterSourceValidator: vi.fn(async () => ({
        sourceRevisions: { native_chapter_source_basis: 'basis-rev-1' },
        bindOperation: async () => {},
        validateSource: async () => {},
      })),
      persistNativeChapterCheckpoint: vi.fn(async () => ({
        projectPath: dir,
        parentSessionId: 'parent-s',
        revision: 1,
        checkpointId: 'cp-1',
      })),
      readNativeChapterCheckpoint: vi.fn(async () => undefined),
      readNativeWorkbench: vi.fn(async () => undefined),
      readNativeWorkbenchPolicy: vi.fn(async () => 'discussion' as const),
      prepareNativeEnhancedChapter: vi.fn(async (input) => {
        if (input.preChainDirectCheck) {
          return {
            ref: { operation: input.operation, goalKey: input.goalKey },
            materials: [],
            directTrigger: true,
            directModelRef: { keyId: 'uncensored', modelId: 'direct-x' },
          };
        }
        return {
          ref: { operation: input.operation, goalKey: input.goalKey },
          materials: [],
        };
      }),
      runNativeEnhancedGoal: vi.fn(async (_input, consumer) => {
        await consumer.normal({ strategy: 'normal' });
        enhancedNormalConsumerCalls += 1;
        return {
          view: {
            completed: true,
            publication: 'confirmed' as const,
            stage: 'normal' as const,
            canContinue: false,
          },
          data: { title: 'R18章', content: '直连成功正文。' },
        };
      }),
    };

    const runtime = createWorkflowRuntime({ nativeDialogue: nativeDialogueStub });
    const session = runtime.createSession({
      id: 'parent-s',
      agentName: 'author',
      projectPath: dir,
      mode: 'discussion',
    });
    sessionsToEvict.push(session.id);

    const abortController = new AbortController();
    const summary = await runtime.runChapterChain(
      session.id,
      {
        chapter_brief_input: { episodeId: 'ep-r18', brief: { goal: 'R18 test', tags: ['r18'] } },
        episode_outlines: [{ id: 'ep-r18', index: 0, title: 'R18章', chapterId: 'ch-r18' }],
        promise_registry: { promises: [], beats: [], version: 0 },
        scene_graph: {
          nodes: [
            {
              id: 's-r18',
              episodeId: 'ep-r18',
              storyTime: 0,
              presentationOrder: { chapter: 0, pos: 0 },
            },
          ],
          edges: [],
          lines: [],
        },
        settings_context: '[r18] test context',
        read_context: { status: 'qualified', delivery: 'prepared', context: readContext },
        [NATIVE_CHAPTER_SOURCE_BASIS]: emptySourceBasis(),
        native_enhanced_chapter_target: { chapterId: 'ch-r18', title: 'R18章' },
      },
      {
        requirement: '[r18] 写第 1 章',
        abort: abortController.signal,
        emitChainEvent: (ev) => {
          if (
            ev.type === 'chain-node-artifact' &&
            (ev.data?.nodeId === 'draft-writer-agent' || ev.data?.nodeId === 'route-agent')
          ) {
            chainArtifacts.push(`${ev.data.nodeId}:${JSON.stringify(ev.data.summary)}`);
          }
        },
        nativeOperation: {
          abort: abortController.signal,
          readContext,
          basis: emptySourceBasis(),
          original: {
            sessionId: 'parent-s',
            originalRequestId: operationRef.originalRequestId,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'm1',
              callId: 'c1',
              callIndex: 0,
              toolName: 'write_chapter',
            },
          },
        },
        onAccept: (run) => ({
          chapterId: 'ch-r18',
          runId: run.runId,
          candidate: { title: 'R18章', content: '直连成功正文。' },
        }),
      },
    );

    // Zero calls to censored-primary! Pre-chain direct trigger routed writer-draft straight to direct-x on pass #1
    expect(chainArtifacts.join('\n')).not.toContain('节点失败');
    expect(primaryDraftAttempted).toBe(false);
    expect(writerChildModels.some((m) => m.modelId === 'direct-x')).toBe(true);
    expect(writerChildModels.every((m) => m.modelId === 'direct-x')).toBe(true);
    expect(enhancedNormalConsumerCalls).toBe(0);
    expect(summary).toBeDefined();
  });

  it('runChapterChain propagates safetyRefusal when primary normal run hits PROHIBITED_CONTENT instead of crashing', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'r18-refusal-'));
    tempDirs.push(dir);
    setTaskSlotResolver(
      () => ({ keyId: 'censored', modelId: 'censored-primary' }) as SlotAssignment,
    );
    for (const id of WRITER_READONLY_TOOL_IDS) {
      registry.register({
        id,
        description: id,
        parameters: z.object({}),
        execute: async () => ({ title: id, output: '{}' }),
      });
    }

    let refuseWriter = true;
    const seenNormalResults: unknown[] = [];

    const refusalOp: PiNativeOperationRef = {
      projectPath: dir,
      sessionId: 'parent-r',
      originalRequestId: 'orig-ref',
    };
    const readContext = qualifiedBoundedReadContext(
      dir,
      'parent-r',
      refusalOp.originalRequestId,
      'ep-ref',
    );
    const nativeDialogueStub: NativeDialoguePorts = {
      runNativeTurn: vi.fn(),
      runNativeChild: vi.fn(async (input) => {
        await input.operation?.onOperationBound?.(refusalOp);
        const opRole = input.operation?.role ?? input.role;
        if (
          refuseWriter &&
          (opRole === 'writer-draft' ||
            opRole === 'writer-selfcheck' ||
            opRole === 'draft-writer-agent')
        ) {
          throw new Error('Request failed: 400 PROHIBITED_CONTENT blocked by safety');
        }
        const isVerifier =
          input.stopMarkers?.includes('<VERIFICATION_VERDICT_READY>') ||
          input.systemPrompt.includes('出发核查员');
        const content =
          opRole === 'plan-review'
            ? JSON.stringify({ verdict: 'pass', summary: 'Original plan is usable', findings: [] })
            : opRole === 'multi-review' && input.systemPrompt.includes('完整性审核')
              ? JSON.stringify({ findings: [], summary: 'Complete draft read', degraded: false })
              : opRole === 'multi-review'
                ? JSON.stringify({
                    verdict: 'pass',
                    summary: 'Complete draft read',
                    dimensions: [],
                    reasons: [],
                  })
                : isVerifier
                  ? `${JSON.stringify({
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
                    })}\n<VERIFICATION_VERDICT_READY>`
                  : input.stopMarkers?.includes('<CAST_DECLARATION_READY>')
                    ? `${JSON.stringify({ synopsis: 'Fallback synopsis', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`
                    : input.stopMarkers?.includes('<DRAFT_READY>')
                      ? `${JSON.stringify({ title: 'Fallback', text: '去审查备选模型成稿。', wordCount: 10, chapterId: 'ch-ref' })}\n<DRAFT_READY>`
                      : `${JSON.stringify({ plan: 'ok', entries: [], issues: [], execution_plan: [], deviations: [] })}\n<RESEARCH_BRIEF_READY>`;
        input.onEvent({
          kind: 'assistant',
          messageId: 'm-ref-child',
          nativeEntryId: 'ne-ref-child',
          text: content,
          toolCalls: [],
          modelRef: input.modelRef,
        });
        return {
          status: 'completed' as const,
          nativeConversationId: input.childSessionId,
          content,
          committedRounds: 1,
          operation: refusalOp,
        };
      }),
      runNativeCard: vi.fn(),
      sealCardRun: vi.fn(async () => true),
      cancelCardRuns: vi.fn(async () => ({ cancelled: 0 })),
      recordExternalTurn: vi.fn(async () => ({ nativeEntryId: 'e1' })),
      supportsNativeModel: vi.fn(async () => true),
      isProjectNativeActive: vi.fn(async () => true),
      readNativeReadContext: vi.fn(async () => ({
        status: 'qualified' as const,
        context: structuredClone(readContext),
      })),
      runNativeOperationOneShot: vi.fn(async (req) => {
        const boundOp: PiNativeOperationRef = {
          projectPath: dir,
          sessionId: 'child-r',
          originalRequestId: `o-${req.role}`,
        };
        req.onModelSelected?.(req.modelRef ?? { keyId: 'censored', modelId: 'censored-primary' });
        await req.onOperationBound?.(boundOp);
        const finish = (content: string) => ({
          content,
          nativeEntryId: `ne-${req.role}`,
          replayed: false,
          modelRef: req.modelRef ?? { keyId: 'censored', modelId: 'censored-primary' },
          usage: { totalTokens: 10 },
          finishReason: 'stop' as const,
          operation: boundOp,
        });
        if (
          req.role === 'plan-review' ||
          req.role === 'brief-reviewer' ||
          req.role === 'brief-reviewer-agent'
        ) {
          return finish(
            JSON.stringify({ verdict: 'pass', summary: 'Original plan is usable', findings: [] }),
          );
        }
        if (
          req.role === 'route-judge' ||
          req.role === 'route-agent' ||
          req.role === 'route' ||
          req.systemPrompt.includes('路由判决')
        ) {
          return finish(
            JSON.stringify({ decision: 'accept_as_truth', reason: 'Complete reviewed draft' }),
          );
        }
        if (req.role === 'writer-draft') {
          if (
            typeof req.userContent === 'string' &&
            req.userContent.includes('<CAST_DECLARATION_READY>')
          ) {
            return finish(
              `${JSON.stringify({ synopsis: 'Fallback synopsis', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`,
            );
          }
          return finish(
            `${JSON.stringify({ title: 'Fallback', text: '去审查备选模型成稿。', wordCount: 10, chapterId: 'ch-ref' })}\n<DRAFT_READY>`,
          );
        }
        if (
          req.role === 'completeness-verify-agent' ||
          req.role === 'completeness-verify' ||
          req.systemPrompt.includes('完整性审核')
        ) {
          return finish(
            JSON.stringify({ findings: [], summary: 'Complete draft read', degraded: false }),
          );
        }
        if (
          req.role === 'multi-review-agent' ||
          req.role === 'multi-review' ||
          req.systemPrompt.includes('Reader-Audit')
        ) {
          return finish(
            JSON.stringify({
              verdict: 'pass',
              summary: 'Complete draft read',
              dimensions: [],
              reasons: [],
            }),
          );
        }
        return finish(
          JSON.stringify({ patches: [], declarations: [], candidates: [], facts: [], entries: [] }),
        );
      }),
      cancelNativeRun: vi.fn(async () => ({ cancelledConversations: [] })),
      cancelNativeOperation: vi.fn(async () => undefined),
      readNativeOperation: vi.fn(async () => refusalOp),
      readNativeOperationRoleToolCandidates: vi.fn(async () =>
        WRITER_READONLY_TOOL_IDS.map((id) => projectToolSpecForNative(registry.get(id)!)),
      ),
      runNativeOperationTool: vi.fn(async (input, execute) =>
        execute({
          operation: input.operation,
          occurrenceKey: input.invocationKey,
          toolId: input.toolId,
          paramsHash: 'h',
          manifestRevision: 'm1',
          conversationId: input.operation.sessionId,
          requestId: input.operation.originalRequestId,
          assertCurrent: async () => {},
        }),
      ),
      runNativeOperationRoot: vi.fn(async () => ({
        content: 'root ok',
        nativeEntryId: 'ne-root-r',
        replayed: false,
        modelRef: { keyId: 'censored', modelId: 'censored-primary' },
        usage: { totalTokens: 5 },
        finishReason: 'stop' as const,
        operation: refusalOp,
      })),
      createNativeChapterSourceValidator: vi.fn(async () => ({
        sourceRevisions: { native_chapter_source_basis: 'basis-rev-r' },
        bindOperation: async () => {},
        validateSource: async () => {},
      })),
      persistNativeChapterCheckpoint: vi.fn(async () => ({
        projectPath: dir,
        parentSessionId: 'parent-r',
        revision: 1,
        checkpointId: 'cp-r',
      })),
      readNativeChapterCheckpoint: vi.fn(async () => undefined),
      readNativeWorkbench: vi.fn(async () => undefined),
      readNativeWorkbenchPolicy: vi.fn(async () => 'discussion' as const),
      prepareNativeEnhancedChapter: vi.fn(async (input) => {
        if (input.preChainDirectCheck) return undefined;
        return {
          ref: { operation: input.operation, goalKey: input.goalKey },
          materials: [],
        };
      }),
      runNativeEnhancedGoal: vi.fn(async (_input, consumer) => {
        const first = await consumer.normal({ strategy: 'normal' });
        seenNormalResults.push(first);
        refuseWriter = false;
        const second = await consumer.normal({ strategy: 'tagged' });
        return {
          view: {
            completed: true,
            publication: 'confirmed' as const,
            stage: 'tagged' as const,
            canContinue: false,
          },
          ...(second.kind === 'candidate' ? { data: second.data } : {}),
        };
      }),
    };

    const runtime = createWorkflowRuntime({ nativeDialogue: nativeDialogueStub });
    const session = runtime.createSession({
      id: 'parent-r',
      agentName: 'author',
      projectPath: dir,
      mode: 'discussion',
    });
    sessionsToEvict.push(session.id);

    const abortRefusal = new AbortController();
    const summary = await runtime.runChapterChain(
      session.id,
      {
        chapter_brief_input: { episodeId: 'ep-ref', brief: { goal: 'write' } },
        episode_outlines: [{ id: 'ep-ref', index: 0, title: 'Fallback', chapterId: 'ch-ref' }],
        promise_registry: { promises: [], beats: [], version: 0 },
        scene_graph: {
          nodes: [
            {
              id: 's-ref',
              episodeId: 'ep-ref',
              storyTime: 0,
              presentationOrder: { chapter: 0, pos: 0 },
            },
          ],
          edges: [],
          lines: [],
        },
        settings_context: 'normal context',
        read_context: { status: 'qualified', delivery: 'prepared', context: readContext },
        [NATIVE_CHAPTER_SOURCE_BASIS]: emptySourceBasis(),
        native_enhanced_chapter_target: { chapterId: 'ch-ref', title: 'Fallback' },
      },
      {
        abort: abortRefusal.signal,
        nativeOperation: {
          abort: abortRefusal.signal,
          readContext,
          basis: emptySourceBasis(),
          original: {
            sessionId: 'parent-r',
            originalRequestId: 'orig-ref',
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: 'm2',
              callId: 'c2',
              callIndex: 0,
              toolName: 'write_chapter',
            },
          },
        },
        onAccept: (run) => ({
          chapterId: 'ch-ref',
          runId: run.runId,
          candidate: { title: 'Fallback', content: '去审查备选模型成稿。' },
        }),
      },
    );

    expect(seenNormalResults).toEqual([{ kind: 'failed', safetyRefusal: true }]);
    expect(summary).toBeDefined();
  });
});

async function multiRetryArchiveFixture() {
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const projectPath = mkdtempSync(path.join(os.tmpdir(), 'r18-archive-retry-'));
  tempDirs.push(projectPath);
  const basis = emptySourceBasis();
  writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(basis.project));
  mkdirSync(path.join(projectPath, 'chapters'));
  const original: PiNativeOperationRef = {
    projectPath,
    sessionId: 'parent',
    originalRequestId: 'original',
  };
  const baseContext = qualifiedBoundedReadContext(projectPath, 'parent', 'original', 'target');
  const context = {
    ...baseContext,
    binding: {
      originalBindingHash: hash(original),
      inputEntryId: 'input',
      inputSha256: hash('input'),
      sourceWitnessSha256: hash(basis),
      question: {
        projectPath,
        sessionId: 'parent',
        conversationId: '1',
        entryId: 'q-1',
        questionId: 'question',
        sha256: hash('question'),
      },
      answerEntryId: 'a-1',
    },
  };
  const brief: ResearchBrief = {
    plan: 'current qualified plan',
    entries: [],
    issues: [],
    execution_plan: [],
    deviations: [],
  };
  const draft = { title: 'title', text: 'body', wordCount: 1, chapterId: 'target' };
  const manifests = new Map<
    string,
    import('@closure/shared-contracts').PiNativeResearchManifestProjection
  >();
  let activeRecords: import('@closure/shared-contracts').PiNativeResearchModelInput[] = [];
  let activePrepared: import('@closure/shared-contracts').PiNativeResearchManifestProjection['prepared'] =
    [];
  const operands = {
    version: 1 as const,
    target: {
      provider: 'mock',
      protocol: 'openai-compatible' as const,
      endpoint: 'http://mock.invalid',
      modelId: 'm',
    },
    generation: {},
    tools: [],
  };
  const abort = new AbortController();
  const receipts: PiNativeChapterSourceReceipt[] = [];
  const guard = await createNativeChapterSourceValidator({
    projectPath,
    basis,
    readReceipts: async () => receipts,
  });
  const locatorFor = (phaseId: string) => ({
    operation: original,
    phaseOperation: { ...original, originalRequestId: phaseId },
  });
  const captureManifest = {
    run: async <T>(exec: () => Promise<T>) => exec(),
    reset: () => {
      activeRecords = [];
      activePrepared = [];
    },
    prepareModelOperands: async () => ({ operands, assertCurrent: () => {} }),
    resumeResearch: () => {},
    query: async <T>(_toolId: string, _params: unknown, exec: () => Promise<T>) => exec(),
    prepare: async <T>(input: unknown, exec: () => Promise<T>) => {
      const res = await exec();
      const { brief: _b, ...rest } = input as Record<
        string,
        import('@closure/shared-contracts').Json
      >;
      activePrepared.push({
        input: rest as import('@closure/shared-contracts').Json,
        result: res as import('@closure/shared-contracts').Json,
        directReads: [],
        inputEntryId: 99,
      });
      return res;
    },
    bindPreparedPrefix: () => {},
    sealResearch: async (sealedBrief: ResearchBrief) => {
      const loc = locatorFor(`research-${manifests.size + 1}`);
      manifests.set(hash(loc), {
        brief: structuredClone(sealedBrief),
        locator: loc,
        context,
        disposition: { coverage: 'research-only' },
        dependencies: [],
        prepared: structuredClone(activePrepared),
        modelInputs: structuredClone(activeRecords),
        assertCurrent: () => {},
      });
      return loc;
    },
    sealVerification: async (outcome: {
      kind: 'pass' | 'gaps' | 'escalate';
      degraded?: boolean;
      verdict?: VerificationVerdict;
    }) => {
      const loc = locatorFor(`verify-${manifests.size + 1}`);
      manifests.set(hash(loc), {
        brief: structuredClone(brief),
        locator: loc,
        context,
        disposition: { coverage: 'verified', outcome: outcome.kind, verdict: outcome.verdict! },
        dependencies: [],
        prepared: structuredClone(activePrepared),
        modelInputs: structuredClone(activeRecords),
        assertCurrent: () => {},
      });
      return loc;
    },
  };
  const ports = {
    readNativeOperation: async () => original,
    readNativeOperationSourceReceipts: async () => receipts,
    readNativeReadContext: async () => ({ status: 'qualified', context }),
    createNativeChapterSourceValidator: async (input: { basis?: typeof basis }) =>
      input.basis
        ? createNativeChapterSourceValidator({
            projectPath,
            basis: input.basis,
            readReceipts: async () => receipts,
          })
        : createNativeChapterSourceValidator({
            projectPath,
            operation: original,
            readOriginalSourceRevisions: async () => guard.sourceRevisions,
            readReceipts: async () => receipts,
          }),
    captureNativeResearchManifest: () => captureManifest,
    readNativeResearchManifest: async (loc: {
      operation: PiNativeOperationRef;
      phaseOperation: PiNativeOperationRef;
    }) => {
      const found = manifests.get(hash(loc));
      if (!found) throw new Error('manifest-not-found');
      const { assertCurrent: _assertCurrent, ...rest } = found;
      return { ...structuredClone(rest), assertCurrent: () => {} };
    },
  } as unknown as NativeDialoguePorts;
  let stored: ArchivedResearchBrief | undefined;
  const archiveIo: WriterArchiveIo = {
    read: async () => (stored ? structuredClone(stored) : null),
    write: async (_path, value) => {
      stored = structuredClone(value);
    },
  };
  const writerReadonlyIds = new Set(WRITER_READONLY_TOOL_IDS);
  async function run(
    generate: GenerateFn,
    requiredToolCheckSpecs: ('atlas' | 'world' | 'cognition' | 'promise')[],
  ) {
    const artifacts: Record<string, unknown> = {
      chapter_brief: { goal: 'write target', requiredToolCheckSpecs },
      chapter_brief_input: { episodeId: 'target' },
      settings_context: 'original',
      scene_graph: { nodes: [] },
      read_context: { context },
      [NATIVE_CHAPTER_OPERATION]: {
        source: 'chapter-chain',
        invocationKey: 'chapter:parent:leaf:m0:0:c0',
        attempt: 1,
        operation: original,
        local: true,
      },
    };
    const op = createNativeChapterOperation({
      ports,
      projectPath,
      parentSessionId: 'parent',
      artifacts,
      resuming: false,
      control: {
        original: {
          ...original,
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'm0',
            callId: 'c0',
            callIndex: 0,
            toolName: 'write_chapter',
          },
        },
        readContext: context,
        basis,
        abort: abort.signal,
      },
    });
    const baseLoop = scriptedNativeLoop(generate, projectPath, abort.signal);
    const capturingLoop: typeof baseLoop = async (loopCreateArgs) => {
      const inner = await baseLoop(loopCreateArgs);
      let first = true;
      return {
        loop: (args) => {
          const runTurn = inner.loop(args);
          return async (turnInput) => {
            const attempt = currentResearchArchiveAttempt();
            const userContent = first
              ? `${args.stablePrefix.map((m) => m.content).join('\n\n')}\n\n${turnInput.userPrompt}`
              : turnInput.userPrompt;
            first = false;
            const res = await runTurn(turnInput);
            if (args.role === 'writer-selfcheck') {
              activeRecords.push({
                phaseOperation: {
                  ...original,
                  originalRequestId: `phase-${activeRecords.length + 1}`,
                },
                invocationKey: `k-${activeRecords.length + 1}`,
                purpose: attempt?.purpose ?? 'research',
                userContent,
                systems: [
                  {
                    role: 'system',
                    content: '',
                    sections: {
                      instructions: `<instructions>\n${args.systemPrompt}\n</instructions>`,
                    },
                  },
                ],
                model: {},
                controls: {},
                physicalOperands: [operands],
                ...(attempt ? { attempt: structuredClone(attempt) } : {}),
                inputEntryId: activeRecords.length + 1,
                answerText: res.content,
              });
            }
            return res;
          };
        },
      };
    };
    const snapshot: RunSnapshot = {
      runId: 'run',
      projectPath,
      status: 'running',
      currentNodeId: null,
      completedNodes: [],
      pendingNodes: [],
      artifacts,
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    const verifier: WriterVerifier = async () => ({ kind: 'pass' });
    const node = createWriterNode({
      generate,
      archiveIo,
      verifier,
      signal: abort.signal,
      createNativeLoop: capturingLoop,
      resolveTool: (id) =>
        writerReadonlyIds.has(id)
          ? {
              id,
              description: id,
              parameters: z.object({}).passthrough(),
              execute: async () => ({ title: id, output: `${id}-ok` }),
            }
          : undefined,
    });
    const result = await runWithNativeChapterOperation(op, () =>
      node.run({ run: snapshot, requirement: '' }),
    );
    return { result, artifacts: snapshot.artifacts, generate };
  }
  return {
    run,
    stored: () => stored,
    setStored: (v: ArchivedResearchBrief) => {
      stored = v;
    },
    manifests,
    hash,
    brief,
    draft,
  };
}

describe('Issue #6: Phase 1 multi-retry and missing-tool-receipt archive reconstructPrompt', () => {
  it('accepts valid-JSON missing-tool retries, 2-round Phase 1 retries, and pure 2-round JSON retries while keeping tamper guards', async () => {
    // Scenario A: Round 0 emits VALID JSON but misses required 'world' tool; Round 1 supplies inspect_world(refs) -> seals
    const f = await multiRetryArchiveFixture();
    const run1Gen = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content: JSON.stringify(f.brief) + '\n<RESEARCH_BRIEF_READY>',
      })
      .mockResolvedValueOnce({
        finishReason: 'tool_calls',
        content: '',
        toolCalls: [
          { id: 'w1', name: 'inspect_world', arguments: '{"mode":"refs","subjectId":"hero"}' },
        ],
      })
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content: JSON.stringify(f.brief) + '\n<RESEARCH_BRIEF_READY>',
      })
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content: JSON.stringify(f.draft) + '\n<DRAFT_READY>',
      })
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content:
          JSON.stringify({ synopsis: 's', present: [], mentioned: [] }) +
          '\n<CAST_DECLARATION_READY>',
      });
    const run1Res = await f.run(run1Gen, ['world']);
    expect(run1Res.result.artifact).not.toHaveProperty('error');
    const storedA = f.stored()!;
    expect(
      storedA.source?.manifest,
      JSON.stringify(run1Res.artifacts.research_archive_qualification),
    ).toBeDefined();
    const manifestA = f.manifests.get(f.hash(storedA.source!.manifest!))!;
    expect(manifestA.modelInputs.map((r) => r.attempt)).toEqual([
      { purpose: 'research', kind: 'initial', parseAttempt: 1 },
      {
        purpose: 'research',
        kind: 'initial',
        parseAttempt: 2,
        retryRound: 1,
        missingSpecs: ['world'],
      },
    ]);
    f.setStored({ ...storedA, verified: false, verifyDegraded: true });
    const reuseA = await f.run(
      vi
        .fn<GenerateFn>()
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: JSON.stringify(f.draft) + '\n<DRAFT_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content:
            JSON.stringify({ synopsis: 's', present: [], mentioned: [] }) +
            '\n<CAST_DECLARATION_READY>',
        }),
      ['world'],
    );
    expect(reuseA.artifacts.research_archive_qualification).toBeUndefined();
    expect(reuseA.artifacts.research_brief).toMatchObject({ reused: true });
    expect(reuseA.generate).toHaveBeenCalledTimes(2);

    // Scenario B: 2-round Phase 1 retry (Round 0 invalid JSON + missing ['world','atlas'] -> Round 1 world + valid JSON -> Round 2 atlas)
    const f2 = await multiRetryArchiveFixture();
    const run2Gen = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content: 'not valid json\n<RESEARCH_BRIEF_READY>',
      })
      .mockResolvedValueOnce({
        finishReason: 'tool_calls',
        content: '',
        toolCalls: [
          { id: 'w2', name: 'inspect_world', arguments: '{"mode":"refs","subjectId":"hero"}' },
        ],
      })
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content: JSON.stringify(f2.brief) + '\n<RESEARCH_BRIEF_READY>',
      })
      .mockResolvedValueOnce({
        finishReason: 'tool_calls',
        content: '',
        toolCalls: [
          { id: 'a2', name: 'inspect_atlas', arguments: '{"mode":"read","collection":"nodes"}' },
        ],
      })
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content: JSON.stringify(f2.brief) + '\n<RESEARCH_BRIEF_READY>',
      })
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content: JSON.stringify(f2.draft) + '\n<DRAFT_READY>',
      })
      .mockResolvedValueOnce({
        finishReason: 'stop',
        content:
          JSON.stringify({ synopsis: 's', present: [], mentioned: [] }) +
          '\n<CAST_DECLARATION_READY>',
      });
    await f2.run(run2Gen, ['world', 'atlas']);
    const storedB = f2.stored()!;
    const manifestB = f2.manifests.get(f2.hash(storedB.source!.manifest!))!;
    expect(manifestB.modelInputs.map((r) => r.attempt)).toEqual([
      { purpose: 'research', kind: 'initial', parseAttempt: 1 },
      {
        purpose: 'research',
        kind: 'initial',
        parseAttempt: 2,
        retryRound: 1,
        missingSpecs: ['world', 'atlas'],
      },
      {
        purpose: 'research',
        kind: 'initial',
        parseAttempt: 2,
        retryRound: 2,
        missingSpecs: ['atlas'],
      },
    ]);
    f2.setStored({ ...storedB, verified: false, verifyDegraded: true });
    const reuseB = await f2.run(
      vi
        .fn<GenerateFn>()
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: JSON.stringify(f2.draft) + '\n<DRAFT_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content:
            JSON.stringify({ synopsis: 's', present: [], mentioned: [] }) +
            '\n<CAST_DECLARATION_READY>',
        }),
      ['world', 'atlas'],
    );
    expect(reuseB.artifacts.research_brief).toMatchObject({ reused: true });
    expect(reuseB.artifacts.research_archive_qualification).toBeUndefined();
    expect(reuseB.generate).toHaveBeenCalledTimes(2);

    // Scenario C: 2-round pure JSON parse retry (requiredToolCheckSpecs: [], round 0 & round 1 invalid JSON, round 2 valid)
    const f3 = await multiRetryArchiveFixture();
    await f3.run(
      vi
        .fn<GenerateFn>()
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: 'bad json 1\n<RESEARCH_BRIEF_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: 'bad json 2\n<RESEARCH_BRIEF_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: JSON.stringify(f3.brief) + '\n<RESEARCH_BRIEF_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: JSON.stringify(f3.draft) + '\n<DRAFT_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content:
            JSON.stringify({ synopsis: 's', present: [], mentioned: [] }) +
            '\n<CAST_DECLARATION_READY>',
        }),
      [],
    );
    const storedC = f3.stored()!;
    const manifestC = f3.manifests.get(f3.hash(storedC.source!.manifest!))!;
    expect(manifestC.modelInputs.map((r) => r.attempt)).toEqual([
      { purpose: 'research', kind: 'initial', parseAttempt: 1 },
      { purpose: 'research', kind: 'initial', parseAttempt: 2, retryRound: 1 },
      { purpose: 'research', kind: 'initial', parseAttempt: 2, retryRound: 2 },
    ]);
    f3.setStored({ ...storedC, verified: false, verifyDegraded: true });
    const reuseC = await f3.run(
      vi
        .fn<GenerateFn>()
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: JSON.stringify(f3.draft) + '\n<DRAFT_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content:
            JSON.stringify({ synopsis: 's', present: [], mentioned: [] }) +
            '\n<CAST_DECLARATION_READY>',
        }),
      [],
    );
    expect(reuseC.artifacts.research_brief).toMatchObject({ reused: true });
    expect(reuseC.artifacts.research_archive_qualification).toBeUndefined();

    // Scenario D: pure JSON parse retry (missingSpecs omitted) STILL rejects when previous answer was valid JSON
    manifestB.modelInputs = [
      manifestB.modelInputs[0]!,
      {
        ...manifestB.modelInputs[1]!,
        attempt: { purpose: 'research', kind: 'initial', parseAttempt: 2, retryRound: 1 },
      },
    ];
    manifestB.modelInputs[0] = {
      ...manifestB.modelInputs[0]!,
      answerText: JSON.stringify(f2.brief) + '\n<RESEARCH_BRIEF_READY>',
    };
    f2.manifests.set(f2.hash(storedB.source!.manifest!), manifestB);
    const fallbackGen = () =>
      vi
        .fn<GenerateFn>()
        .mockResolvedValueOnce({
          finishReason: 'tool_calls',
          content: '',
          toolCalls: [
            { id: 'w3', name: 'find_world_refs', arguments: '{"subjectId":"hero"}' },
            { id: 'a3', name: 'atlas_read', arguments: '{"collection":"nodes"}' },
          ],
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: JSON.stringify(f2.brief) + '\n<RESEARCH_BRIEF_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content: JSON.stringify(f2.draft) + '\n<DRAFT_READY>',
        })
        .mockResolvedValueOnce({
          finishReason: 'stop',
          content:
            JSON.stringify({ synopsis: 's', present: [], mentioned: [] }) +
            '\n<CAST_DECLARATION_READY>',
        });
    const rejectedValid = await f2.run(fallbackGen(), ['world', 'atlas']);
    expect(rejectedValid.artifacts.research_archive_qualification).toMatchObject({
      status: 'unverified',
      reason: 'research-archive-retry-answer-was-valid',
    });

    // Scenario E: missingSpecs outside current requiredSpecs refuses reuse rather than forging prompt acceptance
    f2.setStored({ ...storedB, verified: false, verifyDegraded: true });
    manifestB.modelInputs = [
      manifestB.modelInputs[0]!,
      {
        ...manifestB.modelInputs[1]!,
        attempt: {
          purpose: 'research',
          kind: 'initial',
          parseAttempt: 2,
          retryRound: 1,
          missingSpecs: ['promise'],
        },
      },
    ];
    f2.manifests.set(f2.hash(storedB.source!.manifest!), manifestB);
    const rejectedScope = await f2.run(fallbackGen(), ['world', 'atlas']);
    expect(rejectedScope.artifacts.research_archive_qualification).toMatchObject({
      status: 'unverified',
      reason: 'research-archive-retry-answer-unavailable',
    });
  });
});

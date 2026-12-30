import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildNativeReadContext,
  type ChapterAcceptArtifact,
  type PiNativeChapterCheckpointClaim,
  type PiNativeChapterCheckpointRef,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { enhancedHash } from '../src/runtime/enhancedGeneration/value';
import { createChapterCheckpointPersistence } from '../src/runtime/workflow/chapterCheckpointPersistence';
import { createChapterEnhancedConsumerFactory } from '../src/runtime/workflow/chapterEnhancedConsumer';
import { registerChapterAndSyncGoalRestorers } from '../src/runtime/workflow/enhancedGoalRestorersChapterSync';
import { NATIVE_CHAPTER_OPERATION } from '../src/nodes/native-chapter-operation';
import { createSession } from '../src/agent/session';

function makeSnapshot(): RunSnapshot {
  return {
    runId: 'run-final-1',
    status: 'running',
    currentNodeId: 'route-agent',
    projectPath: '/tmp/proj-final',
    completedNodes: [
      'brief-compiler-node',
      'draft-writer-agent',
      'multi-review-agent',
      'route-agent',
    ],
    pendingNodes: ['world-extractor-physical'],
    artifacts: {
      chapter_brief_input: { episodeId: 'ep-10' },
      route_decision: { decision: 'accept_as_truth', reason: '通过' },
      native_chain_execution: { nodes: { 'route-agent': { completed: true } }, loops: {} },
      'draft.initial': { title: '渡口起火', text: '普通初稿正文', wordCount: 4478 },
      'review.latest': { verdict: 'pass', summary: '完整', dimensions: [], reasons: [] },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

const ACCEPTED: ChapterAcceptArtifact = {
  chapterId: 'ch_010',
  runId: 'run-final-1',
  candidate: { title: '渡口起火', content: '普通初稿正文', wordCount: 4478 },
};

describe('chapter chain final review recovery and landing claim guard', () => {
  it('resumes a paused final-review-candidate enhanced goal via publish() + continueAfterCompleted() without active-run-conflict and finalizes clean final review state', async () => {
    const projectPath = '/tmp/proj-final-resume';
    const session = createSession({ projectPath });
    const sessionId = session.id;
    const operationRef = {
      projectPath,
      sessionId,
      originalRequestId: 'req-final-resume',
    };
    const goalInput = {
      ref: {
        operation: operationRef,
        goalKey: `chapter:${JSON.stringify({ sessionId, runId: 'run-final-1' })}`,
      },
      family: 'write' as const,
      role: 'writer-draft' as const,
      fields: [
        { name: 'title', type: 'string' as const },
        { name: 'content', type: 'string' as const },
      ],
      materials: [],
    };
    const preservedAudit = {
      verdict: 'pass',
      summary: '终稿审计保留',
      dimensions: [{ name: 'coherence', score: 9 }],
      reasons: [],
    };
    const descriptor = {
      version: 1 as const,
      input: goalInput,
      chapterId: 'ch_010',
      runId: 'run-final-1',
      author: { sessionId, originalRequestId: 'req-final-resume' },
      requirement: 'ep-10',
      nowISO: '2026-12-30T00:00:00.000Z',
      deliveryMode: 'final-review-candidate' as const,
      preservedFinalAudit: preservedAudit,
    };

    const builtReadContext = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
      projectPath,
      sessionId,
      workId: 'work-final',
      originalRequestId: 'req-final-resume',
      targetEpisodeId: 'ep-10',
      episodeOutlines: [{ id: 'ep-10', index: 0 }],
      novelChapters: [],
      characterCardIds: [],
      storyTimeEndByEpisode: [],
      provenance: { source: 'native-question', questionEntryId: 'q', answerEntryId: 'a' },
      hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
    });
    if (!builtReadContext.ok) throw new Error('read-context-fixture-failed');
    const readContext = builtReadContext.context;
    const initialPaused = makeSnapshot();
    initialPaused.status = 'paused';
    initialPaused.projectPath = projectPath;
    initialPaused.artifacts.read_context = { context: readContext };
    initialPaused.artifacts['review.latest'] = structuredClone(preservedAudit);
    initialPaused.artifacts.chapter_accept = structuredClone(ACCEPTED);
    initialPaused.artifacts.native_enhanced_chapter = structuredClone(descriptor);
    initialPaused.artifacts.native_enhanced_chapter_normal_inputs = {};
    initialPaused.artifacts[NATIVE_CHAPTER_OPERATION] = {
      source: 'chapter-chain',
      invocationKey: `chapter:${sessionId}`,
      attempt: 1,
      operation: operationRef,
      local: true,
    };

    // Strict durable checkpoint state machine mirroring nativeChapterCheckpoint.ts rules.
    let dbRevision = 1;
    let dbStatus: 'paused' | 'consumed' = 'paused';
    let dbClaim: PiNativeChapterCheckpointClaim | undefined;
    let dbSnapshot: RunSnapshot = structuredClone(initialPaused);
    let consumeCalls = 0;
    let persistCalls = 0;
    const makeRef = (): PiNativeChapterCheckpointRef => ({
      projectPath,
      parentSessionId: sessionId,
      runId: dbSnapshot.runId,
      revision: dbRevision,
      snapshotHash: `hash-${dbRevision}`,
    });

    const nativeDialogue = {
      readNativeChapterCheckpoint: vi.fn(async () => ({
        ref: makeRef(),
        operation: operationRef,
        snapshot: structuredClone(dbSnapshot),
      })),
      consumeNativeChapterCheckpoint: vi.fn(async ({ checkpoint }) => {
        if (dbStatus !== 'paused' || checkpoint.revision !== dbRevision) {
          throw new Error('native-chapter-checkpoint-revision-conflict');
        }
        consumeCalls++;
        dbStatus = 'consumed';
        dbClaim = Object.freeze({
          kind: 'native-chapter-checkpoint-claim' as const,
          abort: new AbortController().signal,
        });
        return dbClaim;
      }),
      persistNativeChapterCheckpoint: vi.fn(async ({ snapshot, claim }) => {
        if (dbStatus === 'paused') {
          throw new Error('native-chapter-checkpoint-active-run-conflict');
        }
        if (dbStatus !== 'consumed' || !claim || claim !== dbClaim) {
          throw new Error('native-chapter-checkpoint-consumed');
        }
        persistCalls++;
        dbRevision++;
        dbStatus = 'paused';
        dbClaim = undefined;
        dbSnapshot = structuredClone(snapshot);
        return makeRef();
      }),
      createNativeChapterSourceValidator: vi.fn(async () => ({
        validateSource: vi.fn(async () => undefined),
        bindOperation: vi.fn(async () => undefined),
      })),
      readNativeReadContext: vi.fn(async () => ({
        status: 'qualified' as const,
        context: readContext,
      })),
      readNativeOperation: vi.fn(async () => ({
        operation: operationRef,
        status: 'done',
      })),
    };

    let inMemorySnapshot: RunSnapshot | undefined;
    const chapterOperations = new Map();
    const chapterCheckpointRefs = new Map();
    const chapterCheckpointClaims = new Map<string, PiNativeChapterCheckpointClaim>();
    const landChapterCandidate = vi.fn();

    const ctx = {
      runState: {
        getChainSnapshot: () => inMemorySnapshot,
        setChainSnapshot: (_sid: string, snap: RunSnapshot) => {
          inMemorySnapshot = snap;
        },
      },
      nativeDialogue,
      chapterOperations,
      chapterOperationControls: new Map(),
      chapterCheckpointRefs,
      chapterCheckpointClaims,
      projectToolSpecForNative: (x: unknown) => x,
      runtime: {
        prepareChapterOperation: vi.fn(async () => {
          chapterOperations.set(sessionId, {
            checkpointOperation: async () => operationRef,
            bindCheckpointAbort: () => {},
            assertNoNativeFailure: () => {},
          });
        }),
        refreshWorkbenchAuthority: vi.fn(async () => undefined),
        landChapterCandidate,
        qualifyChapterLanding: vi.fn(async () => true),
        runChapterChain: vi.fn(),
      },
    } as never;

    const persistence = createChapterCheckpointPersistence(ctx);
    const chapterEnhancedConsumer = createChapterEnhancedConsumerFactory(
      ctx,
      {
        prepareNativeSolverTools: vi.fn(),
        createNativeDialogueToolBridge: vi.fn(),
      } as never,
      persistence,
    );
    const restorers: Array<{
      family: string;
      restore: (
        input: unknown,
        signal: AbortSignal,
      ) => Promise<{
        consumer: {
          publish: (arg: {
            data: Record<string, string>;
            candidateSha256: string;
          }) => Promise<unknown>;
          validatePublished: (arg: {
            data: Record<string, string>;
            receipt: unknown;
          }) => Promise<boolean>;
          continueAfterCompleted?: () => Promise<void>;
        };
      }>;
    }> = [];
    registerChapterAndSyncGoalRestorers(
      ctx,
      { requireNativeDialogue: vi.fn(async () => nativeDialogue) } as never,
      persistence,
      {
        chapterRevisionInputs: vi.fn(async (orig) => orig),
        chapterEnhancedConsumer,
      },
      (r) => restorers.push(r as never),
    );

    const writeRestorer = restorers.find((r) => r.family === 'write')!;
    const { consumer } = await writeRestorer.restore(goalInput, new AbortController().signal);

    // 1. publish() on paused restored snapshot MUST claim first (no active-run-conflict) and release stale claim.
    const enhancedData = { title: '渡口起火·增强版', content: 'R18 增强后完整正文内容。' };
    const sha = enhancedHash(enhancedData);
    const receipt = await consumer.publish({ data: enhancedData, candidateSha256: sha });
    expect(await consumer.validatePublished({ data: enhancedData, receipt })).toBe(true);
    expect(consumeCalls).toBe(1);
    expect(persistCalls).toBe(1);
    expect(chapterCheckpointClaims.has(sessionId)).toBe(false);
    expect(landChapterCandidate).not.toHaveBeenCalled();

    // 2. continueAfterCompleted() acquires a fresh claim, restores review.latest, deletes chapter_accept & discussion marker, and persists clean paused final review.
    await consumer.continueAfterCompleted!();
    expect(consumeCalls).toBe(2);
    expect(persistCalls).toBe(2);
    expect(chapterCheckpointClaims.has(sessionId)).toBe(false);
    expect(dbSnapshot.status).toBe('paused');
    expect(dbSnapshot.currentNodeId).toBe('route-agent');
    expect(dbSnapshot.artifacts['draft.initial']).toMatchObject({
      title: '渡口起火·增强版',
      text: 'R18 增强后完整正文内容。',
    });
    expect(dbSnapshot.artifacts['review.latest']).toEqual(preservedAudit);
    expect(dbSnapshot.artifacts['lint_report']).toBeDefined();
    expect(Object.hasOwn(dbSnapshot.artifacts, 'chapter_accept')).toBe(false);
    expect(Object.hasOwn(dbSnapshot.artifacts, 'native_enhanced_discussion_candidate')).toBe(false);
    expect(landChapterCandidate).not.toHaveBeenCalled();

    // 3. Re-calling continueAfterCompleted() is strictly idempotent (zero extra claim/persist).
    await consumer.continueAfterCompleted!();
    expect(consumeCalls).toBe(2);
    expect(persistCalls).toBe(2);
  });

  it('does not claim a paused execution checkpoint when landChapterCandidate throws before CAS confirmation', async () => {
    const projectPath = '/tmp/proj-exec-land-fail';
    const session = createSession({ projectPath });
    const sessionId = session.id;
    const operationRef = { projectPath, sessionId, originalRequestId: 'req-exec-land-fail' };
    const snap = makeSnapshot();
    snap.status = 'paused';
    snap.projectPath = projectPath;
    snap.artifacts.chapter_accept = structuredClone(ACCEPTED);

    const claimChapterSnapshot = vi.fn(async () => undefined);
    const landChapterCandidate = vi.fn(async () => {
      throw new Error('simulated-disk-landing-failure');
    });
    const ctx = {
      runState: {
        getChainSnapshot: () => snap,
        setChainSnapshot: vi.fn(),
      },
      nativeDialogue: {},
      chapterOperations: new Map(),
      chapterOperationControls: new Map(),
      chapterCheckpointRefs: new Map(),
      chapterCheckpointClaims: new Map(),
      projectToolSpecForNative: (x: unknown) => x,
      runtime: {
        refreshWorkbenchAuthority: vi.fn(async () => undefined),
        landChapterCandidate,
        qualifyChapterLanding: vi.fn(async () => true),
        runChapterChain: vi.fn(),
      },
    } as never;

    const factory = createChapterEnhancedConsumerFactory(
      ctx,
      {
        prepareNativeSolverTools: vi.fn(),
        createNativeDialogueToolBridge: vi.fn(),
      } as never,
      {
        persistChainSnapshot: vi.fn(),
        persistDurableChainCheckpoint: vi.fn(async () => undefined),
        loadChapterSnapshot: vi.fn(async () => snap),
        claimChapterSnapshot,
      },
    );
    const consumer = factory(
      snap,
      sessionId,
      {
        version: 1,
        input: {
          ref: {
            operation: operationRef,
            goalKey: `chapter:${JSON.stringify({ sessionId, runId: snap.runId })}`,
          },
          family: 'write',
          role: 'writer-draft',
          fields: [
            { name: 'title', type: 'string' },
            { name: 'content', type: 'string' },
          ],
          materials: [],
        },
        chapterId: 'ch_010',
        runId: snap.runId,
        author: { sessionId, originalRequestId: 'req-exec-land-fail' },
        requirement: 'ep-10',
        nowISO: '2026-12-30T00:00:00.000Z',
        deliveryMode: 'execution',
      },
      new AbortController().signal,
      async () => undefined,
    );

    const data = { title: '渡口起火', content: '正文' };
    await expect(consumer.publish({ data, candidateSha256: enhancedHash(data) })).rejects.toThrow(
      'simulated-disk-landing-failure',
    );
    expect(landChapterCandidate).toHaveBeenCalledTimes(1);
    expect(claimChapterSnapshot).not.toHaveBeenCalled();
  });
});

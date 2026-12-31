import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeDialoguePorts, PiNativeOperationRef } from '@closure/shared-contracts';
import {
  createNativeChapterOperation,
  NATIVE_CHAPTER_OPERATION,
  NATIVE_CHAPTER_SOURCE_BASIS,
  type NativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { runErrorEnhancedChapterFallback } from '../src/runtime/workflow/chapterChainEnhancedFallback';
import { isChapterSafetyRefusalCause } from '../src/runtime/workflow/chapterEnhancedHelpers';
import type { RunSnapshot } from '../src/contracts/run';
import type { ChapterEnhancedAndRestorers } from '../src/runtime/workflow/chapterEnhancedAndRestorers';
import type { WorkflowRuntimeContext } from '../src/runtime/workflow/types/runtimeOptionsAndLeaderTypes';

const projectPath = 'fixture-project';
const parentSessionId = 'parent-session';
const parentRef = { sessionId: parentSessionId, originalRequestId: 'parent-req-1' };
const localRef: PiNativeOperationRef = {
  projectPath,
  sessionId: 'director-child-1',
  originalRequestId: 'director-req-1',
};
const chainNodeIds = ['brief-compiler-node', 'draft-writer-agent', 'route-agent', 'world-merge'];
const readNativeOperation = vi.fn();
const bindOperation = vi.fn();
const validateSource = vi.fn();
const createNativeChapterSourceValidator = vi.fn();
const ports = {
  readNativeOperation,
  createNativeChapterSourceValidator,
} as unknown as NativeDialoguePorts;
const basis = () => ({
  version: 1 as const,
  project: { meta: { theme: 'fixture' } },
  style: { state: 'absent' as const },
  world: { state: 'absent' as const },
  priorChapters: [],
});
const baseArtifacts = (): Record<string, unknown> => ({
  chapter_brief_input: { episodeId: 'ep-1' },
  episode_outlines: [{ id: 'ep-1', goal: 'open' }],
  scene_graph: { nodes: [] },
  [NATIVE_CHAPTER_SOURCE_BASIS]: basis(),
});
const makeOp = (artifacts: Record<string, unknown>, resuming = false) =>
  createNativeChapterOperation({
    ports,
    projectPath,
    parentSessionId,
    artifacts,
    ...(resuming ? {} : { control: { original: parentRef, basis: basis() } }),
    resuming,
  });
const makeErrorSnapshot = (errors: string[]): RunSnapshot => ({
  runId: 'run-1',
  status: 'error',
  currentNodeId: 'director-agent',
  completedNodes: ['brief-compiler-node'],
  artifacts: { native_enhanced_chapter_target: { chapterId: 'ch-1', title: 'Chapter One' } },
  errors,
  startedAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const makeFallbackArgs = (overrides: {
  snapshot: RunSnapshot;
  operation: NativeChapterOperation;
  nativeDialogue: Record<string, unknown>;
  chapterEnhanced: Partial<ChapterEnhancedAndRestorers>;
  executeChapterSegment?: ReturnType<typeof vi.fn>;
}) => ({
  ctx: { nativeDialogue: overrides.nativeDialogue } as unknown as WorkflowRuntimeContext,
  chapterEnhanced: {
    isChapterSafetyRefusalCause,
    ...overrides.chapterEnhanced,
  } as unknown as ChapterEnhancedAndRestorers,
  parentSessionId,
  projectPath,
  snapshot: overrides.snapshot,
  author: parentRef,
  signal: new AbortController().signal,
  requirement: 'write chapter 1',
  nowISO: '2026-01-01T00:00:00.000Z',
  originalCandidateArtifacts: {},
  chainNodeIds,
  routeRole: 'route-agent',
  operation: overrides.operation,
  executeChapterSegment: overrides.executeChapterSegment ?? vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  readNativeOperation.mockResolvedValue(undefined);
  bindOperation.mockResolvedValue(undefined);
  validateSource.mockResolvedValue(undefined);
  createNativeChapterSourceValidator.mockResolvedValue({
    sourceRevisions: { native_chapter_source_basis: 'rev-1' },
    bindOperation,
    validateSource,
  });
});

describe('native chapter operation pre-binding checkpoint & error fallback propagation', () => {
  it('treats staged non-local parent ref from prepareChapterOperation as beforeFirstNativeCall, while keeping resuming fail-closed', async () => {
    const sharedArtifacts = baseArtifacts();
    // prepareChapterOperation stages { local: false, operation: parentRef } into artifacts.
    makeOp(sharedArtifacts, false);
    expect(sharedArtifacts[NATIVE_CHAPTER_OPERATION]).toMatchObject({
      local: false,
      operation: { projectPath, ...parentRef },
    });

    // runChapterChain creates the active operation reusing those artifacts before any native call.
    const active = makeOp(sharedArtifacts, false);
    expect(await active.checkpointOperation(false)).toBeUndefined();
    expect(await active.checkpointOperation(true)).toBeUndefined();

    // Resuming with a non-local saved operation stays strictly fail-closed.
    const cold = makeOp(structuredClone(sharedArtifacts), true);
    await expect(cold.checkpointOperation(false)).rejects.toThrow(
      'checkpoint-original-unavailable',
    );
    await expect(cold.checkpointOperation(true)).rejects.toThrow('checkpoint-original-unavailable');

    // After director enters a native call without local binding: terminal returns undefined, non-terminal fails closed.
    const directorOp = await active.dispatchedChild('director', 'director-dispatch-1');
    expect(await active.checkpointOperation(true)).toBeUndefined();
    await expect(active.checkpointOperation(false)).rejects.toThrow(
      'checkpoint-original-unavailable',
    );

    // Once local binding completes, checkpointOperation returns the bound local ref.
    await directorOp.onOperationBound!(localRef);
    expect(await active.checkpointOperation(false)).toEqual(localRef);
    expect(await active.checkpointOperation(true)).toEqual(localRef);
  });

  it('rethrows pre-binding native failure verbatim in runErrorEnhancedChapterFallback without stamping empty chapter_accept', async () => {
    const operation = makeOp(baseArtifacts(), false);
    await operation.dispatchedChild('director', 'director-dispatch-2');
    const primaryError = new Error('native-admission-witness-mismatch: source sha256 drift');
    operation.recordNativeFailure(primaryError);

    const readNativeWorkbench = vi.fn(async () => ({ state: 'execution' }));
    const prepareChapterEnhanced = vi.fn(async () => {
      await operation.checkpointOperation();
      return undefined;
    });
    const snapshot = makeErrorSnapshot([primaryError.message]);

    await expect(
      runErrorEnhancedChapterFallback(
        makeFallbackArgs({
          snapshot,
          operation,
          nativeDialogue: { readNativeWorkbench },
          chapterEnhanced: { prepareChapterEnhanced },
        }),
      ),
    ).rejects.toThrow('native-admission-witness-mismatch: source sha256 drift');

    expect(prepareChapterEnhanced).not.toHaveBeenCalled();
    expect(readNativeWorkbench).not.toHaveBeenCalled();
    expect(snapshot.artifacts.chapter_accept).toBeUndefined();
  });

  it('preserves enhanced fallback for primary safety refusal and genuine post-draft errors without native failure', async () => {
    const operation = makeOp(baseArtifacts(), false);
    const directorOp = await operation.dispatchedChild('director', 'director-dispatch-3');
    await directorOp.onOperationBound!(localRef);

    // Non-native error when enhanced generation is disabled: returns snapshot without stamping empty chapter_accept.
    const disabledSnap = makeErrorSnapshot(['route rejected after max loops']);
    const disabledResult = await runErrorEnhancedChapterFallback(
      makeFallbackArgs({
        snapshot: disabledSnap,
        operation,
        nativeDialogue: { readNativeWorkbench: vi.fn(async () => ({ state: 'execution' })) },
        chapterEnhanced: { prepareChapterEnhanced: vi.fn(async () => undefined) },
      }),
    );
    expect(disabledResult).toBe(disabledSnap);
    expect(disabledSnap.artifacts.chapter_accept).toBeUndefined();

    // Primary safety refusal & genuine post-draft error both prepare enhanced goal, publish recovery, and resume E-segment.
    for (const mode of ['safety-refusal', 'post-draft-error'] as const) {
      if (mode === 'safety-refusal') {
        operation.recordNativeFailure(new Error('PROHIBITED_CONTENT: blocked by safety'));
      }
      const snap = makeErrorSnapshot(
        mode === 'safety-refusal' ? ['PROHIBITED_CONTENT: blocked by safety'] : ['review failed'],
      );
      const seenNormal: unknown[] = [];
      const applyPublishedChapter = vi.fn(() => true);
      const runDeterministicPostEnhancedLint = vi.fn(async () => {});
      const completedSnap: RunSnapshot = { ...snap, status: 'completed' };
      const executeChapterSegment = vi.fn(async () => completedSnap);
      const runNativeEnhancedGoal = vi.fn(async (_input, consumer) => {
        seenNormal.push(await consumer.normal({ strategy: 'normal' }));
        return {
          view: { completed: true },
          data: { title: 'Chapter One', content: `Recovered (${mode}).` },
        };
      });

      const recovered = await runErrorEnhancedChapterFallback(
        makeFallbackArgs({
          snapshot: snap,
          operation,
          nativeDialogue: {
            readNativeWorkbench: vi.fn(async () => ({ state: 'execution' })),
            runNativeEnhancedGoal,
          },
          chapterEnhanced: {
            prepareChapterEnhanced: vi.fn(async () => ({
              version: 1,
              input: { ref: { operation: localRef, goalKey: 'g1' }, materials: [] },
              chapterId: 'ch-1',
            })) as unknown as ChapterEnhancedAndRestorers['prepareChapterEnhanced'],
            chapterSegmentCandidate: vi.fn(),
            applyPublishedChapter,
            runDeterministicPostEnhancedLint,
            chapterRevisionInputs: vi.fn(),
            chapterEnhancedConsumer: vi.fn((_s, _sid, _d, _sig, onNormal) => ({
              normal: onNormal,
            })) as unknown as ChapterEnhancedAndRestorers['chapterEnhancedConsumer'],
          },
          executeChapterSegment,
        }),
      );

      expect(operation.peekNativeFailure()).toBeUndefined();
      expect(seenNormal).toEqual([
        mode === 'safety-refusal' ? { kind: 'failed', safetyRefusal: true } : undefined,
      ]);
      expect(applyPublishedChapter).toHaveBeenCalledOnce();
      expect(runDeterministicPostEnhancedLint).toHaveBeenCalledOnce();
      expect(executeChapterSegment).toHaveBeenCalledWith(
        snap.artifacts,
        ['brief-compiler-node', 'draft-writer-agent', 'route-agent'],
        false,
        'run-1',
      );
      expect(recovered).toBe(completedSnap);
    }
  });
});

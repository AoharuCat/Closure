import { getSession, loadSession } from '../../agent/session';
import { registry } from '../../tool/registry';
import {
  type NativeChapterOperation,
  type NativeChapterWriterToolBridge,
} from '../../nodes/native-chapter-operation';
import {
  createNativeChapterEnhancedConsumer,
  nativeChapterEnhancedData,
  type NativeEnhancedChapterDescriptor,
} from '../../nodes/native-chapter-enhanced';
import { enhancedHash } from '../enhancedGeneration/value';
import type {
  ChapterAcceptArtifact,
  Json,
  PiNativeToolSpec,
  planAutoCreateChapter,
} from '@closure/shared-contracts';
import type { ToolResult } from '../../types';
import { CHAPTER_CHAIN_NODE_IDS } from '../../nodes/chapter-chain';
import { recountDraftWordCount } from '../../nodes/chapter-nodes';
import { type RunSnapshot } from '../../contracts/run';
import { type ToolDefinition } from '../../types';
import {
  applyPublishedChapter,
  finalizeFinalReviewCandidateSnapshot,
  runDeterministicPostEnhancedLint,
} from './chapterEnhancedHelpers';
import type { ChapterCheckpointPersistence } from './chapterCheckpointPersistence';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterEnhancedConsumerFactory(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<NativeDialogueBridge, 'prepareNativeSolverTools' | 'createNativeDialogueToolBridge'>,
  persistence: Pick<
    ChapterCheckpointPersistence,
    | 'persistChainSnapshot'
    | 'persistDurableChainCheckpoint'
    | 'loadChapterSnapshot'
    | 'claimChapterSnapshot'
  >,
) {
  const {
    runState,
    nativeDialogue,
    chapterOperations,
    chapterOperationControls,
    projectToolSpecForNative,
    runtime,
  } = ctx;
  const { prepareNativeSolverTools, createNativeDialogueToolBridge } = bridge;
  const {
    persistChainSnapshot,
    persistDurableChainCheckpoint,
    loadChapterSnapshot,
    claimChapterSnapshot,
  } = persistence;

  return function chapterEnhancedConsumer(
    snapshot: RunSnapshot,
    sessionId: string,
    descriptor: NativeEnhancedChapterDescriptor,
    signal: AbortSignal,
    normal: Parameters<typeof createNativeChapterEnhancedConsumer>[0]['normal'],
    initialOutcomeCandidate?: ChapterAcceptArtifact,
  ) {
    const ports = nativeDialogue!;
    const isDiscussionDelivery = descriptor.deliveryMode === 'discussion-candidate';
    const isFinalReviewDelivery = descriptor.deliveryMode === 'final-review-candidate';
    const isNonLandingDelivery = isDiscussionDelivery || isFinalReviewDelivery;
    const validateSource = async () => {
      signal.throwIfAborted();
      await chapterOperations.get(sessionId)?.checkpointOperation();
      signal.throwIfAborted();
    };
    const input = { ...descriptor.input, abort: signal, validateSource };
    const draftFallback = snapshot.artifacts['draft.initial'] as
      | { title?: string; text?: string }
      | undefined;
    const frozen: ChapterAcceptArtifact = (snapshot.artifacts.chapter_accept as
      | ChapterAcceptArtifact
      | undefined) ?? {
      chapterId: descriptor.chapterId,
      runId: descriptor.runId,
      candidate: { title: draftFallback?.title ?? '', content: draftFallback?.text ?? '' },
    };
    const ensurePausedClaimed = async () => {
      if (snapshot.status !== 'paused') return;
      await claimChapterSnapshot(sessionId, input.ref.operation.projectPath, descriptor.runId);
      const loaded = runState.getChainSnapshot(sessionId);
      if (loaded && loaded !== snapshot) Object.assign(snapshot, loaded);
    };
    const createPlan = snapshot.artifacts.chapter_creation_plan as
      | NonNullable<ReturnType<typeof planAutoCreateChapter>>
      | undefined;
    const episodeId = (snapshot.artifacts.chapter_brief_input as { episodeId?: string } | undefined)
      ?.episodeId;
    const publication = (candidateSha256: string, receipt?: Json) =>
      ports.readNativeEnhancedChapterPublication!({
        ref: input.ref,
        candidateSha256,
        ...(receipt === undefined ? {} : { receipt }),
      });
    const writerDefinitions = (specs: readonly PiNativeToolSpec[]): ToolDefinition[] =>
      specs.map((spec) => {
        const definition = registry.get(spec.id);
        if (!definition) throw new Error('native-enhanced-chapter-tool-unavailable');
        const captured = { ...definition, description: spec.description };
        if (JSON.stringify(projectToolSpecForNative(captured)) !== JSON.stringify(spec))
          throw new Error('native-enhanced-chapter-tool-manifest-mismatch');
        return captured;
      });
    const writerOwner = async (): Promise<NativeChapterOperation> => {
      signal.throwIfAborted();
      await runtime.refreshWorkbenchAuthority(sessionId);
      const owner = chapterOperations.get(sessionId);
      if (!owner) throw new Error('native-enhanced-chapter-operation-unavailable');
      return owner;
    };
    let restoring:
      | { owner: NativeChapterOperation; promise: Promise<NativeChapterWriterToolBridge> }
      | undefined;
    const writerBridge = async (): Promise<NativeChapterWriterToolBridge> => {
      const owner = await writerOwner();
      if (owner.writerKind !== 'child')
        throw new Error('native-enhanced-chapter-writer-kind-unavailable');
      if (!owner.writerToolScope)
        throw new Error('native-enhanced-chapter-writer-scope-unavailable');
      if (owner.writerToolBridge) return owner.writerToolBridge;
      if (restoring?.owner === owner) return restoring.promise;
      const pending = (async () => {
        const operation = owner.writerOperation;
        const scope = owner.writerToolScope;
        if (!operation || operation.projectPath !== input.ref.operation.projectPath)
          throw new Error('native-enhanced-chapter-writer-operation-unavailable');
        if (
          !ports.readNativeOperationRoleToolCandidates ||
          !ports.readNativeOperationRoleModel ||
          !ports.readNativeOperationAssistantText
        )
          throw new Error('native-enhanced-chapter-writer-restore-unavailable');
        const specs = await ports.readNativeOperationRoleToolCandidates({
          operation,
          role: 'writer-draft',
        });
        if (!scope) throw new Error('native-enhanced-chapter-writer-scope-unavailable');
        if (
          (scope.sessionId !== sessionId && scope.parentSessionId !== sessionId) ||
          scope.childConversationId !== operation.sessionId ||
          scope.requestId !== operation.originalRequestId ||
          scope.operation.ref.projectPath !== operation.projectPath ||
          scope.operation.role !== 'writer-draft' ||
          scope.operation.source !== 'chapter-chain'
        )
          throw new Error('native-enhanced-chapter-writer-scope-conflict');
        const session =
          getSession(scope.sessionId) ?? loadSession(scope.sessionId, operation.projectPath);
        if (!session || session.projectPath !== operation.projectPath)
          throw new Error('native-enhanced-chapter-session-unavailable');
        const modelRef = await ports.readNativeOperationRoleModel({
          operation,
          role: 'writer-draft',
        });
        const tools = writerDefinitions(specs);
        const bridge = await createNativeDialogueToolBridge(
          {
            sessionId: scope.sessionId,
            session,
            requestId: scope.requestId,
            lane: 'child',
            childConversationId: scope.childConversationId,
            ...(scope.parentSessionId ? { parentSessionId: scope.parentSessionId } : {}),
            operation: scope.operation,
            tools,
            toolCandidates: specs,
            modelRef,
            abort: signal,
            enableQuestionChannel: false,
            ...(owner.readContext ? { readContext: owner.readContext } : {}),
          },
          (sourceMessageId) =>
            ports.readNativeOperationAssistantText!({ operation, sourceMessageId }),
        );
        signal.throwIfAborted();
        owner.restoreWriterToolBridge(operation, bridge);
        return bridge;
      })();
      restoring = { owner, promise: pending };
      try {
        return await pending;
      } finally {
        if (restoring?.promise === pending) restoring = undefined;
      }
    };
    return createNativeChapterEnhancedConsumer({
      input,
      chapterId: descriptor.chapterId,
      publicationTarget: () => frozen,
      candidate: frozen,
      ...(initialOutcomeCandidate ? { initialOutcomeCandidate } : {}),
      ...(descriptor.selectionRevise ? { selectionRevise: descriptor.selectionRevise } : {}),
      ...(descriptor.materialAugmentations
        ? { materialAugmentations: descriptor.materialAugmentations }
        : {}),
      normal,
      operation: () => chapterOperations.get(sessionId)?.writerOperation,
      readMaterial: (source) =>
        ports.readNativeEnhancedChapterMaterial!({ ref: input.ref, source }),
      async executeTool(call) {
        const bridge = await writerBridge();
        signal.throwIfAborted();
        return bridge.executeTool(call);
      },
      async resolveTools() {
        const bridge = await writerBridge();
        signal.throwIfAborted();
        return bridge.resolveTools();
      },
      async prepareSolverTools(solverInput) {
        const owner = await writerOwner();
        if (owner.writerKind === 'oneShot') {
          const operation = owner.writerOperation;
          if (!operation || operation.projectPath !== solverInput.ref.operation.projectPath)
            throw new Error('native-enhanced-chapter-writer-operation-unavailable');
          if (owner.writerToolScope)
            throw new Error('native-enhanced-chapter-writer-scope-conflict');
          if (!ports.readNativeOperationRoleToolCandidates)
            throw new Error('native-enhanced-chapter-writer-restore-unavailable');
          const specs = await ports.readNativeOperationRoleToolCandidates({
            operation,
            role: 'writer-draft',
          });
          const session = getSession(sessionId) ?? loadSession(sessionId, operation.projectPath);
          if (!session || session.projectPath !== operation.projectPath)
            throw new Error('native-enhanced-chapter-session-unavailable');
          // A genuine oneShot has no normal child bridge. Its qualified role
          // cap still supplies the full solver definitions and live pipeline.
          return prepareNativeSolverTools(
            {
              session,
              candidateDefinitions: writerDefinitions(specs),
              // The oneShot is the native operation, not a workbench session.
              // Bootstrap from its actual chapter carrier; live reads use the admitted solver child.
              workbenchParentSessionId: session.id,
              ...(owner.readContext ? { readContext: owner.readContext } : {}),
            },
            solverInput,
          );
        }
        const bridge = await writerBridge();
        signal.throwIfAborted();
        if (!bridge.prepareSolverTools)
          throw new Error('native-enhanced-chapter-writer-tool-bridge-unavailable');
        return bridge.prepareSolverTools(solverInput);
      },
      async publish(candidate, candidateSha256) {
        signal.throwIfAborted();
        runState.setChainSnapshot(sessionId, snapshot);
        if (isNonLandingDelivery) {
          await ensurePausedClaimed();
          runState.setChainSnapshot(sessionId, snapshot);
          const bodyChanged = applyPublishedChapter(snapshot, candidate);
          if (bodyChanged || !snapshot.artifacts['lint_report']) {
            await runDeterministicPostEnhancedLint(snapshot, sessionId);
          }
          const reviewReceipt = {
            kind: 'workbench-chapter-discussion-candidate' as const,
            version: 1 as const,
            deliveryMode: isFinalReviewDelivery
              ? ('final-review-candidate' as const)
              : ('discussion-candidate' as const),
            pendingAuthorReview: true,
            chapterId: candidate.chapterId,
            runId: candidate.runId,
            candidateSha256,
            ref: input.ref,
            candidate: {
              title: candidate.candidate.title,
              content: candidate.candidate.content,
              wordCount:
                candidate.candidate.wordCount ?? recountDraftWordCount(candidate.candidate.content),
            },
            recordedAt: new Date().toISOString(),
          };
          snapshot.artifacts.native_enhanced_discussion_candidate = reviewReceipt;
          persistChainSnapshot(sessionId, 'final', snapshot);
          await persistDurableChainCheckpoint(sessionId, 'final', snapshot);
          return JSON.parse(JSON.stringify(reviewReceipt));
        }
        // Host has already qualified this exact Data. Native identity/plan stay frozen.
        const result = await runtime.landChapterCandidate(
          sessionId,
          candidate,
          descriptor.author,
          signal,
          createPlan,
          episodeId,
          { ref: input.ref, candidateSha256 },
        );
        if (
          result.metadata?.type !== 'workbench-chapter-landed' ||
          result.metadata.applied !== true
        )
          throw new Error('native-enhanced-chapter-cas-unconfirmed');
        await ensurePausedClaimed();
        runState.setChainSnapshot(sessionId, snapshot);
        const bodyChanged = applyPublishedChapter(snapshot, candidate);
        if (bodyChanged || !snapshot.artifacts['lint_report']) {
          await runDeterministicPostEnhancedLint(snapshot, sessionId);
        }
        snapshot.artifacts.native_manual_pre_extraction_landing = { candidate, result };
        persistChainSnapshot(sessionId, 'final', snapshot);
        await persistDurableChainCheckpoint(sessionId, 'final', snapshot);
        return JSON.parse(JSON.stringify(result));
      },
      async validatePublished(candidate, receipt) {
        const expectedSha = enhancedHash(
          nativeChapterEnhancedData(candidate, descriptor.selectionRevise),
        );
        if (isNonLandingDelivery) {
          const rec = receipt as
            | { kind?: unknown; chapterId?: unknown; runId?: unknown; candidateSha256?: unknown }
            | undefined;
          const saved = snapshot.artifacts.native_enhanced_discussion_candidate as
            | { candidateSha256?: unknown }
            | undefined;
          return (
            rec?.kind === 'workbench-chapter-discussion-candidate' &&
            rec.chapterId === candidate.chapterId &&
            rec.runId === candidate.runId &&
            rec.candidateSha256 === expectedSha &&
            saved?.candidateSha256 === expectedSha
          );
        }
        const checked = await publication(expectedSha, receipt);
        return checked.status === 'confirmed';
      },
      async preparePublishedRevision(candidate, candidateSha256, receipt) {
        signal.throwIfAborted();
        if (candidate.chapterId !== descriptor.chapterId || candidate.runId !== descriptor.runId)
          return false;
        if (isNonLandingDelivery) {
          const rec = receipt as { kind?: unknown; candidateSha256?: unknown } | undefined;
          if (
            rec?.kind !== 'workbench-chapter-discussion-candidate' ||
            rec.candidateSha256 !== candidateSha256
          )
            return false;
          await validateSource();
          return true;
        }
        if ((await publication(candidateSha256, receipt)).status !== 'confirmed') return false;
        await validateSource();
        return runtime.qualifyChapterLanding(
          sessionId,
          descriptor.author,
          descriptor.chapterId,
          !!createPlan,
        );
      },
      async reconcilePublication(candidate, candidateSha256) {
        if (isNonLandingDelivery) {
          const saved = snapshot.artifacts.native_enhanced_discussion_candidate as
            | { kind?: unknown; candidateSha256?: unknown }
            | undefined;
          if (
            saved?.kind === 'workbench-chapter-discussion-candidate' &&
            saved.candidateSha256 === candidateSha256
          ) {
            return { status: 'confirmed' as const, receipt: JSON.parse(JSON.stringify(saved)) };
          }
          return { status: 'unknown' as const };
        }
        const checked = await publication(candidateSha256);
        if (checked.status === 'confirmed') {
          await ensurePausedClaimed();
          const bodyChanged = applyPublishedChapter(snapshot, candidate);
          if (bodyChanged || !snapshot.artifacts['lint_report']) {
            await runDeterministicPostEnhancedLint(snapshot, sessionId);
          }
          snapshot.artifacts.native_manual_pre_extraction_landing = {
            candidate,
            result: checked.receipt,
          };
          persistChainSnapshot(sessionId, 'final', snapshot);
          await persistDurableChainCheckpoint(sessionId, 'final', snapshot);
        }
        return checked;
      },
      async continueAfterCompleted() {
        signal.throwIfAborted();
        const saved = await loadChapterSnapshot(
          sessionId,
          input.ref.operation.projectPath,
          descriptor.runId,
          true,
        );
        if (!saved) throw new Error('native-enhanced-chapter-continuation-unavailable');
        if (saved.status === 'completed') return;
        if (isDiscussionDelivery) {
          // Discussion mode waits for explicit author PatchReview acceptance; never auto-lands.
          return;
        }
        if (isFinalReviewDelivery) {
          const alreadyFinalized =
            saved.status === 'paused' &&
            !Object.hasOwn(saved.artifacts, 'chapter_accept') &&
            !Object.hasOwn(saved.artifacts, 'native_enhanced_discussion_candidate') &&
            (saved.artifacts['review.latest'] !== undefined ||
              descriptor.preservedFinalAudit === undefined) &&
            saved.artifacts['lint_report'] !== undefined;
          if (alreadyFinalized) return;
          if (saved.status === 'paused') {
            await claimChapterSnapshot(
              sessionId,
              input.ref.operation.projectPath,
              descriptor.runId,
            );
          }
          const current = runState.getChainSnapshot(sessionId) ?? saved;
          await finalizeFinalReviewCandidateSnapshot({ snapshot: current, sessionId, descriptor });
          const routeIndex = CHAPTER_CHAIN_NODE_IDS.indexOf('route-agent');
          const prefix = CHAPTER_CHAIN_NODE_IDS.slice(0, routeIndex + 1);
          current.completedNodes = [...new Set([...prefix, ...current.completedNodes])];
          current.currentNodeId = 'route-agent';
          delete current.escalatePause;
          current.status = 'paused';
          persistChainSnapshot(sessionId, 'final', current);
          await persistDurableChainCheckpoint(sessionId, 'final', current);
          return;
        }
        const landing = saved.artifacts.native_manual_pre_extraction_landing as
          | {
              candidate?: ChapterAcceptArtifact;
              result?: ToolResult;
            }
          | undefined;
        const binding = landing?.result?.metadata?.nativeEnhancedChapter as
          | { candidateSha256: string }
          | undefined;
        if (
          !landing?.candidate ||
          !binding ||
          (await publication(binding.candidateSha256).then((result) => result.status)) !==
            'confirmed'
        )
          throw new Error('native-enhanced-chapter-body-receipt-required');
        await claimChapterSnapshot(sessionId, input.ref.operation.projectPath, descriptor.runId);
        const bodyChanged = applyPublishedChapter(saved, landing.candidate);
        if (bodyChanged || !saved.artifacts['lint_report']) {
          await runDeterministicPostEnhancedLint(saved, sessionId);
        }
        const routeIndex = CHAPTER_CHAIN_NODE_IDS.indexOf('route-agent');
        const prefix = CHAPTER_CHAIN_NODE_IDS.slice(0, routeIndex + 1);
        const failedDerived =
          !!saved.currentNodeId &&
          CHAPTER_CHAIN_NODE_IDS.slice(routeIndex + 1).some((id) => id === saved.currentNodeId);
        // Completed enhanced content supersedes failed normal prefix nodes. E resumes
        // from its own durable cursor; no writer/reviewer generation is replayed here.
        saved.completedNodes = [...new Set([...prefix, ...saved.completedNodes])];
        if (!failedDerived) saved.currentNodeId = 'route-agent';
        delete saved.escalatePause;
        saved.status = 'paused';
        runState.setChainSnapshot(sessionId, saved);
        // The original runner takes the consumed checkpoint directly. Writing a
        // second paused version here would release its claim before E restarts.
        await runtime.runChapterChain(sessionId, saved.artifacts, {
          abort: signal,
          requirement: descriptor.requirement,
          nowISO: descriptor.nowISO,
          nativeOperation: chapterOperationControls.get(sessionId),
          resume: { fromSnapshot: true },
          enhancedOriginalRunId: descriptor.runId,
          ...(failedDerived ? { retryDerived: true as const } : {}),
          onAccept: () => landing.candidate,
        });
      },
    });
  };
}

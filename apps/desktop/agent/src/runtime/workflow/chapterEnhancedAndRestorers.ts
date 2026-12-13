import { createSearchBoostReportNormal } from '../../tool/dispatch-researcher';
import { SEARCH_BOOST_ROLES } from '../../tool/searchBoostParallel';
import type { ChapterAuthorReference } from '../../types';
import { getSession, addMessage, updateStatus, loadSession } from '../../agent/session';
import { registry } from '../../tool/registry';
import { logger } from '../../logger';
import {
  NATIVE_CHAPTER_OPERATION,
  type NativeChapterOperation,
  type NativeChapterOperationInput,
  type NativeChapterWriterToolBridge,
} from '../../nodes/native-chapter-operation';
import {
  augmentChapterEnhancedMaterials,
  buildChapterEnhancedContextMaterial,
  createNativeChapterEnhancedConsumer,
  NATIVE_CHAPTER_ENHANCED_FIELDS,
  NATIVE_CHAPTER_SELECTION_REVISE_FIELDS,
  nativeChapterEnhancedData,
  resolveChapterSelectionReviseSpec,
  type NativeEnhancedChapterDescriptor,
} from '../../nodes/native-chapter-enhanced';
import { createLintNode } from '../../nodes/lint-node';
import { enhancedHash } from '../enhancedGeneration/value';
import { autoCreatedChapterFileContent } from '@closure/shared-contracts';
import type {
  NativeDialoguePorts,
  PiNativeToolCall,
  PiNativeToolSpec,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import type { ToolResult } from '../../types';
import { CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY } from '../../tool/chain-consultation-tools';
import { assignmentModelRef, resolveTaskModel } from '../taskModelRouting';
import { NATIVE_CHAIN_EXECUTION_KEY } from '../chainRunner';
import { CHAPTER_CHAIN_NODE_IDS } from '../../nodes/chapter-chain';
import { applyEditedDraft, recountDraftWordCount } from '../../nodes/chapter-nodes';
import { type RunSnapshot } from '../../contracts/run';
import { type ChildStreamEvent, type SessionMessage, type ToolDefinition } from '../../types';
import { persistSession } from './eventsAndGuards';
import type { ChapterCheckpointsAndOperations } from './chapterCheckpointsAndOperations';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { ResearchReportOwner, WorkflowRuntimeContext } from './types';

export function createChapterEnhancedAndRestorers(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  chapterOps: ChapterCheckpointsAndOperations,
) {
  const {
    runState,
    runtimeEventPump,
    nativeDialogue,
    chapterOperations,
    chapterOperationControls,
    projectToolSpecForNative,
    runtime,
  } = ctx;
  const {
    requireNativeDialogue,
    prepareNativeSolverTools,
    createResearchReportRunner,
    createNativeDialogueToolBridge,
  } = bridge;
  const {
    persistChainSnapshot,
    persistDurableChainCheckpoint,
    loadChapterSnapshot,
    claimChapterSnapshot,
  } = chapterOps;

  const isChapterSafetyRefusalText = (text: string | undefined): boolean => {
    if (!text) return false;
    return /\bPROHIBITED_CONTENT\b|\bIMAGE_SAFETY\b|\bcontent_filter\b|\bcontent_policy_violation\b|\bsafety[_\s-]*block(?:ed)?\b|\bsafety[_\s-]*refusal\b|\bblocked[_\s-]*(?:by|due\s+to|for)[_\s-]*safety\b|\bfiltered[_\s-]*by[_\s-]*safety\b|\bfinish[_\s-]*reason['":=\s]*safety\b|\bstop[_\s-]*reason['":=\s]*safety\b|\b(?:finishReason|stopReason|code|reason|status|category)['":=\s]+['"]?SAFETY['"]?(?:\b|$)|^SAFETY$|(?:400|bad\s*request)[\s\S]{0,160}\bsafety\b|\bsafety\b[\s\S]{0,160}(?:400|blocked|refusal|prohibited|filter|violation)/i.test(
      text,
    );
  };
  const isChapterSafetyRefusalCause = (cause: unknown): boolean => {
    if (!cause) return false;
    if (cause instanceof Error) return isChapterSafetyRefusalText(cause.message);
    if (typeof cause === 'string') return isChapterSafetyRefusalText(cause);
    if (typeof cause === 'object') {
      const record = cause as { safetyRefusal?: unknown; error?: unknown; message?: unknown };
      if (record.safetyRefusal === true) return true;
      if (typeof record.error === 'string' && isChapterSafetyRefusalText(record.error)) return true;
      if (typeof record.message === 'string' && isChapterSafetyRefusalText(record.message))
        return true;
    }
    return false;
  };

  async function prepareChapterEnhanced(
    snapshot: RunSnapshot,
    sessionId: string,
    author: ChapterAuthorReference,
    signal: AbortSignal,
    requirement: string,
    nowISO: string,
    normalInputs: Record<string, unknown>,
    forceDirect = false,
    deliveryMode: 'execution' | 'discussion-candidate' = 'execution',
  ): Promise<NativeEnhancedChapterDescriptor | undefined> {
    if (!nativeDialogue?.prepareNativeEnhancedChapter || !nativeDialogue.runNativeEnhancedGoal)
      return undefined;
    signal.throwIfAborted();
    const operation = await chapterOperations.get(sessionId)?.checkpointOperation();
    let candidate = snapshot.artifacts.chapter_accept as
      | import('@closure/shared-contracts').ChapterAcceptArtifact
      | undefined;
    const target = snapshot.artifacts.native_enhanced_chapter_target as
      | { chapterId: string; title: string }
      | undefined;
    if (!operation || (!candidate && !target))
      throw new Error('native-enhanced-chapter-original-unavailable');
    // This is a private native identity envelope, not a generated candidate. A
    // refused normal flow still calls consumer.normal with kind:'failed'.
    candidate ??= {
      chapterId: target!.chapterId,
      runId: snapshot.runId,
      candidate: { title: target!.title, content: '' },
    };
    // A later optimizer artifact (including its no-op) cannot reclassify the
    // original request. Only the original intake's revision intent selects revise.
    const family = normalInputs.revision_intent ? ('revise' as const) : ('write' as const);
    const goalKey = `chapter:${JSON.stringify({ sessionId, runId: snapshot.runId })}`;
    const prepared = await nativeDialogue.prepareNativeEnhancedChapter({
      operation,
      goalKey,
      family,
      chapterId: candidate.chapterId,
      runId: snapshot.runId,
    });
    if (!prepared) return undefined;
    snapshot.artifacts.chapter_accept ??= candidate;

    // P2: true selection-level revise contract (`{ replacement }` + zero outer-byte mutation)
    // when revision_intent specifies a uniquely locatable SelectionAnchor.
    const baseDraft =
      (normalInputs['draft.initial'] as { title?: string; text?: string } | undefined) ??
      (snapshot.artifacts['draft.initial'] as { title?: string; text?: string } | undefined);
    const baseContent =
      typeof baseDraft?.text === 'string' && baseDraft.text.length > 0
        ? baseDraft.text
        : candidate.candidate.content;
    const baseTitle =
      typeof baseDraft?.title === 'string' && baseDraft.title.length > 0
        ? baseDraft.title
        : (candidate.candidate.title ?? '');
    const selectionRevise =
      family === 'revise'
        ? resolveChapterSelectionReviseSpec({
            baseTitle,
            baseContent,
            revisionIntent: normalInputs.revision_intent,
          })
        : undefined;

    // P1: project WritingRules (`projectWritingRulesForTvd` + `resolveAdultModelRoutingHint`)
    // and sanitized Wave 7-9B brief context into qualified TVD workspace materials.
    const contextMaterial = buildChapterEnhancedContextMaterial({
      projectPath: operation.projectPath,
      chapterId: candidate.chapterId,
      artifacts: snapshot.artifacts,
      currentWriterModelId: assignmentModelRef(resolveTaskModel('writer-draft'))?.modelId,
      ...(selectionRevise ? { selectionRevise } : {}),
    });
    snapshot.artifacts.native_enhanced_chapter_context_material = contextMaterial;
    const augmented = augmentChapterEnhancedMaterials(prepared.materials, contextMaterial);

    const fields = selectionRevise
      ? NATIVE_CHAPTER_SELECTION_REVISE_FIELDS
      : NATIVE_CHAPTER_ENHANCED_FIELDS;
    const descriptor: NativeEnhancedChapterDescriptor = {
      version: 1,
      input: {
        ...prepared,
        materials: augmented.materials,
        family,
        role: 'writer-draft',
        fields,
        ...(forceDirect ? { forceDirect: true } : {}),
      },
      chapterId: candidate.chapterId,
      runId: snapshot.runId,
      author: structuredClone(author),
      requirement,
      nowISO,
      deliveryMode,
      ...(selectionRevise ? { selectionRevise } : {}),
      ...(contextMaterial.text ? { contextMaterial } : {}),
      ...(augmented.augmentations.length > 0
        ? { materialAugmentations: augmented.augmentations }
        : {}),
    };
    snapshot.artifacts.native_enhanced_chapter = descriptor;
    snapshot.artifacts.native_enhanced_chapter_normal_inputs = structuredClone(normalInputs);
    persistChainSnapshot(sessionId, 'final', snapshot);
    await persistDurableChainCheckpoint(sessionId, 'final', snapshot);
    return descriptor;
  }

  function chapterSegmentCandidate(snapshot: RunSnapshot) {
    return snapshot.status === 'paused' &&
      snapshot.currentNodeId === 'route-agent' &&
      !snapshot.escalatePause &&
      (snapshot.artifacts.route_decision as { decision?: string } | undefined)?.decision ===
        'accept_as_truth'
      ? (snapshot.artifacts.chapter_accept as
          | import('@closure/shared-contracts').ChapterAcceptArtifact
          | undefined)
      : undefined;
  }

  function applyPublishedChapter(
    snapshot: RunSnapshot,
    candidate: import('@closure/shared-contracts').ChapterAcceptArtifact,
  ): boolean {
    const prevText = (snapshot.artifacts['draft.initial'] as { text?: string } | undefined)?.text;
    const bodyChanged = prevText !== candidate.candidate.content;
    if (bodyChanged) {
      const edited = applyEditedDraft(snapshot.artifacts, candidate.candidate.content);
      delete snapshot.artifacts.cast_declaration;
      Object.assign(snapshot.artifacts, edited);
      // Draft #2 supersedes Draft #1: purge stale review/completeness/lint artifacts so
      // E10 feedback-ledger never records Draft #1's obsolete scores against Draft #2!
      delete snapshot.artifacts['review.latest'];
      delete snapshot.artifacts['completeness_verify_result'];
      delete snapshot.artifacts['lint_report'];
      delete snapshot.artifacts['revision_guard_result'];
    }
    snapshot.artifacts['draft.initial'] = {
      ...((snapshot.artifacts['draft.initial'] as object) ?? {}),
      title: candidate.candidate.title,
      text: candidate.candidate.content,
      wordCount:
        candidate.candidate.wordCount ?? recountDraftWordCount(candidate.candidate.content),
    };
    snapshot.artifacts.chapter_accept = candidate;
    return bodyChanged;
  }

  async function runDeterministicPostEnhancedLint(
    snapshot: RunSnapshot,
    sessionId: string,
  ): Promise<void> {
    try {
      const lintNode = createLintNode();
      const result = await lintNode.run({
        run: snapshot,
        requirement: '',
      });
      if (result?.stateKey) {
        snapshot.artifacts[result.stateKey] = result.artifact;
      }
    } catch (err) {
      logger.warn(
        { sessionId, err: err instanceof Error ? err.message : String(err) },
        'post-enhanced deterministic lint-node failed (non-blocking)',
      );
    }
  }

  async function chapterRevisionInputs(
    original: Record<string, unknown>,
    snapshot: RunSnapshot,
    descriptor: NativeEnhancedChapterDescriptor,
  ) {
    const next = structuredClone(original);
    const landing = snapshot.artifacts.native_manual_pre_extraction_landing as
      | {
          candidate?: import('@closure/shared-contracts').ChapterAcceptArtifact;
          result?: import('../../types').ToolResult;
        }
      | undefined;
    if (!landing?.candidate || !landing.result) return next;
    const binding = landing.result.metadata?.nativeEnhancedChapter as
      | { candidateSha256?: string }
      | undefined;
    if (
      !binding?.candidateSha256 ||
      landing.candidate.chapterId !== descriptor.chapterId ||
      landing.candidate.runId !== descriptor.runId ||
      enhancedHash(nativeChapterEnhancedData(landing.candidate, descriptor.selectionRevise)) !==
        binding.candidateSha256 ||
      (
        await nativeDialogue!.readNativeEnhancedChapterPublication!({
          ref: descriptor.input.ref,
          candidateSha256: binding.candidateSha256,
          receipt: JSON.parse(JSON.stringify(landing.result)),
        })
      ).status !== 'confirmed'
    )
      throw new Error('native-enhanced-chapter-revision-receipt-required');
    // Normal generation may read the actual formal previous product. This is
    // neither validator feedback nor the private solver's context/view.
    const context =
      typeof original.settings_context === 'string'
        ? original.settings_context
        : JSON.stringify(original.settings_context ?? null);
    next.settings_context = `${context}\n\n${JSON.stringify({
      publishedChapter: {
        chapterId: descriptor.chapterId,
        runId: descriptor.runId,
        candidateSha256: binding.candidateSha256,
        title: landing.candidate.candidate.title,
        content: landing.candidate.candidate.content,
      },
    })}`;
    delete next.native_manual_pre_extraction_landing;
    return next;
  }

  function chapterEnhancedConsumer(
    snapshot: RunSnapshot,
    sessionId: string,
    descriptor: NativeEnhancedChapterDescriptor,
    signal: AbortSignal,
    normal: Parameters<typeof createNativeChapterEnhancedConsumer>[0]['normal'],
    initialOutcomeCandidate?: import('@closure/shared-contracts').ChapterAcceptArtifact,
  ) {
    const ports = nativeDialogue!;
    const isDiscussionDelivery = descriptor.deliveryMode === 'discussion-candidate';
    const validateSource = async () => {
      signal.throwIfAborted();
      await chapterOperations.get(sessionId)?.checkpointOperation();
      signal.throwIfAborted();
    };
    const input = { ...descriptor.input, abort: signal, validateSource };
    const frozen = snapshot.artifacts
      .chapter_accept as import('@closure/shared-contracts').ChapterAcceptArtifact;
    const createPlan = snapshot.artifacts.chapter_creation_plan as
      | NonNullable<ReturnType<typeof import('@closure/shared-contracts').planAutoCreateChapter>>
      | undefined;
    const episodeId = (snapshot.artifacts.chapter_brief_input as { episodeId?: string } | undefined)
      ?.episodeId;
    const publication = (
      candidateSha256: string,
      receipt?: import('@closure/shared-contracts').Json,
    ) =>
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
      async prepareSolverTools(input) {
        const owner = await writerOwner();
        if (owner.writerKind === 'oneShot') {
          const operation = owner.writerOperation;
          if (!operation || operation.projectPath !== input.ref.operation.projectPath)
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
            input,
          );
        }
        const bridge = await writerBridge();
        signal.throwIfAborted();
        if (!bridge.prepareSolverTools)
          throw new Error('native-enhanced-chapter-writer-tool-bridge-unavailable');
        return bridge.prepareSolverTools(input);
      },
      async publish(candidate, candidateSha256) {
        signal.throwIfAborted();
        runState.setChainSnapshot(sessionId, snapshot);
        if (isDiscussionDelivery) {
          const bodyChanged = applyPublishedChapter(snapshot, candidate);
          if (bodyChanged || !snapshot.artifacts['lint_report']) {
            await runDeterministicPostEnhancedLint(snapshot, sessionId);
          }
          const reviewReceipt = {
            kind: 'workbench-chapter-discussion-candidate' as const,
            version: 1 as const,
            deliveryMode: 'discussion-candidate' as const,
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
        if (isDiscussionDelivery) {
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
        if (isDiscussionDelivery) {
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
        if (isDiscussionDelivery) {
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
        const landing = saved.artifacts.native_manual_pre_extraction_landing as
          | {
              candidate?: import('@closure/shared-contracts').ChapterAcceptArtifact;
              result?: import('../../types').ToolResult;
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
  }

  const registerEnhancedGoalRestorers = (): void => {
    const registerRestorerSafe = (
      restorer: import('@closure/shared-contracts').PiNativeEnhancedGoalRestorer,
    ) => {
      try {
        nativeDialogue?.registerNativeEnhancedGoalRestorer?.(restorer);
      } catch (err) {
        if (err instanceof Error && err.message === 'native-enhanced-restorer-conflict') {
          logger.debug(
            { family: restorer.family },
            'enhanced goal restorer already installed by host; retaining host restorer',
          );
          return;
        }
        throw err;
      }
    };

    for (const family of ['chat', 'research'] as const)
      registerRestorerSafe({
        family,
        async restore(input, signal) {
          const research = family === 'research';
          const operation = input.ref.operation;
          const session =
            getSession(operation.sessionId) ??
            loadSession(operation.sessionId, operation.projectPath);
          if (!session || session.projectPath !== operation.projectPath)
            throw new Error('native-enhanced-chat-session-unavailable');
          const ports = await requireNativeDialogue(operation.projectPath, []);
          if (research && input.role === 'research-report') {
            if (
              !ports.restoreNativeEnhancedResearchReport ||
              !ports.readNativeOperationRoleToolCandidates
            )
              throw new Error('native-research-report-restore-unavailable');
            await runtime.refreshWorkbenchAuthority(session.id);
            return ports.restoreNativeEnhancedResearchReport(input, signal, async (original) => {
              signal.throwIfAborted();
              const specs = await ports.readNativeOperationRoleToolCandidates!({
                operation: original.operation,
                role: 'research-report',
                toolOccurrence: original.toolOccurrence,
              });
              const tools = specs.map((spec) => {
                const definition = registry.get(spec.id);
                if (!definition) throw new Error('native-research-report-tool-unavailable');
                const captured = { ...definition, description: spec.description };
                if (JSON.stringify(projectToolSpecForNative(captured)) !== JSON.stringify(spec))
                  throw new Error('native-research-report-manifest-mismatch');
                return captured;
              });
              const originalReference = Object.freeze({
                sessionId: original.operation.sessionId,
                originalRequestId: original.operation.originalRequestId,
                toolOccurrence: original.toolOccurrence,
              });
              const emitChildEvent = (event: ChildStreamEvent) =>
                runtimeEventPump?.(session.id, { type: 'child', data: event });
              const bridge = await createNativeDialogueToolBridge(
                {
                  sessionId: session.id,
                  session,
                  requestId: original.operation.originalRequestId,
                  tools,
                  toolCandidates: specs,
                  modelRef: original.modelRef,
                  abort: signal,
                  lane: 'session',
                  enableQuestionChannel: true,
                  emitChildEvent,
                  emitChainEvent: (event) => runtimeEventPump?.(session.id, event),
                  emitConfirmation: (pending) =>
                    runtimeEventPump?.(session.id, { type: 'confirm_required', data: pending }),
                },
                (sourceMessageId) => {
                  if (!ports.readNativeOperationAssistantText)
                    throw new Error('native-research-report-assistant-reader-unavailable');
                  return ports.readNativeOperationAssistantText({
                    operation: original.operation,
                    sourceMessageId,
                  });
                },
              );
              const owner: ResearchReportOwner = {
                sessionId: session.id,
                operation: original.operation,
                toolOccurrence: original.toolOccurrence,
                abort: signal,
                assertCurrent: () => signal.throwIfAborted(),
                memberAttempts: {
                  [SEARCH_BOOST_ROLES.searcher]: 0,
                  [SEARCH_BOOST_ROLES.summarizer]: 0,
                },
              };
              // Parsing and closing over the qualified original parameters does no
              // research. Only the host's later normal callback starts actual leaves.
              const runNormal = createSearchBoostReportNormal(original.params, {
                sessionId: session.id,
                projectPath: session.projectPath,
                abort: signal,
                nativeTurnReference: originalReference,
                skillExecutor: runtime,
                emitChildEvent,
              });
              return createResearchReportRunner(owner, bridge, runNormal);
            });
          }
          if (!ports.restoreNativeEnhancedDialogue || !ports.readNativeOperationRoleToolCandidates)
            throw new Error('native-enhanced-chat-restore-unavailable');
          await runtime.refreshWorkbenchAuthority(session.id);
          const bridgeRef: {
            current?: Awaited<ReturnType<typeof createNativeDialogueToolBridge>>;
          } = {};
          let emittedFinalAssistant = false;
          const emitRestoredAssistantMessage = (msg: SessionMessage) => {
            const liveSession = getSession(session.id) ?? session;
            const alreadyExists = msg.nativeEntryId
              ? liveSession.messages.some((m) => m.nativeEntryId === msg.nativeEntryId)
              : liveSession.messages.some((m) => m.id === msg.id);
            if (!alreadyExists) addMessage(liveSession.id, msg);
            liveSession.error = undefined;
            updateStatus(liveSession.id, 'idle');
            persistSession(liveSession);
            runtimeEventPump?.(liveSession.id, {
              type: 'assistant',
              data: {
                id: msg.id,
                content: msg.content,
                ...(msg.toolCalls?.length ? { toolCalls: msg.toolCalls } : {}),
                ...(msg.reasoning !== undefined ? { reasoning: msg.reasoning } : {}),
              },
            });
            runtimeEventPump?.(liveSession.id, { type: 'done', data: { status: 'idle' } });
          };
          const onRestoreEvent = (event: PiNativeTurnEvent): void => {
            if (signal.aborted) return;
            if (event.kind === 'delta') {
              runtimeEventPump?.(session.id, {
                type: 'delta',
                data: { messageId: event.messageId, channel: event.field, delta: event.text },
              });
              return;
            }
            if (event.kind === 'assistant') {
              emittedFinalAssistant = true;
              const msg: SessionMessage = {
                id: event.messageId,
                nativeEntryId: event.nativeEntryId,
                role: 'assistant',
                content: event.text,
                ...(event.toolCalls.length > 0
                  ? {
                      toolCalls: event.toolCalls.map((tc) => ({
                        id: tc.id,
                        name: tc.name,
                        arguments: tc.arguments,
                      })),
                    }
                  : {}),
                createdAt: Date.now(),
                ...(event.reasoning !== undefined ? { reasoning: event.reasoning } : {}),
                ...(event.reasoningSignature !== undefined
                  ? { reasoningSignature: event.reasoningSignature }
                  : {}),
                ...(event.modelRef !== undefined
                  ? {
                      generatedBy: {
                        keyId: event.modelRef.keyId,
                        modelId: event.modelRef.modelId,
                        ...(event.modelIdentity === undefined
                          ? {}
                          : { reportedModelIds: event.modelIdentity.reportedModelIds }),
                      },
                    }
                  : {}),
              };
              emitRestoredAssistantMessage(msg);
              return;
            }
            if (event.kind === 'model_fallback') {
              runtimeEventPump?.(session.id, {
                type: 'model-fallback',
                data: {
                  from: event.from,
                  to: event.to,
                  reason: event.reason,
                  attempt: event.attempt,
                },
              });
              return;
            }
            if (event.kind === 'compaction') {
              runtimeEventPump?.(session.id, {
                type: 'compaction',
                data: { compactedCount: event.compactedCount },
              });
              return;
            }
            if (event.kind === 'context_usage') {
              const { kind: _kind, ...data } = event;
              runtimeEventPump?.(session.id, { type: 'context-usage', data });
            }
          };
          // The host factory rebuilds only the original consumer. Physical execution
          // starts after its frozen metadata and the original tool bridge are ready.
          const restoreTools = {
            async executeTool(call: import('@closure/shared-contracts').PiNativeToolCall) {
              if (!bridgeRef.current) throw new Error('native-enhanced-chat-tool-bridge-not-ready');
              signal.throwIfAborted();
              await runtime.refreshWorkbenchAuthority(session.id);
              return bridgeRef.current.executeTool(call);
            },
            async resolveTools() {
              if (!bridgeRef.current) throw new Error('native-enhanced-chat-tool-bridge-not-ready');
              signal.throwIfAborted();
              await runtime.refreshWorkbenchAuthority(session.id);
              return bridgeRef.current.resolveTools();
            },
            async prepareSolverTools(
              solverInput: Parameters<
                NonNullable<
                  import('@closure/shared-contracts').PiNativeEnhancedGoalConsumer['prepareSolverTools']
                >
              >[0],
            ) {
              if (!bridgeRef.current) throw new Error('native-enhanced-chat-tool-bridge-not-ready');
              signal.throwIfAborted();
              return bridgeRef.current.prepareSolverTools(solverInput);
            },
            onEvent: onRestoreEvent,
          } as Parameters<NonNullable<NativeDialoguePorts['restoreNativeEnhancedDialogue']>>[2];
          const restored = await ports.restoreNativeEnhancedDialogue(input, signal, restoreTools);
          const specs = await ports.readNativeOperationRoleToolCandidates({
            operation,
            role: input.role,
          });
          const tools = specs.map((spec) => {
            const definition = registry.get(spec.id);
            if (!definition) throw new Error('native-enhanced-chat-tool-unavailable');
            const captured = { ...definition, description: spec.description };
            if (JSON.stringify(projectToolSpecForNative(captured)) !== JSON.stringify(spec))
              throw new Error('native-enhanced-chat-tool-manifest-mismatch');
            return captured;
          });
          bridgeRef.current = await createNativeDialogueToolBridge(
            {
              sessionId: session.id,
              session,
              requestId: operation.originalRequestId,
              tools,
              toolCandidates: specs,
              modelRef: restored.modelRef,
              abort: signal,
              lane: research ? 'child' : 'session',
              parentSessionId: session.parentId,
              enableQuestionChannel: !research,
              emitChildEvent: (event) =>
                runtimeEventPump?.(session.id, { type: 'child', data: event }),
              emitChainEvent: (event) => runtimeEventPump?.(session.id, event),
              emitConfirmation: (pending) =>
                runtimeEventPump?.(session.id, { type: 'confirm_required', data: pending }),
            },
            restored.readSourceAssistant,
          );
          const wrappedConsumer: import('@closure/shared-contracts').PiNativeEnhancedGoalConsumer =
            {
              ...restored.consumer,
              async publish(publishInput) {
                const receipt = await restored.consumer.publish(publishInput);
                if (
                  !emittedFinalAssistant &&
                  !signal.aborted &&
                  typeof publishInput.data.content === 'string'
                ) {
                  const recObj =
                    receipt && typeof receipt === 'object'
                      ? (receipt as { entryId?: unknown })
                      : undefined;
                  const nativeEntryId =
                    recObj?.entryId !== undefined ? String(recObj.entryId) : undefined;
                  emittedFinalAssistant = true;
                  emitRestoredAssistantMessage({
                    id: nativeEntryId
                      ? `enhanced-restored-${nativeEntryId}`
                      : `enhanced-restored-${Date.now()}`,
                    ...(nativeEntryId ? { nativeEntryId } : {}),
                    role: 'assistant',
                    content: publishInput.data.content,
                    createdAt: Date.now(),
                  });
                }
                return receipt;
              },
            };
          return { validateSource: restored.validateSource, consumer: wrappedConsumer };
        },
      });

    for (const family of ['write', 'revise'] as const)
      registerRestorerSafe({
        family,
        async restore(input, signal) {
          if (!input.ref.goalKey.startsWith('chapter:'))
            throw new Error('native-enhanced-chapter-locator-unavailable');
          const locator = JSON.parse(input.ref.goalKey.slice(8)) as {
            sessionId: string;
            runId: string;
          };
          const snapshot = await loadChapterSnapshot(
            locator.sessionId,
            input.ref.operation.projectPath,
            locator.runId,
            true,
          );
          const descriptor = snapshot?.artifacts.native_enhanced_chapter as
            | NativeEnhancedChapterDescriptor
            | undefined;
          if (
            !snapshot ||
            !descriptor ||
            descriptor.version !== 1 ||
            enhancedHash(descriptor.input) !== enhancedHash(input)
          )
            throw new Error('native-enhanced-chapter-restore-mismatch');
          if (!getSession(locator.sessionId))
            loadSession(locator.sessionId, input.ref.operation.projectPath);
          const validator = await nativeDialogue!.createNativeChapterSourceValidator!({
            projectPath: input.ref.operation.projectPath,
            operation: input.ref.operation,
          });
          const validateSource = async () => {
            signal.throwIfAborted();
            await validator.validateSource();
            signal.throwIfAborted();
          };
          const control: NativeChapterOperationInput = {
            ...('kind' in descriptor.author
              ? { manual: descriptor.author }
              : { original: descriptor.author }),
            abort: signal,
            validateSource,
          };
          await runtime.prepareChapterOperation(locator.sessionId, snapshot.artifacts, control);
          const fixed = snapshot.artifacts
            .chapter_accept as import('@closure/shared-contracts').ChapterAcceptArtifact;
          const consumer = chapterEnhancedConsumer(
            snapshot,
            locator.sessionId,
            descriptor,
            signal,
            async () => {
              const original = snapshot!.artifacts.native_enhanced_chapter_normal_inputs as
                | Record<string, unknown>
                | undefined;
              if (!original) throw new Error('native-enhanced-chapter-normal-inputs-unavailable');
              const revisionInputs = await chapterRevisionInputs(original, snapshot!, descriptor);
              await claimChapterSnapshot(
                locator.sessionId,
                input.ref.operation.projectPath,
                locator.runId,
              );
              const current = runState.getChainSnapshot(locator.sessionId)!;
              revisionInputs[NATIVE_CHAPTER_OPERATION] =
                current.artifacts[NATIVE_CHAPTER_OPERATION];
              revisionInputs[NATIVE_CHAIN_EXECUTION_KEY] = structuredClone(
                current.artifacts[NATIVE_CHAIN_EXECUTION_KEY],
              );
              if (current.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] !== undefined) {
                revisionInputs[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = structuredClone(
                  current.artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
                );
              }
              revisionInputs.native_enhanced_chapter = descriptor;
              revisionInputs.native_enhanced_chapter_normal_inputs = original;
              // The consumed original cursor owns the restart. Keep original inputs,
              // never feed failed normal/TVD work back into this normal prefix.
              current.artifacts = revisionInputs;
              current.completedNodes = [];
              runState.setChainSnapshot(locator.sessionId, current);
              const result = await runtime.runChapterChain(locator.sessionId, revisionInputs, {
                requirement: descriptor.requirement,
                abort: signal,
                nativeOperation: control,
                nowISO: descriptor.nowISO,
                resume: { fromSnapshot: true, redoFrom: 'brief-compiler-node' },
                enhancedCandidateOnly: true,
                enhancedOriginalRunId: locator.runId,
                onAccept: (run) => {
                  const draft = run.artifacts['draft.initial'] as
                    | { title?: string; text?: string; wordCount?: number }
                    | undefined;
                  if (!draft?.text) return undefined;
                  const plan = run.artifacts.chapter_creation_plan as
                    | NonNullable<
                        ReturnType<typeof import('@closure/shared-contracts').planAutoCreateChapter>
                      >
                    | undefined;
                  return {
                    ...fixed,
                    runId: locator.runId,
                    candidate: {
                      title: draft.title ?? fixed.candidate.title,
                      content: plan ? autoCreatedChapterFileContent(plan, draft.text) : draft.text,
                      wordCount: draft.wordCount,
                    },
                  };
                },
              });
              chapterOperations.get(locator.sessionId)?.assertNoNativeFailure();
              Object.assign(snapshot!, runState.getChainSnapshot(locator.sessionId)!);
              return chapterSegmentCandidate(snapshot!);
            },
          );
          return { validateSource, consumer };
        },
      });

    registerRestorerSafe({
      family: 'world-extraction',
      async restore(input, signal) {
        signal.throwIfAborted();
        const ports = await requireNativeDialogue(input.ref.operation.projectPath, []);
        if (!input.ref.goalKey.startsWith('world:')) {
          throw new Error('native-source-update-enhanced-restore-locator-invalid');
        }
        const chapterId = input.ref.goalKey.slice('world:'.length);
        if (!chapterId) throw new Error('native-source-update-enhanced-restore-locator-invalid');
        const validateSource = async () => {
          signal.throwIfAborted();
          if (ports.readNativeSourceUpdate) {
            await ports.readNativeSourceUpdate({ operation: input.ref.operation });
          }
          signal.throwIfAborted();
        };
        let lastPublishedSha: string | undefined;
        const consumer: import('@closure/shared-contracts').PiNativeEnhancedGoalConsumer = {
          executeTool: async () => {
            throw new Error('native-source-update-original-tool-manifest-empty');
          },
          async normal() {
            await validateSource();
            return { kind: 'failed' };
          },
          async publish({ candidateSha256 }) {
            await validateSource();
            lastPublishedSha = candidateSha256;
            return { kind: 'world-extraction-restored', chapterId, candidateSha256 };
          },
          async validatePublished({ data, receipt }) {
            const rec = receipt as { candidateSha256?: unknown } | undefined;
            return (
              rec?.candidateSha256 === enhancedHash(data) &&
              (lastPublishedSha === undefined || lastPublishedSha === rec.candidateSha256)
            );
          },
          async continueAfterCompleted() {
            signal.throwIfAborted();
            if (ports.readNativeSourceUpdate && ports.startNativeSourceUpdate) {
              const view = await ports.readNativeSourceUpdate({ operation: input.ref.operation });
              if (view?.state === 'recovery' && view.packetHash) {
                await ports.startNativeSourceUpdate({
                  operation: input.ref.operation,
                  expectedPacketHash: view.packetHash,
                  resumeActionId: `enhanced-world-restore:${chapterId}:${Date.now()}`,
                });
              }
            }
            runtimeEventPump?.(input.ref.operation.sessionId, {
              type: 'done',
              data: { status: 'idle' },
            });
          },
        };
        return { validateSource, consumer };
      },
    });

    registerRestorerSafe({
      family: 'setting-summary',
      async restore(input, signal) {
        signal.throwIfAborted();
        if (input.role !== 'setting-summary') {
          throw new Error('native-summary-restore-input-unavailable');
        }
        const ports = await requireNativeDialogue(input.ref.operation.projectPath, []);
        const validateSource = async () => {
          signal.throwIfAborted();
          if (ports.readNativeOperation) {
            await ports
              .readNativeOperation({
                projectPath: input.ref.operation.projectPath,
                source: 'setting-summary',
                invocationKey: input.ref.goalKey,
                attempt: 1,
              })
              .catch(() => undefined);
          }
          signal.throwIfAborted();
        };
        let lastSummarySha: string | undefined;
        const consumer: import('@closure/shared-contracts').PiNativeEnhancedGoalConsumer = {
          executeTool: async () => {
            throw new Error('native-summary-original-tool-manifest-empty');
          },
          async normal(attempt) {
            await validateSource();
            if (!ports.runNativeOperationOneShot) return { kind: 'failed' };
            const body = input.materials
              .map((m) => m.text)
              .join('\n\n')
              .trim();
            const answer = await ports.runNativeOperationOneShot({
              operation: input.ref.operation,
              source: 'doc-summary',
              role: 'setting-summary',
              invocationKey: `${input.ref.goalKey}:restore:${attempt.strategy}`,
              attempt: 1,
              userContent: body || input.ref.goalKey,
              abort: signal,
              validateSource,
              ...(attempt.attempt ? { enhancedAttempt: attempt.attempt } : {}),
              ...(input.toolOccurrence ? { toolOccurrence: input.toolOccurrence } : {}),
            });
            const summary = answer.content.replace(/\s*\n+\s*/g, ' ').trim();
            return summary
              ? {
                  kind: 'candidate',
                  data: { summary },
                  ...(answer.operation ? { operation: answer.operation } : {}),
                }
              : { kind: 'failed' };
          },
          async publish({ data, candidateSha256 }) {
            await validateSource();
            if (
              typeof data.summary !== 'string' ||
              !data.summary.trim() ||
              enhancedHash(data) !== candidateSha256
            ) {
              throw new Error('native-summary-publication-invalid');
            }
            lastSummarySha = candidateSha256;
            runtimeEventPump?.(input.ref.operation.sessionId, {
              type: 'done',
              data: { status: 'idle' },
            });
            return {
              kind: 'setting-summary-restored',
              goalKey: input.ref.goalKey,
              candidateSha256,
            };
          },
          async validatePublished({ data, receipt }) {
            const rec = receipt as { candidateSha256?: unknown } | undefined;
            return (
              rec?.candidateSha256 === enhancedHash(data) &&
              (lastSummarySha === undefined || lastSummarySha === rec.candidateSha256)
            );
          },
        };
        return { validateSource, consumer };
      },
    });
  };

  return {
    isChapterSafetyRefusalText,
    isChapterSafetyRefusalCause,
    prepareChapterEnhanced,
    chapterSegmentCandidate,
    applyPublishedChapter,
    runDeterministicPostEnhancedLint,
    chapterRevisionInputs,
    chapterEnhancedConsumer,
    registerEnhancedGoalRestorers,
  };
}

export type ChapterEnhancedAndRestorers = ReturnType<typeof createChapterEnhancedAndRestorers>;

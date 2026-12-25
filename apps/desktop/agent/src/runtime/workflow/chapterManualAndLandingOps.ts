import {
  autoCreatedChapterFileContent,
  type ChapterAcceptArtifact,
  type PiNativeEnhancedGoalRef,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import { isChapterFinalLandingReady } from '@closure/shared-contracts/server';
import type { NativeTurnReference, ToolResult } from '../../types';
import { executeRemoteTool } from '../../tool/remote';
import { getSession } from '../../agent/session';
import { createNativeChapterOperation } from '../../nodes/native-chapter-operation';
import {
  applyChapterSelectionReplacement,
  type NativeEnhancedChapterDescriptor,
} from '../../nodes/native-chapter-enhanced';
import { enhancedHash } from '../enhancedGeneration/value';
import { createChapterManualOps } from './chapterManualOps';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterManualAndLandingOps(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<NativeDialogueBridge, 'requireNativeDialogue'>,
): Pick<
  WorkflowRuntime,
  | 'publishManualChapterQuestion'
  | 'runManualChapter'
  | 'qualifyChapterLanding'
  | 'resolveNativeReadContext'
  | 'observeNativeChapterWorldSource'
  | 'landChapterCandidate'
  | 'prepareChapterOperation'
> {
  const { runState, nativeDialogue, chapterOperations, chapterOperationControls, runtime } = ctx;
  const { requireNativeDialogue } = bridge;
  const manualOps = createChapterManualOps(ctx);

  return {
    ...manualOps,

    async qualifyChapterLanding(sessionId, original, chapterId, create) {
      const session = getSession(sessionId);
      if (!session || !original || !nativeDialogue?.readNativeWorkbench) return false;
      const manual =
        'kind' in original && original.kind === 'manual-chapter' ? original : undefined;
      const ordinary = manual ? undefined : (original as NativeTurnReference);
      if (manual) {
        if (
          manual.operation.sessionId !== sessionId ||
          manual.operation.projectPath !== session.projectPath ||
          !nativeDialogue.readNativeManualChapter
        )
          return false;
        const actual = await nativeDialogue.readNativeManualChapter({ author: manual });
        if (actual.chapterId !== chapterId || !!actual.createPlan !== create || actual.cancelled)
          return false;
      } else if (
        !ordinary?.toolOccurrence ||
        ordinary.sessionId !== sessionId ||
        ordinary.toolOccurrence.toolName !== 'write_chapter'
      )
        return false;
      const requestId = manual?.operation.originalRequestId ?? ordinary!.originalRequestId;
      const state = await nativeDialogue.readNativeWorkbench({
        projectPath: session.projectPath,
        sessionId,
      });
      if (state?.state !== 'execution') return false;
      for (const toolId of ['accept_chapter_candidate', ...(create ? ['chapter_write'] : [])]) {
        if (!nativeDialogue.assertNativeWorkbenchEffect)
          throw new Error('native-chapter-operation:authority-unavailable');
        await nativeDialogue.assertNativeWorkbenchEffect({
          projectPath: session.projectPath,
          sessionId,
          originalRequestId: requestId,
          effect: { taskId: requestId, toolId, targets: [{ domain: 'chapter', id: chapterId }] },
        });
      }
      return true;
    },

    async resolveNativeReadContext(sessionId, original, episodeId) {
      const session = getSession(sessionId);
      if (!session || !original) return undefined;
      const manual =
        'kind' in original && original.kind === 'manual-chapter' ? original : undefined;
      const ordinary = manual ? undefined : (original as NativeTurnReference);
      if (manual) {
        if (
          manual.operation.sessionId !== sessionId ||
          manual.operation.projectPath !== session.projectPath
        )
          return undefined;
      } else if (ordinary?.sessionId !== sessionId) return undefined;
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.readNativeReadContext) return undefined;
      return ports.readNativeReadContext(
        manual
          ? {
              projectPath: session.projectPath,
              sessionId,
              episodeId,
              source: 'manual',
              author: manual,
            }
          : {
              projectPath: session.projectPath,
              sessionId,
              episodeId,
              source: 'ordinary',
              originalRequestId: ordinary!.originalRequestId,
              toolOccurrence: ordinary!.toolOccurrence,
            },
      );
    },

    async observeNativeChapterWorldSource(sessionId, original, abort) {
      const session = getSession(sessionId);
      if (!session) throw new Error('read-context-session-unavailable');
      abort.throwIfAborted();
      const ports = await requireNativeDialogue(session.projectPath, []);
      if (!ports.observeNativeChapterWorldSource)
        throw new Error('read-context-observation-unavailable');
      const manual =
        'kind' in original && original.kind === 'manual-chapter' ? original : undefined;
      const ordinary = manual ? undefined : (original as NativeTurnReference);
      const result = await ports.observeNativeChapterWorldSource(
        manual
          ? { operation: manual.operation, author: manual }
          : {
              operation: {
                projectPath: session.projectPath,
                sessionId,
                originalRequestId: ordinary!.originalRequestId,
              },
              toolOccurrence: ordinary!.toolOccurrence,
            },
      );
      abort.throwIfAborted();
      return result;
    },

    async landChapterCandidate(
      sessionId,
      candidate,
      original,
      abort,
      createPlan,
      episodeId,
      enhanced,
    ) {
      const session = getSession(sessionId);
      const snapshot = runState.getChainSnapshot(sessionId);
      const control = chapterOperationControls.get(sessionId);
      if (
        !session ||
        !snapshot ||
        (!enhanced &&
          snapshot.status !== 'completed' &&
          !isChapterFinalLandingReady(snapshot) &&
          !(
            snapshot.status === 'paused' && snapshot.artifacts.native_manual_pre_extraction_landing
          )) ||
        snapshot.runId !== candidate.runId ||
        !(control?.manual ?? control?.original) ||
        JSON.stringify(control?.manual ?? control?.original) !== JSON.stringify(original)
      )
        throw new Error('native-chapter-operation:ordinary-snapshot-required');
      const saved = snapshot.artifacts.chapter_accept;
      if (enhanced) {
        const qualified = await nativeDialogue!.qualifyNativeEnhancedChapterCandidate!({
          ...enhanced,
        });
        const fixed = saved as ChapterAcceptArtifact | undefined;
        const descriptor = snapshot.artifacts.native_enhanced_chapter as
          | NativeEnhancedChapterDescriptor
          | undefined;
        const selectionSpec = descriptor?.selectionRevise;
        let payloadMatches = false;
        if (
          selectionSpec &&
          typeof (qualified.data as { replacement?: unknown }).replacement === 'string'
        ) {
          try {
            const expectedMerged = applyChapterSelectionReplacement(
              selectionSpec,
              (qualified.data as { replacement: string }).replacement,
            );
            payloadMatches =
              candidate.candidate.title === selectionSpec.baseTitle &&
              candidate.candidate.content === expectedMerged;
          } catch {
            payloadMatches = false;
          }
        } else {
          payloadMatches =
            qualified.data.title === candidate.candidate.title &&
            qualified.data.content === candidate.candidate.content;
        }
        if (
          !fixed ||
          fixed.chapterId !== candidate.chapterId ||
          fixed.runId !== candidate.runId ||
          enhancedHash(fixed.storyDecisions ?? null) !==
            enhancedHash(candidate.storyDecisions ?? null) ||
          enhancedHash(qualified.data) !== enhanced.candidateSha256 ||
          !payloadMatches
        )
          throw new Error('native-chapter-operation:enhanced-original-mismatch');
      }
      if (createPlan) {
        const draft = snapshot.artifacts['draft.initial'] as { text?: unknown } | undefined;
        const brief = snapshot.artifacts.chapter_brief_input as { episodeId?: string } | undefined;
        if (
          (!enhanced && JSON.stringify(saved) !== JSON.stringify(candidate)) ||
          JSON.stringify(snapshot.artifacts.chapter_creation_plan) !== JSON.stringify(createPlan) ||
          typeof draft?.text !== 'string' ||
          brief?.episodeId !== episodeId ||
          candidate.chapterId !== createPlan.stem ||
          (!enhanced &&
            candidate.candidate.content !== autoCreatedChapterFileContent(createPlan, draft.text))
        )
          throw new Error('native-chapter-operation:ordinary-create-candidate-mismatch');
      } else if (!enhanced && JSON.stringify(saved) !== JSON.stringify(candidate))
        throw new Error('native-chapter-operation:ordinary-candidate-mismatch');
      const params = {
        chapterId: candidate.chapterId,
        runId: candidate.runId,
        candidate: candidate.candidate,
        ...(enhanced ? { nativeEnhanced: enhanced } : {}),
        ...(candidate.storyDecisions?.length ? { storyDecisions: candidate.storyDecisions } : {}),
        ...(createPlan ? { createPlan, episodeId } : {}),
      };
      const earlier = snapshot.artifacts.native_manual_pre_extraction_landing as
        | { candidate?: unknown; result?: ToolResult }
        | undefined;
      const priorEnhanced = earlier?.result?.metadata?.nativeEnhancedChapter as
        | {
            ref: PiNativeEnhancedGoalRef;
            candidateSha256: string;
          }
        | undefined;
      if (!enhanced && !priorEnhanced && !control?.manual && earlier?.result) {
        if (JSON.stringify(earlier.candidate) !== JSON.stringify(candidate))
          throw new Error('native-ordinary-chapter-earlier-candidate-mismatch');
        if (
          earlier.result.metadata?.type !== 'workbench-chapter-landed' ||
          earlier.result.metadata.applied !== true
        )
          throw new Error('native-ordinary-chapter-earlier-receipt-unavailable');
        if (nativeDialogue?.readNativeOperationSourceReceipts) {
          const disposition = earlier.result.metadata.nativeLeafDisposition as
            | {
                status?: unknown;
                evidence?: {
                  operation?: PiNativeOperationRef;
                  occurrenceKey?: unknown;
                  paramsHash?: unknown;
                };
              }
            | undefined;
          const evidence = disposition?.evidence;
          if (
            disposition?.status !== 'confirmed' ||
            !evidence?.operation ||
            evidence.operation.projectPath !== session.projectPath
          )
            throw new Error('native-ordinary-chapter-earlier-receipt-unavailable');
          const receipts = await nativeDialogue.readNativeOperationSourceReceipts({
            operation: evidence.operation,
          });
          if (
            !receipts.some(
              (receipt) =>
                receipt.toolId === 'accept_chapter_candidate' &&
                (evidence.occurrenceKey === undefined ||
                  receipt.occurrenceKey === evidence.occurrenceKey) &&
                (evidence.paramsHash === undefined || receipt.paramsHash === evidence.paramsHash),
            )
          )
            throw new Error('native-ordinary-chapter-earlier-receipt-unavailable');
        }
        return earlier.result;
      }
      if (
        !(await runtime.qualifyChapterLanding(
          sessionId,
          original,
          candidate.chapterId,
          !!createPlan,
        ))
      )
        throw new Error('native-chapter-operation:execution-required');
      if (!enhanced && earlier?.result && priorEnhanced) {
        if (JSON.stringify(earlier.candidate) !== JSON.stringify(candidate))
          throw new Error('native-enhanced-chapter-earlier-candidate-mismatch');
        const checked = await nativeDialogue!.readNativeEnhancedChapterPublication!({
          ...priorEnhanced,
          receipt: JSON.parse(JSON.stringify(earlier.result)),
        });
        if (checked.status !== 'confirmed')
          throw new Error('native-enhanced-chapter-earlier-receipt-unavailable');
        return earlier.result;
      }
      if (control?.manual && earlier && !enhanced) {
        if (
          JSON.stringify(earlier.candidate) !== JSON.stringify(candidate) ||
          !nativeDialogue?.readNativeManualChapterLanding
        )
          throw new Error('native-manual-chapter-earlier-candidate-mismatch');
        await chapterOperations.get(sessionId)?.checkpointOperation();
        const receipt = await nativeDialogue.readNativeManualChapterLanding({
          author: control.manual,
          params,
        });
        if (
          !receipt ||
          !earlier.result ||
          earlier.result.metadata?.type !== 'workbench-chapter-landed' ||
          earlier.result.metadata.applied !== true
        )
          throw new Error('native-manual-chapter-earlier-receipt-unavailable');
        return earlier.result;
      }
      return runtime.runChapterAuthorAction(
        sessionId,
        params,
        async () =>
          executeRemoteTool('accept_chapter_candidate', params, {
            projectPath: session.projectPath,
            sessionId,
            abort,
            ...('kind' in original ? {} : { nativeTurnReference: original }),
          }),
        enhanced ? `enhanced-land:${enhanced.candidateSha256}` : 'ordinary-land',
      );
    },

    async prepareChapterOperation(sessionId, artifacts, control) {
      const session = getSession(sessionId);
      if (!session) throw new Error('native-chapter-operation:session-unavailable');
      const ports = await requireNativeDialogue(session.projectPath, []);
      chapterOperations.set(
        sessionId,
        createNativeChapterOperation({
          ports,
          projectPath: session.projectPath,
          parentSessionId: sessionId,
          artifacts,
          control,
          resuming: false,
        }),
      );
      chapterOperationControls.set(sessionId, control);
    },
  };
}

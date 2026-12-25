import { executeChapterWorkflow } from '../../tool/write-chapter';
import type { ChapterAcceptArtifact } from '@closure/shared-contracts';
import { resumeManualDerivedChapterChain } from './chapterChainPostWriteRuntime';
import type { ToolResult } from '../../types';
import { getSession } from '../../agent/session';
import { WRITER_OUTPUT_KEY, isWriterOutputIncomplete } from '../../nodes/writer-node';
import { type RunSnapshot } from '../../contracts/run';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterManualOps(
  ctx: WorkflowRuntimeContext,
): Pick<WorkflowRuntime, 'publishManualChapterQuestion' | 'runManualChapter'> {
  const { nativeDialogue, chapterCheckpointClaims, questionChannel, runtime } = ctx;

  return {
    async publishManualChapterQuestion(input) {
      if (!nativeDialogue?.publishNativeManualChapterQuestion)
        throw new Error('native-manual-chapter-question-port-unavailable');
      await nativeDialogue.publishNativeManualChapterQuestion(input);
    },

    async runManualChapter(view, abort, assertAssociation, emitChainEvent, resumeExisting) {
      const session = getSession(view.author.operation.sessionId);
      if (
        !session ||
        session.projectPath !== view.author.operation.projectPath ||
        !nativeDialogue?.readNativeManualChapter ||
        !nativeDialogue.createNativeChapterSourceValidator
      )
        throw new Error('native-manual-chapter-owner-unavailable');
      const actual = await nativeDialogue.readNativeManualChapter({ author: view.author });
      if ((actual.checkpoint && !resumeExisting) || actual.cancelled || actual.result)
        return {
          title: 'manual chapter',
          output: '原任务已有原生检查点或终态，已保留完整候选；不会自动重复整章。',
          metadata: {
            type: 'workbench-chapter-recovery',
            manualAuthor: actual.author,
            checkpoint: actual.checkpoint?.ref,
            effectStatus: 'unverified',
          },
        };
      const validator = await nativeDialogue.createNativeChapterSourceValidator({
        projectPath: session.projectPath,
        operation: actual.author.operation,
      });
      const validateSource = async () => {
        abort.throwIfAborted();
        assertAssociation();
        await validator.validateSource();
        abort.throwIfAborted();
        assertAssociation();
      };
      await validateSource();
      await runtime.refreshWorkbenchAuthority(session.id);
      if (resumeExisting) {
        const saved = actual.checkpoint?.snapshot as RunSnapshot | undefined;
        if (!saved || saved.status !== 'paused' || !chapterCheckpointClaims.has(session.id))
          throw new Error('native-chapter-resume-claim-required');
        if (isWriterOutputIncomplete(saved.artifacts[WRITER_OUTPUT_KEY])) {
          return executeChapterWorkflow(
            {
              ...actual.request,
              sceneIds: actual.request.sceneIds ? [...actual.request.sceneIds] : undefined,
            },
            {
              sessionId: session.id,
              projectPath: session.projectPath,
              abort,
              skillExecutor: runtime,
              questionChannel,
              nativeTurnReference: actual.author.operation,
              manualChapter: { author: actual.author, basis: actual.basis, validateSource },
              ...(emitChainEvent ? { emitChainEvent } : {}),
            },
          );
        }
        const landing = saved?.artifacts.native_manual_pre_extraction_landing as
          | {
              candidate?: ChapterAcceptArtifact;
              result?: ToolResult;
            }
          | undefined;
        const candidate = landing?.candidate;
        if (
          !saved ||
          saved.status !== 'paused' ||
          !candidate ||
          JSON.stringify(candidate) !== JSON.stringify(saved.artifacts.chapter_accept) ||
          !(await runtime.qualifyChapterLanding(
            session.id,
            actual.author,
            candidate.chapterId,
            !!actual.createPlan,
          ))
        )
          throw new Error('native-chapter-derived-continuation-required');
        const receipt = await nativeDialogue.readNativeManualChapterLanding?.({
          author: actual.author,
          params: {
            chapterId: candidate.chapterId,
            runId: candidate.runId,
            candidate: candidate.candidate,
            ...(candidate.storyDecisions?.length
              ? { storyDecisions: candidate.storyDecisions }
              : {}),
            ...(actual.createPlan
              ? { createPlan: actual.createPlan, episodeId: actual.request.episodeId }
              : {}),
          },
        });
        if (
          !receipt ||
          landing.result?.metadata?.type !== 'workbench-chapter-landed' ||
          landing.result.metadata.applied !== true
        )
          throw new Error('native-chapter-derived-body-receipt-required');
        return resumeManualDerivedChapterChain({
          runtime,
          sessionId: session.id,
          nativeOperation: { manual: actual.author, basis: actual.basis, validateSource },
          landingResult: landing.result,
          abort,
          emitChainEvent,
        });
      }
      return executeChapterWorkflow(
        {
          ...actual.request,
          sceneIds: actual.request.sceneIds ? [...actual.request.sceneIds] : undefined,
        },
        {
          sessionId: session.id,
          projectPath: session.projectPath,
          abort,
          skillExecutor: runtime,
          questionChannel,
          nativeTurnReference: actual.author.operation,
          manualChapter: { author: actual.author, basis: actual.basis, validateSource },
          ...(emitChainEvent ? { emitChainEvent } : {}),
        },
      );
    },
  };
}

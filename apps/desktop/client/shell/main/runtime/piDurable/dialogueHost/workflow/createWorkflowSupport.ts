import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from '../tools/createToolsAndProjection';
import { createSessionForkAndPlans } from './sessionForkAndPlans';
import { createSourceUpdateResumeAndPublish } from './sourceUpdateResumeAndPublish';
import { createEnhancedDocSummary } from './enhancedDocSummary';
import { createEnhancedWorldConsumer } from './enhancedWorldConsumer';
import { createCompletedRootReadWitness } from './completedRootReadWitness';
import { createQuestionOperationBinding } from './questionOperationBinding';
import { createHostReadContextQuestions } from './readContextQuestions';
import { createReadSourceUpdatePublicationTx } from './readSourceUpdatePublicationTx';
import { createReadSourceUpdatePublication } from './readSourceUpdatePublication';
import { createResearchManifestAndRecall } from './researchManifestAndRecall';
import { createAtlasSyncHelpers } from './atlasSyncHelpers';

export function createHostWorkflowSupport({
  kernel,
  enhanced,
  tools,
}: {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
  tools: HostToolsAndProjection;
}) {
  const { forkNativeSession, assertDiscussionBudgetReadyInTx, discussionPlans } =
    createSessionForkAndPlans(kernel, enhanced);
  const sourceUpdate = createSourceUpdateResumeAndPublish(kernel, enhanced);
  const docSummary = createEnhancedDocSummary(kernel, enhanced);
  const buildEnhancedWorldConsumer = createEnhancedWorldConsumer(kernel, enhanced, {
    sourceUpdateValidate: sourceUpdate.sourceUpdateValidate,
    sourceUpdatePublish: sourceUpdate.sourceUpdatePublish,
  });
  const completedRootWitness = createCompletedRootReadWitness(kernel, enhanced);
  const questionBinding = createQuestionOperationBinding(kernel, enhanced, { discussionPlans });
  const readContextQuestions = createHostReadContextQuestions(kernel, enhanced, {
    ...completedRootWitness,
    ...questionBinding,
  });
  const readPublicationInTx = createReadSourceUpdatePublicationTx(kernel, enhanced);
  const readSourceUpdatePublication = createReadSourceUpdatePublication(kernel, enhanced, {
    readQuestionOperationBindingInTx: questionBinding.readQuestionOperationBindingInTx,
    readContextQuestions,
    readPublicationInTx,
  });
  const research = createResearchManifestAndRecall(kernel, enhanced, { readContextQuestions });
  const atlasSync = createAtlasSyncHelpers(kernel, enhanced, tools, {
    readSourceUpdatePublication,
    readContextQuestions,
  });

  kernel.late.assertDiscussionBudgetReadyInTx = assertDiscussionBudgetReadyInTx;
  kernel.late.discussionPlans = discussionPlans;
  kernel.late.summaryOccurrenceInTx = docSummary.summaryOccurrenceInTx;

  return {
    forkNativeSession,
    discussionPlans,
    sourceUpdateResumePlanInTx: sourceUpdate.sourceUpdateResumePlanInTx,
    sourceUpdateResumeIntents: sourceUpdate.sourceUpdateResumeIntents,
    installSourceUpdateResumeWriter: sourceUpdate.installSourceUpdateResumeWriter,
    sourceUpdateValidate: sourceUpdate.sourceUpdateValidate,
    readSourceUpdateAxisCompletions: sourceUpdate.readSourceUpdateAxisCompletions,
    readSourceUpdatePublication,
    assertSourceUpdateRecoveryInTx: sourceUpdate.assertSourceUpdateRecoveryInTx,
    sourceUpdateRecoveryIntents: sourceUpdate.sourceUpdateRecoveryIntents,
    installSourceUpdateRecoveryWriter: sourceUpdate.installSourceUpdateRecoveryWriter,
    sourceUpdatePublish: sourceUpdate.sourceUpdatePublish,
    summaryBindingHash: docSummary.summaryBindingHash,
    summaryOccurrenceInTx: docSummary.summaryOccurrenceInTx,
    prepareNativeDocSummaryContext: docSummary.prepareNativeDocSummaryContext,
    buildEnhancedSummaryConsumer: docSummary.buildEnhancedSummaryConsumer,
    routeNativeDocSummary: docSummary.routeNativeDocSummary,
    buildEnhancedWorldConsumer,
    readQuestionOperationBindingInTx: questionBinding.readQuestionOperationBindingInTx,
    readContextQuestions,
    researchReadGuards: research.researchReadGuards,
    captureResearchManifest: research.captureResearchManifest,
    withCurrentRecallReadSet: research.withCurrentRecallReadSet,
    currentRecallReadSetOwner: research.currentRecallReadSetOwner,
    atlasSyncHeld: atlasSync.atlasSyncHeld,
    atlasSyncLive: atlasSync.atlasSyncLive,
    atlasSyncSource: atlasSync.atlasSyncSource,
  };
}

export type HostWorkflowSupport = ReturnType<typeof createHostWorkflowSupport>;

import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import { createDocParserAndImageAuth } from './docParserAndImageAuth';
import { createAtlasStepAndSettlement } from './atlasStepAndSettlement';
import { createAtlasOperationExecution } from './atlasOperationExecution';
import { createAuthorSourceQualification } from './authorSourceQualification';
import { createToolProposalStaging } from './toolProposalStaging';
import { createToolRegistrationBuilder } from './toolRegistrationBuilder';
import { createMcpAndToolPolicyGuards } from './mcpAndToolPolicyGuards';
import { createGenerationBeforeRequestHook } from './generationBeforeRequestHook';
import { createEnsureToolsRegistration } from './ensureToolsRegistration';
import { createTurnProjection } from './turnProjection';
import { createHistorySeeding } from './historySeeding';

export function createHostToolsAndProjection({
  kernel,
  enhanced,
}: {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
}) {
  const docAuth = createDocParserAndImageAuth(kernel);
  const atlasStep = createAtlasStepAndSettlement(kernel, enhanced, docAuth);
  const atlasExec = createAtlasOperationExecution(kernel, enhanced, atlasStep);
  const authorQual = createAuthorSourceQualification(kernel);
  const stageNativeToolProposal = createToolProposalStaging(kernel, authorQual);
  const buildToolRegistration = createToolRegistrationBuilder(kernel, enhanced, {
    atlasStep,
    atlasExec,
    docAuth,
    resolveSourceOccurrence: authorQual.resolveSourceOccurrence,
    stageNativeToolProposal,
  });
  const guards = createMcpAndToolPolicyGuards(kernel, { buildToolRegistration });
  const createBeforeRequest = createGenerationBeforeRequestHook(kernel, enhanced, {
    stepRequestStartMs: atlasStep.stepRequestStartMs,
    guards,
  });
  const ensureTools = createEnsureToolsRegistration(kernel, {
    buildToolRegistration,
    guards,
    createBeforeRequest,
  });
  const projection = createTurnProjection(kernel, enhanced, {
    stepRequestStartMs: atlasStep.stepRequestStartMs,
  });
  const history = createHistorySeeding(kernel, enhanced);

  kernel.late.qualifyNativeAuthorSourceInTx = authorQual.qualifyNativeAuthorSourceInTx;

  return {
    stepRequestStartMs: atlasStep.stepRequestStartMs,
    resolveAtlasBusinessParentInTx: atlasStep.resolveAtlasBusinessParentInTx,
    captureAtlasStepInTx: atlasStep.captureAtlasStepInTx,
    findAtlasOuterForCallInTx: atlasStep.findAtlasOuterForCallInTx,
    heldAtlasInstallation: atlasStep.heldAtlasInstallation,
    readHeldAtlasOperationSettlementInternal: atlasStep.readHeldAtlasOperationSettlementInternal,
    documentWorkIdentity: docAuth.documentWorkIdentity,
    assertDocumentOwnerCurrent: docAuth.assertDocumentOwnerCurrent,
    qualifyImageCaller: docAuth.qualifyImageCaller,
    qualifyImageOwner: docAuth.qualifyImageOwner,
    registerDocumentParser: docAuth.registerDocumentParser,
    drainDocumentParser: docAuth.drainDocumentParser,
    admitDocumentParserStateRead: docAuth.admitDocumentParserStateRead,
    getDocumentParseIndexResources: docAuth.getDocumentParseIndexResources,
    documentParseIndexRead: docAuth.documentParseIndexRead,
    buildToolRegistration,
    nativeMcpCatalog: guards.nativeMcpCatalog,
    nativeMcpToolSpec: guards.nativeMcpToolSpec,
    partitionNativeMcpTools: guards.partitionNativeMcpTools,
    ensureTools,
    issueAuthority: projection.issueAuthority,
    projectAssistantUsage: projection.projectAssistantUsage,
    projectionModelRef: projection.projectionModelRef,
    startProjection: projection.startProjection,
    ZERO_COST: history.ZERO_COST,
    nativeUserContent: history.nativeUserContent,
    seedHistoryIfMissing: history.seedHistoryIfMissing,
  };
}

export type HostToolsAndProjection = ReturnType<typeof createHostToolsAndProjection>;

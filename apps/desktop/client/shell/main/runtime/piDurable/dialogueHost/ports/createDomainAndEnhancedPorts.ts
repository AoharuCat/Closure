import type { DialogueHostAllPorts } from '../types/publicContracts';
import type { CorePortKeys } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/ports/corePortKeys';
import type { DomainPortsDeps } from './domainPortsDeps';
import { createResearchAndAtlasPorts } from './researchAndAtlasPorts';
import { createWorkbenchTaskViewPort } from './workbenchTaskViewPort';
import { createManualChapterPrepareAndReadPorts } from './manualChapterPrepareAndReadPorts';
import { createManualChapterQuestionAndFinishPorts } from './manualChapterQuestionAndFinishPorts';
import { createSourceUpdatePrepareAndReconcilePorts } from './sourceUpdatePrepareAndReconcilePorts';
import { createSourceUpdateStartPort } from './sourceUpdateStartPort';
import { createChapterCheckpointAndOpReadPorts } from './chapterCheckpointAndOpReadPorts';
import { createOperationAssistantAndReceiptReadPorts } from './operationAssistantAndReceiptReadPorts';
import { createEnhancedGoalResolvePorts } from './enhancedGoalResolvePorts';
import { createEnhancedChapterPorts } from './enhancedChapterPorts';
import { createEnhancedGoalOrchestratorPort } from './enhancedGoalOrchestrator';
import { createEnhancedDecisionPort } from './enhancedDecisionPort';
import { createEnhancedGoalControlPorts } from './enhancedGoalControlPorts';

export function createHostDomainAndEnhancedPorts(
  deps: DomainPortsDeps,
): Omit<DialogueHostAllPorts, CorePortKeys> {
  return {
    ...createResearchAndAtlasPorts(deps),
    ...createWorkbenchTaskViewPort(deps),
    ...createManualChapterPrepareAndReadPorts(deps),
    ...createManualChapterQuestionAndFinishPorts(deps),
    ...createSourceUpdatePrepareAndReconcilePorts(deps),
    ...createSourceUpdateStartPort(deps),
    ...createChapterCheckpointAndOpReadPorts(deps),
    ...createOperationAssistantAndReceiptReadPorts(deps),
    ...createEnhancedGoalResolvePorts(deps),
    ...createEnhancedChapterPorts(deps),
    ...createEnhancedGoalOrchestratorPort(deps),
    ...createEnhancedDecisionPort(deps),
    ...createEnhancedGoalControlPorts(deps),
  };
}

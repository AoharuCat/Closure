/**
 * Closure Durable Dialogue Host — Public Facade & Modular Assembly
 *
 * Preserves 100% of the historical `dialogueHost.ts` public surface while
 * delegating implementation across strictly acyclic submodules under
 * `./dialogueHost/{types,guards,readSelectors,kernel,support,tools,turn,workflow,ports,facade}/`.
 */

import type {
  ClosureDialogueHost,
  ClosureDialogueHostOptions,
  DialogueHostAllPorts,
} from './dialogueHost/types/publicContracts';
import { createHostKernel } from './dialogueHost/kernel/kernelSessionMappings';
import { createHostEnhancedAndChapterSupport } from './dialogueHost/support/createEnhancedAndChapterSupport';
import { createHostToolsAndProjection } from './dialogueHost/tools/createToolsAndProjection';
import { createHostTurnEngine } from './dialogueHost/turn/createTurnEngine';
import { createHostWorkflowSupport } from './dialogueHost/workflow/createWorkflowSupport';
import { createHostDomainAndEnhancedPorts } from './dialogueHost/ports/createDomainAndEnhancedPorts';
import { createHostCorePorts } from './dialogueHost/ports/createCorePorts';
import { createHostFacadeAndMcp } from './dialogueHost/facade/createFacadeAndMcp';

// ── Re-exported Public Types & Contracts ────────────────────────────────────
export type {
  ClosureDialogueHostOptions,
  ClosureDialogueMcpLane,
  ClosureMcpConnectSummary,
  SynchronousRecallConsumer,
  RecallReadSetItem,
  PiNativeSourceUpdatePublicationInput,
  PiNativeSourceUpdatePublication,
  NativeSourceUpdatePublicationPorts,
  ClosureDialogueHost,
} from './dialogueHost/types/publicContracts';
export type { TurnOutcome } from './dialogueHost/types/internalHostState';
export type { AdmittedTurnFacts } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/guards/admittedTurnFacts';

// ── Re-exported Pure Guards & Owner Identity Helpers ────────────────────────
export { evaluateAdmittedTurnFacts } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/guards/admittedTurnFacts';
export {
  closureDialogueOwnerId,
  isNativeChapterChainLiveInProcess,
} from './dialogueHost/types/ownerGuards';

// ── Re-exported Detached & Transactional Owner-Read Selectors ───────────────
export {
  readNativeChapterAcceptedInputFromSnapshot,
  readNativeChapterAcceptedInputDetached,
  readNativeSourceUpdateOperationUsageDetached,
  readNativeArcOwnerSourcesInTx,
  readNativeAtlasOwnerSourcesInTx,
} from './dialogueHost/readSelectors/detachedOwnerReaders';
export { readNativeSourceUpdateAxisCompletionsDetached } from './dialogueHost/readSelectors/detachedAxisCompletionsReader';

// ── Durable Dialogue Host Factory ───────────────────────────────────────────
/**
 * Opens a project-scoped Closure durable dialogue host instance.
 *
 * Architectural invariants preserved across the modular split:
 * - All mutable host-wide lifecycle variables live on `kernel.mutable` and are
 *   always read/written by property reference (never destructured by value).
 * - All forward cross-slice references live on `kernel.late` and are
 *   synchronously populated below before returning the host.
 * - `ports` merges domain/enhanced ports and core execution ports into a single
 *   shared object assigned to `kernel.late.ports` prior to `retainEnhancedRun`
 *   wrapping in `createHostFacadeAndMcp`, preserving identical call interception.
 */
export async function openClosureDialogueHost(
  options: ClosureDialogueHostOptions,
): Promise<ClosureDialogueHost> {
  const kernel = createHostKernel(options);
  const enhanced = createHostEnhancedAndChapterSupport({ kernel });
  const tools = createHostToolsAndProjection({ kernel, enhanced });
  const turnEngine = createHostTurnEngine({ kernel, enhanced, tools });
  const workflow = createHostWorkflowSupport({ kernel, enhanced, tools });

  const domainPorts = createHostDomainAndEnhancedPorts({
    kernel,
    enhanced,
    tools,
    turnEngine,
    workflow,
  });
  const corePorts = createHostCorePorts({ kernel, enhanced, tools, turnEngine, workflow });
  const ports: DialogueHostAllPorts = {
    ...domainPorts,
    ...corePorts,
  };
  kernel.late.ports = ports;

  return createHostFacadeAndMcp({ kernel, enhanced, tools, workflow, ports });
}

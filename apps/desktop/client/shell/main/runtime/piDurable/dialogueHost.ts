/**
 * Closure Durable Dialogue Host — Public Facade & Modular Assembly
 *
 * This module preserves 100% of the historical `dialogueHost.ts` public surface
 * (types, interfaces, detached/transactional owner-read selectors, and
 * `openClosureDialogueHost`) while delegating implementation across 10 cohesive,
 * strictly acyclic submodules under `./dialogueHost/`:
 *
 * 1. `./dialogueHost/typesAndGuards`
 *    - Public host option/lane/publication/outcome contracts (`ClosureDialogueHostOptions`,
 *      `ClosureDialogueHost`, `ClosureDialogueMcpLane`, `ClosureMcpConnectSummary`,
 *      `SynchronousRecallConsumer`, `RecallReadSetItem`, `PiNativeSourceUpdatePublication*`,
 *      `NativeSourceUpdatePublicationPorts`, `AdmittedTurnFacts`, `TurnOutcome`).
 *    - Shared internal host state/control types (`ProjectHostState`, `NativeTurnControls`,
 *      `TurnToolVisibility`, `TurnToolErrorPolicy`, `ConfiguredOrigin`, `NativeOwnerReadContext`,
 *      `DialogueHostAllPorts`) and pure deterministic guards (`evaluateAdmittedTurnFacts`,
 *      `closureDialogueOwnerId`, `isNativeChapterChainLiveInProcess`, etc.).
 *
 * 2. `./dialogueHost/ownerReadSelectors`
 *    - Stateless/transactional owner-read selectors (`createNativeOwnerReadSelectors`,
 *      `createDetachedOwnerReadContext`) and detached/tx source & completion readers
 *      (`readNativeChapterAcceptedInputFromSnapshot`, `readNativeChapterAcceptedInputDetached`,
 *      `readNativeSourceUpdateOperationUsageDetached`,
 *      `readNativeSourceUpdateAxisCompletionsDetached`,
 *      `readNativeArcOwnerSourcesInTx`, `readNativeAtlasOwnerSourcesInTx`).
 *
 * 3. `./dialogueHost/hostKernel`
 *    - Shared `mutable` host lifecycle reference state (`HostMutableState` — never
 *      destructured by value across modules) and `late` forward-binding slots
 *      (`HostLateBindings`, populated synchronously during host construction before any
 *      async callback executes).
 *    - Core runtime bootstrap (`ensureHost`, `cardRunTask`), project/session mapping,
 *      owner-read bindings, and branch budget helpers.
 *
 * 4. `./dialogueHost/hostEnhancedAndChapterSupport`
 *    - Enhanced dialogue conversation service, safety-refusal detection, preflight
 *      content-rating context collection & preparation, enhanced research/activity
 *      restoration, chapter author continuation witnesses & checkpoints, configured
 *      role calls (`selectedRoleCall`, `runOperationTool`), and original-request bookends.
 *
 * 5. `./dialogueHost/hostToolsAndProjection`
 *    - Atlas step/parent qualification, document parser & image caller qualification,
 *      agent tool registration & dynamic MCP tool visibility refresh (`ensureTools`,
 *      `buildToolRegistration`, `publishPreparedContextUsage`), authority issuance,
 *      projection startup, and history seeding.
 *
 * 6. `./dialogueHost/hostTurnEngine`
 *    - Thinking-level mapping, turn assignment hashing, run-budget & follow-up
 *      resolution, core `executeTurn` / `finishNativeTurn` loop, assistant entry
 *      views, and durable card-run ledger helpers.
 *
 * 7. `./dialogueHost/hostWorkflowSupport`
 *    - Session forking (`forkNativeSession`), workbench `discussionPlans`, source-update
 *      recovery/resume & publication readers, doc-summary routing, enhanced world/summary
 *      consumers, read-context questions, research manifests, recall read-sets, and
 *      atlas-sync state helpers.
 *
 * 8. `./dialogueHost/hostDomainAndEnhancedPorts`
 *    - Domain & enhanced-generation half of `ClosureDialogueHost['ports']` (enhanced
 *      research/dialogue restore, atlas sync, research manifest, workbench views,
 *      manual chapter & read-context Q&A, source update, chapter checkpoints, and
 *      enhanced goals/decisions/content-ratings).
 *
 * 9. `./dialogueHost/hostCorePorts`
 *    - Core execution half of `ClosureDialogueHost['ports']` (operation usage/root/oneshot,
 *      session history/fork/compaction, `runNativeTurn`/`Child`/`OneShot`/`Card`,
 *      card sealing/cancellation, external turn recording, model support probes, and
 *      deep-inquiry sister-network dispatch).
 *
 * 10. `./dialogueHost/hostFacadeAndMcp`
 *     - `McpProjectService` lifecycle, `retainEnhancedRun` port wrappers, `mcp` lane
 *       implementation, public `ClosureDialogueHost` facade methods, and strict `close()`.
 */

import type {
  ClosureDialogueHost,
  ClosureDialogueHostOptions,
  DialogueHostAllPorts,
} from './dialogueHost/typesAndGuards';
import { createHostKernel } from './dialogueHost/hostKernel';
import { createHostEnhancedAndChapterSupport } from './dialogueHost/hostEnhancedAndChapterSupport';
import { createHostToolsAndProjection } from './dialogueHost/hostToolsAndProjection';
import { createHostTurnEngine } from './dialogueHost/hostTurnEngine';
import { createHostWorkflowSupport } from './dialogueHost/hostWorkflowSupport';
import { createHostDomainAndEnhancedPorts } from './dialogueHost/hostDomainAndEnhancedPorts';
import { createHostCorePorts } from './dialogueHost/hostCorePorts';
import { createHostFacadeAndMcp } from './dialogueHost/hostFacadeAndMcp';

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
  AdmittedTurnFacts,
  TurnOutcome,
} from './dialogueHost/typesAndGuards';

// ── Re-exported Pure Guards & Owner Identity Helpers ────────────────────────
export {
  evaluateAdmittedTurnFacts,
  closureDialogueOwnerId,
  isNativeChapterChainLiveInProcess,
} from './dialogueHost/typesAndGuards';

// ── Re-exported Detached & Transactional Owner-Read Selectors ───────────────
export {
  readNativeChapterAcceptedInputFromSnapshot,
  readNativeChapterAcceptedInputDetached,
  readNativeSourceUpdateOperationUsageDetached,
  readNativeSourceUpdateAxisCompletionsDetached,
  readNativeArcOwnerSourcesInTx,
  readNativeAtlasOwnerSourcesInTx,
} from './dialogueHost/ownerReadSelectors';

// ── Durable Dialogue Host Factory ───────────────────────────────────────────
/**
 * Opens a project-scoped Closure durable dialogue host instance.
 *
 * Architectural invariants preserved across the modular split:
 * - All mutable host-wide lifecycle variables (`state`, `opening`, `closing`,
 *   `restoreOwner`, `researchLane`, `codeModeLayerRef`, document-parser state,
 *   `nativeForkMappingHookInstalled`, and `hostLiveChecks`) live on `kernel.mutable`
 *   and are always read/written by property reference (never destructured by value).
 * - All forward cross-slice references (`executeTurn`, `ports`, `discussionPlans`,
 *   enhanced goal controllers, chapter author continuation witnesses, etc.) live on
 *   `kernel.late` and are synchronously populated below before returning the host.
 * - `ports` merges domain/enhanced ports and core execution ports into a single
 *   shared object assigned to `kernel.late.ports` prior to `retainEnhancedRun`
 *   wrapping in `createHostFacadeAndMcp`, preserving identical call interception.
 *
 * @param options Project path, model/gateway handles, and optional runtime seams.
 * @returns Fully wired `ClosureDialogueHost` facade with identical runtime semantics.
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

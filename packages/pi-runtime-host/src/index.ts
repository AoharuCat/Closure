/**
 * `@closure/pi-runtime-host` — Layer 3 Pi Durable kernel, LCM, CodeMode, MCP,
 * CLI bridges, model gateway, OAuth/auth, and local inference runtime host.
 *
 * ZERO Electron imports (BS Mode 2 pure Node.js compatible).
 * Prefer explicit subpath imports (`@closure/pi-runtime-host/<rel-path>`) for tree-shaking.
 */

export * from './runtime/lcm';
export * from './runtime/chatgptPlan';
export * from './runtime/codeMode';
export * from './mcp';
export { BetterSqliteAdapter, InactiveTransactionError } from './runtime/piDurable/sqliteAdapter';
export {
  CLOSURE_PI_HOST_SCHEMA_VERSION,
  applyClosurePiHostSchema,
} from './runtime/piDurable/hostSchema';
export {
  OwnerFence,
  OwnerRejectedError,
  FenceViolationError,
} from './runtime/piDurable/ownerFence';
export {
  HostFactBuffer,
  currentCommitSeq,
  entriesAtCommitSeq,
} from './runtime/piDurable/hostFacts';
export { openClosurePiStorage, ClosurePiStorageOpenError } from './runtime/piDurable/storage';
export {
  PiGatewayServices,
  ModelAdmissionDeniedError,
  LeafOccurrenceConflictError,
  LeafAuthorityRefusedError,
  LeafDispatchRefusedError,
  EvidenceRejectedError,
} from './runtime/piDurable/gatewayServices';
export { wrapModelsForAdmission } from './runtime/piDurable/models';
export { PiDomainGate, PiSubmissionConflictError } from './runtime/piDurable/boundary';
export { PiStalePlacementError, PiCompactionTracker } from './runtime/piDurable/compaction';
export {
  ClosurePiAuthority,
  PiAdmissionAuthorityError,
  newDecisionId,
} from './runtime/piDurable/authority';
export {
  openClosurePiDurableRuntime,
  CLOSURE_KERNEL_EXTENSION_NAME,
} from './runtime/piDurable/factory';
export {
  ModelResolutionError,
  enrichSlotAssignment,
  resolveDefaultNativeModelRef,
  resolveEmbeddingModel,
  resolveModel,
  resolveRerankModel,
  resolveSummaryModel,
} from './runtime/modelGateway/modelResolution';

// ── MR-3 D1：pi-durable 正式内核公开出口（唯一装配点 = factory）──
//
// 消费面纪律（module-boundaries）：shell 持 DB/凭据/进程；agent/UI 只经
// `@orison/shared-contracts` 的 JSON DTO 消费五接缝类型，不 import 本目录。

export { BetterSqliteAdapter, InactiveTransactionError } from './sqliteAdapter';
export type {
  AfterCommitHook,
  BeforeCommitHook,
  BetterSqliteAdapterOptions,
  BetterSqliteTransactionContext,
  CommitFaultInjector,
  CommitPhaseFaultInjector,
  CriticalFailureHook,
  FenceGuardHook,
  RollbackHook,
  RollbackPhase,
} from './sqliteAdapter';
export { CLOSURE_PI_HOST_SCHEMA_VERSION, applyClosurePiHostSchema } from './hostSchema';
export { OwnerFence, OwnerRejectedError, FenceViolationError } from './ownerFence';
export type { OwnerFenceOptions, OwnerLease } from './ownerFence';
export { HostFactBuffer, currentCommitSeq, entriesAtCommitSeq } from './hostFacts';
export type { CommitSeqEntryRow, HostFactAssertion, HostFactStatement } from './hostFacts';
export { openClosurePiStorage, ClosurePiStorageOpenError } from './storage';
export type {
  ClosurePiStorageFailureReason,
  ClosurePiStorageHandle,
  ClosurePiStorageOptions,
} from './storage';
export {
  PiGatewayServices,
  ModelAdmissionDeniedError,
  LeafOccurrenceConflictError,
  LeafAuthorityRefusedError,
  LeafDispatchRefusedError,
  EvidenceRejectedError,
} from './gatewayServices';
export type {
  AttemptUsage,
  BeginLeafOccurrenceInput,
  GatewayServicesOptions,
  LeafOccurrenceBeginResult,
  ModelAttemptAdmission,
  SettleLeafInput,
} from './gatewayServices';
export { wrapModelsForAdmission } from './models';
export {
  buildAttemptRunBudgetHoldJson,
  buildDynamicLeaseAttemptHoldJson,
  computeDynamicLeaseRequestAmount,
  computeRunBudgetRequestAmount,
  parseAttemptRunBudgetHold,
  parseRunBudgetBindingBlock,
} from './runBudget';
export type { WrappedModels } from './models';
export { PiDomainGate, PiSubmissionConflictError } from './boundary';
export type { DomainBoundaryPolicy, DomainGateOptions } from './boundary';
export { PiStalePlacementError, PiCompactionTracker } from './compaction';
export type {
  PiCompactionMatchRef,
  PiCompactionStaging,
  PiPlacementQualification,
  PiStalePlacementReason,
} from './compaction';
export { ClosurePiAuthority, PiAdmissionAuthorityError, newDecisionId } from './authority';
export type { ClosurePiAuthorityOptions, PiAuthorityCheckSpec } from './authority';
export { openClosurePiDurableRuntime, CLOSURE_KERNEL_EXTENSION_NAME } from './factory';
export type { ClosurePiDurableOptions, ClosurePiDurableRuntime } from './factory';
export { openClosureDialogueHost } from './dialogueHost';
export type { ClosureDialogueHost, ClosureDialogueHostOptions } from './dialogueHost';
export {
  adoptGlobalMaterialOwner,
  bootstrapGlobalMaterialOwner,
  captureGlobalMaterialLegacyAdoptionQualification,
  captureGlobalMaterialBootstrapQualification,
  closeAllGlobalMaterialOwners,
  readGlobalMaterialOwnerBinding,
  globalMaterialOwnerDbPath,
  openGlobalMaterialOwner,
  resolveGlobalMaterialRoots,
} from './globalMaterialOwner';
export type {
  CapturedGlobalMaterialAuthorization,
  GlobalMaterialBootstrapQualification,
  GlobalMaterialCloseReceipt,
  GlobalMaterialLegacyAdoptionQualification,
  GlobalMaterialOwnerOptions,
  GlobalMaterialOwnerRuntime,
  GlobalMaterialRoots,
} from './globalMaterialOwner';

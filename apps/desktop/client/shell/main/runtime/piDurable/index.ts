// ── MR-3 D1：pi-durable 正式内核公开出口（唯一装配点 = factory）──
//
// 消费面纪律（module-boundaries）：shell 持 DB/凭据/进程；agent/UI 只经
// `@orison/shared-contracts` 的 JSON DTO 消费五接缝类型，不 import 本目录。

export { BetterSqliteAdapter, InactiveTransactionError } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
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
} from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
export { CLOSURE_PI_HOST_SCHEMA_VERSION, applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
export { OwnerFence, OwnerRejectedError, FenceViolationError } from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
export type { OwnerFenceOptions, OwnerLease } from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
export { HostFactBuffer, currentCommitSeq, entriesAtCommitSeq } from '@closure/pi-runtime-host/runtime/piDurable/hostFacts';
export type { CommitSeqEntryRow, HostFactAssertion, HostFactStatement } from '@closure/pi-runtime-host/runtime/piDurable/hostFacts';
export { openClosurePiStorage, ClosurePiStorageOpenError } from '@closure/pi-runtime-host/runtime/piDurable/storage';
export type {
  ClosurePiStorageFailureReason,
  ClosurePiStorageHandle,
  ClosurePiStorageOptions,
} from '@closure/pi-runtime-host/runtime/piDurable/storage';
export {
  PiGatewayServices,
  ModelAdmissionDeniedError,
  LeafOccurrenceConflictError,
  LeafAuthorityRefusedError,
  LeafDispatchRefusedError,
  EvidenceRejectedError,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
export type {
  AttemptUsage,
  BeginLeafOccurrenceInput,
  GatewayServicesOptions,
  LeafOccurrenceBeginResult,
  ModelAttemptAdmission,
  SettleLeafInput,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
export { wrapModelsForAdmission } from '@closure/pi-runtime-host/runtime/piDurable/models';
export {
  buildAttemptRunBudgetHoldJson,
  buildDynamicLeaseAttemptHoldJson,
  computeDynamicLeaseRequestAmount,
  computeRunBudgetRequestAmount,
  parseAttemptRunBudgetHold,
  parseRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
export type { WrappedModels } from '@closure/pi-runtime-host/runtime/piDurable/models';
export { PiDomainGate, PiSubmissionConflictError } from '@closure/pi-runtime-host/runtime/piDurable/boundary';
export type { DomainBoundaryPolicy, DomainGateOptions } from '@closure/pi-runtime-host/runtime/piDurable/boundary';
export { PiStalePlacementError, PiCompactionTracker } from '@closure/pi-runtime-host/runtime/piDurable/compaction';
export type {
  PiCompactionMatchRef,
  PiCompactionStaging,
  PiPlacementQualification,
  PiStalePlacementReason,
} from '@closure/pi-runtime-host/runtime/piDurable/compaction';
export { ClosurePiAuthority, PiAdmissionAuthorityError, newDecisionId } from '@closure/pi-runtime-host/runtime/piDurable/authority';
export type { ClosurePiAuthorityOptions, PiAuthorityCheckSpec } from '@closure/pi-runtime-host/runtime/piDurable/authority';
export { openClosurePiDurableRuntime, CLOSURE_KERNEL_EXTENSION_NAME } from '@closure/pi-runtime-host/runtime/piDurable/factory';
export type { ClosurePiDurableOptions, ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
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

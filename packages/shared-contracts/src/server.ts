/**
 * `@closure/shared-contracts/server`
 *
 * Main-process / server-only runtime contracts, IPC registry, safe-delete,
 * durable runtime, parsing, and storage/process helpers kept out of the
 * renderer-safe default barrel.
 *
 * Forbidden for import from `apps/desktop/client/ui/src/**` (Rule 9 in check-architecture.mjs).
 */

export * from './ipc/channelRegistry';
export * from './contracts/project-parse';
export * from './contracts/safe-delete';
export * from './utils/novelAiStealthPng';
export * from './contracts/durableRuntime';
export * from './contracts/chapter-splitting';
export * from './contracts/subtitle-parsing';
export * from './contracts/piDurablePorts';
export * from './contracts/foreshadow-migration';
export * from './contracts/researchBridge';
export * from './contracts/closure-craft-distill';
export * from './contracts/world-panel';
export * from './contracts/chapter-chunking';
export * from './contracts/preset-hub';
export * from './contracts/lint';
export * from './contracts/character-graph-bridge';
export * from './contracts/image-operation';
export {
  DEFAULT_IMAGE_INTERVAL,
  classifyVisualChange,
  imageSendWindow,
  nextImageRecovery,
  qualifyImageRequest,
  sameImageTarget,
  type CapabilityDecision,
  type CapabilityState,
  type ConnectionGateView,
  type EffectiveVisualPlan,
  type ImageCapability,
  type ImageCarrier,
  type ImageOperation,
  type ImageRefusal,
  type ImageRequestNeeds,
  type ImageTarget,
  type IntervalPreferences,
  type QualifiedTarget,
  type RecoveryAction as VisualRecoveryAction,
  type RecoveryFacts as VisualRecoveryFacts,
  type SendWindow,
  type VisualChange,
} from './contracts/visual-asset-policy';
export * from './contracts/closure-index';
export { integerSchema } from './contracts/narrative-time/value';
export * from './contracts/chatgpt';
export * from './contracts/closure-craft-retrieval';
export * from './paths/xdgUserDirs';
export * from './contracts/source-bound-annotations';
export * from './contracts/sdk-nwm-runtime';
export * from './contracts/native-research-manifest';
export * from './contracts/source-update-axis-usage';
export * from './contracts/tasks';
export * from './contracts/world-field-evidence';
export {
  extractAtlasBindingTargetId,
  type AtlasBindingTargetInput,
  type AtlasBindingTargetKind,
} from './atlas/bindingTargetId';
export * from './contracts/sdk-nwm-settings';
export * from './contracts/local-reranker-resources';
export * from './contracts/local-embedding';
export * from './contracts/promise-author-workspace';
export * from './contracts/spatial-world-issue';
export * from './contracts/project-patch';
export { authorCalendarReceiptOutput } from './contracts/narrative-time/scene-plan-receipt-output';
export * from './contracts/author-profile';
export * from './contracts/chapter-final-landing';
export {
  nativeGlobalMaterialScopeSchema,
  nativePhysicalDirectoryWitnessSchema,
  nativeGlobalMaterialBindingSchema,
} from './contracts/nativeGlobalMaterialOwner';
export type {
  PiNativeGlobalMaterialBinding,
  PiNativeGlobalMaterialScope,
} from './contracts/nativeGlobalMaterialOwner';
export * from './contracts/native-cue-artifact';
export * from './contracts/model-capability-probe';

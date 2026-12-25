/**
 * W3A Co-Creation & Tool Governance Barrel (for W3B Shell IPC/Preload wiring).
 */
export * from './finalContextInspector';
export * from './runSteering';
export * from './proposalOverlay';
export * from './drawVariants';
export * from './entityRenameEngine';
export * from './turnReverseUndo';
export {
  RESIDENT_MCP_SCHEMA_BUDGET_BYTES,
  ALWAYS_RESIDENT_FACADE_IDS,
  RESIDENT_LEVEL1_TOOL_IDS,
  buildProgressiveMcpToolSurface,
  classifyDisclosureDomain,
  compactResidentJsonSchema,
  discoverToolsTool,
  expandDeferredToolsForSession,
  getExpandedToolsForSession,
  clearExpandedToolsForSession,
  getToolDisclosureThreshold,
  listDeferredDomainCatalog,
  measureMcpToolSchemaBytes,
  type DiscoverToolsInput,
  type DomainToolSummary,
  type ProgressiveDisclosureEntry,
  type ProgressiveDisclosureSurface,
  type ToolDisclosureDomain,
} from '../tool/progressiveDisclosure';
import { LEGACY_SCATTERED_READ_TOOL_IDS } from '@closure/shared-contracts';
export const RETIRED_LEGACY_READ_TOOL_IDS = LEGACY_SCATTERED_READ_TOOL_IDS;
export const RETIRED_LEGACY_READ_TOOL_COUNT = LEGACY_SCATTERED_READ_TOOL_IDS.length;
export { registerInternalLegacyReadDelegates } from '../tool/internalLegacyDelegates';
export {
  applyRangeRead,
  applyFacadeRangeAndReadCache,
  bumpCompactionEpoch,
  computeContentSha256,
  evaluateDuplicateReadShortCircuit,
  getActiveReadReceipts,
  getCompactionEpoch,
  invalidateSessionReadCache,
  type DuplicateReadEvaluation,
  type RangeReadKind,
  type RangeReadRequest,
  type RangeReadResult,
  type ReadReceipt,
} from '../tool/readCacheAndRange';
export {
  drawVariantsTool,
  drawVariantsInputSchema,
  setDrawVariantGeneratorForTest,
} from '../tool/draw-variants';
export {
  safeEntityRenameTool,
  safeEntityRenameInputSchema,
  getStoredEntityRenameUndoPatch,
} from '../tool/safe-entity-rename';

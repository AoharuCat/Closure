// ── MR-4 LCM：公共导出面（冻结接口）──
//
// 消费者（MR3 factory 接线、shell 内 UI/研究消费面、测试）只从本文件取符号。
// 内部模块间互引不构成公共契约；新增导出须同步更新给 mr3-d3 的集成提案。
//
// 形态：`openClosureLcmLayer` 是唯一入口。standalone 形态零接线即可用
// （committed-cursor sync）；集成形态的四接线点（bootstrap/observeCompact/
// recordPlacements/commit+rollback）由 MR3 在 factory.ts 应用（提案已发）。

export {
  CLOSURE_LCM_SCHEMA_VERSION,
  applyClosureLcmSchema,
  ensureLcmRetrievalV2Columns,
} from './lcmSchema';

export type {
  ClosureLcmLayer,
  ClosureLcmLayerOptions,
  LcmHostBudgets,
  LcmIndexNativeEntriesOptions,
  LcmIndexNativeEntriesResult,
  LcmObserveCompactInput,
  LcmPlacementRecording,
  LcmProjectKbPort,
  LcmQueuedSqlitePort,
  LcmRebuildResult,
  LcmRerankPort,
  LcmSelfHealOptions,
  LcmSelfHealResult,
  LcmStandaloneSelfHealOptions,
  LcmSyncResult,
  LcmUnifiedSearchResult,
} from './lcmLayer';
export {
  openClosureLcmLayer,
  selfHealProjectLcmIndex,
  LcmIndexGapError,
  lcmSha256Hex,
  DEFAULT_HOST_MAX_VIEW_TOKENS,
} from './lcmLayer';

export type {
  LcmEntryRef,
  LcmPartRef,
  LcmBlobRef,
  LcmEntryRevision,
  LcmFactStatus,
  LcmRetrievalScope,
} from './identity';
export {
  LCM_FACT_STATUSES,
  entryRefKey,
  parseEntryRefKey,
  partRefKey,
  partDigest,
  blobIdOf,
  estimateLcmTokens,
  utf8ByteLength,
} from './identity';

export type {
  LcmEdgeRow,
  LcmSummaryNodeRow,
  PiCompactionRow,
  WriteNodeOptions,
  WriteNodeResult,
} from './summaryGraph';
export {
  LCM_SUMMARY_ALGORITHM_ID,
  ancestorClosure,
  clearDerivedNodes,
  edgesOfChild,
  entryKindOf,
  nodeOf,
  stripLcmSummaryEnvelope,
  writeSummaryNodeFromCommitted,
} from './summaryGraph';

export type {
  LcmAssembleOptions,
  LcmAssembleResult,
  LcmViewEntryItem,
  LcmViewLimits,
  LcmViewMessage,
} from './assemble';
export {
  LcmViewOverflowError,
  assembleLcmView,
  entryRefsOfView,
  projectViewCoverage,
} from './assemble';

export type {
  LcmExpandLimits,
  LcmExpandOptions,
  LcmExpandedEntry,
  LcmExpandedPart,
  LcmExpandResult,
  LcmOmissionReason,
} from './expand';
export {
  LcmExpandSourceMissingError,
  expandLcmSummary,
  expandRootNode,
  truncateUtf8Safe,
} from './expand';

export type {
  LcmFtsRepairResult,
  LcmIndexSessionMessagesInput,
  LcmIndexSessionMessagesResult,
  LcmRawMessageRecord,
  LcmRawToolCallRecord,
  LcmRetrievalItemInput,
  LcmRetrievalItemRow,
  LcmSearchOptions,
  LcmSearchResult,
  LcmTokenCalibrationRow,
} from './retrieval';
export {
  LCM_RRF_K,
  fuseLcmRrf,
  indexLcmRetrievalItems,
  indexUncompressedSessionMessages,
  readLcmTokenCalibration,
  repairLcmRetrievalFts,
  sanitizeLcmFtsTerm,
  searchLcmArchive,
  updateLcmTokenCalibration,
} from './retrieval';

export type {
  LcmRevokeInput,
  LcmRevocationCheckTarget,
  LcmRevocationMatch,
  LcmRevocationRow,
  LcmRevocationScope,
  LcmRevocationView,
  LcmSummarySuppressionState,
} from './revocation';
export {
  checkLcmRevocation,
  listLcmRevocations,
  purgeRevokedRetrievalItems,
  revokeLcm,
  summarySuppressionState,
} from './revocation';

export type { LcmCompactionInstructionsInput } from './summarizerPrompt';
export { buildCompactionInstructions } from './summarizerPrompt';

export type {
  LcmEntryCoverage,
  LcmPartProjection,
  EntryRow,
} from './partCoverage';
export { projectEntry, projectEntries, readPartText, registerBlobRefs } from './partCoverage';

export {
  assistantToolCallIds,
  buildToolCallInputMap,
  expandProtectedToolPairIndexes,
  toolResultPairingId,
} from './toolPairing';

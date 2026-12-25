// ── MR-6 R5（MR-3 唯一集成 owner）：exact author application lane 公开出口 ──
export type { ResearchAuthorHostInternals } from './authorApplicationLane';
export {
  ClosureAuthorApplicationLane,
  authorApplicationLaneFor,
} from './authorApplicationLane';
export {
  AUTHOR_APPLY_EVIDENCE_KIND,
  AUTHOR_APPLY_MANIFEST_REVISION,
  AUTHOR_APPLY_ORIGIN,
  AUTHOR_APPLY_TOOL_ID,
  AUTHOR_APPLY_UNCERTAIN_CLAIM_KIND,
  aggregateApplyStatus,
  applyParamsOf,
  authorSessionScopeId,
  chapterMdPathOf,
  manifestHashOf,
  manifestPayloadOf,
  normalizeSelectedTargetIds,
  occurrenceKeyInProject,
  occurrenceKeyOf,
  observeCreativeFieldBaseline,
  reportRefStaleFindings,
  reportVersionNumberOf,
  sha256Hex,
  sha8,
  sourceRefStaleFindings,
  sourceRevisionCounterOf,
  targetIdOfOccurrenceKey,
  validateProposalPayload,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';
export type {
  ApplyParams,
  CreativeFieldBaselineObserved,
  ManifestPayloadParts,
  StaleSourceFinding,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';

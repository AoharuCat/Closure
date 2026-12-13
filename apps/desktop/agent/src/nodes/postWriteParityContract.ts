/**
 * Single-source-of-truth contract for post-write chapter persistence parity.
 *
 * Both `full_5axis` (E1-E10) and `compact_budgeted` (`post-write-extract` + `post-write-settle`)
 * MUST cover every target listed in `CANONICAL_POST_WRITE_PERSISTENCE_TARGETS` and receive the
 * same shared extraction callback dependencies from `buildExtractionSegment`.
 */

export const CANONICAL_POST_WRITE_PERSISTENCE_TARGETS = [
  'world_state',
  'relationship_graph',
  'undercurrent_reconcile',
  'world_sim_tick',
  'emotion_verify',
  'promise_registry',
  'arc_registry',
  'chapter_summary',
  'storytime_drift',
  'episode_mentions',
  'story_sync',
  'atlas_sync',
  'feedback_ledger',
  'conditional_feedback_ttl',
  'prose_evolution',
] as const;

export type CanonicalPostWritePersistenceTarget =
  (typeof CANONICAL_POST_WRITE_PERSISTENCE_TARGETS)[number];

export interface PostWriteTargetCoverageEntry {
  nodeId: string;
  mechanism: string;
  artifactKey?: string;
}

type CoverageSpecRow = readonly [
  target: CanonicalPostWritePersistenceTarget,
  fullNodeId: string,
  fullMechanism: string,
  compactNodeId: string,
  compactMechanism: string,
  artifactKey: string,
];

const POST_WRITE_PARITY_SPECS: readonly CoverageSpecRow[] = [
  [
    'world_state',
    'world-merge-node',
    'publishWorldGeneration|writeWorldEvents',
    'post-write-settle',
    'publishWorldGeneration|writeWorldEvents',
    'world_state.events',
  ],
  [
    'relationship_graph',
    'world-merge-node',
    'applyRelationalGraphDeltaAfterMerge->relationship_graph_apply',
    'post-write-settle',
    'applyRelationalGraphDeltaAfterMerge->relationship_graph_apply',
    'world_state.events',
  ],
  [
    'undercurrent_reconcile',
    'world-merge-node',
    'runPostWorldMergeWorldSimV2Hooks->reconcileUndercurrentManifestation',
    'post-write-settle',
    'runPostWorldMergeWorldSimV2Hooks->reconcileUndercurrentManifestation',
    'world_state.events',
  ],
  [
    'world_sim_tick',
    'world-merge-node',
    'runPostWorldMergeWorldSimV2Hooks->scheduleWorldSimTick',
    'post-write-settle',
    'runPostWorldMergeWorldSimV2Hooks->scheduleWorldSimTick',
    'world_state.events',
  ],
  [
    'emotion_verify',
    'emotion-verify-node',
    'createEmotionVerifyNode',
    'post-write-settle',
    'createEmotionVerifyNode',
    'emotion_verify_result',
  ],
  [
    'promise_registry',
    'promise-emergence-node',
    'promise_ledger_update',
    'post-write-settle',
    'promise_ledger_update',
    'promise_emergence',
  ],
  [
    'arc_registry',
    'arc-emergence-node',
    'writeArcLedgerActions->arc_ledger_update',
    'post-write-settle',
    'writeArcLedgerActions->arc_ledger_update',
    'arc_emergence',
  ],
  [
    'chapter_summary',
    'chapter-summary-node',
    'createChapterSummaryNode->materialize_chapter_summary',
    'post-write-settle',
    'createChapterSummaryNode->materialize_chapter_summary',
    'chapter_summary_result',
  ],
  [
    'storytime_drift',
    'storytime-drift-node',
    'createStoryTimeDriftNode',
    'post-write-settle',
    'createStoryTimeDriftNode',
    'storytime_drift',
  ],
  [
    'episode_mentions',
    'mention-ledger-node',
    'createMentionLedgerNode->record_episode_mentions',
    'post-write-settle',
    'createMentionLedgerNode->record_episode_mentions',
    'mention_signals',
  ],
  [
    'story_sync',
    'story-sync-agent',
    'createStorySyncNode',
    'post-write-settle',
    'buildCompactStorySyncTopLevelArtifact',
    'story.sync',
  ],
  [
    'atlas_sync',
    'story-sync-agent',
    'runPostAcceptAtlasSyncReflow->atlas_sync_propose|autoReflowAtlasSync',
    'post-write-settle',
    'runPostAcceptAtlasSyncReflow->atlas_sync_propose|autoReflowAtlasSync',
    'story.sync',
  ],
  [
    'feedback_ledger',
    'feedback-ledger-node',
    'createFeedbackLedgerNode->feedback_ledger_write',
    'post-write-settle',
    'createFeedbackLedgerNode->feedback_ledger_write',
    'feedback_ledger',
  ],
  [
    'conditional_feedback_ttl',
    'feedback-ledger-node',
    'settleConditionalFeedbackTtlAfterChapterSync',
    'post-write-settle',
    'settleConditionalFeedbackTtlAfterChapterSync',
    'conditional_feedback_ttl_settle',
  ],
  [
    'prose_evolution',
    'feedback-ledger-node',
    'settleChapterProseAndEvolution',
    'post-write-settle',
    'settleChapterProseAndEvolution',
    'post_write_evolution_settle',
  ],
];

export const FULL_5AXIS_POST_WRITE_COVERAGE = Object.fromEntries(
  POST_WRITE_PARITY_SPECS.map(([t, nodeId, mechanism, , , artifactKey]) => [
    t,
    { nodeId, mechanism, artifactKey },
  ]),
) as Readonly<Record<CanonicalPostWritePersistenceTarget, PostWriteTargetCoverageEntry>>;

export const COMPACT_BUDGETED_POST_WRITE_COVERAGE = Object.fromEntries(
  POST_WRITE_PARITY_SPECS.map(([t, , , nodeId, mechanism, artifactKey]) => [
    t,
    { nodeId, mechanism, artifactKey },
  ]),
) as Readonly<Record<CanonicalPostWritePersistenceTarget, PostWriteTargetCoverageEntry>>;

export const EXTRACTION_SEGMENT_SHARED_CALLBACK_KEYS = [
  'llmDeps',
  'writeWorldEvents',
  'publishWorldGeneration',
  'projectPath',
  'sessionId',
  'nativeTurnReference',
  'proposeAtlasSync',
  'autoReflowAtlasSync',
  'reviewAtlasSync',
  'reconcileUndercurrentManifestation',
  'scheduleWorldSimTick',
  'onNodeDelta',
] as const;

export type ExtractionSegmentSharedCallbackKey =
  (typeof EXTRACTION_SEGMENT_SHARED_CALLBACK_KEYS)[number];

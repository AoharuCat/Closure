/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Compact post-write budget gate, settlement helpers & legacy 8-step compatibility bridge.
 */

import {
  collectAssetCardAliases,
  creativeFieldKeys,
  isAdultOnlyAssetCard,
  relationshipEdgeSchema,
  relationshipGraphSchema,
  relationshipNodeSchema,
  selectScenesForEpisode,
  worldPatchAxisSchema,
  type AssetCard,
  type CreativeFieldKey,
  type FieldPatchEntry,
  type RelationshipGraph,
  type SceneGraph,
  type WorldGenerationAxisOutcomes,
  type WorldPatchAxis,
  type WorldPatchInput,
  type WorldSubject,
  type WriteWorldStateRequest,
} from '@closure/shared-contracts';
import {
  makeStableCompactCardId,
  makeStableRelationshipEdgeId,
  mapCompactEntityTypeToAssetCardType,
  mapCompactRelationToRelationType,
  sha256Hex,
  type CompactAssetCardType,
} from './compactEntityRelationMapper';
export {
  makeStableCompactCardId,
  mapCompactEntityTypeToAssetCardType,
  mapCompactRelationToRelationType,
};
import type { EpistemicPatchMeta } from '@closure/shared-contracts/agent-tools';
import type { AgentNode, ChainLoopConfig, ChainNodeDef, RunSnapshot } from '../contracts/run';
import {
  buildCompactPostWriteNodes,
  type CompactPostWriteNodeDeps,
} from './postWriteCompactPipeline';
export {
  CANONICAL_CHAPTER_STAGE_IDS,
  CANONICAL_SEVEN_STAGE_PIPELINE,
  mapNodeToCanonicalChapterStage,
  type CanonicalChapterStageDescriptor,
  type CanonicalChapterStageId,
} from '../runtime/storyContextCompiler';
export {
  CANONICAL_POST_WRITE_PERSISTENCE_TARGETS,
  COMPACT_BUDGETED_POST_WRITE_COVERAGE,
  EXTRACTION_SEGMENT_SHARED_CALLBACK_KEYS,
  FULL_5AXIS_POST_WRITE_COVERAGE,
  type CanonicalPostWritePersistenceTarget,
  type ExtractionSegmentSharedCallbackKey,
  type PostWriteTargetCoverageEntry,
} from './postWriteParityContract';

export const CHAPTER_CHAIN_POST_WRITE_MODES = ['full_5axis', 'compact_budgeted'] as const;
export type ChapterChainPostWriteMode = (typeof CHAPTER_CHAIN_POST_WRITE_MODES)[number];

export const COMPACT_CHAPTER_CHAIN_STEP_IDS = [
  'brief-plan',
  'draft-write',
  'revision-guard',
  'deterministic-lint',
  'quality-review',
  'route-decide',
  'post-write-extract',
  'post-write-settle',
] as const;

export type CompactChapterChainStepId = (typeof COMPACT_CHAPTER_CHAIN_STEP_IDS)[number];

export interface CompactChainStageDescriptor {
  stepIndex: number;
  stepId: CompactChapterChainStepId;
  label: string;
  usesLlm: boolean;
  maxLlmCalls: number;
  legacyNodeIds: readonly string[];
}

const COMPACT_STAGE_SPECS: readonly [
  CompactChapterChainStepId,
  string,
  boolean,
  number,
  readonly string[],
][] = [
  ['brief-plan', '章前规划与自查门禁', true, 1, ['brief-compiler-node', 'brief-reviewer-node']],
  ['draft-write', '正文写作与改稿执行', true, 2, ['revision-optimizer-node', 'draft-writer-agent']],
  ['revision-guard', '保义护栏与受保护补丁', false, 1, ['revision-guard-agent']],
  ['deterministic-lint', '零模型段号标定与六维去AI味扫描', false, 0, ['lint-node']],
  [
    'quality-review',
    '锚点零幻觉审校与完整性核验',
    true,
    1,
    ['multi-review-agent', 'completeness-verify-node'],
  ],
  ['route-decide', '终稿路由裁决与检查点', true, 1, ['route-agent']],
  [
    'post-write-extract',
    '写后双通道并行提取（≤2 LLM）',
    true,
    2,
    [
      ...worldPatchAxisSchema.options.map((a) => `world-extractor-${a}`),
      'promise-emergence-node',
      'arc-emergence-node',
      'story-sync-agent',
    ],
  ],
  [
    'post-write-settle',
    '零模型确定性合并、回流与预算闸',
    false,
    0,
    [
      'world-merge',
      'emotion-verify',
      'chapter-summary',
      'storytime-drift',
      'mention-ledger',
      'feedback-ledger',
    ].map((n) => `${n}-node`),
  ],
];

export const COMPACT_CHAPTER_CHAIN_STAGES: readonly CompactChainStageDescriptor[] =
  COMPACT_STAGE_SPECS.map(([stepId, label, usesLlm, maxLlmCalls, legacyNodeIds], idx) => ({
    stepIndex: idx + 1,
    stepId,
    label,
    usesLlm,
    maxLlmCalls,
    legacyNodeIds,
  }));

export const COMPACT_CHAPTER_CHAIN_LOOPS: readonly ChainLoopConfig[] = [
  { from: 'draft-write', through: 'route-decide', cap: 3 },
] as const;

export function mapLegacyNodeToCompactStep(legacyNodeId: string): CompactChapterChainStepId | null {
  return (
    COMPACT_CHAPTER_CHAIN_STAGES.find((s) => s.legacyNodeIds.includes(legacyNodeId))?.stepId ?? null
  );
}

// ── Dynamic 3-Tier Post-Write Budget Gate ─────────────────────────────────────

export const POST_WRITE_BUDGET_MODES = ['off', 'suggest', 'auto-with-budget'] as const;
export type PostWriteBudgetMode = (typeof POST_WRITE_BUDGET_MODES)[number];

export interface PostWriteBudgetPolicy {
  mode: PostWriteBudgetMode;
  /** Operational token ceiling for automatic post-write execution (default 16000). */
  maxTokensPerChapter?: number;
  /** Operational LLM call ceiling per chapter post-write run (hard-capped at 2). */
  maxLlmCallsPerChapter?: number;
  /** Optional remaining operational token quota supplied by host. */
  remainingOperationalTokens?: number;
}

export interface PostWriteBudgetDecision {
  mode: PostWriteBudgetMode;
  decision: 'skipped-off' | 'suggest-only' | 'auto-execute' | 'budget-degraded-to-suggest';
  shouldRunLlm: boolean;
  autoApplyAllowed: boolean;
  allowedLlmCalls: 0 | 1 | 2;
  estimatedTokens: number;
  reason: string;
}

export function estimatePostWriteTokens(chapterText: string): number {
  const chars = chapterText.replace(/\s+/g, '').length;
  return Math.ceil(chars * 1.4) + 1200;
}

const finiteNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

export function evaluatePostWriteBudgetGate(
  policy: PostWriteBudgetPolicy,
  chapterText: string,
): PostWriteBudgetDecision {
  const estimatedTokens = estimatePostWriteTokens(chapterText);
  const rawMax = finiteNum(policy.maxLlmCallsPerChapter);
  const maxCalls = (rawMax !== undefined ? Math.min(2, Math.max(0, Math.floor(rawMax))) : 2) as
    | 0
    | 1
    | 2;
  const isKnownMode = (POST_WRITE_BUDGET_MODES as readonly string[]).includes(policy.mode);
  const effectiveMode: PostWriteBudgetMode = isKnownMode ? policy.mode : 'suggest';
  const out = (
    mode: PostWriteBudgetMode,
    decision: PostWriteBudgetDecision['decision'],
    allowedLlmCalls: 0 | 1 | 2,
    autoApplyAllowed: boolean,
    reason: string,
  ): PostWriteBudgetDecision => ({
    mode,
    decision,
    shouldRunLlm: allowedLlmCalls > 0,
    autoApplyAllowed,
    allowedLlmCalls,
    estimatedTokens,
    reason,
  });

  if (effectiveMode === 'off' || maxCalls === 0) {
    return out(
      effectiveMode,
      'skipped-off',
      0,
      false,
      '写后自动提取策略为 off，仅执行零模型预处理与静态扫描。',
    );
  }
  const remaining = policy.remainingOperationalTokens;
  if (remaining !== undefined && (!Number.isFinite(remaining) || remaining <= 0)) {
    return out(
      effectiveMode,
      'skipped-off',
      0,
      false,
      '剩余操作配额已耗尽（<= 0），已安全熔断跳过写后 LLM 提取。',
    );
  }
  if (effectiveMode === 'suggest') {
    const reason = isKnownMode
      ? '写后策略为 suggest：生成可审阅候选增量，禁止静默直落盘。'
      : `未知写后策略 "${String(policy.mode)}"，已 Fail-Closed 回退为 suggest 审阅模式。`;
    return out('suggest', 'suggest-only', maxCalls, false, reason);
  }
  const chapterCap = finiteNum(policy.maxTokensPerChapter) ?? 16_000;
  const withinChapterCap = estimatedTokens <= chapterCap;
  if (!withinChapterCap || (remaining !== undefined && estimatedTokens > remaining)) {
    const reason = !withinChapterCap
      ? `估算写后消耗 ${estimatedTokens} tokens 超出单章阈值 ${chapterCap}，自动降级为 suggest 审阅模式且收敛为单通道提取。`
      : `估算写后消耗 ${estimatedTokens} tokens 超出剩余操作配额 ${remaining}，自动降级为 suggest 审阅模式且收敛为单通道提取。`;
    return out('auto-with-budget', 'budget-degraded-to-suggest', 1, false, reason);
  }
  return out(
    'auto-with-budget',
    'auto-execute',
    maxCalls,
    true,
    `估算写后消耗 ${estimatedTokens} tokens 在预算阈值内，放行自动双通道提取与确定性合并。`,
  );
}

export interface CompactChapterChainAssemblyDeps {
  briefPlanNode: AgentNode;
  draftWriteNode: AgentNode;
  revisionGuardNode: AgentNode;
  deterministicLintNode: AgentNode;
  qualityReviewNode: AgentNode;
  routeDecideNode: AgentNode;
  postWriteDeps?: CompactPostWriteNodeDeps;
}

/** Compatibility predicates recognizing canonical and legacy compact node IDs. */
export const isDraftWriterNodeId = (nodeId: string): boolean =>
  nodeId === 'draft-writer-agent' || nodeId === 'draft-write';

export const isRouteNodeId = (nodeId: string): boolean =>
  nodeId === 'route-agent' || nodeId === 'route-decide';

export function resolveCompactBaseStoryTime(
  run: RunSnapshot,
  episodeId: string | undefined,
  explicitBaseStoryTime?: number,
): number {
  const direct =
    finiteNum(explicitBaseStoryTime) ?? finiteNum(run.artifacts['world_sim_story_time_days']);
  if (direct !== undefined) return direct;
  const scenes = selectScenesForEpisode(
    run.artifacts['scene_graph'] as SceneGraph | undefined,
    episodeId,
  );
  return scenes.map((s) => finiteNum(s.storyTime)).find((t) => t !== undefined) ?? 0;
}

export type CompactWorldPatchOp = WorldPatchInput['op'] | 'set' | 'add';

export interface CompactWorldPatchLike {
  axis: WorldPatchAxis;
  subjectId: string;
  path: string;
  op: CompactWorldPatchOp;
  value?: unknown;
  summary: string;
  evidenceSceneId?: string;
  epistemicMeta?: EpistemicPatchMeta;
}

export function normalizeCompactWorldPatchOp(op: unknown): WorldPatchInput['op'] {
  const norm = typeof op === 'string' ? op.trim().toLowerCase() : '';
  if (norm === 'set' || norm === 'replace') return 'replace';
  if (norm === 'add' || norm === 'append') return 'append';
  if (norm === 'increment' || norm === 'remove') return norm;
  return 'replace';
}

export function buildCompactWorldWriteRequests(params: {
  episodeId?: string;
  chapterId: string;
  title: string;
  effectiveStoryTime: number;
  patches: readonly CompactWorldPatchLike[];
  worldPatchesStale?: boolean;
  entityChannelDegraded?: boolean;
}): { writes: WriteWorldStateRequest[]; axisOutcomes: WorldGenerationAxisOutcomes } {
  const storyTime = Number.isFinite(params.effectiveStoryTime)
    ? Math.round(params.effectiveStoryTime)
    : 0;
  const extractionFailed =
    params.worldPatchesStale === true || params.entityChannelDegraded === true;
  const axisCounts = new Map<WorldPatchAxis, number>();
  const convertedPatches: WorldPatchInput[] = [];
  const subjectMap = new Map<string, WorldSubject>();

  if (!extractionFailed) {
    for (const p of params.patches) {
      const subjectId = p.subjectId.trim();
      const rawPath = p.path.trim();
      if (!subjectId || !rawPath) continue;
      const normPath = rawPath.startsWith('/') ? rawPath : `/${rawPath.replace(/\./g, '/')}`;
      const op = normalizeCompactWorldPatchOp(p.op);
      const axis: WorldPatchAxis = worldPatchAxisSchema.safeParse(p.axis).success
        ? p.axis
        : 'physical';
      const evidenceSceneId = trimStr(p.evidenceSceneId);
      convertedPatches.push({
        subjectId,
        path: normPath,
        op,
        ...(op !== 'remove' || p.value !== undefined ? { value: p.value } : {}),
        axis,
        ...(p.summary ? { summary: p.summary } : {}),
        ...(evidenceSceneId ? { evidenceSceneId } : {}),
        ...(p.epistemicMeta ? { epistemicMeta: p.epistemicMeta } : {}),
      });
      axisCounts.set(axis, (axisCounts.get(axis) ?? 0) + 1);
      if (!subjectMap.has(subjectId)) {
        const colonIdx = subjectId.indexOf(':');
        const rawType = colonIdx > 0 ? subjectId.slice(0, colonIdx).trim().toLowerCase() : '';
        subjectMap.set(subjectId, {
          id: subjectId,
          type: rawType === 'char' ? 'character' : rawType || 'entity',
          firstSeenStoryTime: storyTime,
        });
      }
    }
  }

  const subjects = [...subjectMap.values()];
  const episodeId = params.episodeId?.trim() || undefined;
  const slicePrefix = episodeId || params.chapterId.trim() || 'chapter';
  const writes: WriteWorldStateRequest[] =
    !extractionFailed && convertedPatches.length > 0
      ? [
          {
            slice: {
              id: `${slicePrefix}:${storyTime}`,
              ...(episodeId ? { episodeId } : {}),
              storyTime,
              title: params.title.trim() || slicePrefix,
            },
            patches: convertedPatches,
            subjects,
          },
        ]
      : [];
  const axisOutcomeState = extractionFailed
    ? ('extraction-failed' as const)
    : ('succeeded' as const);
  const axisOutcomes = Object.fromEntries(
    worldPatchAxisSchema.options.map((axis) => [
      axis,
      {
        outcome: axisOutcomeState,
        storyTime,
        patchCount: axisCounts.get(axis) ?? 0,
        subjectCount: subjects.length,
      },
    ]),
  ) as WorldGenerationAxisOutcomes;
  return { writes, axisOutcomes };
}

const CREATIVE_FIELD_KEY_SET = new Set<string>(creativeFieldKeys);

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const normalizeLookupName = (v: string): string => v.trim().toLowerCase();

export function extractFieldVersionsFromMetadata(
  raw: unknown,
): Partial<Record<CreativeFieldKey, number>> {
  const out: Partial<Record<CreativeFieldKey, number>> = {};
  if (!isPlainRecord(raw)) return out;
  for (const [field, entry] of Object.entries(raw)) {
    if (!CREATIVE_FIELD_KEY_SET.has(field)) continue;
    const v = typeof entry === 'number' ? entry : isPlainRecord(entry) ? entry.version : undefined;
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0)
      out[field as CreativeFieldKey] = Math.trunc(v);
  }
  return out;
}

export interface CompactStorySyncContext {
  fieldVersions: Partial<Record<CreativeFieldKey, number>>;
  existingAssetCards: readonly AssetCard[];
  existingRelationshipGraph?: RelationshipGraph | Record<string, unknown>;
}

export function resolveCompactStorySyncContext(params: {
  run: RunSnapshot;
  diskContext?: {
    fieldVersions?: Partial<Record<CreativeFieldKey, number>>;
    assetCards?: unknown;
    relationshipGraph?: unknown;
  } | null;
  explicitFieldVersions?: Partial<Record<CreativeFieldKey, number>>;
  allowAdult?: boolean;
}): CompactStorySyncContext {
  const { run, diskContext, explicitFieldVersions, allowAdult = false } = params;
  const snapshot = isPlainRecord(run.artifacts['native_chapter_project_snapshot'])
    ? run.artifacts['native_chapter_project_snapshot']
    : undefined;
  const fieldVersions: Partial<Record<CreativeFieldKey, number>> = {
    ...extractFieldVersionsFromMetadata(snapshot?.field_metadata),
    ...extractFieldVersionsFromMetadata(run.artifacts['field_metadata']),
    ...extractFieldVersionsFromMetadata(run.artifacts['story_sync_field_versions']),
    ...(diskContext?.fieldVersions
      ? extractFieldVersionsFromMetadata(diskContext.fieldVersions)
      : {}),
    ...(explicitFieldVersions ? extractFieldVersionsFromMetadata(explicitFieldVersions) : {}),
  };
  const rawCards = Array.isArray(diskContext?.assetCards)
    ? diskContext.assetCards
    : Array.isArray(run.artifacts['asset_cards'])
      ? run.artifacts['asset_cards']
      : Array.isArray(snapshot?.asset_cards)
        ? snapshot.asset_cards
        : [];
  const hiddenAdultCardIds = new Set<string>();
  const existingAssetCards = rawCards.filter((c): c is AssetCard => {
    if (!isPlainRecord(c) || !trimStr(c.id) || typeof c.name !== 'string') return false;
    if (!allowAdult && isAdultOnlyAssetCard(c)) {
      hiddenAdultCardIds.add(trimStr(c.id));
      return false;
    }
    return true;
  });
  const rawGraph = isPlainRecord(diskContext?.relationshipGraph)
    ? diskContext.relationshipGraph
    : isPlainRecord(run.artifacts['relationship_graph'])
      ? run.artifacts['relationship_graph']
      : isPlainRecord(snapshot?.relationship_graph)
        ? snapshot.relationship_graph
        : undefined;
  let existingRelationshipGraph = rawGraph;
  if (rawGraph && !allowAdult) {
    const hiddenNodeIds = new Set<string>();
    const visibleNodes = (Array.isArray(rawGraph.nodes) ? rawGraph.nodes : []).filter((n) => {
      if (!isPlainRecord(n)) return false;
      const cardId = trimStr(n.assetCardId);
      if (isAdultOnlyAssetCard(n) || (cardId && hiddenAdultCardIds.has(cardId))) {
        const nid = trimStr(n.id);
        if (nid) hiddenNodeIds.add(nid);
        return false;
      }
      return true;
    });
    const isHiddenRef = (id: string) => hiddenNodeIds.has(id) || hiddenAdultCardIds.has(id);
    const visibleEdges = (Array.isArray(rawGraph.edges) ? rawGraph.edges : []).filter(
      (e) =>
        isPlainRecord(e) &&
        !isAdultOnlyAssetCard(e) &&
        !isHiddenRef(trimStr(e.from)) &&
        !isHiddenRef(trimStr(e.to)),
    );
    existingRelationshipGraph = { ...rawGraph, nodes: visibleNodes, edges: visibleEdges };
  }
  return {
    fieldVersions,
    existingAssetCards,
    ...(existingRelationshipGraph ? { existingRelationshipGraph } : {}),
  };
}

const nonNegInt = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;

function normalizeExistingRelationshipGraph(rawGraph: unknown): {
  nodes: RelationshipGraph['nodes'];
  edges: RelationshipGraph['edges'];
  version: number;
} {
  if (!isPlainRecord(rawGraph)) return { nodes: [], edges: [], version: 0 };
  const full = relationshipGraphSchema.safeParse(rawGraph);
  if (full.success) {
    return {
      nodes: full.data.nodes.map((n) => ({ ...n })),
      edges: full.data.edges.map((e) => ({ ...e })),
      version: full.data.version,
    };
  }
  const parseList = <T>(
    raw: unknown,
    schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  ): T[] =>
    Array.isArray(raw)
      ? raw.flatMap((item) => {
          const p = schema.safeParse(item);
          return p.success ? [p.data] : [];
        })
      : [];
  return {
    nodes: parseList(rawGraph.nodes, relationshipNodeSchema),
    edges: parseList(rawGraph.edges, relationshipEdgeSchema),
    version: nonNegInt(rawGraph.version),
  };
}

export function buildCompactStorySyncTopLevelArtifact(params: {
  runId: string;
  rawStorySync: Record<string, unknown>;
  fallbackTitle: string;
  fieldVersions?: Partial<Record<CreativeFieldKey, number>>;
  existingAssetCards?: readonly AssetCard[];
  existingRelationshipGraph?: RelationshipGraph | Record<string, unknown>;
}): Record<string, unknown> {
  const {
    runId,
    rawStorySync,
    fallbackTitle,
    fieldVersions,
    existingAssetCards = [],
    existingRelationshipGraph,
  } = params;
  const entityCandidates = Array.isArray(rawStorySync.entityCandidates)
    ? rawStorySync.entityCandidates
    : [];
  const relationshipChanges = Array.isArray(rawStorySync.relationshipChanges)
    ? rawStorySync.relationshipChanges
    : [];
  const patches: FieldPatchEntry[] = Array.isArray(rawStorySync.patches)
    ? [...(rawStorySync.patches as FieldPatchEntry[])]
    : [];
  const assetCardsVersion = nonNegInt(fieldVersions?.asset_cards);
  const relationshipGraphVersion = nonNegInt(fieldVersions?.relationship_graph);

  if (patches.length === 0) {
    type KnownCardRef = {
      id: string;
      name: string;
      type: CompactAssetCardType;
      isExisting: boolean;
    };
    const knownCardById = new Map<string, KnownCardRef>();
    const knownCardByName = new Map<string, KnownCardRef>();
    for (const card of existingAssetCards) {
      if (!isPlainRecord(card)) continue;
      const id = trimStr(card.id);
      const name = trimStr(card.name);
      if (!id || !name) continue;
      const ref: KnownCardRef = {
        id,
        name,
        type: mapCompactEntityTypeToAssetCardType(card.type),
        isExisting: true,
      };
      knownCardById.set(id, ref);
      knownCardByName.set(normalizeLookupName(name), ref);
      for (const alias of collectAssetCardAliases(card)) {
        if (alias.trim() && !knownCardByName.has(normalizeLookupName(alias))) {
          knownCardByName.set(normalizeLookupName(alias), ref);
        }
      }
    }

    const queuedCardPatchIndex = new Map<string, number>();
    for (const rawCandidate of entityCandidates) {
      if (!isPlainRecord(rawCandidate)) continue;
      const name = trimStr(rawCandidate.name);
      if (!name) continue;
      const explicitId = trimStr(rawCandidate.id);
      const mappedType = mapCompactEntityTypeToAssetCardType(rawCandidate.type);
      const summary = trimStr(rawCandidate.summary);
      const existingMatch =
        (explicitId ? knownCardById.get(explicitId) : undefined) ??
        knownCardByName.get(normalizeLookupName(name));
      const cardId = existingMatch?.id ?? (explicitId || makeStableCompactCardId(mappedType, name));
      const isExisting = existingMatch?.isExisting === true;
      if (!existingMatch) {
        const createdRef: KnownCardRef = { id: cardId, name, type: mappedType, isExisting: false };
        knownCardById.set(cardId, createdRef);
        knownCardByName.set(normalizeLookupName(name), createdRef);
      }
      if (isExisting && !summary) continue;
      const patchData: Record<string, unknown> = isExisting
        ? { id: cardId, ...(summary ? { summary } : {}) }
        : {
            id: cardId,
            type: mappedType,
            name,
            ...(summary ? { summary } : {}),
            tags: [],
            relationships: [],
            sourceRefs: [],
            status: 'draft',
          };
      const prevIdx = queuedCardPatchIndex.get(cardId);
      if (prevIdx !== undefined) {
        const prevData = isPlainRecord(patches[prevIdx]?.data)
          ? (patches[prevIdx]!.data as Record<string, unknown>)
          : {};
        patches[prevIdx] = { ...patches[prevIdx]!, data: { ...prevData, ...patchData } };
      } else {
        queuedCardPatchIndex.set(cardId, patches.length);
        patches.push({
          field: 'asset_cards',
          action: 'merge',
          data: patchData,
          fieldVersion: assetCardsVersion,
          generatedBy: 'post-write-settle',
        });
      }
    }

    if (relationshipChanges.length > 0) {
      const baseGraph = normalizeExistingRelationshipGraph(existingRelationshipGraph);
      const nodes = [...baseGraph.nodes];
      const edges = [...baseGraph.edges];
      const nodeById = new Map<string, RelationshipGraph['nodes'][number]>();
      const nodeByCardId = new Map<string, RelationshipGraph['nodes'][number]>();
      const nodeByLabel = new Map<string, RelationshipGraph['nodes'][number]>();
      const registerNode = (n: RelationshipGraph['nodes'][number]) => {
        nodeById.set(n.id, n);
        nodeByCardId.set(n.assetCardId, n);
        if (n.label.trim()) nodeByLabel.set(normalizeLookupName(n.label), n);
      };
      for (const n of nodes) registerNode(n);

      const ensureNode = (endpoint: string): RelationshipGraph['nodes'][number] => {
        const trimmed = endpoint.trim();
        const norm = normalizeLookupName(trimmed);
        const direct = nodeById.get(trimmed) ?? nodeByCardId.get(trimmed) ?? nodeByLabel.get(norm);
        if (direct) return direct;
        const card = knownCardById.get(trimmed) ?? knownCardByName.get(norm);
        const cardId = card?.id ?? makeStableCompactCardId('character', trimmed);
        const existingByCard = nodeByCardId.get(cardId);
        if (existingByCard) return existingByCard;
        const created = relationshipNodeSchema.parse({
          id: `node-${cardId}`,
          assetCardId: cardId,
          label: card?.name ?? trimmed,
          type: card?.type ?? 'character',
          locked: false,
        });
        nodes.push(created);
        registerNode(created);
        return created;
      };

      let mutatedEdges = false;
      for (const rawChange of relationshipChanges) {
        if (!isPlainRecord(rawChange)) continue;
        const from = trimStr(rawChange.from);
        const to = trimStr(rawChange.to);
        if (!from || !to) continue;
        const rawRelation = trimStr(rawChange.relation) || 'related';
        const changeSummary = trimStr(rawChange.changeSummary);
        const relationType = mapCompactRelationToRelationType(rawRelation);
        const edgeLabel = changeSummary ? `${rawRelation}：${changeSummary}` : rawRelation;
        const fromNode = ensureNode(from);
        const toNode = ensureNode(to);
        const existingEdgeIdx = edges.findIndex(
          (e) =>
            e.from === fromNode.id &&
            e.to === toNode.id &&
            e.relationType === relationType &&
            (relationType !== 'custom' ||
              !e.originalRelationType ||
              normalizeLookupName(e.originalRelationType) === normalizeLookupName(rawRelation)),
        );
        if (existingEdgeIdx >= 0) {
          const existingEdge = edges[existingEdgeIdx]!;
          if (existingEdge.locked) continue;
          edges[existingEdgeIdx] = relationshipEdgeSchema.parse({
            ...existingEdge,
            label: edgeLabel,
            ...(relationType === 'custom' ? { originalRelationType: rawRelation } : {}),
          });
          mutatedEdges = true;
        } else {
          edges.push(
            relationshipEdgeSchema.parse({
              id: makeStableRelationshipEdgeId(fromNode.id, toNode.id, relationType, rawRelation),
              from: fromNode.id,
              to: toNode.id,
              relationType,
              label: edgeLabel,
              ...(relationType === 'custom' ? { originalRelationType: rawRelation } : {}),
              actuality: 'established',
              direction: 'directed',
              sourceRefs: [],
              locked: false,
            }),
          );
          mutatedEdges = true;
        }
      }

      if (mutatedEdges) {
        const validatedGraph = relationshipGraphSchema.safeParse({
          nodes,
          edges,
          version: baseGraph.version,
          updatedBy: 'agent',
        });
        if (validatedGraph.success) {
          patches.push({
            field: 'relationship_graph',
            action: 'merge',
            data: {
              nodes: validatedGraph.data.nodes,
              edges: validatedGraph.data.edges,
              version: validatedGraph.data.version,
              updatedBy: 'agent',
            },
            fieldVersion: relationshipGraphVersion,
            generatedBy: 'post-write-settle',
          });
        }
      }
    }
  }
  return {
    ...rawStorySync,
    runId:
      typeof rawStorySync.runId === 'string' && rawStorySync.runId ? rawStorySync.runId : runId,
    summary: trimStr(rawStorySync.summary) || fallbackTitle || 'compact post-write sync',
    patches,
  };
}

export function sha256TextOrUndefined(text: unknown): { draftSha256: string } | undefined {
  return typeof text === 'string' && text.length > 0 ? { draftSha256: sha256Hex(text) } : undefined;
}

export function createCompactChapterChainNodes(
  deps: CompactChapterChainAssemblyDeps,
): ChainNodeDef[] {
  const [extractDef, settleDef] = buildCompactPostWriteNodes(deps.postWriteDeps ?? {});
  return [
    { id: 'brief-plan', node: deps.briefPlanNode, checkpointStage: 'brief' },
    { id: 'draft-write', node: deps.draftWriteNode, checkpointStage: 'draft' },
    { id: 'revision-guard', node: deps.revisionGuardNode, checkpointStage: 'revision-guard' },
    { id: 'deterministic-lint', node: deps.deterministicLintNode },
    { id: 'quality-review', node: deps.qualityReviewNode },
    { id: 'route-decide', node: deps.routeDecideNode, checkpointStage: 'final' },
    extractDef!,
    settleDef!,
  ];
}

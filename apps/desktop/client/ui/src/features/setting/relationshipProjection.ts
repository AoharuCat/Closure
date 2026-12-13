/**
 * 设定卡关系读面统一投影（S5 卡片界面适配）。
 *
 * 唯一作者关系权威 = `creativeFields.relationship_graph`（nodes / edges / unresolvedRelations）。
 * `card.relationships` 仅作未迁移旧数据的只读兼容回退或与关系图不一致时的冲突记录，不再作为
 * 第二可写源或主展示权威；派生结果只进 CardForm 独立读面 props，绝不写回待保存 card。
 *
 * 投影规则：
 * 1. 通过 `graph.nodes` 按 `node.assetCardId === card.id` 解析 `cardId ↔ nodeId`；若同一
 *    cardId 命中多节点或节点 id 重复，标记 `nodeMappingStatus = 'ambiguous'` 并保留冲突告警，
 *    不猜测唯一节点。
 * 2. 复用 `@closure/shared-contracts` 的 `projectCardRelationships` 获取出向与显式对称关系的
 *    标准投影，同时从 `graph.edges` 全量投影当前卡涉及的出向边、入向边与对称边：
 *    - 入向边（`edge.to === currentNodeId`）当 `direction === 'symmetric'` 时显为双向对称；
 *      当 `direction === 'directed'` 或 `'unknown'` 时明确标为入向（`inbound`），绝不把
 *      `unknown` 猜成双向。
 * 3. 逐边分别呈现 `relationType`（含 `custom` 下的 `originalRelationType` 原标签）、
 *    `actuality`（`established` / `planned` / `unknown`）、`direction`（`directed` /
 *    `symmetric` / `unknown`）、`assertionKind`（`objective` / `subjective` / `unknown` 及
 *    `perspectiveCardId`）。
 * 4. 缺失端点（目标 nodeId 不在 `graph.nodes`、节点 id 冲突、或目标 `assetCardId` 不在
 *    `asset_cards`）明确标记缺口原因，保留边展示而不静默丢边。
 * 5. 保留冲突记录：同端点对多条冲突边、`graph.unresolvedRelations` 中属于当前卡的待解析记录、
 *    以及 `card.relationships` 与 `relationship_graph` 不一致的旧边冲突。
 */

import {
  projectCardRelationships,
  type AssetCard,
  type RelationshipGraph,
} from '@closure/shared-contracts';

export type RelationshipActuality = 'established' | 'planned' | 'unknown';
export type RelationshipDirection = 'directed' | 'symmetric' | 'unknown';
export type RelationshipAssertionKind = 'objective' | 'subjective' | 'unknown';
export type RelationshipOrientation = 'outbound' | 'inbound' | 'symmetric' | 'self';
export type EndpointGapReason =
  | 'missing-node'
  | 'ambiguous-node'
  | 'missing-card'
  | 'ambiguous-card-node';

export interface ProjectedRelationshipEdge {
  id: string;
  orientation: RelationshipOrientation;
  peerNodeId: string;
  peerCardId: string | null;
  peerCardName: string | null;
  peerFallbackLabel: string;
  canOpenPeerCard: boolean;
  missingEndpoint: boolean;
  missingReason?: EndpointGapReason;
  relationType: string;
  originalRelationType?: string;
  label?: string;
  actuality: RelationshipActuality;
  direction: RelationshipDirection;
  assertionKind: RelationshipAssertionKind;
  perspectiveCardId?: string;
  perspectiveCardName?: string | null;
  locked?: boolean;
  hasConflict: boolean;
  origins?: ReadonlyArray<{ path: string; value: unknown }>;
}

export interface ProjectedRelationshipConflict {
  id: string;
  path: string;
  reason: string;
  targetId?: string;
  relationType?: string;
  label?: string;
  rawValue: unknown;
}

export interface CardRelationshipView {
  cardId: string;
  nodeIds: string[];
  nodeMappingStatus: 'mapped' | 'unmapped' | 'ambiguous';
  canonicalProjected: AssetCard['relationships'];
  edges: ProjectedRelationshipEdge[];
  conflicts: ProjectedRelationshipConflict[];
  fromLegacyFallback: boolean;
}

interface SafeGraphNode {
  id: string;
  assetCardId: string;
  label: string;
  type: AssetCard['type'];
  locked?: boolean;
}

interface SafeGraphEdge {
  id: string;
  from: string;
  to: string;
  relationType: string;
  originalRelationType?: string;
  label?: string;
  actuality?: RelationshipActuality;
  direction?: RelationshipDirection;
  assertionKind?: RelationshipAssertionKind;
  perspectiveCardId?: string;
  origins?: Array<{ path: string; value: unknown }>;
  locked?: boolean;
}

interface SafeUnresolvedRelation {
  path: string;
  value: unknown;
  reason: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function escapePointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function normalizeActuality(value: unknown): RelationshipActuality {
  return value === 'established' || value === 'planned' || value === 'unknown' ? value : 'unknown';
}

function normalizeDirection(value: unknown): RelationshipDirection {
  return value === 'directed' || value === 'symmetric' || value === 'unknown' ? value : 'unknown';
}

function normalizeAssertionKind(value: unknown): RelationshipAssertionKind {
  return value === 'objective' || value === 'subjective' || value === 'unknown' ? value : 'unknown';
}

function normalizeAssetCardType(value: unknown): AssetCard['type'] {
  return value === 'character' ||
    value === 'golden_finger' ||
    value === 'location' ||
    value === 'lore' ||
    value === 'organization' ||
    value === 'prop' ||
    value === 'rule' ||
    value === 'visual_motif'
    ? value
    : 'character';
}

function coerceGraph(rawGraph: unknown): {
  present: boolean;
  nodes: SafeGraphNode[];
  edges: SafeGraphEdge[];
  unresolvedRelations: SafeUnresolvedRelation[];
  canonicalInput: RelationshipGraph;
} {
  if (!isRecord(rawGraph)) {
    return {
      present: false,
      nodes: [],
      edges: [],
      unresolvedRelations: [],
      canonicalInput: { nodes: [], edges: [], version: 0, updatedBy: 'agent' },
    };
  }

  const rawNodes = Array.isArray(rawGraph.nodes) ? rawGraph.nodes : [];
  const rawEdges = Array.isArray(rawGraph.edges) ? rawGraph.edges : [];
  const rawUnresolved = Array.isArray(rawGraph.unresolvedRelations)
    ? rawGraph.unresolvedRelations
    : [];

  const nodes: SafeGraphNode[] = [];
  for (const item of rawNodes) {
    if (!isRecord(item)) continue;
    if (typeof item.id !== 'string' || item.id.length === 0) continue;
    if (typeof item.assetCardId !== 'string' || item.assetCardId.length === 0) continue;
    nodes.push({
      id: item.id,
      assetCardId: item.assetCardId,
      label: typeof item.label === 'string' ? item.label : '',
      type: normalizeAssetCardType(item.type),
      locked: typeof item.locked === 'boolean' ? item.locked : undefined,
    });
  }

  const edges: SafeGraphEdge[] = [];
  for (let i = 0; i < rawEdges.length; i++) {
    const item = rawEdges[i];
    if (!isRecord(item)) continue;
    if (typeof item.from !== 'string' || item.from.length === 0) continue;
    if (typeof item.to !== 'string' || item.to.length === 0) continue;
    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : `edge-${i}`;
    const relationType =
      typeof item.relationType === 'string' && item.relationType.length > 0
        ? item.relationType
        : 'custom';
    const originalRelationType =
      typeof item.originalRelationType === 'string' && item.originalRelationType.length > 0
        ? item.originalRelationType
        : undefined;
    const origins = Array.isArray(item.origins)
      ? item.origins
          .filter((o): o is Record<string, unknown> => isRecord(o) && typeof o.path === 'string')
          .map((o) => ({ path: o.path as string, value: o.value }))
      : undefined;
    edges.push({
      id,
      from: item.from,
      to: item.to,
      relationType,
      originalRelationType,
      label: typeof item.label === 'string' && item.label.length > 0 ? item.label : undefined,
      actuality: normalizeActuality(item.actuality),
      direction: normalizeDirection(item.direction),
      assertionKind: normalizeAssertionKind(item.assertionKind),
      perspectiveCardId:
        typeof item.perspectiveCardId === 'string' && item.perspectiveCardId.length > 0
          ? item.perspectiveCardId
          : undefined,
      origins,
      locked: typeof item.locked === 'boolean' ? item.locked : undefined,
    });
  }

  const unresolvedRelations: SafeUnresolvedRelation[] = [];
  for (const item of rawUnresolved) {
    if (!isRecord(item)) continue;
    if (typeof item.path !== 'string' || item.path.length === 0) continue;
    unresolvedRelations.push({
      path: item.path,
      value: item.value,
      reason: typeof item.reason === 'string' && item.reason.length > 0 ? item.reason : 'unknown',
    });
  }

  const hasGraphData = nodes.length > 0 || edges.length > 0 || unresolvedRelations.length > 0;

  return {
    present: hasGraphData,
    nodes,
    edges,
    unresolvedRelations,
    canonicalInput: {
      nodes: nodes.map((n) => ({
        id: n.id,
        assetCardId: n.assetCardId,
        label: n.label,
        type: n.type,
        locked: Boolean(n.locked),
      })),
      edges: edges.map((e) => ({
        id: e.id,
        from: e.from,
        to: e.to,
        relationType: ([
          'family',
          'alliance',
          'romance',
          'rivalry',
          'mentor',
          'secret',
          'debt',
          'organization',
          'custom',
        ].includes(e.relationType)
          ? e.relationType
          : 'custom') as RelationshipGraph['edges'][number]['relationType'],
        originalRelationType:
          e.originalRelationType ??
          ([
            'family',
            'alliance',
            'romance',
            'rivalry',
            'mentor',
            'secret',
            'debt',
            'organization',
            'custom',
          ].includes(e.relationType)
            ? undefined
            : e.relationType),
        label: e.label,
        actuality: e.actuality,
        direction: e.direction,
        assertionKind: e.assertionKind,
        perspectiveCardId: e.perspectiveCardId,
        origins: e.origins,
        sourceRefs: [],
        locked: Boolean(e.locked),
      })),
      unresolvedRelations,
      version: 0,
      updatedBy: 'agent',
    },
  };
}

function readLegacyCardRelationships(card: AssetCard): Array<{
  targetId: string;
  relationType?: string;
  label?: string;
  raw: Record<string, unknown>;
}> {
  if (!Array.isArray(card.relationships)) return [];
  const out: Array<{
    targetId: string;
    relationType?: string;
    label?: string;
    raw: Record<string, unknown>;
  }> = [];
  for (const r of card.relationships) {
    if (!isRecord(r) || typeof r.targetId !== 'string' || r.targetId.length === 0) continue;
    out.push({
      targetId: r.targetId,
      relationType:
        typeof r.relationType === 'string' && r.relationType.length > 0
          ? r.relationType
          : undefined,
      label: typeof r.label === 'string' && r.label.length > 0 ? r.label : undefined,
      raw: r,
    });
  }
  return out;
}

/**
 * 从 `creativeFields.relationship_graph` 投影单张设定卡的关系读面。
 *
 * - 当 `rawGraph` 含节点/边/待解析记录时，以 `relationship_graph` 为唯一主展示权威；
 *   若 `card.relationships` 仍有未被图覆盖的残留边，转入 `conflicts` 呈现冲突而不混入主列表。
 * - 当 `rawGraph` 缺席或为空（尚未迁移的旧项目或仅注入 `card.relationships` 的单测）且
 *   `card.relationships` 非空时，提供只读兼容回退（`fromLegacyFallback = true`）。
 */
export function projectCardRelationshipView(
  card: AssetCard,
  rawGraph: unknown,
  resolveCardName?: (id: string) => string | null,
): CardRelationshipView {
  const {
    present,
    nodes,
    edges: graphEdges,
    unresolvedRelations,
    canonicalInput,
  } = coerceGraph(rawGraph);
  const legacyItems = readLegacyCardRelationships(card);

  const matchingNodes = nodes.filter((n) => n.assetCardId === card.id);
  const hasDuplicateNodeId = matchingNodes.some(
    (m) => nodes.filter((n) => n.id === m.id).length !== 1,
  );
  const nodeMappingStatus: CardRelationshipView['nodeMappingStatus'] =
    matchingNodes.length === 1 && !hasDuplicateNodeId
      ? 'mapped'
      : matchingNodes.length > 1 || hasDuplicateNodeId
        ? 'ambiguous'
        : 'unmapped';

  const ownedNodeIds = new Set(matchingNodes.map((n) => n.id));
  const allNodeIds = new Set(nodes.map((n) => n.id));

  const canonicalProjected = present ? projectCardRelationships(card.id, canonicalInput) : [];

  const projectedEdges: ProjectedRelationshipEdge[] = [];
  const conflicts: ProjectedRelationshipConflict[] = [];
  const escapedCardId = escapePointer(card.id);
  const cardRelPointerPrefix = `/asset_cards/${escapedCardId}/relationships/`;

  // 统计同一端点对上的边数，用于标记平行/冲突边
  const endpointPairCounts = new Map<string, number>();

  for (const edge of graphEdges) {
    const fromOwned =
      ownedNodeIds.has(edge.from) ||
      (matchingNodes.length === 0 && !allNodeIds.has(edge.from) && edge.from === card.id);
    const toOwned =
      ownedNodeIds.has(edge.to) ||
      (matchingNodes.length === 0 && !allNodeIds.has(edge.to) && edge.to === card.id);
    if (!fromOwned && !toOwned) continue;

    const pairKey = [edge.from, edge.to].sort().join('↔');
    endpointPairCounts.set(pairKey, (endpointPairCounts.get(pairKey) ?? 0) + 1);
  }

  for (const edge of graphEdges) {
    const fromOwned =
      ownedNodeIds.has(edge.from) ||
      (matchingNodes.length === 0 && !allNodeIds.has(edge.from) && edge.from === card.id);
    const toOwned =
      ownedNodeIds.has(edge.to) ||
      (matchingNodes.length === 0 && !allNodeIds.has(edge.to) && edge.to === card.id);
    if (!fromOwned && !toOwned) continue;

    const direction = edge.direction ?? 'unknown';
    const actuality = edge.actuality ?? 'unknown';
    const assertionKind = edge.assertionKind ?? 'unknown';

    let orientation: RelationshipOrientation;
    let peerNodeId: string;
    if (fromOwned && toOwned) {
      orientation = 'self';
      peerNodeId = edge.to;
    } else if (fromOwned) {
      orientation = direction === 'symmetric' ? 'symmetric' : 'outbound';
      peerNodeId = edge.to;
    } else {
      // 入向边：仅当 direction === 'symmetric' 时为双向对称；directed 与 unknown 均明确标为入向
      orientation = direction === 'symmetric' ? 'symmetric' : 'inbound';
      peerNodeId = edge.from;
    }

    const peerNodes = nodes.filter((n) => n.id === peerNodeId);
    let peerCardId: string | null = null;
    let peerCardName: string | null = null;
    let peerFallbackLabel = peerNodeId;
    let canOpenPeerCard = false;
    let missingEndpoint = false;
    let missingReason: EndpointGapReason | undefined;

    if (peerNodes.length === 0) {
      // 若悬挂边直接写了某张已存在卡的 id 但缺 node，仍作为 missing-node 缺口提示而不丢边
      missingEndpoint = true;
      missingReason = 'missing-node';
      peerFallbackLabel = peerNodeId;
    } else if (peerNodes.length > 1) {
      missingEndpoint = true;
      missingReason = 'ambiguous-node';
      peerFallbackLabel = peerNodeId;
    } else {
      const peerNode = peerNodes[0]!;
      peerCardId = peerNode.assetCardId;
      const sameCardNodes = nodes.filter((n) => n.assetCardId === peerCardId);
      const resolvedName = resolveCardName ? resolveCardName(peerCardId) : null;

      if (sameCardNodes.length > 1) {
        missingEndpoint = true;
        missingReason = 'ambiguous-card-node';
        peerCardName = resolvedName;
        peerFallbackLabel = resolvedName ?? (peerNode.label || peerCardId);
        canOpenPeerCard = false;
      } else if (resolvedName === null) {
        // 未传入 resolveCardName（如纯组件单测未传回调）或目标卡不在 asset_cards
        missingEndpoint = true;
        missingReason = 'missing-card';
        peerCardName = null;
        peerFallbackLabel =
          peerNode.label && peerNode.label !== peerCardId
            ? `${peerNode.label} (${peerCardId})`
            : peerCardId;
        canOpenPeerCard = false;
      } else {
        missingEndpoint = false;
        peerCardName = resolvedName;
        peerFallbackLabel = resolvedName;
        canOpenPeerCard = true;
      }
    }

    const pairKey = [edge.from, edge.to].sort().join('↔');
    const hasParallelConflict = (endpointPairCounts.get(pairKey) ?? 0) > 1;
    const hasOriginConflict = (edge.origins?.length ?? 0) > 1;

    const perspectiveCardName =
      edge.perspectiveCardId && resolveCardName ? resolveCardName(edge.perspectiveCardId) : null;

    projectedEdges.push({
      id: edge.id,
      orientation,
      peerNodeId,
      peerCardId,
      peerCardName,
      peerFallbackLabel,
      canOpenPeerCard,
      missingEndpoint,
      missingReason,
      relationType: edge.relationType,
      originalRelationType: edge.originalRelationType,
      label: edge.label,
      actuality,
      direction,
      assertionKind,
      perspectiveCardId: edge.perspectiveCardId,
      perspectiveCardName,
      locked: edge.locked,
      hasConflict: hasParallelConflict || hasOriginConflict,
      origins: edge.origins,
    });
  }

  // 收集 graph.unresolvedRelations 中归属当前卡（源或目标）的冲突记录
  for (let i = 0; i < unresolvedRelations.length; i++) {
    const item = unresolvedRelations[i]!;
    const fromCardPath = item.path.startsWith(cardRelPointerPrefix);
    const valRecord = isRecord(item.value) ? item.value : null;
    const targetsThisCard =
      valRecord !== null &&
      (valRecord.targetId === card.id || valRecord.from === card.id || valRecord.to === card.id);
    if (!fromCardPath && !targetsThisCard) continue;

    conflicts.push({
      id: `unresolved-${i}-${item.path}`,
      path: item.path,
      reason: item.reason,
      targetId:
        valRecord && typeof valRecord.targetId === 'string' ? valRecord.targetId : undefined,
      relationType:
        valRecord && typeof valRecord.relationType === 'string'
          ? valRecord.relationType
          : undefined,
      label: valRecord && typeof valRecord.label === 'string' ? valRecord.label : undefined,
      rawValue: item.value,
    });
  }

  // 当 relationship_graph 在场时，检查 card.relationships 是否有与关系图不一致的旧残留边
  if (present && legacyItems.length > 0) {
    for (let i = 0; i < legacyItems.length; i++) {
      const legacy = legacyItems[i]!;
      const pointer = `${cardRelPointerPrefix}${i}`;
      const alreadyInUnresolved = conflicts.some((c) => c.path === pointer);
      if (alreadyInUnresolved) continue;

      const matchedInGraph =
        canonicalProjected.some(
          (p) =>
            p.targetId === legacy.targetId &&
            p.relationType === (legacy.relationType ?? 'custom') &&
            p.label === (legacy.label ?? ''),
        ) ||
        projectedEdges.some(
          (e) =>
            (e.peerCardId === legacy.targetId || e.peerNodeId === legacy.targetId) &&
            (e.originalRelationType ?? e.relationType) ===
              (legacy.relationType ?? e.relationType) &&
            (e.label ?? '') === (legacy.label ?? ''),
        );

      if (!matchedInGraph) {
        conflicts.push({
          id: `legacy-conflict-${i}`,
          path: pointer,
          reason: 'legacy-card-relationship-conflict',
          targetId: legacy.targetId,
          relationType: legacy.relationType,
          label: legacy.label,
          rawValue: legacy.raw,
        });
      }
    }
  }

  // 兼容回退：仅当 relationship_graph 完全缺席/空，且卡上仍有未迁移的 legacy relationships 时只读展示
  if (!present && projectedEdges.length === 0 && conflicts.length === 0 && legacyItems.length > 0) {
    const fallbackEdges: ProjectedRelationshipEdge[] = legacyItems.map((rel, index) => {
      const resolvedName = resolveCardName ? resolveCardName(rel.targetId) : null;
      const isKnownType = [
        'family',
        'alliance',
        'romance',
        'rivalry',
        'mentor',
        'secret',
        'debt',
        'organization',
        'custom',
      ].includes(rel.relationType ?? '');
      return {
        id: `legacy-${card.id}-${index}`,
        orientation: 'outbound',
        peerNodeId: rel.targetId,
        peerCardId: rel.targetId,
        peerCardName: resolvedName,
        peerFallbackLabel: resolvedName ?? rel.targetId,
        canOpenPeerCard: resolvedName !== null,
        missingEndpoint: resolvedName === null,
        missingReason: resolvedName === null ? 'missing-card' : undefined,
        relationType: isKnownType ? (rel.relationType as string) : 'custom',
        originalRelationType: !isKnownType ? rel.relationType : undefined,
        label: rel.label,
        actuality: 'unknown',
        direction: 'unknown',
        assertionKind: 'unknown',
        hasConflict: false,
      };
    });

    return {
      cardId: card.id,
      nodeIds: [],
      nodeMappingStatus: 'unmapped',
      canonicalProjected: [],
      edges: fallbackEdges,
      conflicts: [],
      fromLegacyFallback: true,
    };
  }

  return {
    cardId: card.id,
    nodeIds: matchingNodes.map((n) => n.id),
    nodeMappingStatus,
    canonicalProjected,
    edges: projectedEdges,
    conflicts,
    fromLegacyFallback: false,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 写章链节点权威序单源镜像（UI 包不依赖 agent 包，本地镜像 CHAPTER_CHAIN_NODE_IDS 与
// CHAPTER_CHAIN_COMPACT_POST_WRITE_NODE_IDS）。对拍门见 test/chainTimeline.test.ts。
// ─────────────────────────────────────────────────────────────────────────────

const CHAIN_BACKBONE_NODE_ORDER: readonly string[] = [
  'brief-compiler-node',
  'brief-reviewer-node',
  'revision-optimizer-node',
  'draft-writer-agent',
  'revision-guard-agent',
  'lint-node',
  'multi-review-agent',
  'completeness-verify-node',
  'route-agent',
];

/** 全量五轴写章链节点序（9 主干 + 14 提取结算 = 23 节点）。 */
export const CHAIN_NODE_ORDER: readonly string[] = [
  ...CHAIN_BACKBONE_NODE_ORDER,
  'world-extractor-physical',
  'world-extractor-cognitive',
  'world-extractor-emotional',
  'world-extractor-relational',
  'world-extractor-factional',
  'world-merge-node',
  'emotion-verify-node',
  'promise-emergence-node',
  'arc-emergence-node',
  'chapter-summary-node',
  'storytime-drift-node',
  'mention-ledger-node',
  'story-sync-agent',
  'feedback-ledger-node',
];

/** 精简写后链节点序（9 主干 + 2 精简写后提取结算 = 11 节点）。 */
export const CHAIN_COMPACT_NODE_ORDER: readonly string[] = [
  ...CHAIN_BACKBONE_NODE_ORDER,
  'post-write-extract',
  'post-write-settle',
];

const COMPACT_EXTRACT_NODE_IDS: ReadonlySet<string> = new Set([
  'post-write-extract',
  'post-write-settle',
]);

const FULL_EXTRACT_NODE_IDS: ReadonlySet<string> = new Set(
  CHAIN_NODE_ORDER.slice(CHAIN_BACKBONE_NODE_ORDER.length),
);

export type ObservedChainPostWriteMode = 'compact' | 'full' | null;

/** 判定观测到的写章链是否处于 11 步精简写后模式（`compact_budgeted`）。 */
export function isCompactChainObserved(
  nodeIds: Iterable<string | null | undefined>,
  totalNodeCount?: number,
): boolean {
  let hasFullExtract = false;
  for (const id of nodeIds) {
    if (!id) continue;
    if (COMPACT_EXTRACT_NODE_IDS.has(id)) return true;
    if (FULL_EXTRACT_NODE_IDS.has(id)) hasFullExtract = true;
  }
  return !hasFullExtract && totalNodeCount === CHAIN_COMPACT_NODE_ORDER.length;
}

/** 按观测到的链模式解析权威节点序（精简链 11 步 / 全量五轴 23 步）。 */
export function resolveChainNodeOrder(
  nodeIds: Iterable<string | null | undefined>,
  totalNodeCount?: number,
): readonly string[] {
  return isCompactChainObserved(nodeIds, totalNodeCount)
    ? CHAIN_COMPACT_NODE_ORDER
    : CHAIN_NODE_ORDER;
}

/** 判定已进入提取段或可确定的写后同步模式（精简 / 全量五轴 / 尚未进入提取段）。 */
export function resolveObservedChainPostWriteMode(
  nodeIds: Iterable<string | null | undefined>,
  totalNodeCount?: number,
): ObservedChainPostWriteMode {
  if (isCompactChainObserved(nodeIds, totalNodeCount)) return 'compact';
  for (const id of nodeIds) {
    if (id && FULL_EXTRACT_NODE_IDS.has(id)) return 'full';
  }
  return null;
}

/** 节点步进条兜底显示名（表外节点机械去后缀）。 */
export function chainNodeLabel(nodeId: string): string {
  return nodeId.replace(/-(node|agent)$/, '');
}

/** 任务胶囊步数分母快捷解析（复用 resolveChainNodeOrder）。 */
export function resolveChainRunTotalSteps(chain: {
  completedNodes: readonly string[];
  currentNodeId: string | null;
  streamNodeId: string | null;
  totalNodeCount?: number;
}): number {
  return resolveChainNodeOrder(
    [...chain.completedNodes, chain.currentNodeId, chain.streamNodeId],
    chain.totalNodeCount,
  ).length;
}

/** Monotonic display progress count that never regresses on self-review loop re-entry. */
export function resolveMonotonicCompletedCount(chain: {
  completedNodes?: readonly string[];
  completedNodeCount?: number;
  maxCompletedNodeCount?: number;
}): number {
  return Math.max(
    chain.completedNodes?.length ?? 0,
    chain.completedNodeCount ?? 0,
    chain.maxCompletedNodeCount ?? 0,
  );
}

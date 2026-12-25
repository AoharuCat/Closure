import {
  resolveDeepInquiryRuntimeLimits,
  type DeepInquiryRunSummary,
  type DeepInquiryRuntimeLimits,
  type InquiryDagNodeKind,
  type InquiryNodeLifecycleState,
  type InquiryNodeView,
  type InquiryPathEntry,
  type InquiryPendingAuthorPrompt,
  type InquirySisterCardView,
  type LivingGapTreeNodeProjection,
  type LivingGapTreeSnapshot,
} from '@closure/shared-contracts';

/**
 * Normalizes a branch/gap topic or explicit key into a canonical dedup key.
 * Collapses whitespace, punctuation, and case while preserving CJK + alphanumeric tokens.
 */
export function normalizeInquiryPathKey(raw: string): string {
  const cleaned = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000_\-—–·•:：;；,，.。!！?？()（）\[\]【】《》「」『』"'`~|/\\]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return 'unnamed-path';
  return cleaned.slice(0, 96);
}

/**
 * Infers the Wave 18A lifecycle state for a node row, preserving backward compatibility
 * with legacy persisted nodes that only carry `status` and `kind`.
 */
export function resolveEffectiveNodeLifecycleState(
  node: InquiryNodeView,
): InquiryNodeLifecycleState {
  if (node.lifecycleState) return node.lifecycleState;
  if (node.pendingAuthorPrompt) return 'awaiting_author';
  switch (node.status) {
    case 'completed':
      return 'completed';
    case 'error':
      return 'failed';
    case 'blocked':
      return 'awaiting_author';
    case 'running':
    case 'retrying':
      if (node.kind === 'plan') return 'planning';
      if (node.kind === 'red_team') return 'critiquing';
      if (node.kind === 'dispose') return 'disposing';
      if (node.kind === 'divergence') return 'diverging';
      if (node.kind === 'decision' || node.kind === 'report') return 'deciding';
      return 'executing';
    default:
      return 'planning';
  }
}

export function resolveEffectiveNodeKind(node: InquiryNodeView): InquiryDagNodeKind {
  if (node.nodeKind) return node.nodeKind;
  if ((node.parentNodeIds?.length ?? 0) > 1 || node.kind === 'join_merge') return 'join';
  if ((node.realDepth ?? node.depth) === 0 || node.kind === 'plan') return 'root';
  if (node.coverageStatus === 'gap') return 'gap';
  return 'possibility';
}

export interface BuildLivingGapTreeInput {
  readonly summary: DeepInquiryRunSummary;
  readonly limits: DeepInquiryRuntimeLimits;
  readonly userInstructions: readonly string[];
  readonly nodes: readonly InquiryNodeView[];
  readonly cards: readonly InquirySisterCardView[];
  readonly paths: readonly InquiryPathEntry[];
  readonly nowMs?: number;
}

const ACTIVE_LIFECYCLE_STATES = new Set<InquiryNodeLifecycleState>([
  'planning',
  'executing',
  'synthesizing',
  'followup',
  'critiquing',
  'disposing',
  'diverging',
  'filling_gaps',
  'deciding',
]);

/**
 * Deterministically projects a `LivingGapTreeSnapshot` directly from SQLite state.
 * Zero LLM calls, zero hallucination — suitable for Leader tail notices and UI views.
 */
export function buildLivingGapTreeSnapshotFromData(
  input: BuildLivingGapTreeInput,
): LivingGapTreeSnapshot {
  const limits = resolveDeepInquiryRuntimeLimits(input.limits);
  const cardsByNode = new Map<string, InquirySisterCardView[]>();
  for (const card of input.cards) {
    const list = cardsByNode.get(card.nodeId);
    if (list) list.push(card);
    else cardsByNode.set(card.nodeId, [card]);
  }

  let currentMaxDepthReached = 0;
  let activeNodes = 0;
  let completedNodes = 0;
  let awaitingAuthorNodes = 0;

  const awaitingPrompts: Array<{
    nodeId: string;
    title: string;
    realDepth: number;
    prompt: InquiryPendingAuthorPrompt;
  }> = [];

  const projectedNodes: LivingGapTreeNodeProjection[] = input.nodes.map((node) => {
    const realDepth = Math.max(0, Math.min(12, Math.trunc(node.realDepth ?? node.depth ?? 0)));
    if (realDepth > currentMaxDepthReached) currentMaxDepthReached = realDepth;

    const lifecycleState = resolveEffectiveNodeLifecycleState(node);
    const nodeKind = resolveEffectiveNodeKind(node);

    if (lifecycleState === 'completed') completedNodes += 1;
    else if (lifecycleState === 'awaiting_author') awaitingAuthorNodes += 1;
    else if (ACTIVE_LIFECYCLE_STATES.has(lifecycleState)) activeNodes += 1;

    if (lifecycleState === 'awaiting_author' && node.pendingAuthorPrompt) {
      awaitingPrompts.push({
        nodeId: node.nodeId,
        title: node.title,
        realDepth,
        prompt: node.pendingAuthorPrompt,
      });
    }

    const nodeCards = cardsByNode.get(node.nodeId) ?? [];
    const completedCardCount = nodeCards.filter((c) => c.status === 'completed').length;

    return {
      nodeId: node.nodeId,
      title: node.title,
      question: node.question,
      nodeKind,
      realDepth,
      lifecycleState,
      parentNodeIds: [...(node.parentNodeIds ?? [])],
      blockedByNodeIds: [...(node.blockedByNodeIds ?? [])],
      ...(node.pathKey ? { pathKey: node.pathKey } : {}),
      ...(node.anchorRef ? { anchorRef: node.anchorRef } : {}),
      ...(node.pendingAuthorPrompt ? { pendingAuthorPrompt: node.pendingAuthorPrompt } : {}),
      ...(node.summaryExcerpt ? { summaryExcerpt: node.summaryExcerpt } : {}),
      completedCardCount,
      totalCardCount: nodeCards.length,
    };
  });

  const deferredPathsCount = input.paths.filter((p) => p.status === 'deferred').length;
  const rejectedPathsCount = input.paths.filter((p) => p.status === 'rejected_with_reason').length;

  const lines: string[] = [
    `[活体缺口树 · ${input.summary.title} (${input.summary.runId})]`,
    `状态=${input.summary.status} | 模式=${limits.executionMode} | 深度=${currentMaxDepthReached}/${limits.maxDepth} | 节点=${projectedNodes.length}/${limits.maxNodes} (活跃 ${activeNodes} / 完成 ${completedNodes} / 待拍板 ${awaitingAuthorNodes}) | 账本(延后 ${deferredPathsCount} / 拒否 ${rejectedPathsCount})`,
  ];

  if (input.userInstructions.length > 0) {
    lines.push(
      `作者约束(${input.userInstructions.length})：${input.userInstructions
        .slice(0, 3)
        .map((s) => s.slice(0, 60))
        .join('；')}`,
    );
  }

  if (awaitingPrompts.length > 0) {
    lines.push('待作者单点拍板：');
    for (const item of awaitingPrompts.slice(0, 5)) {
      lines.push(
        `- [L${item.realDepth} · ${item.nodeId} · ${item.prompt.kind}] ${item.title}：${item.prompt.summary.slice(0, 120)}`,
      );
    }
  }

  const activeList = projectedNodes.filter((n) => ACTIVE_LIFECYCLE_STATES.has(n.lifecycleState));
  if (activeList.length > 0) {
    lines.push('推进中分支：');
    for (const item of activeList.slice(0, 6)) {
      const joinTag = item.parentNodeIds.length > 1 ? ` [Join×${item.parentNodeIds.length}]` : '';
      lines.push(
        `- [L${item.realDepth} · ${item.nodeKind}${joinTag} · ${item.lifecycleState}] ${item.title} (${item.completedCardCount}/${item.totalCardCount}卡)`,
      );
    }
  }

  return {
    runId: input.summary.runId,
    title: input.summary.title,
    status: input.summary.status,
    executionMode: limits.executionMode,
    limits,
    currentMaxDepthReached,
    totalNodes: projectedNodes.length,
    activeNodes,
    completedNodes,
    awaitingAuthorNodes,
    deferredPathsCount,
    rejectedPathsCount,
    userInstructions: [...input.userInstructions],
    nodes: projectedNodes,
    awaitingPrompts,
    paths: [...input.paths],
    compactMarkdown: lines.join('\n'),
    generatedAtMs: input.nowMs ?? Date.now(),
  };
}

/**
 * Projects a bounded, token-safe Leader tail-note brief from a `LivingGapTreeSnapshot`.
 */
export function projectLivingGapTreeBriefForLeader(snapshot: LivingGapTreeSnapshot): {
  readonly runId: string;
  readonly title: string;
  readonly status: string;
  readonly executionMode: string;
  readonly currentMaxDepthReached: number;
  readonly maxDepth: number;
  readonly completedNodes: number;
  readonly totalNodes: number;
  readonly activeNodes: number;
  readonly awaitingPrompts: ReadonlyArray<{
    readonly nodeId: string;
    readonly title: string;
    readonly realDepth: number;
    readonly kind: string;
    readonly summary: string;
  }>;
  readonly topOpenGap?: string;
  readonly decidedConstraints: readonly string[];
} {
  const openGapPath = snapshot.paths.find(
    (p) =>
      (p.kind === 'gap' && (p.status === 'proposed' || p.status === 'active')) ||
      p.status === 'deferred',
  );
  const openGapNode = snapshot.nodes.find(
    (n) =>
      n.nodeKind === 'gap' && n.lifecycleState !== 'completed' && n.lifecycleState !== 'cancelled',
  );
  const topOpenGap = openGapPath
    ? `${openGapPath.topic}（${openGapPath.status}）`
    : openGapNode
      ? `${openGapNode.title}（L${openGapNode.realDepth} · ${openGapNode.lifecycleState}）`
      : undefined;

  const pathConstraints = snapshot.paths
    .map((p) => p.authorConstraint?.trim())
    .filter((c): c is string => Boolean(c));
  const decidedConstraints = [...new Set([...snapshot.userInstructions, ...pathConstraints])].slice(
    0,
    5,
  );

  return {
    runId: snapshot.runId,
    title: snapshot.title,
    status: snapshot.status,
    executionMode: snapshot.executionMode,
    currentMaxDepthReached: snapshot.currentMaxDepthReached,
    maxDepth: snapshot.limits.maxDepth,
    completedNodes: snapshot.completedNodes,
    totalNodes: snapshot.totalNodes,
    activeNodes: snapshot.activeNodes,
    awaitingPrompts: snapshot.awaitingPrompts.slice(0, 3).map((aw) => ({
      nodeId: aw.nodeId,
      title: aw.title,
      realDepth: aw.realDepth,
      kind: aw.prompt.kind,
      summary: aw.prompt.summary.slice(0, 120),
    })),
    ...(topOpenGap ? { topOpenGap } : {}),
    decidedConstraints,
  };
}

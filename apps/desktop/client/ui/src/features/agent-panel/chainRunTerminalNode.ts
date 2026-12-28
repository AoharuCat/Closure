const CONDITIONAL_BRANCH_NODES: ReadonlySet<string> = new Set([
  'revision-optimizer-node',
  'revision-guard-agent',
]);

export type ChainTerminalNodeInput = {
  orderedNodes: readonly string[];
  completedNodes: readonly string[];
  currentNodeId: string | null;
  errorNodeId: string | null;
  streamNodeId: string | null;
  terminal: boolean;
};

/**
 * Attribute the display node for an interrupted/failed chain run.
 * - Prefer explicit errorNodeId, uncompleted streamNodeId, or uncompleted currentNodeId.
 * - If the planning review (`brief-reviewer-node`) just completed and halted/escalated, attribute
 *   to `brief-reviewer-node` instead of stepping onto an unentered conditional branch node.
 * - Otherwise advance to the next uncompleted node while skipping unentered conditional branches
 *   (`revision-optimizer-node`, `revision-guard-agent`).
 */
export function resolveChainTerminalNode(input: ChainTerminalNodeInput): string | null {
  const { orderedNodes, completedNodes, currentNodeId, errorNodeId, streamNodeId, terminal } =
    input;
  if (!terminal) return currentNodeId;
  if (errorNodeId) return errorNodeId;

  const completedSet = new Set(completedNodes);
  if (streamNodeId && !completedSet.has(streamNodeId)) return streamNodeId;
  if (currentNodeId && !completedSet.has(currentNodeId)) return currentNodeId;

  const lastCompletedNodeId =
    completedNodes.length > 0 ? (completedNodes[completedNodes.length - 1] ?? null) : null;
  const anchoredDoneId =
    currentNodeId && completedSet.has(currentNodeId)
      ? currentNodeId
      : currentNodeId === null
        ? lastCompletedNodeId
        : null;
  if (anchoredDoneId === 'brief-reviewer-node') return 'brief-reviewer-node';

  const isSkippedBranch = (id: string) =>
    CONDITIONAL_BRANCH_NODES.has(id) &&
    id !== errorNodeId &&
    id !== streamNodeId &&
    id !== currentNodeId;

  if (completedNodes.length > 0) {
    const anchorId =
      currentNodeId && completedSet.has(currentNodeId) ? currentNodeId : lastCompletedNodeId;
    const anchorIdx = anchorId ? orderedNodes.indexOf(anchorId) : -1;
    if (anchorIdx >= 0) {
      for (let i = anchorIdx + 1; i < orderedNodes.length; i += 1) {
        const candidate = orderedNodes[i];
        if (candidate && !completedSet.has(candidate) && !isSkippedBranch(candidate)) {
          return candidate;
        }
      }
      return currentNodeId ?? lastCompletedNodeId;
    }
    const firstPending = orderedNodes.find((id) => !completedSet.has(id) && !isSkippedBranch(id));
    if (firstPending) return firstPending;
  }

  return currentNodeId ?? lastCompletedNodeId;
}

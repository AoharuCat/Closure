/**
 * Horizontal Swimlane Version Tree & Branch Evolution Layout Algorithm.
 *
 * Synced with LBEILC/NovelAIPromptStudio main `src/lib/versionTree.ts` (GPL-3.0-only)
 * and extended for Closure's pure-TS horizontal swimlane graph renderer:
 * - Row 0 main trunk extends rightward; sibling children 2..k allocate new branch rows.
 * - Nodes of the same generation share the exact same column (`col === depth`).
 * - Computes SVG elbow polyline coordinates (`pathD`) and active-node-to-root ancestor chain.
 * - Computes branch/version/total-image stats, subtree folding, and tag/text search filtering.
 *
 * Zero React/DOM dependencies.
 */

import type { WorkVersion } from '../shared/generation';

export interface VersionTreeIndex<T extends { id: string; parentId: string | null } = WorkVersion> {
  readonly byId: Map<string, T>;
  readonly children: Map<string, T[]>;
  readonly descendants: Map<string, T[]>;
  readonly last: Map<string, number>;
}

/**
 * Upstream iterative postorder tree builder (stack-safe on deep version chains).
 * Preserves original sibling and depth-first ordering.
 */
export function createVersionTree<T extends { id: string; parentId: string | null } = WorkVersion>(
  versions: readonly T[],
): VersionTreeIndex<T> {
  const byId = new Map(versions.map((v) => [v.id, v]));
  const children = new Map<string, T[]>();
  const descendants = new Map<string, T[]>();
  const last = new Map<string, number>();
  const positions = new Map(versions.map((v, i) => [v.id, i]));

  for (const v of versions) {
    if (!v.parentId || !byId.has(v.parentId)) continue;
    const siblings = children.get(v.parentId) ?? [];
    siblings.push(v);
    children.set(v.parentId, siblings);
  }

  const pending = versions.map((v) => ({ v, exit: false }));
  const visiting = new Set<string>();
  while (pending.length) {
    const { v, exit } = pending.pop()!;
    if (descendants.has(v.id)) continue;
    if (!exit) {
      if (visiting.has(v.id)) continue;
      visiting.add(v.id);
      pending.push({ v, exit: true });
      const kids = children.get(v.id) ?? [];
      for (let i = kids.length - 1; i >= 0; i--) {
        pending.push({ v: kids[i]!, exit: false });
      }
    } else {
      const kids = children.get(v.id) ?? [];
      descendants.set(v.id, [v, ...kids.flatMap((c) => descendants.get(c.id) ?? [])]);
      last.set(v.id, Math.max(positions.get(v.id)!, ...kids.map((c) => last.get(c.id) ?? -1)));
    }
  }

  return { byId, children, descendants, last };
}

export interface VersionTreeNodeInput {
  readonly id: string;
  readonly parentId: string | null;
  readonly branchId?: string | null;
  readonly branchName?: string | null;
  readonly label?: string | null;
  readonly imageCount?: number;
  readonly tags?: readonly string[];
  readonly searchText?: string;
  readonly badges?: readonly string[];
  readonly createdAt?: string;
}

export interface VersionTreeLayoutOptions {
  /** Active node whose chain back to root should be highlighted. */
  readonly activeNodeId?: string | null;
  /** Node IDs whose descendant subtrees are currently collapsed. */
  readonly collapsedIds?: ReadonlySet<string> | readonly string[];
  /** Optional tag or keyword search query (case-insensitive substring / whitespace-AND). */
  readonly searchQuery?: string | null;
  /** Keep ancestors of matched nodes visible during search (default: true). */
  readonly keepAncestorsOnSearch?: boolean;
  /** Card width in px (default: 180). */
  readonly nodeWidth?: number;
  /** Card height in px (default: 96). */
  readonly nodeHeight?: number;
  /** Horizontal gap between columns in px (default: 56). */
  readonly gapX?: number;
  /** Vertical gap between swimlane rows in px (default: 28). */
  readonly gapY?: number;
  /** Canvas outer padding in px (default: 24). */
  readonly padding?: number;
}

export interface VersionTreeLayoutNode<T extends VersionTreeNodeInput = VersionTreeNodeInput> {
  readonly id: string;
  readonly parentId: string | null;
  readonly node: T;
  readonly depth: number;
  /** Strictly equals `depth` so same-generation nodes align in the same column. */
  readonly col: number;
  /** Swimlane row index (0 = primary main trunk). */
  readonly row: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly isRoot: boolean;
  readonly isActive: boolean;
  readonly isOnAncestorChain: boolean;
  readonly collapsed: boolean;
  readonly childCount: number;
  readonly hiddenDescendantCount: number;
  readonly matched: boolean;
}

export interface VersionTreeLayoutEdge {
  readonly id: string;
  readonly parentId: string;
  readonly childId: string;
  readonly fromRow: number;
  readonly toRow: number;
  readonly x1: number;
  readonly y1: number;
  readonly midX: number;
  readonly x2: number;
  readonly y2: number;
  /** Orthogonal elbow SVG path (`M x1 y1 L x2 y2` for same row, or `M x1 y1 H midX V y2 H x2`). */
  readonly pathD: string;
  readonly isAncestorEdge: boolean;
}

export interface VersionTreeStats {
  readonly totalNodes: number;
  readonly visibleNodes: number;
  readonly branchCount: number;
  readonly totalImages: number;
  readonly maxDepth: number;
  readonly rowCount: number;
  readonly matchedCount: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
}

export interface VersionTreeLayoutResult<T extends VersionTreeNodeInput = VersionTreeNodeInput> {
  readonly nodes: VersionTreeLayoutNode<T>[];
  readonly edges: VersionTreeLayoutEdge[];
  readonly ancestorPathIds: string[];
  readonly ancestorEdgeIds: string[];
  readonly matchedIds: string[];
  readonly hiddenIds: string[];
  readonly stats: VersionTreeStats;
}

function normalizeSearchTokens(query: string | null | undefined): string[] {
  if (!query || !query.trim()) return [];
  return query
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .split(/[\s,，]+/)
    .filter(Boolean);
}

function nodeMatchesTokens(node: VersionTreeNodeInput, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  const hay = [
    node.id,
    node.label ?? '',
    node.branchName ?? '',
    node.searchText ?? '',
    ...(node.tags ?? []),
    ...(node.badges ?? []),
  ]
    .join(' ')
    .toLowerCase()
    .replace(/_/g, ' ');
  return tokens.every((tok) => hay.includes(tok));
}

function getAncestorChain<T extends { id: string; parentId: string | null }>(
  byId: ReadonlyMap<string, T>,
  startId: string | null | undefined,
): string[] {
  if (!startId || !byId.has(startId)) return [];
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | null = startId;
  while (cur && byId.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur = byId.get(cur)!.parentId;
  }
  return chain;
}

/**
 * Computes deterministic horizontal swimlane layout coordinates, SVG connector paths,
 * ancestor highlight chain, branch/version/image stats, subtree folding, and tag search filtering.
 */
export function layoutVersionTree<T extends VersionTreeNodeInput>(
  items: readonly T[],
  options: VersionTreeLayoutOptions = {},
): VersionTreeLayoutResult<T> {
  const nodeWidth = Math.max(40, Math.floor(options.nodeWidth ?? 180));
  const nodeHeight = Math.max(32, Math.floor(options.nodeHeight ?? 96));
  const gapX = Math.max(8, Math.floor(options.gapX ?? 56));
  const gapY = Math.max(8, Math.floor(options.gapY ?? 28));
  const padding = Math.max(0, Math.floor(options.padding ?? 24));
  const cellWidth = nodeWidth + gapX;
  const cellHeight = nodeHeight + gapY;

  const tree = createVersionTree(items);
  const collapsedSet: ReadonlySet<string> =
    options.collapsedIds instanceof Set
      ? options.collapsedIds
      : new Set(options.collapsedIds ?? []);

  const searchTokens = normalizeSearchTokens(options.searchQuery);
  const hasSearch = searchTokens.length > 0;
  const keepAncestors = options.keepAncestorsOnSearch !== false;

  const matchedSet = new Set<string>();
  if (hasSearch) {
    for (const item of items) {
      if (nodeMatchesTokens(item, searchTokens)) {
        matchedSet.add(item.id);
      }
    }
  }

  const searchVisibleSet = new Set<string>(matchedSet);
  if (hasSearch && keepAncestors) {
    for (const mid of matchedSet) {
      for (const ancId of getAncestorChain(tree.byId, mid)) {
        searchVisibleSet.add(ancId);
      }
    }
  }

  // Roots are nodes without an existing parent in `items`
  const roots = items.filter((item) => !item.parentId || !tree.byId.has(item.parentId));

  // Precompute active ancestor chain
  const ancestorPathIds = getAncestorChain(tree.byId, options.activeNodeId);
  const ancestorSet = new Set(ancestorPathIds);
  const ancestorEdgeSet = new Set<string>();
  for (let i = 0; i < ancestorPathIds.length - 1; i++) {
    const childId = ancestorPathIds[i]!;
    const parentId = ancestorPathIds[i + 1]!;
    ancestorEdgeSet.add(`${parentId}->${childId}`);
  }

  // Iterative horizontal swimlane placement:
  // - First root starts at (col=0, row=0); subsequent disconnected roots start on new rows.
  // - First visible child stays on parent's row (col = parent.col + 1).
  // - Sibling children 2..k each allocate a fresh swimlane row (`nextRow++`), ensuring zero vertical overlap.
  const placedNodes: VersionTreeLayoutNode<T>[] = [];
  const placedById = new Map<string, VersionTreeLayoutNode<T>>();
  const hiddenIds: string[] = [];
  const hiddenSet = new Set<string>();
  let nextRow = 0;
  let maxDepth = 0;

  const collectHiddenSubtree = (nodeId: string): number => {
    const allDesc = tree.descendants.get(nodeId) ?? [];
    let count = 0;
    for (const d of allDesc) {
      if (d.id === nodeId) continue;
      if (hasSearch && !searchVisibleSet.has(d.id)) continue;
      if (!hiddenSet.has(d.id)) {
        hiddenSet.add(d.id);
        hiddenIds.push(d.id);
        count += 1;
      }
    }
    return count;
  };

  interface Frame {
    readonly item: T;
    readonly depth: number;
    readonly row: number;
  }

  const placeFromRoot = (root: T): void => {
    if (placedById.has(root.id)) return;
    if (hasSearch && !searchVisibleSet.has(root.id)) return;
    const rootRow = nextRow;
    nextRow += 1;
    const stack: Frame[] = [{ item: root, depth: 0, row: rootRow }];

    while (stack.length > 0) {
      const { item, depth, row } = stack.pop()!;
      if (placedById.has(item.id)) continue;
      if (depth > maxDepth) maxDepth = depth;

      const allKids = tree.children.get(item.id) ?? [];
      const visibleKids = (
        hasSearch ? allKids.filter((k) => searchVisibleSet.has(k.id)) : allKids
      ).filter((k) => k.id !== item.id && !placedById.has(k.id));

      const isCollapsed = collapsedSet.has(item.id) && visibleKids.length > 0;
      const hiddenDescendantCount = isCollapsed ? collectHiddenSubtree(item.id) : 0;

      const x = padding + depth * cellWidth;
      const y = padding + row * cellHeight;
      const layoutNode: VersionTreeLayoutNode<T> = {
        id: item.id,
        parentId: item.parentId && tree.byId.has(item.parentId) ? item.parentId : null,
        node: item,
        depth,
        col: depth,
        row,
        x,
        y,
        width: nodeWidth,
        height: nodeHeight,
        isRoot: depth === 0 || !item.parentId || !tree.byId.has(item.parentId),
        isActive: item.id === options.activeNodeId,
        isOnAncestorChain: ancestorSet.has(item.id),
        collapsed: isCollapsed,
        childCount: allKids.length,
        hiddenDescendantCount,
        matched: matchedSet.has(item.id),
      };
      placedNodes.push(layoutNode);
      placedById.set(item.id, layoutNode);

      if (!isCollapsed && visibleKids.length > 0) {
        const childFrames: Frame[] = [];
        for (let ci = 0; ci < visibleKids.length; ci++) {
          const child = visibleKids[ci]!;
          if (ci === 0) {
            childFrames.push({ item: child, depth: depth + 1, row });
          } else {
            const branchRow = nextRow;
            nextRow += 1;
            childFrames.push({ item: child, depth: depth + 1, row: branchRow });
          }
        }
        for (let ci = childFrames.length - 1; ci >= 0; ci--) {
          stack.push(childFrames[ci]!);
        }
      }
    }
  };

  for (let rIdx = 0; rIdx < roots.length; rIdx++) {
    placeFromRoot(roots[rIdx]!);
  }
  // Fallback pass for pure-cycle components (e.g. A -> B -> A or A -> A) that have no acyclic root.
  for (const item of items) {
    if (!placedById.has(item.id) && !hiddenSet.has(item.id)) {
      placeFromRoot(item);
    }
  }

  // Build orthogonal SVG elbow connector edges between visible parent -> child nodes
  const edges: VersionTreeLayoutEdge[] = [];
  for (const childNode of placedNodes) {
    if (!childNode.parentId) continue;
    const parentNode = placedById.get(childNode.parentId);
    if (!parentNode || parentNode.id === childNode.id || parentNode.col >= childNode.col) continue;
    const x1 = parentNode.x + parentNode.width;
    const y1 = parentNode.y + Math.round(parentNode.height / 2);
    const x2 = childNode.x;
    const y2 = childNode.y + Math.round(childNode.height / 2);
    const midX = Math.round(x1 + (x2 - x1) / 2);
    const pathD =
      y1 === y2 ? `M ${x1} ${y1} L ${x2} ${y2}` : `M ${x1} ${y1} H ${midX} V ${y2} H ${x2}`;
    const edgeId = `${parentNode.id}->${childNode.id}`;
    edges.push({
      id: edgeId,
      parentId: parentNode.id,
      childId: childNode.id,
      fromRow: parentNode.row,
      toRow: childNode.row,
      x1,
      y1,
      midX,
      x2,
      y2,
      pathD,
      isAncestorEdge: ancestorEdgeSet.has(edgeId),
    });
  }

  // Compute branch count (distinct branchIds or leaf/fork lane count) & total images
  const distinctBranches = new Set<string>();
  let totalImages = 0;
  for (const item of items) {
    if (item.branchId) distinctBranches.add(item.branchId);
    totalImages += Math.max(0, Math.floor(item.imageCount ?? 0));
  }
  const branchCount =
    distinctBranches.size > 0 ? distinctBranches.size : Math.max(roots.length, nextRow);

  const rowCount = nextRow;
  const canvasWidth =
    placedNodes.length > 0
      ? padding * 2 + (maxDepth + 1) * nodeWidth + maxDepth * gapX
      : padding * 2;
  const canvasHeight =
    rowCount > 0
      ? padding * 2 + rowCount * nodeHeight + Math.max(0, rowCount - 1) * gapY
      : padding * 2;

  return {
    nodes: placedNodes,
    edges,
    ancestorPathIds,
    ancestorEdgeIds: [...ancestorEdgeSet],
    matchedIds: [...matchedSet],
    hiddenIds,
    stats: {
      totalNodes: items.length,
      visibleNodes: placedNodes.length,
      branchCount,
      totalImages,
      maxDepth,
      rowCount,
      matchedCount: matchedSet.size,
      canvasWidth,
      canvasHeight,
    },
  };
}

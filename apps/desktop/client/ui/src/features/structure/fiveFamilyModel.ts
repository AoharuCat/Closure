import type { FluentIconName } from '../../shared/components/fluent/icons';
import {
  inferPlotLineFamily,
  PLOT_LINE_FUNCTION_VOCAB,
  type EpisodeOutline,
  type FiveFamilyLineBucket,
  type FiveFamilyLineReport,
  type FiveFamilyPlotLineAnalysis,
  type PlotLineFamily,
  type PrerequisiteSupplyStatus,
  type ResolvedStoryUnit,
  type SceneGraph,
  type SceneLine,
} from '@closure/shared-contracts';
import {
  resolveEndpointPixel,
  TIMELINE_GEOMETRY,
  type MeasuredCardBand,
  type PixelPoint,
  type StackBandTable,
} from './timelineGeometry';
import { PENDING_COLUMN_SENTINEL, type WorkbenchLayout } from './workbenchLayout';

export type WorkbenchRow = WorkbenchLayout['rows'][number];

export const FIVE_FAMILY_ORDER: readonly PlotLineFamily[] = [
  'continuous',
  'prerequisite',
  'delayed',
  'foreshadowing',
  'pacing_side',
] as const;

export type FiveFamilyMeta = {
  family: FiveFamilyLineBucket;
  icon: FluentIconName;
  emoji: string;
  labelKey: string;
  descKey: string;
};

export const FIVE_FAMILY_META: Readonly<Record<FiveFamilyLineBucket, FiveFamilyMeta>> = {
  continuous: {
    family: 'continuous',
    icon: 'flash',
    emoji: '',
    labelKey: 'structure.fiveFamily.continuous',
    descKey: 'structure.fiveFamily.continuousDesc',
  },
  prerequisite: {
    family: 'prerequisite',
    icon: 'key',
    emoji: '',
    labelKey: 'structure.fiveFamily.prerequisite',
    descKey: 'structure.fiveFamily.prerequisiteDesc',
  },
  delayed: {
    family: 'delayed',
    icon: 'history',
    emoji: '',
    labelKey: 'structure.fiveFamily.delayed',
    descKey: 'structure.fiveFamily.delayedDesc',
  },
  foreshadowing: {
    family: 'foreshadowing',
    icon: 'branch',
    emoji: '',
    labelKey: 'structure.fiveFamily.foreshadowing',
    descKey: 'structure.fiveFamily.foreshadowingDesc',
  },
  pacing_side: {
    family: 'pacing_side',
    icon: 'sparkle',
    emoji: '',
    labelKey: 'structure.fiveFamily.pacing_side',
    descKey: 'structure.fiveFamily.pacing_sideDesc',
  },
  unclassified: {
    family: 'unclassified',
    icon: 'info',
    emoji: '◇',
    labelKey: 'structure.fiveFamily.unclassified',
    descKey: 'structure.fiveFamily.unclassifiedDesc',
  },
};

export type LineFunctionOption = {
  value: string;
  shortLabel: string;
  gloss: string;
  family: PlotLineFamily;
};

export const LINE_FUNCTIONS_BY_FAMILY: Readonly<
  Record<PlotLineFamily, readonly LineFunctionOption[]>
> = (() => {
  const buckets: Record<PlotLineFamily, LineFunctionOption[]> = {
    continuous: [],
    prerequisite: [],
    delayed: [],
    foreshadowing: [],
    pacing_side: [],
  };
  for (const entry of PLOT_LINE_FUNCTION_VOCAB) {
    const family = inferPlotLineFamily({ line_function: entry.value });
    if (!family) continue;
    const shortLabel = entry.value.includes('·')
      ? (entry.value.split('·')[1] ?? entry.value)
      : entry.value;
    buckets[family].push({
      value: entry.value,
      shortLabel,
      gloss: entry.gloss,
      family,
    });
  }
  return buckets;
})();

export function shortLineFunctionLabel(lineFunction: string | undefined): string | undefined {
  if (!lineFunction) return undefined;
  const trimmed = lineFunction.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split('·');
  return parts.length > 1 ? parts[1]!.trim() : trimmed;
}

export function resolveLineFamilyBucket(line: SceneLine | undefined): FiveFamilyLineBucket {
  if (!line) return 'unclassified';
  return inferPlotLineFamily(line) ?? 'unclassified';
}

export function normalizeSupplyTargetIds(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return [];
  const items = typeof raw === 'string' ? [raw] : raw;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export type FiveFamilyRowGroup = {
  family: FiveFamilyLineBucket;
  meta: FiveFamilyMeta;
  rows: WorkbenchRow[];
  reports: FiveFamilyLineReport[];
  totalScenes: number;
  issueCount: number;
};

/**
 * Group workbench lane rows into the five canonical plot-line families
 * (always displaying all five canonical family headers, plus `unclassified`
 * at the bottom only when legacy/untagged lines exist).
 */
export function groupRowsByFiveFamilies(
  rows: readonly WorkbenchRow[],
  lineById: ReadonlyMap<string, SceneLine>,
  analysis: FiveFamilyPlotLineAnalysis | null,
  sceneCountByLine: ReadonlyMap<string, number>,
): FiveFamilyRowGroup[] {
  const reportByLine = new Map<string, FiveFamilyLineReport>();
  if (analysis) {
    for (const r of analysis.lines) reportByLine.set(r.lineId, r);
  }
  const issueCountByLine = new Map<string, number>();
  if (analysis) {
    for (const issue of analysis.issues) {
      if (issue.lineId) {
        issueCountByLine.set(issue.lineId, (issueCountByLine.get(issue.lineId) ?? 0) + 1);
      }
    }
  }

  const buckets = new Map<FiveFamilyLineBucket, WorkbenchRow[]>();
  for (const fam of FIVE_FAMILY_ORDER) buckets.set(fam, []);
  buckets.set('unclassified', []);

  for (const row of rows) {
    const fam = resolveLineFamilyBucket(lineById.get(row.lineId));
    buckets.get(fam)!.push(row);
  }

  const order: FiveFamilyLineBucket[] = [...FIVE_FAMILY_ORDER];
  if ((buckets.get('unclassified')?.length ?? 0) > 0) {
    order.push('unclassified');
  }

  return order.map((family) => {
    const groupRows = buckets.get(family) ?? [];
    const reports = groupRows
      .map((r) => reportByLine.get(r.lineId))
      .filter((r): r is FiveFamilyLineReport => r !== undefined);
    const totalScenes = groupRows.reduce(
      (sum, r) => sum + (sceneCountByLine.get(r.lineId) ?? 0),
      0,
    );
    const issueCount = groupRows.reduce((sum, r) => sum + (issueCountByLine.get(r.lineId) ?? 0), 0);
    return {
      family,
      meta: FIVE_FAMILY_META[family],
      rows: groupRows,
      reports,
      totalScenes,
      issueCount,
    };
  });
}

export type ResolvedSupplyEdge = {
  id: string;
  sourceLineId: string;
  sourceLineName: string;
  targetId: string;
  targetKind: 'line' | 'node' | 'unit';
  targetLineId?: string;
  targetNodeId?: string;
  targetLabel: string;
  from: PixelPoint;
  to: PixelPoint;
  status: PrerequisiteSupplyStatus;
};

export type ResolveSupplyEdgesInput = {
  graph: SceneGraph;
  layout: WorkbenchLayout;
  analysis: FiveFamilyPlotLineAnalysis | null;
  episodes: readonly EpisodeOutline[];
  units: readonly ResolvedStoryUnit[];
  rowIndex: ReadonlyMap<string, number>;
  colIndex: ReadonlyMap<number, number>;
  rowOffsets: readonly number[];
  colOffsets: readonly number[];
  stackBands: StackBandTable;
  /** Optional DOM-measured `[data-grid-row]` vertical bounds (same coordinate system as `stackBands`). */
  measuredRowBands?: ReadonlyMap<number, MeasuredCardBand>;
  stackSizeAt: (lineId: string, colValue: number) => number;
};

function resolveRowMidY(
  rIdx: number,
  input: Pick<ResolveSupplyEdgesInput, 'rowOffsets' | 'measuredRowBands'>,
): number | null {
  const measured = input.measuredRowBands?.get(rIdx);
  if (
    measured &&
    Number.isFinite(measured.top) &&
    Number.isFinite(measured.height) &&
    measured.height > 0
  ) {
    return measured.top + measured.height / 2;
  }
  const yStart = input.rowOffsets[rIdx];
  const yEnd = input.rowOffsets[rIdx + 1];
  if (yStart === undefined || yEnd === undefined) return null;
  return TIMELINE_GEOMETRY.headerHeight + (yStart + yEnd) / 2;
}

function resolveLineAnchorPoint(
  lineId: string,
  prefer: 'latest' | 'earliest',
  input: ResolveSupplyEdgesInput,
  maxChapter?: number,
): { point: PixelPoint; nodeId?: string; colValue?: number } | null {
  const rIdx = input.rowIndex.get(lineId);
  if (rIdx === undefined) return null;
  const lineCards: Array<{ nodeId: string; colValue: number; subIndex: number }> = [];
  for (const [, stack] of input.layout.causalSlots) {
    for (const card of stack) {
      if (card.lineId === lineId && card.colValue !== PENDING_COLUMN_SENTINEL) {
        lineCards.push({ nodeId: card.nodeId, colValue: card.colValue, subIndex: card.subIndex });
      }
    }
  }
  if (lineCards.length > 0) {
    let pool = lineCards;
    let sortMode = prefer;
    if (maxChapter !== undefined) {
      const priorOrSame = lineCards.filter((c) => c.colValue <= maxChapter);
      if (priorOrSame.length > 0) {
        pool = priorOrSame;
        sortMode = 'latest';
      } else {
        sortMode = 'earliest';
      }
    }
    pool.sort((a, b) =>
      sortMode === 'latest'
        ? b.colValue - a.colValue || b.subIndex - a.subIndex
        : a.colValue - b.colValue || a.subIndex - b.subIndex,
    );
    const chosen = pool[0]!;
    const cIdx = input.colIndex.get(chosen.colValue);
    if (cIdx !== undefined) {
      const pt = resolveEndpointPixel(
        { lineId, colValue: chosen.colValue, subIndex: chosen.subIndex },
        {
          rowIndex: rIdx,
          colIndex: cIdx,
          stackSize: input.stackSizeAt(lineId, chosen.colValue),
          rowOffsets: input.rowOffsets,
          colOffsets: input.colOffsets,
        },
        input.stackBands,
      );
      if (pt) return { point: pt, nodeId: chosen.nodeId, colValue: chosen.colValue };
    }
  }

  // Fallback when a line has no scheduled scenes yet: anchor near the left of col 0
  const midY = resolveRowMidY(rIdx, input);
  if (midY === null) return null;
  const colRight = input.colOffsets[1] ?? 108;
  return {
    point: {
      x: TIMELINE_GEOMETRY.laneLabelWidth + Math.min(colRight * 0.5, 48),
      y: midY,
    },
  };
}

/**
 * Resolve `supplies_prerequisite_for` and `payoff_prerequisite_for_units` links
 * into SVG pixel endpoints for `EdgeLayer` amber-gold dash-dot rendering.
 */
export function resolveSupplyEdges(input: ResolveSupplyEdgesInput): ResolvedSupplyEdge[] {
  const {
    graph,
    layout,
    analysis,
    episodes,
    units,
    rowIndex,
    colIndex,
    rowOffsets,
    colOffsets,
    stackBands,
    stackSizeAt,
  } = input;
  const lineById = new Map(graph.lines.map((l) => [l.id, l] as const));
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n] as const));
  const unitById = new Map(units.map((u) => [u.id, u] as const));
  const statusByLine = new Map<string, PrerequisiteSupplyStatus>();
  if (analysis) {
    for (const rep of analysis.lines) statusByLine.set(rep.lineId, rep.prerequisiteSupplyStatus);
  }

  // Map StoryUnit -> climax/last episode index AND all chapter indices belonging to that unit
  const unitTargetCol = new Map<string, number>();
  const unitChapterSet = new Map<string, Set<number>>();
  for (const ep of episodes) {
    const uRef = ep.unit_ref;
    if (!uRef) continue;
    let set = unitChapterSet.get(uRef);
    if (!set) {
      set = new Set<number>();
      unitChapterSet.set(uRef, set);
    }
    set.add(ep.index);
    const prev = unitTargetCol.get(uRef);
    if (ep.unit_phase === 'climax' || prev === undefined || ep.index > prev) {
      unitTargetCol.set(uRef, ep.index);
    }
  }
  const out: ResolvedSupplyEdge[] = [];
  const seen = new Set<string>();
  for (const line of graph.lines) {
    if (!rowIndex.has(line.id)) continue;
    const targets = [
      ...normalizeSupplyTargetIds(line.supplies_prerequisite_for),
      ...normalizeSupplyTargetIds(line.payoff_prerequisite_for_units),
    ];
    if (targets.length === 0) continue;
    const status = statusByLine.get(line.id) ?? 'pending';
    for (const targetId of targets) {
      if (targetId === line.id) continue;
      const key = `${line.id}=>${targetId}`;
      if (seen.has(key)) continue;
      seen.add(key);

      // 1. Target is a SceneNode
      const targetNode = nodeById.get(targetId);
      if (targetNode) {
        const primary = layout.primaryCellByNode.get(targetNode.id);
        if (primary && primary.colValue !== PENDING_COLUMN_SENTINEL) {
          const rIdx = rowIndex.get(primary.lineId);
          const cIdx = colIndex.get(primary.colValue);
          if (rIdx !== undefined && cIdx !== undefined) {
            const sourceAnchor = resolveLineAnchorPoint(line.id, 'latest', input, primary.colValue);
            const to = resolveEndpointPixel(
              { lineId: primary.lineId, colValue: primary.colValue, subIndex: primary.subIndex },
              {
                rowIndex: rIdx,
                colIndex: cIdx,
                stackSize: stackSizeAt(primary.lineId, primary.colValue),
                rowOffsets,
                colOffsets,
              },
              stackBands,
            );
            if (sourceAnchor && to) {
              out.push({
                id: key,
                sourceLineId: line.id,
                sourceLineName: line.name,
                targetId,
                targetKind: 'node',
                targetLineId: primary.lineId,
                targetNodeId: targetNode.id,
                targetLabel: targetNode.title ?? targetNode.id,
                from: sourceAnchor.point,
                to,
                status,
              });
            }
          }
        }
        continue;
      }

      // 2. Target is another SceneLine
      const targetLine = lineById.get(targetId);
      if (targetLine && rowIndex.has(targetLine.id)) {
        // Prefer convergence_target on target line, else latest scheduled card on target line
        let targetPt: PixelPoint | null = null;
        let targetNodeId: string | undefined;
        let targetCol: number | undefined;
        if (targetLine.convergence_target) {
          const conv = layout.primaryCellByNode.get(targetLine.convergence_target);
          if (conv && conv.colValue !== PENDING_COLUMN_SENTINEL && rowIndex.has(conv.lineId)) {
            const cIdx = colIndex.get(conv.colValue);
            if (cIdx !== undefined) {
              targetPt = resolveEndpointPixel(
                { lineId: conv.lineId, colValue: conv.colValue, subIndex: conv.subIndex },
                {
                  rowIndex: rowIndex.get(conv.lineId)!,
                  colIndex: cIdx,
                  stackSize: stackSizeAt(conv.lineId, conv.colValue),
                  rowOffsets,
                  colOffsets,
                },
                stackBands,
              );
              targetNodeId = targetLine.convergence_target;
              targetCol = conv.colValue;
            }
          }
        }
        if (!targetPt) {
          const anchor = resolveLineAnchorPoint(targetLine.id, 'latest', input);
          if (anchor) {
            targetPt = anchor.point;
            targetNodeId = anchor.nodeId;
            targetCol = anchor.colValue;
          }
        }
        const sourceAnchor = resolveLineAnchorPoint(line.id, 'latest', input, targetCol);
        if (sourceAnchor && targetPt) {
          out.push({
            id: key,
            sourceLineId: line.id,
            sourceLineName: line.name,
            targetId,
            targetKind: 'line',
            targetLineId: targetLine.id,
            targetNodeId,
            targetLabel: targetLine.name,
            from: sourceAnchor.point,
            to: targetPt,
            status,
          });
        }
        continue;
      }

      // 3. Target is a StoryUnit
      const targetUnit = unitById.get(targetId);
      const unitCol = unitTargetCol.get(targetId);
      if (targetUnit && unitCol !== undefined) {
        const mainLine =
          graph.lines.find((l) => l.is_main_thread && rowIndex.has(l.id)) ??
          graph.lines.find((l) => l.id !== line.id && rowIndex.has(l.id)) ??
          graph.lines.find((l) => rowIndex.has(l.id));
        const unitChapters = unitChapterSet.get(targetId);

        // Prefer anchoring directly to a real scheduled card inside this unit (on main thread first, else any other line)
        let targetPt: PixelPoint | null = null;
        let targetLineId: string | undefined = mainLine?.id;
        let targetNodeId: string | undefined;
        let resolvedCol = unitCol;
        if (unitChapters && unitChapters.size > 0) {
          const unitCards: Array<{
            nodeId: string;
            lineId: string;
            colValue: number;
            subIndex: number;
            isMain: boolean;
          }> = [];
          for (const [, stack] of layout.causalSlots) {
            for (const card of stack) {
              if (card.colValue === PENDING_COLUMN_SENTINEL || !unitChapters.has(card.colValue))
                continue;
              if (!rowIndex.has(card.lineId) || card.lineId === line.id) continue;
              unitCards.push({
                nodeId: card.nodeId,
                lineId: card.lineId,
                colValue: card.colValue,
                subIndex: card.subIndex,
                isMain: mainLine ? card.lineId === mainLine.id : false,
              });
            }
          }
          if (unitCards.length > 0) {
            unitCards.sort((a, b) => {
              if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
              const aDist = Math.abs(a.colValue - unitCol);
              const bDist = Math.abs(b.colValue - unitCol);
              if (aDist !== bDist) return aDist - bDist;
              return b.colValue - a.colValue || a.subIndex - b.subIndex;
            });
            const chosen = unitCards[0]!;
            const chosenRow = rowIndex.get(chosen.lineId);
            const chosenCol = colIndex.get(chosen.colValue);
            if (chosenRow !== undefined && chosenCol !== undefined) {
              targetPt = resolveEndpointPixel(
                { lineId: chosen.lineId, colValue: chosen.colValue, subIndex: chosen.subIndex },
                {
                  rowIndex: chosenRow,
                  colIndex: chosenCol,
                  stackSize: stackSizeAt(chosen.lineId, chosen.colValue),
                  rowOffsets,
                  colOffsets,
                },
                stackBands,
              );
              targetLineId = chosen.lineId;
              targetNodeId = chosen.nodeId;
              resolvedCol = chosen.colValue;
            }
          }
        }

        // Fallback for outline-only StoryUnit without scheduled scenes: anchor cleanly to main line's measured row mid-Y
        if (!targetPt && mainLine) {
          const cIdx = colIndex.get(unitCol);
          const rIdx = rowIndex.get(mainLine.id);
          if (cIdx !== undefined && rIdx !== undefined) {
            const xStart = colOffsets[cIdx];
            const xEnd = colOffsets[cIdx + 1];
            const midY = resolveRowMidY(rIdx, input);
            if (xStart !== undefined && xEnd !== undefined && midY !== null) {
              targetPt = {
                x: TIMELINE_GEOMETRY.laneLabelWidth + (xStart + xEnd) / 2,
                y: midY,
              };
              targetLineId = mainLine.id;
            }
          }
        }
        const sourceAnchor = resolveLineAnchorPoint(line.id, 'latest', input, resolvedCol);
        if (sourceAnchor && targetPt) {
          out.push({
            id: key,
            sourceLineId: line.id,
            sourceLineName: line.name,
            targetId,
            targetKind: 'unit',
            targetLineId,
            targetNodeId,
            targetLabel: targetUnit.title,
            from: sourceAnchor.point,
            to: targetPt,
            status,
          });
        }
      }
    }
  }
  return out;
}

export function shouldShowSupplyEdge(
  edge: ResolvedSupplyEdge,
  opts: {
    showAll: boolean;
    hoveredLineId: string | null;
    focusedLineId: string | null;
    selectedNodeId: string | null;
    selectedNodeLineIds: ReadonlySet<string>;
  },
): boolean {
  if (opts.showAll) return true;
  if (
    opts.hoveredLineId &&
    (edge.sourceLineId === opts.hoveredLineId || edge.targetLineId === opts.hoveredLineId)
  ) {
    return true;
  }
  if (
    opts.focusedLineId &&
    (edge.sourceLineId === opts.focusedLineId || edge.targetLineId === opts.focusedLineId)
  ) {
    return true;
  }
  if (opts.selectedNodeId && edge.targetNodeId === opts.selectedNodeId) {
    return true;
  }
  if (
    opts.selectedNodeLineIds.size > 0 &&
    (opts.selectedNodeLineIds.has(edge.sourceLineId) ||
      (edge.targetLineId !== undefined && opts.selectedNodeLineIds.has(edge.targetLineId)))
  ) {
    return true;
  }
  return false;
}

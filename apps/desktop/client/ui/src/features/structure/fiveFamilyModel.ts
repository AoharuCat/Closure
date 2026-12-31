import type { FluentIconName } from '../../shared/components/fluent/icons';
import {
  inferPlotLineFamily,
  PLOT_LINE_FUNCTION_VOCAB,
  type FiveFamilyLineBucket,
  type FiveFamilyLineReport,
  type FiveFamilyPlotLineAnalysis,
  type PlotLineFamily,
  type SceneLine,
} from '@closure/shared-contracts';

export type WorkbenchRow = {
  lineId: string;
  label?: string;
};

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

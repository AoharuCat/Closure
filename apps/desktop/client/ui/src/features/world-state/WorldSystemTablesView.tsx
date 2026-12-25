import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { LocationRegular, MapRegular } from '@fluentui/react-icons';
import {
  applyCustomTableMutation,
  evaluateSafeFormula,
  recommendCustomTableRenderMode,
  renderCustomTableInline,
  type CustomColumnDef,
  type CustomTableInlineTrigger,
  type CustomTableOp,
  type CustomTableRow,
  type CustomWorldTableDef,
  type LevelProgressValue,
} from '@closure/shared-contracts';
import type { AtlasSnapshotLocationBinding } from '../../shared/api/atlasEcosystem';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import type { WorldMapFocusTarget } from '../../shared/store/panelsSlice';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import {
  Badge,
  Button,
  Checkbox,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
  Switch,
  ToggleButton,
  Tooltip,
} from '../../shared/components/fluent';
import { PanelBody, PanelEmpty, PanelError, PanelLoading } from '../../shared/components/panel';
import { CopyIconButton } from '../../shared/components/motion';
import { coerceAssetCards } from '../setting/cardList';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import type { Translate } from './worldLabels';
import {
  WorldTableDesignerDialog,
  isBooleanEnumColumn,
  type QuickTablePresetKind,
} from './WorldTableDesignerDialog';

const TRIGGERS: readonly CustomTableInlineTrigger[] = [
  'routine_delta',
  'first_awakening_or_unlock',
  'major_breakthrough_or_upgrade',
  'structural_arc_boundary',
];

function isLevelProgressObj(val: unknown): val is LevelProgressValue {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    typeof (val as Record<string, unknown>).level === 'number' &&
    typeof (val as Record<string, unknown>).exp === 'number'
  );
}

function resolveNextLevelExpForDisplay(
  col: CustomColumnDef,
  level: number,
  rowValues: Readonly<Record<string, unknown>>,
  fallbackNextLevelExp?: number,
): number | undefined {
  if (col.maxLevel !== undefined && level >= col.maxLevel) return undefined;
  if (col.levelThresholds && level >= 1 && level <= col.levelThresholds.length) {
    return col.levelThresholds[level - 1];
  }
  if (col.expPerLevelFormula) {
    try {
      const computed = evaluateSafeFormula(col.expPerLevelFormula, { ...rowValues, level });
      if (Number.isFinite(computed) && computed > 0) {
        return computed;
      }
    } catch {
      // Ignore transient formula error during schema/row edits and fall back safely.
    }
  }
  return fallbackNextLevelExp;
}

function resolveLevelProgressDisplay(
  col: CustomColumnDef,
  row: CustomTableRow,
  val: unknown,
): LevelProgressValue {
  if (isLevelProgressObj(val)) {
    const nextLevelExp = resolveNextLevelExpForDisplay(
      col,
      val.level,
      row.values,
      val.nextLevelExp,
    );
    return {
      level: val.level,
      exp: val.exp,
      ...(nextLevelExp !== undefined ? { nextLevelExp } : {}),
    };
  }
  const refVal = col.levelColRef ? row.values[col.levelColRef] : undefined;
  const level = typeof refVal === 'number' && Number.isFinite(refVal) ? Math.floor(refVal) : 1;
  const exp = typeof val === 'number' && Number.isFinite(val) ? val : 0;
  const nextLevelExp = resolveNextLevelExpForDisplay(col, level, row.values, undefined);
  return {
    level,
    exp,
    ...(nextLevelExp !== undefined ? { nextLevelExp } : {}),
  };
}

function defaultCellForEditor(col: CustomColumnDef): unknown {
  if (col.defaultValue !== undefined) return col.defaultValue;
  if (isBooleanEnumColumn(col)) return 'false';
  switch (col.type) {
    case 'number':
    case 'currency':
    case 'cooldown_timer':
      return col.min ?? 0;
    case 'bounded_meter':
      return col.max ?? col.min ?? 0;
    case 'level_progress':
      return col.levelColRef ? 0 : { level: 1, exp: 0, nextLevelExp: 100 };
    case 'enum':
      return col.enumValues?.[0] ?? '';
    case 'tag_list':
      return [];
    case 'computed_formula':
      return 0;
    case 'text':
    default:
      return '';
  }
}

function synthesizeDefaultSingletonRow(def: CustomWorldTableDef): CustomTableRow {
  const values: Record<string, unknown> = {};
  for (const col of def.columns) {
    values[col.key] = defaultCellForEditor(col);
  }
  return { rowKey: 'main', values };
}

function formatAuditValue(val: unknown): string {
  if (val === undefined) return '∅';
  if (val === null) return 'null';
  if (isLevelProgressObj(val)) {
    return `Lv.${val.level}(${val.exp}${val.nextLevelExp !== undefined ? `/${val.nextLevelExp}` : ''})`;
  }
  if (Array.isArray(val)) return `[${val.join(', ')}]`;
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard-unavailable');
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    console.warn('WorldSystemTablesView: clipboard write failed', err);
    return false;
  }
}

type SystemTableViewMode = 'table' | 'by-location';

interface ProjectedMapMetricState {
  tableId: string;
  metricColumn: string;
  metricLabel: string;
  groupKey: string;
}

interface LocationGroupBucket {
  groupKey: string;
  title: string;
  mapped: boolean;
  unassigned: boolean;
  binding: AtlasSnapshotLocationBinding | null;
  cardId: string | null;
  rows: CustomTableRow[];
}

const NUMERIC_METRIC_TYPES = new Set<CustomColumnDef['type']>([
  'number',
  'currency',
  'bounded_meter',
  'computed_formula',
  'level_progress',
  'cooldown_timer',
]);

function resolvePrimaryMetricColumn(def: CustomWorldTableDef): CustomColumnDef | null {
  const configuredKey = def.spatialBinding?.primaryMetricKey;
  if (configuredKey) {
    const found = def.columns.find((c) => c.key === configuredKey);
    if (found) return found;
  }
  const locKey = def.spatialBinding?.locationColumnKey;
  const numeric = def.columns.find((c) => c.key !== locKey && NUMERIC_METRIC_TYPES.has(c.type));
  if (numeric) return numeric;
  return def.columns.find((c) => c.key !== locKey) ?? def.columns[0] ?? null;
}

function resolveDisplayMetricColumns(
  def: CustomWorldTableDef,
  primaryCol: CustomColumnDef | null,
): CustomColumnDef[] {
  const locKey = def.spatialBinding?.locationColumnKey;
  const overlayKeys = def.spatialBinding?.overlayColumnKeys;
  const list: CustomColumnDef[] = [];
  const seen = new Set<string>();
  if (primaryCol) {
    list.push(primaryCol);
    seen.add(primaryCol.key);
  }
  if (overlayKeys && overlayKeys.length > 0) {
    for (const key of overlayKeys) {
      if (seen.has(key)) continue;
      const col = def.columns.find((c) => c.key === key);
      if (col) {
        list.push(col);
        seen.add(col.key);
      }
    }
    return list;
  }
  for (const col of def.columns) {
    if (col.key === locKey || seen.has(col.key)) continue;
    list.push(col);
    seen.add(col.key);
  }
  return list;
}

export function WorldSystemTablesView(props: {
  t: Translate;
  panelId: string;
  labelledBy: string;
  externalCreateTrigger?: number;
  isSandboxShowcase?: boolean;
  hideSandboxBanner?: boolean;
  locale?: string;
}) {
  const {
    t,
    panelId,
    labelledBy,
    externalCreateTrigger = 0,
    isSandboxShowcase,
    hideSandboxBanner = false,
    locale,
  } = props;
  const showToast = useToastStore((s) => s.showToast);

  const {
    tables,
    radar,
    listLoading,
    listError,
    selectedTableId,
    detail,
    detailTableId,
    asOfT,
    detailAsOfT,
    detailLoading,
    detailError,
    mutating,
    dryRunResult,
    selectCustomWorldTable,
    setCustomWorldTableAsOf,
    clearCustomWorldTableDryRun,
    loadWorldCustomTables,
    loadWorldCustomTableDetail,
    upsertWorldCustomTable,
    mutateWorldCustomTable,
    deleteWorldCustomTable,
  } = useWorldStateStore(
    useShallow((s) => ({
      tables: s.worldCustomTables,
      radar: s.worldCustomTablesRadar,
      listLoading: s.worldCustomTablesLoading,
      listError: s.worldCustomTablesError,
      selectedTableId: s.selectedCustomTableId,
      detail: s.worldCustomTableDetail,
      detailTableId: s.worldCustomTableDetailTableId,
      asOfT: s.worldCustomTableAsOfT,
      detailAsOfT: s.worldCustomTableDetailAsOfT,
      detailLoading: s.worldCustomTableDetailLoading,
      detailError: s.worldCustomTableDetailError,
      mutating: s.worldCustomTableMutating,
      dryRunResult: s.worldCustomTableDryRunResult,
      selectCustomWorldTable: s.selectCustomWorldTable,
      setCustomWorldTableAsOf: s.setCustomWorldTableAsOf,
      clearCustomWorldTableDryRun: s.clearCustomWorldTableDryRun,
      loadWorldCustomTables: s.loadWorldCustomTables,
      loadWorldCustomTableDetail: s.loadWorldCustomTableDetail,
      upsertWorldCustomTable: s.upsertWorldCustomTable,
      mutateWorldCustomTable: s.mutateWorldCustomTable,
      deleteWorldCustomTable: s.deleteWorldCustomTable,
    })),
  );
  const { currentProject, resolvedLocale, activePage, assetCards, creativeBrief, focusWorldMap } =
    useAppStore(
      useShallow((s) => ({
        currentProject: s.currentProject,
        resolvedLocale: s.resolvedLocale,
        activePage: s.activePage,
        assetCards: s.creativeFields.asset_cards,
        creativeBrief: s.creativeFields.creative_brief as { genre_tags?: unknown } | undefined,
        focusWorldMap: s.focusWorldMap,
      })),
    );
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const activeLocale = locale ?? resolvedLocale;
  const sandboxReadonly = isSandboxShowcase ?? isSandboxShowcaseMeta(currentProject);
  const projectGenreTags = useMemo(
    () =>
      Array.isArray(creativeBrief?.genre_tags)
        ? creativeBrief.genre_tags.filter(
            (tag): tag is string => typeof tag === 'string' && tag.trim().length > 0,
          )
        : [],
    [creativeBrief?.genre_tags],
  );

  // Designer Dialog state
  const [designerOpen, setDesignerOpen] = useState(false);
  const [designerInitialDef, setDesignerInitialDef] = useState<CustomWorldTableDef | null>(null);
  const [designerPreset, setDesignerPreset] = useState<QuickTablePresetKind | null>(null);

  // Wave 8B: Table vs By-Location view toggle & single-primary-metric map projection budget (max 1)
  const [viewMode, setViewMode] = useState<SystemTableViewMode>('table');
  const [projectedMetric, setProjectedMetric] = useState<ProjectedMapMetricState | null>(null);

  // Pending inline edits / ops state
  const [pendingOps, setPendingOps] = useState<CustomTableOp[]>([]);
  const [rawNumDrafts, setRawNumDrafts] = useState<Record<string, string>>({});
  const [newRowKey, setNewRowKey] = useState('');
  const [ledgerDraftValues, setLedgerDraftValues] = useState<Record<string, unknown>>({});
  const [storyTimeInput, setStoryTimeInput] = useState('1');
  const [trigger, setTrigger] = useState<CustomTableInlineTrigger>('routine_delta');
  const [allowDebt, setAllowDebt] = useState(false);

  // Time-scrub & audit filter state
  const [scrubInput, setScrubInput] = useState('');
  const [auditFilterT, setAuditFilterT] = useState('');

  useEffect(() => {
    void loadWorldCustomTables();
  }, [loadWorldCustomTables]);

  useEffect(() => {
    if (!selectedTableId) return;
    void loadWorldCustomTableDetail(selectedTableId, asOfT);
  }, [selectedTableId, asOfT, loadWorldCustomTableDetail]);

  // Reset local pending draft whenever table or time-scrub target switches
  useEffect(() => {
    setPendingOps([]);
    setRawNumDrafts({});
    setNewRowKey('');
    setLedgerDraftValues({});
  }, [selectedTableId, asOfT]);

  useEffect(() => {
    if (externalCreateTrigger <= 0) return;
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    setDesignerInitialDef(null);
    setDesignerPreset(null);
    setDesignerOpen(true);
  }, [externalCreateTrigger, sandboxReadonly, activeLocale]);

  const openCreateDesigner = (preset: QuickTablePresetKind | null = null) => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    setDesignerInitialDef(null);
    setDesignerPreset(preset);
    setDesignerOpen(true);
  };

  const openEditDesigner = (def: CustomWorldTableDef) => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    setDesignerInitialDef(def);
    setDesignerPreset(null);
    setDesignerOpen(true);
  };

  const handleSaveDesigner = async (
    schema: CustomWorldTableDef,
    initialRows?: CustomTableRow[],
  ) => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    await upsertWorldCustomTable(schema, initialRows);
    setPendingOps([]);
    showToast(t('worldState.systemTables.tableSaved', { name: schema.name }), 'success');
  };

  const currentDetail =
    detail && detailTableId === selectedTableId && detailAsOfT === asOfT ? detail : null;
  const activeDef = currentDetail?.def ?? null;
  const isScrubbingHistory = asOfT !== null;
  const readOnlyEditor = isScrubbingHistory || sandboxReadonly;

  // Live client-side draft preview rows computed deterministically via shared-contracts AST engine
  const draftProjection = useMemo(() => {
    if (!activeDef || !currentDetail) return null;
    const baseRows =
      activeDef.mode === 'singleton_kv' && currentDetail.rows.length === 0
        ? [synthesizeDefaultSingletonRow(activeDef)]
        : currentDetail.rows;
    if (pendingOps.length === 0) {
      const check = applyCustomTableMutation(activeDef, baseRows, [], {
        dryRun: true,
        allowDebt,
      });
      return {
        baseRows,
        workingRows: check.ok ? check.rows : baseRows,
      };
    }
    const sim = applyCustomTableMutation(activeDef, currentDetail.rows, pendingOps, {
      dryRun: true,
      allowDebt,
    });
    if (sim.ok) {
      return { baseRows: currentDetail.rows, workingRows: sim.rows };
    }
    // Even if an invariant blocks commit, reflect raw edits locally so inputs remain responsive
    const fallbackRows = structuredClone(baseRows);
    for (const op of pendingOps) {
      if (op.op === 'set') {
        const rk = op.rowKey ?? fallbackRows[0]?.rowKey ?? 'main';
        let r = fallbackRows.find((x) => x.rowKey === rk);
        if (!r) {
          r = { rowKey: rk, values: {} };
          fallbackRows.push(r);
        }
        r.values[op.column] = op.value;
      } else if (op.op === 'upsert_row') {
        const existing = fallbackRows.find((x) => x.rowKey === op.rowKey);
        if (existing) Object.assign(existing.values, op.values);
        else fallbackRows.push({ rowKey: op.rowKey, values: { ...op.values } });
      } else if (op.op === 'remove_row') {
        const idx = fallbackRows.findIndex((x) => x.rowKey === op.rowKey);
        if (idx >= 0) fallbackRows.splice(idx, 1);
      }
    }
    return { baseRows: currentDetail.rows, workingRows: fallbackRows };
  }, [activeDef, currentDetail, pendingOps, allowDebt]);

  // Live HUD Output Preview (Full Panel vs Compact Delta Strip)
  const hudPreview = useMemo(() => {
    if (!activeDef || !draftProjection) {
      return {
        full: '',
        compact: '',
        recommended: recommendCustomTableRenderMode(trigger),
      };
    }
    if (dryRunResult && dryRunResult.def.tableId === activeDef.tableId && dryRunResult.ok) {
      return {
        full: dryRunResult.renderedFull,
        compact: dryRunResult.renderedCompact,
        recommended: dryRunResult.renderRecommendation,
      };
    }
    let full = '';
    let compact = '';
    try {
      full = renderCustomTableInline(
        activeDef,
        draftProjection.workingRows,
        draftProjection.baseRows,
        'full',
      );
      compact = renderCustomTableInline(
        activeDef,
        draftProjection.workingRows,
        draftProjection.baseRows,
        'compact',
      );
    } catch {
      full = '';
      compact = '';
    }
    return {
      full,
      compact,
      recommended: recommendCustomTableRenderMode(trigger),
    };
  }, [activeDef, draftProjection, dryRunResult, trigger]);

  const distinctDeltaStoryTimes = useMemo(() => {
    const set = new Set<number>();
    for (const d of currentDetail?.recentDeltas ?? []) {
      if (typeof d.storyTime === 'number' && Number.isInteger(d.storyTime)) {
        set.add(d.storyTime);
      }
    }
    return [...set].sort((a, b) => a - b);
  }, [currentDetail?.recentDeltas]);

  const filteredDeltas = useMemo(() => {
    const all = currentDetail?.recentDeltas ?? [];
    const trimmed = auditFilterT.trim();
    if (!trimmed) return all;
    const target = Number(trimmed);
    if (!Number.isInteger(target)) return all;
    return all.filter((d) => d.storyTime === target);
  }, [currentDetail?.recentDeltas, auditFilterT]);

  const radarEntry = useMemo(
    () => radar?.tables.find((entry) => entry.tableId === selectedTableId) ?? null,
    [radar, selectedTableId],
  );

  // Wave 8B: Primary metric (single-metric budget) + rows aggregated by map location.
  const primaryMetricCol = useMemo(
    () => (activeDef ? resolvePrimaryMetricColumn(activeDef) : null),
    [activeDef],
  );
  const displayMetricCols = useMemo(
    () => (activeDef ? resolveDisplayMetricColumns(activeDef, primaryMetricCol) : []),
    [activeDef, primaryMetricCol],
  );
  const locationGroups = useMemo<LocationGroupBucket[]>(() => {
    if (!activeDef || !draftProjection) return [];
    const cards = coerceAssetCards(assetCards).filter((c) => c.type === 'location');
    const cardByKey = new Map<string, { id: string; name: string }>();
    for (const c of cards) {
      cardByKey.set(c.id, { id: c.id, name: c.name });
      const norm = c.name.trim().toLowerCase();
      if (norm) cardByKey.set(norm, { id: c.id, name: c.name });
    }
    const bindingByKey = new Map<string, AtlasSnapshotLocationBinding>();
    for (const b of atlasSnapshot?.locationBindings ?? []) {
      bindingByKey.set(b.objectId, b);
      if (b.locationId) bindingByKey.set(b.locationId, b);
      const norm = b.title.trim().toLowerCase();
      if (norm) bindingByKey.set(norm, b);
    }

    const locColKey = activeDef.spatialBinding?.locationColumnKey;
    const buckets = new Map<string, LocationGroupBucket>();

    for (const row of draftProjection.workingRows) {
      const rawVal = locColKey ? row.values[locColKey] : row.rowKey;
      const locText =
        typeof rawVal === 'string'
          ? rawVal.trim()
          : typeof rawVal === 'number'
            ? String(rawVal)
            : '';
      const norm = locText.toLowerCase();
      const binding = locText
        ? (bindingByKey.get(locText) ?? bindingByKey.get(norm) ?? null)
        : null;
      const card = locText ? (cardByKey.get(locText) ?? cardByKey.get(norm) ?? null) : null;

      let groupKey: string;
      let title: string;
      let unassigned = false;
      if (binding) {
        groupKey = binding.locationId ?? binding.objectId;
        title = binding.title;
      } else if (card) {
        groupKey = card.id;
        title = card.name;
      } else if (locText) {
        groupKey = locText;
        title = locText;
      } else {
        groupKey = '__unassigned__';
        title = t('worldState.systemTables.locationView.unassignedGroup');
        unassigned = true;
      }

      const existing = buckets.get(groupKey);
      if (existing) {
        existing.rows.push(row);
      } else {
        buckets.set(groupKey, {
          groupKey,
          title,
          mapped: binding !== null,
          unassigned,
          binding,
          cardId: binding?.locationId ?? card?.id ?? null,
          rows: [row],
        });
      }
    }

    return [...buckets.values()].sort((a, b) => {
      if (a.unassigned !== b.unassigned) return a.unassigned ? 1 : -1;
      if (a.mapped !== b.mapped) return a.mapped ? -1 : 1;
      return a.title.localeCompare(b.title);
    });
  }, [activeDef, draftProjection, assetCards, atlasSnapshot, t]);

  const handleToggleProjectToMap = (groupKey: string) => {
    if (!activeDef || !primaryMetricCol || !currentProject?.path) return;
    const isAlreadyActive =
      projectedMetric !== null &&
      projectedMetric.tableId === activeDef.tableId &&
      projectedMetric.groupKey === groupKey;
    if (isAlreadyActive) {
      setProjectedMetric(null);
      return;
    }
    // Single-metric budget: atomically replace any previously projected metric on the map.
    setProjectedMetric({
      tableId: activeDef.tableId,
      metricColumn: primaryMetricCol.key,
      metricLabel: primaryMetricCol.label,
      groupKey,
    });
    const metricLabel = primaryMetricCol.label.trim() || primaryMetricCol.key;
    const metricFocus: WorldMapFocusTarget & { label?: string } = {
      kind: 'system-table-metric',
      tableId: activeDef.tableId,
      metricColumn: primaryMetricCol.key,
      label: metricLabel,
    };
    focusWorldMap(currentProject.path, metricFocus, {
      ...(asOfT !== null ? { asOfStoryTime: asOfT } : {}),
      returnOrigin: {
        page: activePage,
        label: t('worldState.title'),
        contextId: activeDef.tableId,
      },
    });
  };

  const handleLocateGroupOnMap = (group: LocationGroupBucket) => {
    if (!currentProject?.path) return;
    if (group.binding?.locationId) {
      focusWorldMap(
        currentProject.path,
        {
          kind: 'location-card',
          assetCardId: group.binding.locationId,
          ...(group.binding.mapId ? { mapId: group.binding.mapId } : {}),
        },
        {
          ...(asOfT !== null ? { asOfStoryTime: asOfT } : {}),
          returnOrigin: { page: activePage, label: t('worldState.title') },
        },
      );
      return;
    }
    if (group.binding) {
      focusWorldMap(
        currentProject.path,
        {
          kind: 'object',
          objectId: group.binding.objectId,
          ...(group.binding.mapId ? { mapId: group.binding.mapId } : {}),
        },
        {
          ...(asOfT !== null ? { asOfStoryTime: asOfT } : {}),
          returnOrigin: { page: activePage, label: t('worldState.title') },
        },
      );
      return;
    }
    if (group.cardId) {
      focusWorldMap(
        currentProject.path,
        { kind: 'location-card', assetCardId: group.cardId },
        {
          ...(asOfT !== null ? { asOfStoryTime: asOfT } : {}),
          returnOrigin: { page: activePage, label: t('worldState.title') },
        },
      );
    }
  };

  const enqueueCellSet = (rowKey: string, column: string, value: unknown) => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    clearCustomWorldTableDryRun();
    setPendingOps((prev) => {
      const filtered = prev.filter(
        (op) => !(op.op === 'set' && (op.rowKey ?? 'main') === rowKey && op.column === column),
      );
      return [
        ...filtered,
        {
          op: 'set',
          ...(activeDef?.mode === 'singleton_kv' ? {} : { rowKey }),
          column,
          value,
        },
      ];
    });
  };

  const enqueueOp = (op: CustomTableOp) => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    clearCustomWorldTableDryRun();
    setPendingOps((prev) => [...prev, op]);
  };

  const handleAddMultiRow = () => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    if (!activeDef) return;
    const rk = newRowKey.trim() || `row_${(draftProjection?.workingRows.length ?? 0) + 1}`;
    const values: Record<string, unknown> = {};
    for (const col of activeDef.columns) {
      if (col.type !== 'computed_formula') {
        values[col.key] = defaultCellForEditor(col);
      }
    }
    enqueueOp({ op: 'upsert_row', rowKey: rk, values });
    setNewRowKey('');
  };

  const handleAppendLedgerEntry = () => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    if (!activeDef) return;
    const rk = newRowKey.trim() || `entry_${Date.now().toString(36)}`;
    const values: Record<string, unknown> = {};
    for (const col of activeDef.columns) {
      if (col.type !== 'computed_formula') {
        values[col.key] =
          ledgerDraftValues[col.key] !== undefined
            ? ledgerDraftValues[col.key]
            : defaultCellForEditor(col);
      }
    }
    enqueueOp({ op: 'upsert_row', rowKey: rk, values });
    setNewRowKey('');
    setLedgerDraftValues({});
  };

  const runMutation = async (dryRun: boolean) => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    if (!activeDef || pendingOps.length === 0) return;
    const parsedT = Number.parseInt(storyTimeInput.trim(), 10);
    const storyTime = Number.isInteger(parsedT) && parsedT >= 0 ? parsedT : undefined;
    try {
      const res = await mutateWorldCustomTable({
        tableId: activeDef.tableId,
        op: pendingOps,
        storyTime,
        trigger,
        allowDebt,
        dryRun,
        source: 'author-ui',
      });
      if (!dryRun && res.committed) {
        setPendingOps([]);
        setRawNumDrafts({});
        showToast(t('worldState.systemTables.editor.mutationCommitted'), 'success');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleDeleteTable = async () => {
    if (sandboxReadonly) {
      notifySandboxReadonly(activeLocale);
      return;
    }
    if (!activeDef) return;
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('worldState.systemTables.deleteTableConfirmTitle'),
      message: t('worldState.systemTables.deleteTableConfirmDesc', { name: activeDef.name }),
      variant: 'danger',
    });
    if (!confirmed) return;
    try {
      const deleted = await deleteWorldCustomTable(activeDef.tableId);
      if (deleted) {
        showToast(t('worldState.systemTables.tableDeleted', { name: activeDef.name }), 'success');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const renderCellEditor = (
    row: CustomTableRow,
    col: CustomColumnDef,
    disabled: boolean,
    customOnChange?: (val: unknown) => void,
  ) => {
    const val = row.values[col.key];
    const applyVal =
      customOnChange ?? ((next: unknown) => enqueueCellSet(row.rowKey, col.key, next));

    if (col.type === 'computed_formula') {
      return (
        <div
          className="world-sys-computed-cell"
          data-testid={`cell-computed-${row.rowKey}-${col.key}`}
        >
          <span className="world-sys-computed-val">
            {val !== undefined && val !== null ? String(val) : '—'}
            {col.unit ? ` ${col.unit}` : ''}
          </span>
          <span className="world-sys-badge world-sys-badge--formula">
            {t('worldState.systemTables.editor.computedAutoBadge')}
          </span>
        </div>
      );
    }

    const cellLocked = disabled || Boolean(col.locked);

    // 高对比只读态：沙盒示范书或历史回看时用清晰排版文本替代暗灰 disabled 输入框（WCAG AA）。
    if (readOnlyEditor && cellLocked) {
      const formattedVal = isBooleanEnumColumn(col)
        ? val === true || val === 'true'
          ? t('worldState.systemTables.editor.boolTrue')
          : t('worldState.systemTables.editor.boolFalse')
        : Array.isArray(val)
          ? val.join(' · ')
          : val !== undefined && val !== null && String(val).trim() !== ''
            ? String(val)
            : '—';
      const suffix =
        col.type === 'cooldown_timer'
          ? col.cooldownUnit
            ? ` ${col.cooldownUnit}`
            : ''
          : col.unit
            ? ` ${col.unit}`
            : '';
      const numVal = typeof val === 'number' ? val : null;
      const capVal =
        col.type === 'bounded_meter'
          ? col.maxColRef
            ? (row.values[col.maxColRef] as number | undefined)
            : col.max
          : undefined;
      const pct =
        numVal !== null && typeof capVal === 'number' && capVal > 0
          ? Math.max(0, Math.min(100, Math.round((numVal / capVal) * 100)))
          : null;
      return (
        <div
          className="world-sys-readonly-wrap"
          data-testid={`cell-input-${row.rowKey}-${col.key}`}
        >
          <span className="world-sys-readonly-val">
            {formattedVal}
            {suffix && formattedVal !== '—' ? (
              <span className="world-sys-unit">{suffix}</span>
            ) : null}
          </span>
          {pct !== null && (
            <div className="world-sys-meter-track" aria-hidden="true">
              <div className="world-sys-meter-fill" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      );
    }

    if (isBooleanEnumColumn(col)) {
      const checked = val === true || val === 'true';
      return (
        <Switch
          checked={checked}
          disabled={cellLocked}
          label={
            checked
              ? t('worldState.systemTables.editor.boolTrue')
              : t('worldState.systemTables.editor.boolFalse')
          }
          onChange={(_, d) => applyVal(d.checked ? 'true' : 'false')}
          data-testid={`cell-input-${row.rowKey}-${col.key}`}
        />
      );
    }

    if (col.type === 'enum') {
      const opts = col.enumValues && col.enumValues.length > 0 ? col.enumValues : [''];
      return (
        <Select
          size="small"
          value={typeof val === 'string' ? val : opts[0]}
          disabled={cellLocked}
          aria-label={col.label}
          onChange={(e) => applyVal(e.target.value)}
          data-testid={`cell-input-${row.rowKey}-${col.key}`}
        >
          {opts.map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </Select>
      );
    }

    if (col.type === 'tag_list') {
      const textVal = Array.isArray(val) ? val.join(', ') : typeof val === 'string' ? val : '';
      return (
        <Input
          size="small"
          value={textVal}
          disabled={cellLocked}
          aria-label={col.label}
          onChange={(_, d) => {
            const tags = d.value
              .split(/[,，、]/)
              .map((s) => s.trim())
              .filter(Boolean);
            applyVal(tags);
          }}
          data-testid={`cell-input-${row.rowKey}-${col.key}`}
        />
      );
    }

    if (col.type === 'level_progress') {
      const lp = resolveLevelProgressDisplay(col, row, val);
      return (
        <div className="world-sys-inline-group">
          <span
            className="world-sys-level-pill"
            data-testid={`cell-level-${row.rowKey}-${col.key}`}
          >
            {t('worldState.systemTables.editor.levelFormat', {
              level: lp.level,
              exp: lp.nextLevelExp !== undefined ? `${lp.exp}/${lp.nextLevelExp}` : String(lp.exp),
            })}
          </span>
          {!cellLocked && !customOnChange && (
            <Button
              size="small"
              appearance="outline"
              onClick={() =>
                enqueueOp({
                  op: 'advance_exp',
                  ...(activeDef?.mode === 'singleton_kv' ? {} : { rowKey: row.rowKey }),
                  expColumn: col.key,
                  ...(col.levelColRef ? { levelColumn: col.levelColRef } : {}),
                  expDelta: 50,
                })
              }
              data-testid={`cell-advance-exp-${row.rowKey}-${col.key}`}
            >
              {t('worldState.systemTables.editor.advanceExpBtn')}
            </Button>
          )}
        </div>
      );
    }

    if (col.type === 'cooldown_timer') {
      const numVal = typeof val === 'number' ? val : 0;
      const draftKey = `${row.rowKey}::${col.key}`;
      const displayStr = rawNumDrafts[draftKey] ?? String(numVal);
      return (
        <div className="world-sys-inline-group">
          <Input
            size="small"
            type="number"
            value={displayStr}
            disabled={cellLocked}
            aria-label={col.label}
            contentAfter={
              col.cooldownUnit ? (
                <span className="world-sys-unit">{col.cooldownUnit}</span>
              ) : undefined
            }
            onChange={(_, d) => {
              setRawNumDrafts((prev) => ({ ...prev, [draftKey]: d.value }));
              const trimmed = d.value.trim();
              if (trimmed !== '' && trimmed !== '-') {
                const parsed = Number(trimmed);
                if (Number.isFinite(parsed)) applyVal(parsed);
              }
            }}
            onBlur={() => {
              setRawNumDrafts((prev) => {
                if (!(draftKey in prev)) return prev;
                const copy = { ...prev };
                delete copy[draftKey];
                return copy;
              });
            }}
            data-testid={`cell-input-${row.rowKey}-${col.key}`}
          />
          {!cellLocked && !customOnChange && numVal > 0 && (
            <Button
              size="small"
              appearance="subtle"
              onClick={() =>
                enqueueOp({
                  op: 'tick_cooldown',
                  ...(activeDef?.mode === 'singleton_kv' ? {} : { rowKey: row.rowKey }),
                  column: col.key,
                  steps: 1,
                })
              }
              data-testid={`cell-tick-cd-${row.rowKey}-${col.key}`}
            >
              {t('worldState.systemTables.editor.tickCooldownBtn')}
            </Button>
          )}
        </div>
      );
    }

    if (col.type === 'number' || col.type === 'currency' || col.type === 'bounded_meter') {
      const numVal = typeof val === 'number' ? val : 0;
      const draftKey = `${row.rowKey}::${col.key}`;
      const displayStr = rawNumDrafts[draftKey] ?? String(numVal);
      const capVal =
        col.type === 'bounded_meter'
          ? col.maxColRef
            ? (row.values[col.maxColRef] as number | undefined)
            : col.max
          : undefined;
      const pct =
        typeof capVal === 'number' && capVal > 0
          ? Math.max(0, Math.min(100, Math.round((numVal / capVal) * 100)))
          : null;
      return (
        <div className="world-sys-meter-wrap">
          <Input
            size="small"
            type="number"
            value={displayStr}
            disabled={cellLocked}
            aria-label={col.label}
            contentAfter={col.unit ? <span className="world-sys-unit">{col.unit}</span> : undefined}
            onChange={(_, d) => {
              setRawNumDrafts((prev) => ({ ...prev, [draftKey]: d.value }));
              const trimmed = d.value.trim();
              if (trimmed !== '' && trimmed !== '-') {
                const parsed = Number(trimmed);
                if (Number.isFinite(parsed)) applyVal(parsed);
              }
            }}
            onBlur={() => {
              setRawNumDrafts((prev) => {
                if (!(draftKey in prev)) return prev;
                const copy = { ...prev };
                delete copy[draftKey];
                return copy;
              });
            }}
            data-testid={`cell-input-${row.rowKey}-${col.key}`}
          />
          {pct !== null && (
            <div className="world-sys-meter-track" aria-hidden="true">
              <div className="world-sys-meter-fill" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      );
    }

    return (
      <Input
        size="small"
        value={val !== undefined && val !== null ? String(val) : ''}
        disabled={cellLocked}
        aria-label={col.label}
        onChange={(_, d) => applyVal(d.value)}
        data-testid={`cell-input-${row.rowKey}-${col.key}`}
      />
    );
  };

  const renderBodyContent = () => {
    if (listLoading && tables.length === 0) {
      return <PanelLoading className="world-loading" rows={4} label={t('worldState.loading')} />;
    }
    if (listError && tables.length === 0) {
      return (
        <PanelError
          className="world-state-error"
          title={t('worldState.errorTitle')}
          message={listError}
          onRetry={() => {
            void loadWorldCustomTables(true);
          }}
          retryLabel={t('worldState.retry')}
        />
      );
    }
    if (tables.length === 0) {
      return (
        <div className="world-sys-empty-wrap">
          <PanelEmpty
            iconName="table"
            title={t('worldState.systemTables.emptyTablesTitle')}
            description={t('worldState.systemTables.emptyTablesDesc')}
            primaryAction={{
              label: t('worldState.systemTables.createTable'),
              onClick: () => openCreateDesigner(null),
            }}
          />
          <div className="world-sys-preset-bar">
            <Button
              size="small"
              appearance="outline"
              onClick={() => openCreateDesigner('singleton_kv')}
            >
              {t('worldState.systemTables.quickPresetSingleton')}
            </Button>
            <Button
              size="small"
              appearance="outline"
              onClick={() => openCreateDesigner('multi_row')}
            >
              {t('worldState.systemTables.quickPresetMultiRow')}
            </Button>
            <Button
              size="small"
              appearance="outline"
              onClick={() => openCreateDesigner('append_ledger')}
            >
              {t('worldState.systemTables.quickPresetLedger')}
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className="world-sys-workspace">
        {/* Table selector & schema actions */}
        <div className="world-sys-topbar">
          <Select
            size="small"
            className="world-sys-table-select"
            aria-label={t('worldState.systemTables.selectTableLabel')}
            value={selectedTableId ?? ''}
            onChange={(e) => selectCustomWorldTable(e.target.value || null)}
            data-testid="world-sys-table-select"
          >
            {tables.map((item) => (
              <option key={item.tableId} value={item.tableId}>
                {item.def.name} ({t(`worldState.systemTables.modes.${item.def.mode}`)})
              </option>
            ))}
          </Select>
          <div className="world-sys-topbar-actions">
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="add" />}
              aria-label={t('worldState.systemTables.createTable')}
              aria-disabled={sandboxReadonly || undefined}
              title={t('worldState.systemTables.createTable')}
              onClick={() => openCreateDesigner(null)}
              data-testid="world-sys-create-btn"
            />
            {activeDef && (
              <>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="edit" />}
                  aria-label={t('worldState.systemTables.editTableSchema')}
                  aria-disabled={sandboxReadonly || undefined}
                  title={t('worldState.systemTables.editTableSchema')}
                  onClick={() => openEditDesigner(activeDef)}
                  data-testid="world-sys-edit-schema-btn"
                />
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="delete" />}
                  aria-label={t('worldState.systemTables.deleteTable')}
                  aria-disabled={sandboxReadonly || undefined}
                  title={t('worldState.systemTables.deleteTable')}
                  onClick={() => {
                    void handleDeleteTable();
                  }}
                  data-testid="world-sys-delete-btn"
                />
              </>
            )}
          </div>
        </div>

        {/* Radar alerts strip if any */}
        {radarEntry &&
          (radarEntry.alerts.length > 0 || radarEntry.resourceBottlenecks.length > 0) && (
            <div className="world-sys-radar-alerts">
              {radarEntry.alerts.map((msg, i) => (
                <span key={`al-${i}`} className="world-sys-badge world-sys-badge--warn">
                  {msg}
                </span>
              ))}
              {radarEntry.resourceBottlenecks.map((b, i) => (
                <span key={`bn-${i}`} className="world-sys-badge world-sys-badge--warn">
                  {b.label}: {b.reason}
                </span>
              ))}
            </div>
          )}

        {/* Time-Scrub (as-of-T) Bar */}
        <div className="world-sys-scrub-bar" data-testid="world-sys-scrub-bar">
          <span className="world-sys-scrub-label">
            {t('worldState.systemTables.editor.timeScrubLabel')}
          </span>
          <Button
            size="small"
            appearance={asOfT === null ? 'primary' : 'subtle'}
            onClick={() => setCustomWorldTableAsOf(null)}
            data-testid="world-sys-scrub-now"
          >
            {t('worldState.systemTables.editor.timeScrubNow')}
          </Button>
          {distinctDeltaStoryTimes.slice(-4).map((pt) => (
            <Button
              key={pt}
              size="small"
              appearance={asOfT === pt ? 'primary' : 'outline'}
              onClick={() => setCustomWorldTableAsOf(pt)}
              data-testid={`world-sys-scrub-t-${pt}`}
            >
              {t('worldState.systemTables.editor.timeScrubPoint', { t: pt })}
            </Button>
          ))}
          <Input
            size="small"
            type="number"
            className="world-sys-scrub-input"
            value={scrubInput}
            placeholder={t('worldState.systemTables.editor.timeScrubCustomPlaceholder')}
            aria-label={t('worldState.systemTables.editor.timeScrubCustomPlaceholder')}
            onChange={(_, d) => setScrubInput(d.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const n = Number.parseInt(scrubInput.trim(), 10);
                if (Number.isInteger(n) && n >= 0) setCustomWorldTableAsOf(n);
              }
            }}
            data-testid="world-sys-scrub-custom-input"
          />
          <Button
            size="small"
            appearance="subtle"
            disabled={!scrubInput.trim()}
            onClick={() => {
              const n = Number.parseInt(scrubInput.trim(), 10);
              if (Number.isInteger(n) && n >= 0) setCustomWorldTableAsOf(n);
            }}
            data-testid="world-sys-scrub-apply-btn"
          >
            {t('worldState.systemTables.editor.timeScrubApply')}
          </Button>
        </div>

        {isScrubbingHistory && (
          <div
            className="world-sys-alert world-sys-alert--info"
            data-testid="world-sys-scrub-banner"
          >
            <span>
              {t('worldState.systemTables.editor.timeScrubBanner', {
                t: asOfT,
                applied: currentDetail?.asOf?.deltaCountApplied ?? 0,
                future: currentDetail?.asOf?.futureDeltaCount ?? 0,
              })}
            </span>
            <Button size="small" appearance="subtle" onClick={() => setCustomWorldTableAsOf(null)}>
              {t('worldState.systemTables.editor.returnToLive')}
            </Button>
          </div>
        )}

        {detailLoading && !currentDetail && (
          <PanelLoading rows={3} label={t('worldState.loading')} />
        )}
        {detailError && !currentDetail && (
          <PanelError
            title={t('worldState.errorTitle')}
            message={detailError}
            onRetry={() => {
              if (selectedTableId) void loadWorldCustomTableDetail(selectedTableId, asOfT, true);
            }}
            retryLabel={t('worldState.retry')}
          />
        )}

        {activeDef && draftProjection && (
          <>
            {/* Wave 8B: Segmented switch — Table View | Group by Location */}
            <div
              className="world-sys-view-toggle"
              role="group"
              aria-label={t('worldState.systemTables.locationView.switchLabel')}
              data-testid="world-sys-view-toggle"
            >
              <ToggleButton
                size="small"
                appearance="subtle"
                className={`world-sys-view-btn${viewMode === 'table' ? ' is-active' : ''}`}
                checked={viewMode === 'table'}
                onClick={() => setViewMode('table')}
                data-testid="world-sys-view-table"
              >
                {t('worldState.systemTables.locationView.modeTable')}
              </ToggleButton>
              <ToggleButton
                size="small"
                appearance="subtle"
                className={`world-sys-view-btn${viewMode === 'by-location' ? ' is-active' : ''}`}
                checked={viewMode === 'by-location'}
                icon={<LocationRegular />}
                onClick={() => setViewMode('by-location')}
                data-testid="world-sys-view-by-location"
              >
                {t('worldState.systemTables.locationView.modeByLocation')}
              </ToggleButton>
            </div>

            {viewMode === 'by-location' ? (
              <div
                className="world-sys-card world-sys-location-card"
                data-testid="world-sys-location-view"
              >
                <div className="world-sys-section-head">
                  <span className="world-sys-section-title">
                    {activeDef.name} · {t('worldState.systemTables.locationView.modeByLocation')}
                  </span>
                  {primaryMetricCol ? (
                    <span className="world-sys-badge world-sys-badge--atlas">
                      {primaryMetricCol.label}
                    </span>
                  ) : (
                    <span className="world-sys-badge">
                      {t('worldState.systemTables.locationView.noMetricColumn')}
                    </span>
                  )}
                </div>

                {projectedMetric && (
                  <div
                    className="world-sys-metric-budget-bar"
                    data-testid="world-sys-single-metric-banner"
                    data-projected-table-id={projectedMetric.tableId}
                    data-projected-metric={projectedMetric.metricColumn}
                  >
                    <MapRegular aria-hidden="true" />
                    <span>
                      {t('worldState.systemTables.locationView.singleMetricBudgetHint', {
                        metric: projectedMetric.metricLabel,
                      })}
                    </span>
                  </div>
                )}

                {!activeDef.spatialBinding?.locationColumnKey && (
                  <p className="world-sys-hint world-sys-location-hint">
                    {t('worldState.systemTables.locationView.configureHint')}
                  </p>
                )}

                {locationGroups.length === 0 ? (
                  <p className="world-sys-hint world-sys-location-hint">
                    {t('worldState.systemTables.locationView.emptyRows')}
                  </p>
                ) : (
                  <div className="world-sys-location-groups">
                    {locationGroups.map((group) => {
                      const isProjected =
                        projectedMetric !== null &&
                        projectedMetric.tableId === activeDef.tableId &&
                        projectedMetric.groupKey === group.groupKey;
                      return (
                        <div
                          key={group.groupKey}
                          className={`world-sys-location-group${isProjected ? ' is-projected' : ''}`}
                          data-world-sys-location-group={group.groupKey}
                        >
                          <div className="world-sys-location-group-head">
                            <div className="world-sys-location-group-title-wrap">
                              <LocationRegular
                                className="world-sys-location-pin"
                                aria-hidden="true"
                              />
                              <span className="world-sys-location-group-title">{group.title}</span>
                              {!group.mapped && (
                                <Badge
                                  size="small"
                                  appearance="tint"
                                  color="warning"
                                  className="world-sys-location-pill"
                                  data-world-sys-unmapped="true"
                                >
                                  {t('worldState.systemTables.locationView.unmappedBadge')}
                                </Badge>
                              )}
                              <span className="world-sys-location-count">
                                {t('worldState.systemTables.locationView.rowsCount', {
                                  count: group.rows.length,
                                })}
                              </span>
                            </div>
                            <div className="world-sys-location-group-actions">
                              <ToggleButton
                                size="small"
                                appearance={isProjected ? 'primary' : 'outline'}
                                checked={isProjected}
                                icon={<MapRegular />}
                                className="world-sys-project-btn"
                                disabled={!primaryMetricCol || !currentProject?.path}
                                data-world-sys-project-map={group.groupKey}
                                onClick={() => handleToggleProjectToMap(group.groupKey)}
                              >
                                {isProjected
                                  ? t('worldState.systemTables.locationView.projectedActive')
                                  : t('worldState.systemTables.locationView.projectToMap')}
                              </ToggleButton>
                              {(group.binding || group.cardId) && currentProject?.path && (
                                <Tooltip
                                  label={t('worldState.systemTables.locationView.openOnMap')}
                                >
                                  <Button
                                    size="small"
                                    appearance="subtle"
                                    icon={<FluentIcon name="openInNew" />}
                                    aria-label={t('worldState.systemTables.locationView.openOnMap')}
                                    data-world-sys-locate-group={group.groupKey}
                                    onClick={() => handleLocateGroupOnMap(group)}
                                  />
                                </Tooltip>
                              )}
                            </div>
                          </div>

                          <div className="world-sys-location-rows">
                            {group.rows.map((row) => (
                              <div key={row.rowKey} className="world-sys-location-row">
                                <span className="world-sys-location-row-key">{row.rowKey}</span>
                                <div className="world-sys-location-metrics">
                                  {displayMetricCols.map((col) => {
                                    const isPrimary = primaryMetricCol?.key === col.key;
                                    const formatted = formatAuditValue(row.values[col.key]);
                                    return (
                                      <span
                                        key={col.key}
                                        className={`world-sys-location-metric${isPrimary ? ' is-primary' : ''}`}
                                      >
                                        <span className="world-sys-location-metric-label">
                                          {col.label}
                                        </span>
                                        <strong className="world-sys-location-metric-val">
                                          {formatted}
                                          {col.unit ? ` ${col.unit}` : ''}
                                        </strong>
                                      </span>
                                    );
                                  })}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              /* Interactive Data Editor */
              <div className="world-sys-card" data-testid="world-sys-data-editor">
                <div className="world-sys-section-head">
                  <span className="world-sys-section-title">
                    {t('worldState.systemTables.editor.dataSection')} · {activeDef.name}
                  </span>
                  <span className="world-sys-badge">
                    {t(`worldState.systemTables.modes.${activeDef.mode}`)}
                  </span>
                </div>

                {activeDef.mode === 'singleton_kv' && (
                  <div className="world-sys-kv-list">
                    {activeDef.columns.map((col) => {
                      const mainRow =
                        draftProjection.workingRows[0] ?? synthesizeDefaultSingletonRow(activeDef);
                      return (
                        <div key={col.key} className="world-sys-kv-row">
                          <div className="world-sys-kv-meta">
                            <span className="world-sys-kv-label">{col.label}</span>
                            {col.locked && (
                              <span className="world-sys-badge">
                                {t('worldState.systemTables.editor.lockedBadge')}
                              </span>
                            )}
                          </div>
                          <div className="world-sys-kv-control">
                            {renderCellEditor(mainRow, col, readOnlyEditor || mutating)}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {activeDef.mode === 'multi_row' && (
                  <div className="world-sys-rows-stack">
                    {!readOnlyEditor && (
                      <div className="world-sys-add-row-bar">
                        <Input
                          size="small"
                          value={newRowKey}
                          placeholder={t('worldState.systemTables.editor.newRowKeyPlaceholder')}
                          onChange={(_, d) => setNewRowKey(d.value)}
                          data-testid="world-sys-new-row-key"
                        />
                        <Button
                          size="small"
                          appearance="outline"
                          icon={<FluentIcon name="add" />}
                          onClick={handleAddMultiRow}
                          data-testid="world-sys-add-row-btn"
                        >
                          {t('worldState.systemTables.editor.addRow')}
                        </Button>
                      </div>
                    )}
                    {draftProjection.workingRows.map((row) => {
                      const isInternalRowId = /^(loc|char|subj|node|item|faction|org)[-_]/i.test(
                        row.rowKey,
                      );
                      const nameCol = activeDef.columns.find((c) => {
                        const raw = row.values[c.key];
                        if (typeof raw !== 'string') return false;
                        const trimmed = raw.trim();
                        if (!trimmed || trimmed === row.rowKey) return false;
                        return (
                          /(name|title|label|place|location|地标|地点|名称)/i.test(
                            `${c.key} ${c.label}`,
                          ) || !/^(loc|char|subj|node)[-_]/i.test(trimmed)
                        );
                      });
                      const displayRowTitle =
                        isInternalRowId && nameCol && typeof row.values[nameCol.key] === 'string'
                          ? String(row.values[nameCol.key]).trim()
                          : row.rowKey;
                      const visibleColumns = readOnlyEditor
                        ? activeDef.columns.filter((col) => {
                            const raw = row.values[col.key];
                            if (typeof raw === 'string' && raw === row.rowKey && isInternalRowId)
                              return false;
                            return true;
                          })
                        : activeDef.columns;
                      return (
                        <div
                          key={row.rowKey}
                          className="world-sys-row-card"
                          data-testid={`world-sys-row-${row.rowKey}`}
                        >
                          <div className="world-sys-row-head">
                            <span className="world-sys-row-key" title={row.rowKey}>
                              {displayRowTitle}
                            </span>
                            {!readOnlyEditor && (
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={<FluentIcon name="delete" />}
                                aria-label={t('worldState.systemTables.editor.removeRow')}
                                onClick={() => enqueueOp({ op: 'remove_row', rowKey: row.rowKey })}
                              />
                            )}
                          </div>
                          <div className="world-sys-kv-list">
                            {visibleColumns.map((col) => (
                              <div key={col.key} className="world-sys-kv-row">
                                <span className="world-sys-kv-label">{col.label}</span>
                                <div className="world-sys-kv-control">
                                  {renderCellEditor(row, col, readOnlyEditor || mutating)}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {activeDef.mode === 'append_ledger' && (
                  <div className="world-sys-rows-stack">
                    {!readOnlyEditor && (
                      <div className="world-sys-row-card world-sys-ledger-composer">
                        <div className="world-sys-add-row-bar">
                          <Input
                            size="small"
                            value={newRowKey}
                            placeholder={t('worldState.systemTables.editor.newRowKeyPlaceholder')}
                            onChange={(_, d) => setNewRowKey(d.value)}
                            data-testid="world-sys-ledger-key"
                          />
                          <Button
                            size="small"
                            appearance="primary"
                            icon={<FluentIcon name="add" />}
                            onClick={handleAppendLedgerEntry}
                            data-testid="world-sys-append-btn"
                          >
                            {t('worldState.systemTables.editor.appendEntry')}
                          </Button>
                        </div>
                        <div className="world-sys-kv-list">
                          {activeDef.columns
                            .filter((col) => col.type !== 'computed_formula')
                            .map((col) => (
                              <div key={col.key} className="world-sys-kv-row">
                                <span className="world-sys-kv-label">{col.label}</span>
                                <div className="world-sys-kv-control">
                                  {renderCellEditor(
                                    {
                                      rowKey: '__draft__',
                                      values: {
                                        ...Object.fromEntries(
                                          activeDef.columns.map((c) => [
                                            c.key,
                                            defaultCellForEditor(c),
                                          ]),
                                        ),
                                        ...ledgerDraftValues,
                                      },
                                    },
                                    col,
                                    mutating,
                                    (val) =>
                                      setLedgerDraftValues((prev) => ({
                                        ...prev,
                                        [col.key]: val,
                                      })),
                                  )}
                                </div>
                              </div>
                            ))}
                        </div>
                      </div>
                    )}
                    {draftProjection.workingRows.map((row) => (
                      <div
                        key={row.rowKey}
                        className="world-sys-ledger-item"
                        data-testid={`world-sys-row-${row.rowKey}`}
                      >
                        <span className="world-sys-row-key">{row.rowKey}</span>
                        <span className="world-sys-ledger-summary">
                          {activeDef.columns
                            .map(
                              (col) =>
                                `${col.label}: ${formatAuditValue(row.values[col.key])}${col.unit ?? ''}`,
                            )
                            .join(' · ')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Mutation Commit & Dry-Run Simulation Toolbar */}
                {!readOnlyEditor && (
                  <div className="world-sys-mutate-bar">
                    <div className="world-sys-mutate-meta">
                      <Input
                        size="small"
                        type="number"
                        className="world-sys-time-input"
                        value={storyTimeInput}
                        contentBefore={
                          <span className="world-sys-unit">
                            {t('worldState.systemTables.editor.storyTimePrefix')}
                          </span>
                        }
                        aria-label={t('worldState.systemTables.editor.storyTimeInputLabel')}
                        placeholder={t('worldState.systemTables.editor.storyTimeInputLabel')}
                        title={t('worldState.systemTables.editor.storyTimeInputLabel')}
                        onChange={(_, d) => setStoryTimeInput(d.value)}
                        data-testid="world-sys-mutate-storytime"
                      />
                      <Select
                        size="small"
                        className="world-sys-trigger-select"
                        value={trigger}
                        aria-label={t('worldState.systemTables.editor.triggerSelectLabel')}
                        onChange={(e) => setTrigger(e.target.value as CustomTableInlineTrigger)}
                        data-testid="world-sys-trigger-select"
                      >
                        {TRIGGERS.map((tr) => (
                          <option key={tr} value={tr}>
                            {t(`worldState.systemTables.editor.triggers.${tr}`)}
                          </option>
                        ))}
                      </Select>
                      <Checkbox
                        label={t('worldState.systemTables.editor.allowDebtToggle')}
                        checked={allowDebt}
                        onChange={(_, d) => setAllowDebt(Boolean(d.checked))}
                      />
                    </div>
                    <div className="world-sys-mutate-actions">
                      {pendingOps.length > 0 && (
                        <>
                          <span className="world-sys-pending-count">
                            {t('worldState.systemTables.editor.pendingOpsBadge', {
                              count: pendingOps.length,
                            })}
                          </span>
                          <Button
                            size="small"
                            appearance="subtle"
                            onClick={() => {
                              setPendingOps([]);
                              setRawNumDrafts({});
                              clearCustomWorldTableDryRun();
                            }}
                          >
                            {t('worldState.systemTables.editor.resetDraftBtn')}
                          </Button>
                        </>
                      )}
                      <Button
                        size="small"
                        appearance="outline"
                        disabled={pendingOps.length === 0 || mutating}
                        onClick={() => {
                          void runMutation(true);
                        }}
                        data-testid="world-sys-dryrun-btn"
                      >
                        {t('worldState.systemTables.editor.dryRunBtn')}
                      </Button>
                      <Button
                        size="small"
                        appearance="primary"
                        disabled={pendingOps.length === 0 || mutating}
                        onClick={() => {
                          void runMutation(false);
                        }}
                        data-testid="world-sys-commit-btn"
                      >
                        {t('worldState.systemTables.editor.commitBtn')}
                      </Button>
                    </div>
                  </div>
                )}

                {/* Dry-Run Simulation Feedback Card */}
                {dryRunResult && dryRunResult.def.tableId === activeDef.tableId && (
                  <div
                    className={`world-sys-dryrun-box ${dryRunResult.ok ? 'is-ok' : 'is-err'}`}
                    data-testid="world-dryrun-result"
                  >
                    <div className="world-sys-dryrun-head">
                      <strong>
                        {dryRunResult.ok
                          ? t('worldState.systemTables.editor.dryRunPassedTitle')
                          : t('worldState.systemTables.editor.dryRunFailedTitle', {
                              count: dryRunResult.violations.length,
                            })}
                      </strong>
                    </div>
                    {dryRunResult.ok ? (
                      dryRunResult.changes.length === 0 ? (
                        <p className="world-sys-hint">
                          {t('worldState.systemTables.editor.dryRunNoChanges')}
                        </p>
                      ) : (
                        <ul className="world-sys-change-list">
                          {dryRunResult.changes.map((ch, idx) => (
                            <li key={`${ch.rowKey}-${ch.column}-${idx}`}>
                              <code>
                                {ch.rowKey}.{ch.column}
                              </code>
                              : {formatAuditValue(ch.before)} →{' '}
                              <strong>{formatAuditValue(ch.after)}</strong>
                            </li>
                          ))}
                        </ul>
                      )
                    ) : (
                      <ul className="world-sys-violation-list" role="alert">
                        {dryRunResult.violations.map((v, idx) => (
                          <li key={`${v.code}-${idx}`}>
                            <code>[{v.code}]</code> {v.message}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Live HUD Output Preview: Full Panel vs Compact Delta Strip */}
            <div className="world-sys-card" data-testid="world-hud-preview-card">
              <div className="world-sys-section-head">
                <span className="world-sys-section-title">
                  {t('worldState.systemTables.editor.hudSectionTitle')}
                </span>
                <span className="world-sys-badge world-sys-badge--accent">
                  {hudPreview.recommended === 'full'
                    ? t('worldState.systemTables.editor.hudRecommendedFull')
                    : t('worldState.systemTables.editor.hudRecommendedCompact')}
                </span>
              </div>

              <div className="world-sys-hud-grid">
                <div
                  className={`world-sys-hud-pane${hudPreview.recommended === 'full' ? ' is-recommended' : ''}`}
                  data-testid="world-hud-preview-full"
                >
                  <div className="world-sys-hud-pane-head">
                    <span>{t('worldState.systemTables.editor.hudFullLabel')}</span>
                    <CopyIconButton
                      size="small"
                      appearance="subtle"
                      iconOnly={false}
                      tooltip={false}
                      label={t('worldState.systemTables.editor.copyHudText')}
                      copiedLabel={t('worldState.systemTables.editor.hudCopied')}
                      onCopy={async () => {
                        const ok = await copyTextSafe(hudPreview.full);
                        if (ok) showToast(t('worldState.systemTables.editor.hudCopied'), 'success');
                        return ok;
                      }}
                    />
                  </div>
                  <pre className="world-sys-hud-code">{hudPreview.full}</pre>
                </div>

                <div
                  className={`world-sys-hud-pane${hudPreview.recommended === 'compact' ? ' is-recommended' : ''}`}
                  data-testid="world-hud-preview-compact"
                >
                  <div className="world-sys-hud-pane-head">
                    <span>{t('worldState.systemTables.editor.hudCompactLabel')}</span>
                    <CopyIconButton
                      size="small"
                      appearance="subtle"
                      iconOnly={false}
                      tooltip={false}
                      disabled={!hudPreview.compact}
                      label={t('worldState.systemTables.editor.copyHudText')}
                      copiedLabel={t('worldState.systemTables.editor.hudCopied')}
                      onCopy={async () => {
                        const ok = await copyTextSafe(hudPreview.compact);
                        if (ok) showToast(t('worldState.systemTables.editor.hudCopied'), 'success');
                        return ok;
                      }}
                    />
                  </div>
                  <pre className="world-sys-hud-code">
                    {hudPreview.compact || t('worldState.systemTables.editor.hudEmptyCompact')}
                  </pre>
                </div>
              </div>
            </div>

            {/* Recent Delta Audit Log */}
            <div className="world-sys-card" data-testid="world-sys-audit-log">
              <div className="world-sys-section-head">
                <span className="world-sys-section-title">
                  {t('worldState.systemTables.editor.auditSectionTitle')}
                </span>
                <div className="world-sys-inline-group">
                  <Input
                    size="small"
                    type="number"
                    className="world-sys-audit-filter"
                    value={auditFilterT}
                    placeholder={t('worldState.systemTables.editor.auditFilterPlaceholder')}
                    aria-label={t('worldState.systemTables.editor.auditFilterPlaceholder')}
                    onChange={(_, d) => setAuditFilterT(d.value)}
                    data-testid="world-sys-audit-filter"
                  />
                  {auditFilterT && (
                    <Button size="small" appearance="subtle" onClick={() => setAuditFilterT('')}>
                      {t('worldState.systemTables.editor.auditFilterClear')}
                    </Button>
                  )}
                </div>
              </div>

              {filteredDeltas.length === 0 ? (
                <p className="world-sys-hint">{t('worldState.systemTables.editor.auditEmpty')}</p>
              ) : (
                <div className="world-sys-audit-list">
                  {filteredDeltas.map((delta) => (
                    <div
                      key={delta.id}
                      className="world-sys-audit-item"
                      data-testid={`audit-delta-${delta.id}`}
                    >
                      <div className="world-sys-audit-head">
                        <span className="world-sys-audit-time">
                          {t('worldState.systemTables.editor.timeScrubPoint', {
                            t: delta.storyTime,
                          })}
                        </span>
                        {delta.episodeId && (
                          <span className="world-sys-badge">{delta.episodeId}</span>
                        )}
                        <span className="world-sys-audit-count">
                          {t('worldState.systemTables.editor.auditChangesCount', {
                            count: delta.deltaRecord.changes.length,
                          })}
                        </span>
                        <Button
                          size="small"
                          appearance="subtle"
                          onClick={() => setCustomWorldTableAsOf(delta.storyTime)}
                          data-testid={`audit-scrub-btn-${delta.storyTime}`}
                        >
                          {t('worldState.systemTables.editor.auditScrubHere', {
                            t: delta.storyTime,
                          })}
                        </Button>
                      </div>
                      {delta.deltaRecord.changes.length > 0 && (
                        <div className="world-sys-audit-changes">
                          {delta.deltaRecord.changes.map((c, idx) => (
                            <span
                              key={`${c.rowKey}-${c.column}-${idx}`}
                              className="world-sys-audit-chip"
                            >
                              {c.column}: {formatAuditValue(c.before)} → {formatAuditValue(c.after)}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <PanelBody
      flush
      className="world-spine-scroll world-sys-scroll"
      data-world-view="tables"
      id={panelId}
      role="tabpanel"
      aria-labelledby={labelledBy}
    >
      {sandboxReadonly && !hideSandboxBanner && (
        <MessageBar
          intent="info"
          className="world-error-strip"
          data-testid="world-sys-sandbox-readonly-banner"
        >
          <MessageBarBody>{t('worldState.tables.sandboxReadonlyBanner')}</MessageBarBody>
        </MessageBar>
      )}
      {renderBodyContent()}
      <WorldTableDesignerDialog
        open={designerOpen}
        initialDef={designerInitialDef}
        presetSeed={designerPreset}
        genreTags={projectGenreTags}
        projectName={currentProject?.name}
        saving={mutating}
        onClose={() => setDesignerOpen(false)}
        onSave={handleSaveDesigner}
        t={t}
      />
    </PanelBody>
  );
}

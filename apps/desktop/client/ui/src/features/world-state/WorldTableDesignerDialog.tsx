import { useEffect, useMemo, useState } from 'react';
import {
  BUILTIN_CUSTOM_TABLE_PRESETS,
  customWorldTableDefSchema,
  evaluateSafeFormula,
  extractFormulaDependencies,
  resolveCustomTablePresetsForGenres,
  type BuiltinCustomTablePreset,
  type CustomColumnDef,
  type CustomColumnType,
  type CustomTableCategory,
  type CustomTableMode,
  type CustomTableRow,
  type CustomWorldTableDef,
  type TableInvariant,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  FluentIcon,
  Input,
  Select,
  Textarea,
} from '../../shared/components/fluent';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import type { Translate } from './worldLabels';
import { FieldError, InlineNotice } from '../../shared/components/feedback';

/**
 * UI designer column type: maps 1:1 to all 9 `CustomColumnType` schema types plus a
 * dedicated `'boolean'` UI option (stored as `enum` `['true', 'false']` so schema
 * validation stays 100% strict while giving authors a first-class boolean toggle).
 */
export type DesignerColumnUiType = CustomColumnType | 'boolean';

export interface DesignerColumnDraft {
  id: string;
  key: string;
  label: string;
  uiType: DesignerColumnUiType;
  unit: string;
  min: string;
  max: string;
  maxColRef: string;
  allowDebt: boolean;
  enumValuesText: string;
  cooldownUnit: string;
  cooldownGuard: boolean;
  expPerLevelFormula: string;
  maxLevel: string;
  overflowCarry: boolean;
  formula: string;
  precision: string;
  locked: boolean;
}

interface AssertionDraft {
  id: string;
  expr: string;
  message: string;
}

export type QuickTablePresetKind = 'singleton_kv' | 'multi_row' | 'append_ledger';

const CATEGORIES: readonly CustomTableCategory[] = [
  'system_panel',
  'inventory_ledger',
  'quest_board',
  'attribute_sheet',
  'faction_economy',
  'rule_tracker',
];

const MODES: readonly CustomTableMode[] = ['singleton_kv', 'multi_row', 'append_ledger'];

const PROMPT_TIERS: readonly CustomWorldTableDef['promptTier'][] = [
  'core',
  'scene_brief',
  'tool_only',
];

export const DESIGNER_COLUMN_TYPES: readonly DesignerColumnUiType[] = [
  'text',
  'number',
  'bounded_meter',
  'currency',
  'boolean',
  'enum',
  'tag_list',
  'cooldown_timer',
  'level_progress',
  'computed_formula',
];

export function isBooleanEnumColumn(col: Pick<CustomColumnDef, 'type' | 'enumValues'>): boolean {
  return (
    col.type === 'enum' &&
    Array.isArray(col.enumValues) &&
    col.enumValues.length === 2 &&
    col.enumValues.includes('true') &&
    col.enumValues.includes('false')
  );
}

let draftSeq = 0;
function nextDraftId(prefix: string): string {
  draftSeq += 1;
  return `${prefix}-${draftSeq}`;
}

function emptyColumnDraft(index: number): DesignerColumnDraft {
  return {
    id: nextDraftId('col'),
    key: `col_${index}`,
    label: '',
    uiType: 'number',
    unit: '',
    min: '',
    max: '',
    maxColRef: '',
    allowDebt: false,
    enumValuesText: 'active,completed',
    cooldownUnit: '章',
    cooldownGuard: false,
    expPerLevelFormula: 'level * 100',
    maxLevel: '',
    overflowCarry: true,
    formula: '',
    precision: '0',
    locked: false,
  };
}

function columnDefToDraft(
  col: CustomColumnDef,
  invariants: readonly TableInvariant[],
): DesignerColumnDraft {
  const isBool = isBooleanEnumColumn(col);
  const hasCdGuard = invariants.some(
    (inv) => inv.kind === 'cooldown_ready' && inv.column === col.key,
  );
  return {
    id: nextDraftId('col'),
    key: col.key,
    label: col.label,
    uiType: isBool ? 'boolean' : col.type,
    unit: col.unit ?? '',
    min: col.min !== undefined ? String(col.min) : '',
    max: col.max !== undefined ? String(col.max) : '',
    maxColRef: col.maxColRef ?? '',
    allowDebt: Boolean(col.allowDebt),
    enumValuesText: isBool ? 'true,false' : (col.enumValues ?? []).join(','),
    cooldownUnit: col.cooldownUnit ?? '',
    cooldownGuard: hasCdGuard,
    expPerLevelFormula: col.expPerLevelFormula ?? 'level * 100',
    maxLevel: col.maxLevel !== undefined ? String(col.maxLevel) : '',
    overflowCarry: col.overflowCarry ?? true,
    formula: col.formula ?? '',
    precision: col.precision !== undefined ? String(col.precision) : '',
    locked: Boolean(col.locked),
  };
}

export function buildPresetTableDef(preset: QuickTablePresetKind | string): {
  def: CustomWorldTableDef;
  initialRows: CustomTableRow[];
} {
  // Wave 10.2: 100% single-source from @closure/shared-contracts BUILTIN_CUSTOM_TABLE_PRESETS (6 multi-genre presets).
  const byId = BUILTIN_CUSTOM_TABLE_PRESETS.find((p) => p.presetId === preset);
  if (byId) {
    return {
      def: customWorldTableDefSchema.parse(byId.tableDef),
      initialRows: byId.sampleInitialRows.map((row) => ({
        rowKey: row.rowKey,
        values: { ...row.values },
      })),
    };
  }
  const byMode =
    BUILTIN_CUSTOM_TABLE_PRESETS.find((p) => p.tableDef.mode === preset) ??
    BUILTIN_CUSTOM_TABLE_PRESETS[0]!;
  return {
    def: customWorldTableDefSchema.parse(byMode.tableDef),
    initialRows: byMode.sampleInitialRows.map((row) => ({
      rowKey: row.rowKey,
      values: { ...row.values },
    })),
  };
}

function parseFiniteNum(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

function parsePositiveInt(raw: string): number | undefined {
  const n = parseFiniteNum(raw);
  if (n === undefined || !Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

export function WorldTableDesignerDialog(props: {
  open: boolean;
  initialDef: CustomWorldTableDef | null;
  presetSeed?: QuickTablePresetKind | string | null;
  genreTags?: readonly string[];
  projectName?: string;
  saving?: boolean;
  onClose: () => void;
  onSave: (schema: CustomWorldTableDef, initialRows?: CustomTableRow[]) => Promise<void>;
  t: Translate;
}) {
  const {
    open,
    initialDef,
    presetSeed,
    genreTags = [],
    projectName,
    saving = false,
    onClose,
    onSave,
    t,
  } = props;
  const [retainedIsEdit, setRetainedIsEdit] = useState(initialDef !== null);
  if (open && retainedIsEdit !== (initialDef !== null)) {
    setRetainedIsEdit(initialDef !== null);
  }
  const isEdit = open ? initialDef !== null : retainedIsEdit;

  const [tableId, setTableId] = useState('');
  const [name, setName] = useState('');
  const [category, setCategory] = useState<CustomTableCategory>('system_panel');
  const [mode, setMode] = useState<CustomTableMode>('singleton_kv');
  const [promptTier, setPromptTier] = useState<CustomWorldTableDef['promptTier']>('scene_brief');
  const [description, setDescription] = useState('');
  const [columns, setColumns] = useState<DesignerColumnDraft[]>([]);
  const [assertions, setAssertions] = useState<AssertionDraft[]>([]);
  const [fullTemplate, setFullTemplate] = useState('');
  const [compactTemplate, setCompactTemplate] = useState('');
  const [spatialEnabled, setSpatialEnabled] = useState(false);
  const [spatialLocationCol, setSpatialLocationCol] = useState('');
  const [spatialPrimaryMetric, setSpatialPrimaryMetric] = useState('');
  const [spatialOverlayCols, setSpatialOverlayCols] = useState<string[]>([]);
  const [seedRows, setSeedRows] = useState<CustomTableRow[] | undefined>(undefined);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [savingCrossBook, setSavingCrossBook] = useState(false);

  const { orderedPresets, recommendedPresetIds } = useMemo(() => {
    const matched = resolveCustomTablePresetsForGenres(genreTags);
    const recIds = new Set(genreTags.length > 0 ? matched.map((p) => p.presetId) : []);
    const sorted = [...BUILTIN_CUSTOM_TABLE_PRESETS].sort((a, b) => {
      const aRec = recIds.has(a.presetId) ? 0 : 1;
      const bRec = recIds.has(b.presetId) ? 0 : 1;
      return aRec - bRec;
    });
    return { orderedPresets: sorted, recommendedPresetIds: recIds };
  }, [genreTags]);

  const loadBuiltinPresetIntoDraft = (preset: BuiltinCustomTablePreset) => {
    const parsedDef = customWorldTableDefSchema.parse(preset.tableDef);
    setTableId(parsedDef.tableId);
    setName(parsedDef.name);
    setCategory(parsedDef.category);
    setMode(parsedDef.mode);
    setPromptTier(parsedDef.promptTier);
    setDescription(parsedDef.description ?? '');
    setColumns(parsedDef.columns.map((c) => columnDefToDraft(c, parsedDef.invariants)));
    setAssertions(
      parsedDef.invariants
        .filter(
          (inv): inv is Extract<TableInvariant, { kind: 'assertion' }> => inv.kind === 'assertion',
        )
        .map((inv) => ({
          id: inv.id ?? nextDraftId('inv'),
          expr: inv.expr,
          message: inv.message ?? '',
        })),
    );
    setFullTemplate(parsedDef.inlineRender?.fullTemplate ?? '');
    setCompactTemplate(parsedDef.inlineRender?.compactDeltaTemplate ?? '');
    const sb = parsedDef.spatialBinding;
    setSpatialEnabled(Boolean(sb?.enabled));
    setSpatialLocationCol(sb?.locationColumnKey ?? '');
    setSpatialPrimaryMetric(sb?.primaryMetricKey ?? '');
    setSpatialOverlayCols(sb?.overlayColumnKeys ? [...sb.overlayColumnKeys] : []);
    setSeedRows(
      preset.sampleInitialRows.map((row) => ({ rowKey: row.rowKey, values: { ...row.values } })),
    );
    setValidationError(null);
    setStatusNotice(
      t('worldState.systemTables.designer.builtinPresetApplied', { name: preset.name }),
    );
  };

  useEffect(() => {
    if (!open) return;
    setValidationError(null);
    if (initialDef) {
      setTableId(initialDef.tableId);
      setName(initialDef.name);
      setCategory(initialDef.category);
      setMode(initialDef.mode);
      setPromptTier(initialDef.promptTier ?? 'scene_brief');
      setDescription(initialDef.description ?? '');
      setColumns(initialDef.columns.map((c) => columnDefToDraft(c, initialDef.invariants)));
      setAssertions(
        initialDef.invariants
          .filter(
            (inv): inv is Extract<TableInvariant, { kind: 'assertion' }> =>
              inv.kind === 'assertion',
          )
          .map((inv) => ({
            id: inv.id ?? nextDraftId('inv'),
            expr: inv.expr,
            message: inv.message ?? '',
          })),
      );
      setFullTemplate(initialDef.inlineRender?.fullTemplate ?? '');
      setCompactTemplate(initialDef.inlineRender?.compactDeltaTemplate ?? '');
      const sb = initialDef.spatialBinding;
      setSpatialEnabled(Boolean(sb?.enabled));
      setSpatialLocationCol(sb?.locationColumnKey ?? '');
      setSpatialPrimaryMetric(sb?.primaryMetricKey ?? '');
      setSpatialOverlayCols(sb?.overlayColumnKeys ? [...sb.overlayColumnKeys] : []);
      setSeedRows(undefined);
      return;
    }

    if (presetSeed) {
      const built = buildPresetTableDef(presetSeed);
      setTableId(built.def.tableId);
      setName(built.def.name);
      setCategory(built.def.category);
      setMode(built.def.mode);
      setPromptTier(built.def.promptTier);
      setDescription(built.def.description ?? '');
      setColumns(built.def.columns.map((c) => columnDefToDraft(c, built.def.invariants)));
      setAssertions([]);
      setFullTemplate('');
      setCompactTemplate('');
      setSpatialEnabled(false);
      setSpatialLocationCol('');
      setSpatialPrimaryMetric('');
      setSpatialOverlayCols([]);
      setSeedRows(built.initialRows);
      return;
    }

    setTableId('custom_panel');
    setName('');
    setCategory('system_panel');
    setMode('singleton_kv');
    setPromptTier('scene_brief');
    setDescription('');
    setColumns([
      {
        ...emptyColumnDraft(1),
        key: 'gold',
        label: '金币',
        uiType: 'currency',
        min: '0',
      },
      {
        ...emptyColumnDraft(2),
        key: 'power',
        label: '战力',
        uiType: 'number',
        min: '0',
      },
    ]);
    setAssertions([]);
    setFullTemplate('');
    setCompactTemplate('');
    setSpatialEnabled(false);
    setSpatialLocationCol('');
    setSpatialPrimaryMetric('');
    setSpatialOverlayCols([]);
    setSeedRows(undefined);
  }, [open, initialDef, presetSeed]);

  const validColumnOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: Array<{ key: string; label: string; uiType: DesignerColumnUiType }> = [];
    for (const col of columns) {
      const key = col.key.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      options.push({
        key,
        label: col.label.trim() || key,
        uiType: col.uiType,
      });
    }
    return options;
  }, [columns]);

  // Sample numeric variables from current columns for live pure-code formula preview.
  const sampleFormulaVars = useMemo(() => {
    const vars: Record<string, number> = { level: 1 };
    for (const col of columns) {
      const k = col.key.trim();
      if (!k) continue;
      if (
        col.uiType === 'number' ||
        col.uiType === 'currency' ||
        col.uiType === 'bounded_meter' ||
        col.uiType === 'cooldown_timer' ||
        col.uiType === 'computed_formula'
      ) {
        vars[k] = parseFiniteNum(col.max) ?? parseFiniteNum(col.min) ?? 10;
      }
    }
    return vars;
  }, [columns]);

  const updateColumn = (id: string, patch: Partial<DesignerColumnDraft>) => {
    setColumns((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  };

  const buildValidatedSchema = (): CustomWorldTableDef | null => {
    setValidationError(null);
    const cleanId = tableId.trim().replace(/\s+/g, '_');
    const cleanName = name.trim();
    if (!cleanId || !cleanName || columns.length === 0) {
      setValidationError(t('worldState.systemTables.designer.validationMissingName'));
      return null;
    }

    const builtColumns: CustomColumnDef[] = [];
    const cooldownGuards: TableInvariant[] = [];

    for (const draft of columns) {
      const key = draft.key.trim();
      const label = draft.label.trim() || key;
      if (!key) continue;

      const min = parseFiniteNum(draft.min);
      const max = parseFiniteNum(draft.max);
      const precision = parseFiniteNum(draft.precision);

      if (draft.uiType === 'boolean') {
        builtColumns.push({
          key,
          label,
          type: 'enum',
          enumValues: ['true', 'false'],
          defaultValue: 'false',
          overflowCarry: true,
          ...(draft.locked ? { locked: true } : {}),
        });
        continue;
      }

      const enumList =
        draft.uiType === 'enum'
          ? draft.enumValuesText
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s.length > 0)
          : undefined;

      const col: CustomColumnDef = {
        key,
        label,
        type: draft.uiType,
        overflowCarry: draft.uiType === 'level_progress' ? draft.overflowCarry : true,
        ...(draft.unit.trim() ? { unit: draft.unit.trim() } : {}),
        ...(min !== undefined ? { min } : draft.uiType === 'currency' ? { min: 0 } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(draft.uiType === 'bounded_meter' && draft.maxColRef.trim()
          ? { maxColRef: draft.maxColRef.trim() }
          : {}),
        ...(draft.uiType === 'currency' && draft.allowDebt ? { allowDebt: true } : {}),
        ...(enumList && enumList.length > 0 ? { enumValues: enumList } : {}),
        ...(draft.uiType === 'cooldown_timer' && draft.cooldownUnit.trim()
          ? { cooldownUnit: draft.cooldownUnit.trim() }
          : {}),
        ...(draft.uiType === 'level_progress' && draft.expPerLevelFormula.trim()
          ? { expPerLevelFormula: draft.expPerLevelFormula.trim() }
          : {}),
        ...(draft.uiType === 'level_progress' && parsePositiveInt(draft.maxLevel) !== undefined
          ? { maxLevel: parsePositiveInt(draft.maxLevel) }
          : {}),
        ...(draft.uiType === 'computed_formula' ? { formula: draft.formula.trim() } : {}),
        ...(draft.uiType === 'computed_formula' &&
        precision !== undefined &&
        Number.isInteger(precision) &&
        precision >= 0 &&
        precision <= 8
          ? { precision }
          : {}),
        ...(draft.locked ? { locked: true } : {}),
      };
      builtColumns.push(col);

      if (draft.uiType === 'cooldown_timer' && draft.cooldownGuard) {
        cooldownGuards.push({
          id: `cd_${key}`,
          kind: 'cooldown_ready',
          column: key,
        });
      }
    }

    const preservedInvariants = (initialDef?.invariants ?? []).filter(
      (inv) => inv.kind !== 'assertion' && inv.kind !== 'cooldown_ready',
    );
    const assertionInvariants: TableInvariant[] = assertions
      .filter((a) => a.expr.trim().length > 0)
      .map((a) => ({
        id: a.id,
        kind: 'assertion' as const,
        expr: a.expr.trim(),
        ...(a.message.trim() ? { message: a.message.trim() } : {}),
      }));

    const builtColKeySet = new Set(builtColumns.map((c) => c.key));
    const cleanSpatialLocationCol = spatialLocationCol.trim();
    const cleanSpatialPrimaryMetric = spatialPrimaryMetric.trim();
    const cleanSpatialOverlayCols = spatialOverlayCols
      .map((k) => k.trim())
      .filter((k) => k.length > 0 && builtColKeySet.has(k))
      .slice(0, 8);

    const hasInlineTemplates = fullTemplate.trim().length > 0 || compactTemplate.trim().length > 0;
    const candidate = {
      tableId: cleanId,
      schemaVersion: initialDef?.schemaVersion ?? 1,
      name: cleanName,
      category,
      mode,
      primaryKeyColumn: initialDef?.primaryKeyColumn ?? 'id',
      promptTier,
      ...(initialDef?.ownerSubjectId ? { ownerSubjectId: initialDef.ownerSubjectId } : {}),
      ...(description.trim() ? { description: description.trim() } : {}),
      columns: builtColumns,
      invariants: [...preservedInvariants, ...cooldownGuards, ...assertionInvariants],
      ...(spatialEnabled
        ? {
            spatialBinding: {
              enabled: true,
              ...(cleanSpatialLocationCol && builtColKeySet.has(cleanSpatialLocationCol)
                ? { locationColumnKey: cleanSpatialLocationCol }
                : {}),
              ...(cleanSpatialPrimaryMetric && builtColKeySet.has(cleanSpatialPrimaryMetric)
                ? { primaryMetricKey: cleanSpatialPrimaryMetric }
                : {}),
              ...(cleanSpatialOverlayCols.length > 0
                ? { overlayColumnKeys: cleanSpatialOverlayCols }
                : {}),
            },
          }
        : {}),
      ...(hasInlineTemplates
        ? {
            inlineRender: {
              fullTemplate: fullTemplate.trim() || '【{{tableName}}】\n{{rows}}',
              compactDeltaTemplate: compactTemplate.trim() || '【{{tableName}}】{{delta}}',
              omitZeroOrEmpty: initialDef?.inlineRender?.omitZeroOrEmpty ?? true,
            },
          }
        : initialDef?.inlineRender
          ? { inlineRender: initialDef.inlineRender }
          : {}),
    };

    const parsed = customWorldTableDefSchema.safeParse(candidate);
    if (!parsed.success) {
      setValidationError(
        parsed.error.issues[0]?.message ??
          t('worldState.systemTables.designer.validationMissingName'),
      );
      return null;
    }
    return parsed.data;
  };

  const handleSave = async () => {
    const validated = buildValidatedSchema();
    if (!validated) return;
    try {
      await onSave(validated, isEdit ? undefined : seedRows);
      onClose();
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveCrossBookPreset = async () => {
    if (savingCrossBook) return;
    const validated = buildValidatedSchema();
    if (!validated) return;
    setStatusNotice(null);
    setSavingCrossBook(true);
    try {
      const res = await presetHubApi.savePack({
        kind: 'custom_table',
        name: validated.name,
        description: validated.description,
        genreTags: [...genreTags],
        ratingScope: 'general',
        sourceProjectName: projectName,
        payload: {
          schema: validated,
          ...(seedRows ? { initialRows: seedRows } : {}),
        },
      });
      if (res.ok) {
        setStatusNotice(
          t('worldState.systemTables.designer.crossBookPresetSaved', {
            name: res.pack?.name ?? validated.name,
          }),
        );
      } else {
        setValidationError(
          t('worldState.systemTables.designer.crossBookPresetFailed', {
            reason: res.error ?? '',
          }),
        );
      }
    } finally {
      setSavingCrossBook(false);
    }
  };

  const dialogMotion = useDialogMotion(open);
  useModalStackRegistration('world-table-designer-dialog', open, 'dialog', onClose);

  return (
    <Dialog
      {...dialogMotion.dialog}
      open={open}
      onOpenChange={(_, data) => {
        if (!data.open) onClose();
      }}
    >
      <DialogSurface
        {...dialogMotion.surface}
        className="closure-global-dialog closure-global-dialog--xl world-table-designer-dialog"
      >
        <DialogBody>
          <DialogTitle>
            {isEdit
              ? t('worldState.systemTables.designer.editTitle')
              : t('worldState.systemTables.designer.createTitle')}
          </DialogTitle>
          <DialogContent>
            <div className="world-sys-designer-body">
              {validationError && (
                <FieldError role="alert" className="world-sys-alert world-sys-alert--error">
                  {validationError}
                </FieldError>
              )}
              {statusNotice && !validationError && (
                <InlineNotice
                  intent="neutral"
                  compact
                  animated={false}
                  role="status"
                  className="world-sys-alert world-sys-alert--status"
                >
                  {statusNotice}
                </InlineNotice>
              )}

              {/* Wave 10.2: 6 套多流派系统表蓝图预设快捷选择（按本书题材置顶） */}
              {!isEdit && (
                <div
                  className="world-sys-section world-sys-presets-bar"
                  data-testid="designer-builtin-presets-bar"
                >
                  <span className="world-sys-section-title">
                    {t('worldState.systemTables.designer.builtinPresetsTitle')}
                  </span>
                  <div className="world-sys-presets-grid" role="list">
                    {orderedPresets.map((preset) => {
                      const isRec = recommendedPresetIds.has(preset.presetId);
                      const isCurrent = tableId === preset.tableDef.tableId;
                      return (
                        <Button
                          key={preset.presetId}
                          size="small"
                          appearance={isCurrent ? 'primary' : 'outline'}
                          className={`world-sys-preset-btn${isRec ? ' is-recommended' : ''}`}
                          data-table-preset-id={preset.presetId}
                          data-table-preset-recommended={isRec ? 'true' : undefined}
                          onClick={() => loadBuiltinPresetIntoDraft(preset)}
                        >
                          <span>{preset.name}</span>
                          {isRec && (
                            <Badge size="small" appearance="tint" color="brand">
                              {t('worldState.systemTables.designer.builtinPresetRecommended')}
                            </Badge>
                          )}
                        </Button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="world-sys-form-grid">
                <Field label={t('worldState.systemTables.designer.tableIdLabel')}>
                  <Input
                    size="small"
                    value={tableId}
                    disabled={isEdit}
                    placeholder={t('worldState.systemTables.designer.tableIdPlaceholder')}
                    onChange={(_, d) => setTableId(d.value)}
                    data-testid="designer-table-id"
                  />
                </Field>
                <Field label={t('worldState.systemTables.designer.tableNameLabel')}>
                  <Input
                    size="small"
                    value={name}
                    placeholder={t('worldState.systemTables.designer.tableNamePlaceholder')}
                    onChange={(_, d) => setName(d.value)}
                    data-testid="designer-table-name"
                  />
                </Field>
                <Field label={t('worldState.systemTables.designer.modeLabel')}>
                  <Select
                    size="small"
                    value={mode}
                    onChange={(e) => setMode(e.target.value as CustomTableMode)}
                    data-testid="designer-table-mode"
                  >
                    {MODES.map((m) => (
                      <option key={m} value={m}>
                        {t(`worldState.systemTables.modes.${m}`)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={t('worldState.systemTables.designer.categoryLabel')}>
                  <Select
                    size="small"
                    value={category}
                    onChange={(e) => setCategory(e.target.value as CustomTableCategory)}
                  >
                    {CATEGORIES.map((cat) => (
                      <option key={cat} value={cat}>
                        {t(`worldState.systemTables.categories.${cat}`)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={t('worldState.systemTables.designer.promptTierLabel')}>
                  <Select
                    size="small"
                    value={promptTier}
                    onChange={(e) =>
                      setPromptTier(e.target.value as CustomWorldTableDef['promptTier'])
                    }
                  >
                    {PROMPT_TIERS.map((tier) => (
                      <option key={tier} value={tier}>
                        {t(`worldState.systemTables.promptTiers.${tier}`)}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label={t('worldState.systemTables.designer.descriptionLabel')}>
                  <Input
                    size="small"
                    value={description}
                    onChange={(_, d) => setDescription(d.value)}
                  />
                </Field>
              </div>

              {/* Columns Designer */}
              <div className="world-sys-section">
                <div className="world-sys-section-head">
                  <span className="world-sys-section-title">
                    {t('worldState.systemTables.designer.columnsSection')} ({columns.length})
                  </span>
                  <Button
                    size="small"
                    appearance="outline"
                    icon={<FluentIcon name="add" />}
                    onClick={() =>
                      setColumns((prev) => [...prev, emptyColumnDraft(prev.length + 1)])
                    }
                    data-testid="designer-add-column"
                  >
                    {t('worldState.systemTables.designer.addColumn')}
                  </Button>
                </div>

                <div className="world-sys-col-list">
                  {columns.map((col, idx) => {
                    let formulaPreviewNode: React.ReactNode = null;
                    if (col.uiType === 'computed_formula' && col.formula.trim()) {
                      try {
                        const deps = extractFormulaDependencies(col.formula.trim());
                        const val = evaluateSafeFormula(col.formula.trim(), sampleFormulaVars);
                        formulaPreviewNode = (
                          <div
                            className="world-sys-formula-preview is-ok"
                            data-testid={`formula-preview-${idx}`}
                          >
                            {t('worldState.systemTables.designer.formulaPreviewOk', {
                              value: val,
                              deps:
                                deps.length > 0
                                  ? deps.join(', ')
                                  : t('worldState.systemTables.designer.formulaPreviewNoDeps'),
                            })}
                          </div>
                        );
                      } catch (err) {
                        formulaPreviewNode = (
                          <div
                            className="world-sys-formula-preview is-err"
                            data-testid={`formula-preview-${idx}`}
                          >
                            {t('worldState.systemTables.designer.formulaPreviewErr', {
                              reason: err instanceof Error ? err.message : String(err),
                            })}
                          </div>
                        );
                      }
                    }

                    return (
                      <div
                        key={col.id}
                        className="world-sys-col-card"
                        data-testid={`designer-col-${idx}`}
                      >
                        <div className="world-sys-col-main">
                          <Input
                            size="small"
                            value={col.key}
                            aria-label={t('worldState.systemTables.designer.colKey')}
                            placeholder={t('worldState.systemTables.designer.colKey')}
                            onChange={(_, d) => updateColumn(col.id, { key: d.value })}
                          />
                          <Input
                            size="small"
                            value={col.label}
                            aria-label={t('worldState.systemTables.designer.colLabel')}
                            placeholder={t('worldState.systemTables.designer.colLabel')}
                            onChange={(_, d) => updateColumn(col.id, { label: d.value })}
                          />
                          <Select
                            size="small"
                            value={col.uiType}
                            aria-label={t('worldState.systemTables.designer.colType')}
                            onChange={(e) =>
                              updateColumn(col.id, {
                                uiType: e.target.value as DesignerColumnUiType,
                              })
                            }
                            data-testid={`designer-col-type-${idx}`}
                          >
                            {DESIGNER_COLUMN_TYPES.map((ct) => (
                              <option key={ct} value={ct}>
                                {t(`worldState.systemTables.columnTypes.${ct}`)}
                              </option>
                            ))}
                          </Select>
                          <Button
                            size="small"
                            appearance="subtle"
                            icon={<FluentIcon name="delete" />}
                            aria-label={t('worldState.systemTables.designer.removeColumn')}
                            disabled={columns.length <= 1}
                            onClick={() =>
                              setColumns((prev) => prev.filter((item) => item.id !== col.id))
                            }
                          />
                        </div>

                        <div className="world-sys-col-extra">
                          {(col.uiType === 'number' ||
                            col.uiType === 'currency' ||
                            col.uiType === 'bounded_meter') && (
                            <>
                              <Input
                                size="small"
                                value={col.unit}
                                placeholder={t('worldState.systemTables.designer.colUnit')}
                                onChange={(_, d) => updateColumn(col.id, { unit: d.value })}
                              />
                              <Input
                                size="small"
                                type="number"
                                value={col.min}
                                placeholder={t('worldState.systemTables.designer.colMin')}
                                onChange={(_, d) => updateColumn(col.id, { min: d.value })}
                              />
                              <Input
                                size="small"
                                type="number"
                                value={col.max}
                                placeholder={t('worldState.systemTables.designer.colMax')}
                                onChange={(_, d) => updateColumn(col.id, { max: d.value })}
                              />
                            </>
                          )}
                          {col.uiType === 'bounded_meter' && (
                            <Input
                              size="small"
                              value={col.maxColRef}
                              placeholder={t('worldState.systemTables.designer.colMaxRef')}
                              onChange={(_, d) => updateColumn(col.id, { maxColRef: d.value })}
                            />
                          )}
                          {col.uiType === 'currency' && (
                            <Checkbox
                              label={t('worldState.systemTables.designer.colAllowDebt')}
                              checked={col.allowDebt}
                              onChange={(_, d) =>
                                updateColumn(col.id, { allowDebt: Boolean(d.checked) })
                              }
                            />
                          )}
                          {col.uiType === 'enum' && (
                            <Input
                              size="small"
                              className="world-sys-col-wide"
                              value={col.enumValuesText}
                              placeholder={t('worldState.systemTables.designer.colEnumValues')}
                              onChange={(_, d) => updateColumn(col.id, { enumValuesText: d.value })}
                            />
                          )}
                          {col.uiType === 'cooldown_timer' && (
                            <>
                              <Input
                                size="small"
                                value={col.cooldownUnit}
                                placeholder={t('worldState.systemTables.designer.colCooldownUnit')}
                                onChange={(_, d) => updateColumn(col.id, { cooldownUnit: d.value })}
                              />
                              <Checkbox
                                label={t('worldState.systemTables.designer.colCooldownGuard')}
                                checked={col.cooldownGuard}
                                onChange={(_, d) =>
                                  updateColumn(col.id, { cooldownGuard: Boolean(d.checked) })
                                }
                              />
                            </>
                          )}
                          {col.uiType === 'level_progress' && (
                            <>
                              <Input
                                size="small"
                                value={col.expPerLevelFormula}
                                placeholder={t('worldState.systemTables.designer.colLevelFormula')}
                                onChange={(_, d) =>
                                  updateColumn(col.id, { expPerLevelFormula: d.value })
                                }
                              />
                              <Input
                                size="small"
                                type="number"
                                value={col.maxLevel}
                                placeholder={t('worldState.systemTables.designer.colMaxLevel')}
                                onChange={(_, d) => updateColumn(col.id, { maxLevel: d.value })}
                              />
                              <Checkbox
                                label={t('worldState.systemTables.designer.colOverflowCarry')}
                                checked={col.overflowCarry}
                                onChange={(_, d) =>
                                  updateColumn(col.id, { overflowCarry: Boolean(d.checked) })
                                }
                              />
                            </>
                          )}
                          {col.uiType === 'computed_formula' && (
                            <>
                              <Input
                                size="small"
                                className="world-sys-col-wide"
                                value={col.formula}
                                aria-label={t('worldState.systemTables.designer.colFormula')}
                                placeholder={t(
                                  'worldState.systemTables.designer.colFormulaPlaceholder',
                                )}
                                onChange={(_, d) => updateColumn(col.id, { formula: d.value })}
                                data-testid={`designer-col-formula-${idx}`}
                              />
                              <Input
                                size="small"
                                type="number"
                                value={col.precision}
                                placeholder={t('worldState.systemTables.designer.colPrecision')}
                                onChange={(_, d) => updateColumn(col.id, { precision: d.value })}
                              />
                            </>
                          )}
                          {col.uiType !== 'computed_formula' && (
                            <Checkbox
                              label={t('worldState.systemTables.designer.colLocked')}
                              checked={col.locked}
                              onChange={(_, d) =>
                                updateColumn(col.id, { locked: Boolean(d.checked) })
                              }
                            />
                          )}
                        </div>
                        {formulaPreviewNode}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Invariants & Hint */}
              <div className="world-sys-section">
                <div className="world-sys-section-head">
                  <span className="world-sys-section-title">
                    {t('worldState.systemTables.designer.invariantsSection')}
                  </span>
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="add" />}
                    onClick={() =>
                      setAssertions((prev) => [
                        ...prev,
                        { id: nextDraftId('assert'), expr: '', message: '' },
                      ])
                    }
                    data-testid="designer-add-assertion"
                  >
                    {t('worldState.systemTables.designer.addAssertion')}
                  </Button>
                </div>
                <p className="world-sys-hint">
                  {t('worldState.systemTables.designer.invariantHint')}
                </p>
                {assertions.map((item, idx) => (
                  <div key={item.id} className="world-sys-assertion-row">
                    <Input
                      size="small"
                      value={item.expr}
                      placeholder={t('worldState.systemTables.designer.assertionExprPlaceholder')}
                      onChange={(_, d) =>
                        setAssertions((prev) =>
                          prev.map((a) => (a.id === item.id ? { ...a, expr: d.value } : a)),
                        )
                      }
                      data-testid={`designer-assertion-expr-${idx}`}
                    />
                    <Input
                      size="small"
                      value={item.message}
                      placeholder={t('worldState.systemTables.designer.assertionMsgPlaceholder')}
                      onChange={(_, d) =>
                        setAssertions((prev) =>
                          prev.map((a) => (a.id === item.id ? { ...a, message: d.value } : a)),
                        )
                      }
                    />
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="delete" />}
                      aria-label={t('common.delete')}
                      onClick={() => setAssertions((prev) => prev.filter((a) => a.id !== item.id))}
                    />
                  </div>
                ))}
              </div>

              {/* Wave 8B: Optional Atlas Spatial Binding */}
              <div
                className="world-sys-section world-sys-spatial-section"
                data-testid="designer-spatial-binding-section"
              >
                <span className="world-sys-section-title">
                  {t('worldState.systemTables.designer.spatialSection')}
                </span>
                <Checkbox
                  label={t('worldState.systemTables.designer.spatialEnableToggle')}
                  checked={spatialEnabled}
                  onChange={(_, d) => setSpatialEnabled(Boolean(d.checked))}
                  data-testid="designer-spatial-enabled"
                />
                <p className="world-sys-hint">
                  {t('worldState.systemTables.designer.spatialHint')}
                </p>
                {spatialEnabled && (
                  <div className="world-sys-spatial-fields">
                    <div className="world-sys-form-grid">
                      <Field label={t('worldState.systemTables.designer.spatialLocationColLabel')}>
                        <Select
                          size="small"
                          value={spatialLocationCol}
                          onChange={(e) => setSpatialLocationCol(e.target.value)}
                          data-testid="designer-spatial-location-col"
                        >
                          <option value="">
                            {t('worldState.systemTables.designer.spatialLocationUseRowKey')}
                          </option>
                          {validColumnOptions.map((c) => (
                            <option key={c.key} value={c.key}>
                              {c.label} ({c.key})
                            </option>
                          ))}
                        </Select>
                      </Field>
                      <Field
                        label={t('worldState.systemTables.designer.spatialPrimaryMetricLabel')}
                      >
                        <Select
                          size="small"
                          value={spatialPrimaryMetric}
                          onChange={(e) => setSpatialPrimaryMetric(e.target.value)}
                          data-testid="designer-spatial-primary-metric"
                        >
                          <option value="">
                            {t('worldState.systemTables.designer.spatialPrimaryMetricAuto')}
                          </option>
                          {validColumnOptions.map((c) => (
                            <option key={c.key} value={c.key}>
                              {c.label} ({c.key})
                            </option>
                          ))}
                        </Select>
                      </Field>
                    </div>
                    {validColumnOptions.length > 0 && (
                      <div className="world-sys-spatial-overlays">
                        <span className="world-sys-spatial-overlays-label">
                          {t('worldState.systemTables.designer.spatialOverlayColsLabel')}
                        </span>
                        <div className="world-sys-spatial-overlay-list">
                          {validColumnOptions.map((c) => {
                            const checked = spatialOverlayCols.includes(c.key);
                            const disabled = !checked && spatialOverlayCols.length >= 8;
                            return (
                              <Checkbox
                                key={c.key}
                                label={c.label}
                                checked={checked}
                                disabled={disabled}
                                onChange={(_, d) => {
                                  setSpatialOverlayCols((prev) => {
                                    if (d.checked) {
                                      if (prev.includes(c.key) || prev.length >= 8) return prev;
                                      return [...prev, c.key];
                                    }
                                    return prev.filter((item) => item !== c.key);
                                  });
                                }}
                                data-testid={`designer-spatial-overlay-${c.key}`}
                              />
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Optional HUD Templates */}
              <div className="world-sys-section">
                <span className="world-sys-section-title">
                  {t('worldState.systemTables.designer.hudTemplateSection')}
                </span>
                <div className="world-sys-form-grid">
                  <Field label={t('worldState.systemTables.designer.fullTemplateLabel')}>
                    <Textarea
                      size="small"
                      rows={2}
                      value={fullTemplate}
                      placeholder="【{{tableName}}】&#10;{{rows}}"
                      onChange={(_, d) => setFullTemplate(d.value)}
                    />
                  </Field>
                  <Field label={t('worldState.systemTables.designer.compactTemplateLabel')}>
                    <Textarea
                      size="small"
                      rows={2}
                      value={compactTemplate}
                      placeholder="【{{tableName}}】{{delta}}"
                      onChange={(_, d) => setCompactTemplate(d.value)}
                    />
                  </Field>
                </div>
              </div>
            </div>
          </DialogContent>
          <DialogActions>
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="save" />}
              onClick={() => {
                void handleSaveCrossBookPreset();
              }}
              disabled={saving || savingCrossBook}
              data-testid="designer-save-cross-book-preset-btn"
            >
              {t('worldState.systemTables.designer.saveCrossBookPresetBtn')}
            </Button>
            <Button onClick={onClose} disabled={saving}>
              {t('common.cancel')}
            </Button>
            <Button
              appearance="primary"
              onClick={() => {
                void handleSave();
              }}
              disabled={saving}
              data-testid="designer-save-btn"
            >
              {t('worldState.systemTables.designer.saveSchema')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

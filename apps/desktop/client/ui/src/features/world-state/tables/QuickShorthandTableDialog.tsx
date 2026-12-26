import { useMemo, useState } from 'react';
import type { CustomTableMode, CustomWorldTableDef } from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  FluentIcon,
  Input,
  Textarea,
} from '../../../shared/components/fluent';
import { FieldError, InlineNotice } from '../../../shared/components/feedback';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { useDialogMotion } from '../../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../../shared/store/modalStackStore';
import type { Translate } from '../worldLabels';
import {
  parseShorthandPreview,
  plainShorthandTypeLabel,
  summarizeColumnExtra,
} from './shorthandPreview';

const PRIMITIVE_CHIPS = [
  { key: 'num', labelKey: 'worldSandbox.tables.chipNum', snippet: 'hp:num(0..100)[pt] hp' },
  { key: 'str', labelKey: 'worldSandbox.tables.chipStr', snippet: 'title:str title' },
  { key: 'bool', labelKey: 'worldSandbox.tables.chipBool', snippet: 'alive:bool alive' },
  { key: 'enum', labelKey: 'worldSandbox.tables.chipEnum', snippet: 'tier:enum(A|B|C) tier' },
  { key: 'list', labelKey: 'worldSandbox.tables.chipList', snippet: 'tags:list tags' },
  {
    key: 'prog',
    labelKey: 'worldSandbox.tables.chipProg',
    snippet: 'exp:prog(lv->level;100,300,800) exp',
  },
] as const;

const PRESET_EXAMPLES = [
  {
    key: 'cultivation',
    labelKey: 'worldSandbox.tables.shorthandPresetCultivation',
    tableId: 'hero_vitals',
    nameKey: 'worldSandbox.tables.shorthandPresetCultivation',
    mode: 'singleton_kv' as CustomTableMode,
    shorthandKey: 'worldSandbox.tables.presetCultivationSpec',
  },
  {
    key: 'faction',
    labelKey: 'worldSandbox.tables.shorthandPresetFaction',
    tableId: 'faction_resources',
    nameKey: 'worldSandbox.tables.shorthandPresetFaction',
    mode: 'multi_row' as CustomTableMode,
    shorthandKey: 'worldSandbox.tables.presetFactionSpec',
  },
  {
    key: 'clues',
    labelKey: 'worldSandbox.tables.shorthandPresetClues',
    tableId: 'clue_progress',
    nameKey: 'worldSandbox.tables.shorthandPresetClues',
    mode: 'multi_row' as CustomTableMode,
    shorthandKey: 'worldSandbox.tables.presetCluesSpec',
  },
] as const;

export interface QuickShorthandTableDialogProps {
  open: boolean;
  onClose: () => void;
  busy: boolean;
  isSandboxShowcase: boolean;
  onCreate: (schema: CustomWorldTableDef) => Promise<void>;
  t: Translate;
}

export function QuickShorthandTableDialog({
  open,
  onClose,
  busy,
  isSandboxShowcase,
  onCreate,
  t,
}: QuickShorthandTableDialogProps) {
  useModalStackRegistration('world-quick-shorthand-table', open, 'dialog', onClose);
  const dialogMotion = useDialogMotion();
  const [tableName, setTableName] = useState('');
  const [tableId, setTableId] = useState('');
  const [mode, setMode] = useState<CustomTableMode>('multi_row');
  const [shorthand, setShorthand] = useState<string>(() => t(PRESET_EXAMPLES[0].shorthandKey));
  const [submitError, setSubmitError] = useState<string | null>(null);

  const parsed = useMemo(() => parseShorthandPreview(shorthand), [shorthand]);

  const formatParseError = (err: { colIndex: number; code: string; key?: string; raw?: string }) =>
    t(`worldSandbox.tables.shorthandErr.${err.code}`, {
      col: err.colIndex,
      key: err.key ?? '',
      raw: err.raw ?? '',
    });

  const appendSnippet = (snippet: string) => {
    setShorthand((prev) => (prev.trim() ? `${prev.trim()} | ${snippet}` : snippet));
    setSubmitError(null);
  };

  const applyPreset = (preset: (typeof PRESET_EXAMPLES)[number]) => {
    setTableName(t(preset.nameKey));
    setTableId(preset.tableId);
    setMode(preset.mode);
    setShorthand(t(preset.shorthandKey));
    setSubmitError(null);
  };

  const handleSubmit = async () => {
    if (isSandboxShowcase) return;
    const cleanName = tableName.trim();
    const cleanId = tableId.trim().replace(/[^A-Za-z0-9_]/g, '_') || `tbl_${Date.now()}`;
    if (!cleanName) {
      setSubmitError(t('worldState.systemTables.designer.validationMissingName'));
      return;
    }
    if (!parsed.ok) {
      setSubmitError(
        parsed.errors[0]
          ? formatParseError(parsed.errors[0])
          : t('worldSandbox.tables.shorthandErr.unknown_spec', { col: 0, key: '', raw: '' }),
      );
      return;
    }
    const def: CustomWorldTableDef = {
      tableId: cleanId,
      schemaVersion: 1,
      name: cleanName,
      category: mode === 'singleton_kv' ? 'attribute_sheet' : 'rule_tracker',
      mode,
      primaryKeyColumn: parsed.columns[0]?.key ?? 'id',
      promptTier: 'scene_brief',
      columns: parsed.columns,
      invariants: [],
    };
    setSubmitError(null);
    try {
      await onCreate(def);
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog open={open} onOpenChange={(_, data) => !data.open && onClose()} {...dialogMotion}>
      <DialogSurface
        className="closure-global-dialog ws-shorthand-dialog"
        style={{ maxWidth: 'min(760px, 94vw)', width: '100%' }}
        data-testid="quick-shorthand-table-dialog"
      >
        <DialogBody>
          <DialogTitle>{t('worldSandbox.tables.shorthandDialogTitle')}</DialogTitle>
          <DialogContent className="ws-shorthand-content">
            <div className="ws-card__muted">{t('worldSandbox.tables.shorthandDialogDesc')}</div>
            {isSandboxShowcase && (
              <InlineNotice intent="info">
                {t('worldSandbox.tables.shorthandReadonlyHint')}
              </InlineNotice>
            )}

            <div className="ws-shorthand-meta-row">
              <Field
                label={t('worldSandbox.tables.shorthandTableName')}
                className="ws-shorthand-meta-field"
              >
                <Input
                  size="small"
                  className="ws-shorthand-meta-input"
                  input={{ size: 1 }}
                  value={tableName}
                  onChange={(e) => setTableName(e.target.value)}
                  placeholder={t('worldSandbox.tables.shorthandTableNamePlaceholder')}
                  data-shorthand-name="true"
                />
              </Field>
              <Field
                label={t('worldSandbox.tables.shorthandTableId')}
                className="ws-shorthand-meta-field"
              >
                <Input
                  size="small"
                  className="ws-shorthand-meta-input"
                  input={{ size: 1 }}
                  value={tableId}
                  onChange={(e) => setTableId(e.target.value)}
                  placeholder={t('worldSandbox.tables.shorthandTableIdPlaceholder')}
                  data-shorthand-id="true"
                />
              </Field>
              <Field
                label={t('worldSandbox.tables.shorthandModeLabel')}
                className="ws-shorthand-mode-field"
              >
                <SegmentedControl
                  size="sm"
                  variant="compact"
                  className="ws-shorthand-mode-seg"
                  value={mode}
                  onChange={(v) => setMode(v as CustomTableMode)}
                  options={[
                    { value: 'singleton_kv', label: t('worldSandbox.tables.shorthandModeCard') },
                    { value: 'multi_row', label: t('worldSandbox.tables.shorthandModeTable') },
                  ]}
                />
              </Field>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3xs)' }}>
              <span className="ws-context-label">
                {t('worldSandbox.tables.shorthandChipsLabel')}
              </span>
              <div className="ws-shorthand-chips">
                {PRIMITIVE_CHIPS.map((chip) => (
                  <Button
                    key={chip.key}
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="add" />}
                    data-shorthand-chip={chip.key}
                    onClick={() => appendSnippet(chip.snippet)}
                  >
                    {t(chip.labelKey)}
                  </Button>
                ))}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3xs)' }}>
              <span className="ws-context-label">
                {t('worldSandbox.tables.shorthandPresetsLabel')}
              </span>
              <div className="ws-shorthand-chips">
                {PRESET_EXAMPLES.map((preset) => (
                  <Button
                    key={preset.key}
                    size="small"
                    appearance="subtle"
                    icon={<FluentIcon name="sparkle" />}
                    onClick={() => applyPreset(preset)}
                  >
                    {t(preset.labelKey)}
                  </Button>
                ))}
              </div>
            </div>

            <Field label={t('worldSandbox.tables.shorthandInputLabel')}>
              <Textarea
                rows={2}
                className="ws-shorthand-textarea"
                value={shorthand}
                onChange={(e) => {
                  setShorthand(e.target.value);
                  setSubmitError(null);
                }}
                data-shorthand-input="true"
              />
            </Field>

            {!parsed.ok && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
                {parsed.errors.map((err) => {
                  const text = formatParseError(err);
                  return (
                    <FieldError key={`${err.colIndex}:${err.code}:${err.key ?? ''}`}>
                      {text}
                    </FieldError>
                  );
                })}
              </div>
            )}
            {submitError && <FieldError>{submitError}</FieldError>}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-3xs)' }}>
              <span className="ws-context-label">
                {parsed.ok
                  ? t('worldSandbox.tables.shorthandPreviewTitle', {
                      count: parsed.columns.length,
                    })
                  : t('worldSandbox.tables.shorthandPreviewEmpty')}
              </span>
              {parsed.ok && (
                <div
                  style={{
                    overflowX: 'auto',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: 'var(--radius-sm)',
                  }}
                >
                  <table className="ws-shorthand-preview" data-shorthand-preview-table="true">
                    <thead>
                      <tr>
                        <th>{t('worldSandbox.tables.shorthandPreviewColKey')}</th>
                        <th>{t('worldSandbox.tables.shorthandPreviewColLabel')}</th>
                        <th>{t('worldSandbox.tables.shorthandPreviewColType')}</th>
                        <th>{t('worldSandbox.tables.shorthandPreviewColExtra')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.columns.map((col) => (
                        <tr key={col.key}>
                          <td>
                            <code>{col.key}</code>
                          </td>
                          <td>{col.label}</td>
                          <td>
                            <Badge
                              shape="rounded"
                              appearance="tint"
                              color="informative"
                              size="small"
                            >
                              {plainShorthandTypeLabel(col, t)}
                            </Badge>
                          </td>
                          <td>{summarizeColumnExtra(col)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              {t('worldState.back')}
            </Button>
            <Button
              appearance="primary"
              disabled={busy || isSandboxShowcase || !parsed.ok}
              data-shorthand-submit="true"
              onClick={() => void handleSubmit()}
            >
              {t('worldSandbox.tables.shorthandSubmit')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

import { useCallback, useId, useMemo, useState } from 'react';
import type {
  EnhancedPolicyTrack,
  ModelConfig,
  TavernAssetSummary,
  TavernModelPresetRule,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Combobox,
  Field,
  FluentIcon,
  Option,
  Select,
  Switch,
} from '../../shared/components/fluent';
import { FieldError, InlineNotice } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import { SegmentedControl, type SegmentedOption } from '../../shared/components/SegmentedControl';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import type { TavernBindingScope } from './TavernBindingScopeBar';

type MatchScope = 'key_model' | 'model' | 'key';
const DISABLE_PRESET = '__disable_preset__';

export interface TavernModelOverrideRulesCardProps {
  scope: TavernBindingScope;
  track: EnhancedPolicyTrack;
  rules: readonly TavernModelPresetRule[];
  globalRules?: readonly TavernModelPresetRule[];
  presets: readonly TavernAssetSummary[];
  modelConfig?: ModelConfig | null;
  disabled: boolean;
  onSaveRules: (nextRules: TavernModelPresetRule[]) => Promise<boolean>;
}

const getMatchScope = (r: TavernModelPresetRule): MatchScope =>
  r.keyId && r.modelId ? 'key_model' : r.modelId ? 'model' : 'key';
const ruleSig = (k?: string | null, m?: string | null) =>
  `${k?.trim() || '*'}::${m?.trim() || '*'}`;
const nextId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `mr-${crypto.randomUUID().slice(0, 8)}`
    : `mr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

export function TavernModelOverrideRulesCard({
  scope,
  track,
  rules,
  globalRules = [],
  presets,
  modelConfig,
  disabled,
  onSaveRules,
}: TavernModelOverrideRulesCardProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const channelId = useId();
  const modelIdAttr = useId();
  const presetIdAttr = useId();

  const [expanded, setExpanded] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [matchScope, setMatchScope] = useState<MatchScope>('key_model');
  const [draftKeyId, setDraftKeyId] = useState('');
  const [draftModelId, setDraftModelId] = useState('');
  const [draftPreset, setDraftPreset] = useState(DISABLE_PRESET);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const keys = modelConfig?.keys ?? [];
  const keyNames = useMemo(() => new Map(keys.map((k) => [k.id, k.name || k.id])), [keys]);
  const presetNames = useMemo(() => new Map(presets.map((p) => [p.id, p.name])), [presets]);
  const modelSuggestions = useMemo(() => {
    const src =
      matchScope === 'key_model' && draftKeyId ? keys.filter((k) => k.id === draftKeyId) : keys;
    return [...new Set(src.flatMap((k) => k.models.map((m) => m.id).filter(Boolean)))];
  }, [draftKeyId, keys, matchScope]);

  const scopeOptions = useMemo<readonly SegmentedOption<MatchScope>[]>(
    () => [
      { value: 'key_model', label: t('tavernCompat.modelOverrides.scopeKeyModel') },
      { value: 'model', label: t('tavernCompat.modelOverrides.scopeModelOnly') },
      { value: 'key', label: t('tavernCompat.modelOverrides.scopeKeyOnly') },
    ],
    [t],
  );
  const scopeLabel = (m: MatchScope) =>
    t(
      m === 'key_model'
        ? 'tavernCompat.modelOverrides.scopeKeyModel'
        : m === 'model'
          ? 'tavernCompat.modelOverrides.scopeModelOnly'
          : 'tavernCompat.modelOverrides.scopeKeyOnly',
    );

  const closeEditor = useCallback(() => {
    setEditorOpen(false);
    setEditingId(null);
    setError(null);
  }, []);

  const openCreate = useCallback(() => {
    setExpanded(true);
    setEditingId(null);
    setMatchScope('key_model');
    setDraftKeyId(keys[0]?.id ?? '');
    setDraftModelId('');
    setDraftPreset(presets[0]?.id ?? DISABLE_PRESET);
    setError(null);
    setEditorOpen(true);
  }, [keys, presets]);

  const openEdit = useCallback((rule: TavernModelPresetRule) => {
    setExpanded(true);
    setEditingId(rule.id);
    setMatchScope(getMatchScope(rule));
    setDraftKeyId(rule.keyId ?? '');
    setDraftModelId(rule.modelId ?? '');
    setDraftPreset(rule.presetId ?? DISABLE_PRESET);
    setError(null);
    setEditorOpen(true);
  }, []);

  const persist = useCallback(
    async (nextRules: TavernModelPresetRule[], closeOnOk = false) => {
      setSaving(true);
      try {
        const ok = await onSaveRules(nextRules);
        if (ok && closeOnOk) closeEditor();
        return ok;
      } finally {
        setSaving(false);
      }
    },
    [closeEditor, onSaveRules],
  );

  const handleSave = useCallback(async () => {
    const keyId = matchScope === 'model' ? undefined : draftKeyId.trim() || undefined;
    const modelId = matchScope === 'key' ? undefined : draftModelId.trim() || undefined;
    if ((matchScope !== 'model' && !keyId) || (matchScope !== 'key' && !modelId)) {
      setError(t('tavernCompat.modelOverrides.targetRequiredError'));
      return;
    }
    const sig = ruleSig(keyId, modelId);
    if (rules.some((r) => r.id !== editingId && ruleSig(r.keyId, r.modelId) === sig)) {
      setError(t('tavernCompat.modelOverrides.duplicateError'));
      return;
    }
    const existing = editingId ? rules.find((r) => r.id === editingId) : undefined;
    const rule: TavernModelPresetRule = {
      id: existing?.id ?? nextId(),
      ...(keyId ? { keyId } : {}),
      ...(modelId ? { modelId } : {}),
      presetId: draftPreset === DISABLE_PRESET ? null : draftPreset,
      enabled: existing ? existing.enabled !== false : true,
      ...(existing?.note !== undefined ? { note: existing.note } : {}),
    };
    const next = existing ? rules.map((r) => (r.id === existing.id ? rule : r)) : [...rules, rule];
    await persist(next, true);
  }, [draftKeyId, draftModelId, draftPreset, editingId, matchScope, persist, rules, t]);

  const renderRow = (rule: TavernModelPresetRule, inherited: boolean) => {
    const match = getMatchScope(rule);
    const ch = rule.keyId
      ? (keyNames.get(rule.keyId) ?? rule.keyId)
      : t('tavernCompat.modelOverrides.channelAny');
    const mod = rule.modelId || t('tavernCompat.modelOverrides.modelAny');
    const target = match === 'model' ? mod : match === 'key' ? ch : `${ch} / ${mod}`;
    const presetName = rule.presetId ? (presetNames.get(rule.presetId) ?? rule.presetId) : null;
    return (
      <div
        key={`${inherited ? 'g' : 'p'}-${rule.id}`}
        className={`tavern-override-row${inherited ? ' tavern-override-row--inherited' : ''}`}
        data-testid={`tavern-model-override-${inherited ? 'global-' : ''}row-${rule.id}`}
      >
        <div className="tavern-override-row__meta">
          <Badge appearance="tint" color={inherited ? 'subtle' : 'brand'} size="small">
            {scopeLabel(match)}
          </Badge>
          <span className="tavern-override-row__target closure-truncate">{target}</span>
          {presetName ? (
            <span className="tavern-override-row__preset closure-truncate">{presetName}</span>
          ) : (
            <Badge appearance="tint" color="subtle" size="small">
              {t('tavernCompat.modelOverrides.presetDisable')}
            </Badge>
          )}
        </div>
        <div className="tavern-override-row__actions">
          {inherited ? (
            <Badge
              appearance="tint"
              color="informative"
              size="small"
              className="tavern-badge-neutral"
            >
              {t('tavernCompat.modelOverrides.inheritedFromGlobal')}
            </Badge>
          ) : (
            <>
              <Switch
                checked={rule.enabled !== false}
                disabled={disabled || saving}
                aria-label={target}
                data-testid={`tavern-model-override-switch-${rule.id}`}
                onChange={(_, d) =>
                  void persist(
                    rules.map((r) => (r.id === rule.id ? { ...r, enabled: d.checked } : r)),
                  )
                }
              />
              <Button
                type="button"
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="edit" />}
                disabled={disabled || saving}
                aria-label={t('tavernCompat.presets.actionEdit')}
                data-testid={`tavern-model-override-edit-${rule.id}`}
                onClick={() => openEdit(rule)}
              />
              <Button
                type="button"
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="delete" />}
                disabled={disabled || saving}
                aria-label={t('tavernCompat.presets.actionDelete')}
                data-testid={`tavern-model-override-delete-${rule.id}`}
                onClick={() =>
                  void persist(
                    rules.filter((r) => r.id !== rule.id),
                    editingId === rule.id,
                  )
                }
              />
            </>
          )}
        </div>
      </div>
    );
  };

  return (
    <SettingsExpander
      expanded={expanded}
      onExpandedChange={setExpanded}
      icon={<FluentIcon name="settings" />}
      header={
        <span className="closure-row--tight">
          <span>{t('tavernCompat.modelOverrides.title')}</span>
          {rules.length > 0 ? (
            <Badge
              appearance="tint"
              color="brand"
              size="small"
              data-testid="tavern-model-override-count"
            >
              {rules.length}
            </Badge>
          ) : null}
        </span>
      }
      description={t('tavernCompat.modelOverrides.desc')}
      data-testid="tavern-model-override-rules-card"
      data-track={track}
      action={
        <Button
          type="button"
          appearance="secondary"
          size="small"
          icon={<FluentIcon name="add" />}
          disabled={disabled || saving}
          data-testid="tavern-model-override-add-btn"
          onClick={openCreate}
        >
          {t('tavernCompat.modelOverrides.addRule')}
        </Button>
      }
    >
      <div className="closure-stack--sm">
        <SpringCollapse open={editorOpen}>
          <div className="tavern-override-form" data-testid="tavern-model-override-form">
            <Field label={t('tavernCompat.modelOverrides.matchScopeLabel')}>
              <SegmentedControl
                variant="compact"
                size="sm"
                aria-label={t('tavernCompat.modelOverrides.matchScopeLabel')}
                options={scopeOptions}
                value={matchScope}
                onChange={(val) => {
                  setMatchScope(val);
                  setError(null);
                }}
              />
            </Field>
            <div className="tavern-override-form__grid">
              {matchScope !== 'model' ? (
                <Field label={t('tavernCompat.modelOverrides.channelLabel')}>
                  <Select
                    id={channelId}
                    size="small"
                    value={draftKeyId}
                    data-testid="tavern-model-override-channel-select"
                    onChange={(_, d) => {
                      setDraftKeyId(d.value);
                      setError(null);
                    }}
                  >
                    <option value="">{t('tavernCompat.modelOverrides.channelAny')}</option>
                    {keys.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name || k.id}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              {matchScope !== 'key' ? (
                <Field label={t('tavernCompat.modelOverrides.modelLabel')}>
                  <Combobox
                    id={modelIdAttr}
                    freeform
                    size="small"
                    value={draftModelId}
                    selectedOptions={draftModelId ? [draftModelId] : []}
                    placeholder={t('tavernCompat.modelOverrides.modelAny')}
                    data-testid="tavern-model-override-model-input"
                    onOptionSelect={(_, d) => {
                      setDraftModelId(d.optionValue ?? d.optionText ?? '');
                      setError(null);
                    }}
                    onInput={(ev) => {
                      setDraftModelId((ev.target as HTMLInputElement).value);
                      setError(null);
                    }}
                  >
                    {modelSuggestions.map((m) => (
                      <Option key={m} value={m}>
                        {m}
                      </Option>
                    ))}
                  </Combobox>
                </Field>
              ) : null}
              <Field label={t('tavernCompat.modelOverrides.presetLabel')}>
                <Select
                  id={presetIdAttr}
                  size="small"
                  value={draftPreset}
                  data-testid="tavern-model-override-preset-select"
                  onChange={(_, d) => setDraftPreset(d.value)}
                >
                  <option value={DISABLE_PRESET}>
                    {t('tavernCompat.modelOverrides.presetDisable')}
                  </option>
                  {presets.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <FieldError>{error}</FieldError>
            <div className="closure-row--tight tavern-override-form__actions">
              <Button
                type="button"
                appearance="primary"
                size="small"
                disabled={disabled || saving}
                data-testid="tavern-model-override-save-btn"
                onClick={() => void handleSave()}
              >
                {t('tavernCompat.modelOverrides.saveRule')}
              </Button>
              <Button
                type="button"
                appearance="subtle"
                size="small"
                data-testid="tavern-model-override-cancel-btn"
                onClick={closeEditor}
              >
                {t('tavernCompat.disclaimer.cancel')}
              </Button>
            </div>
          </div>
        </SpringCollapse>

        {rules.length === 0 ? (
          <div className="tavern-override-empty">{t('tavernCompat.modelOverrides.empty')}</div>
        ) : (
          <div className="tavern-override-list">{rules.map((r) => renderRow(r, false))}</div>
        )}

        {scope === 'project' && globalRules.length > 0 ? (
          <div
            className="tavern-override-list tavern-override-list--inherited"
            data-testid="tavern-model-override-global-group"
          >
            {globalRules.map((r) => renderRow(r, true))}
          </div>
        ) : null}

        <p className="tavern-override-footnote">
          {t('tavernCompat.modelOverrides.priorityFootnote')}
        </p>
        <InlineNotice intent="neutral" iconName="shield" compact animated={false}>
          {t('tavernCompat.modelOverrides.backgroundRescueNotice')}
        </InlineNotice>
      </div>
    </SettingsExpander>
  );
}

import { useId, useMemo, useState } from 'react';
import {
  CUSTOM_FIELD_CONTROLS,
  CUSTOM_FIELD_PROMPT_TIERS,
  applyCardSchemaActions,
  customCategoryDefSchema,
  customFieldDefSchema,
  listBuiltinCardPresetPacks,
  resolveGenrePresetBundle,
  type CardSchemaSpec,
  type CustomCategoryDef,
  type CustomFieldControl,
  type CustomFieldDef,
  type CustomFieldPromptTier,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Input,
  Tab,
  TabList,
  ToggleButton,
} from '../../shared/components/fluent';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { ContentTransition, SpringCollapse } from '../../shared/components/motion';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { ASSET_CARD_TYPES, type AssetCardType } from './cardList';
import { tierLabelFor, typeLabelFor, type Translate } from './fieldSpec';
import { FormChipsControl } from './formControls';
import { SettingFluentIcon } from './settingIcons';
import { FieldError, InlineNotice } from '../../shared/components/feedback';

export interface CardSchemaDrawerProps {
  open: boolean;
  onClose: () => void;
  cardSchema: CardSchemaSpec;
  adultUnlocked: boolean;
  genreTags?: readonly string[];
  projectName?: string;
  busy?: boolean;
  errorMessage?: string | null;
  statusMessage?: string | null;
  onApplyPreset: (presetId: string) => Promise<void> | void;
  onSaveSchema: (next: CardSchemaSpec) => Promise<void> | void;
  t: Translate;
}

interface CategoryDraft {
  id: string;
  label: string;
  baseType: AssetCardType;
  defaultTier: '' | 'core' | 'micro';
  description: string;
}

interface FieldDraft {
  key: string;
  label: string;
  groupLabel: string;
  control: CustomFieldControl;
  appliesTo: string[];
  options: string[];
  min: string;
  max: string;
  unit: string;
  targetCardTypes: string[];
  multiRef: boolean;
  promptTier: CustomFieldPromptTier;
  coreIdentityLocked: boolean;
  authorOnlySecret: boolean;
}

function createDefaultCategoryDraft(): CategoryDraft {
  return {
    id: '',
    label: '',
    baseType: 'prop',
    defaultTier: '',
    description: '',
  };
}

function createDefaultFieldDraft(): FieldDraft {
  return {
    key: '',
    label: '',
    groupLabel: '',
    control: 'text',
    appliesTo: ['character'],
    options: [],
    min: '0',
    max: '100',
    unit: '',
    targetCardTypes: [],
    multiRef: false,
    promptTier: 'scene_brief',
    coreIdentityLocked: false,
    authorOnlySecret: false,
  };
}

function fieldDraftFromDef(def: CustomFieldDef): FieldDraft {
  return {
    key: def.key,
    label: def.label,
    groupLabel: def.groupLabel ?? '',
    control: def.control,
    appliesTo: [...def.appliesTo],
    options: def.options ? [...def.options] : [],
    min: def.min !== undefined ? String(def.min) : '0',
    max: def.max !== undefined ? String(def.max) : '100',
    unit: def.unit ?? '',
    targetCardTypes: def.targetCardTypes ? [...def.targetCardTypes] : [],
    multiRef: def.multiRef === true,
    promptTier: def.promptTier,
    coreIdentityLocked: def.lockPolicy === 'core_identity' || def.lockPolicy === 'full_card',
    authorOnlySecret: def.secretScope === 'author_only',
  };
}

export function CardSchemaDrawer({
  open,
  onClose,
  cardSchema,
  adultUnlocked,
  genreTags = [],
  projectName,
  busy = false,
  errorMessage = null,
  statusMessage = null,
  onApplyPreset,
  onSaveSchema,
  t,
}: CardSchemaDrawerProps) {
  const [activeTab, setActiveTab] = useState<'presets' | 'categories' | 'fields'>('presets');
  const [catDraft, setCatDraft] = useState<CategoryDraft>(() => createDefaultCategoryDraft());
  const [fieldDraft, setFieldDraft] = useState<FieldDraft>(() => createDefaultFieldDraft());
  const [editingFieldKey, setEditingFieldKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localStatus, setLocalStatus] = useState<string | null>(null);
  const [savingCrossBook, setSavingCrossBook] = useState(false);
  const [presetSearch, setPresetSearch] = useState('');
  const [previewPackId, setPreviewPackId] = useState<string | null>(null);

  const recommendedPackId = useMemo(() => {
    if (!genreTags || genreTags.length === 0) return undefined;
    const bundle = resolveGenrePresetBundle(genreTags, { allowAdult: adultUnlocked });
    return bundle.isFallback ? undefined : bundle.cardPresetPackId;
  }, [genreTags, adultUnlocked]);

  const visiblePresets = useMemo(() => {
    const base = listBuiltinCardPresetPacks({ allowAdult: adultUnlocked });
    const q = presetSearch.trim().toLowerCase();
    const filtered = q
      ? base.filter(
          (p) =>
            p.name.toLowerCase().includes(q) ||
            p.summary.toLowerCase().includes(q) ||
            p.genreTags.some((tag) => tag.toLowerCase().includes(q)),
        )
      : [...base];
    if (recommendedPackId) {
      filtered.sort((a, b) => {
        if (a.id === recommendedPackId) return -1;
        if (b.id === recommendedPackId) return 1;
        return a.index - b.index;
      });
    }
    return filtered;
  }, [adultUnlocked, presetSearch, recommendedPackId]);

  const visibleCategories = useMemo(
    () => cardSchema.customCategories.filter((c) => adultUnlocked || !c.adultOnly),
    [cardSchema.customCategories, adultUnlocked],
  );
  const visibleFields = useMemo(
    () => cardSchema.customFields.filter((f) => adultUnlocked || !f.adultOnly),
    [cardSchema.customFields, adultUnlocked],
  );

  const previewBaseId = useId();
  const appliedPresetSet = useMemo(
    () => new Set(cardSchema.appliedPresetIds),
    [cardSchema.appliedPresetIds],
  );

  const handleSaveCrossBookPack = async () => {
    if (savingCrossBook) return;
    setLocalError(null);
    setLocalStatus(null);
    setSavingCrossBook(true);
    try {
      const packName = `${projectName?.trim() || 'Book'} · ${t('settingPage.schemaDrawer.presets.crossBookPackSuffix')}`;
      const res = await presetHubApi.savePack({
        kind: 'card_schema',
        name: packName,
        description: t('settingPage.schemaDrawer.presets.crossBookPackDesc'),
        genreTags: [...genreTags],
        ratingScope: adultUnlocked ? 'adult_only' : 'general',
        sourceProjectName: projectName,
        payload: { cardSchema },
      });
      if (res.ok) {
        setLocalStatus(
          t('settingPage.schemaDrawer.presets.crossBookPackSaved', {
            name: res.pack?.name ?? packName,
          }),
        );
      } else {
        setLocalError(
          t('settingPage.schemaDrawer.presets.crossBookPackFailed', {
            reason: res.error ?? '',
          }),
        );
      }
    } finally {
      setSavingCrossBook(false);
    }
  };

  const handleSaveCategory = async () => {
    setLocalError(null);
    const id = catDraft.id.trim();
    const label = catDraft.label.trim();
    if (!id || !label) return;
    const candidate = customCategoryDefSchema.safeParse({
      id,
      label,
      baseType: catDraft.baseType,
      ...(catDraft.defaultTier ? { defaultTier: catDraft.defaultTier } : {}),
      ...(catDraft.description.trim() ? { description: catDraft.description.trim() } : {}),
    });
    if (!candidate.success) {
      setLocalError(candidate.error.issues[0]?.message ?? 'Invalid category');
      return;
    }
    try {
      const next = applyCardSchemaActions(
        cardSchema,
        [{ op: 'upsert_category', category: candidate.data }],
        { allowAdult: adultUnlocked },
      );
      await onSaveSchema(next);
      setCatDraft(createDefaultCategoryDraft());
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveCategory = async (categoryId: string) => {
    setLocalError(null);
    try {
      const next = applyCardSchemaActions(cardSchema, [{ op: 'remove_category', categoryId }], {
        allowAdult: adultUnlocked,
      });
      await onSaveSchema(next);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEditCategory = (cat: CustomCategoryDef) => {
    setCatDraft({
      id: cat.id,
      label: cat.label,
      baseType: cat.baseType,
      defaultTier: cat.defaultTier ?? '',
      description: cat.description ?? '',
    });
  };

  const handleToggleAppliesTo = (target: string) => {
    setFieldDraft((prev) => {
      if (target === 'all') {
        return { ...prev, appliesTo: ['all'] };
      }
      const withoutAll = prev.appliesTo.filter((x) => x !== 'all');
      if (withoutAll.includes(target)) {
        const next = withoutAll.filter((x) => x !== target);
        return { ...prev, appliesTo: next.length > 0 ? next : ['character'] };
      }
      return { ...prev, appliesTo: [...withoutAll, target] };
    });
  };

  const handleToggleTargetCardType = (targetType: string) => {
    setFieldDraft((prev) => {
      if (prev.targetCardTypes.includes(targetType)) {
        return {
          ...prev,
          targetCardTypes: prev.targetCardTypes.filter((x) => x !== targetType),
        };
      }
      return { ...prev, targetCardTypes: [...prev.targetCardTypes, targetType] };
    });
  };

  const handleSaveField = async () => {
    setLocalError(null);
    const key = fieldDraft.key.trim();
    const label = fieldDraft.label.trim();
    if (!key || !label) return;

    const isNumericLike = fieldDraft.control === 'number' || fieldDraft.control === 'gauge';
    const parsedMin =
      isNumericLike && fieldDraft.min.trim() !== '' ? Number(fieldDraft.min.trim()) : undefined;
    const parsedMax =
      isNumericLike && fieldDraft.max.trim() !== '' ? Number(fieldDraft.max.trim()) : undefined;

    const rawDef = {
      key,
      label,
      ...(fieldDraft.groupLabel.trim() ? { groupLabel: fieldDraft.groupLabel.trim() } : {}),
      appliesTo: fieldDraft.appliesTo.length > 0 ? fieldDraft.appliesTo : ['character'],
      control: fieldDraft.control,
      ...(fieldDraft.control === 'select'
        ? {
            options: fieldDraft.options.length > 0 ? fieldDraft.options : ['默认项'],
          }
        : fieldDraft.control === 'chips' && fieldDraft.options.length > 0
          ? { options: fieldDraft.options }
          : {}),
      ...(parsedMin !== undefined && Number.isFinite(parsedMin) ? { min: parsedMin } : {}),
      ...(parsedMax !== undefined && Number.isFinite(parsedMax) ? { max: parsedMax } : {}),
      ...(isNumericLike && fieldDraft.unit.trim() ? { unit: fieldDraft.unit.trim() } : {}),
      ...(fieldDraft.control === 'card_ref' && fieldDraft.targetCardTypes.length > 0
        ? { targetCardTypes: fieldDraft.targetCardTypes }
        : {}),
      ...(fieldDraft.control === 'card_ref' ? { multiRef: fieldDraft.multiRef } : {}),
      promptTier: fieldDraft.promptTier,
      lockPolicy: fieldDraft.coreIdentityLocked ? 'core_identity' : 'unlocked',
      secretScope: fieldDraft.authorOnlySecret ? 'author_only' : 'public',
    };

    const validated = customFieldDefSchema.safeParse(rawDef);
    if (!validated.success) {
      setLocalError(validated.error.issues[0]?.message ?? 'Invalid custom field');
      return;
    }

    try {
      const actions =
        editingFieldKey && editingFieldKey !== validated.data.key
          ? ([
              { op: 'remove_field', key: editingFieldKey },
              { op: 'upsert_field', field: validated.data },
            ] as const)
          : ([{ op: 'upsert_field', field: validated.data }] as const);
      const next = applyCardSchemaActions(cardSchema, actions, { allowAdult: adultUnlocked });
      await onSaveSchema(next);
      setFieldDraft(createDefaultFieldDraft());
      setEditingFieldKey(null);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleExistingFieldLock = async (fld: CustomFieldDef) => {
    setLocalError(null);
    const nextPolicy = fld.lockPolicy === 'core_identity' ? 'unlocked' : 'core_identity';
    try {
      const next = applyCardSchemaActions(
        cardSchema,
        [{ op: 'update_field', key: fld.key, patch: { lockPolicy: nextPolicy } }],
        { allowAdult: adultUnlocked },
      );
      await onSaveSchema(next);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemoveField = async (key: string) => {
    setLocalError(null);
    try {
      const next = applyCardSchemaActions(cardSchema, [{ op: 'remove_field', key }], {
        allowAdult: adultUnlocked,
      });
      await onSaveSchema(next);
      if (editingFieldKey === key) {
        setEditingFieldKey(null);
        setFieldDraft(createDefaultFieldDraft());
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const combinedError = errorMessage || localError;
  const combinedStatus = localStatus || statusMessage;
  const dialogMotion = useDialogMotion(open);
  useModalStackRegistration('card-schema-drawer', open, 'dialog', () => {
    if (!busy) onClose();
  });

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
        className="setting-schema-drawer"
        data-card-schema-drawer
      >
        <DialogBody>
          <DialogTitle
            action={
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                aria-label={t('settingPage.schemaDrawer.close')}
                data-schema-drawer-close
                onClick={onClose}
              />
            }
          >
            {t('settingPage.schemaDrawer.title')}
          </DialogTitle>

          <DialogContent className="setting-schema-drawer-content">
            <p className="setting-schema-drawer-subtitle">
              {t('settingPage.schemaDrawer.subtitle')}
            </p>

            {combinedError && (
              <FieldError
                className="setting-schema-banner is-error"
                role="alert"
                data-schema-drawer-error
              >
                <FluentIcon name="warning" />
                <span>{t('settingPage.schemaDrawer.errorPrefix', { message: combinedError })}</span>
              </FieldError>
            )}

            {combinedStatus && !combinedError && (
              <InlineNotice
                intent="neutral"
                compact
                animated={false}
                className="setting-schema-banner is-status"
                role="status"
                data-schema-drawer-status
              >
                <FluentIcon name="check" />
                <span>{combinedStatus}</span>
              </InlineNotice>
            )}

            <TabList
              size="small"
              className="setting-schema-tabs"
              selectedValue={activeTab}
              onTabSelect={(_, data) => {
                setActiveTab(data.value as 'presets' | 'categories' | 'fields');
              }}
            >
              <Tab value="presets" data-schema-tab="presets">
                {t('settingPage.schemaDrawer.tabs.presets', { count: visiblePresets.length })}
              </Tab>
              <Tab value="categories" data-schema-tab="categories">
                {t('settingPage.schemaDrawer.tabs.categories', {
                  count: visibleCategories.length,
                })}
              </Tab>
              <Tab value="fields" data-schema-tab="fields">
                {t('settingPage.schemaDrawer.tabs.fields', { count: visibleFields.length })}
              </Tab>
            </TabList>

            <ContentTransition transitionKey={activeTab}>
              {/* ── Tab 1: 题材预设包（Pack 12 adultOnly 未解锁时严格隐藏锁定） ── */}
              {activeTab === 'presets' && (
                <div className="setting-schema-panel" data-schema-panel="presets">
                  {!adultUnlocked && (
                    <div className="setting-schema-adult-notice" data-schema-adult-locked-notice>
                      <SettingFluentIcon
                        name="lock"
                        filled
                        className="card-form-lock-inline-icon"
                      />
                      <span>{t('settingPage.schemaDrawer.presets.adultLockedNotice')}</span>
                    </div>
                  )}

                  <div className="setting-schema-search-row">
                    <Input
                      size="small"
                      className="setting-schema-search-input"
                      aria-label={t('settingPage.schemaDrawer.presets.searchPlaceholder')}
                      placeholder={t('settingPage.schemaDrawer.presets.searchPlaceholder')}
                      value={presetSearch}
                      data-testid="card-schema-preset-search"
                      onChange={(_, data) => setPresetSearch(data.value)}
                    />
                  </div>

                  <div className="setting-schema-preset-grid">
                    {visiblePresets.map((pack) => {
                      const applied = appliedPresetSet.has(pack.id);
                      const isRecommended = recommendedPackId === pack.id;
                      const isPreviewOpen = previewPackId === pack.id;
                      return (
                        <div
                          key={pack.id}
                          className={`setting-schema-preset-card${applied ? ' is-applied' : ''}${isRecommended ? ' is-recommended' : ''}`}
                          data-card-preset-item={pack.id}
                          data-preset-applied={applied ? 'true' : 'false'}
                          data-preset-adult-only={pack.adultOnly ? 'true' : 'false'}
                          data-preset-recommended={isRecommended ? 'true' : undefined}
                        >
                          <div className="setting-schema-preset-head">
                            <span className="setting-schema-preset-title">
                              #{pack.index} {pack.name}
                            </span>
                            <div className="setting-schema-preset-badges">
                              {isRecommended && (
                                <Badge size="small" appearance="tint" color="brand">
                                  {t('settingPage.schemaDrawer.presets.recommendedBadge')}
                                </Badge>
                              )}
                              {pack.adultOnly && (
                                <span
                                  className="setting-schema-badge is-adult"
                                  data-preset-adult-badge={pack.id}
                                >
                                  {t('settingPage.schemaDrawer.presets.adultBadge')}
                                </span>
                              )}
                              {applied && (
                                <span className="setting-schema-badge is-applied">
                                  <FluentIcon name="check" width={11} height={11} />{' '}
                                  {t('settingPage.schemaDrawer.presets.appliedBadge')}
                                </span>
                              )}
                            </div>
                          </div>
                          <p className="setting-schema-preset-summary">{pack.summary}</p>
                          <div className="setting-schema-preset-tags">
                            {pack.genreTags.map((tag) => (
                              <span key={tag} className="setting-schema-tag">
                                {tag}
                              </span>
                            ))}
                          </div>
                          <SpringCollapse
                            open={isPreviewOpen}
                            id={`${previewBaseId}-preset-preview-${pack.id}`}
                            className="setting-schema-preset-preview-motion"
                          >
                            <div
                              className="setting-schema-preset-preview"
                              data-preset-field-preview={pack.id}
                            >
                              {pack.customCategories.length > 0 && (
                                <div className="setting-schema-meta-text">
                                  {pack.customCategories.map((c) => c.label).join(' · ')}
                                </div>
                              )}
                              <div className="setting-schema-meta-text">
                                {pack.customFields
                                  .map((f) => `${f.label} (${f.control})`)
                                  .join(' · ')}
                              </div>
                            </div>
                          </SpringCollapse>
                          <div className="setting-schema-preset-foot">
                            <span className="setting-schema-meta-text">
                              {t('settingPage.schemaDrawer.presets.includesSummary', {
                                categories: pack.customCategories.length,
                                fields: pack.customFields.length,
                              })}
                            </span>
                            <div className="setting-schema-item-actions">
                              <Button
                                size="small"
                                appearance="subtle"
                                icon={
                                  <FluentIcon
                                    name="chevronDown"
                                    className={`setting-schema-preview-chevron${isPreviewOpen ? ' is-open' : ''}`}
                                  />
                                }
                                iconPosition="after"
                                aria-expanded={isPreviewOpen}
                                aria-controls={
                                  isPreviewOpen
                                    ? `${previewBaseId}-preset-preview-${pack.id}`
                                    : undefined
                                }
                                data-preview-card-preset={pack.id}
                                onClick={() =>
                                  setPreviewPackId((prev) => (prev === pack.id ? null : pack.id))
                                }
                              >
                                {isPreviewOpen
                                  ? t('settingPage.schemaDrawer.presets.hideFieldsBtn')
                                  : t('settingPage.schemaDrawer.presets.previewFieldsBtn')}
                              </Button>
                              <Button
                                size="small"
                                appearance={applied ? 'secondary' : 'primary'}
                                disabled={busy}
                                data-apply-card-preset={pack.id}
                                onClick={() => {
                                  void onApplyPreset(pack.id);
                                }}
                              >
                                {applied
                                  ? t('settingPage.schemaDrawer.presets.reapplyBtn')
                                  : t('settingPage.schemaDrawer.presets.applyBtn')}
                              </Button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* ── Tab 2: 自定义卡片子分类（Fluent v9 控件全量迁移） ── */}
              {activeTab === 'categories' && (
                <div className="setting-schema-panel" data-schema-panel="categories">
                  <div className="setting-schema-editor-box" data-schema-category-editor>
                    <span className="setting-schema-section-title">
                      {t('settingPage.schemaDrawer.categories.addTitle')}
                    </span>

                    <div className="setting-schema-form-row">
                      <label className="setting-schema-label">
                        <span>{t('settingPage.schemaDrawer.categories.idLabel')}</span>
                        <Input
                          size="small"
                          className="card-form-subcard-input"
                          aria-label={t('settingPage.schemaDrawer.categories.idLabel')}
                          placeholder={t('settingPage.schemaDrawer.categories.idPlaceholder')}
                          value={catDraft.id}
                          disabled={busy}
                          input={{ 'data-schema-cat-id': '' } as Record<string, string>}
                          onChange={(_, data) =>
                            setCatDraft((prev) => ({ ...prev, id: data.value }))
                          }
                        />
                      </label>

                      <label className="setting-schema-label">
                        <span>{t('settingPage.schemaDrawer.categories.nameLabel')}</span>
                        <Input
                          size="small"
                          className="card-form-subcard-input"
                          aria-label={t('settingPage.schemaDrawer.categories.nameLabel')}
                          placeholder={t('settingPage.schemaDrawer.categories.namePlaceholder')}
                          value={catDraft.label}
                          disabled={busy}
                          input={{ 'data-schema-cat-label': '' } as Record<string, string>}
                          onChange={(_, data) =>
                            setCatDraft((prev) => ({ ...prev, label: data.value }))
                          }
                        />
                      </label>
                    </div>

                    <div className="setting-schema-label">
                      <span>{t('settingPage.schemaDrawer.categories.baseTypeLabel')}</span>
                      <div className="card-form-pill-group">
                        {ASSET_CARD_TYPES.map((bt) => {
                          const selected = catDraft.baseType === bt;
                          return (
                            <ToggleButton
                              key={bt}
                              size="small"
                              appearance={selected ? 'primary' : 'subtle'}
                              checked={selected}
                              disabled={busy}
                              className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                              data-schema-cat-basetype={bt}
                              onClick={() => setCatDraft((prev) => ({ ...prev, baseType: bt }))}
                            >
                              {typeLabelFor(bt, t)}
                            </ToggleButton>
                          );
                        })}
                      </div>
                    </div>

                    <div className="setting-schema-form-row">
                      <div className="setting-schema-label">
                        <span>{t('settingPage.schemaDrawer.categories.defaultTierLabel')}</span>
                        <div className="card-form-pill-group">
                          {(['', 'core', 'micro'] as const).map((tierVal) => {
                            const selected = catDraft.defaultTier === tierVal;
                            return (
                              <ToggleButton
                                key={tierVal || 'auto'}
                                size="small"
                                appearance={selected ? 'primary' : 'subtle'}
                                checked={selected}
                                disabled={busy}
                                className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                                data-schema-cat-tier={tierVal || 'auto'}
                                onClick={() =>
                                  setCatDraft((prev) => ({ ...prev, defaultTier: tierVal }))
                                }
                              >
                                {tierVal === ''
                                  ? t('settingPage.tier.defaultBadge')
                                  : tierLabelFor(tierVal, t)}
                              </ToggleButton>
                            );
                          })}
                        </div>
                      </div>

                      <label className="setting-schema-label setting-schema-label--grow">
                        <span>{t('settingPage.schemaDrawer.categories.descLabel')}</span>
                        <Input
                          size="small"
                          className="card-form-subcard-input"
                          aria-label={t('settingPage.schemaDrawer.categories.descLabel')}
                          value={catDraft.description}
                          disabled={busy}
                          input={{ 'data-schema-cat-desc': '' } as Record<string, string>}
                          onChange={(_, data) =>
                            setCatDraft((prev) => ({ ...prev, description: data.value }))
                          }
                        />
                      </label>
                    </div>

                    <div className="setting-schema-form-actions">
                      <Button
                        size="small"
                        appearance="primary"
                        disabled={busy || !catDraft.id.trim() || !catDraft.label.trim()}
                        data-schema-cat-save
                        onClick={() => {
                          void handleSaveCategory();
                        }}
                      >
                        {t('settingPage.schemaDrawer.categories.saveBtn')}
                      </Button>
                    </div>
                  </div>

                  {visibleCategories.length === 0 ? (
                    <p className="setting-schema-empty" data-schema-categories-empty>
                      {t('settingPage.schemaDrawer.categories.empty')}
                    </p>
                  ) : (
                    <div className="setting-schema-item-list">
                      {visibleCategories.map((cat) => (
                        <div
                          key={cat.id}
                          className="setting-schema-item"
                          data-schema-category-item={cat.id}
                        >
                          <div className="setting-schema-item-main">
                            <strong>{cat.label}</strong>
                            <code className="setting-schema-code">{cat.id}</code>
                            <span className="setting-schema-tag">
                              {typeLabelFor(cat.baseType, t)}
                            </span>
                            {cat.defaultTier && (
                              <span className="setting-schema-tag">
                                {tierLabelFor(cat.defaultTier, t)}
                              </span>
                            )}
                            {cat.description && (
                              <span className="setting-schema-meta-text">{cat.description}</span>
                            )}
                          </div>
                          <div className="setting-schema-item-actions">
                            <Button
                              size="small"
                              appearance="subtle"
                              disabled={busy}
                              data-schema-category-edit={cat.id}
                              onClick={() => handleEditCategory(cat)}
                            >
                              {t('settingPage.schemaDrawer.categories.editBtn')}
                            </Button>
                            <Button
                              size="small"
                              appearance="subtle"
                              disabled={busy}
                              data-schema-category-delete={cat.id}
                              onClick={() => {
                                void handleRemoveCategory(cat.id);
                              }}
                            >
                              {t('settingPage.schemaDrawer.categories.deleteBtn')}
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* ── Tab 3: 8 控件自定义字段模板（Fluent v9 控件全量迁移） ── */}
              {activeTab === 'fields' && (
                <div className="setting-schema-panel" data-schema-panel="fields">
                  <div className="setting-schema-editor-box" data-schema-field-editor>
                    <span className="setting-schema-section-title">
                      {t('settingPage.schemaDrawer.fields.addTitle')}
                    </span>

                    <div className="setting-schema-form-row">
                      <label className="setting-schema-label">
                        <span>{t('settingPage.schemaDrawer.fields.keyLabel')}</span>
                        <Input
                          size="small"
                          className="card-form-subcard-input"
                          aria-label={t('settingPage.schemaDrawer.fields.keyLabel')}
                          placeholder={t('settingPage.schemaDrawer.fields.keyPlaceholder')}
                          value={fieldDraft.key}
                          disabled={busy}
                          input={{ 'data-schema-field-key': '' } as Record<string, string>}
                          onChange={(_, data) =>
                            setFieldDraft((prev) => ({ ...prev, key: data.value }))
                          }
                        />
                      </label>

                      <label className="setting-schema-label">
                        <span>{t('settingPage.schemaDrawer.fields.labelField')}</span>
                        <Input
                          size="small"
                          className="card-form-subcard-input"
                          aria-label={t('settingPage.schemaDrawer.fields.labelField')}
                          placeholder={t('settingPage.schemaDrawer.fields.labelPlaceholder')}
                          value={fieldDraft.label}
                          disabled={busy}
                          input={{ 'data-schema-field-label': '' } as Record<string, string>}
                          onChange={(_, data) =>
                            setFieldDraft((prev) => ({ ...prev, label: data.value }))
                          }
                        />
                      </label>

                      <label className="setting-schema-label">
                        <span>{t('settingPage.schemaDrawer.fields.groupLabelField')}</span>
                        <Input
                          size="small"
                          className="card-form-subcard-input"
                          aria-label={t('settingPage.schemaDrawer.fields.groupLabelField')}
                          placeholder={t('settingPage.schemaDrawer.fields.groupLabelPlaceholder')}
                          value={fieldDraft.groupLabel}
                          disabled={busy}
                          input={{ 'data-schema-field-group': '' } as Record<string, string>}
                          onChange={(_, data) =>
                            setFieldDraft((prev) => ({ ...prev, groupLabel: data.value }))
                          }
                        />
                      </label>
                    </div>

                    {/* 8 种控件类型选择器 */}
                    <div className="setting-schema-label">
                      <span>{t('settingPage.schemaDrawer.fields.controlLabel')}</span>
                      <div className="card-form-pill-group">
                        {CUSTOM_FIELD_CONTROLS.map((ctrl) => {
                          const selected = fieldDraft.control === ctrl;
                          return (
                            <ToggleButton
                              key={ctrl}
                              size="small"
                              appearance={selected ? 'primary' : 'subtle'}
                              checked={selected}
                              disabled={busy}
                              className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                              data-schema-control-option={ctrl}
                              onClick={() => setFieldDraft((prev) => ({ ...prev, control: ctrl }))}
                            >
                              {t(`settingPage.schemaDrawer.fields.control.${ctrl}`)}
                            </ToggleButton>
                          );
                        })}
                      </div>
                    </div>

                    {/* 适用范围多选（全部 + 8 类基础卡 + 自定义子分类） */}
                    <div className="setting-schema-label">
                      <span>{t('settingPage.schemaDrawer.fields.appliesToLabel')}</span>
                      <div className="card-form-pill-group">
                        <ToggleButton
                          size="small"
                          appearance={fieldDraft.appliesTo.includes('all') ? 'primary' : 'subtle'}
                          checked={fieldDraft.appliesTo.includes('all')}
                          disabled={busy}
                          className={`card-form-pill-btn${fieldDraft.appliesTo.includes('all') ? ' is-checked' : ''}`}
                          data-schema-applies-to="all"
                          onClick={() => handleToggleAppliesTo('all')}
                        >
                          {t('settingPage.schemaDrawer.fields.appliesToAll')}
                        </ToggleButton>
                        {ASSET_CARD_TYPES.map((bt) => {
                          const selected = fieldDraft.appliesTo.includes(bt);
                          return (
                            <ToggleButton
                              key={bt}
                              size="small"
                              appearance={selected ? 'primary' : 'subtle'}
                              checked={selected}
                              disabled={busy}
                              className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                              data-schema-applies-to={bt}
                              onClick={() => handleToggleAppliesTo(bt)}
                            >
                              {typeLabelFor(bt, t)}
                            </ToggleButton>
                          );
                        })}
                        {visibleCategories.map((cat) => {
                          const catTarget = `category:${cat.id}`;
                          const selected =
                            fieldDraft.appliesTo.includes(catTarget) ||
                            fieldDraft.appliesTo.includes(cat.id);
                          return (
                            <ToggleButton
                              key={cat.id}
                              size="small"
                              appearance={selected ? 'primary' : 'subtle'}
                              checked={selected}
                              disabled={busy}
                              className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                              data-schema-applies-to={catTarget}
                              onClick={() => handleToggleAppliesTo(catTarget)}
                            >
                              {cat.label}
                            </ToggleButton>
                          );
                        })}
                      </div>
                    </div>

                    {/* 条件参数：select / chips 枚举选项 */}
                    {(fieldDraft.control === 'select' || fieldDraft.control === 'chips') && (
                      <div className="setting-schema-label" data-schema-field-options>
                        <span>{t('settingPage.schemaDrawer.fields.optionsLabel')}</span>
                        <FormChipsControl
                          label={t('settingPage.schemaDrawer.fields.optionsLabel')}
                          value={fieldDraft.options}
                          disabled={busy}
                          t={t}
                          onAdd={(opt) => {
                            const trimmed = opt.trim();
                            if (!trimmed) return;
                            setFieldDraft((prev) =>
                              prev.options.includes(trimmed)
                                ? prev
                                : { ...prev, options: [...prev.options, trimmed] },
                            );
                          }}
                          onRemove={(opt) => {
                            setFieldDraft((prev) => ({
                              ...prev,
                              options: prev.options.filter((x) => x !== opt),
                            }));
                          }}
                        />
                      </div>
                    )}

                    {/* 条件参数：number / gauge 数值范围与单位 */}
                    {(fieldDraft.control === 'number' || fieldDraft.control === 'gauge') && (
                      <div className="setting-schema-form-row" data-schema-field-numeric-config>
                        <label className="setting-schema-label">
                          <span>{t('settingPage.schemaDrawer.fields.minLabel')}</span>
                          <Input
                            size="small"
                            type="number"
                            className="card-form-subcard-input"
                            aria-label={t('settingPage.schemaDrawer.fields.minLabel')}
                            value={fieldDraft.min}
                            disabled={busy}
                            input={{ 'data-schema-field-min': '' } as Record<string, string>}
                            onChange={(_, data) =>
                              setFieldDraft((prev) => ({ ...prev, min: data.value }))
                            }
                          />
                        </label>
                        <label className="setting-schema-label">
                          <span>{t('settingPage.schemaDrawer.fields.maxLabel')}</span>
                          <Input
                            size="small"
                            type="number"
                            className="card-form-subcard-input"
                            aria-label={t('settingPage.schemaDrawer.fields.maxLabel')}
                            value={fieldDraft.max}
                            disabled={busy}
                            input={{ 'data-schema-field-max': '' } as Record<string, string>}
                            onChange={(_, data) =>
                              setFieldDraft((prev) => ({ ...prev, max: data.value }))
                            }
                          />
                        </label>
                        <label className="setting-schema-label">
                          <span>{t('settingPage.schemaDrawer.fields.unitLabel')}</span>
                          <Input
                            size="small"
                            className="card-form-subcard-input"
                            aria-label={t('settingPage.schemaDrawer.fields.unitLabel')}
                            placeholder={t('settingPage.schemaDrawer.fields.unitPlaceholder')}
                            value={fieldDraft.unit}
                            disabled={busy}
                            input={{ 'data-schema-field-unit': '' } as Record<string, string>}
                            onChange={(_, data) =>
                              setFieldDraft((prev) => ({ ...prev, unit: data.value }))
                            }
                          />
                        </label>
                      </div>
                    )}

                    {/* 条件参数：card_ref 目标类型与多选开关 */}
                    {fieldDraft.control === 'card_ref' && (
                      <div className="setting-schema-label" data-schema-field-cardref-config>
                        <span>{t('settingPage.schemaDrawer.fields.targetTypesLabel')}</span>
                        <div className="card-form-pill-group">
                          {ASSET_CARD_TYPES.map((bt) => {
                            const selected = fieldDraft.targetCardTypes.includes(bt);
                            return (
                              <ToggleButton
                                key={bt}
                                size="small"
                                appearance={selected ? 'primary' : 'subtle'}
                                checked={selected}
                                disabled={busy}
                                className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                                data-schema-target-type={bt}
                                onClick={() => handleToggleTargetCardType(bt)}
                              >
                                {typeLabelFor(bt, t)}
                              </ToggleButton>
                            );
                          })}
                          <ToggleButton
                            size="small"
                            appearance={fieldDraft.multiRef ? 'primary' : 'subtle'}
                            checked={fieldDraft.multiRef}
                            disabled={busy}
                            className={`card-form-pill-btn${fieldDraft.multiRef ? ' is-checked' : ''}`}
                            data-schema-field-multiref
                            onClick={() =>
                              setFieldDraft((prev) => ({ ...prev, multiRef: !prev.multiRef }))
                            }
                          >
                            {t('settingPage.schemaDrawer.fields.multiRefLabel')}
                          </ToggleButton>
                        </div>
                      </div>
                    )}

                    {/* promptTier + lockPolicy(core_identity) + secretScope(author_only) */}
                    <div className="setting-schema-form-row">
                      <div className="setting-schema-label">
                        <span>{t('settingPage.schemaDrawer.fields.promptTierLabel')}</span>
                        <div className="card-form-pill-group">
                          {CUSTOM_FIELD_PROMPT_TIERS.map((pt) => {
                            const selected = fieldDraft.promptTier === pt;
                            return (
                              <ToggleButton
                                key={pt}
                                size="small"
                                appearance={selected ? 'primary' : 'subtle'}
                                checked={selected}
                                disabled={busy}
                                className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                                data-schema-prompt-tier-option={pt}
                                onClick={() =>
                                  setFieldDraft((prev) => ({ ...prev, promptTier: pt }))
                                }
                              >
                                {t(`settingPage.customFieldsUi.promptTier.${pt}`)}
                              </ToggleButton>
                            );
                          })}
                        </div>
                      </div>

                      <div className="setting-schema-label">
                        <span>{t('settingLocksTimeline.lock.core_identity')}</span>
                        <div className="card-form-pill-group">
                          <ToggleButton
                            size="small"
                            appearance={fieldDraft.coreIdentityLocked ? 'primary' : 'subtle'}
                            checked={fieldDraft.coreIdentityLocked}
                            disabled={busy}
                            className={`card-form-pill-btn${fieldDraft.coreIdentityLocked ? ' is-checked' : ''}`}
                            data-schema-lock-policy-toggle
                            icon={
                              <SettingFluentIcon
                                name={fieldDraft.coreIdentityLocked ? 'lock' : 'lockOpen'}
                                filled={fieldDraft.coreIdentityLocked}
                                className="card-form-lock-inline-icon"
                              />
                            }
                            onClick={() =>
                              setFieldDraft((prev) => ({
                                ...prev,
                                coreIdentityLocked: !prev.coreIdentityLocked,
                              }))
                            }
                          >
                            {t('settingPage.schemaDrawer.fields.lockPolicyLabel')}
                          </ToggleButton>

                          <ToggleButton
                            size="small"
                            appearance={fieldDraft.authorOnlySecret ? 'primary' : 'subtle'}
                            checked={fieldDraft.authorOnlySecret}
                            disabled={busy}
                            className={`card-form-pill-btn${fieldDraft.authorOnlySecret ? ' is-checked' : ''}`}
                            data-schema-secret-scope-toggle
                            onClick={() =>
                              setFieldDraft((prev) => ({
                                ...prev,
                                authorOnlySecret: !prev.authorOnlySecret,
                              }))
                            }
                          >
                            {t('settingPage.schemaDrawer.fields.secretScopeLabel')}
                          </ToggleButton>
                        </div>
                      </div>
                    </div>

                    <div className="setting-schema-form-actions">
                      <Button
                        size="small"
                        appearance="primary"
                        disabled={busy || !fieldDraft.key.trim() || !fieldDraft.label.trim()}
                        data-schema-field-save
                        onClick={() => {
                          void handleSaveField();
                        }}
                      >
                        {t('settingPage.schemaDrawer.fields.saveBtn')}
                      </Button>
                      {editingFieldKey && (
                        <Button
                          size="small"
                          appearance="subtle"
                          disabled={busy}
                          data-schema-field-cancel
                          onClick={() => {
                            setEditingFieldKey(null);
                            setFieldDraft(createDefaultFieldDraft());
                          }}
                        >
                          {t('settingPage.schemaDrawer.fields.cancelEditBtn')}
                        </Button>
                      )}
                    </div>
                  </div>

                  {visibleFields.length === 0 ? (
                    <p className="setting-schema-empty" data-schema-fields-empty>
                      {t('settingPage.schemaDrawer.fields.empty')}
                    </p>
                  ) : (
                    <div className="setting-schema-item-list">
                      {visibleFields.map((fld) => {
                        const isCoreLocked = fld.lockPolicy === 'core_identity';
                        return (
                          <div
                            key={fld.key}
                            className="setting-schema-item"
                            data-schema-field-item={fld.key}
                          >
                            <div className="setting-schema-item-main">
                              <strong>{fld.label}</strong>
                              <code className="setting-schema-code">{fld.key}</code>
                              <span className="setting-schema-tag">
                                {t(`settingPage.schemaDrawer.fields.control.${fld.control}`)}
                              </span>
                              <span
                                className={`card-form-prompt-tier-badge is-${fld.promptTier}`}
                                data-schema-item-prompt-tier={fld.promptTier}
                              >
                                {t(`settingPage.customFieldsUi.promptTier.${fld.promptTier}`)}
                              </span>
                              {fld.secretScope === 'author_only' && (
                                <span className="card-form-secret-scope-badge">
                                  {t('settingPage.customFieldsUi.secretAuthorOnly')}
                                </span>
                              )}
                            </div>
                            <div className="setting-schema-item-actions">
                              <ToggleButton
                                size="small"
                                appearance={isCoreLocked ? 'primary' : 'subtle'}
                                checked={isCoreLocked}
                                disabled={busy}
                                title={t('settingPage.schemaDrawer.fields.toggleCoreLockTitle')}
                                className={`card-form-field-lock-pill${isCoreLocked ? ' is-configured is-lock-active' : ''}`}
                                data-schema-item-lock-toggle={fld.key}
                                icon={
                                  <SettingFluentIcon
                                    name={isCoreLocked ? 'lock' : 'lockOpen'}
                                    filled={isCoreLocked}
                                    className="card-form-lock-inline-icon"
                                  />
                                }
                                onClick={() => {
                                  void handleToggleExistingFieldLock(fld);
                                }}
                              >
                                {t(`settingPage.customFieldsUi.lockPolicy.${fld.lockPolicy}`)}
                              </ToggleButton>
                              <Button
                                size="small"
                                appearance="subtle"
                                disabled={busy}
                                data-schema-field-edit={fld.key}
                                onClick={() => {
                                  setEditingFieldKey(fld.key);
                                  setFieldDraft(fieldDraftFromDef(fld));
                                }}
                              >
                                {t('settingPage.schemaDrawer.fields.editBtn')}
                              </Button>
                              <Button
                                size="small"
                                appearance="subtle"
                                disabled={busy}
                                data-schema-field-delete={fld.key}
                                onClick={() => {
                                  void handleRemoveField(fld.key);
                                }}
                              >
                                {t('settingPage.schemaDrawer.fields.deleteBtn')}
                              </Button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </ContentTransition>
          </DialogContent>
          <DialogActions>
            <Button
              size="small"
              appearance="secondary"
              icon={<FluentIcon name="save" />}
              disabled={busy || savingCrossBook}
              data-testid="save-cross-book-card-schema-btn"
              onClick={() => {
                void handleSaveCrossBookPack();
              }}
            >
              {t('settingPage.schemaDrawer.presets.saveCrossBookPackBtn')}
            </Button>
            <Button size="small" appearance="secondary" onClick={onClose}>
              {t('settingPage.schemaDrawer.close')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

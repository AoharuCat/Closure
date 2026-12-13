import { useEffect, useState } from 'react';
import {
  LEADER_PERSONA_AUTHOR_TITLE_PRESETS,
  LEADER_PERSONA_PRESET_META,
  LEADER_PERSONA_QUIRK_LEVELS,
  createDefaultLeaderPersonaConfig,
  resolveEffectiveLeaderPersonaConfig,
  type CustomLeaderPersonaItem,
  type LeaderPersonaConfig,
  type LeaderPersonaQuirkLevel,
} from '@closure/shared-contracts';
import { Badge, Button, Field, FluentIcon, InfoLabel, Input, Switch, Textarea } from '../fluent';
import {
  MAX_CUSTOM_LEADER_PERSONAS,
  appendCustomLeaderPersona,
  buildClosureTemplatePrompt,
  buildNekoLiuliTemplatePrompt,
  mergeLeaderPersonaConfigPatch,
  removeCustomLeaderPersona,
  resolveActiveCustomPersona,
  selectCustomLeaderPersona,
  updateCustomLeaderPersonaItem,
} from '../../store/agentSettingsSlice';
import { useAppStore } from '../../store/appStore';
import { useConfirmStore } from '../../store/confirmStore';
import { normalizeProjectPathForCompare } from '../../store/projectRunBusy';
import { useToastStore } from '../../store/toastStore';
import { SettingsCard, SettingsGroup, SettingsPageHeader } from './SettingsCard';
import { SegmentedControl } from '../SegmentedControl';

const OFFICIAL_PRESET_IDS = [
  'closure_engineer',
  'neko_liuli',
  'professional_editor',
  'gentle_partner',
] as const;

type OfficialPresetId = (typeof OFFICIAL_PRESET_IDS)[number];

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** 作为独立「对话人设」设置页渲染时，使用页级 SettingsPageHeader 承载标题与恢复默认按钮。 */
  asPage?: boolean;
};

function readLiveActivePersonaConfig(): {
  projectPath: string | undefined;
  isProjectOverrideActive: boolean;
  activeConfig: LeaderPersonaConfig;
} {
  const state = useAppStore.getState();
  const projectPath = state.currentProject?.path;
  const normKey = projectPath ? normalizeProjectPathForCompare(projectPath) : null;
  const projectOverride = normKey ? state.projectLeaderPersonaByPath[normKey] : undefined;
  const isProjectOverrideActive = Boolean(projectPath && projectOverride?.mode === 'override');
  const activeConfig = isProjectOverrideActive
    ? resolveEffectiveLeaderPersonaConfig(state.globalLeaderPersona, projectOverride)
    : state.globalLeaderPersona;
  return { projectPath, isProjectOverrideActive, activeConfig };
}

export function LeaderPersonaCardGroup({ t, asPage = false }: Props) {
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const globalLeaderPersona = useAppStore((s) => s.globalLeaderPersona);
  const leaderPersonaHydrated = useAppStore((s) => s.leaderPersonaHydrated);
  const projectLeaderPersonaByPath = useAppStore((s) => s.projectLeaderPersonaByPath);
  const loadLeaderPersonaSettings = useAppStore((s) => s.loadLeaderPersonaSettings);
  const saveGlobalLeaderPersonaConfig = useAppStore((s) => s.saveGlobalLeaderPersonaConfig);
  const saveProjectLeaderPersonaConfig = useAppStore((s) => s.saveProjectLeaderPersonaConfig);
  const showToast = useToastStore((s) => s.showToast);

  useEffect(() => {
    void loadLeaderPersonaSettings(projectPath);
  }, [loadLeaderPersonaSettings, projectPath]);

  const normKey = projectPath ? normalizeProjectPathForCompare(projectPath) : null;
  const projectOverride = normKey ? projectLeaderPersonaByPath[normKey] : undefined;
  const isProjectOverrideActive = Boolean(projectPath && projectOverride?.mode === 'override');

  const activeConfig: LeaderPersonaConfig = isProjectOverrideActive
    ? resolveEffectiveLeaderPersonaConfig(globalLeaderPersona, projectOverride)
    : globalLeaderPersona;

  const customPersonas = activeConfig.customPersonas ?? [];
  const activeCustomItem = resolveActiveCustomPersona(activeConfig);

  const [titleDraft, setTitleDraft] = useState(activeConfig.authorTitle);
  const [customNameDraft, setCustomNameDraft] = useState(
    activeCustomItem?.name ?? activeConfig.customName ?? '',
  );
  const [customSubtitleDraft, setCustomSubtitleDraft] = useState(activeCustomItem?.subtitle ?? '');
  const [customPromptDraft, setCustomPromptDraft] = useState(
    activeCustomItem?.prompt ?? activeConfig.customPersonaPrompt ?? '',
  );

  useEffect(() => {
    setTitleDraft(activeConfig.authorTitle);
  }, [activeConfig.authorTitle, isProjectOverrideActive]);

  useEffect(() => {
    setCustomNameDraft(activeCustomItem?.name ?? activeConfig.customName ?? '');
    setCustomSubtitleDraft(activeCustomItem?.subtitle ?? '');
    setCustomPromptDraft(activeCustomItem?.prompt ?? activeConfig.customPersonaPrompt ?? '');
  }, [activeCustomItem?.id, activeConfig.presetId, isProjectOverrideActive, leaderPersonaHydrated]);

  const applyConfigPatch = async (patch: Partial<LeaderPersonaConfig>) => {
    const live = readLiveActivePersonaConfig();
    if (live.isProjectOverrideActive && live.projectPath) {
      const merged = mergeLeaderPersonaConfigPatch(live.activeConfig, patch);
      await saveProjectLeaderPersonaConfig(live.projectPath, {
        mode: 'override',
        overrideConfig: merged,
      });
    } else {
      await saveGlobalLeaderPersonaConfig(patch);
    }
  };

  const handleScopeSwitch = async (mode: 'inherit_global' | 'override') => {
    if (!projectPath) return;
    if (mode === 'override') {
      await saveProjectLeaderPersonaConfig(projectPath, {
        mode: 'override',
        overrideConfig: createDefaultLeaderPersonaConfig(globalLeaderPersona),
      });
    } else {
      await saveProjectLeaderPersonaConfig(projectPath, {
        mode: 'inherit_global',
      });
    }
  };

  const handleResetDefault = async () => {
    const live = readLiveActivePersonaConfig();
    const preservedCustoms = live.activeConfig.customPersonas ?? [];
    const resetPatch: Partial<LeaderPersonaConfig> = {
      enabled: true,
      presetId: 'closure_engineer',
      authorTitle: '老师',
      quirkLevel: 'moderate',
      ...(preservedCustoms.length === 0
        ? {
            customPersonas: [],
            activeCustomPersonaId: undefined,
            customName: undefined,
            customPersonaPrompt: undefined,
          }
        : {}),
    };
    await applyConfigPatch(resetPatch);
    setTitleDraft('老师');
    showToast(t('overviewSetup.personaResetSuccessToast'), 'success');
  };

  const ensureCapacity = (list: ReadonlyArray<CustomLeaderPersonaItem>): boolean => {
    if (list.length >= MAX_CUSTOM_LEADER_PERSONAS) {
      showToast(t('overviewSetup.personaCustomLimitToast'), 'warning');
      return false;
    }
    return true;
  };

  const handleCreateBlankCustom = async () => {
    const live = readLiveActivePersonaConfig().activeConfig;
    const list = live.customPersonas ?? [];
    if (!ensureCapacity(list)) return;

    const patch = appendCustomLeaderPersona(live, {
      name: t('overviewSetup.personaCustomDefaultItemName', { index: list.length + 1 }),
      prompt: '',
      authorTitle: live.authorTitle,
      quirkLevel: live.quirkLevel,
    });
    const created = patch.customPersonas?.at(-1);
    if (created) {
      setCustomNameDraft(created.name);
      setCustomSubtitleDraft(created.subtitle ?? '');
      setCustomPromptDraft(created.prompt);
    }
    await applyConfigPatch(patch);
    if (created) {
      showToast(t('overviewSetup.personaCustomCreatedToast', { name: created.name }), 'success');
    }
  };

  const handleCloneClosureTemplate = async () => {
    const live = readLiveActivePersonaConfig().activeConfig;
    const list = live.customPersonas ?? [];
    if (!ensureCapacity(list)) return;

    const templateText = buildClosureTemplatePrompt({
      authorTitle: live.authorTitle,
      quirkLevel: live.quirkLevel,
    });
    const patch = appendCustomLeaderPersona(live, {
      name: t('overviewSetup.personaClosureCloneBaseName'),
      subtitle: t('overviewSetup.personaClosureCloneSubtitle'),
      prompt: templateText,
      authorTitle: live.authorTitle,
      quirkLevel: live.quirkLevel,
    });
    const created = patch.customPersonas?.at(-1);
    if (created) {
      setCustomNameDraft(created.name);
      setCustomSubtitleDraft(created.subtitle ?? '');
      setCustomPromptDraft(created.prompt);
    }
    await applyConfigPatch(patch);
    showToast(t('overviewSetup.personaCopyClosureToast'), 'success');
  };

  const handleCloneLiuliTemplate = async () => {
    const live = readLiveActivePersonaConfig().activeConfig;
    const list = live.customPersonas ?? [];
    if (!ensureCapacity(list)) return;

    const templateText = buildNekoLiuliTemplatePrompt({
      authorTitle: live.authorTitle,
      quirkLevel: live.quirkLevel,
    });
    const patch = appendCustomLeaderPersona(live, {
      name: t('overviewSetup.personaLiuliCloneBaseName'),
      subtitle: t('overviewSetup.personaLiuliCloneSubtitle'),
      prompt: templateText,
      authorTitle: live.authorTitle,
      quirkLevel: live.quirkLevel,
    });
    const created = patch.customPersonas?.at(-1);
    if (created) {
      setCustomNameDraft(created.name);
      setCustomSubtitleDraft(created.subtitle ?? '');
      setCustomPromptDraft(created.prompt);
    }
    await applyConfigPatch(patch);
    showToast(t('overviewSetup.personaCopyLiuliToast'), 'success');
  };

  const handleDuplicateCustomItem = async (item: CustomLeaderPersonaItem) => {
    const live = readLiveActivePersonaConfig().activeConfig;
    const list = live.customPersonas ?? [];
    if (!ensureCapacity(list)) return;

    const suffix = t('overviewSetup.personaCustomCopySuffix');
    const patch = appendCustomLeaderPersona(live, {
      name: `${item.name} ${suffix}`,
      subtitle: item.subtitle,
      prompt: item.prompt,
      authorTitle: item.authorTitle ?? live.authorTitle,
      quirkLevel: item.quirkLevel ?? live.quirkLevel,
    });
    const created = patch.customPersonas?.at(-1);
    if (created) {
      setCustomNameDraft(created.name);
      setCustomSubtitleDraft(created.subtitle ?? '');
      setCustomPromptDraft(created.prompt);
    }
    await applyConfigPatch(patch);
    if (created) {
      showToast(t('overviewSetup.personaCustomDuplicatedToast', { name: created.name }), 'success');
    }
  };

  const handleSelectCustomItem = async (id: string) => {
    const live = readLiveActivePersonaConfig().activeConfig;
    const patch = selectCustomLeaderPersona(live, id);
    const target = (live.customPersonas ?? []).find((entry) => entry.id === id);
    if (target) {
      setCustomNameDraft(target.name);
      setCustomSubtitleDraft(target.subtitle ?? '');
      setCustomPromptDraft(target.prompt);
      if (target.authorTitle) setTitleDraft(target.authorTitle);
    }
    await applyConfigPatch(patch);
  };

  const handleDeleteCustomItem = async (item: CustomLeaderPersonaItem) => {
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('overviewSetup.personaCustomDeleteConfirmTitle', { name: item.name }),
      message: t('overviewSetup.personaCustomDeleteConfirmDesc', { name: item.name }),
      confirmLabel: t('overviewSetup.personaCustomDeleteConfirmBtn'),
      cancelLabel: t('overviewSetup.personaCustomDeleteCancelBtn'),
      variant: 'danger',
    });
    if (!confirmed) return;

    const live = readLiveActivePersonaConfig().activeConfig;
    const patch = removeCustomLeaderPersona(live, item.id);
    await applyConfigPatch(patch);
    showToast(t('overviewSetup.personaCustomDeletedToast', { name: item.name }), 'info');
  };

  const commitAuthorTitle = (raw: string) => {
    const trimmed = raw.trim();
    const resolved = trimmed.length > 0 ? trimmed.slice(0, 24) : '老师';
    setTitleDraft(resolved);
    if (resolved !== activeConfig.authorTitle) {
      void applyConfigPatch({ authorTitle: resolved });
    }
  };

  const hasCharacterQuirk =
    activeConfig.presetId === 'closure_engineer' ||
    activeConfig.presetId === 'neko_liuli' ||
    activeConfig.presetId === 'custom' ||
    Boolean(LEADER_PERSONA_PRESET_META[activeConfig.presetId]?.hasCharacterQuirk);

  const resetActionButton = (
    <Button
      size="small"
      appearance="subtle"
      icon={<FluentIcon name="refresh" />}
      onClick={() => {
        void handleResetDefault();
      }}
    >
      {t('overviewSetup.personaResetDefaultBtn')}
    </Button>
  );

  return (
    <>
      {asPage ? (
        <SettingsPageHeader
          title={t('settings.persona')}
          description={t('overviewSetup.personaGroupDesc')}
          actions={resetActionButton}
        />
      ) : null}

      <SettingsGroup
        className="leader-persona-settings-group"
        title={asPage ? undefined : t('overviewSetup.personaGroupTitle')}
        description={asPage ? undefined : t('overviewSetup.personaGroupDesc')}
        actions={asPage ? undefined : resetActionButton}
      >
        {/* 1. 启用开关 + 净水隔离说明（收进 InfoLabel）+ 单项目覆盖范围 */}
        <SettingsCard
          icon={<FluentIcon name="bot" />}
          header={
            <InfoLabel weight="semibold" info={t('overviewSetup.personaIsolationBadge')}>
              {t('overviewSetup.personaEnableTitle')}
            </InfoLabel>
          }
          description={t('overviewSetup.personaEnableDesc')}
          action={
            <Switch
              aria-label={t('overviewSetup.personaEnableTitle')}
              checked={activeConfig.enabled}
              onChange={(_, data) => {
                void applyConfigPatch({ enabled: data.checked });
              }}
            />
          }
        >
          {projectPath ? (
            <div className="leader-persona-status-row">
              <SegmentedControl<'inherit_global' | 'override'>
                variant="pill"
                size="md"
                className="leader-persona-pill-track"
                aria-label={t('overviewSetup.personaScopeLabel')}
                value={isProjectOverrideActive ? 'override' : 'inherit_global'}
                onChange={(nextScope) => {
                  void handleScopeSwitch(nextScope);
                }}
                options={[
                  { value: 'inherit_global', label: t('overviewSetup.personaScopeGlobal') },
                  { value: 'override', label: t('overviewSetup.personaScopeProjectOverride') },
                ]}
              />
            </div>
          ) : null}
        </SettingsCard>

        {/* 2. 四套官方对话搭档预设（2×2 对称网格） */}
        <SettingsCard
          className="leader-persona-official-card"
          icon={<FluentIcon name="sparkle" />}
          header={t('overviewSetup.personaPresetCardLabel')}
          description={t('overviewSetup.personaPresetCardDesc')}
          disabled={!activeConfig.enabled}
        >
          <SegmentedControl<OfficialPresetId>
            variant="unstyled"
            className="leader-persona-preset-grid"
            optionClassName="leader-persona-preset-card"
            activeOptionClassName="is-selected"
            aria-label={t('overviewSetup.personaPresetCardLabel')}
            disabled={!activeConfig.enabled}
            value={activeConfig.presetId !== 'custom' ? activeConfig.presetId : undefined}
            onChange={(presetId) => {
              void applyConfigPatch({ presetId });
            }}
            options={OFFICIAL_PRESET_IDS.map((presetId: OfficialPresetId) => ({
              value: presetId,
              buttonProps: { 'data-persona-preset': presetId },
              label: (
                <>
                  <div className="leader-persona-preset-card__head">
                    <span className="leader-persona-preset-card__title">
                      {t(`overviewSetup.personaPreset_${presetId}_name`)}
                    </span>
                    {presetId === 'closure_engineer' ? (
                      <Badge
                        size="small"
                        appearance="tint"
                        color="brand"
                        className="leader-persona-preset-badge leader-persona-preset-badge--default"
                      >
                        {t('overviewSetup.personaDefaultBadge')}
                      </Badge>
                    ) : null}
                    {presetId === 'neko_liuli' ? (
                      <Badge
                        size="small"
                        appearance="tint"
                        color="informative"
                        className="leader-persona-preset-badge leader-persona-preset-badge--neko"
                      >
                        {t('overviewSetup.personaBuiltinNekoBadge')}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="leader-persona-preset-card__desc">
                    {t(`overviewSetup.personaPreset_${presetId}_desc`)}
                  </span>
                </>
              ),
            }))}
          />
        </SettingsCard>

        {/* 3. 自定义人设库（多套自定义收藏 + 内联白盒编辑器） */}
        <SettingsCard
          className="leader-persona-custom-library-card"
          icon={<FluentIcon name="library" />}
          header={t('overviewSetup.personaCustomLibraryTitle')}
          description={t('overviewSetup.personaCustomLibraryDesc')}
          disabled={!activeConfig.enabled}
          action={
            <div className="leader-persona-library-toolbar">
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="add" />}
                disabled={!activeConfig.enabled}
                onClick={() => {
                  void handleCreateBlankCustom();
                }}
              >
                {t('overviewSetup.personaCustomCreateBlankBtn').replace(/^\s*\+\s*/, '')}
              </Button>
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="copy" />}
                disabled={!activeConfig.enabled}
                onClick={() => {
                  void handleCloneClosureTemplate();
                }}
              >
                {t('overviewSetup.personaCopyClosureBtn')}
              </Button>
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="copy" />}
                disabled={!activeConfig.enabled}
                onClick={() => {
                  void handleCloneLiuliTemplate();
                }}
              >
                {t('overviewSetup.personaCopyLiuliBtn')}
              </Button>
            </div>
          }
        >
          {customPersonas.length > 0 ? (
            <SegmentedControl
              variant="unstyled"
              className="leader-persona-custom-grid"
              aria-label={t('overviewSetup.personaCustomLibraryTitle')}
              disabled={!activeConfig.enabled}
              value={activeConfig.presetId === 'custom' ? activeCustomItem?.id : undefined}
              onChange={(id) => {
                void handleSelectCustomItem(id);
              }}
              options={customPersonas.map((item) => ({
                value: item.id,
                label: item.name,
              }))}
              renderOption={({ index, selected, buttonProps }) => {
                const item = customPersonas[index]!;
                const previewText =
                  item.subtitle?.trim() ||
                  item.prompt.trim().slice(0, 80) ||
                  t('overviewSetup.personaCustomEmptyPromptPreview');
                return (
                  <div
                    key={item.id}
                    data-custom-persona-id={item.id}
                    className={`leader-persona-custom-card${selected ? ' is-selected' : ''}${!activeConfig.enabled ? ' is-disabled' : ''}`}
                  >
                    <button {...buttonProps} className="leader-persona-custom-card__select">
                      <div className="leader-persona-custom-card__head">
                        <span className="leader-persona-custom-card__title">{item.name}</span>
                        {selected ? (
                          <Badge size="small" appearance="tint" color="brand">
                            {t('overviewSetup.personaCustomActiveBadge')}
                          </Badge>
                        ) : null}
                      </div>
                      <span className="leader-persona-custom-card__desc">{previewText}</span>
                    </button>

                    <div className="leader-persona-custom-card__actions">
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="copy" />}
                        disabled={!activeConfig.enabled}
                        aria-label={t('overviewSetup.personaCustomDuplicateAria', {
                          name: item.name,
                        })}
                        title={t('overviewSetup.personaCustomDuplicateBtn')}
                        onClick={() => {
                          void handleDuplicateCustomItem(item);
                        }}
                      />
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name="delete" />}
                        disabled={!activeConfig.enabled}
                        aria-label={t('overviewSetup.personaCustomDeleteAria', { name: item.name })}
                        title={t('overviewSetup.personaCustomDeleteBtn')}
                        onClick={() => {
                          void handleDeleteCustomItem(item);
                        }}
                      />
                    </div>
                  </div>
                );
              }}
            />
          ) : (
            <div className="leader-persona-custom-empty">
              {t('overviewSetup.personaCustomEmptyHint')}
            </div>
          )}

          {activeConfig.presetId === 'custom' ? (
            <div
              className="leader-persona-custom-editor"
              data-testid="leader-persona-custom-editor"
            >
              <div className="leader-persona-custom-editor__head">
                <div className="leader-persona-custom-editor__title-row">
                  <FluentIcon name="edit" className="leader-persona-custom-editor__icon" />
                  <span className="leader-persona-custom-editor__title">
                    {t('overviewSetup.personaCustomHeader')}
                  </span>
                </div>
                <span className="leader-persona-custom-editor__desc">
                  {t('overviewSetup.personaCustomDesc')}
                </span>
              </div>

              <div className="leader-persona-custom-editor__meta">
                <Field label={t('overviewSetup.personaCustomNameLabel')}>
                  <Input
                    disabled={!activeConfig.enabled}
                    aria-label={t('overviewSetup.personaCustomNameLabel')}
                    placeholder={t('overviewSetup.personaCustomNamePlaceholder')}
                    value={customNameDraft}
                    maxLength={32}
                    onChange={(_, data) => {
                      setCustomNameDraft(data.value);
                      if (data.value.trim().length > 0) {
                        const live = readLiveActivePersonaConfig().activeConfig;
                        const active = resolveActiveCustomPersona(live);
                        void applyConfigPatch(
                          updateCustomLeaderPersonaItem(live, active?.id, {
                            name: data.value,
                          }),
                        );
                      }
                    }}
                    onBlur={() => {
                      const trimmed = customNameDraft.trim();
                      if (trimmed.length === 0) {
                        const fallbackName =
                          activeCustomItem?.name ||
                          t('overviewSetup.personaCustomDefaultItemName', { index: 1 });
                        setCustomNameDraft(fallbackName);
                      }
                    }}
                  />
                </Field>

                <Field label={t('overviewSetup.personaCustomSubtitleLabel')}>
                  <Input
                    disabled={!activeConfig.enabled}
                    aria-label={t('overviewSetup.personaCustomSubtitleLabel')}
                    placeholder={t('overviewSetup.personaCustomSubtitlePlaceholder')}
                    value={customSubtitleDraft}
                    maxLength={80}
                    onChange={(_, data) => {
                      setCustomSubtitleDraft(data.value);
                      const live = readLiveActivePersonaConfig().activeConfig;
                      const active = resolveActiveCustomPersona(live);
                      void applyConfigPatch(
                        updateCustomLeaderPersonaItem(live, active?.id, {
                          subtitle: data.value,
                        }),
                      );
                    }}
                  />
                </Field>
              </div>

              <Field
                label={t('overviewSetup.personaCustomPromptLabel')}
                hint={t('overviewSetup.personaCustomPromptCount', {
                  count: customPromptDraft.length,
                  max: 2000,
                })}
              >
                <Textarea
                  disabled={!activeConfig.enabled}
                  aria-label={t('overviewSetup.personaCustomPromptLabel')}
                  placeholder={t('overviewSetup.personaCustomPromptPlaceholder')}
                  resize="vertical"
                  rows={5}
                  maxLength={2000}
                  value={customPromptDraft}
                  onChange={(_, data) => {
                    setCustomPromptDraft(data.value);
                    const live = readLiveActivePersonaConfig().activeConfig;
                    const active = resolveActiveCustomPersona(live);
                    void applyConfigPatch(
                      updateCustomLeaderPersonaItem(live, active?.id, {
                        prompt: data.value,
                      }),
                    );
                  }}
                />
              </Field>
            </div>
          ) : null}
        </SettingsCard>

        {/* 4. 对作者的聊天称呼（老师 / 博士 / 老板 / 主人 / 铲屎官 + 自定义输入） */}
        <SettingsCard
          layout="stacked"
          icon={<FluentIcon name="people" />}
          header={t('overviewSetup.personaAuthorTitleHeader')}
          description={t('overviewSetup.personaAuthorTitleDesc')}
          disabled={!activeConfig.enabled}
        >
          <div className="leader-persona-title-controls">
            <SegmentedControl
              variant="pill"
              size="md"
              className="leader-persona-pill-track"
              aria-label={t('overviewSetup.personaAuthorTitleHeader')}
              disabled={!activeConfig.enabled}
              value={activeConfig.authorTitle}
              onChange={(presetTitle) => {
                setTitleDraft(presetTitle);
                void applyConfigPatch({ authorTitle: presetTitle });
              }}
              options={LEADER_PERSONA_AUTHOR_TITLE_PRESETS.map((presetTitle) => ({
                value: presetTitle,
                label: presetTitle,
              }))}
            />

            <Input
              size="small"
              className="leader-persona-title-input"
              disabled={!activeConfig.enabled}
              aria-label={t('overviewSetup.personaAuthorTitlePlaceholder')}
              placeholder={t('overviewSetup.personaAuthorTitlePlaceholder')}
              value={titleDraft}
              maxLength={24}
              onChange={(_, data) => setTitleDraft(data.value)}
              onBlur={() => commitAuthorTitle(titleDraft)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  commitAuthorTitle(titleDraft);
                }
              }}
            />
          </div>
        </SettingsCard>

        {/* 5. 角色口癖与互动浓度 */}
        <SettingsCard
          icon={<FluentIcon name="chat" />}
          header={t('overviewSetup.personaQuirkHeader')}
          description={
            hasCharacterQuirk
              ? t('overviewSetup.personaQuirkDesc')
              : t('overviewSetup.personaQuirkDisabledHint')
          }
          disabled={!activeConfig.enabled || !hasCharacterQuirk}
          action={
            <SegmentedControl<LeaderPersonaQuirkLevel>
              variant="pill"
              size="md"
              className="leader-persona-pill-track"
              aria-label={t('overviewSetup.personaQuirkHeader')}
              disabled={!activeConfig.enabled || !hasCharacterQuirk}
              value={activeConfig.quirkLevel}
              onChange={(level) => {
                void applyConfigPatch({ quirkLevel: level });
              }}
              options={LEADER_PERSONA_QUIRK_LEVELS.map((level: LeaderPersonaQuirkLevel) => ({
                value: level,
                label: t(`overviewSetup.personaQuirk_${level}`),
              }))}
            />
          }
        />
      </SettingsGroup>
    </>
  );
}

import '../agent-composer-menus.css';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ModelConfig,
  ModelProtocol,
  ModelRef,
  SlotAssignment,
  TaskPresetSummary,
  UnifiedLevel,
} from '@closure/shared-contracts';
import { isLocalModelRef } from '@closure/shared-contracts';
import {
  Button,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  ToggleButton,
} from '../../../shared/components/fluent';
import { InlineNotice } from '../../../shared/components/feedback';
import {
  buildTaskModelOptions,
  checkModelSwitchSessionCompatibility,
  refValue,
  removeTaskSlot,
  slotThinkingInfo,
  staleOption,
  THINKING_LEVEL_KEYS,
} from '../../model-settings/rolesModel';
import { applyTaskPreset, listTaskPresets } from '../../../shared/api/taskPresets';
import { modelDisplayName } from '../../../shared/model/modelDisplay';
import { useToastStore } from '../../../shared/store/toastStore';
import { useAgyBridgeStore } from '../../../shared/store/agyBridgeStore';
import type { AgentMessage } from '../../../shared/api/agent';
import { AgentFluentIcon } from '../fluentAgentIcons';
import { ComposerPresetSection } from './ComposerPresetSection';
import { isLocalOnlyBlocked, orderDialogueOptions, withDialogueTaskModels } from './localOnly';

export interface ComposerModelMenuProps {
  modelConfig: ModelConfig;
  agentMessages: AgentMessage[];
  disabled: boolean;
  onSetModelConfig: (config: ModelConfig) => Promise<unknown> | void;
  onLoadModelConfig: () => Promise<unknown> | void;
  onOpenSettingsPresets: () => void;
  onNewConversation: () => void;
  projectLocalOnly?: boolean;
  onSetProjectLocalOnly?: (next: boolean) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

function parseRefValue(value: string): ModelRef | null {
  const idx = value.indexOf('::');
  if (idx <= 0 || idx >= value.length - 2) return null;
  return { keyId: value.slice(0, idx), modelId: value.slice(idx + 2) };
}

function resolveKeyProtocol(
  config: ModelConfig,
  ref: ModelRef | undefined,
): ModelProtocol | undefined {
  if (!ref) return undefined;
  return config.keys.find((k) => k.id === ref.keyId)?.protocol;
}

function resolveFallbackDialogueRef(
  config: ModelConfig,
  projectLocalOnly: boolean,
): ModelRef | undefined {
  const dialogue = config.taskModels?.dialogue;
  if (dialogue) return { keyId: dialogue.keyId, modelId: dialogue.modelId };
  for (const key of config.keys) {
    if (key.decision || key.protocol === 'codex-cli') continue;
    if (projectLocalOnly && !isLocalModelRef(config, { keyId: key.id, modelId: '' })) continue;
    const first = key.models.find((m) => m.enabled !== false && m.capability === 'text');
    if (first) return { keyId: key.id, modelId: first.id };
  }
  return undefined;
}

export const ComposerModelMenu = memo(function ComposerModelMenu({
  modelConfig,
  agentMessages,
  disabled,
  onSetModelConfig,
  onLoadModelConfig,
  onOpenSettingsPresets,
  onNewConversation,
  projectLocalOnly = false,
  onSetProjectLocalOnly,
  t,
}: ComposerModelMenuProps) {
  const [open, setOpen] = useState(false);
  const [presets, setPresets] = useState<TaskPresetSummary[]>([]);
  const [presetsLoading, setPresetsLoading] = useState(false);
  const [applyingPreset, setApplyingPreset] = useState<string | null>(null);
  const [needsNewSessionNotice, setNeedsNewSessionNotice] = useState(false);

  const bridgeAuthorized = useAgyBridgeStore((s) => s.status?.state === 'ok');
  const showToast = useToastStore((s) => s.showToast);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPresetsLoading(true);
    void (async () => {
      try {
        const list = await listTaskPresets();
        if (!cancelled) setPresets(Array.isArray(list) ? list : []);
      } finally {
        if (!cancelled) setPresetsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  const dialogueSlot = modelConfig.taskModels?.dialogue;
  const effectiveRef = useMemo(
    () => resolveFallbackDialogueRef(modelConfig, projectLocalOnly),
    [modelConfig, projectLocalOnly],
  );
  const localOnlyBlocked = isLocalOnlyBlocked(modelConfig, effectiveRef, projectLocalOnly);
  const activeKeyProtocol = useMemo(
    () => resolveKeyProtocol(modelConfig, effectiveRef),
    [modelConfig, effectiveRef],
  );

  const modelOptions = useMemo(() => {
    const base = buildTaskModelOptions(modelConfig, t, bridgeAuthorized);
    if (dialogueSlot) {
      const currentVal = refValue(dialogueSlot);
      if (!base.some((o) => o.value === currentVal)) {
        return [staleOption(t, dialogueSlot), ...base];
      }
    }
    return base;
  }, [modelConfig, t, bridgeAuthorized, dialogueSlot]);
  const dialogueOptions = useMemo(
    () => orderDialogueOptions(modelOptions, modelConfig, projectLocalOnly),
    [modelOptions, modelConfig, projectLocalOnly],
  );

  const thinkingSlotTarget: SlotAssignment | undefined =
    dialogueSlot ??
    (effectiveRef ? { keyId: effectiveRef.keyId, modelId: effectiveRef.modelId } : undefined);
  const thinkingInfo = useMemo(
    () => slotThinkingInfo(thinkingSlotTarget, activeKeyProtocol),
    [thinkingSlotTarget, activeKeyProtocol],
  );
  const thinkingLevels = useMemo<readonly ('auto' | UnifiedLevel)[]>(() => {
    if (!thinkingInfo || !thinkingInfo.protocolSupported) return [];
    const allowed = thinkingInfo.levels.filter((lvl) => lvl !== 'off' || thinkingInfo.offLegal);
    return allowed.length > 0 ? ['auto', ...allowed] : [];
  }, [thinkingInfo]);

  const currentThinking: 'auto' | UnifiedLevel = useMemo(() => {
    if (!dialogueSlot?.thinking || dialogueSlot.thinking === 'auto') return 'auto';
    if (thinkingLevels.includes(dialogueSlot.thinking)) return dialogueSlot.thinking;
    return 'auto';
  }, [dialogueSlot?.thinking, thinkingLevels]);

  const hasAssistantHistory = useMemo(
    () => agentMessages.some((m) => m.role === 'assistant' && !m.childSource),
    [agentMessages],
  );

  const lastAssistantRef = useMemo<ModelRef | undefined>(() => {
    for (let i = agentMessages.length - 1; i >= 0; i -= 1) {
      const m = agentMessages[i];
      if (m.role === 'assistant' && !m.childSource && m.generatedBy) {
        return { keyId: m.generatedBy.keyId, modelId: m.generatedBy.modelId };
      }
    }
    return effectiveRef;
  }, [agentMessages, effectiveRef]);

  const checkCompatibilityAndWarn = useCallback(
    (nextRef: ModelRef | undefined) => {
      if (!nextRef) {
        setNeedsNewSessionNotice(false);
        return;
      }
      const prevRef = lastAssistantRef ?? effectiveRef;
      const compat = checkModelSwitchSessionCompatibility({
        hasAssistantHistory,
        previousProtocol: resolveKeyProtocol(modelConfig, prevRef),
        previousRef: prevRef,
        nextProtocol: resolveKeyProtocol(modelConfig, nextRef),
        nextRef,
      });
      if (!compat.compatible && compat.requiresNewSession) {
        setNeedsNewSessionNotice(true);
        showToast(t('agent.composerModelSwitchNeedsNewSession'), 'info', 5200);
      } else {
        setNeedsNewSessionNotice(false);
      }
    },
    [effectiveRef, hasAssistantHistory, lastAssistantRef, modelConfig, showToast, t],
  );

  const handleSelectModel = useCallback(
    (value: string) => {
      if (disabled) return;
      if (projectLocalOnly) {
        const requested = parseRefValue(value);
        if (!requested || !isLocalModelRef(modelConfig, requested)) return;
      }
      if (!value) {
        const nextTaskModels = removeTaskSlot(modelConfig.taskModels ?? {}, 'dialogue');
        setNeedsNewSessionNotice(false);
        void onSetModelConfig(withDialogueTaskModels(modelConfig, nextTaskModels));
        return;
      }
      const parsed = parseRefValue(value);
      if (!parsed) return;
      const prev = modelConfig.taskModels?.dialogue;
      const nextProtocol = resolveKeyProtocol(modelConfig, parsed);
      const nextInfo = slotThinkingInfo(
        { keyId: parsed.keyId, modelId: parsed.modelId },
        nextProtocol,
      );
      const preserveThinking =
        prev?.thinking &&
        prev.thinking !== 'auto' &&
        nextInfo?.protocolSupported &&
        nextInfo.levels.includes(prev.thinking) &&
        (prev.thinking !== 'off' || nextInfo.offLegal);

      const nextSlot: SlotAssignment = {
        keyId: parsed.keyId,
        modelId: parsed.modelId,
        // Always preserve the global fallback chain when switching primary dialogue model; local-only
        // filtering happens at dispatch. Never carry over the previous contextWindowTokens override.
        ...(prev?.fallbacks?.length ? { fallbacks: prev.fallbacks } : {}),
        ...(preserveThinking ? { thinking: prev.thinking } : {}),
      };

      checkCompatibilityAndWarn(parsed);
      void onSetModelConfig(
        withDialogueTaskModels(modelConfig, {
          ...(modelConfig.taskModels ?? {}),
          dialogue: nextSlot,
        }),
      );
    },
    [checkCompatibilityAndWarn, disabled, modelConfig, onSetModelConfig, projectLocalOnly],
  );

  const handleSelectThinking = useCallback(
    (level: 'auto' | UnifiedLevel) => {
      if (disabled || !effectiveRef || localOnlyBlocked) return;
      const prev = modelConfig.taskModels?.dialogue;
      const nextSlot: SlotAssignment = {
        keyId: prev?.keyId ?? effectiveRef.keyId,
        modelId: prev?.modelId ?? effectiveRef.modelId,
        ...(prev?.fallbacks?.length ? { fallbacks: prev.fallbacks } : {}),
        ...(prev?.contextWindowTokens !== undefined
          ? { contextWindowTokens: prev.contextWindowTokens }
          : {}),
        ...(level !== 'auto' ? { thinking: level } : {}),
      };
      void onSetModelConfig(
        withDialogueTaskModels(modelConfig, {
          ...(modelConfig.taskModels ?? {}),
          dialogue: nextSlot,
        }),
      );
    },
    [disabled, effectiveRef, localOnlyBlocked, modelConfig, onSetModelConfig],
  );

  const handleApplyPreset = useCallback(
    async (presetName: string) => {
      if (disabled || applyingPreset) return;
      if (projectLocalOnly && presets.find((p) => p.name === presetName)?.local !== true) return;
      setApplyingPreset(presetName);
      try {
        const res = await applyTaskPreset(presetName);
        if (res?.ok) {
          // CRITICAL: Only call loadModelConfig() after applying a preset (never setModelConfig),
          // so the backend-persisted `activePreset` marker is preserved intact.
          await onLoadModelConfig();
          showToast(t('agent.composerPresetApplied', { name: presetName }), 'success', 2800);
          setOpen(false);
        } else {
          showToast(t('agent.composerPresetApplyFailed'), 'error', 4200);
        }
      } finally {
        setApplyingPreset(null);
      }
    },
    [applyingPreset, disabled, onLoadModelConfig, presets, projectLocalOnly, showToast, t],
  );

  const primaryLabel = effectiveRef
    ? modelDisplayName(modelConfig, effectiveRef)
    : t('agent.modelAuto');

  const thinkingSubLabel =
    thinkingLevels.length > 0
      ? currentThinking === 'auto'
        ? t('settings.thinkingAuto')
        : t(THINKING_LEVEL_KEYS[currentThinking])
      : null;

  const activePreset = modelConfig.activePreset;
  const triggerTitle = [
    primaryLabel,
    thinkingSubLabel ? `${t('agent.composerThinkingLabel')}: ${thinkingSubLabel}` : '',
    activePreset ? `${t('agent.composerPresetsSection')}: ${activePreset}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const selectedValue = dialogueSlot ? refValue(dialogueSlot) : '';

  return (
    <Menu
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning={{
        position: 'above',
        align: 'start',
        offset: { mainAxis: 8 },
        autoSize: 'height',
        overflowBoundaryPadding: 12,
      }}
    >
      <MenuTrigger disableButtonEnhancement>
        <Button
          type="button"
          appearance="subtle"
          size="small"
          className="composer-model-trigger"
          disabled={disabled}
          title={triggerTitle}
          aria-label={t('agent.composerModelMenuAria', { model: primaryLabel })}
          data-active-preset={activePreset ?? ''}
        >
          <span className="composer-model-trigger-name">{primaryLabel}</span>
          {thinkingSubLabel && (
            <span className="composer-model-trigger-thinking">{thinkingSubLabel}</span>
          )}
          {activePreset && (
            <span
              className="composer-model-preset-badge"
              title={t('agent.composerActivePresetBadge', { name: activePreset })}
            >
              {activePreset}
            </span>
          )}
          <AgentFluentIcon name="expand_more" className="composer-model-trigger-chevron" />
        </Button>
      </MenuTrigger>

      <MenuPopover className="composer-model-popover">
        <div className="composer-model-popover-body">
          {needsNewSessionNotice && (
            <InlineNotice
              intent="warning"
              compact
              animated={false}
              className="composer-model-compat-notice"
              action={{
                label: t('agent.newConversation'),
                appearance: 'subtle',
                onClick: () => {
                  setNeedsNewSessionNotice(false);
                  setOpen(false);
                  onNewConversation();
                },
              }}
            >
              <span className="composer-model-compat-text">
                {t('agent.composerModelSwitchNeedsNewSession')}
              </span>
            </InlineNotice>
          )}

          {/* Upper Section: Leader dialogue model + inline thinking effort */}
          <div className="composer-model-section">
            <div className="composer-model-section-title">{t('agent.composerModelSection')}</div>
            <MenuList className="composer-model-list">
              <MenuItem
                className={`composer-model-item${selectedValue === '' ? ' is-selected' : ''}`}
                disabled={projectLocalOnly}
                title={projectLocalOnly ? t('agent.composerLocalAutoDisabled') : undefined}
                icon={
                  selectedValue === '' ? (
                    <AgentFluentIcon name="check" />
                  ) : (
                    <span className="composer-menu-check-spacer" />
                  )
                }
                onClick={() => handleSelectModel('')}
              >
                {t('agent.modelAuto')}
              </MenuItem>
              {dialogueOptions.map(({ option: opt, disabled: optionDisabled }) => {
                const isSelected = selectedValue === opt.value;
                return (
                  <MenuItem
                    key={opt.value}
                    className={`composer-model-item${isSelected ? ' is-selected' : ''}`}
                    disabled={optionDisabled}
                    title={optionDisabled ? t('agent.composerPresetNotLocal') : undefined}
                    icon={
                      isSelected ? (
                        <AgentFluentIcon name="check" />
                      ) : (
                        <span className="composer-menu-check-spacer" />
                      )
                    }
                    onClick={() => handleSelectModel(opt.value)}
                  >
                    {opt.label}
                    {optionDisabled ? ` · ${t('agent.composerPresetNotLocal')}` : ''}
                  </MenuItem>
                );
              })}
            </MenuList>

            {thinkingLevels.length > 0 && (
              <div
                className="composer-thinking-bar"
                role="group"
                aria-label={t('agent.composerThinkingLabel')}
                onClick={(e) => e.stopPropagation()}
              >
                <span className="composer-thinking-label">{t('agent.composerThinkingLabel')}</span>
                <div className="composer-thinking-pills">
                  {thinkingLevels.map((lvl) => {
                    const active = currentThinking === lvl;
                    const label =
                      lvl === 'auto' ? t('settings.thinkingAuto') : t(THINKING_LEVEL_KEYS[lvl]);
                    return (
                      <ToggleButton
                        key={lvl}
                        type="button"
                        size="small"
                        appearance="subtle"
                        checked={active}
                        className={`composer-thinking-pill${active ? ' is-active' : ''}`}
                        disabled={disabled || localOnlyBlocked}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSelectThinking(lvl);
                        }}
                      >
                        {label}
                      </ToggleButton>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <MenuDivider />

          <ComposerPresetSection
            t={t}
            presets={presets}
            presetsLoading={presetsLoading}
            activePreset={activePreset}
            disabled={disabled}
            applyingPreset={applyingPreset}
            projectLocalOnly={projectLocalOnly}
            onSetProjectLocalOnly={onSetProjectLocalOnly}
            onApplyPreset={(name) => void handleApplyPreset(name)}
            onManagePresets={() => {
              setOpen(false);
              onOpenSettingsPresets();
            }}
          />
        </div>
      </MenuPopover>
    </Menu>
  );
});

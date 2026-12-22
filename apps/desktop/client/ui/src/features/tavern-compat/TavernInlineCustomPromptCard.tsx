import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernTrackConfig,
} from '@closure/shared-contracts';
import {
  Button,
  Field,
  FluentIcon,
  Select,
  Switch,
  Textarea,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SettingsCard, SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { persistTavernScopedBindingPatch } from './tavernBindingOverrides';
import { TavernDisclaimerDialog } from './TavernDisclaimerDialog';

export interface TavernInlineCustomPromptCardProps {
  scope?: 'global' | 'project';
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  readOnlyLocked?: boolean;
  defaultExpanded?: boolean;
  includeAgySanitizeCard?: boolean;
}

export function TavernInlineCustomPromptCard({
  scope,
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  readOnlyLocked = false,
  defaultExpanded,
  includeAgySanitizeCard = true,
}: TavernInlineCustomPromptCardProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const globalBinding = useTavernCompatStore((s) => s.globalBinding);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const moduleUnlocked = useTavernCompatStore((s) => s.moduleUnlocked);
  const saveGlobalBinding = useTavernCompatStore((s) => s.saveGlobalBinding);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);
  const effectiveScope: 'global' | 'project' = projectPath ? (scope ?? 'project') : 'global';
  const activeBinding = effectiveScope === 'global' ? globalBinding : projectBinding;

  const enableSwitchId = useId();
  const roleSelectId = useId();
  const contentInputId = useId();
  const agySanitizeSwitchId = useId();

  const trackConfig = useMemo(
    () => resolveTavernTrackConfig(activeBinding, track),
    [activeBinding, track],
  );
  const savedInline = trackConfig.inlineCustomPrompt;
  const savedContent = savedInline?.content ?? '';
  const savedEnabled = Boolean(savedInline?.enabled);
  const savedRole: 'system' | 'user' = savedInline?.role === 'user' ? 'user' : 'system';
  const agySanitizeEnabled = trackConfig.agySanitizeJailbreakMarkers !== false;

  const [expanded, setExpanded] = useState<boolean>(
    defaultExpanded ?? Boolean(savedEnabled || savedContent.trim()),
  );
  const [draftEnabled, setDraftEnabled] = useState<boolean>(savedEnabled);
  const [draftRole, setDraftRole] = useState<'system' | 'user'>(savedRole);
  const [draftContent, setDraftContent] = useState<string>(savedContent);
  const [saving, setSaving] = useState(false);
  const [disclaimerOpen, setDisclaimerOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<{
    patch: Partial<TavernTrackConfig>;
    successToastKey?: string;
    successToastLevel?: 'success' | 'info';
  } | null>(null);

  const syncDraftFromSaved = useCallback(() => {
    const store = useTavernCompatStore.getState();
    const latest = resolveTavernTrackConfig(
      effectiveScope === 'global' ? store.globalBinding : store.projectBinding,
      track,
    ).inlineCustomPrompt;
    setDraftEnabled(Boolean(latest?.enabled));
    setDraftRole(latest?.role === 'user' ? 'user' : 'system');
    setDraftContent(latest?.content ?? '');
  }, [effectiveScope, track]);

  useEffect(() => {
    setDraftEnabled(savedEnabled);
    setDraftRole(savedRole);
    setDraftContent(savedContent);
  }, [savedContent, savedEnabled, savedRole]);

  const commitBindingPatch = useCallback(
    async (patch: Partial<TavernTrackConfig>): Promise<boolean> => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return false;
      }
      if (saving || readOnlyLocked) return false;
      return persistTavernScopedBindingPatch({
        scope: effectiveScope,
        projectPath,
        isSandboxShowcase,
        track,
        saveGlobalBinding,
        saveProjectBinding,
        setSaving,
        t,
        buildTrackPatch: () => patch,
      });
    },
    [
      effectiveScope,
      isSandboxShowcase,
      locale,
      projectPath,
      readOnlyLocked,
      saveGlobalBinding,
      saveProjectBinding,
      saving,
      t,
      track,
    ],
  );

  const commitPatchWithUnlockCheck = useCallback(
    async (
      patch: Partial<TavernTrackConfig>,
      toast?: { key: string; level: 'success' | 'info' },
    ): Promise<'saved' | 'pending_disclaimer' | 'failed'> => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(locale);
        return 'failed';
      }
      if (readOnlyLocked) return 'failed';
      if (!useTavernCompatStore.getState().moduleUnlocked) {
        setPendingAction({
          patch,
          ...(toast ? { successToastKey: toast.key, successToastLevel: toast.level } : {}),
        });
        setDisclaimerOpen(true);
        return 'pending_disclaimer';
      }
      const ok = await commitBindingPatch(patch);
      if (ok && toast) {
        showAppToast({ level: toast.level, message: t(toast.key) });
      }
      return ok ? 'saved' : 'failed';
    },
    [commitBindingPatch, isSandboxShowcase, locale, readOnlyLocked, t],
  );

  const controlsDisabled = isSandboxShowcase || readOnlyLocked || saving;
  const isDirty =
    draftEnabled !== savedEnabled || draftRole !== savedRole || draftContent !== savedContent;
  const charCount = draftContent.trim().length;

  const statusText =
    savedEnabled && savedContent.trim()
      ? t('tavernCompat.inlinePrompt.statusActive', { chars: savedContent.trim().length })
      : t('tavernCompat.inlinePrompt.statusBlank');

  const handleToggleEnabled = useCallback(
    async (checked: boolean) => {
      setDraftEnabled(checked);
      const status = await commitPatchWithUnlockCheck({
        inlineCustomPrompt: {
          enabled: checked,
          content: draftContent,
          role: draftRole,
        },
      });
      if (status === 'failed') syncDraftFromSaved();
    },
    [commitPatchWithUnlockCheck, draftContent, draftRole, syncDraftFromSaved],
  );

  const handleSave = useCallback(async () => {
    const status = await commitPatchWithUnlockCheck(
      {
        inlineCustomPrompt: {
          enabled: draftEnabled,
          content: draftContent,
          role: draftRole,
        },
      },
      { key: 'tavernCompat.inlinePrompt.savedToast', level: 'success' },
    );
    if (status === 'failed') syncDraftFromSaved();
  }, [commitPatchWithUnlockCheck, draftContent, draftEnabled, draftRole, syncDraftFromSaved]);

  const handleClear = useCallback(async () => {
    setDraftContent('');
    setDraftEnabled(false);
    const status = await commitPatchWithUnlockCheck(
      {
        inlineCustomPrompt: {
          enabled: false,
          content: '',
          role: draftRole,
        },
      },
      { key: 'tavernCompat.inlinePrompt.clearedToast', level: 'info' },
    );
    if (status === 'failed') syncDraftFromSaved();
  }, [commitPatchWithUnlockCheck, draftRole, syncDraftFromSaved]);

  return (
    <div className="closure-stack">
      <SettingsExpander
        expanded={expanded}
        onExpandedChange={setExpanded}
        keepMounted
        icon={<FluentIcon name="edit" />}
        header={t('tavernCompat.inlinePrompt.cardTitle')}
        description={`${t(effectiveScope === 'global' ? 'tavernCompat.inlinePrompt.cardDescGlobal' : 'tavernCompat.inlinePrompt.cardDesc')} · ${statusText}`}
        data-testid="tavern-inline-custom-prompt-card"
        action={
          <Switch
            id={enableSwitchId}
            checked={draftEnabled}
            disabled={controlsDisabled}
            aria-label={t('tavernCompat.inlinePrompt.enableLabel')}
            data-testid="tavern-inline-custom-prompt-switch"
            onChange={(_, data) => {
              if (data.checked && !expanded) setExpanded(true);
              void handleToggleEnabled(data.checked);
            }}
          />
        }
      >
        <div className="closure-stack--sm">
          <InlineNotice
            intent={moduleUnlocked ? 'neutral' : 'warning'}
            iconName="shield"
            compact
            animated={false}
            data-testid="tavern-inline-prompt-disclaimer-notice"
            action={
              !moduleUnlocked
                ? {
                    label: t('tavernCompat.disclaimer.confirmUnlock'),
                    onClick: () => setDisclaimerOpen(true),
                    disabled: isSandboxShowcase,
                    'data-testid': 'tavern-inline-prompt-unlock-btn',
                  }
                : undefined
            }
          >
            {`${t('tavernCompat.disclaimer.bulletNoBundled')} ${t('tavernCompat.disclaimer.bulletUserRisk')}`}
          </InlineNotice>

          <div className="tavern-inline-prompt-controls">
            <Field label={t('tavernCompat.inlinePrompt.roleLabel')}>
              <Select
                id={roleSelectId}
                size="small"
                value={draftRole}
                disabled={controlsDisabled}
                data-testid="tavern-inline-custom-prompt-role"
                onChange={(_, data) => setDraftRole(data.value === 'user' ? 'user' : 'system')}
              >
                <option value="system">{t('tavernCompat.presets.roleSystem')}</option>
                <option value="user">{t('tavernCompat.presets.roleUser')}</option>
              </Select>
            </Field>
            <div className="closure-row--tight tavern-inline-prompt-actions">
              <Button
                appearance="primary"
                size="small"
                disabled={controlsDisabled || !isDirty}
                data-testid="tavern-inline-custom-prompt-save-btn"
                onClick={() => void handleSave()}
              >
                {t('tavernCompat.inlinePrompt.saveBtn')}
              </Button>
              <Button
                appearance="subtle"
                size="small"
                disabled={controlsDisabled || (charCount === 0 && !savedEnabled && !draftEnabled)}
                data-testid="tavern-inline-custom-prompt-clear-btn"
                onClick={() => void handleClear()}
              >
                {t('tavernCompat.inlinePrompt.clearBtn')}
              </Button>
            </div>
          </div>

          <Field
            label={t('tavernCompat.inlinePrompt.contentLabel')}
            hint={t('tavernCompat.inlinePrompt.helperNote')}
          >
            <Textarea
              id={contentInputId}
              className="tavern-mono-textarea"
              rows={4}
              resize="vertical"
              value={draftContent}
              disabled={controlsDisabled}
              data-testid="tavern-inline-custom-prompt-textarea"
              onChange={(_, data) => setDraftContent(data.value)}
            />
          </Field>
        </div>
      </SettingsExpander>

      {includeAgySanitizeCard ? (
        <SettingsCard
          icon={<FluentIcon name="shield" />}
          header={t('tavernCompat.inlinePrompt.agySanitizeTitle')}
          description={t('tavernCompat.inlinePrompt.agySanitizeDesc')}
          labelFor={agySanitizeSwitchId}
          disabled={controlsDisabled}
          action={
            <Switch
              id={agySanitizeSwitchId}
              checked={agySanitizeEnabled}
              disabled={controlsDisabled}
              data-testid="tavern-agy-soft-sanitize-switch"
              onChange={(_, data) => {
                void commitPatchWithUnlockCheck({ agySanitizeJailbreakMarkers: data.checked });
              }}
            />
          }
        />
      ) : null}

      <TavernDisclaimerDialog
        open={disclaimerOpen}
        scope="module_unlock"
        onCancel={() => {
          setDisclaimerOpen(false);
          setPendingAction(null);
          syncDraftFromSaved();
        }}
        onAccepted={() => {
          setDisclaimerOpen(false);
          const action = pendingAction;
          setPendingAction(null);
          if (action) {
            void commitBindingPatch(action.patch).then((ok) => {
              if (ok && action.successToastKey) {
                showAppToast({
                  level: action.successToastLevel ?? 'success',
                  message: t(action.successToastKey),
                });
              } else if (!ok) {
                syncDraftFromSaved();
              }
            });
          }
        }}
      />
    </div>
  );
}

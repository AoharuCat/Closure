import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  resolveEnhancedGenerationForTrack,
  resolveTavernTrackConfig,
  type TavernSceneKey,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuGroup,
  MenuGroupHeader,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Spinner,
  Tooltip,
  type MenuProps,
} from '../../shared/components/fluent';
import { resolveProjectEnhancedPolicyTrack } from '../../shared/components/enhanced/enhancedGoalState';
import { showAppToast } from '../../shared/components/shells';
import { tavernTriggerButton } from '../../shared/api/tavernCompatApi';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { isSameCanonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { requestEnhancedGenerationFocus } from '../model-settings/rolesModel';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { getTavernErrorMessage } from './tavernCompatI18n';

export interface TavernScriptButtonsMenuProps {
  projectPath: string | null;
  scene: TavernSceneKey;
  sessionId?: string | null;
  positioning?: MenuProps['positioning'];
  /** `'icon'` for narrow ComposerFooterBar (28x28), `'toolbar'` for WritingPage viewbar. */
  variant?: 'icon' | 'toolbar';
}

/**
 * Silent-by-Default creation-area extension menu for active tavern script buttons.
 * Returns `null` (0 DOM nodes) whenever project is closed, showcase `00000`, track is disabled,
 * or there are 0 visible registered script buttons.
 */
export function TavernScriptButtonsMenu({
  projectPath,
  scene,
  sessionId,
  positioning = 'above-end',
  variant = 'icon',
}: TavernScriptButtonsMenuProps) {
  const currentProject = useAppStore((s) => s.currentProject);
  const projectOpenEpoch = useAppStore((s) => s.projectOpenEpoch);
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const modelConfig = useAppStore((s) => s.modelConfig);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const { t } = useI18n(resolvedLocale);

  const boundProjectPath = useTavernCompatStore((s) => s.boundProjectPath);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const bindingLoading = useTavernCompatStore((s) => s.bindingLoading);
  const activeScriptButtons = useTavernCompatStore((s) => s.activeScriptButtons);
  const loadProjectBinding = useTavernCompatStore((s) => s.loadProjectBinding);
  const loadScriptButtons = useTavernCompatStore((s) => s.loadScriptButtons);

  const [triggeringKey, setTriggeringKey] = useState<string | null>(null);

  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const policyTrack = useMemo(
    () =>
      resolveProjectEnhancedPolicyTrack(
        currentProject as Parameters<typeof resolveProjectEnhancedPolicyTrack>[0],
        projectWritingRulesByPath,
      ),
    [currentProject, projectWritingRulesByPath],
  );

  const resolvedEnhanced = useMemo(
    () =>
      modelConfig?.enhancedGeneration
        ? resolveEnhancedGenerationForTrack(modelConfig.enhancedGeneration, policyTrack)
        : undefined,
    [modelConfig?.enhancedGeneration, policyTrack],
  );

  const matchedBinding =
    projectPath && isSameCanonicalProjectPath(boundProjectPath, projectPath)
      ? projectBinding
      : null;

  // Hydrate binding once per opened non-showcase project (deduped across dual toolbar mounts).
  useEffect(() => {
    if (!projectPath || isSandboxShowcase || bindingLoading) return;
    if (isSameCanonicalProjectPath(boundProjectPath, projectPath)) return;
    void loadProjectBinding(projectPath);
  }, [
    bindingLoading,
    boundProjectPath,
    isSandboxShowcase,
    loadProjectBinding,
    projectOpenEpoch,
    projectPath,
  ]);

  const trackEnabled = useMemo(() => {
    if (!projectPath || isSandboxShowcase || !matchedBinding) return false;
    const trackCfg = resolveTavernTrackConfig(matchedBinding, policyTrack);
    if (!trackCfg.enabled) return false;
    return (
      resolvedEnhanced?.executionMode === 'tavern-compat' ||
      trackCfg.activationPolicy === 'always_on'
    );
  }, [
    isSandboxShowcase,
    matchedBinding,
    policyTrack,
    projectPath,
    resolvedEnhanced?.executionMode,
  ]);

  // Fetch initial script buttons once when enabled; subsequent updates arrive via push events.
  useEffect(() => {
    if (!projectPath || !trackEnabled) return;
    void loadScriptButtons(projectPath);
  }, [loadScriptButtons, projectOpenEpoch, projectPath, trackEnabled]);

  const visibleGroups = useMemo(
    () =>
      activeScriptButtons
        .map((group) => ({
          ...group,
          buttons: group.buttons.filter((item) => item.visible === true),
        }))
        .filter((group) => group.buttons.length > 0),
    [activeScriptButtons],
  );

  const handleTrigger = useCallback(
    async (scriptId: string, buttonName: string) => {
      if (!projectPath || triggeringKey !== null) return;
      const key = `${scriptId}::${buttonName}`;
      setTriggeringKey(key);
      try {
        const result = await tavernTriggerButton({
          projectPath,
          scriptId,
          buttonName,
          scene,
          ...(sessionId ? { sessionId } : {}),
        });
        if (!result.ok) {
          showAppToast({
            level: 'error',
            message: getTavernErrorMessage(t, result.code, result.error),
          });
        }
      } finally {
        setTriggeringKey(null);
      }
    },
    [projectPath, scene, sessionId, t, triggeringKey],
  );

  const handleManageScripts = useCallback(() => {
    requestEnhancedGenerationFocus();
    openSettingsSection('agent');
  }, [openSettingsSection]);

  // Strict Silent-by-Default gate: render 0 DOM nodes unless active & buttons exist.
  if (!trackEnabled || visibleGroups.length === 0) {
    return null;
  }

  const busy = triggeringKey !== null;
  const tooltipLabel = t('tavernCompat.toolbar.triggerTooltip');
  const triggerLabel = t('tavernCompat.toolbar.triggerLabel');

  return (
    <Menu positioning={positioning}>
      <MenuTrigger disableButtonEnhancement>
        {(triggerProps) =>
          variant === 'toolbar' ? (
            <Tooltip label={tooltipLabel}>
              <Button
                {...triggerProps}
                type="button"
                appearance="subtle"
                size="small"
                className="writing-viewbar-sources-btn"
                aria-label={triggerLabel}
                disabled={busy}
                data-testid="tavern-script-buttons-trigger"
              >
                {busy ? (
                  <Spinner size="extra-tiny" aria-hidden="true" />
                ) : (
                  <FluentIcon name="flash" width={14} height={14} />
                )}
                <span className="writing-viewbar-btn-label">{triggerLabel}</span>
              </Button>
            </Tooltip>
          ) : (
            <Tooltip label={tooltipLabel}>
              <Button
                {...triggerProps}
                type="button"
                appearance="subtle"
                size="small"
                className="composer-quick-btn"
                aria-label={triggerLabel}
                disabled={busy}
                data-testid="tavern-script-buttons-trigger"
                icon={busy ? <Spinner size="extra-tiny" /> : <FluentIcon name="flash" />}
              />
            </Tooltip>
          )
        }
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          {visibleGroups.map((group) => (
            <MenuGroup key={group.scriptId}>
              <MenuGroupHeader>{group.scriptName}</MenuGroupHeader>
              {group.buttons.map((item) => (
                <MenuItem
                  key={`${group.scriptId}::${item.name}`}
                  disabled={busy}
                  data-testid={`tavern-script-btn-${group.scriptId}-${item.name}`}
                  onClick={() => void handleTrigger(group.scriptId, item.name)}
                >
                  {item.name}
                </MenuItem>
              ))}
            </MenuGroup>
          ))}
          <MenuDivider />
          <MenuItem
            icon={<FluentIcon name="settings" />}
            data-testid="tavern-script-manage-item"
            onClick={handleManageScripts}
          >
            {t('tavernCompat.toolbar.manageScriptsItem')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

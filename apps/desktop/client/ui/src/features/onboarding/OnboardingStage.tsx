import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  OBSERVABILITY_POLICY_VERSION,
  ONBOARDING_V3_VERSION,
  buildCompletedOnboardingProgress,
  buildInProgressOnboardingProgress,
  buildWhatsNewSeenProgress,
  type GuideSectionId,
  type OnboardingModalMode,
} from '@closure/shared-contracts';
import logoUrl from '../../assets/logo.png';
import { dispatchOnboardingAction } from '../../shared/api/onboarding';
import { canUseObservability } from '../../shared/api/observability';
import {
  Button,
  Dialog,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Spinner,
} from '../../shared/components/fluent';
import { PanelError } from '../../shared/components/panel';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import {
  LOCALE_REGISTRY,
  detectSystemLocale,
  getLocaleMeta,
  normalizeLocaleTag,
  useI18n,
} from '../../shared/i18n/useI18n';
import { useAgyBridgeStore } from '../../shared/store/agyBridgeStore';
import { hasUserConfiguredModelKeys } from '../../shared/model/antigravityAutoProvisionState';
import { useAppStore } from '../../shared/store/appStore';
import { isRealUserProject } from '../../shared/store/settingsSlice';
import { useModalStackRegistration, useModalStackStore } from '../../shared/store/modalStackStore';
import { useToastStore } from '../../shared/store/toastStore';
import type { SettingsSection, SettingsSectionAnchor } from '../../shared/store/panelsSlice';
import type { LocaleSetting } from '../../shared/store/types';
import { useTourStore } from '../tour/tourStore';
import { deriveGuideReadiness } from './readiness';
import { Step1AppearancePersona } from './steps/Step1AppearancePersona';
import { Step2ModelConnect, deriveModelReadinessSummary } from './steps/Step2ModelConnect';
import { Step3FeatureShowcase } from './steps/Step3FeatureShowcase';
import { Step4LaunchShowcase } from './steps/Step4LaunchShowcase';
import { useGuideOwners } from './useGuideOwners';
import './OnboardingStage.css';

const TOTAL_STEPS = 4;

function stepFromGuideSection(section: GuideSectionId): number {
  switch (section) {
    case 'preferences':
      return 1;
    case 'connections':
      return 2;
    case 'resources':
    case 'images':
      return 3;
    case 'features':
      return 4;
  }
}

function clampWizardStep(step: number | undefined): number {
  if (!step || !Number.isFinite(step)) return 1;
  return Math.min(TOTAL_STEPS, Math.max(1, Math.round(step)));
}

export function OnboardingStage() {
  const localeSetting = useAppStore((s) => s.locale);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const setLocale = useAppStore((s) => s.setLocale);
  const theme = useAppStore((s) => s.theme);
  const themePalette = useAppStore((s) => s.themePalette);
  const modelConfig = useAppStore((s) => s.modelConfig);
  const currentProject = useAppStore((s) => s.currentProject);
  const recentProjects = useAppStore((s) => s.recentProjects);
  const loadModelConfig = useAppStore((s) => s.loadModelConfig);
  const open = useAppStore((s) => s.guideOpen);
  const modalMode = useAppStore((s) => s.onboardingModalMode);
  const openGuide = useAppStore((s) => s.openGuide);
  const reopenFullOnboarding = useAppStore((s) => s.reopenFullOnboarding);
  const dismissWhatsNewGuide = useAppStore((s) => s.dismissWhatsNewGuide);
  const skipOnboarding = useAppStore((s) => s.skipOnboarding);
  const resolveAutoOnboardingMode = useAppStore((s) => s.resolveAutoOnboardingMode);
  const closeGuide = useAppStore((s) => s.closeGuide);
  const guideSection = useAppStore((s) => s.guideSection);
  const preferencesPresence = useAppStore((s) => s.preferencesPresence);
  const preferencesReadState = useAppStore((s) => s.preferencesReadState);
  const loadUserPreferences = useAppStore((s) => s.loadUserPreferences);
  const onboarding = useAppStore((s) => s.onboarding);
  const persistOnboarding = useAppStore((s) => s.persistOnboarding);
  const paletteOpen = useAppStore((s) => s.paletteOpen);
  const settingsOpen = useAppStore((s) => s.settingsDialogOpen);
  const aboutOpen = useAppStore((s) => s.aboutDialogOpen);
  const newProjectOpen = useAppStore((s) => s.newProjectDialogOpen);
  const observabilitySnapshot = useAppStore((s) => s.observabilitySnapshot);
  const runObservabilityCommand = useAppStore((s) => s.runObservabilityCommand);

  const { t } = useI18n(resolvedLocale);
  const stackPriority = modalMode === 'whats-new' ? 'announcement' : 'onboarding';
  const suppressedByModalStack = useModalStackStore((s) =>
    s.hasHigherPriorityThan(stackPriority, 'onboarding-stage'),
  );
  const [externalDialogOpen, setExternalDialogOpen] = useState(false);

  // Detect external dialogs/drawers (e.g. CardSchemaDrawer) not registered directly
  // in modalStackStore so non-blocking WhatsNew yields cleanly instead of covering them (M-P1-16).
  useEffect(() => {
    if (!open || typeof document === 'undefined') {
      setExternalDialogOpen(false);
      return;
    }
    const checkExternalDialogs = () => {
      const nodes = document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]');
      let found = false;
      for (const node of nodes) {
        if (node.hasAttribute('data-onboarding-mode')) continue;
        if (node.getAttribute('aria-hidden') === 'true' || node.hidden) continue;
        found = true;
        break;
      }
      setExternalDialogOpen(found);
    };
    checkExternalDialogs();
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(checkExternalDialogs);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'aria-hidden', 'hidden'],
    });
    return () => observer.disconnect();
  }, [open]);

  const visible =
    open &&
    !paletteOpen &&
    !settingsOpen &&
    !newProjectOpen &&
    !aboutOpen &&
    !suppressedByModalStack &&
    !(modalMode === 'whats-new' && externalDialogOpen);

  useModalStackRegistration(
    'onboarding-stage',
    open,
    stackPriority,
    modalMode === 'whats-new' ? closeGuide : undefined,
  );

  // Signal to ProjectsWelcome to softly fade out its background secondary onboarding
  // buttons while OnboardingStage is visible (prevents Step 1 edge slicing the gear icon, M-P2-22).
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (visible) {
      document.documentElement.dataset.onboardingOpen = 'true';
    } else {
      delete document.documentElement.dataset.onboardingOpen;
    }
    return () => {
      delete document.documentElement.dataset.onboardingOpen;
    };
  }, [visible]);

  const motion = useDialogMotion(visible);
  const titleId = useId();
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const [currentStep, setCurrentStep] = useState<number>(() => {
    if (
      onboarding?.contentVersion === ONBOARDING_V3_VERSION &&
      onboarding.status === 'in-progress' &&
      onboarding.wizardStep
    ) {
      return clampWizardStep(onboarding.wizardStep);
    }
    return stepFromGuideSection(guideSection);
  });

  const [refresh, setRefresh] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [launchingShowcase, setLaunchingShowcase] = useState(false);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [localeMenuOpen, setLocaleMenuOpen] = useState(false);

  useEffect(() => {
    if (!visible) setLocaleMenuOpen(false);
  }, [visible]);

  const step1ConfirmedRef = useRef(false);
  const savingRef = useRef(false);
  const userInteractedRef = useRef(false);
  const autoOpenedSignatureRef = useRef<string | null>(null);
  const lastAutoOpenedModeRef = useRef<OnboardingModalMode | null>(null);
  const prevOpenRef = useRef<boolean>(open);
  const prevModeRef = useRef<OnboardingModalMode>(modalMode);
  const prevSettingsOpenRef = useRef<boolean>(settingsOpen);
  const prevSectionRef = useRef<GuideSectionId>(guideSection);

  const hasUserHistoryForOnboarding = useMemo(() => {
    const hasProject =
      isRealUserProject(currentProject) ||
      recentProjects.some((project) => isRealUserProject(project));
    return hasProject || hasUserConfiguredModelKeys(modelConfig);
  }, [currentProject, modelConfig, recentProjects]);

  // 1. Deterministic v3 auto-open (new user -> 'full' 4-step; legacy upgraded -> one-time 'whats-new')
  useEffect(() => {
    const autoMode = resolveAutoOnboardingMode();
    if (!autoMode) {
      autoOpenedSignatureRef.current = null;
      lastAutoOpenedModeRef.current = null;
      return;
    }
    if (paletteOpen) return;

    const signature = [
      autoMode,
      onboarding?.contentVersion ?? 'none',
      onboarding?.status ?? 'none',
      onboarding?.whatsNewSeenVersion ?? 'none',
      preferencesPresence,
      hasUserHistoryForOnboarding ? 'user-history' : 'fresh',
    ].join(':');
    if (autoOpenedSignatureRef.current === signature) return;
    autoOpenedSignatureRef.current = signature;

    if (!open) {
      lastAutoOpenedModeRef.current = autoMode;
      userInteractedRef.current = false;
      openGuide(autoMode);
    } else if (
      autoMode === 'whats-new' &&
      modalMode === 'full' &&
      lastAutoOpenedModeRef.current === 'full' &&
      !userInteractedRef.current
    ) {
      // Model config or project list settled right after preferences for an existing user without a prefs file:
      // seamlessly switch to one-time 'whats-new' before user interaction.
      lastAutoOpenedModeRef.current = 'whats-new';
      openGuide('whats-new');
    }
  }, [
    hasUserHistoryForOnboarding,
    modalMode,
    onboarding,
    open,
    openGuide,
    paletteOpen,
    preferencesPresence,
    preferencesReadState,
    resolveAutoOnboardingMode,
  ]);

  // 2. Defensive bidirectional anti-overlap guard when guideOpen flips directly in tests
  useEffect(() => {
    if (open && useTourStore.getState().active) {
      useTourStore.getState().skipTour();
    }
  }, [open]);

  // 3. Sync step on fresh open, mode switch, or explicit guideSection change
  useEffect(() => {
    const openedNow = open && !prevOpenRef.current;
    const modeChangedWhileOpen = open && modalMode !== prevModeRef.current;
    const sectionChangedWhileOpen = open && guideSection !== prevSectionRef.current;
    prevOpenRef.current = open;
    prevModeRef.current = modalMode;
    prevSectionRef.current = guideSection;

    if (openedNow || modeChangedWhileOpen) {
      setSaveFailed(false);
      setLaunchError(null);
      setLaunchingShowcase(false);
      if (modalMode === 'full') {
        if (
          guideSection === 'preferences' &&
          onboarding?.contentVersion === ONBOARDING_V3_VERSION &&
          onboarding.status === 'in-progress' &&
          onboarding.wizardStep
        ) {
          setCurrentStep(clampWizardStep(onboarding.wizardStep));
        } else {
          setCurrentStep(stepFromGuideSection(guideSection));
        }
      }
    } else if (sectionChangedWhileOpen && modalMode === 'full') {
      setCurrentStep(stepFromGuideSection(guideSection));
    }
  }, [guideSection, modalMode, onboarding, open]);

  // 4. Refresh owners and modelConfig automatically when returning from SettingsDialog
  useEffect(() => {
    const wasSettingsOpen = prevSettingsOpenRef.current;
    prevSettingsOpenRef.current = settingsOpen;
    if (wasSettingsOpen && !settingsOpen && open) {
      setRefresh((v) => v + 1);
      void loadModelConfig();
      const desktop = typeof window !== 'undefined' ? window.closureDesktop : undefined;
      if (typeof desktop?.models?.agyBridgeStatus === 'function') {
        void useAgyBridgeStore.getState().refreshStatus();
      }
      if (typeof desktop?.models?.getCliBridgeConsent === 'function') {
        void useAgyBridgeStore.getState().refreshCliStatus('claude-code-cli');
      }
    }
  }, [loadModelConfig, open, settingsOpen]);

  // 5. Hydrate observability snapshot when full mode opens (needed for Step 1 privacy switch)
  useEffect(() => {
    if (!visible || modalMode !== 'full') return;
    if (canUseObservability() && !observabilitySnapshot) {
      void useAppStore.getState().refreshObservability();
    }
  }, [modalMode, observabilitySnapshot, visible]);

  // 6. Scroll body back to top when switching steps
  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [currentStep, modalMode, visible]);

  const owners = useGuideOwners(visible && modalMode === 'full', refresh);
  const readiness = useMemo(() => deriveGuideReadiness(owners), [owners]);
  const byId = useMemo(() => new Map(readiness.map((row) => [row.id, row])), [readiness]);

  const modelSummary = useMemo(
    () => deriveModelReadinessSummary(byId, modelConfig),
    [byId, modelConfig],
  );

  const acknowledgePrivacyNoticeIfNeeded = useCallback(async () => {
    if (!canUseObservability()) return;
    const snap = useAppStore.getState().observabilitySnapshot;
    if (!snap?.noticeRequired) return;
    try {
      await runObservabilityCommand({
        type: 'acknowledge-notice',
        policyVersion: OBSERVABILITY_POLICY_VERSION,
      });
    } catch {
      // Non-blocking: workbench NoticeBar remains as fallback if IPC fails
    }
  }, [runObservabilityCommand]);

  const handleRefreshOwners = useCallback(() => {
    setRefresh((v) => v + 1);
    void loadModelConfig();
    const desktop = typeof window !== 'undefined' ? window.closureDesktop : undefined;
    if (typeof desktop?.models?.agyBridgeStatus === 'function') {
      void useAgyBridgeStore.getState().refreshStatus();
    }
    if (typeof desktop?.models?.getCliBridgeConsent === 'function') {
      void useAgyBridgeStore.getState().refreshCliStatus('claude-code-cli');
    }
  }, [loadModelConfig]);

  const handleStepSelect = useCallback(
    (targetStep: number) => {
      if (launchingShowcase) return;
      const clamped = clampWizardStep(targetStep);
      if (clamped === currentStep) return;
      userInteractedRef.current = true;
      setLaunchError(null);
      if (currentStep === 1 && clamped > 1) {
        step1ConfirmedRef.current = true;
        void acknowledgePrivacyNoticeIfNeeded();
      }
      setCurrentStep(clamped);
      if (preferencesReadState === 'available') {
        const next = buildInProgressOnboardingProgress(onboarding, clamped, ONBOARDING_V3_VERSION);
        void persistOnboarding(next).catch(() => {
          setSaveFailed(true);
        });
      }
    },
    [
      acknowledgePrivacyNoticeIfNeeded,
      currentStep,
      launchingShowcase,
      onboarding,
      persistOnboarding,
      preferencesReadState,
    ],
  );

  const handleSkipDirect = useCallback(async () => {
    if (savingRef.current || launchingShowcase) return;
    userInteractedRef.current = true;
    if (preferencesReadState !== 'available') {
      closeGuide();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      await skipOnboarding(currentStep);
    } catch {
      setSaveFailed(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [closeGuide, currentStep, launchingShowcase, preferencesReadState, skipOnboarding]);

  const handleDismissWhatsNew = useCallback(async () => {
    if (savingRef.current || launchingShowcase) return;
    userInteractedRef.current = true;
    if (preferencesReadState !== 'available') {
      closeGuide();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      await dismissWhatsNewGuide();
    } catch {
      setSaveFailed(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [closeGuide, dismissWhatsNewGuide, launchingShowcase, preferencesReadState]);

  const handleLaunchShowcase = useCallback(async () => {
    if (savingRef.current || launchingShowcase) return;
    userInteractedRef.current = true;
    savingRef.current = true;
    setLaunchingShowcase(true);
    setSaveFailed(false);
    setLaunchError(null);
    try {
      // Start the showcase sandbox first and keep the modal open in loading state until confirmed.
      // Never prematurely persist completion / whatsNewSeenVersion if showcase launch fails.
      const launchPromise = useTourStore.getState().openShowcaseAndStartTour();
      dispatchOnboardingAction({ type: 'start-showcase-tour' });
      const opened = await launchPromise;
      if (!opened) {
        setLaunchError(t('guide.v3.step4.launchFailed'));
        return;
      }

      if (preferencesReadState === 'available') {
        const latestOnboarding = useAppStore.getState().onboarding ?? onboarding;
        const nextProgress =
          modalMode === 'whats-new'
            ? buildWhatsNewSeenProgress(latestOnboarding, ONBOARDING_V3_VERSION)
            : buildCompletedOnboardingProgress(
                latestOnboarding,
                TOTAL_STEPS,
                ONBOARDING_V3_VERSION,
              );
        try {
          await persistOnboarding(nextProgress);
        } catch {
          setSaveFailed(true);
          if (!useAppStore.getState().guideOpen) {
            useToastStore.getState().showToast(t('guide.saveFailed'), 'error');
          }
          return;
        }
      }

      if (modalMode === 'full') {
        step1ConfirmedRef.current = true;
        await acknowledgePrivacyNoticeIfNeeded();
      }

      if (useAppStore.getState().guideOpen) {
        closeGuide();
      }
    } finally {
      savingRef.current = false;
      setLaunchingShowcase(false);
    }
  }, [
    acknowledgePrivacyNoticeIfNeeded,
    closeGuide,
    launchingShowcase,
    modalMode,
    onboarding,
    persistOnboarding,
    preferencesReadState,
    t,
  ]);

  const handleCreateFirstProject = useCallback(async () => {
    if (savingRef.current || launchingShowcase) return;
    userInteractedRef.current = true;
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      if (preferencesReadState === 'available') {
        const next = buildCompletedOnboardingProgress(
          onboarding,
          TOTAL_STEPS,
          ONBOARDING_V3_VERSION,
        );
        await persistOnboarding(next);
      }
      step1ConfirmedRef.current = true;
      await acknowledgePrivacyNoticeIfNeeded();
      closeGuide();
      dispatchOnboardingAction({ type: 'open-new-project' });
      useAppStore.getState().setNewProjectDialogOpen(true);
    } catch {
      setSaveFailed(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    acknowledgePrivacyNoticeIfNeeded,
    closeGuide,
    launchingShowcase,
    onboarding,
    persistOnboarding,
    preferencesReadState,
  ]);

  const handleBrowseShelf = useCallback(async () => {
    if (savingRef.current || launchingShowcase) return;
    userInteractedRef.current = true;
    savingRef.current = true;
    setSaving(true);
    setSaveFailed(false);
    try {
      if (preferencesReadState === 'available') {
        const next = buildCompletedOnboardingProgress(
          onboarding,
          TOTAL_STEPS,
          ONBOARDING_V3_VERSION,
        );
        await persistOnboarding(next);
      }
      step1ConfirmedRef.current = true;
      await acknowledgePrivacyNoticeIfNeeded();
      closeGuide();
    } catch {
      setSaveFailed(true);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [
    acknowledgePrivacyNoticeIfNeeded,
    closeGuide,
    launchingShowcase,
    onboarding,
    persistOnboarding,
    preferencesReadState,
  ]);

  const handleOpenSettings = useCallback(
    (section: SettingsSection, anchor?: SettingsSectionAnchor) => {
      userInteractedRef.current = true;
      useAppStore.getState().openSettingsSection(section, anchor);
    },
    [],
  );

  const handleSwitchToFullWizard = useCallback(() => {
    if (launchingShowcase) return;
    userInteractedRef.current = true;
    setLaunchError(null);
    setSaveFailed(false);
    setCurrentStep(1);
    reopenFullOnboarding('preferences');
  }, [launchingShowcase, reopenFullOnboarding]);

  const stepLabels = useMemo(
    () => [
      t('guide.v3.header.steps.step1'),
      t('guide.v3.header.steps.step2'),
      t('guide.v3.header.steps.step3'),
      t('guide.v3.header.steps.step4'),
    ],
    [t],
  );

  const themeLabel =
    theme === 'light'
      ? t('guide.v3.step1.themeLight')
      : theme === 'dark'
        ? t('guide.v3.step1.themeDark')
        : t('guide.v3.step1.themeSystem');

  const paletteLabel =
    themePalette === 'sakura'
      ? t('guide.v3.step1.paletteSakura')
      : themePalette === 'skyline'
        ? t('guide.v3.step1.paletteSkyline')
        : t('guide.v3.step1.paletteSerene');

  const appearanceLabel = t('guide.v3.step4.pillAppearance', {
    theme: themeLabel,
    palette: paletteLabel,
  });

  const handleSelectLocale = useCallback(
    (next: LocaleSetting) => {
      userInteractedRef.current = true;
      setLocale(next);
    },
    [setLocale],
  );

  const activeLocaleSetting: LocaleSetting =
    localeSetting === 'system' ? 'system' : normalizeLocaleTag(localeSetting);
  const systemLocaleMeta = getLocaleMeta(detectSystemLocale());
  const currentLocaleMeta = getLocaleMeta(resolvedLocale);
  const systemLocaleLabel = t('settings.languageSystemWithDetected', {
    language: systemLocaleMeta.nativeName,
  });
  const fullLocaleLabel =
    activeLocaleSetting === 'system' ? systemLocaleLabel : currentLocaleMeta.nativeName;

  const busy = saving || launchingShowcase;
  const headerTitle =
    modalMode === 'whats-new'
      ? t('guide.v3.header.whatsNewBadge')
      : t('guide.v3.header.fullBadge', { current: currentStep, total: TOTAL_STEPS });

  return (
    <Dialog
      open={visible}
      modalType="modal"
      {...motion.dialog}
      onOpenChange={(_, data) => {
        if (localeMenuOpen) return;
        if (!data.open && data.type === 'escapeKeyDown' && visible && !launchingShowcase) {
          if (modalMode === 'whats-new') {
            void handleDismissWhatsNew();
          } else {
            void handleSkipDirect();
          }
        }
      }}
    >
      <DialogSurface
        {...motion.surface}
        layer={modalMode === 'whats-new' ? 'announcement' : 'dialog'}
        backdrop={{ className: 'closure-onboarding-backdrop' }}
        className="closure-global-dialog closure-onboarding-modal"
        data-onboarding-mode={modalMode}
        aria-labelledby={titleId}
      >
        {/* Compact 48px Header */}
        <header className="closure-onb-header">
          <div className="closure-onb-header__left">
            <img src={logoUrl} alt="" aria-hidden="true" className="closure-onb-logo" />
            <DialogTitle id={titleId} className="closure-onb-header__title">
              {headerTitle}
            </DialogTitle>
            {modalMode === 'full' && (
              <nav className="closure-onb-step-dots" aria-label={t('guide.progressLabel')}>
                {stepLabels.map((label, idx) => {
                  const stepNum = idx + 1;
                  const isActive = stepNum === currentStep;
                  const isDone = stepNum < currentStep;
                  return (
                    <button
                      key={stepNum}
                      type="button"
                      data-step={stepNum}
                      aria-label={`${stepNum}/${TOTAL_STEPS}: ${label}`}
                      aria-current={isActive ? 'step' : undefined}
                      title={label}
                      disabled={launchingShowcase}
                      className={`closure-onb-step-dot${isActive ? ' is-active' : ''}${isDone ? ' is-done' : ''}`}
                      onClick={() => handleStepSelect(stepNum)}
                    />
                  );
                })}
              </nav>
            )}
          </div>

          <div className="closure-onb-header__right">
            <Menu
              open={localeMenuOpen}
              onOpenChange={(_, data) => setLocaleMenuOpen(data.open)}
              positioning={{ position: 'below', align: 'end' }}
              checkedValues={{ locale: [activeLocaleSetting] }}
              onCheckedValueChange={(_, data) => {
                if (data.name !== 'locale') return;
                const next = data.checkedItems[0];
                if (typeof next === 'string' && next.length > 0) {
                  handleSelectLocale(next as LocaleSetting);
                }
              }}
            >
              <MenuTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance="subtle"
                  className="closure-onb-locale-trigger"
                  icon={<FluentIcon name="globe" />}
                  aria-label={t('guide.v3.header.localeSwitchAria')}
                  title={fullLocaleLabel}
                  data-testid="onboarding-locale-trigger"
                >
                  <span className="closure-onb-locale-trigger__label">
                    {currentLocaleMeta.shortLabel}
                  </span>
                  <FluentIcon name="chevronDown" className="closure-onb-locale-trigger__chevron" />
                </Button>
              </MenuTrigger>
              <MenuPopover
                className="closure-onb-locale-popover"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                  }
                }}
              >
                <MenuList>
                  <MenuItemRadio name="locale" value="system">
                    {systemLocaleLabel}
                  </MenuItemRadio>
                  <MenuDivider />
                  {LOCALE_REGISTRY.map((entry) => (
                    <MenuItemRadio key={entry.code} name="locale" value={entry.code}>
                      {entry.nativeName}
                    </MenuItemRadio>
                  ))}
                </MenuList>
              </MenuPopover>
            </Menu>

            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              data-testid="onboarding-close-btn"
              aria-label={t('guide.v3.header.closeAria')}
              title={t('guide.v3.header.closeAria')}
              disabled={busy}
              onClick={() => {
                if (modalMode === 'whats-new') {
                  void handleDismissWhatsNew();
                } else {
                  void handleSkipDirect();
                }
              }}
            />
          </div>
        </header>

        {/* Scroll-safe Compact Content Body */}
        <div className="closure-onb-body" ref={bodyRef}>
          <div className="closure-guide-save" aria-live="polite">
            {preferencesReadState === 'unavailable' && (
              <PanelError
                message={t('guide.preferencesUnavailable')}
                onRetry={() => {
                  void loadUserPreferences();
                }}
              />
            )}
            {saveFailed && <PanelError message={t('guide.saveFailed')} />}
          </div>

          {modalMode === 'whats-new' ? (
            <>
              <Step3FeatureShowcase t={t} mode="whats-new" />
              {launchError && (
                <p
                  className="closure-onb-inline-error"
                  role="alert"
                  data-testid="onboarding-launch-error"
                >
                  {launchError}
                </p>
              )}
            </>
          ) : (
            <>
              {currentStep === 1 && (
                <Step1AppearancePersona t={t} onOpenSettings={handleOpenSettings} />
              )}
              {currentStep === 2 && (
                <Step2ModelConnect
                  t={t}
                  byId={byId}
                  onOpenSettings={handleOpenSettings}
                  onRefresh={handleRefreshOwners}
                />
              )}
              {currentStep === 3 && <Step3FeatureShowcase t={t} mode="full" />}
              {currentStep === 4 && (
                <Step4LaunchShowcase
                  t={t}
                  appearanceLabel={appearanceLabel}
                  hasModelReady={modelSummary.ready}
                  launching={launchingShowcase}
                  launchError={launchError}
                  busy={busy}
                  onLaunchShowcase={() => {
                    void handleLaunchShowcase();
                  }}
                  onCreateFirstProject={() => {
                    void handleCreateFirstProject();
                  }}
                />
              )}
            </>
          )}
        </div>

        {/* Compact Footer Action Bar */}
        <footer className="closure-onb-footer">
          {modalMode === 'whats-new' ? (
            <>
              <Button
                size="small"
                appearance="subtle"
                data-testid="onboarding-reopen-full-btn"
                disabled={busy}
                onClick={handleSwitchToFullWizard}
              >
                {t('guide.v3.footer.whatsNewReopenFull')}
              </Button>
              <div className="closure-onb-footer__right">
                <Button
                  size="small"
                  appearance="secondary"
                  data-testid="onboarding-whats-new-dismiss-btn"
                  disabled={busy}
                  onClick={() => {
                    void handleDismissWhatsNew();
                  }}
                >
                  {t('guide.v3.footer.whatsNewDismiss')}
                </Button>
                <Button
                  size="small"
                  appearance="primary"
                  data-testid="onboarding-whats-new-showcase-btn"
                  disabled={busy}
                  icon={launchingShowcase ? <Spinner size="tiny" /> : <FluentIcon name="sparkle" />}
                  onClick={() => {
                    void handleLaunchShowcase();
                  }}
                >
                  {t(
                    launchingShowcase
                      ? 'guide.v3.step4.showcaseLaunching'
                      : 'guide.v3.footer.whatsNewShowcase',
                  )}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="closure-onb-footer__left">
                {currentStep === 1 ? (
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid="onboarding-skip-btn"
                    disabled={busy}
                    onClick={() => {
                      void handleSkipDirect();
                    }}
                  >
                    {t('guide.v3.footer.skipGuide')}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    appearance="secondary"
                    icon={<FluentIcon name="chevronLeft" />}
                    disabled={busy}
                    onClick={() => handleStepSelect(currentStep - 1)}
                  >
                    {t('guide.v3.footer.prevStep')}
                  </Button>
                )}
              </div>

              <div className="closure-onb-footer__right">
                {currentStep === 2 && !modelSummary.ready && (
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid="onboarding-skip-model-btn"
                    disabled={busy}
                    onClick={() => handleStepSelect(3)}
                  >
                    {t('guide.v3.footer.skipModelConnect')}
                  </Button>
                )}

                {currentStep < TOTAL_STEPS ? (
                  <Button
                    size="small"
                    appearance="primary"
                    icon={<FluentIcon name="chevronRight" />}
                    iconPosition="after"
                    data-testid="onboarding-next-btn"
                    disabled={busy}
                    onClick={() => handleStepSelect(currentStep + 1)}
                  >
                    {t('guide.v3.footer.nextStep')}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    appearance="subtle"
                    data-testid="onboarding-browse-shelf-btn"
                    disabled={busy}
                    onClick={() => {
                      void handleBrowseShelf();
                    }}
                  >
                    {t('guide.v3.footer.browseShelf')}
                  </Button>
                )}
              </div>
            </>
          )}
        </footer>
      </DialogSurface>
    </Dialog>
  );
}

export default OnboardingStage;

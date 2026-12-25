import { lazy, Suspense, useEffect, useState } from 'react';
import { useAppStore } from '../shared/store/appStore';
import { normalizeProjectPathForCompare } from '../shared/store/projectRunBusy';
import { TopBar } from '../features/top-bar/TopBar';
import { HomeShell } from '../pages/home/HomeShell';
import { CommandPalette } from '../features/command-palette/CommandPalette';
import { Toast } from '../shared/components/Toast';
import { ConfirmDialog } from '../shared/components/ConfirmDialog';
import { CloseBehaviorDialog, TraySystemBridge } from '../shared/components/CloseBehaviorDialog';
import { ErrorBoundary } from '../shared/components/ErrorBoundary';
import { PageSkeleton } from '../shared/components/PageSkeleton';
import { ContentTransition } from '../shared/components/motion';
import { ensureI18nDomains, useI18n } from '../shared/i18n/useI18n';
import { useToolEvents } from '../shared/hooks/useToolEvents';
import { useCloseGuard } from '../shared/hooks/useCloseGuard';
import { useFirstOpenMount } from '../shared/hooks/useDialogExitLifecycle';
import { useProjectSurfaceVisibility } from '../shared/hooks/createProjectResource';
import { useAgyBridgeStore } from '../shared/store/agyBridgeStore';
import { useTavernCompatStore } from '../shared/store/tavernCompatStore';
import { useTavernCompatEventBridge } from '../features/tavern-compat/useTavernCompatEventBridge';
import { useWindowMaterialState } from '../shared/hooks/useWindowMaterialState';
import {
  ObservabilityIncidentPrompts,
  ObservabilityNoticeBar,
} from '../features/observability/ObservabilityNoticeBar';
import { useOnboardingActionBridge } from '../features/tour/tourStore';
import { sanitizeWallpaperUrl } from '../shared/utils/wallpaperUrl';
import {
  isShowcaseSandboxReadOnly,
  useAntigravityAutoProvision,
} from '../features/model-settings/useAntigravityAutoProvision';

export { sanitizeWallpaperUrl };

const WorkspacePage = lazy(() =>
  import('../pages/workspace/WorkspacePage').then((m) => ({ default: m.WorkspacePage })),
);
const GuideHub = lazy(async () => {
  const [, m] = await Promise.all([
    ensureI18nDomains(['guide']),
    import('../features/onboarding/GuideHub'),
  ]);
  return { default: m.GuideHub };
});
const StaleChapterLeaveDialog = lazy(() =>
  import('../features/writing/StaleChapterLeaveDialog').then((m) => ({
    default: m.StaleChapterLeaveDialog,
  })),
);
const DiagnosticReportDialog = lazy(async () => {
  const [, m] = await Promise.all([
    ensureI18nDomains(['settings']),
    import('../features/observability/DiagnosticReportDialog'),
  ]);
  return { default: m.DiagnosticReportDialog };
});
const StyleInputDialog = lazy(async () => {
  const [, mod] = await Promise.all([
    import('../features/agent-panel/style-input-dialog.css'),
    import('../features/agent-panel/StyleInputDialog'),
  ]);
  return { default: mod.StyleInputDialog };
});
// App-level modal overlay so consent prompts work regardless of active view.
const AgyBridgeConsentDialog = lazy(async () => {
  const [, mod] = await Promise.all([
    import('../features/agent-panel/agy-bridge-consent.css'),
    import('../features/agent-panel/AgyBridgeConsentDialog'),
  ]);
  return { default: mod.AgyBridgeConsentDialog };
});
// App-level blocking modal for sandbox plugin outbound network allowlist approvals (0 B boot delta).
const TavernAllowlistApprovalDialog = lazy(async () => {
  const [, m] = await Promise.all([
    ensureI18nDomains(['models']),
    import('../features/tavern-compat/TavernAllowlistApprovalDialog'),
  ]);
  return { default: m.TavernAllowlistApprovalDialog };
});

export function App() {
  useOnboardingActionBridge();
  const currentProject = useAppStore((s) => s.currentProject);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { tOr } = useI18n(resolvedLocale);
  const loadUserPreferences = useAppStore((s) => s.loadUserPreferences);
  const loadModelConfig = useAppStore((s) => s.loadModelConfig);
  const modelConfig = useAppStore((s) => s.modelConfig);
  const setModelConfig = useAppStore((s) => s.setModelConfig);
  const [modelConfigLoaded, setModelConfigLoaded] = useState(false);
  const loadAppVersion = useAppStore((s) => s.loadAppVersion);
  const subscribeUpdateEvents = useAppStore((s) => s.subscribeUpdateEvents);
  const subscribeWorldEvents = useAppStore((s) => s.subscribeWorldEvents);
  const subscribeMaterialEvents = useAppStore((s) => s.subscribeMaterialEvents);
  const subscribeCraftEvents = useAppStore((s) => s.subscribeCraftEvents);
  const subscribeDeconEvents = useAppStore((s) => s.subscribeDeconEvents);
  const initObservability = useAppStore((s) => s.initObservability);
  const restoreLastProject = useAppStore((s) => s.restoreLastProject);
  // Event-gated surfaces refresh on closed->open transitions so hidden panels drop intermediate push events safely.
  const activeSidebarPanel = useAppStore((s) => s.activeSidebarPanel);
  const onWorldPanelVisibility = useAppStore((s) => s.onWorldPanelVisibility);
  const worldPanelVisible = activeSidebarPanel === 'world';
  const currentProjectKey =
    currentProject !== null ? normalizeProjectPathForCompare(currentProject.path) : null;
  const projectOpenEpoch = useAppStore((s) => s.projectOpenEpoch);
  const activePage = useAppStore((s) => s.activePage);
  const homeSection = useAppStore((s) => s.homeSection);
  const onMaterialsPageVisibility = useAppStore((s) => s.onMaterialsPageVisibility);
  const materialsPageVisible =
    currentProject !== null ? activePage === 'materials' : homeSection === 'materials';
  const onCraftSurfacesVisibility = useAppStore((s) => s.onCraftSurfacesVisibility);
  const craftSurfacesVisible =
    currentProject !== null
      ? activePage === 'craft' || activePage === 'materials'
      : homeSection === 'craft' || homeSection === 'materials';
  const onDeconPageVisibility = useAppStore((s) => s.onDeconPageVisibility);
  const deconPageVisible =
    currentProject !== null ? activePage === 'decon' : homeSection === 'decon';
  const wallpaperUrl = useAppStore((s) => s.wallpaperUrl);
  const safeWallpaperUrl = sanitizeWallpaperUrl(wallpaperUrl);
  const wallpaperLoadStatus = useAppStore((s) => s.wallpaperLoadStatus);
  const setWallpaperLoadStatus = useAppStore((s) => s.setWallpaperLoadStatus);
  const wallpaperOpacity = useAppStore((s) => s.wallpaperOpacity);
  const wallpaperFrostBlur = useAppStore((s) => s.wallpaperFrostBlur);
  const wallpaperActive = Boolean(safeWallpaperUrl) && wallpaperLoadStatus !== 'error';
  // Static gradient backdrop for platforms without native window material; hidden by CSS when wallpaper or transparency is off.
  const transparencyEffects = useAppStore((s) => s.transparencyEffects);
  const simulatedMaterial =
    useWindowMaterialState().effective === 'simulated' && transparencyEffects;
  // Mounted at App level so modal overlays stay fixed above scrolling message streams.
  const pendingStyleInput = useAppStore((s) => s.pendingStyleInput);
  const agyBridgeAsk = useAgyBridgeStore((s) => s.ask);
  const tavernAllowlistCount = useTavernCompatStore((s) => s.pendingAllowlistQueue.length);
  const tavernAllowlistMounted = useFirstOpenMount(tavernAllowlistCount > 0);
  const guideOpen = useAppStore((s) => s.guideOpen);
  const guideMounted = useFirstOpenMount(guideOpen);
  const newProjectDialogOpen = useAppStore((s) => s.newProjectDialogOpen);
  const reportDialogOpen = useAppStore((s) => s.reportDialogOpen);
  const reportDialogMounted = useFirstOpenMount(reportDialogOpen);
  const pendingStaleLeavePrompt = useAppStore((s) => s.pendingStaleLeavePrompt);
  const staleLeaveMounted = useFirstOpenMount(pendingStaleLeavePrompt !== null);
  const styleInputMounted = useFirstOpenMount(pendingStyleInput !== null);
  const agyBridgeMounted = useFirstOpenMount(agyBridgeAsk !== null);

  useToolEvents();
  useCloseGuard();
  useTavernCompatEventBridge();
  useAntigravityAutoProvision({
    enabled: modelConfigLoaded,
    modelConfig,
    setModelConfig,
    getLatestModelConfig: () => useAppStore.getState().modelConfig,
    isReadOnly: () => isShowcaseSandboxReadOnly(useAppStore.getState().currentProject),
    providerName: tOr('settings.protocolAntigravityCli', 'Antigravity CLI'),
  });

  useEffect(() => {
    let alive = true;
    const modelConfigLoad = loadModelConfig().then((loaded) => {
      if (alive && loaded) setModelConfigLoaded(true);
      return loaded;
    });
    void Promise.allSettled([loadUserPreferences(), modelConfigLoad]).then(() => {
      if (!alive) return;
      const state = useAppStore.getState();
      if (state.paletteOpen || state.guideOpen) return;
      const autoMode = state.resolveAutoOnboardingMode();
      if (autoMode) {
        state.openGuide(autoMode);
      }
    });
    void loadAppVersion();
    restoreLastProject();
    subscribeUpdateEvents();
    subscribeWorldEvents();
    subscribeMaterialEvents();
    subscribeCraftEvents();
    subscribeDeconEvents();
    void useAgyBridgeStore.getState().refreshStatus();
    return () => {
      alive = false;
    };
  }, [
    loadUserPreferences,
    loadModelConfig,
    loadAppVersion,
    restoreLastProject,
    subscribeUpdateEvents,
    subscribeWorldEvents,
    subscribeMaterialEvents,
    subscribeCraftEvents,
    subscribeDeconEvents,
  ]);

  useEffect(() => initObservability(), [initObservability]);

  useEffect(() => {
    if (!newProjectDialogOpen) return;
    void ensureI18nDomains(['outline', 'models'], resolvedLocale);
  }, [newProjectDialogOpen, resolvedLocale]);

  // Lightweight wallpaper availability check: if the file was deleted externally
  // or corrupted, auto-revoke html[data-wallpaper="on"] so panels degrade to solid
  // opaque surfaces instead of floating half-transparent over an empty backdrop.
  useEffect(() => {
    if (!safeWallpaperUrl) {
      if (useAppStore.getState().wallpaperLoadStatus !== 'idle') {
        setWallpaperLoadStatus('idle');
      }
      return;
    }
    if (useAppStore.getState().wallpaperLoadStatus === 'error') {
      setWallpaperLoadStatus('loading');
    }
    if (typeof Image !== 'function') return;
    let alive = true;
    const probe = new Image();
    probe.onload = () => {
      if (!alive) return;
      setWallpaperLoadStatus('ok');
    };
    probe.onerror = () => {
      if (!alive) return;
      setWallpaperLoadStatus('error');
    };
    probe.src = safeWallpaperUrl;
    return () => {
      alive = false;
      probe.onload = null;
      probe.onerror = null;
    };
  }, [safeWallpaperUrl, setWallpaperLoadStatus]);

  useProjectSurfaceVisibility(
    [
      {
        key: 'world',
        visible: worldPanelVisible,
        onVisibility: onWorldPanelVisibility,
        projectScoped: false,
      },
      { key: 'materials', visible: materialsPageVisible, onVisibility: onMaterialsPageVisibility },
      { key: 'craft', visible: craftSurfacesVisible, onVisibility: onCraftSurfacesVisibility },
      { key: 'decon', visible: deconPageVisible, onVisibility: onDeconPageVisibility },
    ],
    currentProjectKey,
    projectOpenEpoch,
  );

  return (
    <>
      {simulatedMaterial && !wallpaperActive && (
        <div className="app-material-sim" aria-hidden="true" />
      )}
      {wallpaperActive && (
        <div
          className="app-wallpaper"
          aria-hidden="true"
          style={{
            backgroundImage: `url("${safeWallpaperUrl}")`,
            opacity: wallpaperOpacity,
            // Overscan scale(1 + N/400) avoids darkened vignette edges when blur samples outside the layer.
            ...(wallpaperFrostBlur > 0
              ? {
                  filter: `blur(${wallpaperFrostBlur}px)`,
                  transform: `scale(${1 + wallpaperFrostBlur / 400})`,
                }
              : null),
          }}
        />
      )}
      <a className="skip-link" href="#main-content">
        {tOr('nav.skipToMain', 'Skip to main content')}
      </a>
      <TopBar />
      <ObservabilityNoticeBar />
      <ContentTransition
        transitionKey={currentProject ? 'workspace' : 'projects'}
        distance={0}
        className="closure-app-surface-transition"
      >
        {!currentProject ? (
          <HomeShell />
        ) : (
          <Suspense fallback={<PageSkeleton variant="page" />}>
            <WorkspacePage />
          </Suspense>
        )}
      </ContentTransition>
      {guideMounted && (
        <ErrorBoundary surfaceName="guide-hub">
          <Suspense fallback={null}>
            <GuideHub />
          </Suspense>
        </ErrorBoundary>
      )}
      <ErrorBoundary surfaceName="command-palette">
        <CommandPalette />
      </ErrorBoundary>
      <Toast />
      <ObservabilityIncidentPrompts />
      <ErrorBoundary surfaceName="confirm-dialog">
        <ConfirmDialog />
      </ErrorBoundary>
      <TraySystemBridge />
      <ErrorBoundary surfaceName="close-behavior-dialog">
        <CloseBehaviorDialog />
      </ErrorBoundary>
      {staleLeaveMounted && (
        <ErrorBoundary surfaceName="stale-chapter-leave-dialog">
          <Suspense fallback={null}>
            <StaleChapterLeaveDialog />
          </Suspense>
        </ErrorBoundary>
      )}
      {reportDialogMounted && (
        <ErrorBoundary surfaceName="diagnostic-report-dialog">
          <Suspense fallback={null}>
            <DiagnosticReportDialog />
          </Suspense>
        </ErrorBoundary>
      )}
      {styleInputMounted && (
        <ErrorBoundary surfaceName="style-input-dialog">
          <Suspense fallback={null}>
            <StyleInputDialog />
          </Suspense>
        </ErrorBoundary>
      )}
      {agyBridgeMounted && (
        <ErrorBoundary surfaceName="agy-bridge-consent-dialog">
          <Suspense fallback={null}>
            <AgyBridgeConsentDialog />
          </Suspense>
        </ErrorBoundary>
      )}
      {tavernAllowlistMounted && (
        <ErrorBoundary surfaceName="tavern-allowlist-approval-dialog">
          <Suspense fallback={null}>
            <TavernAllowlistApprovalDialog />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  );
}

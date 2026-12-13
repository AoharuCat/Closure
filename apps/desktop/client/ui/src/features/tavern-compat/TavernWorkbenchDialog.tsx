import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  patchTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
} from '@closure/shared-contracts';
import {
  Badge,
  FluentIcon,
  Select,
  Tab,
  TabList,
  type SelectTabData,
  type SelectTabEvent,
} from '../../shared/components/fluent';
import { AlertBanner, StatusIndicator } from '../../shared/components/feedback';
import { ContentTransition } from '../../shared/components/motion';
import { AppDialog, requestConfirm, showAppToast } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import { requestSettingsModelTabJump } from '../model-settings/rolesModel';
import {
  createDefaultTavernBinding,
  TAVERN_MODAL_IDS,
  TAVERN_WORKBENCH_TABS,
  type TavernWorkbenchTab,
} from './tavernCompatConstants';
import { getTavernErrorMessage } from './tavernCompatI18n';
import { TavernPresetOrderTab } from './TavernPresetOrderTab';
import { TavernRoutingMatrixTab } from './TavernRoutingMatrixTab';
import { TavernScriptsAndRegexTab } from './TavernScriptsAndRegexTab';
import { TavernDiagnosticsTab } from './TavernDiagnosticsTab';
import { TavernSandboxPanelDrawer } from './TavernSandboxPanelDrawer';

export interface TavernWorkbenchDialogProps {
  open: boolean;
  onClose: () => void;
  projectPath: string | null;
  track?: EnhancedPolicyTrack;
  isSandboxShowcase: boolean;
  initialTab?: TavernWorkbenchTab;
}

const NONE_PRESET_VALUE = '__none__';

export function TavernWorkbenchDialog({
  open,
  onClose,
  projectPath,
  track = 'all_ages',
  isSandboxShowcase,
  initialTab = 'presets',
}: TavernWorkbenchDialogProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const currentProjectName = useAppStore((s) => s.currentProject?.name ?? null);
  const projectOpenEpoch = useAppStore((s) => s.projectOpenEpoch);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const { t } = useI18n(locale);

  const presets = useTavernCompatStore((s) => s.presets);
  const scripts = useTavernCompatStore((s) => s.scripts);
  const projectBinding = useTavernCompatStore((s) => s.projectBinding);
  const compileProgress = useTavernCompatStore((s) => s.compileProgress);
  const faultByScriptId = useTavernCompatStore((s) => s.faultByScriptId);
  const lastError = useTavernCompatStore((s) => s.lastError);
  const openSandboxPanelScriptId = useTavernCompatStore((s) => s.openSandboxPanelScriptId);
  const loadOverview = useTavernCompatStore((s) => s.loadOverview);
  const loadProjectBinding = useTavernCompatStore((s) => s.loadProjectBinding);
  const saveProjectBinding = useTavernCompatStore((s) => s.saveProjectBinding);
  const setOpenSandboxPanelScriptId = useTavernCompatStore((s) => s.setOpenSandboxPanelScriptId);

  const [activeTab, setActiveTab] = useState<TavernWorkbenchTab>(initialTab);
  const [globalPresetId, setGlobalPresetId] = useState<string | null>(null);
  const [dirtyMap, setDirtyMap] = useState<Record<string, boolean>>({});
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setActiveTab(initialTab);
      setDirtyMap({});
    }
    if (!open && wasOpenRef.current) {
      setOpenSandboxPanelScriptId(null);
      setDirtyMap({});
    }
    wasOpenRef.current = open;
  }, [initialTab, open, setOpenSandboxPanelScriptId]);

  useEffect(() => {
    if (!open) return;
    void loadOverview(projectPath);
    if (projectPath && !isSandboxShowcase) {
      void loadProjectBinding(projectPath);
    }
  }, [isSandboxShowcase, loadOverview, loadProjectBinding, open, projectOpenEpoch, projectPath]);

  useEffect(() => {
    setOpenSandboxPanelScriptId(null);
  }, [projectOpenEpoch, projectPath, setOpenSandboxPanelScriptId]);

  const trackConfig = useMemo(
    () => resolveTavernTrackConfig(projectBinding, track),
    [projectBinding, track],
  );

  const activePresetId = useMemo(() => {
    if (projectPath && !isSandboxShowcase) {
      return trackConfig.activePresetId ?? null;
    }
    if (globalPresetId && presets.some((p) => p.id === globalPresetId)) {
      return globalPresetId;
    }
    return presets[0]?.id ?? null;
  }, [globalPresetId, isSandboxShowcase, presets, projectPath, trackConfig.activePresetId]);

  const handleDirtyChange = useCallback((source: string, dirty: boolean) => {
    setDirtyMap((prev) => {
      if (Boolean(prev[source]) === dirty) return prev;
      return { ...prev, [source]: dirty };
    });
  }, []);

  const hasUnsavedChanges = useMemo(() => Object.values(dirtyMap).some(Boolean), [dirtyMap]);

  const handleRequestClose = useCallback(() => {
    if (!hasUnsavedChanges) {
      setOpenSandboxPanelScriptId(null);
      onClose();
      return;
    }
    void requestConfirm({
      title: t('tavernCompat.workbench.unsavedTitle'),
      message: t('tavernCompat.workbench.unsavedDesc'),
      confirmLabel: t('tavernCompat.workbench.unsavedDiscard'),
      cancelLabel: t('tavernCompat.workbench.unsavedKeepEditing'),
      variant: 'warning',
    }).then((confirmed) => {
      if (confirmed) {
        setDirtyMap({});
        setOpenSandboxPanelScriptId(null);
        onClose();
      }
    });
  }, [hasUnsavedChanges, onClose, setOpenSandboxPanelScriptId, t]);

  const handleSelectActivePreset = useCallback(
    async (nextValue: string) => {
      const nextPresetId = nextValue === NONE_PRESET_VALUE ? null : nextValue;
      if (!projectPath || isSandboxShowcase) {
        setGlobalPresetId(nextPresetId);
        return;
      }
      const base = useTavernCompatStore.getState().projectBinding ?? createDefaultTavernBinding();
      const res = await saveProjectBinding(
        projectPath,
        patchTavernBindingForTrack(base, track, { activePresetId: nextPresetId }),
      );
      if (!res.ok) {
        showAppToast({
          level: 'error',
          message: getTavernErrorMessage(t, res.code, res.error),
        });
      }
    },
    [isSandboxShowcase, projectPath, saveProjectBinding, t, track],
  );

  const handleTabSelect = useCallback((_: SelectTabEvent, data: SelectTabData) => {
    const next = String(data.value) as TavernWorkbenchTab;
    if ((TAVERN_WORKBENCH_TABS as readonly string[]).includes(next)) {
      setActiveTab(next);
    }
  }, []);

  const handleJumpToLocalModel = useCallback(() => {
    requestSettingsModelTabJump('local');
    openSettingsSection('model');
    setOpenSandboxPanelScriptId(null);
    onClose();
  }, [onClose, openSettingsSection, setOpenSandboxPanelScriptId]);

  const handleJumpToAllowlist = useCallback(() => {
    setActiveTab('scripts');
  }, []);

  const faultCount = Object.keys(faultByScriptId).length;
  const activeSandboxScript = useMemo(
    () => scripts.find((s) => s.id === openSandboxPanelScriptId) ?? null,
    [openSandboxPanelScriptId, scripts],
  );
  const activeSandboxIsolated = Boolean(
    openSandboxPanelScriptId && trackConfig.isolatedScriptIds.includes(openSandboxPanelScriptId),
  );

  const projectBadgeLabel =
    projectPath && currentProjectName
      ? t('tavernCompat.workbench.projectBadge', { project: currentProjectName })
      : t('tavernCompat.workbench.globalLibraryOnly');

  return (
    <>
      <AppDialog
        modalId={TAVERN_MODAL_IDS.workbench}
        open={open}
        onClose={handleRequestClose}
        title={t('tavernCompat.workbench.title')}
        iconName="sparkle"
        size="wide"
        priority="dialog"
        showCloseButton
        className="tavern-workbench-dialog"
        contentClassName="tavern-workbench-content"
        data-testid="tavern-workbench-dialog"
      >
        <div className="tavern-workbench-topbar">
          <div className="tavern-workbench-topbar__left">
            <span
              className="closure-chip closure-truncate tavern-workbench-project-chip"
              title={projectBadgeLabel}
            >
              <FluentIcon name="book" />
              <span className="closure-truncate">{projectBadgeLabel}</span>
            </span>
            <Badge
              appearance="tint"
              color={track === 'r18' ? 'warning' : 'brand'}
              size="small"
              data-testid="tavern-workbench-track-badge"
              data-track={track}
            >
              {t(
                track === 'r18'
                  ? 'tavernCompat.workbench.trackBadgeR18'
                  : 'tavernCompat.workbench.trackBadgeAllAges',
              )}
            </Badge>
            <Select
              size="small"
              aria-label={t('tavernCompat.workbench.activePresetLabel')}
              className="tavern-workbench-preset-select"
              value={activePresetId ?? NONE_PRESET_VALUE}
              disabled={isSandboxShowcase}
              onChange={(_, data) => {
                void handleSelectActivePreset(data.value);
              }}
            >
              <option value={NONE_PRESET_VALUE}>
                {t('tavernCompat.workbench.noActivePreset')}
              </option>
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
            </Select>
          </div>

          <div className="tavern-workbench-topbar__tabs">
            <TabList
              size="small"
              selectedValue={activeTab}
              onTabSelect={handleTabSelect}
              aria-label={t('tavernCompat.workbench.title')}
            >
              <Tab value="presets" data-testid="tavern-tab-presets">
                {t('tavernCompat.workbench.tabPresets')}
              </Tab>
              <Tab value="matrix" data-testid="tavern-tab-matrix">
                {t('tavernCompat.workbench.tabMatrix')}
              </Tab>
              <Tab value="scripts" data-testid="tavern-tab-scripts">
                {t('tavernCompat.workbench.tabScripts')}
              </Tab>
              <Tab value="diagnostics" data-testid="tavern-tab-diagnostics">
                {t('tavernCompat.workbench.tabDiagnostics')}
              </Tab>
            </TabList>
          </div>

          <div className="tavern-workbench-topbar__right">
            {compileProgress ? (
              <StatusIndicator
                status="running"
                label={t('tavernCompat.workbench.statusCompiling')}
              />
            ) : faultCount > 0 || lastError ? (
              <StatusIndicator
                status="error"
                count={faultCount > 0 ? faultCount : undefined}
                label={t('tavernCompat.workbench.statusFault')}
              />
            ) : null}
          </div>
        </div>

        {isSandboxShowcase ? (
          <AlertBanner intent="warning" compact animated={false}>
            {t('tavernCompat.mode.showcaseLockedBanner')}
          </AlertBanner>
        ) : null}

        <ContentTransition transitionKey={activeTab} distance={0} className="tavern-workbench-body">
          {activeTab === 'presets' ? (
            <TavernPresetOrderTab
              projectPath={projectPath}
              track={track}
              isSandboxShowcase={isSandboxShowcase}
              activePresetId={activePresetId}
              onActivePresetChange={handleSelectActivePreset}
              onDirtyChange={(dirty) => handleDirtyChange('presets', dirty)}
            />
          ) : activeTab === 'matrix' ? (
            <TavernRoutingMatrixTab
              projectPath={projectPath}
              track={track}
              isSandboxShowcase={isSandboxShowcase}
              activePresetId={activePresetId}
              onJumpToLocalModel={handleJumpToLocalModel}
            />
          ) : activeTab === 'scripts' ? (
            <TavernScriptsAndRegexTab
              projectPath={projectPath}
              track={track}
              isSandboxShowcase={isSandboxShowcase}
              activePresetId={activePresetId}
              onOpenSandboxPanel={(scriptId) => setOpenSandboxPanelScriptId(scriptId)}
              onDirtyChange={(dirty) => handleDirtyChange('scripts', dirty)}
            />
          ) : (
            <TavernDiagnosticsTab
              projectPath={projectPath}
              isSandboxShowcase={isSandboxShowcase}
              onJumpToAllowlist={handleJumpToAllowlist}
            />
          )}
        </ContentTransition>
      </AppDialog>

      <TavernSandboxPanelDrawer
        open={open && Boolean(openSandboxPanelScriptId) && !isSandboxShowcase}
        projectPath={projectPath}
        scriptId={openSandboxPanelScriptId}
        scriptName={activeSandboxScript?.name ?? openSandboxPanelScriptId ?? ''}
        isolatedLane={activeSandboxIsolated}
        isSandboxShowcase={isSandboxShowcase}
        onClose={() => setOpenSandboxPanelScriptId(null)}
      />
    </>
  );
}

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Badge, FluentIcon, Tab, TabList } from '../../shared/components/fluent';
import { ContentTransition } from '../../shared/components/motion';
import { PanelEmpty } from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useSettingStore } from '../../shared/store/settingStore';
import { useWorldStateStore, type WorldPanelTab } from '../../shared/store/worldStateStore';
import type { WorldMapFocusTarget } from '../../shared/store/panelsSlice';
import { openWriting } from '../editor/openWriting';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { useWorldEpistemicSummary } from './worldEpistemicModel';
import { UndercurrentTab } from './undercurrent/UndercurrentTab';
import { EpistemicTab } from './epistemic/EpistemicTab';
import { TablesWorkbenchTab } from './tables/TablesWorkbenchTab';
import { ChangeLogTab } from './history/ChangeLogTab';
import type { Translate } from './worldLabels';
import './world-sandbox.css';
import './world-sandbox-tabs.css';

const TAB_ORDER: readonly WorldPanelTab[] = ['undercurrent', 'epistemic', 'tables', 'state'];

export function WorldSandboxPage() {
  const idBase = useId();
  const {
    currentProject,
    resolvedLocale,
    creativeFields,
    novelChapters,
    atlasHostTarget,
    clearAtlasHostTarget,
    activePage,
    agentExpanded,
    agentPanelOpen,
    mainView,
    hasOpenFiles,
    setActivePage,
    openCharacterGraph,
    focusWorldMap,
  } = useAppStore(
    useShallow((s) => ({
      currentProject: s.currentProject,
      resolvedLocale: s.resolvedLocale,
      creativeFields: s.creativeFields,
      novelChapters: s.novelChapters,
      atlasHostTarget: s.atlasHostTarget,
      clearAtlasHostTarget: s.clearAtlasHostTarget,
      activePage: s.activePage,
      agentExpanded: s.agentExpanded,
      agentPanelOpen: s.agentPanelOpen,
      mainView: s.mainView,
      hasOpenFiles: s.openFiles.length > 0,
      setActivePage: s.setActivePage,
      openCharacterGraph: s.openCharacterGraph,
      focusWorldMap: s.focusWorldMap,
    })),
  );
  const isVisible =
    activePage === 'world_sandbox' &&
    !(agentExpanded && agentPanelOpen) &&
    !(mainView === 'files' && hasOpenFiles);
  const { t } = useI18n(resolvedLocale);
  const tTranslate: Translate = useCallback((key, vars) => t(key, vars), [t]);
  const tOr = useCallback(
    (key: string, fallback: string, vars?: Record<string, string | number>) => {
      const value = t(key, vars);
      return value === key
        ? fallback.replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? `{${k}}`))
        : value;
    },
    [t],
  );

  const projectId = currentProject?.projectId ?? null;
  const projectPath = currentProject?.path ?? null;
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);

  const {
    worldActiveTab,
    setWorldActiveTab,
    worldOverview,
    worldCustomTables,
    worldSimDashboard,
    worldDataRevision,
    loadWorldDataForView,
    loadWorldCustomTables,
    loadWorldSimDashboard,
    subscribeWorldEvents,
    onWorldPanelVisibility,
    goWorldSubject,
    setWorldAsOf,
    selectCustomWorldTable,
    clearWorldSimUnreadUpdates,
  } = useWorldStateStore(
    useShallow((s) => ({
      worldActiveTab: s.worldActiveTab,
      setWorldActiveTab: s.setWorldActiveTab,
      worldOverview: s.worldOverview,
      worldCustomTables: s.worldCustomTables,
      worldSimDashboard: s.worldSimDashboard,
      worldDataRevision: s.worldDataRevision,
      loadWorldDataForView: s.loadWorldDataForView,
      loadWorldCustomTables: s.loadWorldCustomTables,
      loadWorldSimDashboard: s.loadWorldSimDashboard,
      subscribeWorldEvents: s.subscribeWorldEvents,
      onWorldPanelVisibility: s.onWorldPanelVisibility,
      goWorldSubject: s.goWorldSubject,
      setWorldAsOf: s.setWorldAsOf,
      selectCustomWorldTable: s.selectCustomWorldTable,
      clearWorldSimUnreadUpdates: s.clearWorldSimUnreadUpdates,
    })),
  );

  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const refreshAtlasSnapshot = useAtlasEcosystemStore((s) => s.refreshAtlasSnapshot);

  useEffect(() => {
    subscribeWorldEvents();
  }, [subscribeWorldEvents]);

  useEffect(() => {
    onWorldPanelVisibility(isVisible);
    return () => {
      if (isVisible) onWorldPanelVisibility(false);
    };
  }, [isVisible, onWorldPanelVisibility]);

  useEffect(() => {
    if (!projectId || !isVisible) return;
    if (worldActiveTab === 'undercurrent') {
      if (projectPath) void loadWorldSimDashboard();
      return;
    }
    if (worldActiveTab === 'tables') {
      void loadWorldCustomTables();
      return;
    }
    if (worldActiveTab === 'state') {
      loadWorldDataForView();
      if (projectPath) void refreshAtlasSnapshot?.(projectPath);
    }
  }, [
    projectId,
    projectPath,
    isVisible,
    worldActiveTab,
    loadWorldDataForView,
    loadWorldCustomTables,
    loadWorldSimDashboard,
    refreshAtlasSnapshot,
  ]);

  const [epistemicIdleReady, setEpistemicIdleReady] = useState(false);
  useEffect(() => {
    setEpistemicIdleReady(false);
    if (!projectPath || !isVisible || worldActiveTab === 'epistemic') return;
    let cancelled = false;
    const trigger = () => {
      if (!cancelled) setEpistemicIdleReady(true);
    };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof w.requestIdleCallback === 'function') {
      const id = w.requestIdleCallback(trigger, { timeout: 600 });
      return () => {
        cancelled = true;
        w.cancelIdleCallback?.(id);
      };
    }
    const timer = setTimeout(trigger, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [projectPath, isVisible, worldActiveTab]);

  useEffect(() => {
    if (isVisible && worldActiveTab === 'undercurrent') clearWorldSimUnreadUpdates();
  }, [isVisible, worldActiveTab, clearWorldSimUnreadUpdates]);

  // Consume reverse navigation from Atlas (host: 'worldState')
  useEffect(() => {
    if (!atlasHostTarget || atlasHostTarget.target.host !== 'worldState') return;
    if (projectPath && atlasHostTarget.projectPath !== projectPath) return;
    const { tableId, subjectId, asOfStoryTime } = atlasHostTarget.target;
    if (tableId) {
      selectCustomWorldTable(tableId);
      setWorldActiveTab('tables');
    } else if (subjectId) {
      goWorldSubject(subjectId);
      if (typeof asOfStoryTime === 'number' && Number.isInteger(asOfStoryTime)) {
        setWorldAsOf(asOfStoryTime);
      }
      setWorldActiveTab('state');
    }
    clearAtlasHostTarget(atlasHostTarget.requestId);
  }, [
    atlasHostTarget,
    projectPath,
    selectCustomWorldTable,
    goWorldSubject,
    setWorldAsOf,
    setWorldActiveTab,
    clearAtlasHostTarget,
  ]);

  const {
    summary: epistemicSummary,
    loading: epistemicLoading,
    error: epistemicError,
    retry: retryEpistemic,
  } = useWorldEpistemicSummary({
    projectPath,
    enabled:
      Boolean(projectPath) && isVisible && (worldActiveTab === 'epistemic' || epistemicIdleReady),
    refreshKey: worldDataRevision,
  });

  const epistemicAlertCount =
    (epistemicSummary?.conflictRumors.length ?? 0) +
    (epistemicSummary?.outdatedNpcAwareness.length ?? 0);

  const subjectNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of worldOverview?.subjects ?? []) {
      map.set(s.id, s.name && s.name.length > 0 ? s.name : s.id);
    }
    return map;
  }, [worldOverview?.subjects]);

  const resolveSubjectName = useCallback(
    (subjectId: string) => subjectNameMap.get(subjectId),
    [subjectNameMap],
  );

  const handleJumpSubject = useCallback(
    (subjectId: string) => {
      goWorldSubject(subjectId);
      setWorldActiveTab('state');
    },
    [goWorldSubject, setWorldActiveTab],
  );

  const handleOpenCharacterGraph = useCallback(
    (actorId?: string) => {
      if (projectPath && actorId && typeof openCharacterGraph === 'function') {
        openCharacterGraph(projectPath, actorId);
      } else {
        setActivePage('character_graph');
      }
    },
    [projectPath, openCharacterGraph, setActivePage],
  );

  const handleOpenSettingCard = useCallback(
    (cardId?: string) => {
      if (cardId) {
        useSettingStore.getState().selectSettingCard(cardId);
        useSettingStore.getState().setSettingTab('cards');
        useSettingStore.getState().requestSettingDetailOpen();
      }
      setActivePage('setting');
    },
    [setActivePage],
  );

  const handleOpenAtlasFocus = useCallback(
    (target?: WorldMapFocusTarget) => {
      if (projectPath && target && typeof focusWorldMap === 'function') {
        focusWorldMap(projectPath, target);
      } else {
        setActivePage('world_map');
      }
    },
    [projectPath, focusWorldMap, setActivePage],
  );

  const handleOpenAtlasNode = useCallback(
    (nodeId?: string) => {
      handleOpenAtlasFocus(nodeId ? { kind: 'object', objectId: nodeId } : undefined);
    },
    [handleOpenAtlasFocus],
  );

  const handleJumpToChapter = useCallback(
    (chapterSortOrder: number) => {
      const chapter = novelChapters.find((c) => c.sortOrder === chapterSortOrder);
      void openWriting(chapter);
    },
    [novelChapters],
  );

  const tabMeta: Record<WorldPanelTab, { label: string; count?: number }> = {
    undercurrent: {
      label: t('worldSandbox.tabUndercurrent'),
    },
    epistemic: {
      label: t('worldSandbox.tabEpistemic'),
      count: epistemicAlertCount > 0 ? epistemicAlertCount : undefined,
    },
    tables: {
      label: t('worldSandbox.tabTables'),
      count: worldCustomTables.length > 0 ? worldCustomTables.length : undefined,
    },
    state: {
      label: t('worldSandbox.tabHistory'),
    },
  };

  if (!currentProject) {
    return (
      <div className="world-sandbox-shell" data-testid="world-sandbox-page">
        <PanelEmpty
          iconName="eye"
          title={t('worldState.title')}
          description={t('worldState.noProject')}
        />
      </div>
    );
  }

  return (
    <div className="world-sandbox-shell" data-testid="world-sandbox-page">
      <header className="world-sandbox-header">
        <div className="world-sandbox-header__left">
          <div className="world-sandbox-brand">
            <FluentIcon name="eye" className="world-sandbox-brand__icon" />
            <span>{t('nav.worldSandbox')}</span>
          </div>
          <TabList
            size="small"
            className="world-sandbox-tabs"
            aria-label={t('worldSandbox.tabsLabel')}
            selectedValue={worldActiveTab}
            onTabSelect={(_, data) => {
              const next = data.value as WorldPanelTab;
              if (TAB_ORDER.includes(next)) setWorldActiveTab(next);
            }}
          >
            {TAB_ORDER.map((tab) => (
              <Tab key={tab} id={`${idBase}-tab-${tab}`} value={tab} data-world-sandbox-tab={tab}>
                {tabMeta[tab].label}
                {tabMeta[tab].count !== undefined && (
                  <span className="world-sandbox-tab__count">{tabMeta[tab].count}</span>
                )}
              </Tab>
            ))}
          </TabList>
        </div>
        <div className="world-sandbox-header__right">
          {isSandboxShowcase && (
            <Badge
              shape="rounded"
              appearance="tint"
              color="informative"
              size="small"
              className="world-sandbox-readonly-badge"
              data-testid="world-sandbox-readonly-badge"
            >
              {t('worldSandbox.readonlyPill')}
            </Badge>
          )}
        </div>
      </header>

      <main className="world-sandbox-body">
        <ContentTransition
          transitionKey={worldActiveTab}
          distance={0}
          className="world-sandbox-transition"
        >
          {worldActiveTab === 'undercurrent' && (
            <UndercurrentTab
              t={tTranslate}
              tOr={tOr}
              isSandboxShowcase={isSandboxShowcase}
              resolvedLocale={resolvedLocale}
              projectPath={projectPath}
              creativeFields={creativeFields}
              dashboard={worldSimDashboard}
              resolveSubjectName={resolveSubjectName}
              onFocusActorOnGraph={(actorId) => handleOpenCharacterGraph(actorId)}
              onOpenActorCard={handleOpenSettingCard}
              onOpenSystemTable={(tableId) => {
                useWorldStateStore.getState().selectCustomWorldTable(tableId);
                setWorldActiveTab('tables');
              }}
              onOpenAtlasNode={handleOpenAtlasNode}
              onJumpToOutline={() => setActivePage('outline')}
            />
          )}
          {worldActiveTab === 'epistemic' && (
            <EpistemicTab
              summary={epistemicSummary}
              loading={epistemicLoading}
              error={epistemicError}
              onRetry={retryEpistemic}
              resolveSubjectName={resolveSubjectName}
              onJumpSubject={handleJumpSubject}
              onFocusGraph={handleOpenCharacterGraph}
              t={tTranslate}
              tOr={tOr}
            />
          )}
          {worldActiveTab === 'tables' && (
            <TablesWorkbenchTab
              panelId={`${idBase}-panel-tables`}
              labelledBy={`${idBase}-tab-tables`}
              isSandboxShowcase={isSandboxShowcase}
              resolvedLocale={resolvedLocale}
              t={tTranslate}
            />
          )}
          {worldActiveTab === 'state' && (
            <ChangeLogTab
              t={tTranslate}
              tOr={tOr}
              creativeFields={creativeFields}
              novelChapters={novelChapters}
              atlasSnapshot={atlasSnapshot}
              epistemicSummary={epistemicSummary}
              resolveSubjectName={resolveSubjectName}
              onOpenSettingCard={handleOpenSettingCard}
              onOpenCharacterGraph={handleOpenCharacterGraph}
              onOpenAtlasFocus={handleOpenAtlasFocus}
              onOpenUndercurrent={() => setWorldActiveTab('undercurrent')}
              onJumpChapter={handleJumpToChapter}
            />
          )}
        </ContentTransition>
      </main>
    </div>
  );
}

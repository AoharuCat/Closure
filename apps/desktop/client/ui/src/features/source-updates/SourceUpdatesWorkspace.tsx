import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import './source-updates.css';
import {
  WORKBENCH_SOURCE_UPDATE_STAGES,
  type SourceUpdateCatalogRow,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import {
  canUpdateSourceRow,
  getCatalogStageState,
  isNotApplicableStageState,
  isStageSettled,
  useSourceUpdatesStore,
} from '../../shared/store/sourceUpdatesStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { DetailPane } from '../../shared/components/detail-pane';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelFooter,
  PanelHeader,
  PanelLoading,
  PanelShell,
  PanelToolbar,
} from '../../shared/components/panel';
import {
  Badge,
  Button,
  Checkbox,
  FluentIcon,
  Input,
  Select,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  TableSelectionCell,
} from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { Collapsible } from '../../shared/components/Collapsible';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import {
  ContentRatingBadge,
  EnhancedGoalStatusStrip,
  EnhancedRuntimeErrorBanner,
  findChapterSourceRating,
  useProjectPersistedChapterRatings,
  type FallbackPersistedRatingItem,
} from '../../shared/components/enhanced';
import { useEnhancedGenerationRuntime } from '../../shared/hooks/useEnhancedGenerationRuntime';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { SourceUpdateAxisUsageSection } from './SourceUpdateAxisUsageSection';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

const LazyFocusedRepairSection = lazy(() =>
  import('./FocusedRepairSection').then((m) => ({ default: m.FocusedRepairSection })),
);

const stageKeys = WORKBENCH_SOURCE_UPDATE_STAGES;
type RowStatus = 'current' | 'needs' | 'blocked';
function rowStatus(row: SourceUpdateCatalogRow | undefined): RowStatus {
  if (!row || row.sourceState.status !== 'current') return 'blocked';
  const presentStates = stageKeys
    .map((stage) => getCatalogStageState(row, stage))
    .filter((st): st is NonNullable<typeof st> => st !== undefined);
  if (
    presentStates.length === 0 ||
    presentStates.some((st) => st.status === 'unavailable' && !isNotApplicableStageState(st))
  )
    return 'blocked';
  return presentStates.every((st) => isStageSettled(st)) ? 'current' : 'needs';
}

/** Both entry points reuse this projection of the same native action and source readers. */
export function SourceUpdatesWorkspace() {
  const appState = useAppStore(
    useShallow((s) => ({
      locale: s.resolvedLocale,
      project: s.currentProject,
      chapters: s.novelChapters,
    })),
  );
  const suState = useSourceUpdatesStore(
    useShallow((s) => ({
      mode: s.sourceUpdatesMode,
      focused: s.sourceUpdatesChapterId,
      detailOpen: s.sourceUpdatesDetailOpen,
      rows: s.sourceUpdatesRows,
      selected: s.sourceUpdatesSelected,
      stages: s.sourceUpdatesStages,
      view: s.sourceUpdatesView,
      pending: s.sourceUpdatesPending,
      resume: s.sourceUpdatesResume,
      tasks: s.sourceUpdatesTasks,
      cursor: s.sourceUpdatesTasksCursor,
      previousTasks: s.sourceUpdatesTasksHasPrevious,
      historyReadFailed: s.sourceUpdatesTasksReadFailed,
      busy: s.sourceUpdatesBusy,
      controlBusy: s.sourceUpdatesControlBusy,
      loading: s.sourceUpdatesLoading,
      error: s.sourceUpdatesError,
      checked: s.sourceUpdatesCheckedAt,
    })),
  );
  const state = { ...appState, ...suState };
  const { t } = useI18n(state.locale);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(0);
  const [tab, setTab] = useState<'source' | 'task'>('source');
  const [width, setWidth] = useState(380);
  const [rangeOpen, setRangeOpen] = useState(false);
  const [selectionCleared, setSelectionCleared] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [scanRefresh, setScanRefresh] = useState(0);
  const returnFocus = useRef<HTMLElement | null>(null);
  const qualifiedView = useRef<string | null>(null);
  const projectPath = state.project?.path;
  const projectId = state.project?.projectId;
  const operationId = state.view?.operation.originalRequestId;
  const axisUsage = state.view?.axisUsage;
  const enhancedOperationScope = state.view?.operation
    ? { kind: 'operation' as const, operation: state.view.operation }
    : null;
  const enhancedRuntime = useEnhancedGenerationRuntime(enhancedOperationScope);
  const persistedChapterRatings = useProjectPersistedChapterRatings(projectPath, state.chapters);
  const chapterRatingByChapterId = useMemo(() => {
    const map = new Map<string, NonNullable<ReturnType<typeof findChapterSourceRating>>>();
    for (const chapter of state.chapters) {
      for (const item of enhancedRuntime.goals) {
        const match = findChapterSourceRating(item.ratings, chapter.id);
        if (match) {
          map.set(chapter.id, match);
          break;
        }
      }
    }
    return map;
  }, [state.chapters, enhancedRuntime.goals]);
  const fallbackTaskPersistedRatings = useMemo<FallbackPersistedRatingItem[]>(() => {
    const ids =
      state.view?.packet.selections.map((sel) => sel.chapterId) ??
      (state.focused ? [state.focused] : []);
    const out: FallbackPersistedRatingItem[] = [];
    for (const id of ids) {
      const tag = persistedChapterRatings[id];
      if (tag) out.push({ id, tag, sourceDomain: 'chapter-file' });
    }
    return out;
  }, [state.view?.packet.selections, state.focused, persistedChapterRatings]);
  const viewResumePending =
    state.resume &&
    state.view &&
    state.resume.packetHash === state.view.packetHash &&
    sameProjectPath(state.resume.operation.projectPath, state.view.operation.projectPath) &&
    state.resume.operation.sessionId === state.view.operation.sessionId &&
    state.resume.operation.originalRequestId === state.view.operation.originalRequestId;
  const batch = state.mode === 'batch';
  const chapters = useMemo(
    () => [...state.chapters].sort((a, b) => a.sortOrder - b.sortOrder),
    [state.chapters],
  );
  const candidates = chapters.filter((chapter) => {
    const n = chapter.sortOrder + 1;
    return (
      (!query.trim() ||
        `${chapter.title} ${chapter.id}`
          .toLocaleLowerCase()
          .includes(query.trim().toLocaleLowerCase())) &&
      (!from || n >= Number(from)) &&
      (!to || n <= Number(to))
    );
  });
  const candidatesKey = JSON.stringify(candidates.map((chapter) => chapter.id));
  const filtered = candidates.filter(
    (chapter) => status === 'all' || rowStatus(state.rows[chapter.id]) === status,
  );
  const pageCount = Math.max(1, Math.ceil(filtered.length / 32));
  const safePage = Math.min(page, pageCount - 1);
  const visible = filtered.slice(safePage * 32, (safePage + 1) * 32);
  const visibleKey = JSON.stringify(visible.map((chapter) => chapter.id));
  const focused = chapters.find((chapter) => chapter.id === state.focused);
  const row = state.focused ? state.rows[state.focused] : undefined;
  const eligible = visible
    .filter((chapter) => canUpdateSourceRow(state.rows[chapter.id], state.stages))
    .map((chapter) => chapter.id);
  const checked = eligible.length > 0 && eligible.every((id) => state.selected.includes(id));
  const mixed = !checked && eligible.some((id) => state.selected.includes(id));
  const canBegin =
    state.selected.length > 0 &&
    !state.busy &&
    !state.pending &&
    !state.resume &&
    state.selected.every((id) => canUpdateSourceRow(state.rows[id], state.stages));

  useEffect(() => {
    const element = document.activeElement;
    if (element instanceof HTMLElement) returnFocus.current = element;
    return () => {
      const current = useAppStore.getState().currentProject;
      if (
        projectPath &&
        sameProjectPath(current?.path, projectPath) &&
        current?.projectId === projectId &&
        returnFocus.current?.isConnected
      )
        returnFocus.current.focus();
    };
  }, [projectPath, projectId]);
  useEffect(() => {
    if (!projectPath) return;
    const ids: string[] = JSON.parse(visibleKey);
    if (batch && status === 'all' && ids.length)
      void useSourceUpdatesStore.getState().loadSourceUpdatesRows(ids);
  }, [batch, status, projectPath, projectId, visibleKey]);
  useEffect(() => {
    if (!batch || status === 'all' || !projectPath) {
      setScanning(false);
      return;
    }
    let current = true;
    const ids: string[] = JSON.parse(candidatesKey);
    setScanning(true);
    void (async () => {
      for (let i = 0; i < ids.length && current; i += 32) {
        await useSourceUpdatesStore.getState().loadSourceUpdatesRows(ids.slice(i, i + 32));
        if (useSourceUpdatesStore.getState().sourceUpdatesError === 'readFailed') break;
      }
      if (current) setScanning(false);
    })();
    return () => {
      current = false;
    };
  }, [batch, status, candidatesKey, projectPath, projectId, scanRefresh]);
  useEffect(() => {
    if (!projectPath || !state.focused || batch) return;
    void useSourceUpdatesStore.getState().loadSourceUpdatesRows([state.focused]);
  }, [batch, projectPath, projectId, state.focused]);
  useEffect(() => {
    if (projectPath) void useSourceUpdatesStore.getState().loadSourceUpdatesTasks();
  }, [projectPath, projectId]);
  useEffect(() => {
    if (operationId) setTab('task');
  }, [operationId]);
  useEffect(() => {
    if (state.focused) setTab('source');
  }, [state.focused]);
  useEffect(() => {
    if (!state.view || state.view.state === 'running' || !projectPath) return;
    const key = JSON.stringify([
      projectPath,
      projectId,
      state.view.operation,
      state.view.state,
      state.view.packetHash,
      state.view.latestResume,
    ]);
    if (qualifiedView.current === key) return;
    qualifiedView.current = key;
    if (batch && status !== 'all') {
      setScanRefresh((value) => value + 1);
      return;
    }
    const ids: string[] = batch ? JSON.parse(visibleKey) : state.focused ? [state.focused] : [];
    if (ids.length) void useSourceUpdatesStore.getState().loadSourceUpdatesRows(ids);
  }, [state.view, batch, status, state.focused, projectPath, projectId, visibleKey]);
  const filterChanged = (change: () => void) => {
    if (state.selected.length) setSelectionCleared(true);
    useSourceUpdatesStore.getState().clearSourceUpdatesSelection();
    change();
    setPage(0);
  };
  const refresh = () => {
    const ids = batch ? visible.map((chapter) => chapter.id) : state.focused ? [state.focused] : [];
    if (batch && status !== 'all') setScanRefresh((value) => value + 1);
    else if (ids.length) void useSourceUpdatesStore.getState().loadSourceUpdatesRows(ids);
    void useSourceUpdatesStore.getState().loadSourceUpdatesTasks();
    if (state.view) void useSourceUpdatesStore.getState().refreshSourceUpdate();
  };
  const begin = (ids?: string[]) => {
    setTab('task');
    void useSourceUpdatesStore.getState().beginSourceUpdate(ids);
  };
  const stageList = (item: SourceUpdateCatalogRow | undefined) => (
    <dl className="source-updates-stages">
      {stageKeys.map((stage) => {
        const stageState = getCatalogStageState(item, stage);
        const statusValue = !item
          ? 'unavailable'
          : isNotApplicableStageState(stageState)
            ? 'not-applicable'
            : (stageState?.status ?? 'unverified');
        return (
          <div key={stage} data-source-stage={stage}>
            <dt>{t(`sourceUpdates.stages.${stage}`)}</dt>
            <dd>
              <Badge appearance="tint" color={statusValue === 'current' ? 'success' : 'subtle'}>
                {t(`sourceUpdates.states.${statusValue}`)}
              </Badge>
            </dd>
          </div>
        );
      })}
    </dl>
  );
  const error = state.error && (
    <PanelError
      message={t(`sourceUpdates.errors.${state.error}`)}
      onRetry={
        state.pending || state.resume
          ? () => {
              void useSourceUpdatesStore.getState().checkPendingSourceUpdate();
            }
          : refresh
      }
      retryLabel={t(
        state.pending || state.resume ? 'sourceUpdates.check' : 'sourceUpdates.refresh',
      )}
      retryDisabled={state.controlBusy}
    />
  );
  const detail = state.detailOpen && (
    <DetailPane
      open
      onClose={() => useSourceUpdatesStore.getState().closeSourceUpdatesDetail()}
      label={t('sourceUpdates.details')}
      closeLabel={t('sourceUpdates.close')}
      resizeLabel={t('sourceUpdates.resize')}
      width={width}
      onResize={(delta) => setWidth((value) => Math.max(320, Math.min(560, value + delta)))}
      className="source-updates-detail"
      title={
        tab === 'task' ? t('sourceUpdates.task') : (focused?.title ?? t('sourceUpdates.details'))
      }
      tabs={[
        { value: 'source', label: t('sourceUpdates.source') },
        { value: 'task', label: t('sourceUpdates.task') },
      ]}
      selectedTab={tab}
      onTabSelect={setTab}
      tabsLabel={t('sourceUpdates.detailTabs')}
      actions={
        <Button appearance="subtle" size="small" onClick={refresh}>
          {t('sourceUpdates.refresh')}
        </Button>
      }
    >
      {tab === 'source' ? (
        <>
          {focused ? (
            <>
              <p className="source-updates-identity">
                {t('sourceUpdates.chapter', { n: focused.sortOrder + 1 })}
              </p>
              {(chapterRatingByChapterId.get(focused.id) ||
                persistedChapterRatings[focused.id]) && (
                <ContentRatingBadge
                  rating={chapterRatingByChapterId.get(focused.id)}
                  persistedTag={persistedChapterRatings[focused.id] ?? null}
                  density="header"
                  locale={state.locale}
                />
              )}
              {state.loading && !row ? (
                <PanelLoading label={t('sourceUpdates.loading')} rows={3} />
              ) : (
                stageList(row)
              )}
              {row && row.sourceState.status !== 'current' && (
                <AlertBanner intent="warning">{t('sourceUpdates.sourceUnavailable')}</AlertBanner>
              )}
              <p className="source-updates-note">{t('sourceUpdates.diagnosticsReadOnly')}</p>
              <Button
                appearance="primary"
                disabled={
                  !canUpdateSourceRow(row, state.stages) ||
                  state.busy ||
                  !!state.pending ||
                  !!state.resume
                }
                onClick={() => begin([focused.id])}
              >
                {t('sourceUpdates.updateOne')}
              </Button>
              <Button
                appearance="subtle"
                onClick={() =>
                  useSourceUpdatesStore.getState().showSourceUpdates('batch', focused.id)
                }
              >
                {t('sourceUpdates.viewAll')}
              </Button>
              {projectPath && (
                <Suspense fallback={null}>
                  <LazyFocusedRepairSection
                    projectPath={projectPath}
                    projectId={projectId}
                    chapterId={focused.id}
                    isSandbox={isSandboxShowcaseMeta(state.project) || projectId === '00000'}
                    locale={state.locale}
                    onWorldMutated={() => {
                      void useSourceUpdatesStore.getState().loadSourceUpdatesRows([focused.id]);
                    }}
                  />
                </Suspense>
              )}
            </>
          ) : (
            <PanelEmpty
              title={t('sourceUpdates.selectSource')}
              decorated={false}
              iconName="document"
            />
          )}
        </>
      ) : (
        <>
          {state.view ? (
            <>
              {state.busy && (
                <InlineNotice
                  intent="neutral"
                  compact
                  animated={false}
                  role="status"
                  className="source-updates-note"
                >
                  {t('sourceUpdates.awaitingReceipt')}
                </InlineNotice>
              )}
              <Badge appearance="tint">{t(`sourceUpdates.taskStates.${state.view.state}`)}</Badge>
              <p className="source-updates-identity">
                {t('sourceUpdates.actionIdentity', { id: state.view.operation.originalRequestId })}
              </p>
              <p>{t('sourceUpdates.scopeCount', { n: state.view.packet.selections.length })}</p>
              <ul className="source-updates-scope">
                {state.view.packet.selections.map((selection) => {
                  const chapter = chapters.find((item) => item.id === selection.chapterId);
                  return (
                    <li key={selection.chapterId}>
                      {chapter
                        ? t('sourceUpdates.chapter', { n: chapter.sortOrder + 1 })
                        : t('sourceUpdates.unmappedChapter')}
                      <span>{chapter?.title ?? selection.chapterId}</span>
                    </li>
                  );
                })}
              </ul>
              <p className="source-updates-note">{t('sourceUpdates.scopeLabelsNote')}</p>
              <p className="source-updates-note">{t('sourceUpdates.actualStatus')}</p>
              {enhancedRuntime.status === 'error' && (
                <EnhancedRuntimeErrorBanner
                  locale={state.locale}
                  onRetry={() => {
                    void enhancedRuntime.refresh();
                  }}
                />
              )}
              {enhancedRuntime.goals.length > 0 && (
                <div className="enhanced-goal-strip-stack">
                  {enhancedRuntime.goals.map((entry) => (
                    <EnhancedGoalStatusStrip
                      key={`${entry.goal.ref.operation.originalRequestId}:${entry.goal.ref.goalKey}`}
                      entry={entry}
                      fallbackPersistedRatings={fallbackTaskPersistedRatings}
                      locale={state.locale}
                    />
                  ))}
                </div>
              )}
              <div className="source-updates-actions">
                <Button
                  onClick={() => {
                    void useSourceUpdatesStore.getState().refreshSourceUpdate();
                  }}
                >
                  {t('sourceUpdates.refresh')}
                </Button>
                {state.view.state === 'prepared' && state.pending?.operation && (
                  <Button
                    appearance="primary"
                    disabled={state.busy}
                    onClick={() => {
                      void useSourceUpdatesStore.getState().continueSourceUpdate();
                    }}
                  >
                    {t('sourceUpdates.continue')}
                  </Button>
                )}
                {['prepared', 'running'].includes(state.view.state) && (
                  <Button
                    disabled={state.controlBusy}
                    onClick={() => {
                      void useSourceUpdatesStore.getState().stopSourceUpdate();
                    }}
                  >
                    {t('sourceUpdates.stop')}
                  </Button>
                )}
                {['recovery', 'blocked', 'stopped'].includes(state.view.state) && (
                  <Button
                    disabled={state.controlBusy}
                    onClick={() => {
                      void useSourceUpdatesStore.getState().reconcileSourceUpdate();
                    }}
                  >
                    {t('sourceUpdates.check')}
                  </Button>
                )}
                {['recovery', 'blocked'].includes(state.view.state) &&
                  !state.pending &&
                  !state.resume &&
                  state.view.latestResume?.state !== 'unfinished' && (
                    <Button
                      disabled={state.busy || state.controlBusy}
                      onClick={() => {
                        void useSourceUpdatesStore.getState().resumeSourceUpdate();
                      }}
                    >
                      {t('sourceUpdates.resume')}
                    </Button>
                  )}
              </div>
              <section
                className="source-updates-result"
                aria-label={t('sourceUpdates.axisUsage.title')}
              >
                <h3 className="source-updates-subtitle">{t('sourceUpdates.axisUsage.title')}</h3>
                <p className="source-updates-note">{t('sourceUpdates.axisUsage.readOnly')}</p>
                {axisUsage ? (
                  <SourceUpdateAxisUsageSection axisUsage={axisUsage} t={t} />
                ) : (
                  <InlineNotice
                    intent="neutral"
                    compact
                    animated={false}
                    role="status"
                    className="source-updates-note"
                  >
                    {t('sourceUpdates.axisUsage.unavailable')}
                  </InlineNotice>
                )}
              </section>
              <section
                className="source-updates-result"
                aria-label={t('sourceUpdates.lastReceipt')}
              >
                <h3 className="source-updates-subtitle">{t('sourceUpdates.lastReceipt')}</h3>
                {state.view.lastResult ? (
                  <>
                    {(viewResumePending || state.view.latestResume?.state === 'unfinished') && (
                      <InlineNotice
                        intent="neutral"
                        compact
                        animated={false}
                        role="status"
                        className="source-updates-note"
                      >
                        {t('sourceUpdates.previousReceipt')}
                      </InlineNotice>
                    )}
                    <p className="source-updates-identity">
                      {t('sourceUpdates.receiptIdentity', { id: state.view.lastResult.actionId })}
                    </p>
                    <p className="source-updates-note">
                      {t('sourceUpdates.historicalQualification')}
                    </p>
                    <ul className="source-updates-results">
                      {state.view.lastResult.stages.map((result) => {
                        const chapter = chapters.find((item) => item.id === result.chapterId);
                        return (
                          <li key={`${result.chapterId}:${result.stage}`}>
                            <strong>
                              {chapter
                                ? `${t('sourceUpdates.chapter', { n: chapter.sortOrder + 1 })} · ${chapter.title}`
                                : `${t('sourceUpdates.unmappedChapter')} · ${result.chapterId}`}
                            </strong>
                            <span>{t(`sourceUpdates.stages.${result.stage}`)}</span>
                            <div className="source-updates-actions">
                              <Badge appearance="tint">
                                {t(`sourceUpdates.outcomes.${result.outcome}`)}
                              </Badge>
                              {result.qualification && (
                                <Badge
                                  appearance="tint"
                                  color={
                                    result.qualification.status === 'current' ? 'success' : 'subtle'
                                  }
                                >
                                  {t(
                                    `sourceUpdates.states.${isNotApplicableStageState(result.qualification) ? 'not-applicable' : result.qualification.status}`,
                                  )}
                                </Badge>
                              )}
                            </div>
                            {(result.detail || result.qualification?.detail) && (
                              <Collapsible
                                className="closure-disclosure"
                                headerClassName="closure-disclosure__trigger"
                                bodyClassName="closure-disclosure__body"
                                chevron="start"
                                chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                                header={t('sourceUpdates.resultDetail')}
                              >
                                {result.detail && <p>{result.detail}</p>}
                                {result.qualification?.detail && (
                                  <p>{result.qualification.detail}</p>
                                )}
                              </Collapsible>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    {state.view.lastResult.stages.length === 0 && (
                      <p>{t('sourceUpdates.noStageReceipt')}</p>
                    )}
                    <p className="source-updates-note">{t('sourceUpdates.absentReceipt')}</p>
                  </>
                ) : (
                  <p className="source-updates-note">{t('sourceUpdates.noStageReceipt')}</p>
                )}
              </section>
            </>
          ) : state.busy ? (
            <PanelLoading label={t('sourceUpdates.preparing')} rows={3} />
          ) : (
            <PanelEmpty
              title={t('sourceUpdates.noSelectedTask')}
              decorated={false}
              iconName="history"
            />
          )}
          {(state.pending || state.resume) && (
            <AlertBanner intent="warning">
              {t('sourceUpdates.pendingNotice')}
              <Button
                disabled={state.busy || state.controlBusy}
                onClick={() => {
                  void useSourceUpdatesStore.getState().checkPendingSourceUpdate();
                }}
              >
                {t('sourceUpdates.check')}
              </Button>
              {(!state.pending?.operation || state.resume) && (
                <Button
                  disabled={state.busy || state.controlBusy}
                  onClick={() => {
                    void useSourceUpdatesStore.getState().resendSourceUpdate();
                  }}
                >
                  {t('sourceUpdates.resend')}
                </Button>
              )}
            </AlertBanner>
          )}
          <h3 className="source-updates-subtitle">{t('sourceUpdates.recent')}</h3>
          {state.historyReadFailed && (
            <AlertBanner intent="error">
              {t('sourceUpdates.errors.historyReadFailed')}
              <Button
                appearance="subtle"
                size="small"
                onClick={() => {
                  void useSourceUpdatesStore.getState().loadSourceUpdatesTasks();
                }}
              >
                {t('sourceUpdates.refresh')}
              </Button>
            </AlertBanner>
          )}
          {state.tasks.map((task) => (
            <Button
              key={JSON.stringify(task.operation)}
              appearance="subtle"
              className="source-updates-task-row"
              onClick={() => {
                setTab('task');
                void useSourceUpdatesStore.getState().viewSourceUpdate(task);
              }}
            >
              <span>{t('sourceUpdates.scopeCount', { n: task.packet.selections.length })}</span>
              <span>{t(`sourceUpdates.taskStates.${task.state}`)}</span>
            </Button>
          ))}
          {(state.cursor || state.previousTasks) && (
            <div className="source-updates-actions">
              <Button
                appearance="subtle"
                size="small"
                disabled={!state.previousTasks}
                onClick={() => {
                  void useSourceUpdatesStore.getState().loadPreviousSourceUpdatesTasks();
                }}
              >
                {t('sourceUpdates.previousTasks')}
              </Button>
              <Button
                appearance="subtle"
                size="small"
                disabled={!state.cursor}
                onClick={() => {
                  void useSourceUpdatesStore.getState().loadSourceUpdatesTasks(true);
                }}
              >
                {t('sourceUpdates.moreTasks')}
              </Button>
            </div>
          )}
        </>
      )}
      {!batch && error}
    </DetailPane>
  );
  if (!batch) return detail;
  return (
    <div className="source-updates-workspace" aria-label={t('sourceUpdates.title')}>
      <PanelShell as="section" className="source-updates-main" surface="layer">
        <PanelHeader
          title={t('sourceUpdates.title')}
          count={chapters.length}
          actions={[
            {
              key: 'back',
              icon: <FluentIcon name="chevronLeft" />,
              label: t('sourceUpdates.back'),
              onClick: () => useSourceUpdatesStore.getState().closeSourceUpdates(),
            },
            {
              key: 'history',
              icon: <FluentIcon name="history" />,
              label: t('sourceUpdates.recent'),
              onClick: () => {
                useSourceUpdatesStore.setState({ sourceUpdatesDetailOpen: true });
                setTab('task');
                void useSourceUpdatesStore.getState().loadSourceUpdatesTasks();
              },
            },
            {
              key: 'refresh',
              icon: <FluentIcon name="refresh" />,
              label: t('sourceUpdates.refresh'),
              onClick: refresh,
            },
          ]}
        />
        <PanelToolbar className="source-updates-filters">
          <Input
            aria-label={t('sourceUpdates.search')}
            placeholder={t('sourceUpdates.search')}
            value={query}
            onChange={(_, data) => filterChanged(() => setQuery(data.value))}
          />
          <Select
            aria-label={t('sourceUpdates.statusFilter')}
            value={status}
            onChange={(_, data) => filterChanged(() => setStatus(data.value))}
          >
            {['all', 'needs', 'current', 'blocked'].map((value) => (
              <option key={value} value={value}>
                {t(`sourceUpdates.filters.${value}`)}
              </option>
            ))}
          </Select>
          <Input
            type="number"
            min={1}
            value={from}
            aria-label={t('sourceUpdates.from')}
            placeholder={t('sourceUpdates.from')}
            onChange={(_, data) => filterChanged(() => setFrom(data.value))}
          />
          <Input
            type="number"
            min={1}
            value={to}
            aria-label={t('sourceUpdates.to')}
            placeholder={t('sourceUpdates.to')}
            onChange={(_, data) => filterChanged(() => setTo(data.value))}
          />
        </PanelToolbar>
        <PanelToolbar className="source-updates-selection">
          <span aria-live="polite">
            {t('sourceUpdates.selected', { n: state.selected.length })}
          </span>
          <Button
            appearance="subtle"
            size="small"
            disabled={!state.selected.length}
            onClick={() => useSourceUpdatesStore.getState().clearSourceUpdatesSelection()}
          >
            {t('sourceUpdates.clear')}
          </Button>
          <Button
            appearance="subtle"
            size="small"
            disabled={!state.selected.length}
            onClick={() => setRangeOpen((value) => !value)}
            aria-expanded={rangeOpen}
          >
            {t('sourceUpdates.viewScope')}
          </Button>
          <span className="source-updates-stage-choice">
            {stageKeys.map((stage) => (
              <Checkbox
                key={stage}
                label={t(`sourceUpdates.stages.${stage}`)}
                checked={state.stages.includes(stage)}
                onChange={(_, data) =>
                  filterChanged(() =>
                    useSourceUpdatesStore
                      .getState()
                      .setSourceUpdatesStages(
                        data.checked
                          ? [...state.stages, stage]
                          : state.stages.filter((value) => value !== stage),
                      ),
                  )
                }
              />
            ))}
          </span>
          <Button appearance="primary" disabled={!canBegin} onClick={() => begin()}>
            {t('sourceUpdates.updateSelected', { n: state.selected.length })}
          </Button>
        </PanelToolbar>
        <PanelBody className="source-updates-table-body">
          {error}
          {selectionCleared && (
            <InlineNotice
              intent="neutral"
              compact
              animated={false}
              className="source-updates-note"
              role="status"
            >
              {t('sourceUpdates.selectionCleared')}
            </InlineNotice>
          )}
          {scanning && (
            <InlineNotice
              intent="neutral"
              compact
              animated={false}
              className="source-updates-note"
              role="status"
            >
              {t('sourceUpdates.scanning')}
            </InlineNotice>
          )}
          <CollapseMotion visible={rangeOpen}>
            <div className="closure-collapsible__motion">
              <ul className="source-updates-scope" aria-label={t('sourceUpdates.selectedScope')}>
                {state.selected.map((id) => (
                  <li key={id}>{chapters.find((chapter) => chapter.id === id)?.title ?? id}</li>
                ))}
              </ul>
            </div>
          </CollapseMotion>
          {chapters.length === 0 ? (
            <PanelEmpty
              title={t('sourceUpdates.noSources')}
              iconName="document"
              decorated={false}
            />
          ) : filtered.length === 0 ? (
            scanning ? (
              <PanelLoading label={t('sourceUpdates.scanning')} rows={4} />
            ) : (
              <PanelEmpty
                title={t('sourceUpdates.noMatches')}
                iconName="search"
                decorated={false}
              />
            )
          ) : (
            <Table
              aria-label={t('sourceUpdates.title')}
              size="medium"
              className="source-updates-table"
            >
              <TableHeader>
                <TableRow>
                  <TableSelectionCell
                    type="checkbox"
                    checked={checked ? true : mixed ? 'mixed' : false}
                    checkboxIndicator={{
                      'aria-label': t('sourceUpdates.selectPage'),
                      disabled: eligible.length === 0,
                    }}
                    onClick={() =>
                      useSourceUpdatesStore.getState().selectSourceUpdates(eligible, !checked)
                    }
                  />
                  <TableHeaderCell>{t('sourceUpdates.source')}</TableHeaderCell>
                  <TableHeaderCell>{t('sourceUpdates.statusFilter')}</TableHeaderCell>
                  <TableHeaderCell>{t('sourceUpdates.remaining')}</TableHeaderCell>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((chapter) => {
                  const item = state.rows[chapter.id];
                  const allowed = canUpdateSourceRow(item, state.stages);
                  return (
                    <TableRow
                      key={chapter.id}
                      data-selected={state.selected.includes(chapter.id) || undefined}
                    >
                      <TableSelectionCell
                        type="checkbox"
                        checked={state.selected.includes(chapter.id)}
                        checkboxIndicator={{
                          disabled: !allowed,
                          'aria-label': t('sourceUpdates.selectChapter', {
                            n: chapter.sortOrder + 1,
                          }),
                        }}
                        onClick={() => {
                          if (allowed)
                            useSourceUpdatesStore
                              .getState()
                              .selectSourceUpdates(
                                [chapter.id],
                                !state.selected.includes(chapter.id),
                              );
                        }}
                      />
                      <TableCell>
                        <Button
                          appearance="transparent"
                          className="source-updates-source-name"
                          onClick={() => {
                            setTab('source');
                            useSourceUpdatesStore.getState().showSourceUpdates('batch', chapter.id);
                          }}
                        >
                          <span>{t('sourceUpdates.chapter', { n: chapter.sortOrder + 1 })}</span>
                          <strong>{chapter.title}</strong>
                        </Button>
                        {(chapterRatingByChapterId.get(chapter.id) ||
                          persistedChapterRatings[chapter.id]) && (
                          <ContentRatingBadge
                            rating={chapterRatingByChapterId.get(chapter.id)}
                            persistedTag={persistedChapterRatings[chapter.id] ?? null}
                            density="row"
                            locale={state.locale}
                          />
                        )}
                      </TableCell>
                      <TableCell>
                        {!item && state.loading
                          ? t('sourceUpdates.loading')
                          : t(`sourceUpdates.filters.${rowStatus(item)}`)}
                      </TableCell>
                      <TableCell>
                        {item
                          ? stageKeys
                              .filter((stage) => {
                                const st = getCatalogStageState(item, stage);
                                return st !== undefined && !isStageSettled(st);
                              })
                              .map((stage) => t(`sourceUpdates.stages.${stage}`))
                              .join(' · ') || t('sourceUpdates.none')
                          : t('sourceUpdates.states.unverified')}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </PanelBody>
        <PanelFooter className="source-updates-footer">
          <span>{t('sourceUpdates.page', { page: safePage + 1, total: pageCount })}</span>
          <Button size="small" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>
            {t('sourceUpdates.previous')}
          </Button>
          <Button
            size="small"
            disabled={safePage + 1 >= pageCount}
            onClick={() => setPage(safePage + 1)}
          >
            {t('sourceUpdates.next')}
          </Button>
        </PanelFooter>
      </PanelShell>
      {detail}
    </div>
  );
}

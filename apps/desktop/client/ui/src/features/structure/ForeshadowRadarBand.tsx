import { useId, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { isSceneInEpisode, type SceneGraph } from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Tooltip,
  controlSize,
} from '../../shared/components/fluent';
import { promiseWorkspaceApi } from '../../shared/api/promiseWorkspace';
import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';
import { useSettingStore } from '../../shared/store/settingStore';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { randomUUID } from '../../shared/util/id';
import { useForeshadowStructureBridge } from '../foreshadow/ForeshadowAuthorPanel';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { isSceneGraphLike } from './layout';
import {
  DEFAULT_VISIBLE_RADAR_ROWS,
  applyCadenceUpdateToRegistry,
  applyFeedBeatToRegistry,
  buildForeshadowRadarRows,
  buildMarkersByColumn,
  buildRadarArrangementAction,
  buildRadarCadenceAction,
  buildRadarFeedFocus,
  parsePositiveCadenceInput,
  resolveChapterDraftCadence,
  resolveRadarFeedEpisode,
  safeParseEpisodes,
  type ForeshadowRadarRow,
} from './foreshadowRadarModel';
import { PropCustodyAlertStrip } from './PropCustodyAlertStrip';
import { resolveRadarAllowAdult, scanPropCustodyAlerts } from './propCustodyRadar';
import { hasDesktopMethod } from '../../shared/api/callDesktop';

function hasPromiseWorkspaceBridge(): boolean {
  return (
    typeof window !== 'undefined' &&
    hasDesktopMethod('setting', 'readPromiseWorkspace') &&
    hasDesktopMethod('setting', 'commitPromiseWorkspace')
  );
}

type ForeshadowRadarBandProps = {
  chapterTrackCount: number;
};

/**
 * Collapsible Foreshadow Radar band (吊驴草伏笔雷达) rendered as a DIRECT child
 * of `.structure-canvas` using CSS `subgrid`.
 *
 * - Default compact mode stays `<= 96px` tall, surfacing overdue & high-priority
 *   items at the top with an expand/collapse control for remaining entries.
 * - Shows plant / feed / payoff lifelines aligned to chapter tracks.
 * - Marks overdue alerts based on `cadenceChapters` with 1-click
 *   `[在对应章补喂草拍]` and inline cadence adjustment.
 */
export function ForeshadowRadarBand({ chapterTrackCount }: ForeshadowRadarBandProps) {
  const { selectSettingCard, requestSettingDetailOpen } = useSettingStore(
    useShallow((s) => ({
      selectSettingCard: s.selectSettingCard,
      requestSettingDetailOpen: s.requestSettingDetailOpen,
    })),
  );
  const {
    rawRegistry,
    rawEpisodes,
    rawSceneGraph,
    rawAssetCards,
    novelChapters,
    writingRulesByPath,
    resolvedLocale,
    currentProject,
    updateField,
    setActivePage,
  } = useAppStore(
    useShallow((s) => ({
      rawRegistry: s.creativeFields.promise_registry,
      rawEpisodes: s.creativeFields.episode_outlines,
      rawSceneGraph: s.creativeFields.scene_graph,
      rawAssetCards: s.creativeFields.asset_cards,
      novelChapters: s.novelChapters,
      writingRulesByPath: s.projectWritingRulesByPath,
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      updateField: s.updateField,
      setActivePage: s.setActivePage,
    })),
  );
  const setStructureChapterFocus = useStructureStore((s) => s.setStructureChapterFocus);
  const { t } = useI18n(resolvedLocale);
  const foreshadowBridge = useForeshadowStructureBridge();
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const [expanded, setExpanded] = useState(false);
  const bandId = useId();
  const [cadenceDraftById, setCadenceDraftById] = useState<Record<string, string>>({});

  const sceneGraph = isSceneGraphLike(rawSceneGraph) ? (rawSceneGraph as SceneGraph) : undefined;
  const effectiveRegistry = foreshadowBridge?.liveRegistry ?? rawRegistry;

  const episodes = useMemo(() => safeParseEpisodes(rawEpisodes), [rawEpisodes]);
  const propCustodyAlerts = useMemo(() => {
    const normPath = currentProject?.path
      ? normalizeProjectPathForCompare(currentProject.path)
      : '';
    const allowAdult = resolveRadarAllowAdult({
      project: currentProject,
      writingRulesProfile: normPath
        ? writingRulesByPath?.[normPath]?.bookDistributionProfile
        : undefined,
    });
    const chapters = novelChapters.map((ch) => ({
      order: ch.sortOrder,
      title: ch.title,
      summary: ch.summary,
    }));
    return scanPropCustodyAlerts({ assetCards: rawAssetCards, chapters, allowAdult });
  }, [rawAssetCards, novelChapters, currentProject, writingRulesByPath]);
  const propStripOffset = propCustodyAlerts.length > 0 ? 1 : 0;
  const handleOpenPropCard = (propId: string) => {
    selectSettingCard(propId);
    requestSettingDetailOpen();
    setActivePage('setting');
  };

  const rows = useMemo(
    () =>
      buildForeshadowRadarRows({
        rawRegistry: effectiveRegistry,
        rawEpisodes,
        sceneGraph,
        chapterTrackCount,
      }),
    [effectiveRegistry, rawEpisodes, sceneGraph, chapterTrackCount],
  );

  const overdueCount = useMemo(() => rows.filter((r) => r.overdueBy > 0).length, [rows]);
  const visibleRows = expanded ? rows : rows.slice(0, DEFAULT_VISIBLE_RADAR_ROWS);
  const hiddenCount = Math.max(0, rows.length - visibleRows.length);

  const commitWorkspaceAction = async (
    projectDir: string,
    build: (snap: Extract<Awaited<ReturnType<typeof promiseWorkspaceApi.read>>, { ok: true }>) => {
      action: Parameters<typeof promiseWorkspaceApi.commit>[0]['actions'][number];
      onCommitted?: () => void;
    } | null,
  ) => {
    try {
      const snap = await promiseWorkspaceApi.read({ projectDir });
      if (!sameProjectPath(useAppStore.getState().currentProject?.path, projectDir)) return;
      if (!snap.ok) {
        useToastStore.getState().showToast(snap.message, 'error');
        return;
      }
      const plan = build(snap);
      if (!plan) return;
      const committed = await promiseWorkspaceApi.commit({
        projectDir,
        expectedSource: snap.source,
        actionKey: randomUUID(),
        actions: [plan.action],
      });
      if (!sameProjectPath(useAppStore.getState().currentProject?.path, projectDir)) return;
      if (!committed.ok) {
        useToastStore.getState().showToast(committed.message, 'error');
        return;
      }
      if (committed.promiseRegistry) {
        useAppStore.setState((s) => ({
          creativeFields: { ...s.creativeFields, promise_registry: committed.promiseRegistry },
        }));
      }
      foreshadowBridge?.syncExternalRegistryMutation?.();
      plan.onCommitted?.();
    } catch (err) {
      if (!sameProjectPath(useAppStore.getState().currentProject?.path, projectDir)) return;
      useToastStore.getState().showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleFeedBeat = async (row: ForeshadowRadarRow) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const targetEp = resolveRadarFeedEpisode(episodes, row);
    const episodeId = targetEp?.id ?? `ep-${row.suggestedFeedChapter + 1}`;
    const targetScene = sceneGraph?.nodes.find(
      (n) => n.episodeId === episodeId || n.presentationOrder?.chapter === row.suggestedFeedChapter,
    );
    const note = t('structure.radar.feedBeatNote', {
      title: row.title,
      n: row.suggestedFeedChapter + 1,
    });
    const focusLabel = t('structure.radar.feedFocusLabel', { title: row.title });
    const projectDir = currentProject?.path;
    if (projectDir && hasPromiseWorkspaceBridge()) {
      await commitWorkspaceAction(projectDir, (snap) => {
        const resolvedEp = resolveRadarFeedEpisode(snap.episodeOutlines ?? episodes, row);
        if (!resolvedEp) {
          useToastStore.getState().showToast(t('structure.promise.commitFailed'), 'error');
          return null;
        }
        const boundScene = snap.graph?.nodes.find((n) => isSceneInEpisode(n, resolvedEp.id));
        return {
          action: buildRadarArrangementAction({
            arrangementId: `arr-feed-${randomUUID().slice(0, 8)}`,
            promiseId: row.promiseId,
            episodeId: resolvedEp.id,
            sceneRef: boundScene?.id,
            note,
          }),
          onCommitted: () =>
            setStructureChapterFocus(buildRadarFeedFocus(resolvedEp, row, focusLabel)),
        };
      });
      return;
    }

    const next = applyFeedBeatToRegistry({
      rawRegistry: rawRegistry ?? effectiveRegistry,
      promiseId: row.promiseId,
      episodeId,
      sceneRef: targetScene?.id,
      note,
    });
    updateField('promise_registry', next);
    foreshadowBridge?.syncExternalRegistryMutation?.();
    setStructureChapterFocus(buildRadarFeedFocus(targetEp, row, focusLabel));
  };

  const handleSaveCadence = async (row: ForeshadowRadarRow, rawValue: string) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const cadenceInput = parsePositiveCadenceInput(rawValue);
    if (!cadenceInput.valid) return;
    const parsed = cadenceInput.value;
    const projectDir = currentProject?.path;
    if (projectDir && hasPromiseWorkspaceBridge()) {
      await commitWorkspaceAction(projectDir, (snap) => {
        const existing = snap.promiseRegistry?.promises.find((p) => p.id === row.promiseId);
        return existing ? { action: buildRadarCadenceAction(existing, parsed) } : null;
      });
      return;
    }

    const next = applyCadenceUpdateToRegistry({
      rawRegistry: rawRegistry ?? effectiveRegistry,
      promiseId: row.promiseId,
      cadenceChapters: parsed ?? undefined,
    });
    updateField('promise_registry', next);
    foreshadowBridge?.syncExternalRegistryMutation?.();
  };

  const trackCols = Math.max(chapterTrackCount, 1);

  return (
    <section
      id={bandId}
      className={`structure-subgrid-band structure-foreshadow-radar-band${expanded ? ' structure-foreshadow-radar-band--expanded' : ' structure-foreshadow-radar-band--compact'}`}
      data-subgrid-band="foreshadowRadar"
      data-radar-expanded={expanded ? 'true' : 'false'}
      aria-label={t('structure.bands.foreshadowRadar')}
    >
      {/* Header strip */}
      <div className="structure-radar-header" style={{ gridColumn: '1 / -1', gridRow: 1 }}>
        <div className="structure-subgrid-band__sticky-header">
          <div className="structure-radar-header__left">
            <span className="structure-subgrid-band__title">
              {t('structure.bands.foreshadowRadar')}
            </span>
            <span className="structure-subgrid-band__count">{rows.length}</span>
            {overdueCount > 0 && (
              <span
                className="structure-radar-overdue-summary"
                data-radar-overdue-total={overdueCount}
              >
                <FluentIcon name="warning" width={12} height={12} />{' '}
                {t('structure.radar.overdueSummary', { n: overdueCount })}
              </span>
            )}
            <span className="structure-radar-legend">{t('structure.radar.lifelineLegend')}</span>
          </div>
          <div className="structure-radar-header__actions">
            {rows.length > DEFAULT_VISIBLE_RADAR_ROWS && (
              <Button
                size={controlSize.compact}
                appearance="subtle"
                icon={
                  <FluentIcon
                    name="chevronDown"
                    className={`structure-radar-chevron${expanded ? ' is-open' : ''}`}
                  />
                }
                iconPosition="after"
                aria-expanded={expanded}
                aria-controls={bandId}
                data-action="radar-toggle-expand"
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded
                  ? t('structure.radar.collapse')
                  : t('structure.radar.expandAll', { n: hiddenCount })}
              </Button>
            )}
            {foreshadowBridge && (
              <Button
                size={controlSize.compact}
                appearance="subtle"
                data-action="radar-open-list"
                onClick={() => foreshadowBridge.setOpen(true)}
              >
                {t('structure.radar.openFullList')}
              </Button>
            )}
          </div>
        </div>
      </div>

      <PropCustodyAlertStrip
        alerts={propCustodyAlerts}
        onOpenPropCard={handleOpenPropCard}
        gridRow={2}
      />

      {/* Lifeline rows aligned 1:1 to chapter columns via subgrid */}
      {rows.length === 0 ? (
        <div
          className="structure-subgrid-band__empty"
          style={{ gridColumn: '1 / -1', gridRow: 2 + propStripOffset }}
        >
          {t('structure.radar.empty')}
        </div>
      ) : (
        visibleRows.map((row, idx) => {
          const gridRow = idx + 2 + propStripOffset;
          const markersByCol = buildMarkersByColumn(row.markers);
          const draftVal = resolveChapterDraftCadence(row, cadenceDraftById);

          return (
            <div
              key={row.promiseId}
              className={`structure-radar-row${row.overdueBy > 0 ? ' structure-radar-row--overdue' : ''}`}
              style={{ gridColumn: '1 / -1', gridRow }}
              data-radar-promise-id={row.promiseId}
              data-radar-overdue={row.overdueBy}
            >
              <div className="structure-radar-row__label" style={{ gridColumn: 1 }}>
                <div className="structure-radar-row__top">
                  <Button
                    appearance="transparent"
                    size="small"
                    type="button"
                    className="structure-radar-row__title"
                    title={row.summary || row.title}
                    onClick={() => {
                      if (foreshadowBridge?.openPromiseById) {
                        foreshadowBridge.openPromiseById(row.promiseId);
                      } else if (row.firstChapter !== undefined) {
                        setStructureChapterFocus({
                          chapterFrom: row.firstChapter,
                          chapterTo: row.lastChapter ?? row.firstChapter,
                          label: row.title,
                        });
                      }
                    }}
                  >
                    {row.title}
                  </Button>
                  {row.overdueBy > 0 && (
                    <span
                      className="structure-radar-overdue-pill"
                      data-radar-overdue-badge={row.promiseId}
                    >
                      <FluentIcon name="warning" width={11} height={11} />{' '}
                      {t('structure.radar.overdueTag', { n: row.overdueBy })}
                    </span>
                  )}
                </div>

                <div className="structure-radar-row__controls">
                  {row.status === 'open' && !row.hasPayoff && (
                    <Button
                      size={controlSize.compact}
                      appearance="subtle"
                      className="structure-radar-row__btn"
                      data-action="radar-feed-beat"
                      data-promise-id={row.promiseId}
                      onClick={() => {
                        void handleFeedBeat(row);
                      }}
                    >
                      {t('structure.radar.feedBeatAtChapter', { n: row.suggestedFeedChapter + 1 })}
                    </Button>
                  )}
                  <Popover positioning="below-start">
                    <PopoverTrigger disableButtonEnhancement>
                      <Button
                        size={controlSize.compact}
                        appearance="subtle"
                        className="structure-radar-row__btn"
                        data-action="radar-cadence"
                        data-promise-id={row.promiseId}
                      >
                        {row.cadenceChapters
                          ? t('structure.radar.cadenceBadge', { n: row.cadenceChapters })
                          : t('structure.radar.cadenceUnset')}
                      </Button>
                    </PopoverTrigger>
                    <PopoverSurface className="structure-radar-cadence-popover">
                      <div className="structure-radar-cadence-editor">
                        <span className="structure-radar-cadence-editor__label">
                          {t('structure.radar.cadenceLabel')}
                        </span>
                        <Input
                          size="small"
                          type="number"
                          min={1}
                          data-field="radar-cadence-input"
                          value={draftVal}
                          onChange={(_, data) =>
                            setCadenceDraftById((prev) => ({
                              ...prev,
                              [row.promiseId]: data.value,
                            }))
                          }
                        />
                        <Button
                          size={controlSize.compact}
                          appearance="primary"
                          data-action="radar-cadence-save"
                          onClick={() => {
                            void handleSaveCadence(row, draftVal);
                          }}
                        >
                          {t('structure.radar.cadenceSave')}
                        </Button>
                      </div>
                    </PopoverSurface>
                  </Popover>
                </div>
              </div>
              {/* Lifeline span bar connecting first marker to last marker */}
              {row.firstChapter !== undefined &&
                row.lastChapter !== undefined &&
                row.lastChapter > row.firstChapter && (
                  <div
                    className={`structure-radar-lifeline-span${row.overdueBy > 0 ? ' structure-radar-lifeline-span--overdue' : ''}`}
                    style={{
                      gridColumn: `${row.firstChapter + 2} / ${row.lastChapter + 3}`,
                      gridRow: 1,
                    }}
                    aria-hidden="true"
                  />
                )}
              {/* Per-chapter marker slots */}
              {Array.from({ length: trackCols }, (_, c) => {
                const cellMarkers = markersByCol.get(c);
                return (
                  <div
                    key={`radar-${row.promiseId}-c${c}`}
                    className="structure-radar-cell"
                    style={{ gridColumn: c + 2, gridRow: 1 }}
                    data-radar-chapter={c}
                  >
                    {(cellMarkers ?? []).map((m, mIdx) => (
                      <Tooltip
                        key={`${m.kind}-${mIdx}`}
                        label={`${t(`structure.radar.kind.${m.kind}`)}${m.note ? ` · ${m.note}` : ''}`}
                      >
                        <span
                          className={`structure-radar-marker structure-radar-marker--${m.kind}`}
                          data-radar-marker={m.kind}
                        >
                          <FluentIcon name={m.icon} width={12} height={12} />
                        </span>
                      </Tooltip>
                    ))}
                  </div>
                );
              })}
            </div>
          );
        })
      )}
    </section>
  );
}

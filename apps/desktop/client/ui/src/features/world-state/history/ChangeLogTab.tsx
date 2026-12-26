import { useCallback, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type {
  WorldAnchorRow,
  WorldEpistemicSummaryResult,
  WorldPatch,
  WorldPatchAxis,
  WorldSimPatch,
  WorldSubjectRow,
} from '@closure/shared-contracts';
import type { AtlasProjectSnapshot } from '../../../shared/api/atlasEcosystem';
import type { NovelChapterMeta } from '../../../shared/store/novelChapterSlice';
import type { WorldMapFocusTarget } from '../../../shared/store/panelsSlice';
import { FluentIcon, Input } from '../../../shared/components/fluent';
import { SegmentedControl } from '../../../shared/components/SegmentedControl';
import { EmptyState } from '../../../shared/components/EmptyState';
import { PanelError, PanelLoading, PanelRow } from '../../../shared/components/panel';
import { VirtualList } from '../../../shared/components/VirtualList';
import {
  WORLD_AXES,
  useWorldStateStore,
  type WorldSegment,
} from '../../../shared/store/worldStateStore';
import { resolveWorldSubjectAtlasTarget } from '../worldAtlasLocate';
import { makeSceneJumpResolver } from '../worldSceneJump';
import {
  axisLabel,
  filterAnchors,
  subjectDisplayName,
  subjectTypeLabel,
  timePointNamed,
  type Translate,
} from '../worldLabels';
import {
  HistorySliceChangesPane,
  SubjectChangesListPane,
  SubjectDetailHeader,
  SubjectSnapshotPane,
} from './SubjectSnapshotPane';

const EMPTY_PATCHES: readonly WorldPatch[] = [];
const EMPTY_SIM_PATCHES: readonly WorldSimPatch[] = [];

export interface ChangeLogTabProps {
  t: Translate;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
  creativeFields: Record<string, unknown>;
  novelChapters: readonly NovelChapterMeta[];
  atlasSnapshot: AtlasProjectSnapshot | null;
  epistemicSummary: WorldEpistemicSummaryResult | null;
  resolveSubjectName: (subjectId: string) => string | undefined;
  onOpenSettingCard: (cardId?: string) => void;
  onOpenCharacterGraph: (actorId?: string) => void;
  onOpenAtlasFocus: (target?: WorldMapFocusTarget) => void;
  onOpenUndercurrent: () => void;
  onJumpChapter: (chapterSortOrder: number) => void;
}

export function ChangeLogTab({
  t,
  creativeFields,
  novelChapters,
  atlasSnapshot,
  resolveSubjectName,
  onOpenSettingCard,
  onOpenCharacterGraph,
  onOpenAtlasFocus,
  onOpenUndercurrent,
  onJumpChapter,
}: ChangeLogTabProps) {
  const [search, setSearch] = useState('');
  const [axisFilter, setAxisFilter] = useState<WorldPatchAxis | 'all'>('all');

  const s = useWorldStateStore(
    useShallow((st) => ({
      worldView: st.worldView,
      worldOverview: st.worldOverview,
      worldOverviewLoading: st.worldOverviewLoading,
      worldOverviewError: st.worldOverviewError,
      worldSliceDetail: st.worldSliceDetail,
      worldSliceDetailT: st.worldSliceDetailT,
      worldSliceDetailLoading: st.worldSliceDetailLoading,
      worldSliceDetailError: st.worldSliceDetailError,
      worldSubjectDetail: st.worldSubjectDetail,
      worldSubjectDetailSubjectId: st.worldSubjectDetailSubjectId,
      worldSubjectDetailLoading: st.worldSubjectDetailLoading,
      worldSubjectDetailError: st.worldSubjectDetailError,
      worldSimDashboard: st.worldSimDashboard,
      setWorldSegment: st.setWorldSegment,
      goWorldSubject: st.goWorldSubject,
      goWorldSlice: st.goWorldSlice,
      setWorldAsOf: st.setWorldAsOf,
      setWorldPathFilter: st.setWorldPathFilter,
      loadWorldOverview: st.loadWorldOverview,
      loadWorldSubjectDetail: st.loadWorldSubjectDetail,
      loadWorldSliceDetail: st.loadWorldSliceDetail,
    })),
  );
  const {
    worldView,
    worldOverview,
    worldOverviewLoading,
    worldOverviewError,
    worldSliceDetail,
    worldSliceDetailT,
    worldSliceDetailLoading,
    worldSliceDetailError,
    worldSubjectDetail,
    worldSubjectDetailSubjectId,
    worldSubjectDetailLoading,
    worldSubjectDetailError,
    worldSimDashboard,
    setWorldSegment,
    goWorldSubject,
    goWorldSlice,
    setWorldAsOf,
    setWorldPathFilter,
    loadWorldOverview,
    loadWorldSubjectDetail,
    loadWorldSliceDetail,
  } = s;

  const segment: WorldSegment = worldView.segment;
  const subjects = worldOverview?.subjects ?? [];
  const anchors = worldOverview?.anchors ?? [];

  const filteredSubjects = useMemo<WorldSubjectRow[]>(() => {
    const q = search.trim().toLowerCase();
    return [...subjects]
      .filter(
        (s) =>
          !q || subjectDisplayName(s).toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
      )
      .sort((a, b) => (b.lastStoryTime ?? -1) - (a.lastStoryTime ?? -1));
  }, [subjects, search]);

  const filteredAnchors = useMemo<readonly WorldAnchorRow[]>(
    () => [...filterAnchors(anchors, search)].sort((a, b) => b.t - a.t),
    [anchors, search],
  );

  // Auto-select first entry so wide desktop split view is immediately rich
  useEffect(() => {
    if (segment === 'subject' && !worldView.selectedSubjectId && filteredSubjects.length > 0) {
      const firstId = filteredSubjects[0]!.id;
      goWorldSubject(firstId);
      void loadWorldSubjectDetail(firstId);
    } else if (segment === 'time' && worldView.viewT === null && filteredAnchors.length > 0) {
      const firstT = filteredAnchors[0]!.t;
      goWorldSlice(firstT);
      void loadWorldSliceDetail(firstT);
    }
  }, [
    segment,
    worldView.selectedSubjectId,
    worldView.viewT,
    filteredSubjects,
    filteredAnchors,
    goWorldSubject,
    goWorldSlice,
    loadWorldSubjectDetail,
    loadWorldSliceDetail,
  ]);

  useEffect(() => {
    if (segment === 'subject' && worldView.selectedSubjectId) {
      void loadWorldSubjectDetail(worldView.selectedSubjectId);
    } else if (segment === 'time' && worldView.viewT !== null) {
      void loadWorldSliceDetail(worldView.viewT);
    }
  }, [
    segment,
    worldView.selectedSubjectId,
    worldView.viewT,
    loadWorldSubjectDetail,
    loadWorldSliceDetail,
  ]);

  const sceneResolver = useMemo(
    () =>
      makeSceneJumpResolver({
        sceneGraph: creativeFields.scene_graph,
        episodeOutlines: creativeFields.episode_outlines,
        chapters: [...novelChapters],
      }),
    [creativeFields.scene_graph, creativeFields.episode_outlines, novelChapters],
  );

  const layerLabel = useCallback(
    (key: string) => {
      const val = t(`worldState.valueLayers.${key}`);
      return val === `worldState.valueLayers.${key}` ? key : val;
    },
    [t],
  );

  const selectedSubject = useMemo(
    () => subjects.find((s) => s.id === worldView.selectedSubjectId) ?? null,
    [subjects, worldView.selectedSubjectId],
  );

  const subjectPatches = useMemo<readonly WorldPatch[]>(() => {
    if (
      segment !== 'subject' ||
      !worldSubjectDetail ||
      worldSubjectDetailSubjectId !== worldView.selectedSubjectId
    ) {
      return EMPTY_PATCHES;
    }
    return worldSubjectDetail.patches;
  }, [segment, worldSubjectDetail, worldSubjectDetailSubjectId, worldView.selectedSubjectId]);

  const subjectTimeSteps = useMemo(() => {
    const uniq = new Set<number>();
    for (const p of subjectPatches) uniq.add(p.storyTime);
    return [...uniq].sort((a, b) => a - b);
  }, [subjectPatches]);

  const maxStepIdx = Math.max(0, subjectTimeSteps.length - 1);
  const currentAsOfIdx = useMemo(() => {
    if (worldView.asOfT === null) return maxStepIdx;
    const found = subjectTimeSteps.indexOf(worldView.asOfT);
    return found >= 0 ? found : maxStepIdx;
  }, [worldView.asOfT, subjectTimeSteps, maxStepIdx]);

  const filteredSubjectPatches = useMemo(() => {
    return subjectPatches.filter((p) => {
      if (axisFilter !== 'all' && p.axis !== axisFilter) return false;
      if (worldView.asOfT !== null && p.storyTime > worldView.asOfT) return false;
      if (
        worldView.pathFilter &&
        p.path !== worldView.pathFilter &&
        !p.path.startsWith(`${worldView.pathFilter}/`)
      )
        return false;
      return true;
    });
  }, [subjectPatches, axisFilter, worldView.asOfT, worldView.pathFilter]);

  const undercurrentForSubject = useMemo<readonly WorldSimPatch[]>(() => {
    if (!selectedSubject || !worldSimDashboard?.recentPatches) return EMPTY_SIM_PATCHES;
    return worldSimDashboard.recentPatches.filter((sp) => sp.subjectId === selectedSubject.id);
  }, [selectedSubject, worldSimDashboard?.recentPatches]);

  const slicePatches = useMemo<readonly WorldPatch[]>(() => {
    if (segment !== 'time' || !worldSliceDetail || worldSliceDetailT !== worldView.viewT) {
      return EMPTY_PATCHES;
    }
    const all = worldSliceDetail.groups.flatMap((g) => g.patches);
    return all.filter((p) => axisFilter === 'all' || p.axis === axisFilter);
  }, [segment, worldSliceDetail, worldSliceDetailT, worldView.viewT, axisFilter]);

  const atlasFocusTarget = useMemo(
    () =>
      resolveWorldSubjectAtlasTarget({
        selectedSubjectId: worldView.selectedSubjectId,
        subjects,
        atlasSnapshot,
      }),
    [worldView.selectedSubjectId, subjects, atlasSnapshot],
  );

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
        overflow: 'hidden',
      }}
      data-testid="world-sandbox-history"
    >
      <div className="ws-context-bar">
        <div className="ws-context-bar__group">
          <SegmentedControl
            size="sm"
            variant="compact"
            value={segment}
            onChange={(v) => setWorldSegment(v as WorldSegment)}
            options={[
              { value: 'subject', label: t('worldSandbox.history.viewBySubject') },
              { value: 'time', label: t('worldSandbox.history.viewByTime') },
            ]}
          />
        </div>
        <div className="ws-context-bar__group">
          <SegmentedControl
            size="sm"
            variant="compact"
            value={axisFilter}
            onChange={(v) => setAxisFilter(v as WorldPatchAxis | 'all')}
            options={[
              { value: 'all', label: t('worldSandbox.history.axisAll') },
              ...WORLD_AXES.map((ax) => ({ value: ax, label: axisLabel(ax, t) })),
            ]}
          />
        </div>
      </div>

      {worldOverviewLoading && !worldOverview ? (
        <PanelLoading rows={5} label={t('worldState.loading')} />
      ) : worldOverviewError && !worldOverview ? (
        <PanelError
          title={t('worldState.errorTitle')}
          message={worldOverviewError}
          onRetry={() => void loadWorldOverview(true)}
          retryLabel={t('worldState.retry')}
        />
      ) : subjects.length === 0 && anchors.length === 0 ? (
        <div className="ws-scroll-pane">
          <EmptyState
            decorated={false}
            title={t('worldSandbox.tabHistory')}
            description={t('worldSandbox.history.emptyTimeline')}
          />
        </div>
      ) : (
        <div className="ws-history-split">
          <aside className="ws-history-list">
            <Input
              size="small"
              contentBefore={<FluentIcon name="search" />}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                segment === 'subject'
                  ? t('worldSandbox.history.searchPlaceholder')
                  : t('worldSandbox.history.searchTimePlaceholder')
              }
            />
            {segment === 'subject' ? (
              <VirtualList
                className="ws-history-vlist"
                items={filteredSubjects}
                estimateSize={48}
                getItemKey={(s) => s.id}
                renderItem={(s) => (
                  <PanelRow
                    key={s.id}
                    selected={worldView.selectedSubjectId === s.id}
                    description={`${subjectTypeLabel(s.type, t)} · ${t('worldSandbox.history.changesCount', { count: s.patchCount })}`}
                    onClick={() => {
                      goWorldSubject(s.id);
                      void loadWorldSubjectDetail(s.id);
                    }}
                  >
                    <strong>{subjectDisplayName(s)}</strong>
                  </PanelRow>
                )}
              />
            ) : (
              <VirtualList
                className="ws-history-vlist"
                items={[...filteredAnchors]}
                estimateSize={48}
                getItemKey={(a) => String(a.t)}
                renderItem={(a) => (
                  <PanelRow
                    key={String(a.t)}
                    selected={worldView.viewT === a.t}
                    description={t('worldSandbox.history.sliceEntitiesCount', {
                      subjects: a.subjectCount,
                      patches: a.patchCount,
                    })}
                    onClick={() => {
                      goWorldSlice(a.t);
                      void loadWorldSliceDetail(a.t);
                    }}
                  >
                    <strong>{timePointNamed(a.label, a.t, t)}</strong>
                  </PanelRow>
                )}
              />
            )}
          </aside>

          <section className="ws-history-detail">
            {segment === 'subject' ? (
              !selectedSubject ? (
                <EmptyState
                  decorated={false}
                  title={t('worldSandbox.history.selectHintTitle')}
                  description={t('worldSandbox.history.selectHintDesc')}
                />
              ) : (
                <>
                  <SubjectDetailHeader
                    subject={selectedSubject}
                    atlasFocusTarget={atlasFocusTarget}
                    subjectTimeSteps={subjectTimeSteps}
                    currentAsOfIdx={currentAsOfIdx}
                    asOfT={worldView.asOfT}
                    onOpenAtlasFocus={onOpenAtlasFocus}
                    onOpenSettingCard={onOpenSettingCard}
                    onOpenCharacterGraph={onOpenCharacterGraph}
                    onChangeAsOf={setWorldAsOf}
                    t={t}
                  />

                  {worldSubjectDetailLoading && subjectPatches.length === 0 ? (
                    <PanelLoading rows={4} label={t('worldState.loading')} />
                  ) : worldSubjectDetailError && subjectPatches.length === 0 ? (
                    <PanelError
                      title={t('worldState.errorTitle')}
                      message={worldSubjectDetailError}
                      onRetry={() => void loadWorldSubjectDetail(selectedSubject.id, true)}
                      retryLabel={t('worldState.retry')}
                    />
                  ) : (
                    <div className="ws-history-columns">
                      <SubjectSnapshotPane
                        subjectId={selectedSubject.id}
                        patches={subjectPatches}
                        undercurrentPatches={undercurrentForSubject}
                        asOfT={worldView.asOfT}
                        resolveSubjectName={resolveSubjectName}
                        layerLabel={layerLabel}
                        onSubjectClick={(id) => {
                          goWorldSubject(id);
                          void loadWorldSubjectDetail(id);
                        }}
                        onOpenUndercurrent={onOpenUndercurrent}
                        onSelectPathFilter={setWorldPathFilter}
                        activePathFilter={worldView.pathFilter}
                        t={t}
                      />
                      <SubjectChangesListPane
                        patches={filteredSubjectPatches}
                        resolveSubjectName={resolveSubjectName}
                        layerLabel={layerLabel}
                        resolveSceneChapter={sceneResolver}
                        onSubjectClick={(id) => {
                          goWorldSubject(id);
                          void loadWorldSubjectDetail(id);
                        }}
                        onJumpChapter={onJumpChapter}
                        t={t}
                      />
                    </div>
                  )}
                </>
              )
            ) : worldSliceDetailError && slicePatches.length === 0 && worldView.viewT !== null ? (
              <PanelError
                title={t('worldState.errorTitle')}
                message={worldSliceDetailError}
                onRetry={() => void loadWorldSliceDetail(worldView.viewT!, true)}
                retryLabel={t('worldState.retry')}
              />
            ) : (
              <HistorySliceChangesPane
                loading={worldSliceDetailLoading}
                patches={slicePatches}
                resolveSubjectName={resolveSubjectName}
                t={t}
              />
            )}
          </section>
        </div>
      )}
    </div>
  );
}

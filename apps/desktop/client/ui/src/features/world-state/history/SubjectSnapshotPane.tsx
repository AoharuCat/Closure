import { useMemo } from 'react';
import {
  reduceSubject,
  type WorldPatch,
  type WorldSimPatch,
  type WorldSubjectRow,
} from '@closure/shared-contracts';
import type { WorldMapFocusTarget } from '../../../shared/store/panelsSlice';
import { Badge, Button, FluentIcon, Slider } from '../../../shared/components/fluent';
import { EmptyState } from '../../../shared/components/EmptyState';
import { PanelLoading } from '../../../shared/components/panel';
import { WorldPatchValue, buildSnapshotEntries } from '../worldPatchValue';
import {
  axisLabel,
  humanizeWorldPath,
  subjectDisplayName,
  subjectTypeLabel,
  worldOpLabel,
  type Translate,
} from '../worldLabels';

export function SubjectDetailHeader({
  subject,
  atlasFocusTarget,
  subjectTimeSteps,
  currentAsOfIdx,
  asOfT,
  onOpenAtlasFocus,
  onOpenSettingCard,
  onOpenCharacterGraph,
  onChangeAsOf,
  t,
}: {
  subject: WorldSubjectRow;
  atlasFocusTarget: WorldMapFocusTarget | null;
  subjectTimeSteps: readonly number[];
  currentAsOfIdx: number;
  asOfT: number | null;
  onOpenAtlasFocus: (target: WorldMapFocusTarget) => void;
  onOpenSettingCard: (cardId?: string) => void;
  onOpenCharacterGraph: (actorId?: string) => void;
  onChangeAsOf: (nextT: number | null) => void;
  t: Translate;
}) {
  const maxStepIdx = Math.max(0, subjectTimeSteps.length - 1);
  return (
    <div className="ws-history-detail__head">
      <div className="ws-card__top">
        <div className="ws-card__title">
          {subjectDisplayName(subject)}{' '}
          <Badge shape="rounded" appearance="tint" color="informative" size="small">
            {subjectTypeLabel(subject.type, t)}
          </Badge>
        </div>
        <div className="ws-card__actions" style={{ paddingTop: 0 }}>
          {atlasFocusTarget && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="pin" />}
              data-world-locate-atlas={atlasFocusTarget.kind}
              onClick={() => onOpenAtlasFocus(atlasFocusTarget)}
            >
              {t('worldState.locateOnAtlas')}
            </Button>
          )}
          {subject.sourceCardId && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="book" />}
              data-world-open-setting-card={subject.sourceCardId}
              onClick={() => onOpenSettingCard(subject.sourceCardId)}
            >
              {t('worldState.openSettingCard')}
            </Button>
          )}
          {subject.type === 'character' && (
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="people" />}
              onClick={() => onOpenCharacterGraph(subject.id)}
            >
              {t('worldState.sim.focusOnGraph')}
            </Button>
          )}
        </div>
      </div>
      {subjectTimeSteps.length > 1 && (
        <div className="ws-history-rewind-wrap">
          <div className="ws-history-rewind-row">
            <span className="ws-context-label">{t('worldSandbox.history.rewindLabel')}</span>
            <Slider
              min={0}
              max={maxStepIdx}
              step={1}
              value={currentAsOfIdx}
              style={{ flex: 1, maxWidth: '320px' }}
              data-ws-rewind-slider="true"
              onChange={(_, data) => {
                const tVal = subjectTimeSteps[data.value];
                onChangeAsOf(data.value >= maxStepIdx ? null : (tVal ?? null));
              }}
            />
            <span className="ws-context-label ws-tabular">
              {asOfT === null
                ? t('worldSandbox.history.rewindNow')
                : t('worldSandbox.history.rewindAt', { t: asOfT })}
            </span>
          </div>
          <div className="ws-history-rewind-ticks ws-tabular">
            {subjectTimeSteps.map((stepT) => (
              <span key={stepT}>{t('worldState.timePoint', { t: stepT })}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export interface SubjectSnapshotPaneProps {
  subjectId: string;
  patches: readonly WorldPatch[];
  undercurrentPatches: readonly WorldSimPatch[];
  asOfT: number | null;
  resolveSubjectName: (subjectId: string) => string | undefined;
  layerLabel: (key: string) => string;
  onSubjectClick: (subjectId: string) => void;
  onOpenUndercurrent: () => void;
  onSelectPathFilter: (path: string | null) => void;
  activePathFilter: string | null;
  t: Translate;
}

export function SubjectSnapshotPane({
  subjectId,
  patches,
  undercurrentPatches,
  asOfT,
  resolveSubjectName,
  layerLabel,
  onSubjectClick,
  onOpenUndercurrent,
  onSelectPathFilter,
  activePathFilter,
  t,
}: SubjectSnapshotPaneProps) {
  const snapshotEntries = useMemo(() => {
    const folded = reduceSubject(patches as WorldPatch[], subjectId, asOfT ?? undefined);
    return buildSnapshotEntries(patches, asOfT, folded.state);
  }, [patches, subjectId, asOfT]);

  return (
    <div className="ws-history-snapshot-pane" data-ws-history-snapshot="true">
      <div className="ws-section-head">
        <h3 className="ws-section-title">
          <FluentIcon name="document" />
          {t('worldSandbox.history.snapshotTitle')}
        </h3>
        <span className="ws-section-count">
          {asOfT !== null
            ? t('worldSandbox.history.rewindAt', { t: asOfT })
            : t('worldSandbox.history.rewindNow')}
        </span>
      </div>

      {snapshotEntries.length === 0 ? (
        <EmptyState
          decorated={false}
          title={t('worldSandbox.history.snapshotTitle')}
          description={t('worldState.snapshotEmpty')}
        />
      ) : (
        snapshotEntries.map((entry) => {
          const isSelected = activePathFilter === entry.pointer;
          return (
            <div
              key={entry.pointer}
              className={`ws-card${isSelected ? ' ws-card--warn' : ''}`}
              data-ws-snapshot-path={entry.pointer}
            >
              <div className="ws-card__top">
                <Button
                  size="small"
                  appearance="transparent"
                  className="ws-snapshot-key-btn"
                  onClick={() => onSelectPathFilter(isSelected ? null : entry.pointer)}
                >
                  <strong title={entry.pointer}>
                    {humanizeWorldPath(entry.pointer, t, resolveSubjectName)}
                  </strong>
                </Button>
              </div>
              <div className="ws-card__desc">
                <WorldPatchValue
                  value={entry.value}
                  layerLabel={layerLabel}
                  resolveSubjectName={resolveSubjectName}
                  onSubjectClick={onSubjectClick}
                />
              </div>
            </div>
          );
        })
      )}

      {undercurrentPatches.length > 0 && (
        <div className="ws-card" data-ws-undercurrent-overlay="true">
          <div className="ws-card__top">
            <div className="ws-card__title">
              <Badge shape="rounded" appearance="tint" color="brand" size="small">
                {t('worldSandbox.history.originUndercurrent')}
              </Badge>
            </div>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="eye" />}
              onClick={onOpenUndercurrent}
            >
              {t('worldSandbox.tabUndercurrent')}
            </Button>
          </div>
          {undercurrentPatches.slice(0, 4).map((sp) => (
            <div key={sp.simPatchId} className="ws-card__muted">
              [{axisLabel(sp.axis, t)}] {sp.summary}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function SubjectChangesListPane({
  patches,
  resolveSubjectName,
  layerLabel,
  resolveSceneChapter,
  onSubjectClick,
  onJumpChapter,
  t,
}: {
  patches: readonly WorldPatch[];
  resolveSubjectName: (subjectId: string) => string | undefined;
  layerLabel: (key: string) => string;
  resolveSceneChapter: (sceneId: string) => { chapter: { sortOrder: number } } | null;
  onSubjectClick: (subjectId: string) => void;
  onJumpChapter: (chapterSortOrder: number) => void;
  t: Translate;
}) {
  return (
    <div className="ws-history-changes-pane">
      <div className="ws-section-head">
        <h3 className="ws-section-title">
          <FluentIcon name="history" />
          {t('worldSandbox.history.changesTitle')}
        </h3>
        <span className="ws-section-count">{patches.length}</span>
      </div>
      {patches.map((p) => {
        const target = p.evidenceSceneId ? resolveSceneChapter(p.evidenceSceneId) : null;
        return (
          <div key={p.id} className="ws-card" data-world-patch-path={p.path}>
            <div className="ws-card__top">
              <span className="ws-card__title" style={{ fontSize: 'var(--fontSizeBase200)' }}>
                <Badge shape="rounded" appearance="tint" color="informative" size="small">
                  {axisLabel(p.axis, t)}
                </Badge>{' '}
                {humanizeWorldPath(p.path, t, resolveSubjectName)} ·{' '}
                {worldOpLabel(p.op, p.value, t)}
              </span>
              <span className="ws-card__muted ws-tabular">
                {t('worldState.timePoint', { t: p.storyTime })}
              </span>
            </div>
            {p.summary && <div className="ws-card__desc">{p.summary}</div>}
            <div className="ws-change-value-box">
              <span className="ws-change-arrow" aria-hidden="true">
                →
              </span>
              <WorldPatchValue
                value={p.value}
                layerLabel={layerLabel}
                resolveSubjectName={resolveSubjectName}
                onSubjectClick={onSubjectClick}
              />
            </div>
            {target && (
              <div className="ws-card__actions">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="book" />}
                  onClick={() => onJumpChapter(target.chapter.sortOrder)}
                >
                  {t('worldState.jumpToScene')}
                </Button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function HistorySliceChangesPane({
  loading,
  patches,
  resolveSubjectName,
  t,
}: {
  loading: boolean;
  patches: readonly WorldPatch[];
  resolveSubjectName: (subjectId: string) => string | undefined;
  t: Translate;
}) {
  return (
    <div className="ws-scroll-pane">
      {loading && patches.length === 0 ? (
        <PanelLoading rows={4} label={t('worldState.loading')} />
      ) : patches.length === 0 ? (
        <EmptyState
          decorated={false}
          title={t('worldSandbox.history.changesTitle')}
          description={t('worldState.sliceNoChanges')}
        />
      ) : (
        patches.map((p) => (
          <div key={p.id} className="ws-card">
            <div className="ws-card__top">
              <span className="ws-card__title" style={{ fontSize: 'var(--fontSizeBase200)' }}>
                {resolveSubjectName(p.subjectId) ?? p.subjectId} ·{' '}
                {humanizeWorldPath(p.path, t, resolveSubjectName)}
              </span>
              <Badge shape="rounded" appearance="tint" color="informative" size="small">
                {axisLabel(p.axis, t)}
              </Badge>
            </div>
            {p.summary && <div className="ws-card__desc">{p.summary}</div>}
          </div>
        ))
      )}
    </div>
  );
}

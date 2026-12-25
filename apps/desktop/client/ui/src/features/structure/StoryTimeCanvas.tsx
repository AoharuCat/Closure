import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { SceneGraph, SourceRef } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { isZoomWheelMod } from '../../shared/platform/macosShortcuts';
import { Button, FluentIcon, Select, Tooltip } from '../../shared/components/fluent';
import { PanelEmpty, PanelError } from '../../shared/components/panel';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { setSceneDetailPaneTab } from './sceneDetailPaneState';
import {
  calendarEngine,
  dateLabel,
  geometryChange,
  samePlanSource,
  storyItems,
  tickAtFraction,
  timePercent,
  type StoryItem,
} from './storyTimeModel';
import { commitAuthorTimeEdit, undoAuthorTimeEdit } from './useAuthorTimeEdit';
import { unitLabel } from './SceneTimePlanEditor';
import { buildPromiseSceneFilter } from './promiseSceneFilter';
import { lineHueIndex } from './linePalette';
import { InlineNotice } from '../../shared/components/feedback';

type Translate = (key: string, vars?: Record<string, string | number>) => string;
const TIME_DRAG = 'application/x-closure-author-time';
type Gesture = {
  item: StoryItem;
  edge: 'move' | 'start' | 'end';
  source: SourceRef;
  graph: SceneGraph;
  epoch: number;
};

export interface StoryTimeFilterState {
  line: string;
  setLine: (next: string) => void;
  asset: string;
  setAsset: (next: string) => void;
  promiseId: string;
  setPromiseId: (next: string) => void;
  error: string;
  setError: (next: string) => void;
}

export function StoryTimeCanvas({ hostedFilters }: { hostedFilters?: StoryTimeFilterState } = {}) {
  const pair = useAppStore((s) => s.sceneGraphCommitted);
  const locale = useAppStore((s) => s.resolvedLocale);
  const isSandboxShowcase = useAppStore((s) => isSandboxShowcaseMeta(s.currentProject));
  const { t } = useI18n(locale);
  const [localLine, setLocalLine] = useState('');
  const [localAsset, setLocalAsset] = useState('');
  const [localPromiseId, setLocalPromiseId] = useState('');
  const [localError, setLocalError] = useState('');
  const line = hostedFilters ? hostedFilters.line : localLine;
  const setLine = hostedFilters ? hostedFilters.setLine : setLocalLine;
  const asset = hostedFilters ? hostedFilters.asset : localAsset;
  const setAsset = hostedFilters ? hostedFilters.setAsset : setLocalAsset;
  const promiseId = hostedFilters ? hostedFilters.promiseId : localPromiseId;
  const setPromiseId = hostedFilters ? hostedFilters.setPromiseId : setLocalPromiseId;
  const error = hostedFilters ? hostedFilters.error : localError;
  const setError = hostedFilters ? hostedFilters.setError : setLocalError;
  const selected = useStructureStore((s) => s.selectedNodeId);
  const inverse = useStructureStore((s) => s.lastAuthorTimeEdit);
  const pending = useAppStore((s) => s.sceneGraphWritePending);
  const saveError = useAppStore((s) => s.sceneGraphSaveError);
  const graph = pair?.graph;
  const items = useMemo(() => (graph ? storyItems(graph) : []), [graph]);
  // Planned promise associations only; an unknown selection matches no scenes rather than all of them.
  const promiseFilter = useMemo(
    () => buildPromiseSceneFilter(pair, promiseId || null),
    [pair, promiseId],
  );
  const promiseStale = !!promiseId && !promiseFilter.promises.some((p) => p.id === promiseId);
  const filtered = items.filter(
    (i) =>
      (!line || i.node.lineTags.includes(line)) &&
      (!asset || i.node.assetRefs?.includes(asset)) &&
      (!promiseFilter.sceneIds || promiseFilter.sceneIds.has(i.node.id)),
  );
  const groups = new Map<string, StoryItem[]>();
  for (const item of filtered)
    if (item.group) groups.set(item.group, [...(groups.get(item.group) ?? []), item]);
  const unlocated = filtered.filter((i) => !i.group);
  // Association IDs originate in the existing graph. Titles may come from cards, never inferred membership.
  const assets = [...new Set(items.flatMap((i) => i.node.assetRefs ?? []))];
  const rawCards = useAppStore((s) => s.creativeFields.asset_cards);
  const assetTitle = (id: string) => {
    const card = Array.isArray(rawCards)
      ? rawCards.find((c: unknown) => c && typeof c === 'object' && 'id' in c && c.id === id)
      : undefined;
    return card && typeof card === 'object' && 'name' in card && typeof card.name === 'string'
      ? card.name
      : id;
  };
  const select = (id: string) => {
    useStructureStore.getState().setSelectedNodeId(id);
    setSceneDetailPaneTab('time');
  };
  if (!graph || !pair)
    return (
      <PanelError
        message={t('structure.time.qualifiedRead')}
        onRetry={() => void useAppStore.getState().refreshSceneGraph()}
      />
    );
  return (
    <div className="closure-story-time" data-story-time-canvas>
      {!hostedFilters && (
        <div className="closure-story-time__toolbar">
          <Select
            size="small"
            aria-label={t('structure.time.filterLine')}
            value={line}
            onChange={(e) => setLine(e.target.value)}
          >
            <option value="">{t('structure.time.allLines')}</option>
            {graph.lines.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </Select>
          <Select
            size="small"
            aria-label={t('structure.time.filterAsset')}
            value={asset}
            onChange={(e) => setAsset(e.target.value)}
          >
            <option value="">{t('structure.time.allAssets')}</option>
            {assets.map((id) => (
              <option key={id} value={id}>
                {assetTitle(id)}
              </option>
            ))}
          </Select>
          <Select
            size="small"
            aria-label={t('structure.time.filterPromise')}
            value={promiseId}
            disabled={!promiseId && promiseFilter.promises.length === 0}
            onChange={(e) => setPromiseId(e.target.value)}
          >
            <option value="">{t('structure.time.allPromises')}</option>
            {promiseFilter.promises.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
            {promiseStale && (
              <option value={promiseId}>{t('structure.time.promiseMissing')}</option>
            )}
          </Select>
          <Button
            size="small"
            appearance="subtle"
            disabled={
              isSandboxShowcase ||
              !inverse ||
              pending ||
              !!saveError ||
              !samePlanSource(inverse.expectedSource, pair.source)
            }
            onClick={() =>
              void undoAuthorTimeEdit().then((ok) => {
                if (!ok) setError(t('structure.time.notSaved'));
              })
            }
          >
            {t('structure.time.undo')}
          </Button>
          <Tooltip label={t('structure.time.legend')} multiline>
            <span
              className="closure-story-time__diagnostic-trigger"
              role="img"
              tabIndex={0}
              aria-label={t('structure.toolbar.legend')}
            >
              <FluentIcon name="info" />
            </span>
          </Tooltip>
        </div>
      )}
      {promiseStale && (
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t('structure.time.promiseFiltered')}
        </InlineNotice>
      )}
      {selected && !filtered.some((i) => i.node.id === selected) && (
        <InlineNotice intent="neutral" compact animated={false} role="status">
          {t('structure.time.selectionFiltered')}
        </InlineNotice>
      )}
      {error && <PanelError message={error} />}
      {filtered.length === 0 && (
        <PanelEmpty title={t('structure.time.noMatches')} decorated={false} />
      )}
      {[...groups].map(([key, grouped]) => (
        <TimeDomain
          key={key}
          items={grouped}
          graph={graph}
          source={pair.source}
          t={t}
          selected={selected}
          onSelect={select}
          onError={setError}
          isSandboxShowcase={isSandboxShowcase}
          locale={locale}
        />
      ))}
      {unlocated.length > 0 && (
        <section
          className="closure-story-time__unlocated"
          aria-label={t('structure.time.unlocated')}
        >
          <h3>{t('structure.time.unlocated')}</h3>
          {unlocated.map((item) => (
            <div
              key={item.node.id}
              data-node-id={item.node.id}
              className="closure-story-time__unlocated-row"
            >
              <Button
                appearance="subtle"
                size="small"
                aria-pressed={selected === item.node.id}
                onClick={() => select(item.node.id)}
              >
                {item.node.title ?? item.node.id}
              </Button>
              <span>
                {item.plan?.original.text || item.node.storyTimeLabel || t('structure.time.noPlan')}
              </span>
              <span>
                {item.endpoints
                  .map((e) => e.reason)
                  .filter(Boolean)
                  .join(' · ') || t('structure.time.unlocatedHint')}
              </span>
            </div>
          ))}
        </section>
      )}
    </div>
  );
}
function TimeDomain({
  items,
  graph,
  source,
  t,
  selected,
  onSelect,
  onError,
  isSandboxShowcase,
  locale,
}: {
  items: StoryItem[];
  graph: SceneGraph;
  source: SourceRef;
  t: Translate;
  selected: string | null;
  onSelect: (id: string) => void;
  onError: (error: string) => void;
  isSandboxShowcase: boolean;
  locale: string;
}) {
  const calendar = items[0].endpoints[0].basis.calendar;
  const domain = items[0].endpoints[0].domain!;
  const pending = useAppStore((s) => s.sceneGraphWritePending);
  const failure = useAppStore((s) => s.sceneGraphSaveError);
  const lower = items.reduce((a, b) => (a < b.lower! ? a : b.lower!), items[0].lower!);
  const upper = items.reduce((a, b) => (a > b.upper! ? a : b.upper!), items[0].upper!);
  const quantum = calendar ? BigInt(calendar.ticksPerDay) : 1n;
  const fitted = {
    start: lower - quantum,
    end: (upper > lower ? upper : lower + quantum) + quantum,
  };
  const [window, setWindow] = useState<{ start: bigint; end: bigint } | null>(null);
  const range = window ?? fitted;
  const gesture = useRef<Gesture | null>(null);
  const originX = useRef(0);
  const [scale, setScale] = useState('fit');
  const cancel = () => {
    gesture.current = null;
  };
  useEffect(() => {
    globalThis.addEventListener('blur', cancel);
    globalThis.addEventListener('dragend', cancel);
    return () => {
      globalThis.removeEventListener('blur', cancel);
      globalThis.removeEventListener('dragend', cancel);
    };
  }, []);
  const startDrag = (event: DragEvent, item: StoryItem, edge: Gesture['edge']) => {
    if (isSandboxShowcase) {
      event.preventDefault();
      notifySandboxReadonly(locale);
      return;
    }
    const state = useAppStore.getState();
    if (!item.editable || state.hasPendingSceneGraph()) {
      event.preventDefault();
      return;
    }
    event.stopPropagation();
    gesture.current = { item, edge, graph, source, epoch: state.sceneGraphEpoch };
    originX.current = event.clientX;
    event.dataTransfer.setData(TIME_DRAG, item.node.id);
    event.dataTransfer.effectAllowed = 'move';
    onSelect(item.node.id);
  };
  const drop = async (event: DragEvent<HTMLDivElement>) => {
    const held = gesture.current;
    cancel();
    if (!held || !event.dataTransfer.types.includes(TIME_DRAG)) return;
    event.preventDefault();
    if (isSandboxShowcase) {
      notifySandboxReadonly(locale);
      return;
    }
    const state = useAppStore.getState();
    if (
      state.sceneGraphEpoch !== held.epoch ||
      !state.sceneGraphCommitted ||
      state.hasPendingSceneGraph() ||
      !samePlanSource(held.source, state.sceneGraphCommitted.source)
    ) {
      onError(t('structure.time.sourceChanged'));
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const item = held.item;
    const value = item.endpoints[held.edge === 'end' ? item.endpoints.length - 1 : 0].value!;
    if (value.kind !== 'exact') return;
    const from = held.edge === 'end' ? item.upper! : item.lower!;
    // Move preserves the grab position; handles target the axis coordinate directly.
    const raw =
      held.edge === 'move'
        ? from +
          tickAtFraction(
            0n,
            range.end - range.start,
            Math.abs(event.clientX - originX.current) / rect.width,
          ) *
            (event.clientX < originX.current ? -1n : 1n)
        : tickAtFraction(range.start, range.end, (event.clientX - rect.left) / rect.width);
    try {
      const change = geometryChange(held.graph, held.source, item, held.edge, raw);
      if (!change) return;
      if (!(await commitAuthorTimeEdit(change))) onError(t('structure.time.notSaved'));
    } catch (e) {
      onError(t('structure.time.invalid', { reason: e instanceof Error ? e.message : String(e) }));
    }
  };
  const chooseScale = (unit: string) => {
    setScale(unit);
    if (unit === 'fit') {
      setWindow(null);
      return;
    }
    if (!calendar) return;
    const engine = calendarEngine(calendar);
    let end: bigint;
    if (unit === 'month' || unit === 'year') {
      const startDate = engine.fromTick(String(range.start));
      if (!startDate.ok) {
        onError(startDate.message);
        return;
      }
      const next = engine.addCalendar(startDate.value, unit === 'month' ? '6' : '10', unit);
      if (!next.ok) {
        onError(next.message);
        return;
      }
      const tick = engine.toTick(next.value);
      if (!tick.ok) {
        onError(tick.message);
        return;
      }
      end = BigInt(tick.value);
    } else {
      const ticks = engine.unitTicks(unit);
      if (!ticks.ok) {
        onError(ticks.message);
        return;
      }
      end = range.start + ticks.value * (unit === 'day' ? 14n : 24n);
    }
    setWindow({ start: range.start, end });
  };
  const pan = (direction: bigint) => {
    const delta = ((range.end - range.start) / 2n || 1n) * direction;
    setWindow({ start: range.start + delta, end: range.end + delta });
  };
  const fmtUnit = (u: string) => unitLabel(u, t);
  const humanTitle = calendar
    ? calendar.calendarId === 'gregorian'
      ? t('structure.time.calendarHumanGregorian')
      : calendar.eras[0]?.label?.trim() || calendar.calendarId
    : t('structure.time.domainHumanFallback');
  const diagnosticLabel = calendar
    ? t('structure.time.calendarVersion', {
        name: calendar.calendarId,
        revision: calendar.revision,
        domain: domain.domainId,
        domainRevision: domain.revision,
      })
    : t('structure.time.domainOnly', { domain: domain.domainId, revision: domain.revision });
  return (
    <section
      className="closure-story-time__domain"
      data-time-domain={items[0].group}
      onWheel={(event) => {
        if (!isZoomWheelMod(event)) return;
        const span = range.end - range.start;
        const next = event.deltaY < 0 ? span / 2n || 1n : span * 2n;
        const center = range.start + span / 2n;
        setWindow({ start: center - next / 2n, end: center - next / 2n + next });
      }}
    >
      <div className="closure-story-time__domain-header">
        <div className="closure-story-time__domain-title">
          <h3>{humanTitle}</h3>
          <Tooltip label={diagnosticLabel} multiline>
            <span
              className="closure-story-time__diagnostic-trigger"
              role="img"
              tabIndex={0}
              aria-label={t('structure.time.diagnosticHint')}
              data-story-time-diagnostic={diagnosticLabel}
            >
              <FluentIcon name="info" />
            </span>
          </Tooltip>
        </div>
        {calendar && (
          <Select
            size="small"
            aria-label={t('structure.time.scale')}
            value={scale}
            onChange={(e) => chooseScale(e.target.value)}
          >
            <option value="fit">{t('structure.time.scaleAuto')}</option>
            {['year', 'month', 'day', ...calendar.units.map((u) => u.unitId)].map((u) => (
              <option key={u} value={u}>
                {unitLabel(u, t)}
              </option>
            ))}
          </Select>
        )}
        <Button
          size="small"
          appearance="subtle"
          aria-label={t('structure.time.previous')}
          onClick={() => pan(-1n)}
        >
          {'←'}
        </Button>
        <Button
          size="small"
          appearance="subtle"
          aria-label={t('structure.time.next')}
          onClick={() => pan(1n)}
        >
          {'→'}
        </Button>
        <Button
          size="small"
          appearance="subtle"
          onClick={() => {
            setWindow(null);
            setScale('fit');
          }}
        >
          {t('structure.time.fit')}
        </Button>
      </div>
      <div className="closure-story-time__ruler" aria-label={t('structure.time.axis')}>
        {[0n, 1n, 2n, 3n, 4n].map((i) => {
          const tick = String(range.start + ((range.end - range.start) * i) / 4n);
          return <span key={String(i)}>{dateLabel(calendar, tick, fmtUnit)}</span>;
        })}
      </div>
      {items.map((item) => {
        const visible = item.upper! >= range.start && item.lower! <= range.end;
        const left = timePercent(item.lower!, range.start, range.end);
        const right = timePercent(item.upper!, range.start, range.end);
        const approximate = item.endpoints.some(
          (e) =>
            e.value?.kind === 'approximate' || e.basis.anchor?.original.precision === 'approximate',
        );
        const point = item.plan?.kind !== 'interval';
        const canDrag = item.editable && !pending && !failure && !isSandboxShowcase;
        return (
          <div
            className={`closure-story-time__row${item.node.lineTags[0] ? ` lane-hue--c${lineHueIndex(item.node.lineTags[0])}` : ''}`}
            key={item.node.id}
            data-node-id={item.node.id}
            data-lane-id={item.node.lineTags[0]}
          >
            <div className="closure-story-time__identity">
              <Button
                appearance="subtle"
                size="small"
                onClick={() => onSelect(item.node.id)}
                aria-pressed={selected === item.node.id}
              >
                {item.node.title ?? item.node.id}
              </Button>
              <small>
                {item.node.lineTags
                  .map((id) => graph.lines.find((l) => l.id === id)?.name ?? id)
                  .join(' · ')}
              </small>
            </div>
            <div
              className="closure-story-time__track"
              onDragOver={(e) => {
                if (gesture.current) e.preventDefault();
              }}
              onDrop={(e) => void drop(e)}
            >
              {visible && (
                <div
                  className={`closure-story-time__event${approximate ? ' closure-story-time__event--approximate' : ''}${point && !approximate ? ' closure-story-time__event--point' : ''}`}
                  style={{ left: `${left}%`, width: `${Math.max(0, right - left)}%` }}
                  data-selected={selected === item.node.id}
                >
                  <Button
                    size="small"
                    appearance="subtle"
                    className="closure-story-time__bar"
                    draggable={canDrag}
                    aria-label={t('structure.time.selectPlan', {
                      title: item.node.title ?? item.node.id,
                    })}
                    title={
                      canDrag ? t('structure.time.dragHint') : t('structure.time.readOnlyGeometry')
                    }
                    onClick={() => onSelect(item.node.id)}
                    onDragStart={(e) => startDrag(e, item, 'move')}
                  >
                    {point && !approximate
                      ? '◆'
                      : item.plan?.original.text || t('structure.time.interval')}
                  </Button>
                  {!point &&
                    canDrag &&
                    (['start', 'end'] as const).map((edge) => (
                      <Button
                        key={edge}
                        size="small"
                        appearance="subtle"
                        className={`closure-story-time__handle closure-story-time__handle--${edge}`}
                        draggable
                        aria-label={t(`structure.time.resize${edge === 'start' ? 'Start' : 'End'}`)}
                        title={t('structure.time.resizeHint')}
                        onClick={() => onSelect(item.node.id)}
                        onDragStart={(e) => startDrag(e, item, edge)}
                      >
                        {'↔'}
                      </Button>
                    ))}
                </div>
              )}
            </div>
            <p className="closure-story-time__description">
              {t('structure.time.eventSummary', {
                expression: item.plan?.original.text ?? '',
                certainty: approximate
                  ? t('structure.time.approximate')
                  : t('structure.time.exact'),
                dates: item.endpoints
                  .map((e) =>
                    e.value?.kind === 'exact'
                      ? dateLabel(e.basis.calendar, e.value.tick, fmtUnit)
                      : e.value?.kind === 'approximate'
                        ? `${dateLabel(e.basis.calendar, e.value.lower!, fmtUnit)} … ${dateLabel(e.basis.calendar, e.value.upper!, fmtUnit)}`
                        : e.reason,
                  )
                  .join(' → '),
              })}
            </p>
          </div>
        );
      })}
    </section>
  );
}

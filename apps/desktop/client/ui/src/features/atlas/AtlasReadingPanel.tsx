import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type {
  AuthorityRef,
  Camera2,
  Diagnostic,
  JsonValue,
  ReadPage,
} from '@closure/shared-contracts/atlas';
import { ownValue } from '@closure/shared-contracts/atlas';
import type {
  AtlasContextOptions,
  AtlasQualifiedScene,
  AtlasSelectedRead,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import {
  Button,
  Checkbox,
  Field,
  FluentIcon,
  MessageBar,
  MessageBarBody,
  Select,
  ToggleButton,
} from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { CollapseMotion } from '../../shared/components/motion';
import { PanelBody, PanelHeader, PanelLoading, PanelShell } from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { AtlasCanvas } from './AtlasCanvas';
import { fitCamera } from './editorModel';
import { projectAtlasUndercurrentLayer, readWorldSimCanvasColors } from './paintAtlas';
import type { AtlasMessages } from './messages';
import type { AtlasReadingPort } from './ports';
import {
  assertSelected,
  qualifiedCanvasItems,
  readInitialPages,
  readingCollections,
  READING_PAGE_LIMIT,
  type ReadingCollection,
  type ReadingPages,
} from './atlasReadingModel';

function Evidence({
  value,
  messages: m,
}: {
  value: {
    completeness: 'complete' | 'incomplete';
    diagnostics: Diagnostic[];
    sourceVersions: AuthorityRef[];
  };
  messages: AtlasMessages;
}) {
  const [open, setOpen] = useState(false);
  const sourcesId = useId();
  return (
    <div className="atlas-evidence-bar">
      <div className="atlas-evidence-header">
        <p className="atlas-evidence-badge" data-completeness={value.completeness}>
          {m.linkLabel(
            m.query.completeness,
            value.completeness === 'complete' ? m.query.complete : m.query.incomplete,
          )}
        </p>
        {value.sourceVersions.length > 0 && (
          <Button
            size="small"
            appearance="subtle"
            className="atlas-drawer-toggle atlas-drawer-toggle--compact"
            aria-expanded={open}
            aria-controls={sourcesId}
            icon={
              <FluentIcon
                name="chevronRight"
                className={`atlas-collapse-chevron-right${open ? ' is-open' : ''}`}
              />
            }
            onClick={() => setOpen((old) => !old)}
          >
            {`${m.query.sourceVersions} (${value.sourceVersions.length})`}
          </Button>
        )}
      </div>
      {value.diagnostics.length > 0 && (
        <ul aria-label={m.query.diagnostics}>
          {value.diagnostics.map((item, index) => (
            <li key={`${item.code}:${index}`}>{m.linkLabel(item.code, item.message)}</li>
          ))}
        </ul>
      )}
      <CollapseMotion visible={open} unmountOnExit={false}>
        <div id={sourcesId} className="atlas-collapse-motion">
          <ul
            aria-label={m.query.sourceVersions}
            className={!open ? 'atlas-drawer-body--collapsed' : 'atlas-evidence-sources'}
          >
            {value.sourceVersions.map((ref, index) => (
              <li key={index}>{m.sourceVersionLabel(ref.authority, ref.id, ref.revision)}</li>
            ))}
          </ul>
        </div>
      </CollapseMotion>
    </div>
  );
}
const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));
const record = (value: JsonValue | undefined) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;

/** A selected read is independent of the still-mounted raw author editor. */
export function AtlasReadingPanel({
  projectId,
  port,
  enabled,
  refreshToken,
  invalidationToken = 0,
  messages: m,
  undercurrentOverlayOpen: controlledUndercurrentOpen,
  onToggleUndercurrentOverlay,
}: {
  projectId: string;
  port: AtlasReadingPort;
  enabled: boolean;
  refreshToken: number;
  invalidationToken?: number;
  messages: AtlasMessages;
  undercurrentOverlayOpen?: boolean;
  onToggleUndercurrentOverlay?: (next: boolean) => void;
}) {
  const r = m.reading;
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const worldSimDashboard = useWorldStateStore((s) => s.worldSimDashboard);
  const loadWorldSimDashboard = useWorldStateStore((s) => s.loadWorldSimDashboard);
  const appTheme = useAppStore((s) => s.theme);
  const appThemePalette = useAppStore((s) => s.themePalette);
  const [themeRevision, setThemeRevision] = useState(0);
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      setThemeRevision((n) => n + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-palette', 'data-theme-palette', 'class'],
    });
    return () => observer.disconnect();
  }, []);
  const { t } = useI18n(resolvedLocale);
  const [localUndercurrentOpen, setLocalUndercurrentOpen] = useState(false);
  const undercurrentOpen = controlledUndercurrentOpen ?? localUndercurrentOpen;
  const handleToggleUndercurrent = useCallback(() => {
    const next = !undercurrentOpen;
    if (onToggleUndercurrentOverlay) {
      onToggleUndercurrentOverlay(next);
    } else {
      setLocalUndercurrentOpen(next);
      if (next) void loadWorldSimDashboard();
    }
  }, [undercurrentOpen, onToggleUndercurrentOverlay, loadWorldSimDashboard]);
  const [horizons, setHorizons] = useState<AtlasContextOptions['horizons']>([]);
  const [options, setOptions] = useState<AtlasContextOptions>();
  const [horizon, setHorizon] = useState('');
  const [time, setTime] = useState('');
  const [viewpoint, setViewpoint] = useState('');
  const [includePlans, setIncludePlans] = useState(false);
  const [includeCandidates, setIncludeCandidates] = useState(false);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<AtlasSelectedRead>();
  const [selectedToken, setSelectedToken] = useState(invalidationToken);
  const [optionsToken, setOptionsToken] = useState(invalidationToken);
  const [pages, setPages] = useState<ReadingPages>({});
  const [scene, setScene] = useState<AtlasQualifiedScene>();
  const [scenePages, setScenePages] = useState(0);
  const [query, setQuery] = useState<JsonValue>();
  const [mapId, setMapId] = useState('');
  const [floorId, setFloorId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [selection, setSelection] = useState<string[]>([]);
  const [camera, setCamera] = useState<Camera2>({ x: 48, y: 48, zoom: 1, rotation: 0 });
  const [viewport, setViewport] = useState({ width: 800, height: 540 });
  const optionRequest = useRef<AbortController | undefined>(undefined);
  const action = useRef<AbortController | undefined>(undefined);
  const generation = useRef(0);
  const optionGeneration = useRef(0);
  const help = useId();
  const clearEvidence = useCallback(() => {
    action.current?.abort();
    ++generation.current;
    setSelected(undefined);
    setPages({});
    setScene(undefined);
    setQuery(undefined);
    setScenePages(0);
    setMapId('');
    setFloorId('');
    setFrom('');
    setTo('');
    setSelection([]);
    setBusy(false);
    setError(undefined);
  }, []);
  const loadOptions = useCallback(
    async (horizonId?: string) => {
      optionRequest.current?.abort();
      const abort = new AbortController();
      optionRequest.current = abort;
      const token = ++optionGeneration.current;
      clearEvidence();
      setHorizon(horizonId ?? '');
      setTime('');
      setViewpoint('');
      setOptions(undefined);
      setOptionsLoading(true);
      try {
        const next = await port.contextOptions(
          horizonId === undefined ? {} : { horizonId },
          abort.signal,
        );
        if (abort.signal.aborted || token !== optionGeneration.current) return;
        if (next.projectId !== projectId || next.selectedHorizonId !== horizonId)
          throw new Error('atlas:context-options-identity-mismatch');
        setHorizons(next.horizons);
        setOptions(next);
        setOptionsToken(invalidationToken);
      } catch (error) {
        if (!abort.signal.aborted) setError(failure(error));
      } finally {
        if (!abort.signal.aborted && token === optionGeneration.current) setOptionsLoading(false);
      }
    },
    [port, projectId, clearEvidence, invalidationToken],
  );
  useEffect(() => {
    clearEvidence();
    setHorizons([]);
    setOptions(undefined);
    setHorizon('');
    setTime('');
    setViewpoint('');
    if (enabled) void loadOptions();
    return () => {
      optionRequest.current?.abort();
      action.current?.abort();
    };
  }, [enabled, refreshToken, loadOptions, clearEvidence]);
  const currentOptions =
    enabled &&
    optionsToken === invalidationToken &&
    horizon &&
    options?.selectedHorizonId === horizon
      ? options
      : undefined;
  const validMembers =
    currentOptions?.times.some((value) => value.id === time) &&
    currentOptions.viewpoints.some((value) => value.id === viewpoint);
  const canRead = Boolean(enabled && validMembers && !optionsLoading && !busy);
  const current = enabled && selectedToken === invalidationToken ? selected : undefined;
  const begin = () => {
    action.current?.abort();
    const abort = new AbortController();
    action.current = abort;
    const token = ++generation.current;
    setBusy(true);
    setError(undefined);
    return { abort, token, valid: () => !abort.signal.aborted && token === generation.current };
  };
  const read = async () => {
    if (!canRead || !currentOptions) return;
    clearEvidence();
    const request = begin();
    try {
      const next = await port.selectContext(
        {
          optionsRevision: currentOptions.optionsRevision,
          horizonId: horizon,
          timeId: time,
          viewpointId: viewpoint,
          includePlans,
          includeCandidates,
        },
        request.abort.signal,
      );
      if (!request.valid()) return;
      if (next.scope.projectId !== projectId) throw new Error('atlas:selected-project-mismatch');
      const data = await readInitialPages(port, next, request.abort.signal);
      if (request.valid()) {
        setSelected(next);
        setSelectedToken(invalidationToken);
        setPages(data);
      }
    } catch (error) {
      if (request.valid()) {
        clearEvidence();
        setError(failure(error));
      }
    } finally {
      if (request.valid()) setBusy(false);
    }
  };
  const more = async <K extends ReadingCollection>(collection: K) => {
    const previous = pages[collection];
    if (!current || !previous?.nextCursor || previous.items.length >= 1000 || busy) return;
    const request = begin();
    try {
      const next = await port.readQualified(
        current.selectionId,
        collection,
        { limit: READING_PAGE_LIMIT, cursor: previous.nextCursor },
        request.abort.signal,
      );
      if (!request.valid()) return;
      assertSelected(next.selected, current);
      if (next.page.revision !== previous.revision) throw new Error('atlas:page-revision-changed');
      setPages((old) => ({
        ...old,
        [collection]: { ...next.page, items: [...previous.items, ...next.page.items] },
      }));
    } catch (error) {
      if (request.valid()) {
        clearEvidence();
        setError(failure(error));
      }
    } finally {
      if (request.valid()) setBusy(false);
    }
  };
  const readScene = async (cursor?: string) => {
    if (!current || busy || scenePages >= 10) return;
    const request = begin();
    try {
      const next = await port.sceneQualified(
        current.selectionId,
        { limit: READING_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
        request.abort.signal,
      );
      if (!request.valid()) return;
      assertSelected(next.selected, current);
      setScene(next);
      setScenePages((value) => value + 1);
    } catch (error) {
      if (request.valid()) {
        clearEvidence();
        setError(failure(error));
      }
    } finally {
      if (request.valid()) setBusy(false);
    }
  };
  const runQuery = async (kind: 'route' | 'check') => {
    const object = pages.objects?.items.find((value) => value.objectId === from);
    if (
      !current ||
      !object ||
      busy ||
      (kind === 'route' && !pages.objects?.items.some((value) => value.objectId === to))
    )
      return;
    const request = begin();
    setQuery(undefined);
    const input =
      kind === 'route'
        ? { fromObjectId: from, toObjectId: to, metric: 'hops', unit: 'hop', searchKind: 'static' }
        : {
            kind: 'object-geometry',
            baseRevision: pages.objects!.revision,
            changes: [
              {
                objectId: object.objectId,
                baseVersion: object.version,
                geometry: object.geometry ?? null,
              },
            ],
          };
    try {
      const next = await port.queryQualified(
        current.selectionId,
        kind,
        input as unknown as JsonValue,
        request.abort.signal,
      );
      if (!request.valid()) return;
      assertSelected(next.selected, current);
      setQuery(next.value);
    } catch (error) {
      if (request.valid()) {
        clearEvidence();
        setError(failure(error));
      }
    } finally {
      if (request.valid()) setBusy(false);
    }
  };
  const items = current ? qualifiedCanvasItems(pages, mapId, floorId || undefined) : [];
  const readingPaintOptions = useMemo(() => {
    if (!undercurrentOpen) return undefined;
    void appTheme;
    void appThemePalette;
    void themeRevision;
    const layer = projectAtlasUndercurrentLayer(worldSimDashboard, items, {
      enabled: true,
      formatEtaChapter: (chapter) => t('atlas.undercurrent.etaChapter', { chapter }),
      colors: readWorldSimCanvasColors(),
    });
    return { undercurrentLayer: layer };
  }, [undercurrentOpen, worldSimDashboard, items, t, appTheme, appThemePalette, themeRevision]);
  const readingUndercurrentHasData = Boolean(
    readingPaintOptions?.undercurrentLayer &&
      (readingPaintOptions.undercurrentLayer.pressureRings.length > 0 ||
        readingPaintOptions.undercurrentLayer.actorBadges.length > 0 ||
        readingPaintOptions.undercurrentLayer.rippleArrows.length > 0),
  );
  const value = record(query);
  const queryDiagnostics = Array.isArray(value?.diagnostics)
    ? value.diagnostics.flatMap((item) => {
        const diagnostic = record(item);
        return diagnostic &&
          typeof diagnostic.code === 'string' &&
          typeof diagnostic.message === 'string'
          ? [{ code: diagnostic.code, message: diagnostic.message }]
          : [];
      })
    : [];
  return (
    <PanelShell surface="layer" className="atlas-reading-shell" aria-label={r.title}>
      <PanelHeader title={r.title} className="atlas-sr-only-header" />
      <PanelBody className="atlas-pane-body atlas-reading-body">
        <p id={help} className="atlas-reading-help">
          {r.help}
        </p>
        {!enabled && (
          <MessageBar intent="warning">
            <MessageBarBody>{r.unavailable}</MessageBarBody>
          </MessageBar>
        )}
        {optionsLoading && enabled && <PanelLoading label={r.loadingOptions} rows={2} />}
        {error && enabled && (
          <MessageBar intent="warning" layout="multiline">
            <MessageBarBody>{m.linkLabel(r.error, error)}</MessageBarBody>
          </MessageBar>
        )}
        <div className="atlas-reading-scope-bar">
          <div className="atlas-reading-scope-fields">
            <Field label={r.horizon}>
              <Select
                value={horizon}
                disabled={!enabled || optionsLoading}
                onChange={(_, data) => void loadOptions(data.value || undefined)}
              >
                <option value="">{r.chooseHorizon}</option>
                {horizons.map((member) => (
                  <option key={member.id} value={member.id}>
                    {m.horizonLabel(member)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={r.time}>
              <Select
                value={time}
                disabled={!currentOptions || optionsLoading}
                onChange={(_, data) => {
                  clearEvidence();
                  setTime(data.value);
                }}
              >
                <option value="">{r.chooseTime}</option>
                {currentOptions?.times.map((member) => (
                  <option key={member.id} value={member.id}>
                    {m.timeLabel(member)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={r.viewpoint}>
              <Select
                value={viewpoint}
                disabled={!currentOptions || optionsLoading}
                onChange={(_, data) => {
                  clearEvidence();
                  setViewpoint(data.value);
                }}
              >
                <option value="">{r.chooseViewpoint}</option>
                {currentOptions?.viewpoints.map((member) => (
                  <option key={member.id} value={member.id}>
                    {m.viewpointLabel(member)}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <div className="atlas-reading-scope-actions">
            <div className="atlas-reading-scope-checks">
              <Checkbox
                label={r.includePlans}
                checked={includePlans}
                disabled={!enabled}
                onChange={(_, data) => {
                  clearEvidence();
                  setIncludePlans(data.checked === true);
                }}
              />
              <Checkbox
                label={r.includeCandidates}
                checked={includeCandidates}
                disabled={!enabled}
                onChange={(_, data) => {
                  clearEvidence();
                  setIncludeCandidates(data.checked === true);
                }}
              />
            </div>
            <div className="atlas-reading-scope-buttons">
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="book" />}
                disabled={!canRead}
                onClick={() => void read()}
              >
                {r.read}
              </Button>
              <Button
                size="small"
                icon={<FluentIcon name="refresh" />}
                disabled={!enabled || optionsLoading || busy}
                onClick={() => void loadOptions()}
              >
                {r.refreshOptions}
              </Button>
              <Button size="small" appearance="subtle" disabled={!busy} onClick={clearEvidence}>
                {m.query.cancel}
              </Button>
            </div>
          </div>
        </div>
        {enabled && optionsToken === invalidationToken && options && (
          <Evidence value={options} messages={m} />
        )}
        {busy && <p role="status">{r.loading}</p>}
        {!current && !busy && (
          <div className="atlas-reading-empty-guide">
            <FluentIcon name="book" />
            <strong>{`${r.horizon} · ${r.time} · ${r.viewpoint}`}</strong>
          </div>
        )}
        {current && (
          <section aria-label={r.result}>
            <MessageBar intent="info">
              <MessageBarBody>{r.readonly}</MessageBarBody>
            </MessageBar>
            <div className="atlas-reading-collections">
              {readingCollections.map((collection) => {
                const page: ReadPage<unknown> | undefined = pages[collection];
                return (
                  page && (
                    <section
                      key={collection}
                      className="atlas-reading-collection-card"
                      aria-label={m.recordCollections[collection]}
                    >
                      <h3>{m.recordCollections[collection]}</h3>
                      <p>{m.readingCount(page.items.length)}</p>
                      <Evidence value={page} messages={m} />
                      {page.completeness === 'incomplete' && <p>{r.partial}</p>}
                      {page.nextCursor && (
                        <Button
                          disabled={busy || page.items.length >= 1000}
                          onClick={() => void more(collection)}
                        >
                          {m.loadReadingPage(m.recordCollections[collection])}
                        </Button>
                      )}
                      {page.items.length >= 1000 && page.nextCursor && <p>{r.limit}</p>}
                    </section>
                  )
                );
              })}
            </div>
            <Field label={r.map}>
              <Select
                value={mapId}
                disabled={busy}
                onChange={(_, data) => {
                  setMapId(data.value);
                  setFloorId('');
                  setSelection([]);
                }}
              >
                <option value="">{r.chooseMap}</option>
                {pages.maps?.items.map((map) => (
                  <option key={map.mapId} value={map.mapId}>
                    {map.title}
                  </option>
                ))}
              </Select>
            </Field>
            {mapId && (
              <section className="atlas-map-area" aria-label={r.canvas}>
                <div className="atlas-reading-scope-actions">
                  <Field label={m.floor}>
                    <Select
                      value={floorId}
                      onChange={(_, data) => {
                        setFloorId(data.value);
                        setSelection([]);
                      }}
                    >
                      <option value="">{m.mapScope}</option>
                      {pages.floors?.items
                        .filter(
                          (floor) =>
                            floor.domainId ===
                            pages.maps?.items.find((map) => map.mapId === mapId)?.domainId,
                        )
                        .map((floor) => (
                          <option key={floor.floorId} value={floor.floorId}>
                            {floor.title}
                          </option>
                        ))}
                    </Select>
                  </Field>
                  <ToggleButton
                    size="small"
                    appearance="subtle"
                    className="atlas-undercurrent-toggle"
                    checked={undercurrentOpen}
                    icon={<FluentIcon name="history" />}
                    data-atlas-undercurrent-toggle="reading"
                    title={t('atlas.undercurrent.toggleTooltip')}
                    onClick={handleToggleUndercurrent}
                  >
                    {t('atlas.undercurrent.toggleBtn')}
                  </ToggleButton>
                </div>
                {undercurrentOpen && (
                  <div
                    className="atlas-undercurrent-legend"
                    data-atlas-undercurrent-legend="reading"
                  >
                    <span className="atlas-undercurrent-legend__title">
                      {t('atlas.undercurrent.legendTitle')}
                    </span>
                    <span className="atlas-undercurrent-legend__item">
                      <span className="atlas-undercurrent-legend__swatch atlas-undercurrent-legend__swatch--pressure" />
                      {t('atlas.undercurrent.legendPressure')}
                    </span>
                    <span className="atlas-undercurrent-legend__item">
                      <span className="atlas-undercurrent-legend__swatch atlas-undercurrent-legend__swatch--actor" />
                      {t('atlas.undercurrent.legendActors')}
                    </span>
                    <span className="atlas-undercurrent-legend__item">
                      <span className="atlas-undercurrent-legend__swatch atlas-undercurrent-legend__swatch--ripple" />
                      {t('atlas.undercurrent.legendRipples')}
                    </span>
                    {!readingUndercurrentHasData && (
                      <span className="atlas-undercurrent-legend__empty">
                        {t('atlas.undercurrent.emptyHint')}
                      </span>
                    )}
                  </div>
                )}
                <AtlasCanvas
                  items={items}
                  camera={camera}
                  setCamera={setCamera}
                  tool="select"
                  disabled
                  selection={selection}
                  select={setSelection}
                  previews={{}}
                  preview={() => {}}
                  drawing={[]}
                  draw={() => {}}
                  brush={() => {}}
                  label={r.canvas}
                  descriptionId={help}
                  onSize={setViewport}
                  paintOptions={readingPaintOptions}
                />
                <Button
                  onClick={() => setCamera(fitCamera(items, viewport.width, viewport.height))}
                >
                  {m.fit}
                </Button>
                <ul aria-label={r.visibleObjects}>
                  {items.map((item) => (
                    <li key={item.feature.featureId}>{item.label ?? item.feature.featureId}</li>
                  ))}
                </ul>
              </section>
            )}
            <Field label={m.query.from}>
              <Select
                value={from}
                disabled={busy}
                onChange={(_, data) => {
                  setFrom(data.value);
                  setQuery(undefined);
                }}
              >
                <option value="">{r.chooseObject}</option>
                {pages.objects?.items.map((object) => (
                  <option key={object.objectId} value={object.objectId}>
                    {object.title}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={m.query.to}>
              <Select
                value={to}
                disabled={busy}
                onChange={(_, data) => {
                  setTo(data.value);
                  setQuery(undefined);
                }}
              >
                <option value="">{r.chooseObject}</option>
                {pages.objects?.items.map((object) => (
                  <option key={object.objectId} value={object.objectId}>
                    {object.title}
                  </option>
                ))}
              </Select>
            </Field>
            <Button disabled={busy || !from || !to} onClick={() => void runQuery('route')}>
              {m.query.runRoute}
            </Button>
            <Button disabled={busy || !from} onClick={() => void runQuery('check')}>
              {m.query.runCheck}
            </Button>
            {value && (
              <section aria-label={m.query.result}>
                <p>
                  {m.linkLabel(
                    m.query.status,
                    typeof value.status === 'string'
                      ? (ownValue(m.query.statuses, value.status) ?? m.query.statuses.unknown)
                      : m.query.statuses.unknown,
                  )}
                </p>
                <p>
                  {m.linkLabel(
                    m.query.completeness,
                    value.completeness === 'complete'
                      ? m.query.complete
                      : value.completeness === 'incomplete'
                        ? m.query.incomplete
                        : m.query.statuses.unknown,
                  )}
                </p>
                {queryDiagnostics.map((item, index) => (
                  <p key={index}>{m.linkLabel(item.code, item.message)}</p>
                ))}
                <ul aria-label={m.query.sourceVersions}>
                  {Array.isArray(value.sourceVersions) &&
                    value.sourceVersions.map((entry, index) => {
                      const ref = record(entry);
                      return ref &&
                        typeof ref.authority === 'string' &&
                        typeof ref.id === 'string' ? (
                        <li key={index}>
                          {m.sourceVersionLabel(
                            ref.authority,
                            ref.id,
                            typeof ref.revision === 'string' ? ref.revision : undefined,
                          )}
                        </li>
                      ) : null;
                    })}
                </ul>
                <Collapsible
                  className="atlas-collapsible"
                  headerClassName="atlas-collapsible__header"
                  bodyClassName="atlas-collapsible__body"
                  header={m.query.details}
                >
                  <pre>{JSON.stringify(query, null, 2)}</pre>
                </Collapsible>
              </section>
            )}
            <Button disabled={busy || scenePages >= 10} onClick={() => void readScene()}>
              {r.scene}
            </Button>
            {scene && (
              <section aria-label={r.sceneResult}>
                <Evidence value={scene.scene} messages={m} />
                <p>{m.linkLabel(r.knowledge, scene.scene.characterKnowledge)}</p>
                <ul>
                  {scene.scene.items.map((object) => (
                    <li key={object.objectId}>{object.title}</li>
                  ))}
                </ul>
                <ul aria-label={m.connection}>
                  {scene.scene.passages.map((connection) => (
                    <li key={connection.connectionId}>
                      {m.passageSummary(
                        m.passageKinds[connection.passageKind],
                        scene.scene.items.find(
                          (object) => object.objectId === connection.from.objectId,
                        )?.title ?? connection.from.objectId,
                        connection.destination.kind === 'object'
                          ? (scene.scene.items.find(
                              (object) =>
                                connection.destination.kind === 'object' &&
                                object.objectId === connection.destination.objectId,
                            )?.title ?? connection.destination.objectId)
                          : m.unknownDestination,
                        connection.direction,
                      )}
                    </li>
                  ))}
                </ul>
                {scene.scene.unknowns.map((item, index) => (
                  <p key={index}>{m.linkLabel(item.code, item.message)}</p>
                ))}
                {scene.scene.nextCursor && (
                  <Button
                    disabled={busy || scenePages >= 10}
                    onClick={() => void readScene(scene.scene.nextCursor)}
                  >
                    {r.nextScene}
                  </Button>
                )}
                <h3>{r.beliefs}</h3>
                <p>{r.beliefHelp}</p>
                {scene.beliefFields
                  .filter(
                    (field) =>
                      field.domain === 'character-belief' &&
                      field.field.kind === 'property' &&
                      field.sourceVersions.length > 0,
                  )
                  .map((field, index) => (
                    <section key={index} aria-label={r.belief}>
                      <p>{m.beliefFieldLabel(field.target.locationId, field.field.key)}</p>
                      <p>{r.beliefDomain}</p>
                      <pre>{JSON.stringify(field.value, null, 2)}</pre>
                      <ul aria-label={m.query.sourceVersions}>
                        {field.sourceVersions.map((ref, refIndex) => (
                          <li key={refIndex}>
                            {m.sourceVersionLabel(ref.authority, ref.id, ref.revision)}
                          </li>
                        ))}
                      </ul>
                    </section>
                  ))}
              </section>
            )}
          </section>
        )}
      </PanelBody>
    </PanelShell>
  );
}

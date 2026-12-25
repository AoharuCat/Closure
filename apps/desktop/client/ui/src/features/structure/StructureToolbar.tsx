import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  Button,
  Dropdown,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItem,
  MenuItemCheckbox,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Option,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Tab,
  TabList,
  ToggleButton,
  Tooltip,
  controlSize,
} from '../../shared/components/fluent';
import { useForeshadowStructureBridge } from '../foreshadow/ForeshadowAuthorPanel';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { StructureLegend } from './StructureLegend';
import { PatternSeedsQuickPicker } from './PatternSeedsQuickPicker';
import {
  setSpatialValidationEnabled,
  setUndercurrentOverlayEnabled,
  useSpatialValidationEnabled,
  useUndercurrentOverlayEnabled,
  type StructureOverlayKey,
} from './ValidationOverlay';
import { resolveEmotionCurve } from './EmotionOverlay';
import { resolvePacingCurve } from './PacingOverlay';
import {
  stepCanvasZoom,
  type StructureBandToggles,
  useStructureStore,
} from '../../shared/store/structureStore';
import { buildPromiseSceneFilter } from './promiseSceneFilter';
import { samePlanSource, storyItems } from './storyTimeModel';
import { undoAuthorTimeEdit } from './useAuthorTimeEdit';
import type { StoryTimeFilterState } from './StoryTimeCanvas';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

type PrimaryStructureLens = 'chapter' | 'story' | 'promises';

type StructureToolbarProps = {
  /** 是否已具备可渲染场景图（空态时保留一级透镜切换，隐藏画布级控件）。 */
  hasGraph?: boolean;
  /** 卷范围选项（id = outline phase id；空数组 = 无卷数据，不渲染范围控件）。 */
  scopeOptions: { id: string; title: string }[];
  /** 当前生效的卷（null = 全部）。悬空 id（大纲变更后失效）由调用方归 null。 */
  scopeId: string | null;
  /** 选中卷时的范围/数量摘要（i18n 已格式化；null = 全部态不显示）。 */
  scopeSummary: string | null;
  onScopeChange: (id: string | null) => void;
  /** 「定位选中」可用性（存在 selectedNodeId）。 */
  canLocate: boolean;
  onLocate: () => void;
  /** 适宽（需页容器几何——StructurePage 注入）。 */
  onFitWidth: () => void;
  /** 图例与剧情线筛选数据源（sceneGraph.lines）。 */
  lines: { id: string; name: string }[];
  /** 小地图显隐切换（替代常驻条带）。 */
  minimapOpen?: boolean;
  onToggleMinimap?: () => void;
  /** 故事时间模式的单行上下文筛选状态。 */
  storyTimeFilters?: StoryTimeFilterState;
  /** 页头统一新建入口。 */
  onCreateScene?: () => void;
  onCreateLine?: () => void;
  onManageCalendars?: () => void;
};

/** 叠层开关键序（菜单内呈现序＝原工具栏两组序：1.5 期三开关 + 曲线两键）。 */
const OVERLAY_MENU_KEYS: ReadonlyArray<StructureOverlayKey> = [
  'validation',
  'displacement',
  'visibility',
  'emotion',
  'pacing',
];
const OVERLAY_CHECK_GROUP = 'overlays';
const SPATIAL_OVERLAY_MENU_KEY = 'spatialValidation';
const UNDERCURRENT_OVERLAY_MENU_KEY = 'undercurrent';
const BAND_MENU_KEYS: ReadonlyArray<keyof StructureBandToggles> = [
  'storyUnits',
  'reservoir',
  'foreshadowRadar',
  'supplyEdges',
];
const BAND_CHECK_GROUP = 'bands';

export function StructureToolbar({
  hasGraph = true,
  scopeOptions,
  scopeId,
  scopeSummary,
  onScopeChange,
  canLocate,
  onLocate,
  onFitWidth,
  lines,
  minimapOpen = false,
  onToggleMinimap,
  storyTimeFilters,
  onCreateScene,
  onCreateLine,
  onManageCalendars,
}: StructureToolbarProps) {
  const {
    canvasZoom,
    setCanvasZoom,
    overlayToggles,
    focusedLineId,
    setFocusedLineId,
    lastAuthorTimeEdit,
    lineGroupingMode,
    setLineGroupingMode,
    bandToggles,
    toggleBand,
    setBandToggles,
  } = useStructureStore(
    useShallow((s) => ({
      canvasZoom: s.canvasZoom,
      setCanvasZoom: s.setCanvasZoom,
      overlayToggles: s.overlayToggles,
      focusedLineId: s.focusedLineId,
      setFocusedLineId: s.setFocusedLineId,
      lastAuthorTimeEdit: s.lastAuthorTimeEdit,
      lineGroupingMode: s.lineGroupingMode,
      setLineGroupingMode: s.setLineGroupingMode,
      bandToggles: s.bandToggles,
      toggleBand: s.toggleBand,
      setBandToggles: s.setBandToggles,
    })),
  );
  const {
    resolvedLocale,
    rawEmotionCurve,
    rawPacingCurve,
    currentProject,
    committedPair,
    rawAssetCards,
    sceneGraphWritePending,
    sceneGraphSaveError,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      rawEmotionCurve: s.creativeFields.emotion_curve,
      rawPacingCurve: s.creativeFields.pacing_curve,
      currentProject: s.currentProject,
      committedPair: s.sceneGraphCommitted,
      rawAssetCards: s.creativeFields.asset_cards,
      sceneGraphWritePending: s.sceneGraphWritePending,
      sceneGraphSaveError: s.sceneGraphSaveError,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const order = useStructureStore((s) => s.structureOrder);
  const setOrder = useStructureStore((s) => s.setStructureOrder);
  const refreshAtlasContinuityIssues = useAtlasEcosystemStore(
    (s) => s.refreshAtlasContinuityIssues,
  );
  const loadWorldSimDashboard = useWorldStateStore((s) => s.loadWorldSimDashboard);
  const spatialValidationEnabled = useSpatialValidationEnabled();
  const undercurrentOverlayEnabled = useUndercurrentOverlayEnabled();
  const foreshadowBridge = useForeshadowStructureBridge();
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);

  const activeLens: PrimaryStructureLens = foreshadowBridge?.open ? 'promises' : order;

  const emotionAvailable = (() => {
    const curve = resolveEmotionCurve(rawEmotionCurve);
    return !!curve && curve.points.length > 0;
  })();
  const pacingAvailable = (() => {
    const curve = resolvePacingCurve(rawPacingCurve);
    return !!curve && curve.points.length > 0;
  })();
  const curveAvailable: Record<'emotion' | 'pacing', boolean> = {
    emotion: emotionAvailable,
    pacing: pacingAvailable,
  };

  const scopeOptionById = new Map(scopeOptions.map((o) => [o.id, o] as const));
  const selectedScope = scopeId !== null ? scopeOptionById.get(scopeId) : undefined;
  const scopeValue = selectedScope ? selectedScope.title : t('structure.toolbar.scopeAll');
  const ALL_VALUE = '__all__';

  // Story-time filter options derived from committed scene graph when in story mode.
  const committedGraph = committedPair?.graph;
  const storyTimeItems = useMemo(
    () => (activeLens === 'story' && committedGraph ? storyItems(committedGraph) : []),
    [activeLens, committedGraph],
  );
  const storyAssetIds = useMemo(
    () => [...new Set(storyTimeItems.flatMap((i) => i.node.assetRefs ?? []))],
    [storyTimeItems],
  );
  const resolveAssetTitle = (id: string) => {
    const card = Array.isArray(rawAssetCards)
      ? rawAssetCards.find((c: unknown) => c && typeof c === 'object' && 'id' in c && c.id === id)
      : undefined;
    return card && typeof card === 'object' && 'name' in card && typeof card.name === 'string'
      ? card.name
      : id;
  };
  const storyPromiseFilter = useMemo(
    () =>
      activeLens === 'story'
        ? buildPromiseSceneFilter(committedPair, storyTimeFilters?.promiseId || null)
        : { promises: [], sceneIds: null },
    [activeLens, committedPair, storyTimeFilters?.promiseId],
  );
  const storyPromiseStale =
    Boolean(storyTimeFilters?.promiseId) &&
    !storyPromiseFilter.promises.some((p) => p.id === storyTimeFilters?.promiseId);
  const canUndoStoryTime =
    !isSandboxShowcase &&
    Boolean(
      committedPair &&
        lastAuthorTimeEdit &&
        !sceneGraphWritePending &&
        !sceneGraphSaveError &&
        samePlanSource(lastAuthorTimeEdit.expectedSource, committedPair.source),
    );

  const canRenderCreateMenu =
    !isSandboxShowcase && Boolean(onCreateScene || onCreateLine || foreshadowBridge);

  const createMenu = canRenderCreateMenu ? (
    <Menu positioning="below-end">
      <MenuTrigger disableButtonEnhancement>
        <Button
          appearance="subtle"
          size={controlSize.compact}
          className="structure-toolbar-create"
          data-toolbar-action="create"
          title={t('structure.toolbar.createHint')}
          aria-label={t('structure.toolbar.create')}
          style={{ minHeight: 28 }}
        >
          {t('structure.toolbar.create')}
        </Button>
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          {onCreateScene && (
            <MenuItem data-create-kind="scene" onClick={onCreateScene}>
              {t('structure.toolbar.createScene')}
            </MenuItem>
          )}
          {onCreateLine && (
            <MenuItem data-create-kind="line" onClick={onCreateLine}>
              {t('structure.toolbar.createLine')}
            </MenuItem>
          )}
          {foreshadowBridge && (
            <MenuItem
              data-create-kind="promise"
              onClick={() => foreshadowBridge.openCreatePromise()}
            >
              {t('structure.toolbar.createPromise')}
            </MenuItem>
          )}
        </MenuList>
      </MenuPopover>
    </Menu>
  ) : null;

  return (
    <div
      className="structure-zoombar structure-zoombar--orders"
      role="group"
      aria-label={t('structure.zoom.group')}
    >
      <TabList
        size="small"
        selectedValue={activeLens}
        aria-label={t('structure.time.order')}
        onTabSelect={(_, data) => {
          const next = data.value as PrimaryStructureLens;
          if (next === 'promises') {
            foreshadowBridge?.setOpen(true);
            return;
          }
          foreshadowBridge?.setOpen(false);
          setOrder(next);
        }}
      >
        <Tab value="chapter">{t('structure.time.chapterOrder')}</Tab>
        <Tab value="story">{t('structure.time.storyOrder')}</Tab>
        {foreshadowBridge && <Tab value="promises">{foreshadowBridge.t('title')}</Tab>}
      </TabList>

      {activeLens !== 'promises' && (
        <>
          <PatternSeedsQuickPicker />
          <Button
            size={controlSize.compact}
            appearance="subtle"
            disabled={!onManageCalendars}
            onClick={onManageCalendars}
            style={{ minHeight: 28 }}
          >
            {t('authorCalendar.title')}
          </Button>
        </>
      )}

      {/* ── 按章节模式：单行上下文控件组 ── */}
      {hasGraph && (
        <div className="structure-toolbar-capsule" hidden={activeLens !== 'chapter'}>
          {/* 分组切换：主从拓扑 | 网文五族（role="group"，严禁新增 tablist 破坏头栏单一 tablist 锁） */}
          <div
            className="structure-toolbar-grouping"
            role="group"
            aria-label={t('structure.toolbar.groupingLabel')}
            data-toolbar-control="line-grouping"
          >
            <span className="structure-toolbar-group-label">
              {t('structure.toolbar.groupingPrefix')}
            </span>
            <ToggleButton
              appearance="subtle"
              size={controlSize.compact}
              className="structure-toolbar-grouping-btn"
              data-line-grouping="topology"
              checked={lineGroupingMode === 'topology'}
              style={{ minHeight: 28 }}
              onClick={() => setLineGroupingMode('topology')}
            >
              {t('structure.toolbar.groupTopology')}
            </ToggleButton>
            <ToggleButton
              appearance="subtle"
              size={controlSize.compact}
              className="structure-toolbar-grouping-btn"
              data-line-grouping="five-families"
              checked={lineGroupingMode === 'five-families'}
              style={{ minHeight: 28 }}
              onClick={() => setLineGroupingMode('five-families')}
            >
              {t('structure.toolbar.groupFiveFamilies')}
            </ToggleButton>
          </div>

          <span className="structure-toolbar-sep" aria-hidden="true" />

          {lines.length > 0 && (
            <Select
              size="small"
              className="structure-toolbar-line-filter"
              data-toolbar-control="line-filter"
              aria-label={t('structure.toolbar.lineFilterLabel')}
              value={focusedLineId ?? ''}
              onChange={(e) => setFocusedLineId(e.target.value || null)}
            >
              <option value="">{t('structure.time.allLines')}</option>
              {lines.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </Select>
          )}

          {scopeOptions.length > 0 && (
            <Dropdown
              className="structure-toolbar-scope"
              aria-label={t('structure.toolbar.scopeLabel')}
              size={controlSize.compact}
              value={scopeValue}
              selectedOptions={[scopeId ?? ALL_VALUE]}
              onOptionSelect={(_, data) => {
                const value = typeof data.optionValue === 'string' ? data.optionValue : ALL_VALUE;
                onScopeChange(value === ALL_VALUE ? null : value);
              }}
            >
              <Option key={ALL_VALUE} value={ALL_VALUE} text={t('structure.toolbar.scopeAll')}>
                {t('structure.toolbar.scopeAll')}
              </Option>
              {scopeOptions.map((opt) => (
                <Option key={opt.id} value={opt.id} text={opt.title}>
                  {opt.title}
                </Option>
              ))}
            </Dropdown>
          )}
          {scopeSummary !== null && (
            <span
              className="structure-toolbar-scope-summary"
              data-scope-summary
              title={scopeSummary}
            >
              {scopeSummary}
            </span>
          )}

          <span className="structure-toolbar-sep" aria-hidden="true" />

          {/* 缩放组（data-zoom-action 契约保留） */}
          <Button
            appearance="subtle"
            size={controlSize.compact}
            className="structure-zoombar-btn"
            data-zoom-action="out"
            aria-label={t('structure.zoom.out')}
            title={t('structure.zoom.out')}
            style={{ minWidth: 28, minHeight: 28 }}
            onClick={() =>
              setCanvasZoom(stepCanvasZoom(useStructureStore.getState().canvasZoom, -1))
            }
          >
            {'−'}
          </Button>
          <Button
            appearance="subtle"
            size={controlSize.compact}
            className="structure-zoombar-btn structure-zoombar-pct"
            data-zoom-action="reset"
            aria-label={t('structure.zoom.reset')}
            title={t('structure.zoom.reset')}
            style={{ minWidth: 48, minHeight: 28 }}
            onClick={() => useStructureStore.getState().resetCanvasZoom()}
          >
            {`${Math.round(canvasZoom * 100)}%`}
          </Button>
          <Button
            appearance="subtle"
            size={controlSize.compact}
            className="structure-zoombar-btn"
            data-zoom-action="in"
            aria-label={t('structure.zoom.in')}
            title={t('structure.zoom.in')}
            style={{ minWidth: 28, minHeight: 28 }}
            onClick={() =>
              setCanvasZoom(stepCanvasZoom(useStructureStore.getState().canvasZoom, 1))
            }
          >
            {'＋'}
          </Button>
          <Button
            appearance="subtle"
            size={controlSize.compact}
            className="structure-zoombar-btn structure-zoombar-fit"
            data-zoom-action="fit"
            title={t('structure.zoom.fitTitle')}
            style={{ minHeight: 28 }}
            onClick={onFitWidth}
          >
            {t('structure.zoom.fit')}
          </Button>

          <span className="structure-toolbar-sep" aria-hidden="true" />

          <Button
            appearance="subtle"
            size={controlSize.compact}
            className="structure-toolbar-locate"
            data-toolbar-action="locate"
            disabled={!canLocate}
            title={
              canLocate ? t('structure.toolbar.locateHint') : t('structure.toolbar.locateDisabled')
            }
            style={{ minHeight: 28 }}
            onClick={onLocate}
          >
            {t('structure.toolbar.locate')}
          </Button>

          {onToggleMinimap && (
            <ToggleButton
              appearance="subtle"
              size={controlSize.compact}
              className="structure-toolbar-minimap"
              data-toolbar-action="minimap"
              icon={<FluentIcon name="table" />}
              checked={minimapOpen}
              title={t('structure.toolbar.minimapHint')}
              aria-label={t('structure.toolbar.minimap')}
              style={{ minHeight: 28 }}
              onClick={onToggleMinimap}
            >
              <span className="structure-toolbar-label">{t('structure.toolbar.minimap')}</span>
            </ToggleButton>
          )}

          {/* 激活原禁用的伏笔开关为「伏笔雷达」快捷开关（绑定 bandToggles.foreshadowRadar） */}
          <ToggleButton
            appearance="subtle"
            size={controlSize.compact}
            className="structure-toolbar-foreshadow-radar"
            data-toolbar-action="foreshadow-radar"
            icon={<FluentIcon name="dataUsage" />}
            checked={bandToggles.foreshadowRadar}
            title={t('structure.bands.foreshadowRadarHint')}
            aria-label={t('structure.bands.foreshadowRadar')}
            style={{ minHeight: 28 }}
            onClick={() => toggleBand('foreshadowRadar')}
          >
            <span className="structure-toolbar-label">{t('structure.bands.foreshadowRadar')}</span>
          </ToggleButton>

          <Menu
            checkedValues={{
              [OVERLAY_CHECK_GROUP]: [
                ...OVERLAY_MENU_KEYS.filter((k) => overlayToggles[k]),
                ...(spatialValidationEnabled ? [SPATIAL_OVERLAY_MENU_KEY] : []),
                ...(undercurrentOverlayEnabled ? [UNDERCURRENT_OVERLAY_MENU_KEY] : []),
              ],
              [BAND_CHECK_GROUP]: BAND_MENU_KEYS.filter((k) => bandToggles[k]),
            }}
            onCheckedValueChange={(_, data) => {
              const next = new Set(data.checkedItems ?? []);
              if (data.name === BAND_CHECK_GROUP) {
                setBandToggles(
                  Object.fromEntries(
                    BAND_MENU_KEYS.map((k) => [k, next.has(k)]),
                  ) as Partial<StructureBandToggles>,
                );
                return;
              }
              const nextSpatial = next.has(SPATIAL_OVERLAY_MENU_KEY);
              setSpatialValidationEnabled(nextSpatial);
              if (nextSpatial && currentProject?.path && getDesktopNamespace('atlas')) {
                void refreshAtlasContinuityIssues(currentProject.path);
              }
              const nextUndercurrent = next.has(UNDERCURRENT_OVERLAY_MENU_KEY);
              setUndercurrentOverlayEnabled(nextUndercurrent);
              if (nextUndercurrent && currentProject?.path) {
                void loadWorldSimDashboard();
              }
              useStructureStore
                .getState()
                .setOverlayToggles(
                  Object.fromEntries(OVERLAY_MENU_KEYS.map((k) => [k, next.has(k)])),
                );
            }}
          >
            <MenuTrigger disableButtonEnhancement>
              <Button
                appearance="subtle"
                size={controlSize.compact}
                className="structure-toolbar-display-options"
                data-toolbar-action="display-options"
                icon={<FluentIcon name="eye" />}
                aria-label={t('structure.toolbar.displayOptions')}
                style={{ minHeight: 28 }}
              >
                <span className="structure-toolbar-label">
                  {t('structure.toolbar.displayOptions')}
                </span>
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                {OVERLAY_MENU_KEYS.map((key) => {
                  const missingHint =
                    key === 'emotion' || key === 'pacing'
                      ? curveAvailable[key]
                        ? undefined
                        : t(`structure.overlay.${key}Missing`)
                      : undefined;
                  return (
                    <MenuItemCheckbox
                      key={key}
                      name={OVERLAY_CHECK_GROUP}
                      value={key}
                      data-overlay-key={key}
                      disabled={missingHint !== undefined}
                      title={missingHint}
                    >
                      {t(`structure.overlay.${key}`)}
                    </MenuItemCheckbox>
                  );
                })}
                <MenuItemCheckbox
                  key={SPATIAL_OVERLAY_MENU_KEY}
                  name={OVERLAY_CHECK_GROUP}
                  value={SPATIAL_OVERLAY_MENU_KEY}
                  data-overlay-key={SPATIAL_OVERLAY_MENU_KEY}
                  title={t('structure.overlay.spatialValidationHint')}
                >
                  {t('structure.overlay.spatialValidation')}
                </MenuItemCheckbox>
                <MenuItemCheckbox
                  key={UNDERCURRENT_OVERLAY_MENU_KEY}
                  name={OVERLAY_CHECK_GROUP}
                  value={UNDERCURRENT_OVERLAY_MENU_KEY}
                  data-overlay-key={UNDERCURRENT_OVERLAY_MENU_KEY}
                  title={t('structure.overlay.undercurrentHint')}
                >
                  {t('structure.overlay.undercurrent')}
                </MenuItemCheckbox>
                <MenuDivider />
                {BAND_MENU_KEYS.map((bandKey) => (
                  <MenuItemCheckbox
                    key={bandKey}
                    name={BAND_CHECK_GROUP}
                    value={bandKey}
                    data-band-key={bandKey}
                  >
                    {t(`structure.bands.${bandKey}`)}
                  </MenuItemCheckbox>
                ))}
                <MenuDivider />
                <MenuItem
                  data-overlay-key="foreshadow"
                  disabled={!foreshadowBridge}
                  title={t('structure.overlay.foreshadowHint')}
                  onClick={() => foreshadowBridge?.setOpen(true)}
                >
                  {t('structure.overlay.foreshadow')}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>

          <Popover positioning="below-start">
            <PopoverTrigger disableButtonEnhancement>
              <Button
                appearance="subtle"
                size={controlSize.compact}
                className="structure-toolbar-legend"
                data-toolbar-action="legend"
                icon={<FluentIcon name="info" />}
                title={t('structure.toolbar.legendHint')}
                aria-label={t('structure.toolbar.legend')}
                style={{ minHeight: 28 }}
              >
                <span className="structure-toolbar-label">{t('structure.toolbar.legend')}</span>
              </Button>
            </PopoverTrigger>
            <PopoverSurface
              className="structure-legend-popover"
              aria-label={t('structure.legend.label')}
            >
              <StructureLegend lines={lines} />
            </PopoverSurface>
          </Popover>

          {createMenu}
        </div>
      )}

      {/* ── 按故事时间模式：单行上下文筛选与撤销控件 ── */}
      {activeLens === 'story' && storyTimeFilters && committedGraph && (
        <div
          className="structure-toolbar-capsule structure-toolbar-capsule--story"
          data-story-time-toolbar
        >
          <Select
            size="small"
            className="structure-toolbar-line-filter"
            aria-label={t('structure.time.filterLine')}
            value={storyTimeFilters.line}
            onChange={(e) => storyTimeFilters.setLine(e.target.value)}
          >
            <option value="">{t('structure.time.allLines')}</option>
            {committedGraph.lines.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </Select>
          <Select
            size="small"
            className="structure-toolbar-line-filter"
            aria-label={t('structure.time.filterAsset')}
            value={storyTimeFilters.asset}
            onChange={(e) => storyTimeFilters.setAsset(e.target.value)}
          >
            <option value="">{t('structure.time.allAssets')}</option>
            {storyAssetIds.map((id) => (
              <option key={id} value={id}>
                {resolveAssetTitle(id)}
              </option>
            ))}
          </Select>
          <Select
            size="small"
            className="structure-toolbar-line-filter"
            aria-label={t('structure.time.filterPromise')}
            value={storyTimeFilters.promiseId}
            disabled={!storyTimeFilters.promiseId && storyPromiseFilter.promises.length === 0}
            onChange={(e) => storyTimeFilters.setPromiseId(e.target.value)}
          >
            <option value="">{t('structure.time.allPromises')}</option>
            {storyPromiseFilter.promises.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
            {storyPromiseStale && (
              <option value={storyTimeFilters.promiseId}>
                {t('structure.time.promiseMissing')}
              </option>
            )}
          </Select>
          <Button
            size={controlSize.compact}
            appearance="subtle"
            disabled={!canUndoStoryTime}
            style={{ minHeight: 28 }}
            onClick={() =>
              void undoAuthorTimeEdit().then((ok) => {
                if (!ok) storyTimeFilters.setError(t('structure.time.notSaved'));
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
          {createMenu}
        </div>
      )}

      {/* ── 空态按章节 / 按故事时间时的统一新建入口 ── */}
      {!hasGraph && activeLens !== 'promises' && createMenu && (
        <div className="structure-toolbar-capsule">{createMenu}</div>
      )}

      {/* ── 伏笔清单模式：单一顶栏新建 / 撤销 / 提交动作组（消除底部双栏） ── */}
      {activeLens === 'promises' && foreshadowBridge && (
        <div
          className="structure-toolbar-capsule structure-toolbar-capsule--promises"
          data-foreshadow-toolbar-actions
        >
          {foreshadowBridge.showToolbarRetry && (
            <Button
              size={controlSize.compact}
              appearance="subtle"
              disabled={!foreshadowBridge.canRetry}
              onClick={foreshadowBridge.onRetry}
              style={{ minHeight: 28 }}
            >
              {foreshadowBridge.t('retry')}
            </Button>
          )}
          {!foreshadowBridge.isSandboxShowcase && foreshadowBridge.canCreate && (
            <Button
              size={controlSize.compact}
              appearance="secondary"
              icon={<FluentIcon name="add" />}
              onClick={foreshadowBridge.onToggleCreate}
              style={{ minHeight: 28 }}
            >
              {foreshadowBridge.t('addSubject')}
            </Button>
          )}
          {!foreshadowBridge.isSandboxShowcase && (
            <Button
              size={controlSize.compact}
              appearance="subtle"
              disabled={!foreshadowBridge.canUndo}
              onClick={foreshadowBridge.onUndo}
              style={{ minHeight: 28 }}
            >
              {foreshadowBridge.t('undo')}
            </Button>
          )}
          {!foreshadowBridge.isSandboxShowcase && (
            <Button
              size={controlSize.compact}
              appearance={foreshadowBridge.canCommit ? 'primary' : 'subtle'}
              disabled={!foreshadowBridge.canCommit}
              onClick={foreshadowBridge.onCommit}
              style={{ minHeight: 28 }}
            >
              {foreshadowBridge.t(foreshadowBridge.committing ? 'saving' : 'commit')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

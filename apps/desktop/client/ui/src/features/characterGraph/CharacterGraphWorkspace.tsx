import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  CharacterGraphBootstrap,
  CharacterGraphCharacterChoices,
  GraphReadSelectionOptions,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import {
  isAssetCardLocked,
  resolveEffectiveCharacterTier,
  type DualTrackCharacterGraphSnapshot,
  type DualTrackGraphViewMode,
  type ReadContextH,
  type ReadContextPov,
  type ReadContextT,
  type WorldSimV2OverrideAction,
} from '@closure/shared-contracts';
import {
  bindCharacterGraphApi,
  getDualTrackSnapshot,
  hasDualTrackCharacterGraphApi,
} from '../../shared/api/characterGraph';
import { hasWorldSimV2Bridge } from '../../shared/api/worldSim';
import {
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Slider,
  ToggleButton,
  Tooltip,
} from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelLoading,
  PanelSection,
  PanelShell,
  PanelToolbar,
} from '../../shared/components/panel';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { useSettingStore } from '../../shared/store/settingStore';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import type { CharacterGraphTarget } from '../../shared/store/panelsSlice';
import { coerceAssetCards } from '../setting/cardList';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import {
  buildCharacterGraphSubtitle,
  CharacterGraphPanel,
  type GraphActorCardMeta,
  type GraphFocusSelection,
  type GraphSelection,
} from './CharacterGraphPanel';
import { characterGraphHost, type CharacterGraphHost } from './characterGraphHost';
import { characterGraphExportPort } from './characterGraphExport';
import { sanitizeCharacterGraphError } from './characterGraphErrors';
import { buildCharacterChoiceLabelMap } from './characterDisplayLabels';
import type {
  GraphCommandController,
  GraphCommandSnapshot,
  GraphContext,
  GraphLayout,
  GraphProducerPort,
} from './domain/types';
import type { GraphContextOptions, GraphTranslator } from './uiTypes';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

const DUAL_BOARD_MODES: readonly DualTrackGraphViewMode[] = [
  'authored',
  'actual_with_undercurrent',
  'observer_belief_diff',
];
const SLIDER_DEBOUNCE_MS = 150;

type Mode = GraphContext['mode'];
type ReadMode = Exclude<Mode, 'authored'>;
interface ReadSelection {
  options: GraphReadSelectionOptions;
  horizonId: string;
  timeId: string;
  viewpointId: string;
}
type Available = Extract<CharacterGraphBootstrap, { status: 'available' }>;
interface View {
  bootstrap: Available;
  selection?: ReadSelection;
  characters: CharacterGraphCharacterChoices;
  layout?: GraphLayout;
  commands?: GraphCommandController;
  layoutError?: string;
  recoveryError?: string;
  producer: GraphProducerPort;
  queryAbort: AbortController;
}
type Phase =
  { status: 'loading' | 'choosing' | 'ready' } | { status: 'unavailable'; reason: unknown };
const errorText = (error: unknown, t: GraphTranslator) => sanitizeCharacterGraphError(error, t);
const newId = () => crypto.randomUUID();
const EMPTY_COMMANDS: GraphCommandSnapshot = { operations: [], layouts: [] };
const emptyCommands = () => EMPTY_COMMANDS;
const emptySubscribe = () => () => {};
function subscribeTheme(listener: () => void) {
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-palette'],
  });
  return () => observer.disconnect();
}
const readTheme = () =>
  `${document.documentElement.dataset.theme}:${document.documentElement.dataset.palette}`;

export function CharacterGraphWorkspace() {
  const project = useAppStore((state) => state.currentProject);
  const target = useAppStore((state) => state.characterGraphTarget);
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t: translate } = useI18n(locale);
  const t: GraphTranslator = useCallback(
    (key, values) => translate(`characterGraph.${key}`, values),
    [translate],
  );
  const [api, setApi] = useState(bindCharacterGraphApi);
  if (!project?.projectId)
    return (
      <PanelShell data-tour-target="tour-character-graph">
        <PanelHeader title={t('title')} titleAs="h1" />
        <PanelEmpty title={t('registeredWorkRequired')} decorated={false} />
      </PanelShell>
    );
  if (!api)
    return (
      <PanelShell data-tour-target="tour-character-graph">
        <PanelHeader title={t('title')} titleAs="h1" />
        <PanelBody>
          <InlineNotice
            intent="neutral"
            compact
            animated={false}
            className="closure-character-graph__status"
            role="status"
          >
            {t('bridgeUnavailable')}
          </InlineNotice>
          <Button size="small" onClick={() => setApi(bindCharacterGraphApi())}>
            {t('retry')}
          </Button>
        </PanelBody>
      </PanelShell>
    );
  return (
    <GraphWorkScope
      key={`${project.projectId}:${normalizeProjectPathForCompare(project.path)}`}
      host={characterGraphHost(project.projectId, project.path, api)}
      target={target}
      t={t}
      demoReadOnly={isSandboxShowcaseMeta(project)}
    />
  );
}

function qualifiedLabels(
  bootstrap: Available,
  characters: CharacterGraphCharacterChoices,
  t: GraphTranslator,
  selection?: ReadSelection,
): GraphContextOptions {
  const horizon = (value: ReadContextH) =>
    value.kind === 'chapter-bounded'
      ? t(value.includeTargetPreEdit ? 'hChapterPreEdit' : 'hChapter', {
          ordinal: value.targetOrdinal,
        })
      : value.kind === 'whole-book-author-plan'
        ? t('hAuthorPlan')
        : t('nativeUnavailableReason', { reason: value.reason });
  const time = (value: ReadContextT) =>
    value.kind === 'ordinal-bound'
      ? t(selection ? 'recordOrderBound' : 'tOrdinal', { point: value.ceiling })
      : value.kind === 'actual-ordinal-bound'
        ? t('tActualOrdinal', { point: value.point })
        : value.reason === 'author-story-time-unspecified'
          ? t('tAuthorStoryTimeUnspecified')
          : t('tUnknown', { reason: value.reason });
  const pov = (value: ReadContextPov) =>
    value.kind === 'character'
      ? t('povCharacter', {
          name:
            characters.characters.find((item) => item.card.id === value.cardId)?.card.name ??
            value.subjectId,
        })
      : value.kind === 'unavailable'
        ? t('nativeUnavailableReason', { reason: value.reason })
        : t(`pov.${value.kind}`);
  return {
    horizons: bootstrap.options.horizons.map((item) => ({
      value: item.ref,
      label: horizon(item.value),
    })),
    times: bootstrap.options.times.map((item) => ({ value: item.ref, label: time(item.value) })),
    viewpoints: bootstrap.options.viewpoints.map((item) => ({
      value: item.ref,
      label: pov(item.value),
    })),
  };
}

function GraphWorkScope({
  host,
  target,
  t,
  demoReadOnly = false,
}: {
  host: CharacterGraphHost;
  target: CharacterGraphTarget | null;
  t: GraphTranslator;
  demoReadOnly?: boolean;
}) {
  const dualTrackSupported = hasDualTrackCharacterGraphApi();
  const assetCards = useAppStore((s) => s.creativeFields.asset_cards);
  const episodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines);
  const novelChapters = useAppStore((s) => s.novelChapters);
  const worldSimDashboard = useWorldStateStore((s) => s.worldSimDashboard);
  const loadWorldSimDashboard = useWorldStateStore((s) => s.loadWorldSimDashboard);
  const overrideUndercurrentItem = useWorldStateStore((s) => s.overrideUndercurrentItem);
  const selectSettingCard = useSettingStore((s) => s.selectSettingCard);
  const requestSettingDetailOpen = useSettingStore((s) => s.requestSettingDetailOpen);
  const setActivePage = useAppStore((s) => s.setActivePage);

  const [mode, setMode] = useState<Mode>('authored');
  const modeRef = useRef<Mode>('authored');
  const [boardMode, setBoardMode] = useState<DualTrackGraphViewMode>('authored');
  const [compareProtagonist, setCompareProtagonist] = useState(true);
  const [observerId, setObserverId] = useState('');
  const [sliderIndex, setSliderIndex] = useState<number | null>(null);
  const [dualSnapshot, setDualSnapshot] = useState<DualTrackCharacterGraphSnapshot | null>(null);
  const [dualLoading, setDualLoading] = useState(false);
  const [dualError, setDualError] = useState<string | null>(null);
  const [dualReload, setDualReload] = useState(0);
  const [admitPopoverOpen, setAdmitPopoverOpen] = useState(false);
  const dualReqSeq = useRef(0);

  const [phase, setPhase] = useState<Phase>({ status: 'loading' });
  const [view, setView] = useState<View>();
  const [selection, setSelection] = useState<ReadSelection>();
  const selectionRef = useRef<ReadSelection | undefined>(undefined);
  const updateSelection = useCallback((next: ReadSelection | undefined) => {
    selectionRef.current = next;
    setSelection(next);
  }, []);
  const viewRef = useRef<View | undefined>(undefined);
  const loadAbort = useRef<AbortController | undefined>(undefined);
  const generation = useRef(0);
  const [focusState, setFocusState] = useState<{ cardId: string; nodeId?: string }>(() => ({
    cardId:
      target && sameProjectPath(target.projectPath, host.projectPath) ? target.assetCardId : '',
  }));
  const handleFocusChange = useCallback((next: GraphFocusSelection) => {
    setFocusState({ cardId: next.cardId, nodeId: next.nodeId || undefined });
  }, []);
  const [selectedAdmissions, setSelectedAdmissions] = useState<readonly string[]>([]);
  const admission = useSyncExternalStore(
    host.subscribeAdmission,
    host.getAdmission,
    host.getAdmission,
  );
  const themeKey = useSyncExternalStore(subscribeTheme, readTheme, () => '');
  const exportPort = useMemo(characterGraphExportPort, []);

  const beginRead = useCallback((nextMode: Mode) => {
    loadAbort.current?.abort();
    viewRef.current?.queryAbort.abort();
    const abort = new AbortController();
    loadAbort.current = abort;
    const token = ++generation.current;
    modeRef.current = nextMode;
    setMode(nextMode);
    setPhase({ status: 'loading' });
    return { abort, token };
  }, []);
  const hydrate = useCallback(
    async (
      bootstrap: Available,
      selected: ReadSelection | undefined,
      abort: AbortController,
      token: number,
    ) => {
      if (bootstrap.context.projectId !== host.projectId)
        throw new Error('character-graph:project-mismatch');
      const [characters, layout, commands] = await Promise.all([
        host.read(abort.signal, (requestId) =>
          host.api.readCharacterGraphCharacters({ requestId, context: bootstrap.context }),
        ),
        host
          .read(abort.signal, (requestId) =>
            host.api.readCharacterGraphLayout({ projectId: host.projectId, requestId }),
          )
          .then((value) => ({ value, error: undefined }))
          .catch((error) => {
            abort.signal.throwIfAborted();
            return { value: undefined, error: errorText(error, tRef.current) };
          }),
        host
          .commands(abort.signal)
          .then((value) => ({ value, error: undefined }))
          .catch((error) => {
            abort.signal.throwIfAborted();
            return { value: undefined, error: errorText(error, tRef.current) };
          }),
      ]);
      abort.signal.throwIfAborted();
      if (characters.projectId !== host.projectId)
        throw new Error('character-graph:project-mismatch');
      if (generation.current !== token) return;
      const queryAbort = new AbortController();
      const next: View = {
        bootstrap,
        selection: selected,
        characters,
        layout: layout.value,
        commands: commands.value,
        layoutError: layout.error,
        recoveryError: commands.error,
        queryAbort,
        producer: host.producer(queryAbort.signal),
      };
      viewRef.current = next;
      setView(next);
      setPhase({ status: 'ready' });
    },
    [host],
  );
  const readOptions = useCallback(
    async (nextMode: ReadMode, horizonId?: string) => {
      const { abort, token } = beginRead(nextMode);
      const prior = selectionRef.current;
      updateSelection(
        prior?.options.mode === nextMode && horizonId
          ? { options: prior.options, horizonId, timeId: '', viewpointId: '' }
          : undefined,
      );
      try {
        const options = await host.read(abort.signal, (requestId) =>
          host.api.readCharacterGraphSelectionOptions({
            projectId: host.projectId,
            requestId,
            mode: nextMode,
            ...(horizonId ? { horizonId } : {}),
          }),
        );
        abort.signal.throwIfAborted();
        if (options.projectId !== host.projectId || options.mode !== nextMode)
          throw new Error('character-graph:selection-response-mismatch');
        if (horizonId && options.selectedHorizonId !== horizonId)
          throw new Error('character-graph:selection-horizon-mismatch');
        if (generation.current !== token) return;
        updateSelection({ options, horizonId: horizonId ?? '', timeId: '', viewpointId: '' });
        setPhase({ status: 'choosing' });
      } catch (error) {
        if (!abort.signal.aborted && generation.current === token)
          setPhase({ status: 'unavailable', reason: error });
      }
    },
    [host, beginRead, updateSelection],
  );
  const load = useCallback(
    async (nextMode = modeRef.current) => {
      const retained = viewRef.current;
      // A retained selection is only a locator. readCharacters requalifies that
      // exact native original; mode alone never substitutes another historical scope.
      if (
        nextMode !== 'authored' &&
        (!retained?.selection || retained.bootstrap.context.mode !== nextMode)
      ) {
        await readOptions(nextMode);
        return;
      }
      const { abort, token } = beginRead(nextMode);
      const selected = nextMode === 'authored' ? undefined : retained?.selection;
      updateSelection(selected);
      try {
        const bootstrap =
          nextMode === 'authored'
            ? await host.read(abort.signal, (requestId) =>
                host.api.bootstrapCharacterGraph({
                  projectId: host.projectId,
                  requestId,
                  mode: nextMode,
                }),
              )
            : retained!.bootstrap;
        if (bootstrap.projectId !== host.projectId)
          throw new Error('character-graph:project-mismatch');
        if (bootstrap.status === 'unavailable') {
          if (generation.current === token)
            setPhase({ status: 'unavailable', reason: bootstrap.reason });
          return;
        }
        await hydrate(bootstrap, selected, abort, token);
      } catch (error) {
        if (!abort.signal.aborted && generation.current === token)
          setPhase({ status: 'unavailable', reason: error });
      }
    },
    [host, beginRead, hydrate, readOptions, updateSelection],
  );
  const chooseMember = (axis: 'timeId' | 'viewpointId', value: string) => {
    const selected = selectionRef.current;
    if (!selected || phase.status === 'unavailable') return;
    loadAbort.current?.abort();
    viewRef.current?.queryAbort.abort();
    ++generation.current;
    updateSelection({ ...selected, [axis]: value });
    setPhase({ status: 'choosing' });
  };
  const applySelection = async () => {
    const selected = selectionRef.current;
    if (!selected || !selected.horizonId || !selected.timeId || !selected.viewpointId) return;
    const { options } = selected;
    const { abort, token } = beginRead(options.mode);
    try {
      const bootstrap = await host.read(abort.signal, (requestId) =>
        host.api.selectCharacterGraphContext({
          projectId: host.projectId,
          requestId,
          mode: options.mode,
          sourceRevision: options.sourceRevision,
          optionsRevision: options.optionsRevision,
          horizonId: selected.horizonId,
          timeId: selected.timeId,
          viewpointId: selected.viewpointId,
        }),
      );
      abort.signal.throwIfAborted();
      if (
        bootstrap.projectId !== host.projectId ||
        (bootstrap.status === 'available' && bootstrap.context.mode !== options.mode)
      )
        throw new Error('character-graph:selection-response-mismatch');
      if (generation.current !== token) return;
      if (bootstrap.status === 'unavailable') {
        setPhase({ status: 'unavailable', reason: bootstrap.reason });
        return;
      }
      await hydrate(bootstrap, selected, abort, token);
    } catch (error) {
      if (!abort.signal.aborted && generation.current === token)
        setPhase({ status: 'unavailable', reason: error });
    }
  };
  useEffect(() => {
    void load();
    return () => {
      loadAbort.current?.abort();
      viewRef.current?.queryAbort.abort();
    };
  }, [load]);
  const targetRequest = useRef(target?.requestId);
  useEffect(() => {
    if (targetRequest.current === target?.requestId) return;
    targetRequest.current = target?.requestId;
    setFocusState({
      cardId:
        target && sameProjectPath(target.projectPath, host.projectPath) ? target.assetCardId : '',
    });
    if (target) void load();
  }, [target, host, load]);
  const demoFocusSeeded = useRef(false);
  useEffect(() => {
    if (!demoReadOnly || demoFocusSeeded.current || !view || focusState.cardId || focusState.nodeId)
      return;
    if (view.characters.characters.length === 0) return;
    const preferred =
      view.characters.characters.find((item) => item.card.id === 'char-rice-shower') ??
      view.characters.characters[0];
    if (preferred) {
      demoFocusSeeded.current = true;
      setFocusState({ cardId: preferred.card.id, nodeId: preferred.nodeId });
    }
  }, [demoReadOnly, view, focusState.cardId, focusState.nodeId]);
  const activeContextIdentity = view
    ? `${view.bootstrap.context.mode}:${view.bootstrap.context.horizonRef}:${view.bootstrap.context.storyTimeRef}:${view.bootstrap.context.povRef}`
    : '';
  const prevContextIdentity = useRef(activeContextIdentity);
  useEffect(() => {
    if (!activeContextIdentity) return;
    if (prevContextIdentity.current && prevContextIdentity.current !== activeContextIdentity) {
      setFocusState((current) => (!current.cardId && current.nodeId ? { cardId: '' } : current));
    }
    prevContextIdentity.current = activeContextIdentity;
  }, [activeContextIdentity]);
  const appliedAdmission = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      admission?.status !== 'applied' ||
      appliedAdmission.current === admission.request.operationId
    )
      return;
    appliedAdmission.current = admission.request.operationId;
    host.forgetAppliedAdmission();
    setSelectedAdmissions([]);
    setAdmitPopoverOpen(false);
    void load();
  }, [admission, host, load]);

  // 按需加载暗流仪表盘（延后至切出作者蓝图或首屏图谱就绪后，避免争抢主进程读 IPC）
  const worldSimDashboardLoadedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!dualTrackSupported || !hasWorldSimV2Bridge()) return;
    if (boardMode === 'authored' && phase.status !== 'ready') return;
    if (worldSimDashboardLoadedForRef.current === host.projectPath) return;
    worldSimDashboardLoadedForRef.current = host.projectPath;
    void loadWorldSimDashboard();
  }, [dualTrackSupported, boardMode, phase.status, host.projectPath, loadWorldSimDashboard]);

  const coercedAssetCards = useMemo(() => coerceAssetCards(assetCards), [assetCards]);
  // Wave 9A：提取角色档位、锁定态与 npcAutonomy 蓝图元数据
  const actorMetaById = useMemo(() => {
    const map = new Map<string, GraphActorCardMeta>();
    for (const row of coercedAssetCards) {
      if (row.type !== 'character') continue;
      const rawCard = row.raw;
      const tier = resolveEffectiveCharacterTier({
        type: 'character',
        characterTier:
          rawCard.characterTier === 'S' ||
          rawCard.characterTier === 'A' ||
          rawCard.characterTier === 'B' ||
          rawCard.characterTier === 'C'
            ? rawCard.characterTier
            : undefined,
        basics:
          rawCard.basics && typeof rawCard.basics === 'object'
            ? (rawCard.basics as Record<string, unknown>)
            : undefined,
        tier: rawCard.tier === 'core' || rawCard.tier === 'micro' ? rawCard.tier : undefined,
      } as Parameters<typeof resolveEffectiveCharacterTier>[0]);
      const locked = isAssetCardLocked({
        locked: rawCard.locked === true,
        lockScope:
          rawCard.lockScope === 'full_card' || rawCard.lockScope === 'core_identity'
            ? rawCard.lockScope
            : undefined,
        status: typeof rawCard.status === 'string' ? rawCard.status : 'draft',
      } as Parameters<typeof isAssetCardLocked>[0]);
      const subtitle = buildCharacterGraphSubtitle(rawCard);
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const npc =
        rawCard.npcAutonomy && typeof rawCard.npcAutonomy === 'object'
          ? (rawCard.npcAutonomy as Record<string, unknown>)
          : undefined;
      map.set(row.id, {
        tier,
        locked,
        ...(subtitle ? { subtitle } : {}),
        ...(npc
          ? {
              blueprint: {
                independentAgenda: str(npc.independentAgenda),
                localSuperiority: str(npc.localSuperiority),
                resourceCeiling: str(npc.resourceCeiling),
                flipPrerequisites: str(npc.flipPrerequisites),
              },
            }
          : {}),
      });
    }
    return map;
  }, [coercedAssetCards]);

  // Wave 9A：按章时刻序列与创作者母语展示名映射（禁止原始 episodeId 裸露）
  const { episodeLabelById, projectEpisodes, orderedEpisodeIds } = useMemo(() => {
    const map = new Map<string, string>();
    const list: Array<{ id: string; label: string }> = [];
    const outlineIds: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(episodeOutlines)) {
      episodeOutlines.forEach((ep, idx) => {
        if (!ep || typeof ep !== 'object') return;
        const rec = ep as Record<string, unknown>;
        if (typeof rec.id === 'string' && rec.id.length > 0) outlineIds.push(rec.id);
        const id =
          typeof rec.id === 'string'
            ? rec.id
            : typeof rec.episodeId === 'string'
              ? rec.episodeId
              : '';
        if (!id || seen.has(id)) return;
        seen.add(id);
        const rawIdx =
          typeof rec.index === 'number' && Number.isFinite(rec.index)
            ? rec.index
            : typeof rec.sort_order === 'number' && Number.isFinite(rec.sort_order)
              ? rec.sort_order
              : idx;
        const ord = rawIdx + 1;
        const title = typeof rec.title === 'string' ? rec.title.trim() : '';
        const label = title
          ? `${t('timelineSlider.chapterAt', { ordinal: ord })} · ${title}`
          : t('timelineSlider.chapterAt', { ordinal: ord });
        map.set(id, label);
        list.push({ id, label });
      });
    }
    for (const ch of novelChapters) {
      if (!ch?.id || seen.has(ch.id)) continue;
      seen.add(ch.id);
      const ord =
        (ch.displayNumber != null ? String(ch.displayNumber).trim() : '') ||
        String(ch.sortOrder + 1);
      const label = ch.title?.trim()
        ? `${t('timelineSlider.chapterAt', { ordinal: ord })} · ${ch.title.trim()}`
        : t('timelineSlider.chapterAt', { ordinal: ord });
      map.set(ch.id, label);
      list.push({ id: ch.id, label });
    }
    return {
      episodeLabelById: map,
      projectEpisodes: list,
      orderedEpisodeIds: Array.isArray(episodeOutlines) ? outlineIds : undefined,
    };
  }, [episodeOutlines, novelChapters, t]);

  const timelineEpisodes = useMemo(() => {
    const snapIds = dualSnapshot?.availableEpisodeIds ?? [];
    if (snapIds.length > 0) {
      return snapIds.map((id, idx) => ({
        id,
        label: episodeLabelById.get(id) ?? t('timelineSlider.chapterAt', { ordinal: idx + 1 }),
      }));
    }
    return projectEpisodes;
  }, [dualSnapshot?.availableEpisodeIds, episodeLabelById, projectEpisodes, t]);

  const resolveEpisodeLabel = useCallback(
    (episodeId?: string): string | null => {
      if (!episodeId) return null;
      return episodeLabelById.get(episodeId) ?? null;
    },
    [episodeLabelById],
  );

  // S/A 棋手置顶的视野角色选项
  const observerChoices = useMemo(() => {
    const rank = (tier?: string) => (tier === 'S' ? 0 : tier === 'A' ? 1 : tier === 'B' ? 2 : 3);
    const items = new Map<string, { id: string; name: string; tier?: 'S' | 'A' | 'B' | 'C' }>();
    for (const ch of view?.characters.characters ?? []) {
      items.set(ch.card.id, {
        id: ch.card.id,
        name: ch.card.name,
        tier: actorMetaById.get(ch.card.id)?.tier,
      });
    }
    for (const node of dualSnapshot?.nodes ?? []) {
      if (!items.has(node.actorId)) {
        items.set(node.actorId, {
          id: node.actorId,
          name: node.name,
          tier: node.tier ?? actorMetaById.get(node.actorId)?.tier,
        });
      }
    }
    return [...items.values()].sort(
      (a, b) => rank(a.tier) - rank(b.tier) || a.name.localeCompare(b.name),
    );
  }, [view?.characters.characters, dualSnapshot?.nodes, actorMetaById]);

  const defaultProtagonistId = observerChoices[0]?.id ?? '';
  const effectiveObserverId =
    boardMode === 'observer_belief_diff'
      ? observerId || defaultProtagonistId
      : boardMode === 'actual_with_undercurrent' && compareProtagonist
        ? observerId || defaultProtagonistId
        : undefined;

  const activeSliderIndex =
    timelineEpisodes.length === 0
      ? 0
      : sliderIndex === null
        ? timelineEpisodes.length - 1
        : Math.max(0, Math.min(timelineEpisodes.length - 1, sliderIndex));
  const selectedEpisodeId =
    sliderIndex !== null && timelineEpisodes[activeSliderIndex]
      ? timelineEpisodes[activeSliderIndex].id
      : undefined;

  const tRef = useRef(t);
  tRef.current = t;

  // Wave 9A：双局快照防抖拉取（150ms）+ 过期响应丢弃（零 phase: 'choosing' 白屏！）
  useEffect(() => {
    if (!dualTrackSupported || boardMode === 'authored') return;
    const seq = ++dualReqSeq.current;
    let cancelled = false;
    setDualLoading(true);
    setDualError(null);
    const timer = setTimeout(
      () => {
        void getDualTrackSnapshot({
          projectPath: host.projectPath,
          viewMode: boardMode,
          ...(selectedEpisodeId ? { asOfEpisodeId: selectedEpisodeId } : {}),
          ...(effectiveObserverId ? { observerId: effectiveObserverId } : {}),
          includeUndercurrent: true,
        }).then((res) => {
          if (cancelled || dualReqSeq.current !== seq) return;
          setDualLoading(false);
          if (res.ok && res.snapshot) {
            setDualSnapshot(res.snapshot);
            setDualError(null);
          } else {
            setDualError(
              res.error ? errorText(res.error, tRef.current) : tRef.current('loadFailed'),
            );
          }
        });
      },
      sliderIndex !== null ? SLIDER_DEBOUNCE_MS : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    dualTrackSupported,
    boardMode,
    host.projectPath,
    selectedEpisodeId,
    effectiveObserverId,
    dualReload,
    sliderIndex,
  ]);

  const handleOpenActorCardDirect = useCallback(
    (actorId: string) => {
      selectSettingCard(actorId);
      requestSettingDetailOpen();
      setActivePage('setting');
    },
    [selectSettingCard, requestSettingDetailOpen, setActivePage],
  );

  const handleOverrideActorClock = useCallback(
    (clockId: string, action: WorldSimV2OverrideAction) => {
      void overrideUndercurrentItem({ itemKind: 'actor_agenda', itemId: clockId, action });
    },
    [overrideUndercurrentItem],
  );

  const handleSelectDualBoardMode = useCallback(
    (nextMode: DualTrackGraphViewMode) => {
      setBoardMode(nextMode);
      if (nextMode === 'observer_belief_diff' && !observerId && defaultProtagonistId) {
        setObserverId(defaultProtagonistId);
      }
      if (nextMode === 'authored' && modeRef.current !== 'authored') {
        void load('authored');
      }
    },
    [observerId, defaultProtagonistId, load],
  );

  const dualActive = dualTrackSupported && boardMode !== 'authored';
  const available = (phase.status === 'ready' || dualActive) && Boolean(view);
  const focusCharacter = focusState.cardId
    ? view?.characters.characters.find((item) => item.card.id === focusState.cardId)
    : undefined;
  const resolvedFocusNodeId = focusState.cardId
    ? (focusCharacter?.nodeId ?? '')
    : (focusState.nodeId ?? '');
  const admissionUnresolved =
    admission && ['pending', 'unknown', 'not-found'].includes(admission.status);
  const commandSnapshot = useSyncExternalStore(
    view?.commands?.subscribe ?? emptySubscribe,
    view?.commands?.getSnapshot ?? emptyCommands,
    emptyCommands,
  );
  const semanticUnresolved = commandSnapshot.operations.some((item) =>
    ['pending', 'unknown', 'not-found'].includes(item.status),
  );
  const writesReady = Boolean(available && view?.commands && view?.layout && !admissionUnresolved);
  const options = useMemo(
    () => (view ? qualifiedLabels(view.bootstrap, view.characters, t, view.selection) : undefined),
    [view, t],
  );
  const changeContext = async (nextSelection: GraphSelection) => {
    const current = viewRef.current?.bootstrap.context;
    if (
      !current ||
      nextSelection.horizonRef !== current.horizonRef ||
      nextSelection.storyTimeRef !== current.storyTimeRef ||
      nextSelection.povRef !== current.povRef
    ) {
      throw new Error('character-graph:native-selection-required');
    }
    await load(nextSelection.mode);
  };

  // Wave 9A：双局一体控制带（[ 作者蓝图 | 客观真实局势 | 按角色视野 ] + 视野选框 + 原生 Fluent Slider 按章时刻）
  const dualBoardModeLabel = (m: DualTrackGraphViewMode) =>
    m === 'authored'
      ? t('boardModes.authored')
      : m === 'actual_with_undercurrent'
        ? t('boardModes.objective')
        : t('boardModes.pov');
  const currentTimelineLabel =
    timelineEpisodes.length === 0 || sliderIndex === null
      ? t('timelineSlider.latest')
      : (timelineEpisodes[activeSliderIndex]?.label ?? t('timelineSlider.latest'));

  const dualBoardControls = dualTrackSupported ? (
    <div className="closure-character-graph__dual-controls" data-dual-board-controls="true">
      <SegmentedControl<DualTrackGraphViewMode>
        variant="unstyled"
        className="closure-character-graph__board-modes"
        optionClassName="closure-character-graph__board-mode-btn"
        activeOptionClassName="is-active"
        aria-label={t('boardModes.label')}
        value={boardMode}
        onChange={handleSelectDualBoardMode}
        options={DUAL_BOARD_MODES.map((m) => ({
          value: m,
          label: dualBoardModeLabel(m),
          buttonProps: { 'data-dual-board-mode': m },
        }))}
      />

      {boardMode === 'actual_with_undercurrent' && (
        <ToggleButton
          size="small"
          appearance="subtle"
          checked={compareProtagonist}
          className="closure-character-graph__compare-toggle"
          data-dual-compare-toggle="true"
          onClick={() => setCompareProtagonist((v) => !v)}
        >
          {t('boardModes.compareProtagonist')}
        </ToggleButton>
      )}

      {boardMode === 'observer_belief_diff' && (
        <Field
          className="closure-character-graph__field"
          size="small"
          label={t('boardModes.povField')}
        >
          <Select
            size="small"
            value={effectiveObserverId ?? ''}
            aria-label={t('boardModes.povField')}
            data-dual-observer-select="true"
            onChange={(_, data) => setObserverId(data.value)}
          >
            {observerChoices.map((ch) => (
              <option key={ch.id} value={ch.id}>
                {t('boardModes.povChoice', { name: ch.name })}
              </option>
            ))}
          </Select>
        </Field>
      )}

      {boardMode !== 'authored' && (
        <div className="closure-character-graph__timeline-bar" data-dual-timeline-bar="true">
          <span className="closure-character-graph__timeline-label">
            {t('timelineSlider.label')}
          </span>
          <Tooltip label={t('timelineSlider.prev')}>
            <Button
              type="button"
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="chevronLeft" />}
              aria-label={t('timelineSlider.prev')}
              disabled={timelineEpisodes.length === 0 || activeSliderIndex <= 0}
              onClick={() => setSliderIndex(Math.max(0, activeSliderIndex - 1))}
            />
          </Tooltip>
          <Tooltip
            label={
              timelineEpisodes.length === 0
                ? t('timelineSlider.emptyDisabled')
                : currentTimelineLabel
            }
          >
            <span className="closure-character-graph__slider-wrap">
              <Slider
                size="small"
                className="world-sim-slider"
                min={0}
                max={Math.max(1, timelineEpisodes.length - 1)}
                step={1}
                value={activeSliderIndex}
                disabled={timelineEpisodes.length === 0}
                aria-label={t('timelineSlider.label')}
                data-world-sim-timeline-slider="true"
                onChange={(_, data) => setSliderIndex(data.value)}
              />
            </span>
          </Tooltip>
          <Tooltip label={t('timelineSlider.next')}>
            <Button
              type="button"
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="chevronRight" />}
              aria-label={t('timelineSlider.next')}
              disabled={
                timelineEpisodes.length === 0 || activeSliderIndex >= timelineEpisodes.length - 1
              }
              onClick={() => {
                const nextIdx = Math.min(timelineEpisodes.length - 1, activeSliderIndex + 1);
                setSliderIndex(nextIdx >= timelineEpisodes.length - 1 ? null : nextIdx);
              }}
            />
          </Tooltip>
          <span
            className="closure-character-graph__timeline-readout"
            data-dual-timeline-readout="true"
          >
            {currentTimelineLabel}
          </span>
          {sliderIndex !== null && (
            <Button
              type="button"
              size="small"
              appearance="subtle"
              onClick={() => setSliderIndex(null)}
            >
              {t('timelineSlider.backToLatest')}
            </Button>
          )}
        </div>
      )}
    </div>
  ) : undefined;

  // Wave 9A：头部「待入局 (N)」Popover（收敛原常驻 8 卡勾选区）+ 只读底层诊断 Popover
  const unmappedCoreIds = useMemo(() => {
    if (!view) return [];
    return view.characters.unmappedCharacters
      .filter((c) => {
        const tier = actorMetaById.get(c.id)?.tier;
        return tier === 'S' || tier === 'A';
      })
      .map((c) => c.id)
      .slice(0, 8);
  }, [view, actorMetaById]);

  const characterChoiceLabels = useMemo(() => {
    if (!view) return new Map<string, string>();
    return buildCharacterChoiceLabelMap(
      [
        ...view.characters.characters.map((item) => ({
          id: item.card.id,
          name: item.card.name,
          subtitle: actorMetaById.get(item.card.id)?.subtitle,
        })),
        ...view.characters.unmappedCharacters.map((card) => ({
          id: card.id,
          name: card.name,
          subtitle: actorMetaById.get(card.id)?.subtitle,
        })),
      ],
      t,
    );
  }, [view, actorMetaById, t]);

  const submitAdmissionIds = useCallback(
    (ids: readonly string[]) => {
      if (!view || !writesReady || semanticUnresolved || ids.length === 0 || ids.length > 8) return;
      const ctx = view.bootstrap.context;
      const operationId = newId();
      void host.admit({
        operationId,
        context: ctx,
        expectedSemanticRevision: ctx.semanticRevision,
        authority: { kind: 'user', actionId: operationId },
        assetCardIds: ids,
      });
    },
    [view, writesReady, semanticUnresolved, host],
  );

  const dualHeaderExtraEnd =
    dualTrackSupported && view ? (
      <>
        {!demoReadOnly &&
          boardMode === 'authored' &&
          view.characters.unmappedCharacters.length > 0 && (
            <Popover
              open={admitPopoverOpen}
              onOpenChange={(_, data) => setAdmitPopoverOpen(data.open)}
              positioning="below-end"
            >
              <PopoverTrigger disableButtonEnhancement>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  className="closure-character-graph__pending-admit-btn"
                  data-pending-admit-trigger="true"
                >
                  {t('boardModes.pendingAdmit', {
                    count: view.characters.unmappedCharacters.length,
                  })}
                </Button>
              </PopoverTrigger>
              <PopoverSurface className="closure-character-graph__pending-admit-popover">
                <div className="closure-character-graph__pending-admit-body">
                  <div className="closure-character-graph__pending-admit-title">
                    {t('admitCharacters')}
                  </div>
                  <p className="closure-character-graph__hint">{t('admitExplanation')}</p>
                  {unmappedCoreIds.length > 0 && (
                    <Button
                      type="button"
                      size="small"
                      appearance="secondary"
                      disabled={!writesReady || semanticUnresolved}
                      data-admit-all-core="true"
                      onClick={() => submitAdmissionIds(unmappedCoreIds)}
                    >
                      {t('boardModes.admitAllCore')}
                    </Button>
                  )}
                  <div className="closure-character-graph__admissions">
                    {view.characters.unmappedCharacters.map((card) => (
                      <Checkbox
                        key={card.id}
                        label={characterChoiceLabels.get(card.id) ?? card.name}
                        checked={selectedAdmissions.includes(card.id)}
                        disabled={
                          !writesReady ||
                          semanticUnresolved ||
                          (!selectedAdmissions.includes(card.id) && selectedAdmissions.length >= 8)
                        }
                        onChange={(_, data) =>
                          setSelectedAdmissions((current) =>
                            data.checked
                              ? [...current, card.id]
                              : current.filter((id) => id !== card.id),
                          )
                        }
                      />
                    ))}
                  </div>
                  <Button
                    type="button"
                    size="small"
                    appearance="primary"
                    disabled={
                      !writesReady ||
                      semanticUnresolved ||
                      !selectedAdmissions.length ||
                      selectedAdmissions.length > 8
                    }
                    onClick={() => submitAdmissionIds(selectedAdmissions)}
                  >
                    {t('admitSelectedCharacters')}
                  </Button>
                </div>
              </PopoverSurface>
            </Popover>
          )}

        <Popover positioning="below-end">
          <PopoverTrigger disableButtonEnhancement>
            <Tooltip label={t('boardModes.diagnosticsBtn')}>
              <Button
                type="button"
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="info" />}
                aria-label={t('boardModes.diagnosticsBtn')}
              />
            </Tooltip>
          </PopoverTrigger>
          <PopoverSurface className="closure-character-graph__diag-popover">
            <div className="closure-character-graph__diag-title">
              {t('boardModes.diagnosticsTitle')}
            </div>
            <dl className="closure-character-graph__facts">
              <dt>{t('mode')}</dt>
              <dd>{dualBoardModeLabel(boardMode)}</dd>
              <dt>{t('timelineSlider.label')}</dt>
              <dd>{currentTimelineLabel}</dd>
              <dt>{t('viewState')}</dt>
              <dd>{dualSnapshot?.latestSimTickId ?? view.bootstrap.context.sourceRevision}</dd>
            </dl>
          </PopoverSurface>
        </Popover>
      </>
    ) : undefined;
  const modeControl = (
    <Field className="closure-character-graph__field" size="small" label={t('mode')}>
      <Select
        size="small"
        value={mode}
        onChange={(_, data) => {
          if (data.value === 'authored') void load('authored');
          else if (data.value === 'history' || data.value === 'belief')
            void readOptions(data.value);
        }}
      >
        {(['authored', 'history', 'belief'] as const).map((value) => (
          <option key={value} value={value}>
            {t(`modes.${value}`)}
          </option>
        ))}
      </Select>
    </Field>
  );
  const selectionReady = Boolean(
    selection &&
      phase.status !== 'loading' &&
      phase.status !== 'unavailable' &&
      selection.options.selectedHorizonId === selection.horizonId &&
      selection.options.horizons.some((item) => item.id === selection.horizonId) &&
      selection.options.times.some((item) => item.id === selection.timeId) &&
      selection.options.viewpoints.some((item) => item.id === selection.viewpointId),
  );
  const actualStoryTimeAvailable = selection?.options.actualStoryTime.status === 'available';
  const timeAxis = actualStoryTimeAvailable ? 'time' : 'recordOrder';
  const nativeControls =
    mode !== 'authored' ? (
      <>
        {modeControl}
        <Field className="closure-character-graph__field" size="small" label={t('horizon')}>
          <Select
            size="small"
            value={selection?.horizonId ?? ''}
            disabled={!selection || phase.status === 'loading' || phase.status === 'unavailable'}
            onChange={(_, data) => {
              void readOptions(mode, data.value || undefined);
            }}
          >
            <option value="">{t('chooseHorizon')}</option>
            {selection?.options.horizons.map((item) => (
              <option key={item.id} value={item.id}>
                {t(
                  item.boundary === 'before-episode'
                    ? 'selectionBeforeChapter'
                    : 'selectionThroughChapter',
                  { ordinal: item.ordinal, chapter: item.chapterId },
                )}
              </option>
            ))}
          </Select>
        </Field>
        <Field className="closure-character-graph__field" size="small" label={t(timeAxis)}>
          <Select
            size="small"
            value={selection?.timeId ?? ''}
            disabled={
              !selection?.horizonId || phase.status === 'loading' || phase.status === 'unavailable'
            }
            onChange={(_, data) => chooseMember('timeId', data.value)}
          >
            <option value="">
              {t(actualStoryTimeAvailable ? 'chooseStoryTime' : 'chooseRecordOrder')}
            </option>
            {selection?.options.times.map((item) => (
              <option key={item.id} value={item.id}>
                {item.kind === 'actual-ordinal'
                  ? t('tActualOrdinal', { point: item.point })
                  : t(actualStoryTimeAvailable ? 'legacyRecordOrderBound' : 'recordOrderBound', {
                      point: item.ceiling,
                    })}
              </option>
            ))}
          </Select>
        </Field>
        <Field className="closure-character-graph__field" size="small" label={t('viewpoint')}>
          <Select
            size="small"
            value={selection?.viewpointId ?? ''}
            disabled={
              !selection?.horizonId || phase.status === 'loading' || phase.status === 'unavailable'
            }
            onChange={(_, data) => chooseMember('viewpointId', data.value)}
          >
            <option value="">{t('chooseViewpoint')}</option>
            {selection?.options.viewpoints.map((item) => (
              <option key={item.id} value={item.id}>
                {item.kind === 'reader'
                  ? t('pov.reader')
                  : t('povCharacter', {
                      name:
                        view?.characters.characters.find(
                          (character) => character.card.id === item.cardId,
                        )?.card.name ?? item.cardId,
                    })}
              </option>
            ))}
          </Select>
        </Field>
        <Button
          size="small"
          appearance="primary"
          disabled={!selectionReady}
          onClick={() => {
            void applySelection();
          }}
        >
          {t('applyNativeSelection')}
        </Button>
        <Button
          size="small"
          disabled={phase.status === 'loading'}
          onClick={() => {
            void readOptions(mode);
          }}
        >
          {t('refreshSelectionOptions')}
        </Button>
        {view?.selection && view.bootstrap.context.mode === mode && !available && (
          <Button
            size="small"
            disabled={phase.status === 'loading'}
            onClick={() => {
              void load();
            }}
          >
            {t('restoreSelectedView')}
          </Button>
        )}
      </>
    ) : undefined;
  const unavailableAxes =
    selection?.options.unavailable.filter((item) => item.reason !== 'selection-horizon-required') ??
    [];
  const hasNativeNotes = Boolean(
    mode !== 'authored' &&
      (selection?.options.actualStoryTime.status === 'unavailable' || unavailableAxes.length > 0),
  );
  const nativeStatusNotes = hasNativeNotes ? (
    <>
      {selection?.options.actualStoryTime.status === 'unavailable' && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="closure-character-graph__status"
          role="status"
        >
          {t('actualStoryTimeUnavailable')}
        </InlineNotice>
      )}
      {unavailableAxes.map((item) => (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="closure-character-graph__status"
          role="status"
          key={item.axis}
        >
          {t('selectionAxisUnavailable', {
            axis: t(item.axis === 'time' ? timeAxis : item.axis),
            reason: item.reason,
          })}
        </InlineNotice>
      ))}
    </>
  ) : null;
  const unavailableReason = phase.status === 'unavailable' ? errorText(phase.reason, t) : '';
  const admissionNotice = admission ? (
    <div className="closure-character-graph__admission-status">
      <InlineNotice
        intent="neutral"
        compact
        animated={false}
        className="closure-character-graph__status"
        role="status"
      >
        {t(
          admission.status === 'pending'
            ? 'saving'
            : admission.status === 'unknown'
              ? 'unknownResult'
              : admission.status === 'not-found'
                ? 'notApplied'
                : admission.status,
        )}
      </InlineNotice>
      {admission.status === 'unknown' && (
        <Button
          size="small"
          disabled={!available}
          onClick={() => {
            void host.reconcileAdmission();
          }}
        >
          {t('reconcile')}
        </Button>
      )}
      {admission.status === 'not-found' && (
        <Button
          size="small"
          disabled={!available}
          onClick={() => {
            void host.retryAdmission();
          }}
        >
          {t('retrySameOperation')}
        </Button>
      )}
    </div>
  ) : null;
  const hasWorkspaceNotices = Boolean(
    available &&
      view &&
      (nativeStatusNotes ||
        view.layoutError ||
        view.recoveryError ||
        !exportPort ||
        admissionNotice ||
        (!dualTrackSupported &&
          !demoReadOnly &&
          mode === 'authored' &&
          view.characters.unmappedCharacters.length > 0)),
  );
  const workspaceNotices =
    hasWorkspaceNotices && available && view ? (
      <div className="closure-character-graph__host-notices">
        {nativeStatusNotes}
        {view.layoutError && <AlertBanner intent="warning">{t('layoutReadFailed')}</AlertBanner>}
        {view.recoveryError && (
          <AlertBanner intent="warning">{t('recoveryUnavailable')}</AlertBanner>
        )}
        {!exportPort && <p className="closure-character-graph__status">{t('exportUnavailable')}</p>}
        {admissionNotice}
        {!dualTrackSupported &&
          !demoReadOnly &&
          mode === 'authored' &&
          view.characters.unmappedCharacters.length > 0 && (
            <PanelSection title={t('admitCharacters')} defaultOpen>
              <p className="closure-character-graph__hint">{t('admitExplanation')}</p>
              <div className="closure-character-graph__admissions">
                {view.characters.unmappedCharacters.map((card) => (
                  <Checkbox
                    key={card.id}
                    label={characterChoiceLabels.get(card.id) ?? card.name}
                    checked={selectedAdmissions.includes(card.id)}
                    disabled={
                      !writesReady ||
                      semanticUnresolved ||
                      (!selectedAdmissions.includes(card.id) && selectedAdmissions.length >= 8)
                    }
                    onChange={(_, data) =>
                      setSelectedAdmissions((current) =>
                        data.checked
                          ? [...current, card.id]
                          : current.filter((id) => id !== card.id),
                      )
                    }
                  />
                ))}
              </div>
              <Button
                size="small"
                disabled={
                  !writesReady ||
                  semanticUnresolved ||
                  !selectedAdmissions.length ||
                  selectedAdmissions.length > 8
                }
                onClick={() => submitAdmissionIds(selectedAdmissions)}
              >
                {t('admitSelectedCharacters')}
              </Button>
            </PanelSection>
          )}
      </div>
    ) : undefined;
  return (
    <div className="closure-character-graph-host" data-tour-target="tour-character-graph">
      {!available && (
        <PanelShell className="closure-character-graph" surface="chrome">
          <PanelHeader
            title={t('title')}
            titleAs="h1"
            actions={[
              {
                key: 'refresh',
                label: t('refresh'),
                icon: <FluentIcon name="refresh" />,
                disabled: phase.status === 'loading',
                onClick: () => {
                  void load();
                },
              },
            ]}
          />
          <PanelToolbar className="closure-character-graph__toolbar">
            {dualBoardControls ?? nativeControls ?? modeControl}
          </PanelToolbar>
          <PanelBody stateKey={phase.status}>
            {nativeStatusNotes}
            {admissionNotice}
            {phase.status === 'loading' ? (
              <PanelLoading label={t('loading')} />
            ) : phase.status === 'choosing' ? (
              <InlineNotice
                intent="neutral"
                compact
                animated={false}
                className="closure-character-graph__status"
                role="status"
              >
                {t(
                  actualStoryTimeAvailable
                    ? 'nativeActualSelectionRequired'
                    : 'nativeSelectionRequired',
                )}
              </InlineNotice>
            ) : (
              <PanelError
                title={t('title')}
                message={<span>{unavailableReason}</span>}
                onRetry={mode === 'authored' ? () => void load() : undefined}
                retryLabel={t('retry')}
              />
            )}
          </PanelBody>
        </PanelShell>
      )}
      {view && options && (
        <CharacterGraphPanel
          suspended={!available}
          demoReadOnly={demoReadOnly}
          mediaProjectPath={host.projectPath}
          context={view.bootstrap.context}
          options={options}
          contextControls={dualBoardControls ?? nativeControls}
          headerExtraEnd={dualHeaderExtraEnd}
          workspaceNotices={workspaceNotices}
          dualTrackActive={dualActive}
          dualTrackSnapshot={dualSnapshot}
          dualTrackLoading={dualLoading}
          dualTrackError={dualError}
          showObserverComparison={compareProtagonist}
          actorClocks={worldSimDashboard?.activeActorClocks}
          actorMetaById={actorMetaById}
          assetCards={coercedAssetCards}
          asOfEpisodeId={dualSnapshot?.asOfEpisodeId ?? undefined}
          orderedEpisodeIds={orderedEpisodeIds}
          povCharacterId={dualActive ? observerId || dualSnapshot?.observerId || null : undefined}
          resolveEpisodeLabel={resolveEpisodeLabel}
          onOverrideActorClock={handleOverrideActorClock}
          onOpenActorCardDirect={handleOpenActorCardDirect}
          characterChoices={view.characters}
          initialFocusNodeId={resolvedFocusNodeId}
          focusNodeId={resolvedFocusNodeId}
          focusCardId={focusState.cardId}
          onFocusChange={handleFocusChange}
          producer={view.producer}
          commands={writesReady && !demoReadOnly ? view.commands : undefined}
          navigation={host.navigation}
          exportPort={exportPort}
          layout={view.layout}
          themeKey={themeKey}
          t={t}
          newOperationId={newId}
          onContextChange={changeContext}
          onRefreshContext={async () => {
            if (dualActive) {
              setDualReload((n) => n + 1);
            } else {
              await load();
            }
          }}
          onRefreshLayout={() =>
            host.read(loadAbort.current!.signal, (requestId) =>
              host.api.readCharacterGraphLayout({ projectId: host.projectId, requestId }),
            )
          }
        />
      )}
    </div>
  );
}

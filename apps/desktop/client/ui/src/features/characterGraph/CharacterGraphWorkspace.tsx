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
import { registerProjectReset } from '../../shared/store/resetRegistry';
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
import {
  isAuthorPlanEpisodeUnavailableError,
  sanitizeCharacterGraphError,
} from './characterGraphErrors';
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
const readTheme = () =>
  `${document.documentElement.dataset.theme}:${document.documentElement.dataset.palette}`;
function subscribeTheme(listener: () => void) {
  const obs = new MutationObserver(listener);
  obs.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-palette'],
  });
  return () => obs.disconnect();
}
interface WarmGraphEntry {
  api: CharacterGraphHost['api'];
  bootstrap: Available;
  characters: CharacterGraphCharacterChoices;
  layout?: GraphLayout;
}
const warmGraphCache = new Map<string, WarmGraphEntry>();
registerProjectReset(() => warmGraphCache.clear());
const warmGraphKey = (h: CharacterGraphHost, rev: number) =>
  `${h.projectId}::${normalizeProjectPathForCompare(h.projectPath)}::${rev}`;
function setWarmGraphEntry(key: string, entry: WarmGraphEntry) {
  warmGraphCache.delete(key);
  warmGraphCache.set(key, entry);
  if (warmGraphCache.size > 5) {
    const oldest = warmGraphCache.keys().next().value;
    if (oldest !== undefined) warmGraphCache.delete(oldest);
  }
}

export function CharacterGraphWorkspace({ isActive = true }: { isActive?: boolean } = {}) {
  const project = useAppStore((state) => state.currentProject);
  const worktreeRevision = useAppStore((state) => state.projectWorktreeRevision);
  const target = useAppStore((state) => state.characterGraphTarget);
  const locale = useAppStore((state) => state.resolvedLocale);
  const { t: translate } = useI18n(locale);
  const t: GraphTranslator = useCallback(
    (key, values) => translate(`characterGraph.${key}`, values),
    [translate],
  );
  const [api, setApi] = useState(bindCharacterGraphApi);
  if (!project?.projectId || !api)
    return (
      <PanelShell data-tour-target="tour-character-graph">
        <PanelHeader title={t('title')} titleAs="h1" />
        {!project?.projectId ? (
          <PanelEmpty title={t('registeredWorkRequired')} decorated={false} />
        ) : (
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
        )}
      </PanelShell>
    );
  return (
    <GraphWorkScope
      key={`${project.projectId}:${normalizeProjectPathForCompare(project.path)}:${worktreeRevision}`}
      host={characterGraphHost(project.projectId, project.path, api)}
      worktreeRevision={worktreeRevision}
      isActive={isActive}
      target={target}
      t={t}
      demoReadOnly={isSandboxShowcaseMeta(project)}
      openOutlineLabel={translate('structure.emptyOpenOutline')}
    />
  );
}

function qualifiedLabels(
  bootstrap: Available,
  characters: CharacterGraphCharacterChoices,
  t: GraphTranslator,
  selection?: ReadSelection,
): GraphContextOptions {
  const byId = new Map(characters.characters.map((i) => [i.card.id, i.card.name]));
  const horizon = (v: ReadContextH) =>
    v.kind === 'chapter-bounded'
      ? t(v.includeTargetPreEdit ? 'hChapterPreEdit' : 'hChapter', { ordinal: v.targetOrdinal })
      : v.kind === 'whole-book-author-plan'
        ? t('hAuthorPlan')
        : t('nativeUnavailableReason', { reason: v.reason });
  const time = (v: ReadContextT) =>
    v.kind === 'ordinal-bound'
      ? t(selection ? 'recordOrderBound' : 'tOrdinal', { point: v.ceiling })
      : v.kind === 'actual-ordinal-bound'
        ? t('tActualOrdinal', { point: v.point })
        : v.reason === 'author-story-time-unspecified'
          ? t('tAuthorStoryTimeUnspecified')
          : t('tUnknown', { reason: v.reason });
  const pov = (v: ReadContextPov) =>
    v.kind === 'character'
      ? t('povCharacter', { name: (v.cardId ? byId.get(v.cardId) : undefined) ?? v.subjectId })
      : v.kind === 'unavailable'
        ? t('nativeUnavailableReason', { reason: v.reason })
        : t(`pov.${v.kind}`);
  return {
    horizons: bootstrap.options.horizons.map((i) => ({ value: i.ref, label: horizon(i.value) })),
    times: bootstrap.options.times.map((i) => ({ value: i.ref, label: time(i.value) })),
    viewpoints: bootstrap.options.viewpoints.map((i) => ({ value: i.ref, label: pov(i.value) })),
  };
}

function GraphWorkScope({
  host,
  worktreeRevision,
  isActive,
  target,
  t,
  demoReadOnly = false,
  openOutlineLabel,
}: {
  host: CharacterGraphHost;
  worktreeRevision: number;
  isActive: boolean;
  target: CharacterGraphTarget | null;
  t: GraphTranslator;
  demoReadOnly?: boolean;
  openOutlineLabel: string;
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
  const targetMatches = Boolean(target && sameProjectPath(target.projectPath, host.projectPath));
  const cacheKey = warmGraphKey(host, worktreeRevision);
  const cached = targetMatches ? undefined : warmGraphCache.get(cacheKey);
  const initialWarm =
    cached &&
    cached.api === host.api &&
    cached.bootstrap.context.projectId === host.projectId &&
    cached.bootstrap.context.mode === 'authored'
      ? cached
      : undefined;
  const [phase, setPhase] = useState<Phase>(() => ({ status: initialWarm ? 'ready' : 'loading' }));
  const [view, setView] = useState<View | undefined>(() => {
    if (!initialWarm) return undefined;
    const queryAbort = new AbortController();
    return {
      bootstrap: initialWarm.bootstrap,
      characters: initialWarm.characters,
      layout: initialWarm.layout,
      queryAbort,
      producer: host.producer(queryAbort.signal),
    };
  });
  const [selection, setSelection] = useState<ReadSelection>();
  const selectionRef = useRef<ReadSelection | undefined>(undefined);
  const updateSelection = useCallback((next: ReadSelection | undefined) => {
    selectionRef.current = next;
    setSelection(next);
  }, []);
  const viewRef = useRef<View | undefined>(view);
  const loadAbort = useRef<AbortController | undefined>(undefined);
  const generation = useRef(0);
  const [focusState, setFocusState] = useState<{ cardId: string; nodeId?: string }>(() => ({
    cardId: targetMatches && target ? target.assetCardId : '',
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

  const beginRead = useCallback((nextMode: Mode, silent = false) => {
    loadAbort.current?.abort();
    if (!silent) viewRef.current?.queryAbort.abort();
    const abort = new AbortController();
    loadAbort.current = abort;
    const token = ++generation.current;
    modeRef.current = nextMode;
    setMode(nextMode);
    if (!silent) setPhase({ status: 'loading' });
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
      if (bootstrap.context.mode === 'authored' && !selected)
        setWarmGraphEntry(cacheKey, { api: host.api, bootstrap, characters, layout: layout.value });
    },
    [host, cacheKey],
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
  const episodeCount = Array.isArray(episodeOutlines) ? episodeOutlines.length : 0;
  const chapterCount = Array.isArray(novelChapters) ? novelChapters.length : 0;
  const sourceReadyKey = `${episodeCount}:${episodeCount > 0 ? String((episodeOutlines as Array<Record<string, unknown>>)[0]?.id ?? '') : ''}:${episodeCount > 0 ? String((episodeOutlines as Array<Record<string, unknown>>)[episodeCount - 1]?.id ?? '') : ''}:${chapterCount}`;
  const sourceReadyKeyRef = useRef(sourceReadyKey);
  sourceReadyKeyRef.current = sourceReadyKey;
  const lastAuthoredAttemptKeyRef = useRef<string | null>(null);
  const load = useCallback(
    async (nextMode = modeRef.current, opts?: { silent?: boolean }) => {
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
      if (nextMode === 'authored') lastAuthoredAttemptKeyRef.current = sourceReadyKeyRef.current;
      const silent = Boolean(opts?.silent && nextMode === 'authored' && retained);
      const { abort, token } = beginRead(nextMode, silent);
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
          warmGraphCache.delete(cacheKey);
          if (generation.current === token)
            setPhase({ status: 'unavailable', reason: bootstrap.reason });
          return;
        }
        await hydrate(bootstrap, selected, abort, token);
      } catch (error) {
        if (!abort.signal.aborted && generation.current === token) {
          warmGraphCache.delete(cacheKey);
          setPhase({ status: 'unavailable', reason: error });
        }
      }
    },
    [host, cacheKey, beginRead, hydrate, readOptions, updateSelection],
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
  const hasInitialWarmRef = useRef(Boolean(initialWarm));
  useEffect(() => {
    const silent = hasInitialWarmRef.current;
    hasInitialWarmRef.current = false;
    void load(modeRef.current, silent ? { silent: true } : undefined);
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
  const pendingActiveReloadRef = useRef(false);
  const wasActiveRef = useRef(isActive);
  useEffect(() => {
    const reactivated = isActive && !wasActiveRef.current;
    wasActiveRef.current = isActive;
    if (!isActive) return;
    if (pendingActiveReloadRef.current) {
      pendingActiveReloadRef.current = false;
      void load();
      return;
    }
    if (phase.status !== 'unavailable' || modeRef.current !== 'authored') return;
    const hasNewSource =
      (episodeCount > 0 || chapterCount > 0) &&
      lastAuthoredAttemptKeyRef.current !== sourceReadyKey;
    if (reactivated || hasNewSource) void load('authored');
  }, [isActive, phase.status, episodeCount, chapterCount, sourceReadyKey, load]);
  useEffect(() => {
    if (
      admission?.status !== 'applied' ||
      appliedAdmission.current === admission.request.operationId
    )
      return;
    appliedAdmission.current = admission.request.operationId;
    host.forgetAppliedAdmission();
    warmGraphCache.delete(cacheKey);
    setSelectedAdmissions([]);
    setAdmitPopoverOpen(false);
    if (isActive) void load();
    else pendingActiveReloadRef.current = true;
  }, [admission, host, cacheKey, isActive, load]);

  const worldSimDashboardLoadedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isActive || !dualTrackSupported || !hasWorldSimV2Bridge()) return;
    if (boardMode === 'authored' && phase.status !== 'ready') return;
    if (worldSimDashboardLoadedForRef.current === host.projectPath) return;
    worldSimDashboardLoadedForRef.current = host.projectPath;
    void loadWorldSimDashboard();
  }, [
    isActive,
    dualTrackSupported,
    boardMode,
    phase.status,
    host.projectPath,
    loadWorldSimDashboard,
  ]);
  const activeDataRef = useRef({ assetCards, episodeOutlines, novelChapters });
  if (isActive) activeDataRef.current = { assetCards, episodeOutlines, novelChapters };
  const coercedAssetCards = useMemo(
    () => coerceAssetCards(activeDataRef.current.assetCards),
    [activeDataRef.current.assetCards],
  );
  const actorMetaById = useMemo(() => {
    const map = new Map<string, GraphActorCardMeta>();
    const s = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const asObj = (v: unknown) =>
      v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
    for (const row of coercedAssetCards) {
      if (row.type !== 'character') continue;
      const r = row.raw;
      const ct = r.characterTier;
      const cTier = ct === 'S' || ct === 'A' || ct === 'B' || ct === 'C' ? ct : undefined;
      const tier = resolveEffectiveCharacterTier({
        type: 'character',
        characterTier: cTier,
        basics: asObj(r.basics),
        tier: r.tier === 'core' || r.tier === 'micro' ? r.tier : undefined,
      } as Parameters<typeof resolveEffectiveCharacterTier>[0]);
      const locked = isAssetCardLocked({
        locked: r.locked === true,
        lockScope:
          r.lockScope === 'full_card' || r.lockScope === 'core_identity' ? r.lockScope : undefined,
        status: s(r.status) ?? 'draft',
      } as Parameters<typeof isAssetCardLocked>[0]);
      const subtitle = buildCharacterGraphSubtitle(r);
      const npc = asObj(r.npcAutonomy);
      const blueprint = npc
        ? {
            independentAgenda: s(npc.independentAgenda),
            localSuperiority: s(npc.localSuperiority),
            resourceCeiling: s(npc.resourceCeiling),
            flipPrerequisites: s(npc.flipPrerequisites),
          }
        : undefined;
      map.set(row.id, {
        tier,
        locked,
        ...(subtitle ? { subtitle } : {}),
        ...(blueprint ? { blueprint } : {}),
      });
    }
    return map;
  }, [coercedAssetCards]);
  const autoFocusSeeded = useRef(false);
  useEffect(() => {
    if (autoFocusSeeded.current) return;
    if (focusState.cardId || focusState.nodeId) {
      autoFocusSeeded.current = true;
      return;
    }
    const list = view?.characters.characters;
    if (!list?.length) return;
    const hit =
      (demoReadOnly ? list.find((i) => i.card.id === 'char-rice-shower') : undefined) ??
      list.find((i) => actorMetaById.get(i.card.id)?.tier === 'S') ??
      list.find((i) => actorMetaById.get(i.card.id)?.tier === 'A') ??
      list[0];
    autoFocusSeeded.current = true;
    setFocusState({ cardId: hit.card.id, nodeId: hit.nodeId });
  }, [demoReadOnly, view, actorMetaById, focusState.cardId, focusState.nodeId]);
  const { episodeLabelById, projectEpisodes, orderedEpisodeIds } = useMemo(() => {
    const eps = activeDataRef.current.episodeOutlines;
    const map = new Map<string, string>();
    const list: Array<{ id: string; label: string }> = [];
    const outlineIds: string[] = [];
    const seen = new Set<string>();
    const fmt = (ord: string | number, rawTitle: unknown) => {
      const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
      const base = t('timelineSlider.chapterAt', { ordinal: ord });
      return title ? `${base} · ${title}` : base;
    };
    const push = (id: string, label: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      map.set(id, label);
      list.push({ id, label });
    };
    if (Array.isArray(eps)) {
      eps.forEach((ep, idx) => {
        if (!ep || typeof ep !== 'object') return;
        const r = ep as Record<string, unknown>;
        if (typeof r.id === 'string' && r.id) outlineIds.push(r.id);
        const ord =
          typeof r.index === 'number' && Number.isFinite(r.index)
            ? r.index
            : typeof r.sort_order === 'number' && Number.isFinite(r.sort_order)
              ? r.sort_order
              : idx;
        push(
          typeof r.id === 'string' ? r.id : typeof r.episodeId === 'string' ? r.episodeId : '',
          fmt(ord + 1, r.title),
        );
      });
    }
    for (const ch of activeDataRef.current.novelChapters) {
      if (!ch?.id) continue;
      const ord =
        (ch.displayNumber != null ? String(ch.displayNumber).trim() : '') ||
        String(ch.sortOrder + 1);
      push(ch.id, fmt(ord, ch.title));
    }
    return {
      episodeLabelById: map,
      projectEpisodes: list,
      orderedEpisodeIds: Array.isArray(eps) ? outlineIds : undefined,
    };
  }, [activeDataRef.current.episodeOutlines, activeDataRef.current.novelChapters, t]);
  const timelineEpisodes = useMemo(() => {
    const snapIds = dualSnapshot?.availableEpisodeIds ?? [];
    if (snapIds.length === 0) return projectEpisodes;
    return snapIds.map((id, idx) => ({
      id,
      label: episodeLabelById.get(id) ?? t('timelineSlider.chapterAt', { ordinal: idx + 1 }),
    }));
  }, [dualSnapshot?.availableEpisodeIds, episodeLabelById, projectEpisodes, t]);
  const resolveEpisodeLabel = useCallback(
    (id?: string) => (id ? (episodeLabelById.get(id) ?? null) : null),
    [episodeLabelById],
  );
  const observerChoices = useMemo(() => {
    const rank = (tier?: string) => (tier === 'S' ? 0 : tier === 'A' ? 1 : tier === 'B' ? 2 : 3);
    const items = new Map<string, { id: string; name: string; tier?: 'S' | 'A' | 'B' | 'C' }>();
    const add = (id: string, name: string, tier?: 'S' | 'A' | 'B' | 'C') => {
      if (!items.has(id)) items.set(id, { id, name, tier: tier ?? actorMetaById.get(id)?.tier });
    };
    for (const ch of view?.characters.characters ?? []) add(ch.card.id, ch.card.name);
    for (const n of dualSnapshot?.nodes ?? []) add(n.actorId, n.name, n.tier);
    return [...items.values()].sort(
      (a, b) => rank(a.tier) - rank(b.tier) || a.name.localeCompare(b.name),
    );
  }, [view?.characters.characters, dualSnapshot?.nodes, actorMetaById]);
  const defaultProtagonistId = observerChoices[0]?.id ?? '';
  const wantObserver =
    boardMode === 'observer_belief_diff' ||
    (boardMode === 'actual_with_undercurrent' && compareProtagonist);
  const effectiveObserverId = wantObserver ? observerId || defaultProtagonistId : undefined;
  const activeSliderIndex =
    timelineEpisodes.length === 0
      ? 0
      : sliderIndex === null
        ? timelineEpisodes.length - 1
        : Math.max(0, Math.min(timelineEpisodes.length - 1, sliderIndex));
  const selectedEpisodeId =
    sliderIndex !== null ? timelineEpisodes[activeSliderIndex]?.id : undefined;

  const tRef = useRef(t);
  tRef.current = t;
  // Wave 9A：双局快照防抖拉取（150ms）+ 过期响应丢弃（零 phase: 'choosing' 白屏！）
  useEffect(() => {
    if (!isActive || !dualTrackSupported || boardMode === 'authored') return;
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
          } else
            setDualError(
              res.error ? errorText(res.error, tRef.current) : tRef.current('loadFailed'),
            );
        });
      },
      sliderIndex !== null ? SLIDER_DEBOUNCE_MS : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    isActive,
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
    (clockId: string, action: WorldSimV2OverrideAction) =>
      void overrideUndercurrentItem({ itemKind: 'actor_agenda', itemId: clockId, action }),
    [overrideUndercurrentItem],
  );
  const handleSelectDualBoardMode = useCallback(
    (nextMode: DualTrackGraphViewMode) => {
      setBoardMode(nextMode);
      if (nextMode === 'observer_belief_diff' && !observerId && defaultProtagonistId)
        setObserverId(defaultProtagonistId);
      if (nextMode === 'authored' && modeRef.current !== 'authored') void load('authored');
    },
    [observerId, defaultProtagonistId, load],
  );
  const dualActive = dualTrackSupported && boardMode !== 'authored';
  const hasAuthoredView = Boolean(view);
  const dualOnlyFallbackView = useMemo<View | undefined>(() => {
    if (!dualActive || hasAuthoredView) return undefined;
    const ref = 'dual-track';
    const ctx: GraphContext = {
      projectId: host.projectId,
      mode: 'authored',
      horizonRef: ref,
      storyTimeRef: ref,
      povRef: ref,
      sourceRevision: ref,
      projectionRevision: ref,
      semanticRevision: 0,
    };
    return {
      bootstrap: {
        status: 'available',
        projectId: host.projectId,
        context: ctx,
        options: { horizons: [], times: [], viewpoints: [] },
      },
      characters: { projectId: host.projectId, characters: [], unmappedCharacters: [] },
      queryAbort: new AbortController(),
      producer: { query: () => Promise.reject(new Error('dual-track-only-view')) },
    };
  }, [dualActive, hasAuthoredView, host.projectId]);
  const panelView = view ?? dualOnlyFallbackView;
  const available =
    (phase.status === 'ready' && hasAuthoredView) || (dualActive && Boolean(panelView));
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
  const writesReady = Boolean(
    phase.status === 'ready' && view?.commands && view?.layout && !admissionUnresolved,
  );
  const options = useMemo(
    () =>
      panelView
        ? qualifiedLabels(panelView.bootstrap, panelView.characters, t, panelView.selection)
        : undefined,
    [panelView, t],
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
  const DUAL_MODE_KEYS: Record<DualTrackGraphViewMode, string> = {
    authored: 'boardModes.authored',
    actual_with_undercurrent: 'boardModes.objective',
    observer_belief_diff: 'boardModes.pov',
  };
  const currentTimelineLabel =
    timelineEpisodes.length === 0 || sliderIndex === null
      ? t('timelineSlider.latest')
      : (timelineEpisodes[activeSliderIndex]?.label ?? t('timelineSlider.latest'));
  const dualBoardModeControl = dualTrackSupported && (
    <SegmentedControl<DualTrackGraphViewMode>
      variant="compact"
      className="closure-character-graph__board-modes"
      aria-label={t('boardModes.label')}
      value={boardMode}
      onChange={handleSelectDualBoardMode}
      options={DUAL_BOARD_MODES.map((m) => ({
        value: m,
        label: t(DUAL_MODE_KEYS[m]),
        buttonProps: { 'data-dual-board-mode': m },
      }))}
    />
  );
  const dualBoardExtras =
    dualTrackSupported && boardMode === 'actual_with_undercurrent' ? (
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
    ) : dualTrackSupported && boardMode === 'observer_belief_diff' ? (
      <Select
        size="small"
        className="char-graph-observer-select"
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
    ) : undefined;

  const dualBoardControls = dualTrackSupported ? (
    <div className="closure-character-graph__dual-controls" data-dual-board-controls="true">
      {dualBoardModeControl}
      {dualBoardExtras}
    </div>
  ) : undefined;

  const stepTimelineBtn = (
    labelKey: string,
    icon: 'chevronLeft' | 'chevronRight',
    disabled: boolean,
    onClick: () => void,
  ) => (
    <Tooltip label={t(labelKey)}>
      <Button
        type="button"
        size="small"
        appearance="subtle"
        icon={<FluentIcon name={icon} />}
        aria-label={t(labelKey)}
        disabled={disabled}
        onClick={onClick}
      />
    </Tooltip>
  );
  const dualTimelineBar =
    dualTrackSupported && boardMode !== 'authored' ? (
      <div className="closure-character-graph__timeline-bar" data-dual-timeline-bar="true">
        <span className="closure-character-graph__timeline-label">{t('timelineSlider.label')}</span>
        {stepTimelineBtn(
          'timelineSlider.prev',
          'chevronLeft',
          timelineEpisodes.length === 0 || activeSliderIndex <= 0,
          () => setSliderIndex(Math.max(0, activeSliderIndex - 1)),
        )}
        <Tooltip
          label={
            timelineEpisodes.length === 0 ? t('timelineSlider.emptyDisabled') : currentTimelineLabel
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
        {stepTimelineBtn(
          'timelineSlider.next',
          'chevronRight',
          timelineEpisodes.length === 0 || activeSliderIndex >= timelineEpisodes.length - 1,
          () => {
            const nextIdx = Math.min(timelineEpisodes.length - 1, activeSliderIndex + 1);
            setSliderIndex(nextIdx >= timelineEpisodes.length - 1 ? null : nextIdx);
          },
        )}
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
    ) : undefined;

  const unmappedCoreIds = useMemo(
    () =>
      (view?.characters.unmappedCharacters ?? [])
        .filter((c) => {
          const tier = actorMetaById.get(c.id)?.tier;
          return tier === 'S' || tier === 'A';
        })
        .map((c) => c.id)
        .slice(0, 8),
    [view, actorMetaById],
  );
  const characterChoiceLabels = useMemo(() => {
    if (!view) return new Map<string, string>();
    const raw = [
      ...view.characters.characters.map(({ card }) => card),
      ...view.characters.unmappedCharacters,
    ];
    return buildCharacterChoiceLabelMap(
      raw.map(({ id, name }) => ({ id, name, subtitle: actorMetaById.get(id)?.subtitle })),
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

  const admitBlocked = !writesReady || semanticUnresolved;
  const renderAdmissionChecklist = (appearance?: 'primary') =>
    view && (
      <>
        <div className="closure-character-graph__admissions">
          {view.characters.unmappedCharacters.map((card) => {
            const checked = selectedAdmissions.includes(card.id);
            return (
              <Checkbox
                key={card.id}
                label={characterChoiceLabels.get(card.id) ?? card.name}
                checked={checked}
                disabled={admitBlocked || (!checked && selectedAdmissions.length >= 8)}
                onChange={(_, d) =>
                  setSelectedAdmissions((cur) =>
                    d.checked ? [...cur, card.id] : cur.filter((id) => id !== card.id),
                  )
                }
              />
            );
          })}
        </div>
        <Button
          type="button"
          size="small"
          appearance={appearance}
          disabled={admitBlocked || !selectedAdmissions.length || selectedAdmissions.length > 8}
          onClick={() => submitAdmissionIds(selectedAdmissions)}
        >
          {t('admitSelectedCharacters')}
        </Button>
      </>
    );

  const dualHeaderExtraEnd =
    dualTrackSupported &&
    view &&
    !demoReadOnly &&
    boardMode === 'authored' &&
    view.characters.unmappedCharacters.length > 0 ? (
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
            {t('boardModes.pendingAdmit', { count: view.characters.unmappedCharacters.length })}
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
            {renderAdmissionChecklist('primary')}
          </div>
        </PopoverSurface>
      </Popover>
    ) : undefined;
  const axisField = (
    label: string,
    value: string,
    disabled: boolean,
    placeholder: string,
    items: Array<{ value: string; label: string }>,
    onChange: (val: string) => void,
  ) => (
    <Field className="closure-character-graph__field" size="small" label={label}>
      <Select
        size="small"
        value={value}
        disabled={disabled}
        onChange={(_, data) => onChange(data.value)}
      >
        {placeholder && <option value="">{placeholder}</option>}
        {items.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </Select>
    </Field>
  );
  const modeControl = axisField(
    t('mode'),
    mode,
    false,
    '',
    (['authored', 'history', 'belief'] as const).map((v) => ({ value: v, label: t(`modes.${v}`) })),
    (val) => {
      if (val === 'authored') void load('authored');
      else if (val === 'history' || val === 'belief') void readOptions(val);
    },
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
  const axisBlocked =
    !selection?.horizonId || phase.status === 'loading' || phase.status === 'unavailable';
  const nativeControls =
    mode !== 'authored' ? (
      <>
        {modeControl}
        {axisField(
          t('horizon'),
          selection?.horizonId ?? '',
          !selection || phase.status === 'loading' || phase.status === 'unavailable',
          t('chooseHorizon'),
          (selection?.options.horizons ?? []).map((item) => ({
            value: item.id,
            label: t(
              item.boundary === 'before-episode'
                ? 'selectionBeforeChapter'
                : 'selectionThroughChapter',
              { ordinal: item.ordinal, chapter: item.chapterId },
            ),
          })),
          (val) => void readOptions(mode, val || undefined),
        )}
        {axisField(
          t(timeAxis),
          selection?.timeId ?? '',
          axisBlocked,
          t(actualStoryTimeAvailable ? 'chooseStoryTime' : 'chooseRecordOrder'),
          (selection?.options.times ?? []).map((item) => ({
            value: item.id,
            label:
              item.kind === 'actual-ordinal'
                ? t('tActualOrdinal', { point: item.point })
                : t(actualStoryTimeAvailable ? 'legacyRecordOrderBound' : 'recordOrderBound', {
                    point: item.ceiling,
                  }),
          })),
          (val) => chooseMember('timeId', val),
        )}
        {axisField(
          t('viewpoint'),
          selection?.viewpointId ?? '',
          axisBlocked,
          t('chooseViewpoint'),
          (selection?.options.viewpoints ?? []).map((item) => ({
            value: item.id,
            label:
              item.kind === 'reader'
                ? t('pov.reader')
                : t('povCharacter', {
                    name:
                      view?.characters.characters.find((c) => c.card.id === item.cardId)?.card
                        .name ?? item.cardId,
                  }),
          })),
          (val) => chooseMember('viewpointId', val),
        )}
        <Button
          size="small"
          appearance="primary"
          disabled={!selectionReady}
          onClick={() => void applySelection()}
        >
          {t('applyNativeSelection')}
        </Button>
        <Button
          size="small"
          disabled={phase.status === 'loading'}
          onClick={() => void readOptions(mode)}
        >
          {t('refreshSelectionOptions')}
        </Button>
        {view?.selection && view.bootstrap.context.mode === mode && !available && (
          <Button size="small" disabled={phase.status === 'loading'} onClick={() => void load()}>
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
  const statusNotice = (text: string, key?: string) => (
    <InlineNotice
      key={key}
      intent="neutral"
      compact
      animated={false}
      className="closure-character-graph__status"
      role="status"
    >
      {text}
    </InlineNotice>
  );
  const nativeStatusNotes = hasNativeNotes ? (
    <>
      {selection?.options.actualStoryTime.status === 'unavailable' &&
        statusNotice(t('actualStoryTimeUnavailable'))}
      {unavailableAxes.map((item) =>
        statusNotice(
          t('selectionAxisUnavailable', {
            axis: t(item.axis === 'time' ? timeAxis : item.axis),
            reason: item.reason,
          }),
          item.axis,
        ),
      )}
    </>
  ) : null;
  const isEpisodeUnavailable =
    mode === 'authored' &&
    phase.status === 'unavailable' &&
    isAuthorPlanEpisodeUnavailableError(phase.reason);
  const unavailableReason = phase.status === 'unavailable' ? errorText(phase.reason, t) : '';
  const admissionStatusKeys: Record<string, string> = {
    pending: 'saving',
    unknown: 'unknownResult',
    'not-found': 'notApplied',
  };
  const admissionStatusKey = admission
    ? (admissionStatusKeys[admission.status] ?? admission.status)
    : '';
  const admissionNotice = admission ? (
    <div className="closure-character-graph__admission-status">
      {statusNotice(t(admissionStatusKey))}
      {admission.status === 'unknown' && (
        <Button size="small" disabled={!available} onClick={() => void host.reconcileAdmission()}>
          {t('reconcile')}
        </Button>
      )}
      {admission.status === 'not-found' && (
        <Button size="small" disabled={!available} onClick={() => void host.retryAdmission()}>
          {t('retrySameOperation')}
        </Button>
      )}
    </div>
  ) : null;
  const showLegacyAdmit = Boolean(
    !dualTrackSupported &&
      !demoReadOnly &&
      mode === 'authored' &&
      view?.characters.unmappedCharacters.length,
  );
  const workspaceNotices =
    available &&
    view &&
    (nativeStatusNotes ||
      view.layoutError ||
      view.recoveryError ||
      !exportPort ||
      admissionNotice ||
      showLegacyAdmit) ? (
      <div className="closure-character-graph__host-notices">
        {nativeStatusNotes}
        {view.layoutError && <AlertBanner intent="warning">{t('layoutReadFailed')}</AlertBanner>}
        {view.recoveryError && (
          <AlertBanner intent="warning">{t('recoveryUnavailable')}</AlertBanner>
        )}
        {!exportPort && <p className="closure-character-graph__status">{t('exportUnavailable')}</p>}
        {admissionNotice}
        {showLegacyAdmit && (
          <PanelSection title={t('admitCharacters')} defaultOpen>
            <p className="closure-character-graph__hint">{t('admitExplanation')}</p>
            {renderAdmissionChecklist()}
          </PanelSection>
        )}
      </div>
    ) : undefined;
  const emptyGuide = isEpisodeUnavailable ? (
    <PanelEmpty
      title={t('needOutlineEpisode')}
      decorated={false}
      primaryAction={{ label: openOutlineLabel, onClick: () => setActivePage('outline') }}
    />
  ) : (
    <PanelError
      title={t('title')}
      message={<span>{unavailableReason}</span>}
      onRetry={mode === 'authored' ? () => void load() : undefined}
      retryLabel={t('retry')}
    />
  );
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
                onClick: () => void load(),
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
              statusNotice(
                t(
                  actualStoryTimeAvailable
                    ? 'nativeActualSelectionRequired'
                    : 'nativeSelectionRequired',
                ),
              )
            ) : (
              emptyGuide
            )}
          </PanelBody>
        </PanelShell>
      )}
      {panelView && options && (
        <CharacterGraphPanel
          suspended={!available}
          isActive={isActive}
          demoReadOnly={demoReadOnly}
          mediaProjectPath={host.projectPath}
          context={panelView.bootstrap.context}
          options={options}
          lensControl={dualBoardModeControl}
          contextControls={dualBoardExtras ?? nativeControls}
          timelineBar={dualTimelineBar}
          hasTimelineControl={Boolean(dualTimelineBar)}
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
          characterChoices={panelView.characters}
          initialFocusNodeId={resolvedFocusNodeId}
          focusNodeId={resolvedFocusNodeId}
          focusCardId={focusState.cardId}
          onFocusChange={handleFocusChange}
          producer={panelView.producer}
          commands={writesReady && !demoReadOnly ? view?.commands : undefined}
          navigation={host.navigation}
          exportPort={exportPort}
          layout={view?.layout}
          themeKey={themeKey}
          t={t}
          newOperationId={newId}
          onContextChange={changeContext}
          onRefreshContext={async () => (dualActive ? setDualReload((n) => n + 1) : await load())}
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

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ActorAgendaClock } from '@closure/shared-contracts';
import { useVisualHostHydration } from '../../shared/hooks/useVisualHostHydration';
import { visualStudioApi } from '../../shared/api/visualStudioApi';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { useToastStore } from '../../shared/store/toastStore';
import { Button } from '../../shared/components/fluent';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';
import { PanelEmpty, PanelError, PanelLoading, PanelShell } from '../../shared/components/panel';
import { createGraphQuerySession, graphContextKey } from './domain/projection';
import { exportGraphProjection, searchGraph } from './domain/selectors';
import type { GraphContext } from './domain/types';
import {
  resolvePolymorphicGraphAvatar,
  type PolymorphicAvatarCardLike,
  type ResolvedPolymorphicGraphAvatar,
} from './GraphAvatar';
import { buildCharacterChoiceLabelMap } from './characterDisplayLabels';
import { GraphRecovery } from './GraphRecovery';
import {
  applyLayoutDelta,
  graphForCanvas,
  hasLayoutChanges,
  projectDualBoardGraph,
  type DualTrackEnrichedEdge,
} from './GraphViewState';
import { partitionGraphComponents } from './engine/graphLayoutEngine';
import {
  CharacterGraphFocusSelect,
  CharacterGraphLegacyControls,
  CharacterGraphTopBar,
  type GraphStageViewMode,
} from './CharacterGraphTopBar';
import { CharacterRosterSidebar } from './CharacterRosterSidebar';
import { CharacterGraphStage } from './CharacterGraphStage';
import { CharacterDetailDrawer } from './CharacterDetailDrawer';
import { GraphProjectScope } from './CharacterGraphScopeHost';
import {
  buildDualAllEdges,
  buildDualDiscrepancyByEdgeId,
  buildDualQualifiedResult,
  buildPosterAvatarSlots,
  enrichCanvasNodes,
} from './characterGraphProjections';
import {
  buildCharacterGraphSubtitle,
  draftScopeKey,
  emptyCommandSnapshot,
  emptyCommandSubscribe,
  GRAPH_BUDGET,
  MAX_ANCHORS,
  MAX_DRAFT_SCOPES,
  MAX_EDGE_DRAFTS,
  settleDraft,
  type CharacterGraphPanelProps,
  type DraftProps,
  type GraphActorCardMeta,
  type GraphFocusSelection,
  type GraphSelection,
  type LayoutProps,
  type ScopeDrafts,
} from './characterGraphScope';

export { buildCharacterGraphSubtitle };
export type { CharacterGraphPanelProps, GraphActorCardMeta, GraphFocusSelection, GraphSelection };
const GRAPH_LAYOUT_AUTOSAVE_DEBOUNCE_MS = 1200;

type CharacterGraphPanelInputProps = CharacterGraphPanelProps & {
  lensControl?: import('react').ReactNode;
  isActive?: boolean;
};
/** Retain bounded drafts above project and qualification keys; expose only the active scope. */
export function CharacterGraphPanel(props: CharacterGraphPanelInputProps) {
  const key = draftScopeKey(props.context);
  const [scopes, setScopes] = useState<ReadonlyMap<string, ScopeDrafts>>(
    () =>
      new Map([[key, { projectId: props.context.projectId, drafts: {}, submissions: new Map() }]]),
  );
  const [viewState, setViewState] = useState<[string, GraphStageViewMode]>([
    props.context.projectId,
    'graph',
  ]);
  const snapshot = useSyncExternalStore(
    props.commands?.subscribe ?? emptyCommandSubscribe,
    props.commands?.getSnapshot ?? emptyCommandSnapshot,
    emptyCommandSnapshot,
  );
  useEffect(() => {
    setScopes((current) => {
      if (current.has(key)) return current;
      const next = new Map(current);
      for (const [id, scope] of next)
        if (
          !Object.keys(scope.drafts).length &&
          !scope.submissions.size &&
          !scope.addition &&
          !scope.addSubmission
        )
          next.delete(id);
      if (next.size >= MAX_DRAFT_SCOPES) return current;
      return next.set(key, {
        projectId: props.context.projectId,
        drafts: {},
        submissions: new Map(),
      });
    });
  }, [key, props.context.projectId]);
  useEffect(() => {
    setScopes((current) =>
      snapshot.operations.reduce(
        (next, op) => settleDraft(next, op.operationId, op.status, op.projectId),
        current,
      ),
    );
  }, [snapshot]);
  const active = scopes.get(key);
  const draftProps: DraftProps = {
    drafts: active?.drafts ?? {},
    draftsAvailable: Boolean(active),
    addition: active?.addition,
    addSubmissionId: active?.addSubmission?.operationId,
    onAdditionDraft: (addition) =>
      setScopes((current) => {
        const scope = current.get(key);
        return scope ? new Map(current).set(key, { ...scope, addition }) : current;
      }),
    onAdditionSubmit: (operationId, draft) =>
      setScopes((current) => {
        const scope = current.get(key);
        return scope
          ? new Map(current).set(key, { ...scope, addSubmission: { operationId, draft } })
          : current;
      }),
    onDiscardDrafts: () =>
      setScopes(
        new Map([
          [key, { projectId: props.context.projectId, drafts: {}, submissions: new Map() }],
        ]),
      ),
    onDraft: (id, value) =>
      setScopes((current) => {
        const scope = current.get(key);
        if (!scope) return current;
        let drafts = { ...scope.drafts };
        if (!Object.keys(value).length) delete drafts[id];
        else {
          if (!Object.hasOwn(drafts, id) && Object.keys(drafts).length >= MAX_EDGE_DRAFTS)
            return current;
          drafts = { ...drafts, [id]: value };
        }
        return new Map(current).set(key, { ...scope, drafts });
      }),
    onSubmit: (edgeId, operationId, patch) =>
      setScopes((current) => {
        const scope = current.get(key);
        if (!scope) return current;
        return new Map(current).set(key, {
          ...scope,
          submissions: new Map(scope.submissions).set(operationId, { edgeId, patch }),
        });
      }),
    onSubmissionResult: (operationId, status) =>
      setScopes((current) => settleDraft(current, operationId, status, props.context.projectId)),
  };

  return (
    <GraphProjectScope
      key={props.context.projectId}
      isPageActive={props.isActive ?? true}
      {...props}
      {...draftProps}
      renderWorkspace={(layoutProps) => (
        <GraphWorkspace
          key={graphContextKey(props.context)}
          {...props}
          {...draftProps}
          {...layoutProps}
          viewMode={viewState[0] === props.context.projectId ? viewState[1] : 'graph'}
          onViewModeChange={(mode) => setViewState([props.context.projectId, mode])}
        />
      )}
    />
  );
}

function GraphWorkspace(
  props: CharacterGraphPanelInputProps &
    DraftProps &
    LayoutProps & {
      viewMode: GraphStageViewMode;
      onViewModeChange: (mode: GraphStageViewMode) => void;
    },
) {
  const { context, producer, commands, navigation, engine, themeKey, t } = props;
  const { onRefreshContext, onFocusChange } = props;
  const session = useMemo(() => createGraphQuerySession(producer), [producer]);
  const snapshot = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
    session.getSnapshot,
  );
  const [internalFocus, setInternalFocus] = useState(props.focusNodeId ?? props.initialFocusNodeId);
  const focus = props.focusNodeId !== undefined ? props.focusNodeId : internalFocus;
  const [expanded, setExpanded] = useState<readonly string[]>([]);
  const [reload, setReload] = useState(0);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedActorId, setSelectedActorId] = useState<string | null>(null);
  const [highlightNodeId, setHighlightNodeId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [showIsolated, setShowIsolated] = useState(false);
  const [timelineOpen, setTimelineOpen] = useState(Boolean(props.hasTimelineControl));
  const prevHasTimelineRef = useRef(Boolean(props.hasTimelineControl));
  useEffect(() => {
    const next = Boolean(props.hasTimelineControl);
    if (next !== prevHasTimelineRef.current) setTimelineOpen((prevHasTimelineRef.current = next));
  }, [props.hasTimelineControl]);
  const [transitioning, setTransitioning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [layoutSaving, setLayoutSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [posterExporting, setPosterExporting] = useState(false);

  const view = useMemo(
    () => applyLayoutDelta(props.localLayout.canonical, props.localLayout.delta),
    [props.localLayout],
  );
  const layoutDirty = hasLayoutChanges(props.localLayout.delta);
  const commandSnapshot = useSyncExternalStore(
    commands?.subscribe ?? emptyCommandSubscribe,
    commands?.getSnapshot ?? emptyCommandSnapshot,
    emptyCommandSnapshot,
  );
  const operations = commandSnapshot.operations.filter(
    (item) => item.projectId === context.projectId,
  );
  const semanticUnresolved = operations.some(
    (item) => item.status === 'unknown' || item.status === 'pending',
  );
  const undone = new Set(
    operations
      .filter((i) => i.status === 'applied' && i.originalOperationId)
      .map((i) => i.originalOperationId),
  );
  const undoable = [...operations]
    .reverse()
    .find(
      (i) =>
        i.status === 'applied' && i.canUndo && !i.originalOperationId && !undone.has(i.operationId),
    );
  const layoutUnresolved = commandSnapshot.layouts.some(
    (item) =>
      item.projectId === context.projectId &&
      ['pending', 'unknown', 'not-found'].includes(item.status),
  );
  const currentCharacters =
    props.characterChoices.projectId === context.projectId ? props.characterChoices.characters : [];
  const focusCharacter = currentCharacters.find((item) => item.nodeId === focus);
  const alive = useRef(true);
  const opener = useRef<HTMLElement | null>(null);
  const generation = useRef(0);
  const navigationAbort = useRef(new AbortController());
  const prevInitialFocus = useRef(props.initialFocusNodeId);
  const prevFocus = useRef(focus);
  const refreshedRevision = useRef(context.semanticRevision);
  const refreshedLayoutRevision = useRef(props.localLayout.canonical.revision);

  const result =
    !transitioning && !refreshFailed && snapshot.status === 'ready' ? snapshot.result : undefined;
  const dualActive = Boolean(props.dualTrackActive);
  const dualSnapshot = dualActive ? (props.dualTrackSnapshot ?? null) : null;
  const actorClockById = useMemo(
    () => new Map<string, ActorAgendaClock>((props.actorClocks ?? []).map((c) => [c.actorId, c])),
    [props.actorClocks],
  );
  const nodeIdByActorId = useMemo(
    () => new Map(currentCharacters.map((item) => [item.card.id, item.nodeId])),
    [currentCharacters],
  );
  const actorIdByNodeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of currentCharacters) map.set(item.nodeId, item.card.id);
    for (const node of result?.nodes ?? []) map.set(node.id, node.assetCardId);
    return map;
  }, [currentCharacters, result?.nodes]);

  const dualDiscrepancyByEdgeId = useMemo(
    () => buildDualDiscrepancyByEdgeId(dualSnapshot),
    [dualSnapshot],
  );
  const dualAllEdges = useMemo(
    () => buildDualAllEdges(dualSnapshot, props.showObserverComparison ?? true),
    [dualSnapshot, props.showObserverComparison],
  );
  const dualQualifiedResult = useMemo(
    () =>
      buildDualQualifiedResult({
        dualSnapshot,
        context,
        focus,
        nodeIdByActorId,
        actorMetaById: props.actorMetaById,
        dualAllEdges,
        dualDiscrepancyByEdgeId,
      }),
    [
      dualSnapshot,
      context,
      focus,
      nodeIdByActorId,
      props.actorMetaById,
      dualAllEdges,
      dualDiscrepancyByEdgeId,
    ],
  );
  const effectiveResult = dualActive ? dualQualifiedResult : result;
  const edge =
    (effectiveResult?.edges.find((i) => i.id === selected) as DualTrackEnrichedEdge | undefined) ??
    null;
  const visibleNodes = useMemo(
    () => (effectiveResult ? searchGraph(effectiveResult, search) : []),
    [effectiveResult, search],
  );

  const { storeBookTitle, storeAssetCards } = useAppStore(
    useShallow((s) => ({
      storeBookTitle: s.currentProject?.name,
      storeAssetCards: s.creativeFields.asset_cards,
    })),
  );
  const storeVisualAssets = useVisualStudioStore((s) => s.visualAssets);
  const showToast = useToastStore((s) => s.showToast);
  useVisualHostHydration({ projectId: context.projectId, projectPath: props.mediaProjectPath });

  const effectiveAssetCards: readonly PolymorphicAvatarCardLike[] =
    props.assetCards ??
    (Array.isArray(storeAssetCards)
      ? (storeAssetCards as readonly PolymorphicAvatarCardLike[])
      : []);
  const effectiveVisualAssets = props.visualAssets ?? storeVisualAssets;
  const characterCardById = useMemo(() => {
    const map = new Map<string, PolymorphicAvatarCardLike>();
    for (const c of effectiveAssetCards) if (c?.type === 'character') map.set(c.id, c);
    return map;
  }, [effectiveAssetCards]);

  const edgeCountByNodeId = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of effectiveResult?.edges ?? []) {
      map.set(e.from, (map.get(e.from) ?? 0) + 1);
      map.set(e.to, (map.get(e.to) ?? 0) + 1);
    }
    return map;
  }, [effectiveResult?.edges]);

  // Enrich canvas nodes with tier & subtitle for 2x SVG rich card rendering.
  const canvas = useMemo(() => {
    const raw =
      dualActive && dualSnapshot
        ? projectDualBoardGraph(dualSnapshot, view, t, {
            showObserverComparison: props.showObserverComparison ?? true,
            nodeIdByActorId,
          })
        : graphForCanvas(result, view, t);
    return enrichCanvasNodes({
      raw,
      actorIdByNodeId,
      actorMetaById: props.actorMetaById,
      characterCardById,
      actorClockById,
      edgeCountByNodeId,
      t,
    });
  }, [
    dualActive,
    dualSnapshot,
    view,
    t,
    props.showObserverComparison,
    nodeIdByActorId,
    result,
    actorIdByNodeId,
    props.actorMetaById,
    characterCardById,
    actorClockById,
    edgeCountByNodeId,
  ]);

  const { isolatedIds } = useMemo(
    () => partitionGraphComponents(canvas.nodes, canvas.edges),
    [canvas.nodes, canvas.edges],
  );

  const subtitleFor = useCallback(
    (cardId: string) =>
      props.actorMetaById?.get(cardId)?.subtitle ??
      buildCharacterGraphSubtitle(
        characterCardById.get(cardId) as Record<string, unknown> | undefined,
      ),
    [props.actorMetaById, characterCardById],
  );
  const characterChoiceLabels = useMemo(() => {
    const unmapped =
      props.characterChoices.projectId === context.projectId
        ? (props.characterChoices.unmappedCharacters ?? [])
        : [];
    return buildCharacterChoiceLabelMap(
      [
        ...currentCharacters.map((i) => ({
          id: i.card.id,
          name: i.card.name,
          subtitle: subtitleFor(i.card.id),
        })),
        ...unmapped.map((c) => ({ id: c.id, name: c.name, subtitle: subtitleFor(c.id) })),
      ],
      t,
    );
  }, [currentCharacters, props.characterChoices, context.projectId, subtitleFor, t]);
  const nodeActionLabels = useMemo(() => {
    const nodes = effectiveResult?.nodes ?? [];
    return nodes.length
      ? buildCharacterChoiceLabelMap(
          nodes.map((n) => ({ id: n.id, name: n.label, subtitle: subtitleFor(n.assetCardId) })),
          t,
        )
      : new Map<string, string>();
  }, [effectiveResult?.nodes, subtitleFor, t]);

  const effectiveAvatarMode: GraphContext['mode'] = dualActive
    ? dualSnapshot?.viewMode === 'observer_belief_diff'
      ? 'belief'
      : 'history'
    : context.mode;
  const effectivePovCharacterId = useMemo<string | null>(() => {
    if (props.povCharacterId !== undefined) return props.povCharacterId;
    if (dualActive && dualSnapshot?.observerId) return dualSnapshot.observerId;
    if (context.povRef && !['reader', 'omniscient', 'author', 'none'].includes(context.povRef))
      return context.povRef.startsWith('character:') ? context.povRef.slice(10) : context.povRef;
    return null;
  }, [props.povCharacterId, dualActive, dualSnapshot?.observerId, context.povRef]);
  const effectiveAsOfEpisodeId = props.asOfEpisodeId ?? dualSnapshot?.asOfEpisodeId ?? undefined;

  const avatarResolutions = useMemo(() => {
    const map = new Map<string, ResolvedPolymorphicGraphAvatar>();
    for (const node of effectiveResult?.nodes ?? []) {
      map.set(
        node.id,
        resolvePolymorphicGraphAvatar({
          projectPath: props.mediaProjectPath,
          mode: effectiveAvatarMode,
          node,
          card: characterCardById.get(node.assetCardId),
          visualAssets: effectiveVisualAssets,
          asOfEpisodeId: effectiveAsOfEpisodeId,
          orderedEpisodeIds: props.orderedEpisodeIds,
          povCharacterId: effectivePovCharacterId,
        }),
      );
    }
    return map;
  }, [
    effectiveResult,
    props.mediaProjectPath,
    effectiveAvatarMode,
    characterCardById,
    effectiveVisualAssets,
    effectiveAsOfEpisodeId,
    props.orderedEpisodeIds,
    effectivePovCharacterId,
  ]);
  const avatars = useMemo(() => {
    const images = new Map<string, string>();
    for (const [id, res] of avatarResolutions) if (res.url) images.set(id, res.url);
    return images;
  }, [avatarResolutions]);

  // Silent 2s saved micro-dot flash (replaces permanent "视图已保存" notice banner).
  useEffect(() => {
    if (props.localLayout.issue !== 'layoutSaved') return;
    setSavedFlash(true);
    const timer = setTimeout(() => setSavedFlash(false), 2000);
    return () => clearTimeout(timer);
  }, [props.localLayout.issue, props.localLayout.canonical.revision]);

  useEffect(() => {
    if (prevInitialFocus.current === props.initialFocusNodeId) return;
    prevInitialFocus.current = props.initialFocusNodeId;
    if (props.focusNodeId === undefined) setInternalFocus(props.initialFocusNodeId);
  }, [props.initialFocusNodeId, props.focusNodeId]);
  useEffect(() => {
    if (prevFocus.current === focus) return;
    prevFocus.current = focus;
    setExpanded([]);
    setAdding(false);
    setSelected(null);
    setNotice(null);
  }, [focus]);
  useEffect(() => {
    alive.current = true;
    navigationAbort.current = new AbortController();
    return () => {
      alive.current = false;
      generation.current += 1;
      session.cancel();
      navigationAbort.current.abort();
    };
  }, [session]);
  useEffect(() => {
    if (!focus || props.suspended) {
      session.cancel();
      return;
    }
    const requestId = `view-${++generation.current}`;
    void session.load({
      requestId,
      context,
      focusNodeIds: [focus, ...expanded.filter((id) => id !== focus)],
      budget: GRAPH_BUDGET,
      direction: 'both',
    });
    return () => session.cancel();
  }, [session, context, focus, expanded, reload, props.suspended]);
  useEffect(() => {
    if (props.suspended) navigationAbort.current.abort();
    else navigationAbort.current = new AbortController();
  }, [props.suspended]);

  const selectFocusNode = useCallback(
    (nextNodeId: string) => {
      const matched = currentCharacters.find((i) => i.nodeId === nextNodeId);
      const actorId = matched?.card.id ?? actorIdByNodeId.get(nextNodeId) ?? nextNodeId;
      prevFocus.current = nextNodeId;
      setInternalFocus(nextNodeId);
      setHighlightNodeId(nextNodeId);
      setExpanded([]);
      setAdding(false);
      setSelected(null);
      setNotice(null);
      const meta = props.actorMetaById?.get(actorId);
      const hasChess =
        actorClockById.has(actorId) ||
        meta?.tier === 'S' ||
        meta?.tier === 'A' ||
        Boolean(
          dualSnapshot?.nodes.find(
            (n) => n.actorId === actorId && (n.hasActiveClock || n.tier === 'S' || n.tier === 'A'),
          ),
        );
      setSelectedActorId(dualActive && hasChess ? actorId : null);
      onFocusChange?.({ cardId: matched?.card.id ?? '', nodeId: nextNodeId });
    },
    [
      currentCharacters,
      actorIdByNodeId,
      props.actorMetaById,
      actorClockById,
      dualSnapshot,
      dualActive,
      onFocusChange,
    ],
  );
  const selectEdge = useCallback(
    (id: string) => {
      if (!effectiveResult?.edges.some((i) => i.id === id)) return;
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setAdding(false);
      setSelectedActorId(null);
      setSelected(id);
    },
    [effectiveResult?.edges],
  );
  const closeDetail = () => {
    setAdding(false);
    setSelected(null);
    setSelectedActorId(null);
    if (opener.current?.isConnected) opener.current.focus();
  };
  const refresh = useCallback(async () => {
    setTransitioning(true);
    setRefreshFailed(false);
    setNotice(null);
    session.cancel();
    navigationAbort.current.abort();
    navigationAbort.current = new AbortController();
    try {
      await onRefreshContext();
      if (alive.current) setReload((v) => v + 1);
    } catch {
      if (alive.current) setRefreshFailed(true);
    } finally {
      if (alive.current) setTransitioning(false);
    }
  }, [session, onRefreshContext]);

  useEffect(() => {
    const rev = Math.max(
      context.semanticRevision,
      ...commandSnapshot.operations
        .filter((i) => i.projectId === context.projectId && i.status === 'applied')
        .map((i) => i.semanticRevision ?? 0),
    );
    if (rev <= refreshedRevision.current) return;
    refreshedRevision.current = rev;
    void refresh();
  }, [commandSnapshot, context.projectId, context.semanticRevision, refresh]);
  const detailDrawerOpen = adding || Boolean(selected) || Boolean(selectedActorId);
  useEffect(() => {
    if (dualActive || context.mode !== 'authored' || semanticUnresolved || detailDrawerOpen) return;
    const rev = Math.max(
      refreshedLayoutRevision.current,
      ...commandSnapshot.layouts
        .filter(
          (i): i is Extract<typeof i, { status: 'saved' }> =>
            i.projectId === context.projectId && i.status === 'saved',
        )
        .map((i) => i.layoutRevision),
    );
    if (rev <= refreshedLayoutRevision.current) return;
    refreshedLayoutRevision.current = rev;
    void refresh();
  }, [
    commandSnapshot,
    context.projectId,
    context.mode,
    dualActive,
    semanticUnresolved,
    detailDrawerOpen,
    refresh,
  ]);

  const savePositions = async () => {
    if (
      !commands ||
      !layoutDirty ||
      layoutSaving ||
      props.layoutRefreshing ||
      layoutUnresolved ||
      semanticUnresolved ||
      transitioning ||
      props.localLayout.needsRebase
    )
      return;
    setLayoutSaving(true);
    const operationId = props.newOperationId();
    try {
      const outcome = await commands.saveLayout({
        operationId,
        projectId: context.projectId,
        expectedLayoutRevision: props.localLayout.canonical.revision,
        delta: props.localLayout.delta,
      });
      if (
        alive.current &&
        !commands.getSnapshot().layouts.some((i) => i.operationId === operationId)
      )
        setNotice(outcome.status === 'unknown' ? 'unknownLayout' : 'layoutFailed');
    } catch {
      if (alive.current) setNotice('layoutFailed');
    } finally {
      if (alive.current) setLayoutSaving(false);
    }
  };
  const savePositionsRef = useRef(savePositions);
  savePositionsRef.current = savePositions;
  useEffect(() => {
    if (
      !layoutDirty ||
      props.demoReadOnly ||
      props.suspended ||
      !commands ||
      layoutSaving ||
      props.layoutRefreshing ||
      layoutUnresolved ||
      semanticUnresolved ||
      transitioning ||
      detailDrawerOpen ||
      props.localLayout.needsRebase ||
      Boolean(props.localLayout.issue)
    )
      return;
    const timer = setTimeout(() => {
      void savePositionsRef.current();
    }, GRAPH_LAYOUT_AUTOSAVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [
    commands,
    detailDrawerOpen,
    layoutDirty,
    layoutSaving,
    layoutUnresolved,
    props.demoReadOnly,
    props.layoutRefreshing,
    props.localLayout.delta,
    props.localLayout.issue,
    props.localLayout.needsRebase,
    props.suspended,
    semanticUnresolved,
    transitioning,
  ]);

  const openCard = async (id: string) => {
    if (dualActive && props.onOpenActorCardDirect) return props.onOpenActorCardDirect(id);
    const stamp = generation.current;
    try {
      const status = await navigation.openCharacter(context, id, {
        signal: navigationAbort.current.signal,
      });
      if (alive.current && generation.current === stamp && status !== 'opened')
        setNotice('sourceUnavailable');
    } catch {
      if (alive.current && generation.current === stamp) setNotice('sourceUnavailable');
    }
  };
  const doExport = async () => {
    if (!effectiveResult || !props.exportPort) return;
    const stamp = generation.current;
    try {
      const payload = exportGraphProjection(effectiveResult, view);
      const status = await props.exportPort.save(
        typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      );
      if (alive.current && generation.current === stamp && status === 'saved')
        showToast(t('exported'), 'success');
    } catch {
      if (alive.current && generation.current === stamp) setNotice('exportFailed');
    }
  };
  const doExportPoster = async () => {
    if (!effectiveResult || posterExporting) return;
    setPosterExporting(true);
    try {
      const out = await visualStudioApi.publishExportPoster({
        projectId: context.projectId,
        bookTitle: props.bookTitle ?? storeBookTitle ?? context.projectId,
        spec: {
          posterKind: 'character_graph',
          format: 'png',
          width: 1920,
          height: 1080,
          includeAvatars: true,
          includeFactionEmblems: true,
          includeDualTrackLegend: dualActive,
          metadataPolicy: 'wipe_all_for_public_release',
          publicOnlyRedaction: true,
        },
        slots: buildPosterAvatarSlots(effectiveResult, avatarResolutions),
        povCharacterId: effectivePovCharacterId,
      });
      if (!alive.current) return;
      showToast(
        out.ok
          ? t('poster.exportSuccess', {
              count: out.data.avatarSlots.length,
              redacted: out.data.redactedSecretCount,
            })
          : t('poster.exportFailed', { error: out.error }),
        out.ok ? 'success' : 'warning',
      );
    } finally {
      if (alive.current) setPosterExporting(false);
    }
  };
  const resolveActorName = useCallback(
    (actorId: string) =>
      dualSnapshot?.nodes.find((n) => n.actorId === actorId)?.name ??
      currentCharacters.find((c) => c.card.id === actorId)?.card.name ??
      effectiveResult?.nodes.find((n) => n.assetCardId === actorId || n.id === actorId)?.label ??
      actorId,
    [dualSnapshot, currentCharacters, effectiveResult],
  );

  if (props.suspended) return null;
  const issueToShow =
    props.localLayout.issue && props.localLayout.issue !== 'layoutSaved'
      ? props.localLayout.issue
      : null;
  const autoFitKey =
    dualActive && dualSnapshot
      ? `dual:${dualSnapshot.viewMode}:${dualSnapshot.asOfEpisodeId ?? 'latest'}:${dualSnapshot.observerId ?? 'all'}:${canvas.nodes.length}:${canvas.edges.length}:${showIsolated}`
      : canvas.nodes.length > 0
        ? `fresh:${context.projectId}:${canvas.nodes.length}:${showIsolated}`
        : undefined;

  const changeContext = async (selection: GraphSelection) => {
    setTransitioning(true);
    setAdding(false);
    setSelected(null);
    setNotice(null);
    session.cancel();
    navigationAbort.current.abort();
    navigationAbort.current = new AbortController();
    try {
      await props.onContextChange(selection);
    } catch {
      if (alive.current) setNotice('loadFailed');
    } finally {
      if (alive.current) {
        setTransitioning(false);
        setReload((value) => value + 1);
      }
    }
  };
  const selectFocusCard = (nextCardId: string) => {
    if (nextCardId.startsWith('node:')) return;
    const matched = nextCardId
      ? currentCharacters.find((i) => i.card.id === nextCardId)
      : undefined;
    const nextNodeId = matched?.nodeId ?? '';
    prevFocus.current = nextNodeId;
    setInternalFocus(nextNodeId);
    setHighlightNodeId(nextNodeId || null);
    setExpanded([]);
    setAdding(false);
    setSelected(null);
    setSelectedActorId(null);
    setNotice(null);
    onFocusChange?.({ cardId: nextCardId, nodeId: nextNodeId });
  };
  const focusSelectValue = focusCharacter ? focusCharacter.card.id : focus ? `node:${focus}` : '';
  const focusSelectProps = {
    value: focusSelectValue,
    disabled: transitioning,
    chooseLabel: t('chooseFocus'),
    fallbackValue: !focusCharacter && focus ? `node:${focus}` : undefined,
    fallbackLabel: !focusCharacter && focus ? resolveActorName(focus) : undefined,
    characters: currentCharacters.map((item) => ({
      nodeId: item.nodeId,
      cardId: item.card.id,
      label: characterChoiceLabels.get(item.card.id) ?? item.card.name,
    })),
    onChange: selectFocusCard,
  };
  const legacyContextStrip =
    !dualActive && !props.contextControls && !props.lensControl ? (
      <CharacterGraphLegacyControls
        mode={context.mode}
        horizonRef={context.horizonRef}
        storyTimeRef={context.storyTimeRef}
        povRef={context.povRef}
        horizons={props.options.horizons}
        times={props.options.times}
        viewpoints={props.options.viewpoints}
        disabled={transitioning}
        onChange={(patch) => void changeContext({ ...context, ...patch })}
        focusSelectProps={focusSelectProps}
        t={t}
      />
    ) : null;

  return (
    <PanelShell className="closure-character-graph char-graph-shell" surface="chrome">
      <CharacterGraphTopBar
        title={t('title')}
        viewMode={props.viewMode}
        onViewModeChange={props.onViewModeChange}
        lensControl={props.lensControl}
        contextControls={props.contextControls}
        focusControl={
          !dualActive && (props.contextControls || props.lensControl) ? (
            <CharacterGraphFocusSelect
              className="char-graph-focus-select"
              ariaLabel={t('focus')}
              {...focusSelectProps}
            />
          ) : undefined
        }
        timelineOpen={timelineOpen}
        hasTimelineControl={Boolean(props.hasTimelineControl)}
        onToggleTimeline={() => setTimelineOpen((v) => !v)}
        timelineBar={props.timelineBar}
        search={search}
        searchDisabled={!effectiveResult}
        onSearchChange={setSearch}
        canAddRelationship={!props.demoReadOnly && !dualActive && context.mode === 'authored'}
        addDisabled={!commands || !focusCharacter || !props.draftsAvailable || semanticUnresolved}
        addLabel={t(props.addition ? 'resumeRelationshipDraft' : 'addRelationship')}
        onAddRelationship={() => {
          if (!commands || context.mode !== 'authored' || !focusCharacter || !props.draftsAvailable)
            return;
          opener.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          if (!props.addition)
            props.onAdditionDraft({
              edgeId: props.newOperationId(),
              sourceNodeId: focusCharacter.nodeId,
              targetNodeId: '',
              relationType: 'custom',
              label: '',
              direction: 'outgoing',
              actuality: 'established',
              strength: '',
              polarity: '',
            });
          setSelected(null);
          setAdding(true);
        }}
        canUndo={!props.demoReadOnly && !dualActive && context.mode === 'authored'}
        undoDisabled={!commands || !undoable || undoing || semanticUnresolved}
        onUndo={async () => {
          if (!commands || !undoable || undoing || semanticUnresolved) return;
          setUndoing(true);
          try {
            await commands.undo({
              operationId: props.newOperationId(),
              originalOperationId: undoable.operationId,
              expectedSemanticRevision: context.semanticRevision,
              authority: { kind: 'user', actionId: props.newOperationId() },
            });
          } catch {
            if (alive.current) setNotice('saveFailed');
          } finally {
            if (alive.current) setUndoing(false);
          }
        }}
        canSaveView={!props.demoReadOnly}
        saveViewDisabled={
          !commands ||
          !layoutDirty ||
          layoutSaving ||
          props.layoutRefreshing ||
          layoutUnresolved ||
          props.localLayout.needsRebase
        }
        onSaveView={() => void savePositions()}
        saveFlashState={
          layoutSaving ? 'saving' : savedFlash ? 'saved' : layoutDirty ? 'dirty' : 'idle'
        }
        refreshDisabled={transitioning || Boolean(props.dualTrackLoading)}
        onRefresh={() => void refresh()}
        exportDisabled={!effectiveResult || !props.exportPort}
        onExportJson={() => void doExport()}
        posterDisabled={!effectiveResult}
        posterExporting={posterExporting}
        onExportPoster={() => void doExportPoster()}
        commands={commands}
        projectId={context.projectId}
        headerExtraEnd={props.headerExtraEnd}
        t={t}
      />
      {legacyContextStrip}
      {props.workspaceNotices}
      {notice && <AlertBanner intent="warning">{t(notice)}</AlertBanner>}
      {commands && <GraphRecovery commands={commands} projectId={context.projectId} t={t} />}
      {(!props.draftsAvailable || Object.keys(props.drafts).length >= MAX_EDGE_DRAFTS) && (
        <AlertBanner intent="warning">
          {t('draftCapacity')}
          <Button size="small" onClick={props.onDiscardDrafts}>
            {t('discardRetainedDrafts')}
          </Button>
        </AlertBanner>
      )}
      {issueToShow && (
        <InlineNotice intent="warning" compact animated={false}>
          {t(issueToShow)}
        </InlineNotice>
      )}
      {props.localLayout.needsRebase && (
        <AlertBanner intent="warning">
          {t(props.onRefreshLayout ? 'layoutRebaseRequired' : 'layoutReadUnavailable')}
          {props.onRefreshLayout && (
            <Button
              size="small"
              disabled={props.layoutRefreshing || layoutUnresolved}
              onClick={() => {
                void props.onRebaseLayout();
              }}
            >
              {t('layoutRefresh')}
            </Button>
          )}
        </AlertBanner>
      )}
      {(
        dualActive
          ? Boolean(props.dualTrackLoading && !dualSnapshot)
          : transitioning || snapshot.status === 'loading'
      ) ? (
        <PanelLoading label={t('loading')} />
      ) : (
          dualActive
            ? Boolean(props.dualTrackError && !dualSnapshot)
            : refreshFailed || snapshot.status === 'error'
        ) ? (
        <PanelError
          title={t('loadFailed')}
          message={dualActive ? (props.dualTrackError ?? undefined) : undefined}
          onRetry={() => {
            void refresh();
          }}
          retryLabel={t('retry')}
        />
      ) : !dualActive && !focus ? (
        <PanelEmpty
          title={t(
            props.focusCardId
              ? 'currentCharactersUnavailable'
              : currentCharacters.length || !onFocusChange
                ? 'chooseFocus'
                : 'emptyPeople',
          )}
          decorated={false}
        />
      ) : effectiveResult ? (
        <div className="closure-character-graph__workspace closure-detail-host">
          <CharacterRosterSidebar
            nodes={visibleNodes}
            edgeCountByNodeId={edgeCountByNodeId}
            focusNodeId={focus}
            selectedActorId={selectedActorId}
            dualActive={dualActive}
            dualSnapshot={dualSnapshot}
            actorClockById={actorClockById}
            actorMetaById={props.actorMetaById}
            characterCardById={characterCardById}
            avatarResolutions={avatarResolutions}
            nodeActionLabels={nodeActionLabels}
            buildSubtitle={buildCharacterGraphSubtitle}
            expandedIds={expanded}
            hiddenIds={view.hiddenNodeIds}
            collapsedIds={view.collapsedNodeIds}
            search={search}
            onSelectNode={selectFocusNode}
            onOpenActorChess={(actorId) => {
              opener.current =
                document.activeElement instanceof HTMLElement ? document.activeElement : null;
              setAdding(false);
              setSelected(null);
              setSelectedActorId(actorId);
              setHighlightNodeId(nodeIdByActorId.get(actorId) ?? actorId);
            }}
            onOpenCard={(id) => void openCard(id)}
            onToggleExpand={(id) => {
              if (expanded.includes(id)) setExpanded((items) => items.filter((i) => i !== id));
              else if (expanded.length >= MAX_ANCHORS - 1) setNotice('anchorLimit');
              else setExpanded((items) => [...items, id]);
            }}
            onToggleHidden={(id, cur) =>
              props.onLayoutChange({
                hiddenNodeIds: cur ? { add: [], remove: [id] } : { add: [id], remove: [] },
              })
            }
            onToggleFold={(id, cur) =>
              props.onLayoutChange({
                collapsedNodeIds: cur ? { add: [], remove: [id] } : { add: [id], remove: [] },
              })
            }
            t={t}
          />
          <CharacterGraphStage
            viewMode={props.viewMode}
            canvas={canvas}
            avatars={avatars}
            layoutView={view}
            dualActive={dualActive}
            autoFitKey={autoFitKey}
            highlightNodeId={
              highlightNodeId ??
              (selectedActorId ? (nodeIdByActorId.get(selectedActorId) ?? selectedActorId) : null)
            }
            showIsolated={showIsolated}
            isolatedCount={isolatedIds.length}
            onToggleIsolated={() => setShowIsolated((v) => !v)}
            engine={engine}
            themeKey={themeKey}
            effectiveResult={effectiveResult}
            selectedEdgeId={selected}
            search={search}
            onSelectNode={selectFocusNode}
            onSelectEdge={selectEdge}
            onClearSelection={() => {
              setHighlightNodeId(null);
              setSelected(null);
              setSelectedActorId(null);
            }}
            onMoveNode={(id, pos) =>
              props.onLayoutChange({ positions: { [id]: { ...pos, pinned: true } } })
            }
            onMoveViewport={(viewport) => props.onLayoutChange({ viewport })}
            t={t}
          />
          <CharacterDetailDrawer
            adding={adding}
            addition={props.addition}
            addSubmissionId={props.addSubmissionId}
            dualActive={dualActive}
            context={context}
            edge={edge}
            selectedActorId={selectedActorId}
            effectiveResult={effectiveResult}
            dualSnapshot={dualSnapshot}
            dualAllEdges={dualAllEdges}
            actorClockById={actorClockById}
            actorMetaById={props.actorMetaById}
            characterChoices={props.characterChoices}
            characterChoiceLabels={characterChoiceLabels}
            commands={commands}
            navigation={navigation}
            drafts={props.drafts}
            draftsAvailable={props.draftsAvailable}
            maxEdgeDrafts={MAX_EDGE_DRAFTS}
            observerName={
              dualSnapshot?.observerId ? resolveActorName(dualSnapshot.observerId) : undefined
            }
            resolveActorName={resolveActorName}
            resolveEpisodeLabel={props.resolveEpisodeLabel ?? (() => null)}
            onAdditionDraft={props.onAdditionDraft}
            onAdditionSubmit={props.onAdditionSubmit}
            onDraft={props.onDraft}
            onSubmit={props.onSubmit}
            onSubmissionResult={props.onSubmissionResult}
            onOpenCard={(id) => {
              void openCard(id);
            }}
            onSelectEdge={selectEdge}
            onOverrideActorClock={props.onOverrideActorClock}
            onClose={closeDetail}
            onRefresh={refresh}
            newOperationId={props.newOperationId}
            t={t}
          />
        </div>
      ) : (
        <PanelLoading label={t('loading')} />
      )}
    </PanelShell>
  );
}

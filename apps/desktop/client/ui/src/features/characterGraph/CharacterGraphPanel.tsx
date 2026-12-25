import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  type ActorAgendaClock,
  type AssetCard,
  type CharacterAssetCard,
  type DramaticDiscrepancy,
  type DualTrackCharacterGraphSnapshot,
  type DualTrackGraphEdge,
  type VisualAssetRecord,
  type WorldSimV2OverrideAction,
} from '@closure/shared-contracts';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import { useVisualHostHydration } from '../../shared/hooks/useVisualHostHydration';
import { visualStudioApi, type PosterPackAvatarSlot } from '../../shared/api/visualStudioApi';
import { useAppStore } from '../../shared/store/appStore';
import { useVisualStudioStore } from '../../shared/store/visualStudioStore';
import { useToastStore } from '../../shared/store/toastStore';

const GRAPH_LAYOUT_AUTOSAVE_DEBOUNCE_MS = 1200;
import {
  Button,
  Field,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  MessageBar,
  MessageBarBody,
  Select,
  Tab,
  TabList,
} from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelFooter,
  PanelHeader,
  PanelHeaderAction,
  PanelLoading,
  PanelRow,
  PanelSection,
  PanelShell,
  PanelToolbar,
} from '../../shared/components/panel';
import { createGraphQuerySession, graphContextKey } from './domain/projection';
import { exportGraphProjection, searchGraph, validateGraphLayout } from './domain/selectors';
import type {
  AuthoredEdgePatch,
  GraphBudget,
  GraphCommandController,
  GraphCommandSnapshot,
  GraphContext,
  GraphEdge,
  GraphLayout,
  GraphProducerPort,
  QualifiedGraphResult,
} from './domain/types';
import {
  GraphAvatar,
  resolvePolymorphicGraphAvatar,
  type PolymorphicAvatarCardLike,
  type ResolvedPolymorphicGraphAvatar,
} from './GraphAvatar';
import { RelationshipDetail } from './RelationshipDetail';
import { ActorChessDetail, type ActorChessDetailNpcBlueprint } from './ActorChessDetail';
import { AddRelationshipForm, type AddRelationshipDraft } from './AddRelationshipForm';
import { buildCharacterChoiceLabelMap, formatCharacterActionLabel } from './characterDisplayLabels';
import { RelationshipPath } from './RelationshipPath';
import { GraphRecovery } from './GraphRecovery';
import type { CytoscapeFactory } from './engine/cytoscapeAdapter';
import {
  applyLayoutDelta,
  changeLocalLayout,
  graphForCanvas,
  hasLayoutChanges,
  projectDualBoardGraph,
  receiveCanonicalLayout,
  resolveDiscrepancyBadge,
  settleSavedLayout,
  type DualTrackEnrichedEdge,
  type LayoutDelta,
  type LocalLayout,
} from './GraphViewState';
import type {
  GraphCharacterChoices,
  GraphContextOptions,
  GraphExportPort,
  GraphNavigationPort,
  GraphTranslator,
} from './uiTypes';

const GraphCanvas = lazy(() => import('./GraphCanvas').then((m) => ({ default: m.GraphCanvas })));

export type GraphSelection = Pick<GraphContext, 'mode' | 'horizonRef' | 'storyTimeRef' | 'povRef'>;
export interface GraphFocusSelection {
  cardId: string;
  nodeId: string;
}
export interface GraphActorCardMeta {
  tier?: 'S' | 'A' | 'B' | 'C';
  locked?: boolean;
  subtitle?: string;
  blueprint?: ActorChessDetailNpcBlueprint;
}

const INTERNAL_NODE_ID_PREFIX_RE = /^(?:card-node:|char-|node:)/i;

/**
 * Derive a clean, author-facing character subtitle (occupation / faction / functionalRole)
 * without ever leaking internal graph node IDs (`card-node:...`).
 */
export function buildCharacterGraphSubtitle(
  rawCard: Record<string, unknown> | null | undefined,
): string | undefined {
  if (!rawCard || typeof rawCard !== 'object') return undefined;
  const basics =
    rawCard.basics && typeof rawCard.basics === 'object'
      ? (rawCard.basics as Record<string, unknown>)
      : undefined;
  const candidates = [
    basics?.occupation,
    basics?.faction,
    basics?.functionalRole,
    rawCard.role,
    rawCard.faction,
  ];
  const parts: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || INTERNAL_NODE_ID_PREFIX_RE.test(trimmed)) continue;
    if (!parts.includes(trimmed)) parts.push(trimmed);
    if (parts.length >= 2) break;
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export interface CharacterGraphPanelProps {
  /** Withdraw a host scope during native refresh without losing retained drafts or local layout. */
  suspended?: boolean;
  /** Showcase sandbox read-only mode: hides write affordances while preserving inspection. */
  demoReadOnly?: boolean;
  context: GraphContext;
  /** The workspace's existing registered current-work root; absent media stays text-only. */
  mediaProjectPath?: string;
  options: GraphContextOptions;
  /** Qualified native selectors supplied by the workspace; authored retains the original controls. */
  contextControls?: ReactNode;
  /** Optional header-right popover triggers (e.g. 待入局(N), diagnostics). */
  headerExtraEnd?: ReactNode;
  /** Optional host-level banners or sections rendered below the unified toolbar. */
  workspaceNotices?: ReactNode;
  /** Wave 9A：是否处于明暗双局模式（客观真实局势 / 按角色视野）。 */
  dualTrackActive?: boolean;
  dualTrackSnapshot?: DualTrackCharacterGraphSnapshot | null;
  dualTrackLoading?: boolean;
  dualTrackError?: string | null;
  showObserverComparison?: boolean;
  actorClocks?: readonly ActorAgendaClock[];
  actorMetaById?: ReadonlyMap<string, GraphActorCardMeta>;
  /** Wave 9B: optional polymorphic avatar context (falls back cleanly to appStore). */
  assetCards?: readonly PolymorphicAvatarCardLike[];
  visualAssets?: readonly VisualAssetRecord[];
  asOfEpisodeId?: string;
  orderedEpisodeIds?: readonly string[];
  povCharacterId?: string | null;
  bookTitle?: string;
  resolveEpisodeLabel?: (episodeId?: string) => string | null;
  onOverrideActorClock?: (clockId: string, action: WorldSimV2OverrideAction) => void;
  onOpenActorCardDirect?: (actorId: string) => void;
  initialFocusNodeId: string;
  /** Controlled active focus node ID synchronized with the workspace. */
  focusNodeId?: string;
  /** Controlled active focus card ID synchronized with the workspace. */
  focusCardId?: string;
  /** Bidirectional callback whenever focus changes via toolbar selector, character row, or graph canvas. */
  onFocusChange?(selection: GraphFocusSelection): void;
  producer: GraphProducerPort;
  /** Actual current-work character/card-to-endpoint mappings, not the bounded query nodes. */
  characterChoices: GraphCharacterChoices;
  /** Host-owned instance survives remounts so uncertain writes remain reconcilable. */
  commands?: GraphCommandController;
  navigation: GraphNavigationPort;
  exportPort?: GraphExportPort;
  layout?: GraphLayout;
  engine?: CytoscapeFactory;
  themeKey: string;
  t: GraphTranslator;
  /** Host resolves source/time/knowledge qualification and supplies a new context. */
  onContextChange(selection: GraphSelection): Promise<void>;
  onRefreshContext(): Promise<void>;
  /** Explicit canonical view readback; required to rebase a conflicted dirty layout. */
  onRefreshLayout?(): Promise<GraphLayout>;
  newOperationId(): string;
}

const BUDGET: GraphBudget = { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 };
const MAX_ANCHORS = 8;
const EMPTY_COMMANDS: GraphCommandSnapshot = { operations: [], layouts: [] };
const emptyCommandSnapshot = () => EMPTY_COMMANDS;
const emptyCommandSubscribe = () => () => {};
interface ScopeDrafts {
  projectId: string;
  drafts: Record<string, AuthoredEdgePatch>;
  submissions: ReadonlyMap<string, { edgeId: string; patch: AuthoredEdgePatch }>;
  addition?: AddRelationshipDraft;
  addSubmission?: { operationId: string; draft: AddRelationshipDraft };
}
const MAX_DRAFT_SCOPES = 8;
const MAX_EDGE_DRAFTS = 160;
function draftScopeKey(context: GraphContext): string {
  return JSON.stringify([
    context.projectId,
    context.mode,
    context.horizonRef,
    context.storyTimeRef,
    context.povRef,
  ]);
}
function settleDraft(
  scopes: ReadonlyMap<string, ScopeDrafts>,
  operationId: string,
  status: string,
  projectId: string,
): ReadonlyMap<string, ScopeDrafts> {
  if (['pending', 'unknown', 'not-found'].includes(status)) return scopes;
  for (const [key, scope] of scopes) {
    if (scope.projectId !== projectId) continue;
    if (scope.addSubmission?.operationId === operationId) {
      const appliedCurrentDraft =
        status === 'applied' &&
        JSON.stringify(scope.addition) === JSON.stringify(scope.addSubmission.draft);
      return new Map(scopes).set(key, {
        ...scope,
        addSubmission: undefined,
        addition: appliedCurrentDraft ? undefined : scope.addition,
      });
    }
    const submitted = scope.submissions.get(operationId);
    if (!submitted) continue;
    const submissions = new Map(scope.submissions);
    submissions.delete(operationId);
    let drafts = { ...scope.drafts };
    if (status === 'applied') {
      const next = { ...drafts[submitted.edgeId] };
      for (const field of Object.keys(submitted.patch) as (keyof AuthoredEdgePatch)[]) {
        if (JSON.stringify(next[field]) === JSON.stringify(submitted.patch[field]))
          delete next[field];
      }
      if (Object.keys(next).length) drafts = { ...drafts, [submitted.edgeId]: next };
      else delete drafts[submitted.edgeId];
    }
    return new Map(scopes).set(key, { ...scope, submissions, drafts });
  }
  return scopes;
}
interface DraftProps {
  drafts: Record<string, AuthoredEdgePatch>;
  draftsAvailable: boolean;
  onDiscardDrafts(): void;
  onDraft(id: string, value: AuthoredEdgePatch): void;
  onSubmit(edgeId: string, operationId: string, patch: AuthoredEdgePatch): void;
  onSubmissionResult(operationId: string, status: string): void;
  addition?: AddRelationshipDraft;
  addSubmissionId?: string;
  onAdditionDraft(value: AddRelationshipDraft | undefined): void;
  onAdditionSubmit(operationId: string, draft: AddRelationshipDraft): void;
}
interface LayoutProps {
  localLayout: LocalLayout;
  onLayoutChange(delta: LayoutDelta): void;
  onRebaseLayout(): Promise<void>;
  layoutRefreshing: boolean;
}
function initialLayout(context: GraphContext, layout?: GraphLayout): GraphLayout {
  return layout?.projectId === context.projectId
    ? validateGraphLayout(layout, context.projectId)
    : {
        version: 1,
        projectId: context.projectId,
        revision: 0,
        positions: {},
        collapsedNodeIds: [],
        hiddenNodeIds: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
}

/** Retain bounded drafts above project and qualification keys; expose only the active scope. */
export function CharacterGraphPanel(props: CharacterGraphPanelProps) {
  const key = draftScopeKey(props.context);
  const [scopes, setScopes] = useState<ReadonlyMap<string, ScopeDrafts>>(
    () =>
      new Map([[key, { projectId: props.context.projectId, drafts: {}, submissions: new Map() }]]),
  );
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
        (next, operation) =>
          settleDraft(next, operation.operationId, operation.status, operation.projectId),
        current,
      ),
    );
  }, [snapshot]);
  const active = scopes.get(key);
  return (
    <GraphProjectScope
      key={props.context.projectId}
      {...props}
      drafts={active?.drafts ?? {}}
      draftsAvailable={Boolean(active)}
      addition={active?.addition}
      addSubmissionId={active?.addSubmission?.operationId}
      onAdditionDraft={(addition) =>
        setScopes((current) => {
          const scope = current.get(key);
          if (!scope) return current;
          return new Map(current).set(key, { ...scope, addition });
        })
      }
      onAdditionSubmit={(operationId, draft) =>
        setScopes((current) => {
          const scope = current.get(key);
          if (!scope) return current;
          return new Map(current).set(key, { ...scope, addSubmission: { operationId, draft } });
        })
      }
      onDiscardDrafts={() =>
        setScopes(
          new Map([
            [key, { projectId: props.context.projectId, drafts: {}, submissions: new Map() }],
          ]),
        )
      }
      onDraft={(id, value) =>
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
        })
      }
      onSubmit={(edgeId, operationId, patch) =>
        setScopes((current) => {
          const scope = current.get(key);
          if (!scope) return current;
          return new Map(current).set(key, {
            ...scope,
            submissions: new Map(scope.submissions).set(operationId, { edgeId, patch }),
          });
        })
      }
      onSubmissionResult={(operationId, status) =>
        setScopes((current) => settleDraft(current, operationId, status, props.context.projectId))
      }
    />
  );
}

function GraphProjectScope(props: CharacterGraphPanelProps & DraftProps) {
  const { context, layout, commands, onRefreshLayout } = props;
  const participantId = useId();
  const [localLayout, setLocalLayout] = useState<LocalLayout>(() => {
    try {
      return { canonical: initialLayout(context, layout), delta: {}, needsRebase: false };
    } catch {
      return {
        canonical: initialLayout(context),
        delta: {},
        needsRebase: false,
        issue: 'layoutReadFailed',
      };
    }
  });
  const [layoutRefreshing, setLayoutRefreshing] = useState(false);
  const alive = useRef(true);
  const discardedOnCloseRef = useRef(false);
  const flushingLayoutRef = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!layout || layout.projectId !== context.projectId) return;
    setLocalLayout((current) => {
      if (layout.revision <= current.canonical.revision) return current;
      try {
        return receiveCanonicalLayout(current, layout);
      } catch {
        return { ...current, issue: 'layoutReadFailed' };
      }
    });
  }, [layout, context.projectId]);
  const snapshot = useSyncExternalStore(
    commands?.subscribe ?? emptyCommandSubscribe,
    commands?.getSnapshot ?? emptyCommandSnapshot,
    emptyCommandSnapshot,
  );
  const scopeLayoutUnresolved = snapshot.layouts.some(
    (item) =>
      item.projectId === context.projectId &&
      ['pending', 'unknown', 'not-found'].includes(item.status),
  );
  const latestScope = {
    projectId: context.projectId,
    commands,
    localLayout,
    layoutRefreshing,
    layoutUnresolved: scopeLayoutUnresolved,
    demoReadOnly: Boolean(props.demoReadOnly),
    suspended: Boolean(props.suspended),
    newOperationId: props.newOperationId,
  };
  const latestScopeRef = useRef(latestScope);
  latestScopeRef.current = latestScope;
  useEffect(() => {
    discardedOnCloseRef.current = false;
    const flushScopeLayout = async (): Promise<boolean> => {
      const snap = latestScopeRef.current;
      if (snap.demoReadOnly) return true;
      const dirty = hasLayoutChanges(snap.localLayout.delta);
      if (!dirty) return !snap.layoutUnresolved;
      if (
        !snap.commands ||
        flushingLayoutRef.current ||
        snap.layoutRefreshing ||
        snap.layoutUnresolved ||
        snap.localLayout.needsRebase ||
        Boolean(snap.localLayout.issue)
      ) {
        return false;
      }
      flushingLayoutRef.current = true;
      try {
        const outcome = await snap.commands.saveLayout({
          operationId: snap.newOperationId(),
          projectId: snap.projectId,
          expectedLayoutRevision: snap.localLayout.canonical.revision,
          delta: snap.localLayout.delta,
        });
        return outcome.status === 'saved';
      } catch {
        return false;
      } finally {
        flushingLayoutRef.current = false;
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        void flushScopeLayout();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`character-graph:${participantId}`, {
      labelKey: 'characterGraph.title',
      prepare: async () => {
        const ok = await flushScopeLayout();
        if (!ok) throw new Error('character-graph-layout-unsaved');
      },
      discard: () => {
        discardedOnCloseRef.current = true;
      },
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      unregister();
      const snap = latestScopeRef.current;
      if (
        !discardedOnCloseRef.current &&
        !snap.demoReadOnly &&
        !snap.suspended &&
        snap.commands &&
        !flushingLayoutRef.current &&
        hasLayoutChanges(snap.localLayout.delta) &&
        !snap.layoutRefreshing &&
        !snap.layoutUnresolved &&
        !snap.localLayout.needsRebase &&
        !snap.localLayout.issue
      ) {
        void snap.commands
          .saveLayout({
            operationId: snap.newOperationId(),
            projectId: snap.projectId,
            expectedLayoutRevision: snap.localLayout.canonical.revision,
            delta: snap.localLayout.delta,
          })
          .catch(() => {});
      }
    };
  }, [participantId]);
  const processed = useRef(new Map<string, string>());
  useEffect(() => {
    const ids = new Set(snapshot.layouts.map((item) => item.operationId));
    for (const id of processed.current.keys()) if (!ids.has(id)) processed.current.delete(id);
    const receipts = [...snapshot.layouts]
      .filter((item) => item.projectId === context.projectId)
      .sort(
        (a, b) =>
          (a.status === 'saved' ? a.layoutRevision : Number.MAX_SAFE_INTEGER) -
          (b.status === 'saved' ? b.layoutRevision : Number.MAX_SAFE_INTEGER),
      );
    for (const item of receipts) {
      const version = `${item.status}:${'layoutRevision' in item ? item.layoutRevision : ''}`;
      if (processed.current.get(item.operationId) === version) continue;
      processed.current.set(item.operationId, version);
      if (item.status === 'saved')
        setLocalLayout((current) =>
          settleSavedLayout(current, item.expectedLayoutRevision, item.layoutRevision, item.delta),
        );
      if (item.status === 'conflict')
        setLocalLayout((current) => ({ ...current, needsRebase: true, issue: 'layoutConflict' }));
    }
  }, [snapshot, context.projectId]);
  const rebase = async () => {
    if (!onRefreshLayout || layoutRefreshing) return;
    setLayoutRefreshing(true);
    try {
      const canonical = await onRefreshLayout();
      if (alive.current)
        setLocalLayout((current) => {
          try {
            return receiveCanonicalLayout(current, canonical, true);
          } catch {
            return { ...current, issue: 'layoutReadFailed' };
          }
        });
    } catch {
      if (alive.current) setLocalLayout((current) => ({ ...current, issue: 'layoutReadFailed' }));
    } finally {
      if (alive.current) setLayoutRefreshing(false);
    }
  };
  return (
    <GraphWorkspace
      key={graphContextKey(context)}
      {...props}
      localLayout={localLayout}
      layoutRefreshing={layoutRefreshing}
      onRebaseLayout={rebase}
      onLayoutChange={(delta) =>
        setLocalLayout((current) => {
          try {
            return changeLocalLayout(current, delta);
          } catch {
            return { ...current, issue: 'layoutInvalid' };
          }
        })
      }
    />
  );
}

function GraphWorkspace(props: CharacterGraphPanelProps & DraftProps & LayoutProps) {
  const {
    context,
    options,
    producer,
    commands,
    navigation,
    engine,
    themeKey,
    t,
    onRefreshContext,
    onFocusChange,
  } = props;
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
  const [adding, setAdding] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [showGraph, setShowGraph] = useState(true);
  const [transitioning, setTransitioning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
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
      .filter((item) => item.status === 'applied' && item.originalOperationId)
      .map((item) => item.originalOperationId),
  );
  const undoable = [...operations]
    .reverse()
    .find(
      (item) =>
        item.status === 'applied' &&
        item.canUndo &&
        !item.originalOperationId &&
        !undone.has(item.operationId),
    );
  const currentCharacters =
    props.characterChoices.projectId === context.projectId ? props.characterChoices.characters : [];
  const focusCharacter = currentCharacters.find((item) => item.nodeId === focus);
  const refreshedRevision = useRef(context.semanticRevision);
  const refreshedLayoutRevision = useRef(props.localLayout.canonical.revision);
  const layoutUnresolved = commandSnapshot.layouts.some(
    (item) =>
      item.projectId === context.projectId &&
      ['pending', 'unknown', 'not-found'].includes(item.status),
  );
  const [layoutSaving, setLayoutSaving] = useState(false);
  const alive = useRef(true);
  const opener = useRef<HTMLElement | null>(null);
  const generation = useRef(0);
  const navigationAbort = useRef(new AbortController());
  const prevInitialFocus = useRef(props.initialFocusNodeId);
  const prevFocus = useRef(focus);
  const result =
    !transitioning && !refreshFailed && snapshot.status === 'ready' ? snapshot.result : undefined;
  const dualActive = Boolean(props.dualTrackActive);
  const dualSnapshot = dualActive ? (props.dualTrackSnapshot ?? null) : null;

  const actorClockById = useMemo(() => {
    const map = new Map<string, ActorAgendaClock>();
    for (const clock of props.actorClocks ?? []) map.set(clock.actorId, clock);
    return map;
  }, [props.actorClocks]);

  const nodeIdByActorId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of currentCharacters) map.set(item.card.id, item.nodeId);
    return map;
  }, [currentCharacters]);

  const actorIdByNodeId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of currentCharacters) map.set(item.nodeId, item.card.id);
    for (const node of result?.nodes ?? []) map.set(node.id, node.assetCardId);
    return map;
  }, [currentCharacters, result?.nodes]);

  const dualDiscrepancyByEdgeId = useMemo(() => {
    const map = new Map<string, DramaticDiscrepancy>();
    if (!dualSnapshot) return map;
    const byId = new Map(dualSnapshot.dramaticDiscrepancies.map((d) => [d.discrepancyId, d]));
    const byPair = new Map(
      dualSnapshot.dramaticDiscrepancies.map((d) => [`${d.fromActorId}\u0000${d.toActorId}`, d]),
    );
    for (const e of [...dualSnapshot.actualEdges, ...dualSnapshot.beliefEdges]) {
      const hit =
        (e.discrepancyId ? byId.get(e.discrepancyId) : undefined) ??
        byPair.get(`${e.fromActorId}\u0000${e.toActorId}`);
      if (hit) map.set(e.edgeId, hit);
    }
    return map;
  }, [dualSnapshot]);

  const dualAllEdges = useMemo<DualTrackGraphEdge[]>(() => {
    if (!dualSnapshot) return [];
    const out: DualTrackGraphEdge[] = [...dualSnapshot.actualEdges];
    const coveredPairs = new Set(
      dualSnapshot.actualEdges.map((e) => `${e.fromActorId}\u0000${e.toActorId}`),
    );
    const showDual =
      dualSnapshot.viewMode === 'observer_belief_diff' ||
      (dualSnapshot.viewMode === 'actual_with_undercurrent' &&
        (props.showObserverComparison ?? true));
    if (showDual) {
      for (const bEdge of dualSnapshot.beliefEdges) {
        if (!coveredPairs.has(`${bEdge.fromActorId}\u0000${bEdge.toActorId}`)) {
          out.push(bEdge);
        }
      }
    }
    return out;
  }, [dualSnapshot, props.showObserverComparison]);

  const dualQualifiedResult = useMemo<QualifiedGraphResult | undefined>(() => {
    if (!dualSnapshot) return undefined;
    const key = `dual:${dualSnapshot.projectId}:${dualSnapshot.viewMode}:${dualSnapshot.asOfEpisodeId ?? 'latest'}:${dualSnapshot.observerId ?? 'all'}`;
    const validRelTypes = new Set([
      'family',
      'alliance',
      'romance',
      'rivalry',
      'mentor',
      'secret',
      'debt',
      'organization',
      'custom',
    ]);
    const toRelType = (raw: string) =>
      (validRelTypes.has(raw) ? raw : 'custom') as GraphEdge['relationType'];
    return {
      requestId: key,
      context: {
        ...context,
        mode: dualSnapshot.viewMode === 'observer_belief_diff' ? 'belief' : 'history',
      },
      qualification: { kind: 'producer-qualified', contextKey: key },
      scope: { kind: 'local', focusNodeIds: focus ? [focus] : [], depth: 2 },
      completeness: 'complete',
      nodes: dualSnapshot.nodes.map((n) => ({
        id: nodeIdByActorId.get(n.actorId) ?? n.actorId,
        assetCardId: n.actorId,
        label: n.name,
        type: 'character',
        aliases: [],
        status: 'available',
        locked: Boolean(props.actorMetaById?.get(n.actorId)?.locked),
        qualificationKey: key,
        hasActiveAgendaClock: n.hasActiveClock,
        flipPressure: n.flipPressure,
      })),
      edges: dualAllEdges.map((e) => {
        const disc = dualDiscrepancyByEdgeId.get(e.edgeId);
        return {
          id: e.edgeId,
          from: nodeIdByActorId.get(e.fromActorId) ?? e.fromActorId,
          to: nodeIdByActorId.get(e.toActorId) ?? e.toActorId,
          relationType: toRelType(e.relationType),
          label: e.label ?? e.summary,
          polarity: e.polarity === 'complex' ? 'ambivalent' : e.polarity,
          sourceRefs: e.asOfEpisodeId ? [e.asOfEpisodeId] : [],
          locked: false,
          qualificationKey: key,
          domain: e.track === 'belief' ? 'belief' : e.track === 'history' ? 'history' : 'authored',
          actuality: 'established',
          evidenceState: disc ? 'conflicting' : 'supported',
          evidence: [],
          displayOrigin: e.displayOrigin,
          ...(disc ? { dramaticDiscrepancy: disc } : {}),
        };
      }),
      diagnostics: [],
      work: {
        visitedNodes: dualSnapshot.nodes.length,
        examinedEdges: dualAllEdges.length,
        sourceReads: 1,
      },
      dramaticDiscrepancies: dualSnapshot.dramaticDiscrepancies,
      undercurrentTickId: dualSnapshot.latestSimTickId,
    };
  }, [
    dualSnapshot,
    context,
    focus,
    nodeIdByActorId,
    props.actorMetaById,
    dualAllEdges,
    dualDiscrepancyByEdgeId,
  ]);

  const effectiveResult = dualActive ? dualQualifiedResult : result;
  const edge =
    (effectiveResult?.edges.find((item) => item.id === selected) as
      | DualTrackEnrichedEdge
      | undefined) ?? null;
  const visibleNodes = useMemo(
    () => (effectiveResult ? searchGraph(effectiveResult, search) : []),
    [effectiveResult, search],
  );
  const canvas = useMemo(() => {
    if (dualActive && dualSnapshot) {
      return projectDualBoardGraph(dualSnapshot, view, t, {
        showObserverComparison: props.showObserverComparison ?? true,
        nodeIdByActorId,
      });
    }
    return graphForCanvas(result, view, t);
  }, [dualActive, dualSnapshot, view, t, props.showObserverComparison, nodeIdByActorId, result]);
  const { storeBookTitle, storeAssetCards } = useAppStore(
    useShallow((s) => ({
      storeBookTitle: s.currentProject?.name,
      storeAssetCards: s.creativeFields.asset_cards,
    })),
  );
  const storeVisualAssets = useVisualStudioStore((s) => s.visualAssets);
  const showToast = useToastStore((s) => s.showToast);
  useVisualHostHydration({ projectId: context.projectId, projectPath: props.mediaProjectPath });
  const [posterExporting, setPosterExporting] = useState(false);
  const [posterNotice, setPosterNotice] = useState<string | null>(null);

  const effectiveAssetCards: readonly PolymorphicAvatarCardLike[] =
    props.assetCards ??
    (Array.isArray(storeAssetCards)
      ? (storeAssetCards as readonly PolymorphicAvatarCardLike[])
      : []);
  const effectiveVisualAssets = props.visualAssets ?? storeVisualAssets;
  const characterCardById = useMemo(() => {
    const map = new Map<string, PolymorphicAvatarCardLike>();
    for (const c of effectiveAssetCards) {
      if (c && c.type === 'character') map.set(c.id, c);
    }
    return map;
  }, [effectiveAssetCards]);

  const characterChoiceLabels = useMemo(() => {
    const subtitleFor = (cardId: string) =>
      props.actorMetaById?.get(cardId)?.subtitle ??
      buildCharacterGraphSubtitle(
        characterCardById.get(cardId) as Record<string, unknown> | undefined,
      );
    const unmapped =
      props.characterChoices.projectId === context.projectId
        ? (props.characterChoices.unmappedCharacters ?? [])
        : [];
    return buildCharacterChoiceLabelMap(
      [
        ...currentCharacters.map((item) => ({
          id: item.card.id,
          name: item.card.name,
          subtitle: subtitleFor(item.card.id),
        })),
        ...unmapped.map((card) => ({
          id: card.id,
          name: card.name,
          subtitle: subtitleFor(card.id),
        })),
      ],
      t,
    );
  }, [
    currentCharacters,
    props.characterChoices,
    context.projectId,
    props.actorMetaById,
    characterCardById,
    t,
  ]);

  const nodeActionLabels = useMemo(() => {
    const nodes = effectiveResult?.nodes ?? [];
    if (nodes.length === 0) return new Map<string, string>();
    return buildCharacterChoiceLabelMap(
      nodes.map((node) => ({
        id: node.id,
        name: node.label,
        subtitle:
          props.actorMetaById?.get(node.assetCardId)?.subtitle ??
          buildCharacterGraphSubtitle(
            characterCardById.get(node.assetCardId) as Record<string, unknown> | undefined,
          ),
      })),
      t,
    );
  }, [effectiveResult?.nodes, props.actorMetaById, characterCardById, t]);

  const effectiveAvatarMode: GraphContext['mode'] = dualActive
    ? dualSnapshot?.viewMode === 'observer_belief_diff'
      ? 'belief'
      : 'history'
    : context.mode;

  const effectivePovCharacterId = useMemo<string | null>(() => {
    if (props.povCharacterId !== undefined) return props.povCharacterId;
    if (dualActive && dualSnapshot?.observerId) return dualSnapshot.observerId;
    if (context.povRef && !['reader', 'omniscient', 'author', 'none'].includes(context.povRef)) {
      return context.povRef.startsWith('character:')
        ? context.povRef.slice('character:'.length)
        : context.povRef;
    }
    return null;
  }, [props.povCharacterId, dualActive, dualSnapshot?.observerId, context.povRef]);

  const effectiveAsOfEpisodeId = props.asOfEpisodeId ?? dualSnapshot?.asOfEpisodeId ?? undefined;

  const avatarResolutions = useMemo(() => {
    const map = new Map<string, ResolvedPolymorphicGraphAvatar>();
    for (const node of effectiveResult?.nodes ?? []) {
      const resolved = resolvePolymorphicGraphAvatar({
        projectPath: props.mediaProjectPath,
        mode: effectiveAvatarMode,
        node,
        card: characterCardById.get(node.assetCardId),
        visualAssets: effectiveVisualAssets,
        asOfEpisodeId: effectiveAsOfEpisodeId,
        orderedEpisodeIds: props.orderedEpisodeIds,
        povCharacterId: effectivePovCharacterId,
      });
      map.set(node.id, resolved);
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
    for (const [nodeId, resolved] of avatarResolutions.entries()) {
      if (resolved.url) images.set(nodeId, resolved.url);
    }
    return images;
  }, [avatarResolutions]);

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
      budget: BUDGET,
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
      const matched = currentCharacters.find((item) => item.nodeId === nextNodeId);
      const actorId = matched?.card.id ?? actorIdByNodeId.get(nextNodeId) ?? nextNodeId;
      prevFocus.current = nextNodeId;
      setInternalFocus(nextNodeId);
      setExpanded([]);
      setAdding(false);
      setSelected(null);
      setNotice(null);
      const meta = props.actorMetaById?.get(actorId);
      const hasChessProfile =
        Boolean(actorClockById.has(actorId)) ||
        meta?.tier === 'S' ||
        meta?.tier === 'A' ||
        Boolean(
          dualSnapshot?.nodes.find(
            (n) => n.actorId === actorId && (n.hasActiveClock || n.tier === 'S' || n.tier === 'A'),
          ),
        );
      if (dualActive && hasChessProfile) {
        setSelectedActorId(actorId);
      } else if (!dualActive) {
        setSelectedActorId(null);
      }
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
  const selectFocusCard = useCallback(
    (nextCardId: string) => {
      if (nextCardId.startsWith('node:')) return;
      const matched = nextCardId
        ? currentCharacters.find((item) => item.card.id === nextCardId)
        : undefined;
      const nextNodeId = matched?.nodeId ?? '';
      prevFocus.current = nextNodeId;
      setInternalFocus(nextNodeId);
      setExpanded([]);
      setAdding(false);
      setSelected(null);
      setSelectedActorId(null);
      setNotice(null);
      onFocusChange?.({ cardId: nextCardId, nodeId: nextNodeId });
    },
    [currentCharacters, onFocusChange],
  );

  const openActorChessDetail = useCallback((actorId: string) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAdding(false);
    setSelected(null);
    setSelectedActorId(actorId);
  }, []);

  const selectEdge = (id: string) => {
    if (!effectiveResult?.edges.some((item) => item.id === id)) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setAdding(false);
    setSelectedActorId(null);
    setSelected(id);
  };
  const closeDetail = () => {
    setAdding(false);
    setSelected(null);
    setSelectedActorId(null);
    if (opener.current?.isConnected) opener.current.focus();
  };
  const addRelationship = () => {
    if (!commands || context.mode !== 'authored' || !focusCharacter || !props.draftsAvailable)
      return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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
  };
  const undoLatest = async () => {
    if (!commands || context.mode !== 'authored' || !undoable || undoing || semanticUnresolved)
      return;
    setUndoing(true);
    setNotice(null);
    try {
      const operationId = props.newOperationId();
      const outcome = await commands.undo({
        operationId,
        originalOperationId: undoable.operationId,
        expectedSemanticRevision: context.semanticRevision,
        authority: { kind: 'user', actionId: operationId },
      });
      if (
        alive.current &&
        !commands.getSnapshot().operations.some((item) => item.operationId === operationId)
      )
        setNotice(
          outcome.status === 'applied'
            ? 'saved'
            : outcome.status === 'unknown'
              ? 'unknownResult'
              : outcome.status,
        );
    } catch {
      if (alive.current) setNotice('saveFailed');
    } finally {
      if (alive.current) setUndoing(false);
    }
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
      if (alive.current) setReload((value) => value + 1);
    } catch {
      if (alive.current) {
        setNotice(null);
        setRefreshFailed(true);
      }
    } finally {
      if (alive.current) setTransitioning(false);
    }
  }, [session, onRefreshContext]);
  useEffect(() => {
    const revision = Math.max(
      context.semanticRevision,
      ...commandSnapshot.operations
        .filter((item) => item.projectId === context.projectId && item.status === 'applied')
        .map((item) => item.semanticRevision ?? 0),
    );
    if (revision <= refreshedRevision.current) return;
    refreshedRevision.current = revision;
    void refresh();
  }, [commandSnapshot, context.projectId, context.semanticRevision, refresh]);
  const detailDrawerOpen = adding || Boolean(selected) || Boolean(selectedActorId);
  useEffect(() => {
    if (dualActive || context.mode !== 'authored' || semanticUnresolved || detailDrawerOpen) return;
    const savedLayoutRevision = Math.max(
      refreshedLayoutRevision.current,
      ...commandSnapshot.layouts
        .filter(
          (item): item is Extract<typeof item, { status: 'saved' }> =>
            item.projectId === context.projectId && item.status === 'saved',
        )
        .map((item) => item.layoutRevision),
    );
    if (savedLayoutRevision <= refreshedLayoutRevision.current) return;
    refreshedLayoutRevision.current = savedLayoutRevision;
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
  const contextSelect = (
    key: 'horizonRef' | 'storyTimeRef' | 'povRef',
    label: string,
    choices: GraphContextOptions[keyof GraphContextOptions],
  ) => (
    <Field className="closure-character-graph__field" size="small" label={t(label)}>
      <Select
        size="small"
        value={context[key]}
        disabled={transitioning}
        onChange={(_, data) => {
          if (choices.some((option) => option.value === data.value))
            void changeContext({ ...context, [key]: data.value });
        }}
      >
        {!choices.some((option) => option.value === context[key]) && (
          <option value={context[key]}>{t('unknown')}</option>
        )}
        {choices.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </Select>
    </Field>
  );
  const toggleExpand = (id: string) => {
    if (expanded.includes(id)) setExpanded((items) => items.filter((item) => item !== id));
    else if (expanded.length >= MAX_ANCHORS - 1) setNotice('anchorLimit');
    else {
      setNotice(null);
      setExpanded((items) => [...items, id]);
    }
  };
  const openCard = async (id: string) => {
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
      if (!alive.current) return;
      if (!commands.getSnapshot().layouts.some((item) => item.operationId === operationId))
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
    ) {
      return;
    }
    const timer = setTimeout(() => {
      void savePositionsRef.current();
    }, GRAPH_LAYOUT_AUTOSAVE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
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
  const doExport = async () => {
    if (!effectiveResult || !props.exportPort) return;
    const stamp = generation.current;
    try {
      const payload = exportGraphProjection(effectiveResult, view);
      const status = await props.exportPort.save(
        typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      );
      if (alive.current && generation.current === stamp && status === 'saved')
        setNotice('exported');
    } catch {
      if (alive.current && generation.current === stamp) setNotice('exportFailed');
    }
  };

  const doExportPosterPack = async () => {
    if (!effectiveResult || posterExporting) return;
    setPosterExporting(true);
    setPosterNotice(null);
    try {
      const slots: PosterPackAvatarSlot[] = effectiveResult.nodes
        .filter((n) => n.type === 'character')
        .map((node) => {
          const res = avatarResolutions.get(node.id);
          const suppressed =
            !res || res.sourceKind === 'suppressed_spoiler' || res.sourceKind === 'text_only';
          const avatarMode: PosterPackAvatarSlot['avatarMode'] = suppressed
            ? 'text_only'
            : res.sourceKind === 'belief_disguise'
              ? 'belief_disguise'
              : res.sourceKind === 'history_stage'
                ? 'history_stage'
                : 'authored';
          return {
            subjectId: node.assetCardId,
            label: res?.maskedForPov && res.maskLabel ? res.maskLabel : node.label,
            assetId: suppressed ? null : (res.assetId ?? null),
            relativePath: suppressed ? null : (res.relativePath ?? null),
            sha256: suppressed ? null : (res.sha256 ?? null),
            avatarMode,
            ...(res?.stageId ? { stageId: res.stageId } : {}),
            ...(res?.personaId ? { personaId: res.personaId } : {}),
            ...(res?.maskedForPov ? { maskedForPov: true } : {}),
          };
        });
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
        slots,
        povCharacterId: effectivePovCharacterId,
      });
      if (!alive.current) return;
      if (out.ok) {
        const msg = t('poster.exportSuccess', {
          count: out.data.avatarSlots.length,
          redacted: out.data.redactedSecretCount,
        });
        setPosterNotice(msg);
        showToast(msg, 'success');
      } else {
        const msg = t('poster.exportFailed', { error: out.error });
        setPosterNotice(msg);
        showToast(msg, 'warning');
      }
    } finally {
      if (alive.current) setPosterExporting(false);
    }
  };
  const nodeName = (id: string) =>
    effectiveResult?.nodes.find((node) => node.id === id)?.label ?? id;
  const resolveActorName = useCallback(
    (actorId: string) =>
      dualSnapshot?.nodes.find((n) => n.actorId === actorId)?.name ??
      currentCharacters.find((c) => c.card.id === actorId)?.card.name ??
      effectiveResult?.nodes.find((n) => n.assetCardId === actorId || n.id === actorId)?.label ??
      actorId,
    [dualSnapshot, currentCharacters, effectiveResult],
  );
  const observerName = dualSnapshot?.observerId
    ? resolveActorName(dualSnapshot.observerId)
    : undefined;
  const focusSelectValue = focusCharacter ? focusCharacter.card.id : focus ? `node:${focus}` : '';
  const emptyFocusKey = props.focusCardId
    ? 'currentCharactersUnavailable'
    : currentCharacters.length || !onFocusChange
      ? 'chooseFocus'
      : 'emptyPeople';

  const selectedActorNode = selectedActorId
    ? dualSnapshot?.nodes.find((n) => n.actorId === selectedActorId)
    : undefined;
  const selectedActorClock = selectedActorId ? actorClockById.get(selectedActorId) : undefined;
  const selectedActorMeta = selectedActorId ? props.actorMetaById?.get(selectedActorId) : undefined;
  const selectedActorDiscrepancies = useMemo(() => {
    if (!selectedActorId || !dualSnapshot) return [];
    return dualSnapshot.dramaticDiscrepancies.filter(
      (d) => d.fromActorId === selectedActorId || d.toActorId === selectedActorId,
    );
  }, [selectedActorId, dualSnapshot]);
  const selectedActorEdges = useMemo(() => {
    if (!selectedActorId) return [];
    return dualAllEdges.filter(
      (e) => e.fromActorId === selectedActorId || e.toActorId === selectedActorId,
    );
  }, [selectedActorId, dualAllEdges]);

  if (props.suspended) return null;
  return (
    <PanelShell className="closure-character-graph" surface="chrome">
      <PanelHeader
        title={t('title')}
        maxVisibleActions={4}
        extra={
          <div className="closure-character-graph__header-extra">
            <TabList
              className="closure-character-graph__header-tabs"
              size="small"
              selectedValue={showGraph ? 'graph' : 'list'}
              onTabSelect={(_, data) => setShowGraph(data.value === 'graph')}
            >
              <Tab value="graph">{t('graph')}</Tab>
              <Tab value="list">{t('list')}</Tab>
            </TabList>
            {!props.demoReadOnly && !dualActive && context.mode === 'authored' && (
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="add" />}
                disabled={
                  !commands || !focusCharacter || !props.draftsAvailable || semanticUnresolved
                }
                onClick={addRelationship}
              >
                {t(props.addition ? 'resumeRelationshipDraft' : 'addRelationship')}
              </Button>
            )}
            <Button
              size="small"
              appearance="secondary"
              className="closure-character-graph__poster-btn"
              icon={<FluentIcon name="image" />}
              data-testid="export-character-poster-btn"
              disabled={!effectiveResult || posterExporting}
              onClick={() => {
                void doExportPosterPack();
              }}
            >
              {posterExporting ? t('poster.exportingBtn') : t('poster.exportBtn')}
            </Button>
            {props.headerExtraEnd}
          </div>
        }
        actions={[
          ...(!props.demoReadOnly && !dualActive && context.mode === 'authored'
            ? [
                {
                  key: 'undo',
                  label: t('undo'),
                  icon: <FluentIcon name="undo" />,
                  disabled: !commands || !undoable || undoing || semanticUnresolved,
                  onClick: () => {
                    void undoLatest();
                  },
                },
              ]
            : []),
          ...(!props.demoReadOnly
            ? [
                {
                  key: 'save-view',
                  label: t('layoutSave'),
                  icon: <FluentIcon name="save" />,
                  disabled:
                    !commands ||
                    !layoutDirty ||
                    layoutSaving ||
                    props.layoutRefreshing ||
                    layoutUnresolved ||
                    props.localLayout.needsRebase,
                  onClick: () => {
                    void savePositions();
                  },
                },
              ]
            : []),
          {
            key: 'refresh',
            label: t('refresh'),
            icon: <FluentIcon name="refresh" />,
            disabled: transitioning || Boolean(props.dualTrackLoading),
            onClick: () => {
              void refresh();
            },
          },
          {
            key: 'export',
            label: t('export'),
            icon: <FluentIcon name="download" />,
            disabled: !effectiveResult || !props.exportPort,
            onClick: () => {
              void doExport();
            },
          },
        ]}
      />
      <PanelToolbar className="closure-character-graph__toolbar">
        {props.contextControls ?? (
          <>
            <Field className="closure-character-graph__field" size="small" label={t('mode')}>
              <Select
                size="small"
                value={context.mode}
                disabled={transitioning}
                onChange={(_, data) => {
                  if (
                    data.value === 'authored' ||
                    data.value === 'history' ||
                    data.value === 'belief'
                  )
                    void changeContext({ ...context, mode: data.value });
                }}
              >
                {(['authored', 'history', 'belief'] as const).map((mode) => (
                  <option key={mode} value={mode}>
                    {t(`modes.${mode}`)}
                  </option>
                ))}
              </Select>
            </Field>
            {contextSelect('horizonRef', 'horizon', options.horizons)}
            {contextSelect('storyTimeRef', 'time', options.times)}
            {contextSelect('povRef', 'viewpoint', options.viewpoints)}
          </>
        )}
        <Field
          className="closure-character-graph__field closure-character-graph__field--focus"
          size="small"
          label={t('focus')}
        >
          <Select
            size="small"
            value={focusSelectValue}
            disabled={transitioning}
            onChange={(_, data) => selectFocusCard(data.value)}
          >
            <option value="">{t('chooseFocus')}</option>
            {!focusCharacter && focus && <option value={`node:${focus}`}>{nodeName(focus)}</option>}
            {currentCharacters.map((item) => (
              <option key={item.nodeId} value={item.card.id}>
                {characterChoiceLabels.get(item.card.id) ?? item.card.name}
              </option>
            ))}
          </Select>
        </Field>
        <Input
          className="closure-character-graph__search"
          size="small"
          contentBefore={<FluentIcon name="search" />}
          value={search}
          maxLength={2048}
          disabled={!effectiveResult}
          aria-label={t('search')}
          placeholder={t('search')}
          onChange={(_, data) => setSearch(data.value.slice(0, 2048))}
        />
      </PanelToolbar>
      {props.workspaceNotices}
      {posterNotice && (
        <MessageBar intent="info" layout="multiline" data-testid="character-poster-notice">
          <MessageBarBody>{posterNotice}</MessageBarBody>
        </MessageBar>
      )}
      {notice && (
        <MessageBar intent="info" layout="multiline">
          <MessageBarBody>{t(notice)}</MessageBarBody>
        </MessageBar>
      )}
      {commands && <GraphRecovery commands={commands} projectId={context.projectId} t={t} />}
      {(!props.draftsAvailable || Object.keys(props.drafts).length >= MAX_EDGE_DRAFTS) && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
            {t('draftCapacity')}
            <Button size="small" onClick={props.onDiscardDrafts}>
              {t('discardRetainedDrafts')}
            </Button>
          </MessageBarBody>
        </MessageBar>
      )}
      {props.localLayout.issue && (
        <p className="closure-character-graph__status" role="status">
          {t(props.localLayout.issue)}
        </p>
      )}
      {props.localLayout.needsRebase && (
        <MessageBar intent="warning" layout="multiline">
          <MessageBarBody>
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
          </MessageBarBody>
        </MessageBar>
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
        <PanelEmpty title={t(emptyFocusKey)} decorated={false} />
      ) : effectiveResult ? (
        <div className="closure-character-graph__workspace closure-detail-host">
          <nav className="closure-character-graph__people" aria-label={t('people')}>
            <PanelBody>
              {search && <p className="closure-character-graph__hint">{t('searchScope')}</p>}
              {visibleNodes.length === 0 ? (
                <PanelEmpty title={t(search ? 'noMatches' : 'emptyPeople')} decorated={false} />
              ) : (
                visibleNodes.map((node) => {
                  const isFocused =
                    focus === node.id || (dualActive && selectedActorId === node.assetCardId);
                  const isExpanded = expanded.includes(node.id);
                  const isHidden = view.hiddenNodeIds.includes(node.id);
                  const isCollapsed = view.collapsedNodeIds.includes(node.id);
                  const expandAction = t(isExpanded ? 'collapse' : 'expand');
                  const visibilityAction = t(isHidden ? 'showInCanvas' : 'hideInCanvas');
                  const foldAction = t(isCollapsed ? 'unfoldInCanvas' : 'foldInCanvas');
                  const actorClock = actorClockById.get(node.assetCardId);
                  const actorMeta = props.actorMetaById?.get(node.assetCardId);
                  const rawCard = characterCardById.get(node.assetCardId) as
                    | Record<string, unknown>
                    | undefined;
                  const characterSubtitle =
                    actorMeta?.subtitle ?? buildCharacterGraphSubtitle(rawCard);
                  const dualNode = dualSnapshot?.nodes.find((n) => n.actorId === node.assetCardId);
                  const tier = actorClock?.tier ?? dualNode?.tier ?? actorMeta?.tier;
                  const isCoreActor = tier === 'S' || tier === 'A' || Boolean(actorClock);
                  const pressure =
                    actorClock?.flipThreshold.currentPressure ?? dualNode?.flipPressure;
                  const nearFlip =
                    pressure !== undefined && pressure >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD;
                  const discCount = dualSnapshot
                    ? dualSnapshot.dramaticDiscrepancies.filter(
                        (d) =>
                          d.fromActorId === node.assetCardId || d.toActorId === node.assetCardId,
                      ).length
                    : 0;
                  const rowDesc = dualActive
                    ? [
                        discCount > 0
                          ? t('chessDetail.discrepancyCount', { count: discCount })
                          : null,
                        pressure !== undefined
                          ? t('chessDetail.agendaProgressShort', { pct: Math.round(pressure) })
                          : null,
                        !discCount && pressure === undefined
                          ? (characterSubtitle ?? t(`node.${node.status}`))
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    : node.status !== 'available'
                      ? t(`node.${node.status}`)
                      : (characterSubtitle ?? t(`node.${node.status}`));
                  const avatarRes = avatarResolutions.get(node.id);
                  const hasAvatarWidget = Boolean(
                    avatarRes && (avatarRes.url || avatarRes.sourceKind === 'suppressed_spoiler'),
                  );
                  const actionTargetLabel = nodeActionLabels.get(node.id) ?? node.label;
                  return (
                    <div
                      key={node.id}
                      className="closure-character-graph__person"
                      data-selected={isFocused ? 'true' : undefined}
                    >
                      <PanelRow
                        as="button"
                        className="closure-character-graph__person-row"
                        selected={isFocused}
                        aria-pressed={isFocused}
                        icon={
                          hasAvatarWidget ? (
                            <GraphAvatar
                              key={`${avatarRes?.assetId ?? node.avatar?.assetId ?? 'suppressed'}:${avatarRes?.sourceKind}:${node.avatar?.version ?? 0}:${node.avatar?.useRevision ?? 0}`}
                              src={avatarRes?.url}
                              maskedForPov={avatarRes?.maskedForPov}
                              maskLabel={avatarRes?.maskLabel}
                              suppressedSpoiler={avatarRes?.sourceKind === 'suppressed_spoiler'}
                            />
                          ) : undefined
                        }
                        description={rowDesc}
                        onClick={() => selectFocusNode(node.id)}
                      >
                        <span className="closure-character-graph__person-name-wrap">
                          {(tier === 'S' || tier === 'A') && (
                            <span className={`closure-character-graph__tier-mini is-${tier}`}>
                              {tier}
                            </span>
                          )}
                          <span className="closure-character-graph__person-name">{node.label}</span>
                          {(nearFlip || discCount > 0) && (
                            <span
                              className={`closure-character-graph__static-dot${nearFlip ? ' is-flip' : ' is-tension'}`}
                              aria-hidden="true"
                            />
                          )}
                        </span>
                      </PanelRow>
                      <div className="closure-character-graph__person-tools">
                        {isCoreActor && (
                          <PanelHeaderAction
                            icon={<FluentIcon name="history" />}
                            label={t('chessDetail.openActorDetail')}
                            data-open-actor-chess={node.assetCardId}
                            onClick={() => openActorChessDetail(node.assetCardId)}
                          />
                        )}
                        <PanelHeaderAction
                          icon={<FluentIcon name="openInNew" />}
                          disabled={node.status !== 'available'}
                          label={formatCharacterActionLabel(
                            t('openCharacter'),
                            actionTargetLabel,
                            t,
                          )}
                          onClick={() => {
                            if (dualActive && props.onOpenActorCardDirect) {
                              props.onOpenActorCardDirect(node.assetCardId);
                            } else {
                              void openCard(node.assetCardId);
                            }
                          }}
                        />
                        <Menu positioning="below-end">
                          <MenuTrigger disableButtonEnhancement>
                            <PanelHeaderAction
                              icon={<FluentIcon name="more" />}
                              label={formatCharacterActionLabel(
                                t('moreActions'),
                                actionTargetLabel,
                                t,
                              )}
                            />
                          </MenuTrigger>
                          <MenuPopover>
                            <MenuList>
                              {!dualActive && (
                                <MenuItem
                                  disabled={isFocused}
                                  onClick={() => toggleExpand(node.id)}
                                >
                                  {expandAction}
                                </MenuItem>
                              )}
                              <MenuItem
                                onClick={() =>
                                  props.onLayoutChange({
                                    hiddenNodeIds: isHidden
                                      ? { add: [], remove: [node.id] }
                                      : { add: [node.id], remove: [] },
                                  })
                                }
                              >
                                {visibilityAction}
                              </MenuItem>
                              <MenuItem
                                onClick={() =>
                                  props.onLayoutChange({
                                    collapsedNodeIds: isCollapsed
                                      ? { add: [], remove: [node.id] }
                                      : { add: [node.id], remove: [] },
                                  })
                                }
                              >
                                {foldAction}
                              </MenuItem>
                            </MenuList>
                          </MenuPopover>
                        </Menu>
                      </div>
                    </div>
                  );
                })
              )}
            </PanelBody>
          </nav>
          <section className="closure-character-graph__main" aria-label={t('relationships')}>
            <PanelBody
              className="closure-character-graph__results"
              stateKey={showGraph ? 'graph' : 'list'}
            >
              <div className="closure-character-graph__meta-bar">
                <span className="closure-character-graph__status" role="status">
                  {t(effectiveResult.completeness)}
                </span>
                {layoutDirty && (
                  <span className="closure-character-graph__status" role="status">
                    {t('layoutDirty')}
                  </span>
                )}
                {selected && !edge && (
                  <span className="closure-character-graph__status" role="status">
                    {t('selectionGone')}
                  </span>
                )}
                {dualActive && (
                  <div
                    className="closure-character-graph__legend"
                    aria-label={t('boardModes.legendTitle')}
                  >
                    <span className="closure-character-graph__legend-item is-actual">
                      {t('boardModes.legendActual')}
                    </span>
                    <span className="closure-character-graph__legend-item is-belief">
                      {t('boardModes.legendBelief')}
                    </span>
                    <span className="closure-character-graph__legend-item is-undercurrent">
                      {t('boardModes.legendUndercurrent')}
                    </span>
                  </div>
                )}
              </div>
              {showGraph && (
                <Suspense fallback={<PanelLoading label={t('loading')} />}>
                  <GraphCanvas
                    graph={canvas}
                    avatars={avatars}
                    positions={view.positions}
                    viewport={dualActive ? undefined : view.viewport}
                    autoFitKey={
                      dualActive && dualSnapshot
                        ? `dual:${dualSnapshot.viewMode}:${dualSnapshot.asOfEpisodeId ?? 'latest'}:${dualSnapshot.observerId ?? 'all'}:${canvas.nodes.length}:${canvas.edges.length}`
                        : !layoutDirty &&
                            Object.keys(view.positions).length === 0 &&
                            view.viewport.x === 0 &&
                            view.viewport.y === 0 &&
                            view.viewport.zoom === 1 &&
                            canvas.nodes.length > 0
                          ? `fresh:${effectiveResult.context.projectId}:${canvas.nodes.length}`
                          : undefined
                    }
                    factory={engine}
                    themeKey={themeKey}
                    t={t}
                    callbacks={{
                      selectNode: (id) => selectFocusNode(id),
                      selectEdge,
                      moveNode: (id, position) =>
                        props.onLayoutChange({
                          positions: { [id]: { ...position, pinned: true } },
                        }),
                      moveViewport: (viewport) => props.onLayoutChange({ viewport }),
                    }}
                  />
                </Suspense>
              )}
              {effectiveResult.edges.length === 0 ? (
                <PanelEmpty
                  title={t(
                    effectiveResult.completeness === 'complete'
                      ? 'emptyRelations'
                      : effectiveResult.completeness,
                  )}
                  decorated={false}
                />
              ) : (
                <ul className="closure-character-graph__relations" aria-label={t('relationships')}>
                  {effectiveResult.edges.map((rawItem) => {
                    const item = rawItem as DualTrackEnrichedEdge;
                    const disc = item.dramaticDiscrepancy;
                    const badge = disc ? resolveDiscrepancyBadge(disc.kind, t) : null;
                    return (
                      <li key={item.id}>
                        <PanelRow
                          as="button"
                          selected={selected === item.id}
                          aria-pressed={selected === item.id}
                          onClick={() => selectEdge(item.id)}
                          description={`${t(`domain.${item.domain}`)} · ${t(`actualities.${item.actuality}`)} · ${t(`evidenceState.${item.evidenceState}`)}`}
                        >
                          <span className="closure-character-graph__rel-title-row">
                            <span>
                              {t('detailPair', {
                                first: t('endpoint', {
                                  from: nodeName(item.from),
                                  to: nodeName(item.to),
                                }),
                                second: item.label || t(`relation.${item.relationType}`),
                              })}
                            </span>
                            {badge && disc && (
                              <span
                                className={`closure-character-graph__discrepancy-badge is-${disc.kind}`}
                                data-list-discrepancy={disc.kind}
                              >
                                {badge}
                              </span>
                            )}
                            {item.displayOrigin === 'undercurrent' && (
                              <span className="closure-character-graph__origin-pill is-undercurrent">
                                {t('divergence.undercurrentOrigin')}
                              </span>
                            )}
                          </span>
                        </PanelRow>
                      </li>
                    );
                  })}
                </ul>
              )}
              {effectiveResult.diagnostics.length > 0 && (
                <PanelSection title={t('diagnostics')} defaultOpen={false}>
                  <ul>
                    {effectiveResult.diagnostics.map((item, index) => {
                      const message =
                        item.code === 'orphan-endpoint'
                          ? t('orphanEndpoint')
                          : ['missing-card', 'ambiguous', 'deprecated'].includes(item.code)
                            ? t(`node.${item.code}`)
                            : item.message;
                      const identity = item.nodeId ?? item.edgeId;
                      return (
                        <li key={index}>
                          {identity
                            ? t('detailPair', { first: message, second: identity })
                            : message}
                        </li>
                      );
                    })}
                  </ul>
                </PanelSection>
              )}
              {!dualActive && (
                <RelationshipPath
                  result={effectiveResult}
                  focus={focus}
                  t={t}
                  onSelectEdge={selectEdge}
                />
              )}
            </PanelBody>
            <PanelFooter>
              {t('scope', {
                nodes: effectiveResult.nodes.length,
                edges: effectiveResult.edges.length,
              })}
            </PanelFooter>
          </section>
          {adding && props.addition && commands && !dualActive && context.mode === 'authored' && (
            <AddRelationshipForm
              key={props.addition.edgeId}
              context={effectiveResult.context}
              characters={props.characterChoices}
              characterChoiceLabels={characterChoiceLabels}
              commands={commands}
              draft={props.addition}
              submissionId={props.addSubmissionId}
              onDraft={props.onAdditionDraft}
              onSubmit={props.onAdditionSubmit}
              onSubmissionResult={props.onSubmissionResult}
              onClose={closeDetail}
              onRefresh={refresh}
              newOperationId={props.newOperationId}
              t={t}
            />
          )}
          {!adding && edge && (
            <RelationshipDetail
              key={edge.id}
              edge={edge}
              result={effectiveResult}
              commands={dualActive ? undefined : commands}
              navigation={navigation}
              t={t}
              draft={Object.hasOwn(props.drafts, edge.id) ? props.drafts[edge.id] : {}}
              canRetainDraft={
                props.draftsAvailable &&
                (Object.hasOwn(props.drafts, edge.id) ||
                  Object.keys(props.drafts).length < MAX_EDGE_DRAFTS)
              }
              onDraft={(value) => props.onDraft(edge.id, value)}
              onSubmit={(operationId, patch) => props.onSubmit(edge.id, operationId, patch)}
              onSubmissionResult={props.onSubmissionResult}
              discrepancy={edge.dramaticDiscrepancy}
              observerName={observerName}
              displayOrigin={edge.displayOrigin}
              onClose={closeDetail}
              onRefresh={refresh}
              newOperationId={props.newOperationId}
            />
          )}
          {!adding && !edge && selectedActorId && (
            <ActorChessDetail
              key={selectedActorId}
              actorId={selectedActorId}
              actorName={resolveActorName(selectedActorId)}
              tier={selectedActorClock?.tier ?? selectedActorNode?.tier ?? selectedActorMeta?.tier}
              clock={selectedActorClock}
              recentMoves={selectedActorNode?.recentMoves}
              blueprint={selectedActorMeta?.blueprint}
              discrepancies={selectedActorDiscrepancies}
              relatedEdges={selectedActorEdges}
              resolveActorName={resolveActorName}
              resolveEpisodeLabel={props.resolveEpisodeLabel ?? (() => null)}
              isLocked={Boolean(selectedActorMeta?.locked)}
              onOpenCard={(id) => {
                if (props.onOpenActorCardDirect) props.onOpenActorCardDirect(id);
                else void openCard(id);
              }}
              onSelectEdge={selectEdge}
              onOverrideClock={
                selectedActorClock && props.onOverrideActorClock
                  ? (action) => props.onOverrideActorClock!(selectedActorClock.clockId, action)
                  : undefined
              }
              onClose={closeDetail}
              t={t}
            />
          )}
        </div>
      ) : (
        <PanelLoading label={t('loading')} />
      )}
    </PanelShell>
  );
}

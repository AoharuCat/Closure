/**
 * 八类设定卡关系作者编辑控制器（`card-relations` 表面）。
 * 写入口：`applyCardRelation` / `undoCardRelation` / `reconcileCardRelation`；读入口：`readCardRelations`。
 * 不写回 `card.relationships`；`unknown` 结果保留原 `operationId` 等待显式 reconcile。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { AssetCard, RelationshipGraph } from '@closure/shared-contracts';
import type {
  CardRelationCommand,
  CardRelationUndoCommand,
  GraphContext,
  GraphReconcileResult,
  GraphWriteResult,
} from '@closure/shared-contracts/contracts/character-graph';
import type { CardRelationsReadResult } from '@closure/shared-contracts/contracts/character-graph-bridge';

type RelationshipEdge = RelationshipGraph['edges'][number];

export type ReadyCardRelationsSnapshot = Extract<CardRelationsReadResult, { status: 'ready' }>;
import { randomUUID } from '../../shared/util/id';
import { registerProjectReset } from '../../shared/store/resetRegistry';
import type {
  ProjectedRelationshipEdge,
  RelationshipActuality,
  RelationshipAssertionKind,
  RelationshipDirection,
} from './relationshipProjection';
import { getDesktopBridge } from '../../shared/api/callDesktop';

export const RELATION_TYPE_OPTIONS: ReadonlyArray<RelationshipEdge['relationType']> = [
  'family',
  'alliance',
  'romance',
  'rivalry',
  'mentor',
  'secret',
  'debt',
  'organization',
  'custom',
];
export const ACTUALITY_OPTIONS: ReadonlyArray<RelationshipActuality> = [
  'established',
  'planned',
  'unknown',
];
export const DIRECTION_OPTIONS: ReadonlyArray<RelationshipDirection> = [
  'directed',
  'symmetric',
  'unknown',
];
export const ASSERTION_KIND_OPTIONS: ReadonlyArray<RelationshipAssertionKind> = [
  'objective',
  'subjective',
  'unknown',
];

export interface CardRelationDraft {
  orientation: 'outbound' | 'inbound';
  targetCardId: string;
  relationType: RelationshipEdge['relationType'];
  originalRelationType: string;
  label: string;
  actuality: RelationshipActuality;
  direction: RelationshipDirection;
  assertionKind: RelationshipAssertionKind;
  perspectiveCardId: string;
}

export interface CardRelationEditDraft {
  edgeId: string;
  relationType: RelationshipEdge['relationType'];
  originalRelationType: string;
  label: string;
  actuality: RelationshipActuality;
  direction: RelationshipDirection;
  assertionKind: RelationshipAssertionKind;
  perspectiveCardId: string;
}

export interface UnresolvedCardRelationOperation {
  operationId: string;
  projectId: string;
  command: CardRelationCommand | CardRelationUndoCommand;
  status: 'pending' | 'unknown' | 'not-found';
  message?: string;
}

export interface CardRelationUndoRecord {
  originalOperationId: string;
  undoToken: string;
  semanticRevision: number;
}

export interface CardRelationNotice {
  kind: 'applied' | 'conflict' | 'rejected' | 'unknown' | 'not-found' | 'error';
  message?: string;
}

export interface CardRelationsDesktopBridge {
  readCardRelations: (input: {
    projectId: string;
    requestId: string;
  }) => Promise<CardRelationsReadResult>;
  applyCardRelation: (command: CardRelationCommand) => Promise<GraphWriteResult>;
  undoCardRelation: (command: CardRelationUndoCommand) => Promise<GraphWriteResult>;
  reconcileCardRelation: (input: {
    projectId: string;
    operationId: string;
  }) => Promise<GraphReconcileResult>;
}

export function bindCardRelationsBridge(): CardRelationsDesktopBridge | null {
  const desktop = typeof window !== 'undefined' ? getDesktopBridge() : undefined;
  if (
    !desktop ||
    typeof desktop.characterGraph?.readCardRelations !== 'function' ||
    typeof desktop.characterGraph?.applyCardRelation !== 'function' ||
    typeof desktop.characterGraph?.undoCardRelation !== 'function' ||
    typeof desktop.characterGraph?.reconcileCardRelation !== 'function'
  ) {
    return null;
  }
  return {
    readCardRelations: (input) => desktop.characterGraph.readCardRelations(input),
    applyCardRelation: (command) => desktop.characterGraph.applyCardRelation(command),
    undoCardRelation: (command) => desktop.characterGraph.undoCardRelation(command),
    reconcileCardRelation: (input) => desktop.characterGraph.reconcileCardRelation(input),
  };
}

export function createDefaultAddRelationDraft(): CardRelationDraft {
  return {
    orientation: 'outbound',
    targetCardId: '',
    relationType: 'alliance',
    originalRelationType: '',
    label: '',
    actuality: 'established',
    direction: 'directed',
    assertionKind: 'objective',
    perspectiveCardId: '',
  };
}

export function createEditDraftFromEdge(edge: ProjectedRelationshipEdge): CardRelationEditDraft {
  const isStandard = (RELATION_TYPE_OPTIONS as readonly string[]).includes(edge.relationType);
  return {
    edgeId: edge.id,
    relationType: (isStandard ? edge.relationType : 'custom') as RelationshipEdge['relationType'],
    originalRelationType: edge.originalRelationType ?? (!isStandard ? edge.relationType : ''),
    label: edge.label ?? '',
    actuality: edge.actuality,
    direction: edge.direction,
    assertionKind: edge.assertionKind,
    perspectiveCardId: edge.perspectiveCardId ?? '',
  };
}

export function isCardLockedOrUnavailable(
  card:
    | Pick<AssetCard, 'status' | 'locked'>
    | ReadyCardRelationsSnapshot['cards'][number]
    | undefined,
): boolean {
  if (!card) return true;
  return card.locked === true || card.status === 'locked' || card.status === 'deprecated';
}

/** 判断当前卡片在 `card-relations` 快照下是否允许发起关系作者写操作。 */
export function canEditCardRelations(params: {
  readOnly?: boolean;
  card: Pick<AssetCard, 'id' | 'status' | 'locked'>;
  snapshot: CardRelationsReadResult | null;
  nodeMappingStatus: 'mapped' | 'unmapped' | 'ambiguous';
  busy: boolean;
  unresolved: UnresolvedCardRelationOperation | null;
}): { allowed: boolean; reason?: string } {
  const { readOnly, card, snapshot, nodeMappingStatus, busy, unresolved } = params;
  const deny = (reason: string) => ({ allowed: false as const, reason });
  if (readOnly) return deny('cards-locked');
  if (!snapshot) return deny('bridge-unavailable');
  if (snapshot.status !== 'ready') return deny(snapshot.reason);
  if (snapshot.fieldLocked) return deny('field-locked');
  if (snapshot.cardsLocked) return deny('cards-locked');
  if (isCardLockedOrUnavailable(card))
    return deny(card.status === 'deprecated' ? 'card-deprecated' : 'card-locked');
  const snapshotCard = snapshot.cards.find((c) => c.id === card.id);
  if (snapshotCard && isCardLockedOrUnavailable(snapshotCard))
    return deny(snapshotCard.status === 'deprecated' ? 'card-deprecated' : 'card-locked');
  const cardNodes = snapshot.graph.nodes.filter((n) => n.assetCardId === card.id);
  if (nodeMappingStatus === 'ambiguous' || cardNodes.length > 1)
    return deny('endpoint-node-mapping-ambiguous');
  if (cardNodes[0]?.locked) return deny('node-locked');
  if (unresolved) return deny(`unresolved-${unresolved.status}`);
  if (busy) return deny('busy');
  return { allowed: true };
}

/** 判断单条关系边是否允许更新或删除（含边锁、对端卡锁与主观视角卡锁）。 */
export function canEditCardRelationEdge(params: {
  baseCheck: { allowed: boolean; reason?: string };
  edge: ProjectedRelationshipEdge;
  snapshot: ReadyCardRelationsSnapshot | null;
}): { allowed: boolean; reason?: string } {
  const { baseCheck, edge, snapshot } = params;
  if (!baseCheck.allowed) return baseCheck;
  if (!snapshot) return { allowed: false, reason: 'bridge-unavailable' };
  if (edge.locked) return { allowed: false, reason: 'edge-locked' };
  if (edge.missingEndpoint || !edge.peerCardId) {
    return { allowed: false, reason: 'endpoint-missing' };
  }
  const peerCard = snapshot.cards.find((c) => c.id === edge.peerCardId);
  if (isCardLockedOrUnavailable(peerCard)) {
    return { allowed: false, reason: 'peer-card-locked' };
  }
  const peerNodes = snapshot.graph.nodes.filter((n) => n.assetCardId === edge.peerCardId);
  if (peerNodes.length !== 1 || peerNodes[0]!.locked) {
    return { allowed: false, reason: 'peer-node-locked' };
  }
  if (edge.perspectiveCardId) {
    const perspectiveCard = snapshot.cards.find((c) => c.id === edge.perspectiveCardId);
    if (isCardLockedOrUnavailable(perspectiveCard)) {
      return { allowed: false, reason: 'perspective-card-locked' };
    }
  }
  return { allowed: true };
}

/** 构造 `add-relation` 命令载荷（未设字段显式传 `null` 以删除可选键）。 */
export function buildAddRelationCommand(params: {
  context: GraphContext;
  currentCardId: string;
  draft: CardRelationDraft;
  operationId?: string;
  edgeId?: string;
}): CardRelationCommand {
  const { context, currentCardId, draft } = params;
  const operationId = params.operationId ?? randomUUID();
  const edgeId = params.edgeId ?? randomUUID();
  const fromCardId = draft.orientation === 'inbound' ? draft.targetCardId : currentCardId;
  const toCardId = draft.orientation === 'inbound' ? currentCardId : draft.targetCardId;
  const trimmedLabel = draft.label.trim();
  const trimmedOriginal = draft.originalRelationType.trim();
  const perspectiveCardId =
    draft.assertionKind === 'subjective' && draft.perspectiveCardId.trim().length > 0
      ? draft.perspectiveCardId.trim()
      : null;

  return {
    surface: 'card-relations',
    operationId,
    context,
    expectedSemanticRevision: context.semanticRevision,
    authority: { kind: 'user', actionId: operationId },
    delta: {
      op: 'add-relation',
      edgeId,
      fromCardId,
      toCardId,
      relation: {
        relationType: draft.relationType,
        label: trimmedLabel.length > 0 ? trimmedLabel : null,
        originalRelationType:
          draft.relationType === 'custom' && trimmedOriginal.length > 0 ? trimmedOriginal : null,
        actuality: draft.actuality,
        direction: draft.direction,
        assertionKind: draft.assertionKind,
        perspectiveCardId,
        strength: null,
        polarity: null,
        visibility: null,
      },
    },
  };
}

/**
 * 构造 `update-relation` 命令载荷，保留原有 `strength` / `polarity` / `visibility`（仅更新
 * 用户编辑的关系语义字段，同时显式携带 `direction` 与 `assertionKind` 防 Zod default 覆写）。
 */
export function buildUpdateRelationCommand(params: {
  context: GraphContext;
  draft: CardRelationEditDraft;
  existingGraphEdge?: RelationshipEdge;
  operationId?: string;
}): CardRelationCommand {
  const { context, draft, existingGraphEdge } = params;
  const operationId = params.operationId ?? randomUUID();
  const trimmedLabel = draft.label.trim();
  const trimmedOriginal = draft.originalRelationType.trim();
  const perspectiveCardId =
    draft.assertionKind === 'subjective' && draft.perspectiveCardId.trim().length > 0
      ? draft.perspectiveCardId.trim()
      : null;

  return {
    surface: 'card-relations',
    operationId,
    context,
    expectedSemanticRevision: context.semanticRevision,
    authority: { kind: 'user', actionId: operationId },
    delta: {
      op: 'update-relation',
      edgeId: draft.edgeId,
      patch: {
        relationType: draft.relationType,
        label: trimmedLabel.length > 0 ? trimmedLabel : null,
        originalRelationType:
          draft.relationType === 'custom' && trimmedOriginal.length > 0 ? trimmedOriginal : null,
        actuality: draft.actuality,
        direction: draft.direction,
        assertionKind: draft.assertionKind,
        perspectiveCardId,
        strength: existingGraphEdge?.strength ?? null,
        polarity: existingGraphEdge?.polarity ?? null,
        visibility: existingGraphEdge?.visibility ?? null,
      },
    },
  };
}

/**
 * 构造 `remove-relation` 命令载荷。
 */
export function buildRemoveRelationCommand(params: {
  context: GraphContext;
  edgeId: string;
  operationId?: string;
}): CardRelationCommand {
  const { context, edgeId } = params;
  const operationId = params.operationId ?? randomUUID();
  return {
    surface: 'card-relations',
    operationId,
    context,
    expectedSemanticRevision: context.semanticRevision,
    authority: { kind: 'user', actionId: operationId },
    delta: {
      op: 'remove-relation',
      edgeId,
    },
  };
}

/**
 * 构造 `undo` 命令载荷。
 */
export function buildUndoRelationCommand(params: {
  projectId: string;
  expectedSemanticRevision: number;
  undoRecord: CardRelationUndoRecord;
  operationId?: string;
}): CardRelationUndoCommand {
  const { projectId, expectedSemanticRevision, undoRecord } = params;
  const operationId = params.operationId ?? randomUUID();
  return {
    surface: 'card-relations',
    operationId,
    projectId,
    originalOperationId: undoRecord.originalOperationId,
    expectedSemanticRevision,
    authority: { kind: 'user', actionId: operationId },
    undoToken: undoRecord.undoToken,
  };
}

export interface CardRelationsControllerState {
  available: boolean;
  snapshot: CardRelationsReadResult | null;
  loading: boolean;
  busy: boolean;
  unresolved: UnresolvedCardRelationOperation | null;
  lastUndo: CardRelationUndoRecord | null;
  notice: CardRelationNotice | null;
  refresh: () => Promise<CardRelationsReadResult | null>;
  addRelation: (currentCardId: string, draft: CardRelationDraft) => Promise<boolean>;
  updateRelation: (draft: CardRelationEditDraft) => Promise<boolean>;
  removeRelation: (edgeId: string) => Promise<boolean>;
  undoLastRelation: () => Promise<boolean>;
  reconcilePending: () => Promise<void>;
  retryNotFound: () => Promise<void>;
  dismissNotFound: () => void;
  clearNotice: () => void;
}

type CachedRelationsEntry = {
  snapshot: ReadyCardRelationsSnapshot;
  version: string;
  bridgeFn: CardRelationsDesktopBridge['readCardRelations'];
};
const relationsSnapshotCache = new Map<string, CachedRelationsEntry>();
registerProjectReset(() => relationsSnapshotCache.clear());
const readCachedRelations = (
  projectId: string | undefined,
  bridge: CardRelationsDesktopBridge | null,
): CachedRelationsEntry | null => {
  if (!projectId || !bridge) return null;
  const hit = relationsSnapshotCache.get(projectId);
  return hit && hit.bridgeFn === bridge.readCardRelations ? hit : null;
};

export function useCardRelationsController(
  projectId: string | undefined,
  onApplied?: () => void,
  relationsVersion = '',
): CardRelationsControllerState {
  const [snapshot, setSnapshot] = useState<CardRelationsReadResult | null>(
    () => readCachedRelations(projectId, bindCardRelationsBridge())?.snapshot ?? null,
  );
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [unresolved, setUnresolved] = useState<UnresolvedCardRelationOperation | null>(null);
  const [lastUndo, setLastUndo] = useState<CardRelationUndoRecord | null>(null);
  const [notice, setNotice] = useState<CardRelationNotice | null>(null);

  const projectIdRef = useRef<string | undefined>(projectId);
  projectIdRef.current = projectId;
  const versionRef = useRef(relationsVersion);
  versionRef.current = relationsVersion;
  const readSeqRef = useRef(0);

  const refresh = useCallback(async (): Promise<CardRelationsReadResult | null> => {
    const activeProjectId = projectIdRef.current;
    const bridge = bindCardRelationsBridge();
    if (!activeProjectId || !bridge) {
      setSnapshot(null);
      return null;
    }
    const seq = ++readSeqRef.current;
    setLoading(true);
    try {
      const result = await bridge.readCardRelations({
        projectId: activeProjectId,
        requestId: randomUUID(),
      });
      if (
        seq !== readSeqRef.current ||
        projectIdRef.current !== activeProjectId ||
        result.projectId !== activeProjectId
      )
        return null;
      if (result.status === 'ready') {
        relationsSnapshotCache.set(activeProjectId, {
          snapshot: result,
          version: versionRef.current,
          bridgeFn: bridge.readCardRelations,
        });
      }
      setSnapshot(result);
      return result;
    } catch (error) {
      if (seq === readSeqRef.current && projectIdRef.current === activeProjectId) {
        setSnapshot({
          status: 'unavailable',
          projectId: activeProjectId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      return null;
    } finally {
      if (seq === readSeqRef.current) setLoading(false);
    }
  }, []);

  const prevVersionRef = useRef<{ projectId?: string; version: string }>({
    projectId,
    version: relationsVersion,
  });
  useEffect(() => {
    const bridge = bindCardRelationsBridge();
    const cached = readCachedRelations(projectId, bridge);
    prevVersionRef.current = { projectId, version: versionRef.current };
    setSnapshot(cached?.snapshot ?? null);
    setUnresolved(null);
    setLastUndo(null);
    setNotice(null);
    setBusy(false);
    if (!projectId || !bridge) return;
    if (cached && cached.version === versionRef.current) {
      const timer = setTimeout(() => {
        void refresh();
      }, 120);
      return () => clearTimeout(timer);
    }
    void refresh();
  }, [projectId, refresh]);

  useEffect(() => {
    if (
      prevVersionRef.current.projectId !== projectId ||
      prevVersionRef.current.version === relationsVersion
    )
      return;
    prevVersionRef.current = { projectId, version: relationsVersion };
    const bridge = bindCardRelationsBridge();
    if (!projectId || !bridge) return;
    const cached = readCachedRelations(projectId, bridge);
    if (cached && cached.version === relationsVersion) return;
    void refresh();
  }, [projectId, relationsVersion, refresh]);

  const executeCommand = useCallback(
    async (command: CardRelationCommand | CardRelationUndoCommand): Promise<boolean> => {
      const activeProjectId = projectIdRef.current;
      const bridge = bindCardRelationsBridge();
      if (!activeProjectId || !bridge || busy) return false;
      if (unresolved && (unresolved.status === 'pending' || unresolved.status === 'unknown')) {
        return false;
      }

      setBusy(true);
      setNotice(null);
      setUnresolved({
        operationId: command.operationId,
        projectId: activeProjectId,
        command,
        status: 'pending',
      });

      try {
        const result =
          'originalOperationId' in command
            ? await bridge.undoCardRelation(command)
            : await bridge.applyCardRelation(command);

        if (projectIdRef.current !== activeProjectId) return false;

        if (result.status === 'applied') {
          setUnresolved(null);
          if ('originalOperationId' in command) {
            setLastUndo(null);
          } else if (result.undoToken) {
            setLastUndo({
              originalOperationId: command.operationId,
              undoToken: result.undoToken,
              semanticRevision: result.semanticRevision,
            });
          } else {
            setLastUndo(null);
          }
          setNotice({ kind: 'applied' });
          await refresh();
          onApplied?.();
          return true;
        }

        if (result.status === 'conflict' || result.status === 'rejected') {
          setUnresolved(null);
          setNotice({ kind: result.status, message: result.message });
          return false;
        }

        // status === 'unknown'：必须保留原 operationId 待 reconcile，禁止盲目重写
        setUnresolved({
          operationId: command.operationId,
          projectId: activeProjectId,
          command,
          status: 'unknown',
          message: result.message,
        });
        setNotice({ kind: 'unknown', message: result.message });
        return false;
      } catch (error) {
        if (projectIdRef.current === activeProjectId) {
          const message = error instanceof Error ? error.message : String(error);
          setUnresolved({
            operationId: command.operationId,
            projectId: activeProjectId,
            command,
            status: 'unknown',
            message,
          });
          setNotice({ kind: 'unknown', message });
        }
        return false;
      } finally {
        if (projectIdRef.current === activeProjectId) {
          setBusy(false);
        }
      }
    },
    [busy, unresolved, refresh, onApplied],
  );

  const addRelation = useCallback(
    async (currentCardId: string, draft: CardRelationDraft): Promise<boolean> =>
      snapshot?.status === 'ready'
        ? executeCommand(
            buildAddRelationCommand({ context: snapshot.context, currentCardId, draft }),
          )
        : false,
    [snapshot, executeCommand],
  );
  const updateRelation = useCallback(
    async (draft: CardRelationEditDraft): Promise<boolean> =>
      snapshot?.status === 'ready'
        ? executeCommand(
            buildUpdateRelationCommand({
              context: snapshot.context,
              draft,
              existingGraphEdge: snapshot.graph.edges.find((e) => e.id === draft.edgeId),
            }),
          )
        : false,
    [snapshot, executeCommand],
  );
  const removeRelation = useCallback(
    async (edgeId: string): Promise<boolean> =>
      snapshot?.status === 'ready'
        ? executeCommand(buildRemoveRelationCommand({ context: snapshot.context, edgeId }))
        : false,
    [snapshot, executeCommand],
  );
  const undoLastRelation = useCallback(
    async (): Promise<boolean> =>
      snapshot?.status === 'ready' && lastUndo
        ? executeCommand(
            buildUndoRelationCommand({
              projectId: snapshot.projectId,
              expectedSemanticRevision: snapshot.context.semanticRevision,
              undoRecord: lastUndo,
            }),
          )
        : false,
    [snapshot, lastUndo, executeCommand],
  );

  const reconcilePending = useCallback(async (): Promise<void> => {
    const activeProjectId = projectIdRef.current;
    const bridge = bindCardRelationsBridge();
    if (!activeProjectId || !bridge || !unresolved || busy) return;

    setBusy(true);
    try {
      const outcome = await bridge.reconcileCardRelation({
        projectId: activeProjectId,
        operationId: unresolved.operationId,
      });
      if (projectIdRef.current !== activeProjectId) return;

      if (outcome.status === 'applied') {
        setUnresolved(null);
        if ('originalOperationId' in unresolved.command) {
          setLastUndo(null);
        } else if (outcome.undoToken) {
          setLastUndo({
            originalOperationId: unresolved.operationId,
            undoToken: outcome.undoToken,
            semanticRevision: outcome.semanticRevision,
          });
        }
        setNotice({ kind: 'applied' });
        await refresh();
        onApplied?.();
        return;
      }

      if (outcome.status === 'not-found') {
        setUnresolved({ ...unresolved, status: 'not-found' });
        setNotice({ kind: 'not-found' });
        return;
      }
      if (outcome.status === 'conflict' || outcome.status === 'rejected') {
        setUnresolved(null);
        setNotice({ kind: outcome.status, message: outcome.message });
        return;
      }
      setUnresolved({ ...unresolved, status: 'unknown', message: outcome.message });
      setNotice({ kind: 'unknown', message: outcome.message });
    } catch (error) {
      if (projectIdRef.current === activeProjectId) {
        const message = error instanceof Error ? error.message : String(error);
        setUnresolved({ ...unresolved, status: 'unknown', message });
        setNotice({ kind: 'unknown', message });
      }
    } finally {
      if (projectIdRef.current === activeProjectId) setBusy(false);
    }
  }, [unresolved, busy, refresh, onApplied]);

  const retryNotFound = useCallback(async (): Promise<void> => {
    if (!unresolved || unresolved.status !== 'not-found' || busy) return;
    await executeCommand(unresolved.command);
  }, [unresolved, busy, executeCommand]);

  const dismissNotFound = useCallback(() => {
    if (unresolved?.status === 'not-found') {
      setUnresolved(null);
      setNotice(null);
    }
  }, [unresolved]);

  const clearNotice = useCallback(() => {
    setNotice(null);
  }, []);

  return {
    available: bindCardRelationsBridge() !== null,
    snapshot,
    loading,
    busy,
    unresolved,
    lastUndo,
    notice,
    refresh,
    addRelation,
    updateRelation,
    removeRelation,
    undoLastRelation,
    reconcilePending,
    retryNotFound,
    dismissNotFound,
    clearNotice,
  };
}
